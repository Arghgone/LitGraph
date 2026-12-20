"""Grounded synthesis against local llama-server with deduplicated tables & fair GLOBAL budgeting."""

from __future__ import annotations

import re
import time

from openai import OpenAI

from src.config import get_settings
from src.telemetry import log_event

SYSTEM_PROMPT = (
    "You are LitGraph, an offline research synthesis assistant. "
    "Answer the user's question accurately and directly using ONLY the provided context excerpts, "
    "adjacent context, tables, and figure captions.\n"
    "Rules:\n"
    "1. Cite facts inline using exact provenance format: [filename.pdf, Page N].\n"
    "2. Synthesize information across all relevant excerpts and tables; when comparing multiple papers, address each paper explicitly.\n"
    "3. When quoting numbers from a table, verify the exact row AND column header carefully.\n"
    "4. Only state that the uploaded documents lack the answer if none of the provided excerpts address it."
)


def _strip_think_stream(chunks, stats: dict | None = None):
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
                if stats is not None:
                    stats["think_chars"] = stats.get("think_chars", 0) + end_idx + len("</think>")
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
                    if stats is not None:
                        stats["think_chars"] = stats.get("think_chars", 0) + end_idx + len("</think>")
                    remainder = buf[end_idx + len("</think>"):].lstrip("\r\n")
                    buf = ""
                    in_think = False
                    started = True
                    if remainder:
                        yield remainder
                continue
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

    def _build_context(self, records: list[dict], budget_override: int | None = None) -> tuple[str, dict]:
        t0 = time.perf_counter()
        base_budget = budget_override or self.settings.max_context_chars
        is_gpu = self.settings.profile == "gpu"
        # Allow slightly wider headroom on GPU (8192-token context) for dense tables / multi-paper comparisons
        budget = max(base_budget, 16500) if (is_gpu and budget_override is None) else base_budget
        neighbor_cap = 320 if is_gpu else 180
        table_cap = 5500 if is_gpu else 1800

        summary_recs = [r for r in records if r.get("mode") == "GLOBAL"]
        local_recs = [r for r in records if r.get("mode") != "GLOBAL"]

        blocks: list[str] = []
        used = 0
        dropped = 0

        # Fair per-paper allocation for GLOBAL summary cards so ALL papers fit
        if summary_recs:
            boost_reserve = min(3200, budget // 4) if local_recs else 0
            avail_summaries = max(budget - boost_reserve, int(budget * 0.72))
            per_card = max(450, (avail_summaries // len(summary_recs)) - 90)
            for idx, r in enumerate(summary_recs, start=1):
                header = f"--- [Paper Summary {idx}/{len(summary_recs)} | Source: {r.get('paper_id')}, Page 1] ---"
                body = (r.get("text") or "").strip()
                if len(body) > per_card:
                    body = body[:per_card].rstrip() + "..."
                block = f"{header}\n{body}"
                blocks.append(block)
                used += len(block) + 2

        primary_keys = {
            (r.get("paper_id"), r.get("chunk_index"))
            for r in local_recs
            if r.get("chunk_index") is not None
        }
        seen_tables: dict[str, int] = {}

        for offset, r in enumerate(local_recs, start=1):
            idx = len(summary_recs) + offset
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
                raw_tbl = r["table_markdown"].strip()
                norm_key = re.sub(r"\s+", " ", raw_tbl)
                if norm_key in seen_tables:
                    parts.append(f"[Table on Page {r.get('page_no')} already included in Excerpt {seen_tables[norm_key]}]")
                else:
                    seen_tables[norm_key] = idx
                    tbl = raw_tbl if len(raw_tbl) <= table_cap else (raw_tbl[:table_cap] + "\n...(table truncated)")
                    parts.append(f"[Attached Table on Page {r.get('page_no')}]:\n{tbl}")

            if r.get("figure_captions"):
                caps = "; ".join(r["figure_captions"][:2])
                parts.append(f"[Attached Figures]: {caps}")

            block = "\n".join(p for p in parts if p)
            if used + len(block) > budget and blocks:
                remaining = budget - used
                if remaining > 450:
                    blocks.append(block[:remaining] + "\n...(truncated)")
                else:
                    dropped += 1
                dropped += len(local_recs) - offset
                break
            blocks.append(block)
            used += len(block) + 2

        context = "\n\n".join(blocks) or "(no retrieved context)"
        meta = {
            "context_build_ms": round((time.perf_counter() - t0) * 1000, 1),
            "context_chars": len(context),
            "budget_chars": budget,
            "blocks_included": len(blocks),
            "records_total": len(records),
            "records_dropped": dropped,
            "unique_tables_included": len(seen_tables),
        }
        return context, meta

    def stream_response(
        self,
        payload: dict,
        *,
        max_context_chars: int | None = None,
        disable_thinking: bool | None = None,
        temperature: float = 0.15,
    ):
        records = payload.get("records") or []
        context, ctx_meta = self._build_context(records, budget_override=max_context_chars)
        strip_think = self.settings.disable_thinking if disable_thinking is None else disable_thinking
        think_stats: dict = {"think_chars": 0}
        raw_chars = 0
        out_chars = 0
        ttft_ms: float | None = None
        t0 = time.perf_counter()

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
                temperature=temperature,
                stream=True,
            )

            def _raw_tokens():
                nonlocal raw_chars, ttft_ms
                for chunk in stream:
                    if chunk.choices and chunk.choices[0].delta.content:
                        piece = chunk.choices[0].delta.content
                        if ttft_ms is None:
                            ttft_ms = round((time.perf_counter() - t0) * 1000, 1)
                        raw_chars += len(piece)
                        yield piece

            gen = _strip_think_stream(_raw_tokens(), think_stats) if strip_think else _raw_tokens()
            for piece in gen:
                out_chars += len(piece)
                yield piece

            total_ms = round((time.perf_counter() - t0) * 1000, 1)
            gen_s = max((total_ms - (ttft_ms or total_ms)) / 1000.0, 0.001)
            approx_tokens = round(raw_chars / 4.0, 1)
            log_event(
                "llm.synthesize",
                "ok",
                model=self.model,
                temperature=temperature,
                strip_think=strip_think,
                **ctx_meta,
                ttft_ms=ttft_ms,
                elapsed_ms=total_ms,
                raw_chars=raw_chars,
                out_chars=out_chars,
                think_chars_stripped=think_stats["think_chars"],
                approx_tok_per_sec=round(approx_tokens / gen_s, 1) if raw_chars else 0.0,
            )
        except Exception as exc:
            log_event(
                "llm.synthesize",
                "error",
                model=self.model,
                **ctx_meta,
                elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
                error=f"{type(exc).__name__}: {exc}",
                status="error",
            )
            yield (
                f"\n\n**Local LLM is not reachable** at `{self.settings.llm_base_url}`.\n\n"
                f"Ensure `llama-server` is running via `Start_Litgraph.bat` and try again.\n\n"
                f"Retrieved evidence is still available in Citation Provenance. ({exc})"
            )
