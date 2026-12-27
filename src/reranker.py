"""CPU ONNX Cross-Encoder reranker with MMR semantic deduplication & sigmoid calibration."""

from __future__ import annotations

import math
import os
import re
import threading
import time
from collections import Counter
from typing import Any

from src.config import FASTEMBED_CACHE_DIR, get_settings
from src.telemetry import log_event, timed_span

MD_SEP_LINE_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$")
_WORD_RE = re.compile(r"[a-z0-9]+")
_RERANKER_LOCK = threading.RLock()
_RERANKER_CACHE: dict[tuple[str, bool], "LitGraphReranker"] = {}


def _sigmoid(logit: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-20.0, min(20.0, logit))))


def _text_cosine(a: Counter[str], b: Counter[str]) -> float:
    if not a or not b:
        return 0.0
    common = set(a) & set(b)
    if not common:
        return 0.0
    dot = sum(a[k] * b[k] for k in common)
    na = math.sqrt(sum(v * v for v in a.values()))
    nb = math.sqrt(sum(v * v for v in b.values()))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (na * nb)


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


def _build_candidate_doc(rec: dict, *, max_chars: int = 700) -> str:
    """Assemble a compact passage + table snippet capped at 700 chars for fast CPU cross-attention."""
    parts: list[str] = []
    title = (rec.get("paper_title") or rec.get("paper_id") or "").strip()
    section = (rec.get("section") or "").strip()
    page_no = rec.get("page_no") or 1

    header = f"Paper: {title[:80]}"
    if section:
        header += f" | Section: {section[:50]}"
    header += f" | Page {page_no}"
    parts.append(header)

    text = (rec.get("text") or "").strip()
    if text:
        parts.append(text[:420])

    tbl = (rec.get("table_markdown") or "").strip()
    if tbl:
        parts.append(f"Table:\n{_compact_table_for_ce(tbl, max_chars=260)}")

    figs = rec.get("figure_captions") or []
    if figs:
        parts.append("Figures: " + "; ".join(figs[:1])[:100])

    return "\n".join(parts)[:max_chars]


def _select_with_mmr(
    scored: list[dict],
    *,
    top_k: int,
    dup_cosine: float = 0.90,
    max_per_page: int | None = None,
) -> list[dict]:
    """Select top_k diverse candidates via lightweight cosine dedup (> 0.90) + soft max_per_page cap."""
    if not scored:
        return []
    tf_vecs = [
        Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
        for r in scored
    ]
    selected: list[dict] = []
    selected_vecs: list[Counter[str]] = []
    skipped_for_page_cap: list[dict] = []
    page_counts: dict[tuple[str, int], int] = {}
    enforce_cap = max_per_page is not None and max_per_page > 0

    for rec, vec in zip(scored, tf_vecs):
        if len(selected) >= top_k:
            break
        if any(_text_cosine(vec, sv) > dup_cosine for sv in selected_vecs):
            continue
        pkey = (str(rec.get("paper_id") or ""), int(rec.get("page_no", 0) or 0))
        if enforce_cap and page_counts.get(pkey, 0) >= max_per_page:
            skipped_for_page_cap.append(rec)
            continue
        selected.append(rec)
        selected_vecs.append(vec)
        page_counts[pkey] = page_counts.get(pkey, 0) + 1

    # Soft fallback: never starve short/single-page PDFs if page cap left slots unfilled
    if enforce_cap and len(selected) < top_k and skipped_for_page_cap:
        for rec in skipped_for_page_cap:
            if len(selected) >= top_k:
                break
            selected.append(rec)
    return selected


