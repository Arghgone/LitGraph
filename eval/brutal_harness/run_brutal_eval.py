"""Diagnostic Retrieval Evaluation Harness for brutal_mixed_60 (Stage 0.3, 2, 3.5).

Works identically against:
  - feat/graphrag-v2 (M1): run from D:/Litgraph
  - main (7db8bc3):        run with --repo-root D:/Litgraph_main_eval

Strict rules enforced:
  - Sets LITGRAPH_DATA_DIR strictly inside eval/brutal_mixed_60/ and asserts all src paths.
  - Refuses --split lockbox unless --unlock-lockbox-step7 is explicitly passed.
  - Checkpoints every 25 queries to <out>.ckpt.jsonl (resumable).
  - Page-index normalization (queries_unified.json left untouched on disk):
      * vidore_v3:       gold page p -> {p+1}, except ambiguous p==1 -> {1, 2}
      * mmlongbench_doc: gold page p -> {max(1, p)}
  - Dev-only failure triage (parse | retrieve | rank); val prints aggregate metrics only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import pickle
import re
import sqlite3
import sys
import threading
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_REPO_ROOT = HERE.parents[1]
BRUTAL_DIR = (DEFAULT_REPO_ROOT / "eval" / "brutal_mixed_60").resolve()


def _parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo-root", default=str(DEFAULT_REPO_ROOT))
    ap.add_argument("--db", default=str(BRUTAL_DIR / "corpus_local.db"))
    ap.add_argument("--sandbox-data", default=str(BRUTAL_DIR / "_sandbox_data"))
    ap.add_argument("--panel", choices=["fast_180", "all_dev_val", "smoke"], default="fast_180")
    ap.add_argument("--split", choices=["dev", "val", "dev_val", "lockbox"], default="dev_val")
    ap.add_argument("--unlock-lockbox-step7", action="store_true")
    ap.add_argument("--out", required=True)
    ap.add_argument("--label", default="run")
    ap.add_argument("--smoke-pdfs", default="")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--no-resume", action="store_true")
    ap.add_argument("--sqlite-cache", default="", help="Optional path to eval-only SQLite KV cache DB")
    return ap.parse_args()


def _canonicalize_for_key(obj: Any) -> Any:
    """Convert args/kwargs (including numpy arrays) into a deterministic JSON-serializable structure."""
    if obj is None or isinstance(obj, (bool, int, float, str)):
        return obj
    if isinstance(obj, (list, tuple)):
        return [_canonicalize_for_key(x) for x in obj]
    if isinstance(obj, (set, frozenset)):
        items = [_canonicalize_for_key(x) for x in obj]
        return {"__set__": sorted(items, key=lambda x: json.dumps(x, sort_keys=True, default=str))}
    if isinstance(obj, dict):
        return {str(k): _canonicalize_for_key(v) for k, v in sorted(obj.items(), key=lambda kv: str(kv[0]))}
    if isinstance(obj, (bytes, bytearray)):
        return {"__bytes__": hashlib.sha256(bytes(obj)).hexdigest()}
    if hasattr(obj, "tobytes") and hasattr(obj, "shape") and hasattr(obj, "dtype"):
        raw = obj.tobytes()
        return {
            "__ndarray__": True,
            "shape": list(obj.shape),
            "dtype": str(obj.dtype),
            "sha256": hashlib.sha256(raw).hexdigest(),
        }
    return {"__repr__": repr(obj)}


class EvalSQLiteCache:
    """Eval-only SQLite KV cache for backend.retrieve_local & backend.hydrate_units (never used in src/)."""

    def __init__(self, cache_path: Path, corpus_db_path: Path) -> None:
        self.cache_path = cache_path
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        st = corpus_db_path.stat()
        self.db_size = int(st.st_size)
        self.db_mtime_ns = int(st.st_mtime_ns)
        self.hits = 0
        self.misses = 0
        self._conn = sqlite3.connect(str(self.cache_path), timeout=30)
        self._conn.execute(
            "CREATE TABLE IF NOT EXISTS kv_cache (key TEXT PRIMARY KEY, payload BLOB NOT NULL)"
        )
        self._conn.commit()

    def make_key(self, method_name: str, args: tuple[Any, ...], kwargs: dict[str, Any]) -> str:
        doc = {
            "db_size": self.db_size,
            "db_mtime_ns": self.db_mtime_ns,
            "method": method_name,
            "args": _canonicalize_for_key(args),
            "kwargs": _canonicalize_for_key(kwargs),
        }
        raw = json.dumps(doc, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
        return hashlib.sha256(raw).hexdigest()

    def get(self, key: str) -> tuple[Any, float] | None:
        row = self._conn.execute("SELECT payload FROM kv_cache WHERE key = ?", (key,)).fetchone()
        if row is None:
            self.misses += 1
            return None
        self.hits += 1
        return pickle.loads(row[0])

    def put(self, key: str, result: Any, elapsed_ms: float) -> None:
        blob = pickle.dumps((result, float(elapsed_ms)), protocol=pickle.HIGHEST_PROTOCOL)
        self._conn.execute(
            "INSERT OR REPLACE INTO kv_cache (key, payload) VALUES (?, ?)",
            (key, sqlite3.Binary(blob)),
        )
        self._conn.commit()

    def count(self) -> int:
        row = self._conn.execute("SELECT COUNT(*) FROM kv_cache").fetchone()
        return int(row[0]) if row else 0

    def close(self) -> None:
        try:
            self._conn.close()
        except Exception:
            pass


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


def normalize_gold_pages(benchmark: str, pages: list[Any]) -> set[int]:
    """Return 1-indexed gold PDF page numbers (queries_unified.json is natively 1-indexed).

    Only clamps max(1, p) for the lone MMLB page==0 entry.
    """
    out: set[int] = set()
    for raw in pages or []:
        if not isinstance(raw, (int, float)):
            continue
        p = int(raw)
        if benchmark == "mmlongbench_doc":
            out.add(max(1, p))
        elif p >= 1:
            out.add(p)
    return out


def compute_auroc(pos_scores: list[float], neg_scores: list[float]) -> float | None:
    """AUROC where higher score = more likely ANSWERABLE (pos=answerable, neg=unanswerable)."""
    if not pos_scores or not neg_scores:
        return None
    wins = 0.0
    total = len(pos_scores) * len(neg_scores)
    for ps in pos_scores:
        for ns in neg_scores:
            if ps > ns:
                wins += 1.0
            elif ps == ns:
                wins += 0.5
    return round(wins / total, 4)


def modality_tag(q: dict) -> str:
    raw = str(q.get("source_modality") or "").lower()
    qt = str(q.get("query_type") or "").lower()
    ev_pages = set()
    for ev in q.get("required_evidence") or []:
        ev_pages.update(ev.get("pages") or [])
    if len(ev_pages) > 1 and q.get("benchmark") == "mmlongbench_doc":
        return "cross_page"
    if "table" in raw and "chart" not in raw and "figure" not in raw:
        return "Table"
    if "chart" in raw or "figure" in raw:
        return "Chart/Figure"
    if "image" in raw:
        return "Image"
    if "layout" in raw:
        return "Layout"
    if "text" in raw:
        return "Pure-text"
    return qt or "other"


class RerankerCaptureProxy:
    """Read-only proxy around production reranker capturing pre-rerank pool & rerank_ms."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.captured_candidates: list[dict] = []
        self.rerank_ms = 0.0

    def reset(self) -> None:
        self.captured_candidates = []
        self.rerank_ms = 0.0

    def rerank_multi(self, sub_queries: list[str], candidates: list[dict], *args: Any, **kwargs: Any) -> list[dict]:
        seen = {str(c.get("cid") or "") for c in self.captured_candidates if c.get("cid")}
        for c in candidates or []:
            cid = str(c.get("cid") or "")
            if cid and cid in seen:
                continue
            if cid:
                seen.add(cid)
            self.captured_candidates.append(c)
        t0 = time.perf_counter()
        res = self._inner.rerank_multi(sub_queries, candidates, *args, **kwargs)
        self.rerank_ms += (time.perf_counter() - t0) * 1000.0
        return res

    def rerank(self, query: str, candidates: list[dict], *args: Any, **kwargs: Any) -> list[dict]:
        seen = {str(c.get("cid") or "") for c in self.captured_candidates if c.get("cid")}
        for c in candidates or []:
            cid = str(c.get("cid") or "")
            if cid and cid in seen:
                continue
            if cid:
                seen.add(cid)
            self.captured_candidates.append(c)
        t0 = time.perf_counter()
        res = self._inner.rerank(query, candidates, *args, **kwargs)
        self.rerank_ms += (time.perf_counter() - t0) * 1000.0
        return res

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def build_db_page_text_index(db_path: Path) -> set[tuple[str, int]]:
    """Return set of (filename, page_no) that have non-empty parsed units in SQLite."""
    out: set[tuple[str, int]] = set()
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30)
    try:
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "units" in tables and "documents" in tables:
            for fn, pno in con.execute(
                "SELECT DISTINCT d.filename, u.page_no "
                "FROM units u JOIN documents d ON u.doc_id = d.id "
                "WHERE LENGTH(TRIM(COALESCE(u.text, ''))) > 10"
            ).fetchall():
                out.add((str(fn), int(pno or 0)))
    finally:
        con.close()
    return out


