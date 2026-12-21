"""Grounded synthesis against local llama-server with wide-table linearization & fair GLOBAL budgeting."""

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
    "3. When quoting numbers from a table (Markdown or linearized 'Row -> Column: Value' format), verify the exact row label AND column header carefully.\n"
    "4. Only state that the uploaded documents lack the answer if none of the provided excerpts address it.\n"
    "5. When a [Cross-Paper Knowledge Graph] block is provided, report all listed shared concepts, shared citations, and paper links accurately using the exact filenames shown, then support your explanation with page-cited excerpts."
)

SEP_CELL_RE = re.compile(r"^:?-{2,}:?$")
NUM_CELL_RE = re.compile(r"^[-+]?\d+(?:[.,]\d+)?%?(?:\s*\([-+]?\d+(?:[.,]\d+)?\))?$")
BOOL_CELLS = {"yes", "no", "true", "false", "n/a", "na", "-", "✓", "✗", "*", "**"}


def _split_md_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    cells = re.split(r"(?<!\\)\|", stripped)
    return [c.replace("\\|", "|").strip() for c in cells]


def _is_sep_row(cells: list[str]) -> bool:
    return bool(cells) and all(SEP_CELL_RE.match(c) for c in cells if c) and any(cells)


def _looks_like_subheader(header: list[str], first_row: list[str], body_len: int) -> bool:
    """Detect a stacked second header row (only when primary header has gaps/duplicates)."""
    if body_len < 2 or not first_row:
        return False
    tail_h = header[1:]
    has_header_gaps = any(not c for c in tail_h) or (len(set(c.lower() for c in tail_h if c)) < len([c for c in tail_h if c]))
    if not has_header_gaps:
        return False
    non_empty = [c for c in first_row if c]
    if len(non_empty) < 2:
        return False
    if any(NUM_CELL_RE.match(c) for c in non_empty):
        return False
    if any(c.lower() in BOOL_CELLS for c in non_empty):
        return False
    avg_len = sum(len(c) for c in non_empty) / len(non_empty)
    return avg_len <= 24


def _linearize_single_table(block: str, *, min_cols: int = 4) -> tuple[str, bool]:
    """Convert a wide (>= min_cols) Markdown table into row-labeled 'Col: Value' lines."""
    lines = [ln.rstrip() for ln in block.splitlines() if ln.strip()]
    if not lines:
        return block, False

    caption_lines: list[str] = []
    pipe_lines: list[str] = []
    trailing_lines: list[str] = []
    seen_pipe = False
    for ln in lines:
        if "|" in ln:
            seen_pipe = True
            pipe_lines.append(ln)
        elif not seen_pipe:
            caption_lines.append(ln)
        else:
            trailing_lines.append(ln)

    if len(pipe_lines) < 2:
        return block, False

    parsed = [_split_md_row(ln) for ln in pipe_lines]
    col_count = max(len(r) for r in parsed)
    if col_count < min_cols:
        return block, False

    # Normalize column widths
    rows = [r + [""] * (col_count - len(r)) for r in parsed]

    # Locate header vs. body using the separator row if present
    sep_idx = next((i for i, r in enumerate(rows) if _is_sep_row(r)), None)
    if sep_idx is not None and sep_idx >= 1:
        header = rows[sep_idx - 1]
        body = rows[sep_idx + 1 :]
    else:
        header = rows[0]
        body = rows[1:]

    if not body:
        return block, False

    # Merge stacked 2-row headers when present
    if _looks_like_subheader(header, body[0], len(body)):
        sub = body[0]
        merged: list[str] = []
        for h, s in zip(header, sub):
            if h and s and h.lower() != s.lower():
                merged.append(f"{h} / {s}")
            else:
                merged.append(s or h)
        header = merged
        body = body[1:]

    col_names = [h if h else f"Col{i + 1}" for i, h in enumerate(header)]
    row_key_header = header[0].strip()

    out_lines: list[str] = []
    if caption_lines:
        out_lines.extend(caption_lines)
    out_lines.append(f"Columns: {', '.join(col_names[1:])}")

    for row_idx, r in enumerate(body, start=1):
        if _is_sep_row(r):
            continue
        row_label = r[0].strip()
        value_pairs = [
            f"{col_names[c]}: {r[c].strip()}"
            for c in range(1, col_count)
            if r[c].strip()
        ]

        # Section divider inside table (label only, no cell values)
        if row_label and not value_pairs:
            out_lines.append(f"[Section: {row_label}]")
            continue
        if not row_label and not value_pairs:
            continue

        if row_label:
            prefix = f"{row_key_header}={row_label}" if row_key_header else row_label
        else:
            prefix = f"Row {row_idx}"
        out_lines.append(f"- {prefix} -> " + " | ".join(value_pairs))

    if trailing_lines:
        out_lines.extend(trailing_lines)
    return "\n".join(out_lines), True


def _truncate_table_head_tail(text: str, cap: int) -> str:
    """Preserve caption, top rows, and bottom summary/total rows when capping table chars."""
    if len(text) <= cap:
        return text
    lines = text.splitlines()
    if len(lines) <= 4:
        return text[:cap] + "\n...(table truncated)"

    head_budget = int(cap * 0.55)
    tail_budget = int(cap * 0.40)

    head: list[str] = []
    used = 0
    head_end = 0
    for idx, ln in enumerate(lines):
        if used + len(ln) + 1 > head_budget and head:
            break
        head.append(ln)
        used += len(ln) + 1
        head_end = idx + 1

    tail: list[str] = []
    used_tail = 0
    tail_start = len(lines)
    for idx in range(len(lines) - 1, head_end - 1, -1):
        ln = lines[idx]
        if used_tail + len(ln) + 1 > tail_budget and tail:
            break
        tail.append(ln)
        used_tail += len(ln) + 1
        tail_start = idx

    tail.reverse()
    omitted = max(0, tail_start - head_end)
    if omitted == 0:
        return "\n".join(lines)[:cap]
    return "\n".join([*head, f"... ({omitted} middle row(s) omitted) ...", *tail])


def format_tables_for_llm(raw_table_md: str, *, table_cap: int, min_cols: int = 4) -> tuple[str, int]:
    """Linearize wide tables inside a possibly multi-table string and apply head/tail cap."""
    blocks = [b.strip() for b in re.split(r"\n{2,}", raw_table_md.strip()) if b.strip()]
    formatted: list[str] = []
    linearized_cnt = 0
    for blk in blocks:
        out, did_lin = _linearize_single_table(blk, min_cols=min_cols)
        if did_lin:
            linearized_cnt += 1
        formatted.append(out)
    combined = "\n\n".join(formatted)
    return _truncate_table_head_tail(combined, table_cap), linearized_cnt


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
        budget = max(base_budget, 16500) if (is_gpu and budget_override is None) else base_budget
        neighbor_cap = 320 if is_gpu else 180
        table_cap = 5500 if is_gpu else 2000

        summary_recs = [r for r in records if r.get("mode") == "GLOBAL"]
        local_recs = [r for r in records if r.get("mode") != "GLOBAL"]

        blocks: list[str] = []
        used = 0
        dropped = 0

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
        linearized_tables = 0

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
                    tbl, lin_cnt = format_tables_for_llm(raw_tbl, table_cap=table_cap)
                    linearized_tables += lin_cnt
                    label = "Linearized Table" if lin_cnt else "Attached Table"
                    parts.append(f"[{label} on Page {r.get('page_no')}]:\n{tbl}")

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
            "tables_linearized": linearized_tables,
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
