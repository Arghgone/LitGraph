"""CPU ONNX Cross-Encoder reranker with page diversity (0 MB VRAM)."""

from __future__ import annotations

import math
import os
import re
import time
from collections import defaultdict
from typing import Any

from src.config import get_settings
from src.telemetry import log_event, timed_span

MD_SEP_LINE_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$")


def _sigmoid(logit: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-20.0, min(20.0, logit))))


def _compact_table_for_ce(tbl: str, *, max_chars: int = 950) -> str:
    """Strip Markdown divider lines and cap length for cross-attention."""
    cleaned_lines = [
        re.sub(r"\s+", " ", ln).strip()
        for ln in tbl.splitlines()
        if ln.strip() and not MD_SEP_LINE_RE.match(ln)
    ]
    compact = "\n".join(cleaned_lines)
    if len(compact) <= max_chars:
        return compact
    head = compact[: int(max_chars * 0.60)].rstrip()
    tail = compact[-int(max_chars * 0.35) :].lstrip()
    return f"{head}\n...\n{tail}"


def _build_candidate_doc(rec: dict) -> str:
    """Assemble a compact passage + table snippet for cross-encoder scoring."""
    parts: list[str] = []
    title = (rec.get("paper_title") or rec.get("paper_id") or "").strip()
    section = (rec.get("section") or "").strip()
    page_no = rec.get("page_no") or 1

    header = f"Paper: {title}"
    if section:
        header += f" | Section: {section}"
    header += f" | Page {page_no}"
    parts.append(header)

    text = (rec.get("text") or "").strip()
    if text:
        parts.append(text[:850])

    tbl = (rec.get("table_markdown") or "").strip()
    if tbl:
        parts.append(f"Table:\n{_compact_table_for_ce(tbl, max_chars=950)}")

    figs = rec.get("figure_captions") or []
    if figs:
        parts.append("Figures: " + "; ".join(figs[:2])[:200])

    return "\n".join(parts)


def _select_with_page_diversity(
    scored: list[dict],
    *,
    top_k: int,
    max_per_page: int = 2,
) -> list[dict]:
    """Select top_k items by score with a soft per-page cap."""
    selected: list[dict] = []
    deferred: list[dict] = []
    page_counts: dict[tuple[str, int], int] = defaultdict(int)

    for rec in scored:
        if len(selected) >= top_k:
            break
        pkey = (str(rec.get("paper_id") or ""), int(rec.get("page_no") or 1))
        if page_counts[pkey] >= max_per_page:
            deferred.append(rec)
            continue
        selected.append(rec)
        page_counts[pkey] += 1

    for rec in deferred:
        if len(selected) >= top_k:
            break
        selected.append(rec)

    return selected


class LitGraphReranker:
    """Lazy-loading FastEmbed TextCrossEncoder wrapper with graceful fallback."""

    def __init__(self, model_name: str | None = None, *, enabled: bool | None = None):
        s = get_settings()
        self.model_name = model_name or s.reranker_model
        self.enabled = s.reranker_enabled if enabled is None else enabled
        self.default_max_per_page = s.reranker_max_per_page
        self._encoder: Any = None
        self._load_failed = False

    def _ensure_loaded(self) -> Any | None:
        if not self.enabled or self._load_failed:
            return None
        if self._encoder is not None:
            return self._encoder

        threads = min(4, max(1, (os.cpu_count() or 4) // 2))
        try:
            from fastembed.rerank.cross_encoder import TextCrossEncoder

            with timed_span("rerank.model_load", model=self.model_name, threads=threads):
                self._encoder = TextCrossEncoder(model_name=self.model_name, threads=threads)
            return self._encoder
        except Exception as exc:
            self._load_failed = True
            log_event(
                "rerank.model_load",
                "unavailable_fallback_wrrf",
                model=self.model_name,
                error=f"{type(exc).__name__}: {exc}",
                status="warn",
            )
            return None

    def _score_one(self, encoder: Any, query: str, docs: list[str]) -> list[float]:
        try:
            return [float(sc) for sc in encoder.rerank(query, docs, batch_size=16)]
        except TypeError:
            return [float(sc) for sc in encoder.rerank(query, docs)]

    def rerank(
        self,
        query: str,
        records: list[dict],
        *,
        top_k: int,
        max_per_page: int | None = None,
    ) -> list[dict]:
        return self.rerank_multi([query], records, top_k=top_k, max_per_page=max_per_page)

    def rerank_multi(
        self,
        queries: list[str],
        records: list[dict],
        *,
        top_k: int,
        max_per_page: int | None = None,
    ) -> list[dict]:
        """Score candidates across 1+ queries and return top_k sorted by rerank score with page diversity."""
        page_cap = max_per_page if max_per_page is not None else self.default_max_per_page
        if not records or len(records) <= 1 or not self.enabled:
            return _select_with_page_diversity(records, top_k=top_k, max_per_page=page_cap) if records else []

        encoder = self._ensure_loaded()
        if encoder is None:
            return _select_with_page_diversity(records, top_k=top_k, max_per_page=page_cap)

        valid_queries = [q.strip() for q in queries if q and q.strip()]
        if not valid_queries:
            return records[:top_k]

        t0 = time.perf_counter()
        docs = [_build_candidate_doc(r) for r in records]
        top1_before = f"{records[0].get('paper_id')}:p.{records[0].get('page_no')}"

        try:
            score_matrix = [self._score_one(encoder, q, docs) for q in valid_queries]
        except Exception as exc:
            log_event(
                "retrieve.rerank",
                "error_fallback_wrrf",
                model=self.model_name,
                candidates=len(records),
                queries=len(valid_queries),
                error=f"{type(exc).__name__}: {exc}",
                status="warn",
            )
            return _select_with_page_diversity(records, top_k=top_k, max_per_page=page_cap)

        enriched: list[dict] = []
        for idx, rec in enumerate(records):
            item = dict(rec)
            best_ce = max(q_scores[idx] for q_scores in score_matrix)
            item["wrrf_score"] = item.get("score", 0.0)
            item["rerank_score"] = round(best_ce, 4)
            item["confidence"] = round(_sigmoid(best_ce), 4)
            sigs = set(item.get("signals") or [])
            sigs.add("reranked")
            if len(valid_queries) > 1:
                sigs.add("subquery")
            item["signals"] = sorted(sigs)
            enriched.append(item)

        enriched.sort(key=lambda r: (r["rerank_score"], r["wrrf_score"]), reverse=True)
        out = _select_with_page_diversity(enriched, top_k=top_k, max_per_page=page_cap)
        top1_after = f"{out[0].get('paper_id')}:p.{out[0].get('page_no')}"

        log_event(
            "retrieve.rerank",
            "ok",
            model=self.model_name,
            queries=len(valid_queries),
            candidates=len(records),
            top_k=top_k,
            max_per_page=page_cap,
            top1_before=top1_before,
            top1_after=top1_after,
            top1_score=out[0]["rerank_score"],
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        return out