def load_queries(panel: str, split: str, smoke_pdfs: str) -> list[dict]:
    harness_dir = DEFAULT_REPO_ROOT / "eval" / "brutal_harness"
    manifest = json.loads((BRUTAL_DIR / "manifest.json").read_text(encoding="utf-8"))
    split_m = json.loads((harness_dir / "split_manifest.json").read_text(encoding="utf-8"))
    all_q = json.loads((BRUTAL_DIR / "queries_unified.json").read_text(encoding="utf-8"))

    if panel == "smoke":
        wanted = {x.strip() for x in smoke_pdfs.split(",") if x.strip()}
        out = []
        for q in all_q:
            if q.get("unanswerable"):
                continue
            evs = q.get("required_evidence") or []
            if any(ev.get("pdf_filename") in wanted for ev in evs):
                qc = dict(q)
                qc["split"] = "dev"
                qc["parent_pdfs"] = [ev.get("pdf_filename") for ev in evs if ev.get("pdf_filename")]
                out.append(qc)
        return out[:5]

    if panel == "fast_180":
        fp = json.loads((harness_dir / "fast_panel_180.json").read_text(encoding="utf-8"))
        items = []
        if split in {"dev", "dev_val"}:
            items.extend(fp["dev"])
        if split in {"val", "dev_val"}:
            items.extend(fp["val"])
        return items

    # all_dev_val
    q_to_split = split_m["query_to_split"]
    allowed = {"dev", "val"} if split == "dev_val" else {split}
    items = []
    for q in all_q:
        sp = q_to_split.get(q["id"])
        if sp not in allowed:
            continue
        qc = dict(q)
        qc["split"] = sp
        evs = q.get("required_evidence") or []
        pdfs = list(dict.fromkeys(ev.get("pdf_filename") for ev in evs if ev.get("pdf_filename")))
        if not pdfs and q.get("benchmark") == "mmlongbench_doc":
            body = str(q["id"])[len("mmlb_"):]
            stem = body.rsplit("_", 1)[0]
            for d in manifest["documents"]:
                if d["benchmark"] == "mmlongbench_doc":
                    orig = str(d.get("orig_doc_id") or "")
                    os_stem = orig[:-4] if orig.lower().endswith(".pdf") else orig
                    if os_stem == stem:
                        pdfs = [d["pdf_filename"]]
                        break
        qc["parent_pdfs"] = pdfs
        items.append(qc)
    return items


