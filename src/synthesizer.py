"""Grounded synthesis against local llama-server with profile-aware context budgeting."""

from __future__ import annotations

from openai import OpenAI

from src.config import get_settings

SYSTEM_PROMPT = (
    "You are LitGraph, an offline research synthesis assistant. "
    "Answer the user's question accurately and directly using ONLY the provided context excerpts, "
    "adjacent context, tables, and figure captions.\n"
    "Rules:\n"
    "1. Cite facts inline using exact provenance format: [filename.pdf, Page N].\n"
    "2. Synthesize information across multiple excerpts and tables when relevant; do not drop partial answers.\n"
    "3. When quoting numbers from a table, state the exact row/column value.\n"
    "4. Only state that the uploaded documents lack the answer if none of the provided excerpts address it."
)


def _strip_think_stream(chunks):
    """Yield tokens while silently stripping any <think>...</think> reasoning block."""
    buf = ""
    in_think = False
    started = False

    for piece in chunks:
        if not piece:
            continue
        if in_think:
            buf += piece
            end_idx = buf.find("</think>")
            if end_idx != -1:
                remainder = buf[end_idx + len("</think>"):].lstrip("\r\n")
                buf = ""
                in_think = False
                started = True
                if remainder:
                    yield remainder
            continue

        if not started:
            buf += piece
            if buf.lstrip().startswith("<think>"):
                in_think = True
                end_idx = buf.find("</think>")
                if end_idx != -1:
                    remainder = buf[end_idx + len("</think>"):].lstrip("\r\n")
                    buf = ""
                    in_think = False
                    started = True
                    if remainder:
                        yield remainder
                continue
            # Wait briefly only if buf could still become "<think>"
            stripped = buf.lstrip()
            if stripped and "<think>".startswith(stripped):
                continue
            started = True
            yield buf
            buf = ""
        else:
            yield piece

    if buf and not in_think:
        yield buf


class LitGraphSynthesizer:
    def __init__(self):
        self.settings = get_settings()
        self.client = OpenAI(
            base_url=self.settings.llm_base_url,
            api_key="llama-server",
            timeout=120.0,
        )
        self.model = self.settings.llm_model_name

    def ping(self) -> bool:
        try:
            self.client.models.list()
            return True
        except Exception:
            return False

    def _build_context(self, records: list[dict]) -> str:
        budget = self.settings.max_context_chars
        neighbor_cap = 360 if self.settings.profile == "gpu" else 180
        table_cap = 2200 if self.settings.profile == "gpu" else 900

        # Track primary chunk positions so we don't duplicate a neighbor that's already a primary hit
        primary_keys = {
            (r.get("paper_id"), r.get("chunk_index"))
            for r in records
            if r.get("chunk_index") is not None
        }

        blocks: list[str] = []
        used = 0

        for idx, r in enumerate(records, start=1):
            sec = f" | Section: {r['section']}" if r.get("section") else ""
            header = f"--- [Excerpt {idx} | Source: {r.get('paper_id')}, Page {r.get('page_no')}{sec}] ---"
            parts = [header]

            pid = r.get("paper_id")
            cidx = r.get("chunk_index")

            prev_txt = (r.get("prev_text") or "").strip()
            if prev_txt and (pid, (cidx - 1) if isinstance(cidx, int) else None) not in primary_keys:
                parts.append(f"[Preceding Context]: ...{prev_txt[-neighbor_cap:]}")

            parts.append((r.get("text") or "").strip())

            next_txt = (r.get("next_text") or "").strip()
            if next_txt and (pid, (cidx + 1) if isinstance(cidx, int) else None) not in primary_keys:
                parts.append(f"[Following Context]: {next_txt[:neighbor_cap]}...")

            if r.get("table_markdown"):
                tbl = r["table_markdown"].strip()
                if len(tbl) > table_cap:
                    tbl = tbl[:table_cap] + "\n...(table truncated)"
                parts.append(f"[Attached Table on Page {r.get('page_no')}]:\n{tbl}")

            if r.get("figure_captions"):
                caps = "; ".join(r["figure_captions"][:2])
                parts.append(f"[Attached Figures]: {caps}")

            block = "\n".join(p for p in parts if p)
            if used + len(block) > budget and blocks:
                remaining = budget - used
                if remaining > 400:
                    blocks.append(block[:remaining] + "\n...(truncated)")
                break
            blocks.append(block)
            used += len(block) + 2

        return "\n\n".join(blocks) or "(no retrieved context)"

    def stream_response(self, payload: dict):
        records = payload.get("records") or []
        context = self._build_context(records)

        try:
            stream = self.client.chat.completions.create(
                model=self.model,
                messages=[
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {
                        "role": "user",
                        "content": f"CONTEXT:\n{context}\n\nQUESTION:\n{payload.get('query', '')}",
                    },
                ],
                temperature=0.15,
                stream=True,
            )

            def _raw_tokens():
                for chunk in stream:
                    if chunk.choices and chunk.choices[0].delta.content:
                        yield chunk.choices[0].delta.content

            if self.settings.disable_thinking:
                yield from _strip_think_stream(_raw_tokens())
            else:
                yield from _raw_tokens()
        except Exception as exc:
            yield (
                f"\n\n**Local LLM is not reachable** at `{self.settings.llm_base_url}`.\n\n"
                f"Ensure `llama-server` is running via `Start_Litgraph.bat` and try again.\n\n"
                f"Retrieved evidence is still available in Citation Provenance. ({exc})"
            )
