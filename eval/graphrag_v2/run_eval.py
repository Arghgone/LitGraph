"""Reproducible pure-retrieval evaluation harness for GraphRAG v2.

Runs directly against the untouched production LitGraphRetriever / SQLiteBackend
using a lightweight read-only reranker proxy to capture the exact pre-rerank
candidate pool without modifying any files under src/.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import statistics
import sys
import time
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT))

# Ensure deterministic offline FastEmbed usage without touching network if cached
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

from src.graph import SQLiteBackend
from src.retriever import LitGraphRetriever

DEFAULT_WORKSPACE = "now"
DEFAULT_DB = ROOT / "data" / "workspaces" / DEFAULT_WORKSPACE / "corpus.db"
BUCKETS = [
    "single_paper_fact",
    "cross_paper_bridge",
    "synonym_drift",
    "corpus_synthesis",
]


def norm_text(s: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s or "").lower()).strip()


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    xs = sorted(values)
    if len(xs) == 1:
        return round(xs[0], 2)
    idx = (p / 100.0) * (len(xs) - 1)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return round(xs[lo], 2)
    frac = idx - lo
    return round(xs[lo] * (1.0 - frac) + xs[hi] * frac, 2)


class RerankerCaptureProxy:
    """Wraps production reranker to capture exact pre-rerank candidates passed to rerank_multi."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.captured_candidates: list[dict] = []

    def reset(self) -> None:
        self.captured_candidates = []

    def rerank_multi(self, sub_queries: list[str], candidates: list[dict], *args: Any, **kwargs: Any) -> list[dict]:
        # Deduplicate while preserving order across multiple calls (e.g. GRAPH mode per-paper reranks)
        seen = {str(c.get("cid") or "") for c in self.captured_candidates if c.get("cid")}
        for c in candidates or []:
            cid = str(c.get("cid") or "")
            if cid and cid in seen:
                continue
            if cid:
                seen.add(cid)
            self.captured_candidates.append(c)
        return self._inner.rerank_multi(sub_queries, candidates, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def record_body_norm(rec: dict) -> str:
    parts = [
        str(rec.get("text") or ""),
        str(rec.get("table_markdown") or ""),
        str(rec.get("full_table_md") or ""),
        str(rec.get("parent_text") or ""),
    ]
    return norm_text(" \n ".join(p for p in parts if p))


def matches_evidence(ev: dict, rec: dict) -> bool:
    """Match an evidence slot against a retrieved record.

    True iff paper_id matches AND (page_no is in ev['pages'] OR any must_contain_any
    substring appears inside the record's normalized text/table payload).
    """
    rec_pid = str(rec.get("paper_id") or "")
    ev_pid = str(ev.get("paper_id") or "")
    if not rec_pid or rec_pid != ev_pid:
        return False

    rec_page = int(rec.get("page_no") or 0)
    ev_pages = {int(p) for p in (ev.get("pages") or [])}
    if rec_page and rec_page in ev_pages:
        return True

    body = record_body_norm(rec)
    for needle in ev.get("must_contain_any") or []:
        n = norm_text(needle)
        if n and n in body:
            return True
    return False


def evaluate_item_lists(
    req_ev: list[dict],
    pre_pool: list[dict],
    final_recs: list[dict],
) -> dict[str, Any]:
    content_final = [r for r in final_recs if str(r.get("paper_id") or "") != "knowledge-graph"]
    content_pre = [r for r in pre_pool if str(r.get("paper_id") or "") != "knowledge-graph"]

    def hits_for(recs: list[dict]) -> list[bool]:
        return [any(matches_evidence(ev, r) for r in recs) for ev in req_ev]

    hits_pre = hits_for(content_pre)
    hits_5 = hits_for(content_final[:5])
    hits_8 = hits_for(content_final[:8])

    n_ev = len(req_ev)
    pre_all = 1.0 if all(hits_pre) else 0.0
    all_5 = 1.0 if all(hits_5) else 0.0
    all_8 = 1.0 if all(hits_8) else 0.0
    part_5 = sum(hits_5) / n_ev if n_ev else 0.0
    part_8 = sum(hits_8) / n_ev if n_ev else 0.0

    # Rank (1-indexed) at which each required evidence slot is first hit in final returned records
    first_ranks: list[int | None] = []
    for ev in req_ev:
        rk: int | None = None
        for idx, rec in enumerate(content_final, start=1):
            if matches_evidence(ev, rec):
                rk = idx
                break
        first_ranks.append(rk)

    hit_ranks = [rk for rk in first_ranks if rk is not None]
    mrr_first = (1.0 / min(hit_ranks)) if hit_ranks else 0.0
    mrr_all = (1.0 / max(hit_ranks)) if (len(hit_ranks) == n_ev and hit_ranks) else 0.0

    # Miss diagnosis for items missed at final top-8
    diagnosis: str | None = None
    if all_8 < 1.0:
        req_papers = {str(ev["paper_id"]) for ev in req_ev}
        pre_papers = {str(r.get("paper_id") or "") for r in content_pre if r.get("paper_id")}
        hit_req_papers_in_pre = req_papers & pre_papers

        if all(hits_pre):
            diagnosis = "reranker_dropped"
        elif not hit_req_papers_in_pre:
            diagnosis = "total_retrieval_miss"
        elif len(hit_req_papers_in_pre) < len(req_papers):
            diagnosis = "missing_bridge_paper"
        else:
            diagnosis = "table_or_chunk_gap"

    missing_papers_top8 = sorted(
        {str(ev["paper_id"]) for ev, ok in zip(req_ev, hits_8) if not ok}
    )
    missing_papers_pre = sorted(
        {str(ev["paper_id"]) for ev in req_ev if str(ev["paper_id"]) not in {str(r.get("paper_id") or "") for r in content_pre}}
    )

    return {
        "all_evidence_recall@5": all_5,
        "all_evidence_recall@8": all_8,
        "partial_evidence_recall@5": round(part_5, 4),
        "partial_evidence_recall@8": round(part_8, 4),
        "mrr_first_hit": round(mrr_first, 4),
        "mrr_all_hits": round(mrr_all, 4),
        "pre_rerank_all_evidence_recall": pre_all,
        "diagnosis": diagnosis,
        "n_required_evidence": n_ev,
        "pre_pool_size": len(content_pre),
        "final_count": len(content_final),
        "missing_papers_top8": missing_papers_top8,
        "missing_papers_pre": missing_papers_pre,
        "top8_papers": [str(r.get("paper_id") or "") for r in content_final[:8]],
    }


def aggregate_metrics(rows: list[dict[str, Any]], all_latencies: list[float]) -> dict[str, Any]:
    if not rows:
        return {}
    n = len(rows)
    diag = Counter(r["diagnosis"] for r in rows if r["diagnosis"])
    return {
        "count": n,
        "all_evidence_recall@5": round(sum(r["all_evidence_recall@5"] for r in rows) / n, 4),
        "all_evidence_recall@8": round(sum(r["all_evidence_recall@8"] for r in rows) / n, 4),
        "partial_evidence_recall@5": round(sum(r["partial_evidence_recall@5"] for r in rows) / n, 4),
        "partial_evidence_recall@8": round(sum(r["partial_evidence_recall@8"] for r in rows) / n, 4),
        "mrr_first_hit": round(sum(r["mrr_first_hit"] for r in rows) / n, 4),
        "mrr_all_hits": round(sum(r["mrr_all_hits"] for r in rows) / n, 4),
        "pre_rerank_all_evidence_recall": round(sum(r["pre_rerank_all_evidence_recall"] for r in rows) / n, 4),
        "miss_diagnosis": {
            "reranker_dropped": diag.get("reranker_dropped", 0),
            "missing_bridge_paper": diag.get("missing_bridge_paper", 0),
            "total_retrieval_miss": diag.get("total_retrieval_miss", 0),
            "table_or_chunk_gap": diag.get("table_or_chunk_gap", 0),
        },
        "total_misses_at_8": sum(diag.values()),
        "latency_p50_ms": percentile(all_latencies, 50),
        "latency_p95_ms": percentile(all_latencies, 95),
    }


def run_split(
    retriever: LitGraphRetriever,
    proxy: RerankerCaptureProxy,
    items: list[dict],
    repeats: int,
) -> dict[str, Any]:
    per_item: list[dict[str, Any]] = []
    bucket_rows: dict[str, list[dict[str, Any]]] = defaultdict(list)
    bucket_lat: dict[str, list[float]] = defaultdict(list)
    overall_lat: list[float] = []

    for idx, item in enumerate(items, start=1):
        latencies: list[float] = []
        last_eval: dict[str, Any] = {}
        last_mode = ""
        last_stage: dict[str, Any] = {}

        for _ in range(repeats):
            proxy.reset()
            t0 = time.perf_counter()
            payload = retriever.retrieve(item["query"])
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            latencies.append(elapsed_ms)

            pre_pool = proxy.captured_candidates
            final_recs = payload.get("records") or []
            if not pre_pool:
                # If reranker was skipped/disabled, fall back to final records as pool
                pre_pool = final_recs

            last_eval = evaluate_item_lists(item["required_evidence"], pre_pool, final_recs)
            last_mode = str(payload.get("mode") or "")
            last_stage = dict(payload.get("stage_ms") or {})

        bucket = item["bucket"]
        overall_lat.extend(latencies)
        bucket_lat[bucket].extend(latencies)

        rec = {
            "id": item["id"],
            "bucket": bucket,
            "split": item["split"],
            "query": item["query"],
            "mode": last_mode,
            "latency_ms_runs": [round(x, 2) for x in latencies],
            "latency_median_ms": round(statistics.median(latencies), 2),
            "stage_ms_last": last_stage,
            **last_eval,
        }
        per_item.append(rec)
        bucket_rows[bucket].append(rec)

        if idx % 10 == 0 or idx == len(items):
            print(f"  [{item['split']}] {idx}/{len(items)} done", flush=True)

    by_bucket = {
        b: aggregate_metrics(bucket_rows[b], bucket_lat[b])
        for b in BUCKETS
        if bucket_rows.get(b)
    }
    overall = aggregate_metrics(per_item, overall_lat)
    return {
        "overall": overall,
        "by_bucket": by_bucket,
        "items": per_item,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run GraphRAG v2 retrieval baseline evaluation.")
    parser.add_argument("--workspace", type=str, default=DEFAULT_WORKSPACE)
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--split", choices=["dev", "holdout", "all"], default="all")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--out", type=Path, default=HERE / "baseline_m0.json")
    parser.add_argument("--dev", type=Path, default=HERE / "dataset_dev.json")
    parser.add_argument("--holdout", type=Path, default=HERE / "dataset_holdout.json")
    args = parser.parse_args()

    if not args.db.exists():
        print(f"ERROR: corpus.db not found at {args.db}", file=sys.stderr)
        return 1

    backend = SQLiteBackend(workspace_id=args.workspace)
    retriever = LitGraphRetriever(backend=backend)
    proxy = RerankerCaptureProxy(retriever.reranker)
    retriever.reranker = proxy

    try:
        # 1 warmup query (excluded from latency metrics)
        print("Running 1 warmup query...", flush=True)
        proxy.reset()
        retriever.retrieve("What datasets and cohorts are used in the ICU EHR papers?")

        results: dict[str, Any] = {
            "meta": {
                "db_path": str(args.db),
                "paper_count": len(backend.indexed_paper_ids()),
                "split": args.split,
                "repeats": args.repeats,
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S"),
            },
            "splits": {},
        }

        splits_to_run: list[tuple[str, Path]] = []
        if args.split in ("dev", "all"):
            splits_to_run.append(("dev", args.dev))
        if args.split in ("holdout", "all"):
            splits_to_run.append(("holdout", args.holdout))

        for split_name, path in splits_to_run:
            items = json.loads(path.read_text(encoding="utf-8"))
            print(f"\nEvaluating split='{split_name}' ({len(items)} items, repeats={args.repeats})...", flush=True)
            results["splits"][split_name] = run_split(retriever, proxy, items, args.repeats)

        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(results, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"\nSaved evaluation report to {args.out}")
        return 0
    finally:
        backend.close()


if __name__ == "__main__":
    raise SystemExit(main())