def _gold_maps(q: dict) -> tuple[set[str], dict[str, set[int]]]:
    """Return (gold_docs, {doc: normalized_1idx_gold_pages})."""
    bm = q["benchmark"]
    docs: set[str] = set()
    doc_pages: dict[str, set[int]] = defaultdict(set)
    for ev in q.get("required_evidence") or []:
        fn = str(ev.get("pdf_filename") or "")
        if not fn:
            continue
        docs.add(fn)
        if bm in {"vidore_v3", "mmlongbench_doc"}:
            doc_pages[fn].update(normalize_gold_pages(bm, ev.get("pages") or []))
    return docs, doc_pages


def score_retrieval(
    q: dict,
    pre_recs: list[dict],
    final_recs: list[dict],
    *,
    hard_neg_pdfs: set[str],
    parsed_pages: set[tuple[str, int]],
    scope_label: str,
) -> dict[str, Any]:
    bm = q["benchmark"]
    unans = bool(q.get("unanswerable"))
    gold_docs, gold_doc_pages = _gold_maps(q)

    content_pre = [r for r in pre_recs if str(r.get("paper_id") or "") != "knowledge-graph"]
    content_fin = [r for r in final_recs if str(r.get("paper_id") or "") != "knowledge-graph"]

    def _hit_doc(recs: list[dict], k: int) -> float:
        if not gold_docs:
            return 0.0
        got = {str(r.get("paper_id") or "") for r in recs[:k]}
        return 1.0 if (got & gold_docs) else 0.0

    def _hit_page(recs: list[dict], k: int) -> float:
        if not gold_doc_pages:
            return 0.0
        for r in recs[:k]:
            pid = str(r.get("paper_id") or "")
            pno = int(r.get("page_no") or 0)
            if pid in gold_doc_pages and pno in gold_doc_pages[pid]:
                return 1.0
        return 0.0

    def _ndcg_at_10(recs: list[dict]) -> float:
        if not gold_doc_pages:
            return 0.0
        gold_pairs = {(d, p) for d, ps in gold_doc_pages.items() for p in ps}
        seen: set[tuple[str, int]] = set()
        dcg = 0.0
        rank = 0
        for r in recs:
            pid = str(r.get("paper_id") or "")
            pno = int(r.get("page_no") or 0)
            pair = (pid, pno)
            if pair in seen:
                continue
            seen.add(pair)
            rank += 1
            if pair in gold_pairs:
                dcg += 1.0 / math.log2(rank + 1)
            if rank >= 10:
                break
        # Ideal DCG
        n_rel = min(10, len(gold_pairs))
        idcg = sum(1.0 / math.log2(i + 2) for i in range(n_rel))
        return round(dcg / idcg, 4) if idcg > 0 else 0.0

    def _doc_mrr(recs: list[dict]) -> float:
        if not gold_docs:
            return 0.0
        seen: set[str] = set()
        rank = 0
        for r in recs:
            pid = str(r.get("paper_id") or "")
            if not pid or pid in seen:
                continue
            seen.add(pid)
            rank += 1
            if pid in gold_docs:
                return round(1.0 / rank, 4)
        return 0.0

    top1_conf = float(content_fin[0].get("confidence") or 0.0) if content_fin else 0.0
    top1_score = float(content_fin[0].get("rerank_score") or 0.0) if content_fin else -99.0
    low_conf = bool(content_fin[0].get("low_confidence")) if content_fin else True
    hn_intrusion_8 = 1.0 if any(str(r.get("paper_id") or "") in hard_neg_pdfs for r in content_fin[:8]) else 0.0

    doc_r5 = _hit_doc(content_fin, 5)
    doc_r8 = _hit_doc(content_fin, 8)
    page_r5 = _hit_page(content_fin, 5)
    page_r8 = _hit_page(content_fin, 8)
    pre_doc_r = _hit_doc(content_pre, len(content_pre))
    pre_page_r = _hit_page(content_pre, len(content_pre))
    ndcg10 = _ndcg_at_10(content_fin)
    doc_mrr = _doc_mrr(content_fin)

    # Failure triage (computed per record; only printed/aggregated for DEV!)
    triage = None
    if not unans:
        missed = (doc_r8 < 1.0) if bm == "openragbench" else (page_r8 < 1.0)
        if missed:
            if bm in {"vidore_v3", "mmlongbench_doc"}:
                if not gold_doc_pages:
                    # Whole-document query with pages==[] in source annotations
                    has_doc_units = any(d == pid for (pid, _pno) in parsed_pages for d in gold_docs)
                    triage = "whole_doc_no_page" if has_doc_units else "parse"
                else:
                    any_gold_parsed = any(
                        (d, p) in parsed_pages for d, ps in gold_doc_pages.items() for p in ps
                    )
                    if not any_gold_parsed:
                        triage = "parse"
                    elif pre_page_r >= 1.0:
                        triage = "rank"
                    else:
                        triage = "retrieve"
            else:
                if pre_doc_r >= 1.0:
                    triage = "rank"
                else:
                    triage = "retrieve"

    return {
        "scope": scope_label,
        "doc_recall@5": doc_r5,
        "doc_recall@8": doc_r8,
        "page_recall@5": page_r5,
        "page_recall@8": page_r8,
        "pre_rerank_doc_recall": pre_doc_r,
        "pre_rerank_page_recall": pre_page_r,
        "ndcg@10": ndcg10,
        "doc_mrr": doc_mrr,
        "hn_intrusion@8": hn_intrusion_8,
        "top1_conf": round(top1_conf, 4),
        "top1_rerank_score": round(top1_score, 4),
        "low_conf": low_conf,
        "pre_pool_size": len(content_pre),
        "final_count": len(content_fin),
        "triage": triage,
    }