class LitGraphReranker:
    """Lazy-loading FastEmbed TextCrossEncoder wrapper with MMR dedup & sigmoid confidence gating."""

    def __init__(self, model_name: str | None = None, *, enabled: bool | None = None):
        s = get_settings()
        self.model_name = model_name or s.reranker_model
        self.enabled = s.reranker_enabled if enabled is None else enabled
        self.default_max_per_page = s.reranker_max_per_page
        self._encoder: Any = None
        self._load_failed = False
        self._lock = threading.RLock()

    def _ensure_loaded(self) -> Any | None:
        if not self.enabled or self._load_failed:
            return None
        if self._encoder is not None:
            return self._encoder

        with self._lock:
            if not self.enabled or self._load_failed:
                return None
            if self._encoder is not None:
                return self._encoder

            threads = min(4, max(1, (os.cpu_count() or 4) // 2))
            FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            try:
                from fastembed.rerank.cross_encoder import TextCrossEncoder

                with timed_span("rerank.model_load", model=self.model_name, threads=threads):
                    try:
                        self._encoder = TextCrossEncoder(
                            model_name=self.model_name,
                            cache_dir=str(FASTEMBED_CACHE_DIR),
                            threads=threads,
                            providers=["CPUExecutionProvider"],
                        )
                    except TypeError:
                        self._encoder = TextCrossEncoder(
                            model_name=self.model_name,
                            cache_dir=str(FASTEMBED_CACHE_DIR),
                            threads=threads,
                        )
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

    def warm(self) -> bool:
        """Eagerly load the cross-encoder model into memory."""
        return self._ensure_loaded() is not None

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
        """Score candidates across 1+ queries, apply MMR dedup, and gate on sigmoid relative margin."""
        effective_max_per_page = self.default_max_per_page if max_per_page is None else max_per_page
        if not records:
            return []
        if len(records) <= 1 or not self.enabled:
            return _select_with_mmr(records, top_k=top_k, max_per_page=effective_max_per_page)

        encoder = self._ensure_loaded()
        if encoder is None:
            return _select_with_mmr(records, top_k=top_k, max_per_page=effective_max_per_page)

        valid_queries = [q.strip() for q in queries if q and q.strip()]
        if not valid_queries:
            return records[:top_k]

        # Score ALL sub-queries; if total pairs exceed 24, cap candidates evenly rather than dropping sub-queries
        scored_queries = valid_queries
        if len(scored_queries) > 1:
            max_cands = max(2, 24 // len(scored_queries))
            scored_records = records[:max_cands]
        else:
            scored_records = records[:24]

        t0 = time.perf_counter()
        docs = [_build_candidate_doc(r) for r in scored_records]
        top1_before = f"{scored_records[0].get('paper_id')}:p.{scored_records[0].get('page_no')}"

        try:
            score_matrix = [self._score_one(encoder, q, docs) for q in scored_queries]
        except Exception as exc:
            log_event(
                "retrieve.rerank",
                "error_fallback_wrrf",
                model=self.model_name,
                candidates=len(scored_records),
                queries=len(scored_queries),
                error=f"{type(exc).__name__}: {exc}",
                status="warn",
            )
            return _select_with_mmr(records, top_k=top_k, max_per_page=effective_max_per_page)

        enriched_by_idx: list[dict] = []
        for idx, rec in enumerate(scored_records):
            item = dict(rec)
            best_ce = max(q_scores[idx] for q_scores in score_matrix)
            conf = _sigmoid(best_ce)
            item["wrrf_score"] = item.get("score", 0.0)
            item["rerank_score"] = round(best_ce, 4)
            item["confidence"] = round(conf, 4)
            item["low_confidence"] = False
            sigs = set(item.get("signals") or [])
            sigs.add("reranked")
            if len(valid_queries) > 1:
                sigs.add("subquery")
            item["signals"] = sorted(sigs)
            enriched_by_idx.append(item)

        enriched = sorted(
            enriched_by_idx,
            key=lambda r: (r["confidence"], r["rerank_score"], r["wrrf_score"]),
            reverse=True,
        )
        top1_conf = float(enriched[0]["confidence"])
        low_conf = top1_conf < 0.10

        if len(scored_queries) > 1:
            # Balanced sub-query coverage: pick top-2 unique candidates per sub-query first
            target_k = min(len(enriched_by_idx), 4) if low_conf else top_k
            selected: list[dict] = []
            selected_idxs: set[int] = set()
            page_counts: dict[tuple[str, int], int] = {}
            enforce_cap = effective_max_per_page is not None and effective_max_per_page > 0
            for qi in range(len(scored_queries)):
                q_order = sorted(
                    range(len(scored_records)),
                    key=lambda i: score_matrix[qi][i],
                    reverse=True,
                )
                picked_for_q = 0
                for idx in q_order:
                    if idx in selected_idxs:
                        continue
                    cand = enriched_by_idx[idx]
                    pkey = (str(cand.get("paper_id") or ""), int(cand.get("page_no", 0) or 0))
                    if enforce_cap and page_counts.get(pkey, 0) >= effective_max_per_page:
                        continue
                    selected.append(cand)
                    selected_idxs.add(idx)
                    page_counts[pkey] = page_counts.get(pkey, 0) + 1
                    picked_for_q += 1
                    if picked_for_q >= 2 or len(selected) >= target_k:
                        break
                if len(selected) >= target_k:
                    break

            # Fill remaining slots up to target_k by max score across sub-queries
            if len(selected) < target_k:
                leftover = [
                    r for idx, r in enumerate(enriched_by_idx) if idx not in selected_idxs
                ]
                leftover.sort(
                    key=lambda r: (r["confidence"], r["rerank_score"], r["wrrf_score"]),
                    reverse=True,
                )
                for r in _select_with_mmr(leftover, top_k=target_k - len(selected), max_per_page=effective_max_per_page):
                    selected.append(r)
            out = selected[:target_k]
            if low_conf:
                for r in out:
                    r["low_confidence"] = True
        elif low_conf:
            # Keep up to 4 top candidates so header/metadata chunks still reach the synthesizer
            target_k = min(len(enriched), 4)
            out = _select_with_mmr(enriched, top_k=target_k, max_per_page=effective_max_per_page)
            if len(out) < target_k:
                seen_ids = {id(r) for r in out}
                for r in enriched:
                    if id(r) not in seen_ids:
                        out.append(r)
                        seen_ids.add(id(r))
                    if len(out) >= target_k:
                        break
            for r in out:
                r["low_confidence"] = True
        else:
            # Relative-margin sigmoid filter with guaranteed floor of min(len, max(4, top_k - 2))
            floor_k = min(len(enriched), max(4, top_k - 2))
            filtered = [
                r for i, r in enumerate(enriched)
                if i == 0 or r["confidence"] >= 0.15 or r["confidence"] >= (top1_conf - 0.35)
            ]
            if len(filtered) < floor_k:
                filtered = enriched[:floor_k]
            out = _select_with_mmr(filtered, top_k=top_k, max_per_page=effective_max_per_page)
            if len(out) < floor_k:
                seen_ids = {id(r) for r in out}
                for r in enriched:
                    if id(r) not in seen_ids:
                        out.append(r)
                        seen_ids.add(id(r))
                    if len(out) >= floor_k:
                        break

        top1_after = f"{out[0].get('paper_id')}:p.{out[0].get('page_no')}" if out else "none"
        log_event(
            "retrieve.rerank",
            "ok",
            model=self.model_name,
            queries=len(scored_queries),
            candidates=len(scored_records),
            kept=len(out),
            top_k=top_k,
            top1_before=top1_before,
            top1_after=top1_after,
            top1_confidence=round(top1_conf, 4),
            low_confidence=low_conf,
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        return out


def get_reranker(
    model_name: str | None = None,
    *,
    enabled: bool | None = None,
    warm: bool = False,
) -> LitGraphReranker:
    """Thread-safe cached LitGraphReranker accessor keyed by (model_name, enabled)."""
    s = get_settings()
    resolved_model = model_name or s.reranker_model
    resolved_enabled = s.reranker_enabled if enabled is None else bool(enabled)
    key = (resolved_model, resolved_enabled)
    with _RERANKER_LOCK:
        inst = _RERANKER_CACHE.get(key)
        if inst is None:
            inst = LitGraphReranker(model_name=resolved_model, enabled=resolved_enabled)
            _RERANKER_CACHE[key] = inst
    if warm and resolved_enabled:
        inst.warm()
    return inst
