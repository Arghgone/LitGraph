"""CPU ONNX Cross-Encoder reranker with MMR semantic deduplication & sigmoid calibration."""

from __future__ import annotations

import math
import os
import re
import time
from collections import Counter
from typing import Any

from src.config import FASTEMBED_CACHE_DIR, get_settings
from src.telemetry import log_event, timed_span

MD_SEP_LINE_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$")
_WORD_RE = re.compile(r"[a-z0-9]+")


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
) -> list[dict]:
    """Select top_k diverse candidates via lightweight MMR deduplication (collapses cosine > 0.90)."""
    if not scored:
        return []
    tf_vecs = [
        Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
        for r in scored
    ]
    selected: list[dict] = []
    selected_vecs: list[Counter[str]] = []

    for rec, vec in zip(scored, tf_vecs):
        if len(selected) >= top_k:
            break
        if any(_text_cosine(vec, sv) > dup_cosine for sv in selected_vecs):
            continue
        selected.append(rec)
        selected_vecs.append(vec)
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

    def _ensure_loaded(self) -> Any | None:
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
        if not records:
            return []
        if len(records) <= 1 or not self.enabled:
            return _select_with_mmr(records, top_k=top_k)

        encoder = self._ensure_loaded()
        if encoder is None:
            return _select_with_mmr(records, top_k=top_k)

        valid_queries = [q.strip() for q in queries if q and q.strip()]
        if not valid_queries:
            return records[:top_k]

        # Keep total CrossEncoder (query, doc) pairs <= 24 for fast CPU reranking
        scored_queries = valid_queries
        scored_records = records
        if len(scored_queries) > 1 and len(scored_queries) * len(scored_records) > 24:
            scored_queries = [scored_queries[0]]
        if len(scored_records) > 24:
            scored_records = scored_records[:24]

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
            return _select_with_mmr(records, top_k=top_k)

        enriched: list[dict] = []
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
            enriched.append(item)

        enriched.sort(key=lambda r: (r["confidence"], r["rerank_score"], r["wrrf_score"]), reverse=True)
        top1_conf = float(enriched[0]["confidence"])

        if top1_conf < 0.10:
            # Mark low_confidence so synthesizer can abstain instead of hallucinating from noise
            out = _select_with_mmr(enriched, top_k=min(1, top_k))
            for r in out:
                r["low_confidence"] = True
        else:
            # Relative-margin sigmoid filter: keep confidence >= 0.15 OR within 0.35 of top-1 confidence
            filtered = [
                r for i, r in enumerate(enriched)
                if i == 0 or r["confidence"] >= 0.15 or r["confidence"] >= (top1_conf - 0.35)
            ]
            out = _select_with_mmr(filtered, top_k=top_k)

        top1_after = f"{out[0].get('paper_id')}:p.{out[0].get('page_no')}" if out else "none"
        log_event(
            "retrieve.rerank",
            "ok",
            model=self.model_name,
            queries=len(valid_queries),
            candidates=len(records),
            kept=len(out),
            top_k=top_k,
            top1_before=top1_before,
            top1_after=top1_after,
            top1_confidence=round(top1_conf, 4),
            low_confidence=top1_conf < 0.10,
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        return out