def aggregate_split(rows: list[dict], split_name: str) -> dict[str, Any]:
    if not rows:
        return {}
    by_bm: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by_bm[r["benchmark"]].append(r)

    def _mean(xs: list[dict], key: str) -> float:
        return round(sum(float(x.get(key) or 0.0) for x in xs) / len(xs), 4) if xs else 0.0

    out: dict[str, Any] = {"count": len(rows)}

    # Latency
    tot = [float(r["total_ms"]) for r in rows]
    emb = [float(r["embed_ms"]) for r in rows]
    sq = [float(r["sqlite_ms"]) for r in rows]
    rr = [float(r["rerank_ms"]) for r in rows]
    out["latency_ms"] = {
        "total_p50": percentile(tot, 50),
        "total_p95": percentile(tot, 95),
        "embed_p50": percentile(emb, 50),
        "sqlite_p50": percentile(sq, 50),
        "rerank_p50": percentile(rr, 50),
        "rerank_p95": percentile(rr, 95),
    }

    # ViDoRe v3
    v_rows = by_bm.get("vidore_v3", [])
    if v_rows:
        v_en = [r for r in v_rows if r.get("subset") != "vidore_v3_physics"]
        v_fr = [r for r in v_rows if r.get("subset") == "vidore_v3_physics"]
        def _v_block(xs: list[dict]) -> dict[str, Any]:
            if not xs:
                return {"count": 0}
            return {
                "count": len(xs),
                "ndcg@10": _mean(xs, "ndcg@10"),
                "doc_recall@8": _mean(xs, "doc_recall@8"),
                "page_recall@5": _mean(xs, "page_recall@5"),
                "page_recall@8": _mean(xs, "page_recall@8"),
                "pre_rerank_page_recall": _mean(xs, "pre_rerank_page_recall"),
            }
        out["vidore_v3"] = {
            "all": _v_block(v_rows),
            "english": _v_block(v_en),
            "french_physics": _v_block(v_fr),
        }

    # MMLongBench
    m_rows = by_bm.get("mmlongbench_doc", [])
    if m_rows:
        m_ans = [r for r in m_rows if not r["unanswerable"]]
        m_un = [r for r in m_rows if r["unanswerable"]]
        by_mod: dict[str, list[dict]] = defaultdict(list)
        for r in m_ans:
            by_mod[r.get("modality") or "other"].append(r)
        out["mmlongbench_doc"] = {
            "unscoped": {
                "count": len(m_ans),
                "doc_recall@8": round(sum(float(r["unscoped"]["doc_recall@8"]) for r in m_ans) / len(m_ans), 4) if m_ans else 0.0,
                "page_recall@8": round(sum(float(r["unscoped"]["page_recall@8"]) for r in m_ans) / len(m_ans), 4) if m_ans else 0.0,
            },
            "doc_scoped": {
                "count": len(m_ans),
                "page_recall@5": _mean(m_ans, "page_recall@5"),
                "page_recall@8": _mean(m_ans, "page_recall@8"),
                "pre_rerank_page_recall": _mean(m_ans, "pre_rerank_page_recall"),
                "by_modality": {
                    mod: {
                        "count": len(xs),
                        "page_recall@5": _mean(xs, "page_recall@5"),
                        "page_recall@8": _mean(xs, "page_recall@8"),
                        "pre_rerank_page_recall": _mean(xs, "pre_rerank_page_recall"),
                    }
                    for mod, xs in sorted(by_mod.items())
                },
            },
            "unanswerable_calibration": {
                "n_ans": len(m_ans),
                "n_unans": len(m_un),
                "ans_low_conf_rate": round(sum(1 for r in m_ans if r["top1_conf"] < 0.10) / len(m_ans), 4) if m_ans else 0.0,
                "unans_low_conf_rate": round(sum(1 for r in m_un if r["top1_conf"] < 0.10) / len(m_un), 4) if m_un else 0.0,
                "ans_top1_conf_p50": percentile([r["top1_conf"] for r in m_ans], 50),
                "unans_top1_conf_p50": percentile([r["top1_conf"] for r in m_un], 50),
                "auroc": compute_auroc([r["top1_conf"] for r in m_ans], [r["top1_conf"] for r in m_un]),
            },
        }

    # OpenRAGBench
    o_rows = by_bm.get("openragbench", [])
    if o_rows:
        by_mod_o: dict[str, list[dict]] = defaultdict(list)
        for r in o_rows:
            by_mod_o[r.get("modality") or "other"].append(r)
        out["openragbench"] = {
            "count": len(o_rows),
            "doc_recall@5": _mean(o_rows, "doc_recall@5"),
            "doc_recall@8": _mean(o_rows, "doc_recall@8"),
            "doc_mrr": _mean(o_rows, "doc_mrr"),
            "pre_rerank_doc_recall": _mean(o_rows, "pre_rerank_doc_recall"),
            "hard_negative_intrusion_rate@8": _mean(o_rows, "hn_intrusion@8"),
            "by_modality": {
                mod: {
                    "count": len(xs),
                    "doc_recall@5": _mean(xs, "doc_recall@5"),
                    "doc_recall@8": _mean(xs, "doc_recall@8"),
                    "doc_mrr": _mean(xs, "doc_mrr"),
                    "hn_intrusion@8": _mean(xs, "hn_intrusion@8"),
                }
                for mod, xs in sorted(by_mod_o.items())
            },
        }

    # Overall headline (answerable queries)
    ans_all = [r for r in rows if not r["unanswerable"]]
    if ans_all:
        out["overall_answerable"] = {
            "count": len(ans_all),
            "doc_recall@8": _mean(ans_all, "doc_recall@8"),
            "page_or_doc_recall@8": round(
                sum(
                    float(r["doc_recall@8"] if r["benchmark"] == "openragbench" else r["page_recall@8"])
                    for r in ans_all
                ) / len(ans_all),
                4,
            ),
        }

    # Dev-ONLY failure triage
    if split_name == "dev":
        tc = Counter(r["triage"] for r in ans_all if r.get("triage"))
        by_bm_t: dict[str, dict[str, int]] = {}
        for bm, xs in by_bm.items():
            c = Counter(r["triage"] for r in xs if not r["unanswerable"] and r.get("triage"))
            by_bm_t[bm] = {"parse": c.get("parse", 0), "retrieve": c.get("retrieve", 0), "rank": c.get("rank", 0)}
        out["dev_failure_triage_at_8"] = {
            "overall": {
                "parse": tc.get("parse", 0),
                "retrieve": tc.get("retrieve", 0),
                "rank": tc.get("rank", 0),
                "whole_doc_no_page": tc.get("whole_doc_no_page", 0),
            },
            "by_benchmark": {
                bm: {
                    "parse": Counter(r["triage"] for r in xs if not r["unanswerable"] and r.get("triage")).get("parse", 0),
                    "retrieve": Counter(r["triage"] for r in xs if not r["unanswerable"] and r.get("triage")).get("retrieve", 0),
                    "rank": Counter(r["triage"] for r in xs if not r["unanswerable"] and r.get("triage")).get("rank", 0),
                    "whole_doc_no_page": Counter(r["triage"] for r in xs if not r["unanswerable"] and r.get("triage")).get("whole_doc_no_page", 0),
                }
                for bm, xs in by_bm.items()
            },
        }

    return out


