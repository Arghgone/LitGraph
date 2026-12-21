"""CPU ONNX Cross-Encoder reranker with multi-subquery fusion & page diversity (0 MB VRAM)."""

from __future__ import annotations

import os
import re
import time
from collections import defaultdict
from typing import Any

from src.config import get_settings
from src.graph import STOPWORDS, tokenize
from src.telemetry import log_event, timed_span

MD_SEP_LINE_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$")


def _compact_table_for_ce(tbl: str, *, max_chars: int = 950, query: str = "") -> str:
    """Strip Markdown divider lines; keep caption + header + query-matched middle rows + tail."""
    cleaned_lines = [
        re.sub(r"\s+", " ", ln).strip()
        for ln in tbl.splitlines()
        if ln.strip() and not MD_SEP_LINE_RE.match(ln)
    ]
    compact = "\n".join(cleaned_lines)
    if len(compact) <= max_chars:
        return compact

    if len(cleaned_lines) <= 4:
        head = compact[: int(max_chars * 0.56)].rstrip()
        tail = compact[-int(max_chars * 0.40) :].lstrip()
        return f"{head}\n...\n{tail}"

    # Reserve space for caption/header (first 2 lines) and bottom summary/total (last 2 lines)
    head_lines = cleaned_lines[:2]
    tail_lines = cleaned_lines[-2:]
    mid_lines = cleaned_lines[2:-2]

    used = sum(len(ln) + 1 for ln in head_lines) + sum(len(ln) + 1 for ln in tail_lines) + 8
    mid_budget = max(0, max_chars - used)

    picked_mid: list[tuple[int, str]] = []
    if mid_lines and mid_budget > 40:
        q_toks = {t for t in tokenize(query, drop_stopwords=True) if t not in STOPWORDS and len(t) > 1}
        if q_toks:
            scored_mid = []
            for idx, ln in enumerate(mid_lines):
                ln_toks = set(tokenize(ln, drop_stopwords=True))
                overlap = len(q_toks & ln_toks)
                if overlap > 0:
                    scored_mid.append((overlap, -idx, idx, ln))
            scored_mid.sort(reverse=True)
            rem = mid_budget
            for _, _, idx, ln in scored_mid:
                if len(ln) + 1 <= rem:
                    picked_mid.append((idx, ln))
                    rem -= len(ln) + 1
            picked_mid.sort(key=lambda x: x[0])

    if picked_mid:
        mid_block = [ln for _, ln in picked_mid]
        return "\n".join([*head_lines, *mid_block, *tail_lines])

    head = compact[: int(max_chars * 0.56)].rstrip()
    tail = compact[-int(max_chars * 0.40) :].lstrip()
    return f"{head}\n...\n{tail}"


def _build_candidate_doc(rec: dict, *, query: str = "") -> str:
    """Assemble a compact, high-signal passage + table header/tail snippet for cross-attention."""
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
        parts.append(f"Table:\n{_compact_table_for_ce(tbl, max_chars=950, query=query)}")

    figs = rec.get("figure_captions") or []
    if figs:
        parts.append("Figures: " + "; ".join(figs[:2])[:200])

    return "\n".join(parts)


def _select_with_page_diversity(
    scored: list[dict],
    *,
    top_k: int,
    max_per_page: int = 2,
    pinned_cids: list[str] | None = None,
) -> list[dict]:
    """Select top_k items honoring pinned sub-query winners and a soft per-page cap."""
    selected: list[dict] = []
    deferred: list[dict] = []
    used_cids: set[str] = set()
    page_counts: dict[tuple[str, int], int] = defaultdict(int)

    by_cid = {r["cid"]: r for r in scored}

    # 1. Pin each sub-query's top winner first so no sub-question is starved
    for cid in pinned_cids or []:
        if len(selected) >= top_k:
            break
        rec = by_cid.get(cid)
        if not rec or cid in used_cids:
            continue
        pkey = (str(rec.get("paper_id") or ""), int(rec.get("page_no") or 1))
        if page_counts[pkey] >= max_per_page:
            continue
        selected.append(rec)
        used_cids.add(cid)
        page_counts[pkey] += 1

    # 2. Fill remaining slots by score, deferring overflow chunks from already-saturated pages
    for rec in scored:
        if len(selected) >= top_k:
            break
        cid = rec["cid"]
        if cid in used_cids:
            continue
        pkey = (str(rec.get("paper_id") or ""), int(rec.get("page_no") or 1))
        if page_counts[pkey] >= max_per_page:
            deferred.append(rec)
            continue
        selected.append(rec)
        used_cids.add(cid)
        page_counts[pkey] += 1

    # 3. Backfill from deferred only if we still have fewer than top_k candidates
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
            return [float(sc) for sc in encoder.rerank(query, docs, batch_size=8)]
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
        """Score candidates across 1+ sub-queries, pin top hits per sub-query, and enforce page diversity."""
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
        combined_q = " ".join(valid_queries)
        docs = [_build_candidate_doc(r, query=combined_q) for r in records]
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

        # Pin a sub-query's top winner only when its score is positive or close to the global best
        global_max = max(max(qs) for qs in score_matrix)
        pinned_cids: list[str] = []
        if len(valid_queries) > 1:
            for q_scores in score_matrix:
                best_idx = max(range(len(q_scores)), key=lambda i: q_scores[i])
                if q_scores[best_idx] > 0.0 or q_scores[best_idx] >= (global_max - 2.0):
                    pinned_cids.append(records[best_idx]["cid"])

        enriched: list[dict] = []
        for idx, rec in enumerate(records):
            item = dict(rec)
            per_q = [q_scores[idx] for q_scores in score_matrix]
            best_ce = max(per_q)
            item["wrrf_score"] = item.get("score", 0.0)
            item["rerank_score"] = round(best_ce, 4)
            sigs = set(item.get("signals") or [])
            sigs.add("reranked")
            if len(valid_queries) > 1:
                sigs.add("subquery")
            item["signals"] = sorted(sigs)
            enriched.append(item)

        enriched.sort(key=lambda r: (r["rerank_score"], r["wrrf_score"]), reverse=True)
        out = _select_with_page_diversity(
            enriched,
            top_k=top_k,
            max_per_page=page_cap,
            pinned_cids=pinned_cids,
        )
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