def main() -> int:
    args = _parse_args()
    if args.split == "lockbox" and not args.unlock_lockbox_step7:
        raise RuntimeError("REFUSED: lockbox split is SEALED. Pass --unlock-lockbox-step7 only at final step 7.")

    repo_root = Path(args.repo_root).resolve()
    sys.path.insert(0, str(repo_root))
    sys.path.insert(0, str(HERE))

    from _sandbox import assert_src_paths_sandboxed, enforce_sandbox, get_ram_mb, get_vram_used_mb
    sandbox_dir = enforce_sandbox(Path(args.sandbox_data))
    paths = assert_src_paths_sandboxed(repo_root)
    print(f"[{args.label}] Sandbox verified: {paths['DATA_DIR']} | repo={repo_root}", flush=True)

    db_path = Path(args.db).resolve()
    if not db_path.exists():
        raise FileNotFoundError(f"DB not found: {db_path}")

    import src.graph as sg
    from src.corpus_db import SQLiteBackend
    from src.reranker import get_reranker
    from src.retriever import LitGraphRetriever

    # Monkey-patch timing wrappers for embed_ms / sqlite_ms (read-only, zero src edits)
    stage_t = {"embed_ms": 0.0, "sqlite_ms": 0.0, "est_sqlite_ms": 0.0}
    orig_embed_texts = sg.embed_texts

    def _timed_embed_texts(*a, **kw):
        t0 = time.perf_counter()
        res = orig_embed_texts(*a, **kw)
        stage_t["embed_ms"] += (time.perf_counter() - t0) * 1000.0
        return res

    sg.embed_texts = _timed_embed_texts
    import src.retriever as sr
    sr.embed_texts = _timed_embed_texts

    # Connect SQLiteBackend directly to args.db BEFORE __init__ runs _init_db()
    import src.corpus_db as scdb
    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = db_path
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")

    eval_cache: EvalSQLiteCache | None = None
    if str(args.sqlite_cache or "").strip():
        eval_cache = EvalSQLiteCache(Path(args.sqlite_cache).resolve(), db_path)
        print(f"[{args.label}] Eval SQLite cache enabled: {eval_cache.cache_path} (existing entries={eval_cache.count()})", flush=True)

    orig_ret_local = backend.retrieve_local
    def _timed_ret_local(*a, **kw):
        if eval_cache is not None:
            key = eval_cache.make_key("retrieve_local", a, kw)
            hit = eval_cache.get(key)
            if hit is not None:
                res, uncached_ms = hit
                stage_t["est_sqlite_ms"] += uncached_ms
                return res
            t0 = time.perf_counter()
            res = orig_ret_local(*a, **kw)
            el = (time.perf_counter() - t0) * 1000.0
            stage_t["sqlite_ms"] += el
            stage_t["est_sqlite_ms"] += el
            eval_cache.put(key, res, el)
            return res
        t0 = time.perf_counter()
        res = orig_ret_local(*a, **kw)
        stage_t["sqlite_ms"] += (time.perf_counter() - t0) * 1000.0
        return res
    backend.retrieve_local = _timed_ret_local

    if eval_cache is not None and hasattr(backend, "hydrate_units"):
        orig_hydrate = backend.hydrate_units
        def _cached_hydrate(*a, **kw):
            key = eval_cache.make_key("hydrate_units", a, kw)
            hit = eval_cache.get(key)
            if hit is not None:
                res, uncached_ms = hit
                stage_t["est_sqlite_ms"] += uncached_ms
                return res
            t0 = time.perf_counter()
            res = orig_hydrate(*a, **kw)
            el = (time.perf_counter() - t0) * 1000.0
            stage_t["sqlite_ms"] += el
            stage_t["est_sqlite_ms"] += el
            eval_cache.put(key, res, el)
            return res
        backend.hydrate_units = _cached_hydrate

    inner_reranker = get_reranker()
    proxy = RerankerCaptureProxy(inner_reranker)
    retriever = LitGraphRetriever(backend=backend, reranker=proxy)

    manifest = json.loads((BRUTAL_DIR / "manifest.json").read_text(encoding="utf-8"))
    hard_neg_pdfs = {d["pdf_filename"] for d in manifest["documents"] if d.get("role") == "hard_negative"}
    parsed_pages = build_db_page_text_index(db_path)

    queries = load_queries(args.panel, args.split, args.smoke_pdfs)
    if args.limit and args.limit > 0:
        queries = queries[: args.limit]
    print(f"[{args.label}] Loaded {len(queries)} queries (panel={args.panel}, split={args.split}, db={db_path.name})", flush=True)

    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ckpt_path = out_path.with_suffix(".ckpt.jsonl")

    done_rows: dict[str, dict[str, Any]] = {}
    if ckpt_path.exists() and not args.no_resume:
        for line in ckpt_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            done_rows[r["id"]] = r
        print(f"[{args.label}] Resumed {len(done_rows)} rows from {ckpt_path.name}", flush=True)

    peak_ram = get_ram_mb()
    peak_vram = get_vram_used_mb()
    new_buf: list[dict[str, Any]] = []
    t_all = time.perf_counter()

    for idx, q in enumerate(queries, start=1):
        qid = q["id"]
        if qid in done_rows:
            continue

        bm = q["benchmark"]
        q_text = str(q.get("query") or "")
        parent_pdfs = q.get("parent_pdfs") or []

        def _exec_one(active_pids: list[str] | None, scope_label: str) -> tuple[dict[str, Any], float, float, float, float, float]:
            proxy.reset()
            stage_t["embed_ms"] = 0.0
            stage_t["sqlite_ms"] = 0.0
            stage_t["est_sqlite_ms"] = 0.0
            t0 = time.perf_counter()
            res = retriever.retrieve(
                q_text,
                top_k=10,
                rerank=True,
                decompose=True,
                active_paper_ids=active_pids,
            )
            tot_ms = (time.perf_counter() - t0) * 1000.0
            fin = res.get("evidence") or res.get("records") or []
            pre = proxy.captured_candidates or fin
            sc = score_retrieval(
                q, pre, fin,
                hard_neg_pdfs=hard_neg_pdfs,
                parsed_pages=parsed_pages,
                scope_label=scope_label,
            )
            return sc, tot_ms, stage_t["embed_ms"], stage_t["sqlite_ms"], stage_t["est_sqlite_ms"], proxy.rerank_ms

        unscoped_sc = None
        if bm == "mmlongbench_doc" and parent_pdfs:
            # Primary = doc-scoped (and also record unscoped for answerables)
            primary_sc, tot_ms, emb_ms, sq_ms, est_sq_ms, rr_ms = _exec_one(parent_pdfs, "doc_scoped")
            if not q.get("unanswerable"):
                unscoped_sc, _, _, _, _, _ = _exec_one(None, "unscoped")
        else:
            primary_sc, tot_ms, emb_ms, sq_ms, est_sq_ms, rr_ms = _exec_one(None, "corpus_wide")

        row = {
            "id": qid,
            "split": q["split"],
            "benchmark": bm,
            "subset": q.get("subset"),
            "modality": modality_tag(q),
            "unanswerable": bool(q.get("unanswerable")),
            "total_ms": round(tot_ms, 1),
            "embed_ms": round(emb_ms, 1),
            "sqlite_ms": round(sq_ms, 1),
            "est_sqlite_ms": round(est_sq_ms, 1),
            "rerank_ms": round(rr_ms, 1),
            **primary_sc,
        }
        if unscoped_sc is not None:
            row["unscoped"] = {
                "doc_recall@8": unscoped_sc["doc_recall@8"],
                "page_recall@8": unscoped_sc["page_recall@8"],
            }
        done_rows[qid] = row
        new_buf.append(row)

        if idx % 25 == 0 or idx == len(queries):
            with ckpt_path.open("a", encoding="utf-8") as f:
                for br in new_buf:
                    f.write(json.dumps(br, ensure_ascii=False) + "\n")
            new_buf.clear()
            peak_ram = max(peak_ram, get_ram_mb())
            peak_vram = max(peak_vram, get_vram_used_mb())
            el = time.perf_counter() - t_all
            print(f"[{args.label}] {idx}/{len(queries)} done ({el:.1f}s elapsed, RAM={peak_ram}MB, VRAM={peak_vram}MB)", flush=True)

    ordered_rows = [done_rows[q["id"]] for q in queries if q["id"] in done_rows]
    dev_rows = [r for r in ordered_rows if r["split"] == "dev"]
    val_rows = [r for r in ordered_rows if r["split"] == "val"]

    cache_stats = None
    if eval_cache is not None:
        cache_stats = {
            "path": str(eval_cache.cache_path),
            "entries": eval_cache.count(),
            "hits": eval_cache.hits,
            "misses": eval_cache.misses,
        }
        print(f"[{args.label}] Eval SQLite cache stats: {cache_stats}", flush=True)
        eval_cache.close()

    report = {
        "label": args.label,
        "repo_root": str(repo_root),
        "db_path": str(db_path),
        "panel": args.panel,
        "split": args.split,
        "total_queries": len(ordered_rows),
        "peak_ram_mb": peak_ram,
        "peak_vram_mb": peak_vram,
        "wall_s": round(time.perf_counter() - t_all, 1),
        "sqlite_cache": cache_stats,
        "page_normalization": {
            "vidore_v3": "native 1-indexed in queries_unified.json",
            "mmlongbench_doc": "native 1-indexed (clamp max(1, p))",
        },
        "aggregates": {
            "dev": aggregate_split(dev_rows, "dev") if dev_rows else {},
            "val": aggregate_split(val_rows, "val") if val_rows else {},
        },
        # Per-query rows stored for paired bootstrap comparison (no gold text or val failure triage printed)
        "records": ordered_rows,
    }
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[{args.label}] Saved report to {out_path}", flush=True)
    for sp_name, agg in report["aggregates"].items():
        if not agg:
            continue
        print(f"=== {args.label} | {sp_name.upper()} (n={agg['count']}) ===", flush=True)
        print(json.dumps(agg, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
