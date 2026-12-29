"""Read-only EXPLAIN QUERY PLAN + 20-query Dev sub-stage SQLite profile on corpus_local_ocr.db."""

from __future__ import annotations

import json
import math
import sqlite3
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
DB_PATH = BRUTAL_DIR / "corpus_local_ocr.db"

sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from _sandbox import assert_src_paths_sandboxed, enforce_sandbox


def pct(vals: list[float], p: float) -> float:
    xs = sorted(vals)
    if not xs:
        return 0.0
    if len(xs) == 1:
        return round(xs[0], 2)
    idx = (p / 100.0) * (len(xs) - 1)
    lo, hi = math.floor(idx), math.ceil(idx)
    if lo == hi:
        return round(xs[lo], 2)
    return round(xs[lo] * (1 - (idx - lo)) + xs[hi] * (idx - lo), 2)


def main() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data_ocr")
    assert_src_paths_sandboxed(ROOT)

    import src.corpus_db as scdb
    from src.indexer import get_embedder

    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = DB_PATH
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")
    backend._ensure_vec_cache()

    b2 = json.loads((HERE / "b2_m1_local_ocr_all_dev_val.json").read_text(encoding="utf-8"))
    all_q = {q["id"]: q for q in json.loads((BRUTAL_DIR / "queries_unified.json").read_text(encoding="utf-8"))}

    # Pick 20 Dev queries: 10 slowest by sqlite_ms + 10 representative across benchmarks
    dev_recs = [r for r in b2["records"] if r["split"] == "dev" and not r["unanswerable"]]
    slowest = sorted(dev_recs, key=lambda r: -float(r["sqlite_ms"]))[:10]
    slow_ids = {r["id"] for r in slowest}
    rep = [r for r in sorted(dev_recs, key=lambda r: r["id"]) if r["id"] not in slow_ids][:10]
    picked = slowest + rep

    sample_q = all_q[picked[0]["id"]]["query"]
    q_tokens = scdb._tokenize(sample_q, drop_stopwords=True) or scdb._tokenize(sample_q)
    fts_q = scdb._fts_or_query(q_tokens)
    tri_q = scdb._trigram_or_query(sample_q)
    pool = 40

    print("=== EXPLAIN QUERY PLAN (sample query) ===", flush=True)
    with backend._connect() as conn:
        plans = {
            "units_fts_bm25": (
                "SELECT u.id FROM units_fts f JOIN units u ON u.id = f.rowid JOIN documents d ON d.id = u.doc_id "
                "WHERE units_fts MATCH ? AND u.kind IN ('child', 'row_group') ORDER BY bm25(units_fts) ASC LIMIT ?",
                (fts_q, pool),
            ),
            "row_group_table_bm25": (
                "SELECT u.id, dt.markdown FROM units_fts f JOIN units u ON u.id = f.rowid "
                "JOIN documents d ON d.id = u.doc_id LEFT JOIN doc_tables dt ON dt.id = u.table_id "
                "WHERE units_fts MATCH ? AND u.kind = 'row_group' ORDER BY bm25(units_fts) ASC LIMIT ?",
                (fts_q, 20),
            ),
            "units_tri_trigram": (
                "SELECT u.id FROM units_tri t JOIN units u ON u.id = t.rowid JOIN documents d ON d.id = u.doc_id "
                "WHERE units_tri MATCH ? AND u.kind IN ('child', 'row_group') ORDER BY bm25(units_tri) ASC LIMIT ?",
                (tri_q, pool),
            ),
            "hydrate_unit_by_id": (
                "SELECT u.*, d.filename FROM units u JOIN documents d ON d.id = u.doc_id WHERE u.id = ?",
                (1,),
            ),
            "hydrate_neighbors": (
                "SELECT text FROM units WHERE doc_id = ? AND ordinal IN (?, ?)",
                (1, 0, 2),
            ),
            "hydrate_page_tables": (
                "SELECT markdown FROM doc_tables WHERE doc_id = ? AND page_no = ? ORDER BY id ASC",
                (1, 1),
            ),
            "hydrate_unit_boxes": (
                "SELECT page_no, x0, y0, x1, y1 FROM unit_boxes WHERE unit_id = ?",
                (1,),
            ),
        }
        for name, (sql, params) in plans.items():
            print(f"\n[{name}]", flush=True)
            for row in conn.execute("EXPLAIN QUERY PLAN " + sql, params).fetchall():
                print("  ", tuple(row), flush=True)

    # Time each sub-stage across the 20 Dev queries
    emb = get_embedder()
    times = {k: [] for k in ("vec_dot_ms", "bm25_ms", "table_ms", "trigram_ms", "hydrate_ms", "full_rl_ms")}
    orig_rl = backend.retrieve_local
    for r in picked:
        q_text = all_q[r["id"]]["query"]
        q_emb = list(emb.embed([q_text]))[0].tolist()
        q_vec = np.asarray(q_emb, dtype=np.float32)
        q_unit = q_vec / (float(np.linalg.norm(q_vec)) or 1.0)
        toks = scdb._tokenize(q_text, drop_stopwords=True) or scdb._tokenize(q_text)
        fq = scdb._fts_or_query(toks)
        tq = scdb._trigram_or_query(q_text)

        t0 = time.perf_counter()
        _ = np.argsort(backend._vec_norm @ q_unit)[::-1][:pool]
        tv = (time.perf_counter() - t0) * 1000.0

        with backend._connect() as conn:
            t0 = time.perf_counter()
            if fq:
                conn.execute(
                    "SELECT u.id FROM units_fts f JOIN units u ON u.id=f.rowid JOIN documents d ON d.id=u.doc_id "
                    "WHERE units_fts MATCH ? AND u.kind IN ('child','row_group') ORDER BY bm25(units_fts) ASC LIMIT ?",
                    (fq, pool),
                ).fetchall()
            tb = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            if fq:
                conn.execute(
                    "SELECT u.id FROM units_fts f JOIN units u ON u.id=f.rowid JOIN documents d ON d.id=u.doc_id "
                    "LEFT JOIN doc_tables dt ON dt.id=u.table_id "
                    "WHERE units_fts MATCH ? AND u.kind='row_group' ORDER BY bm25(units_fts) ASC LIMIT ?",
                    (fq, 20),
                ).fetchall()
            tt = (time.perf_counter() - t0) * 1000.0

            t0 = time.perf_counter()
            if backend._has_trigram and tq:
                conn.execute(
                    "SELECT u.id FROM units_tri t JOIN units u ON u.id=t.rowid JOIN documents d ON d.id=u.doc_id "
                    "WHERE units_tri MATCH ? AND u.kind IN ('child','row_group') ORDER BY bm25(units_tri) ASC LIMIT ?",
                    (tq, pool),
                ).fetchall()
            ttr = (time.perf_counter() - t0) * 1000.0

        t0 = time.perf_counter()
        orig_rl(q_text, q_emb, top_k=10)
        tf = (time.perf_counter() - t0) * 1000.0
        th = max(0.0, tf - (tv + tb + tt + ttr))

        times["vec_dot_ms"].append(tv)
        times["bm25_ms"].append(tb)
        times["table_ms"].append(tt)
        times["trigram_ms"].append(ttr)
        times["hydrate_ms"].append(th)
        times["full_rl_ms"].append(tf)

    print("\n=== 20-QUERY DEV SUB-STAGE TIMINGS (corpus_local_ocr.db) ===", flush=True)
    for k, vs in times.items():
        print(f"  {k:12s} | p50={pct(vs,50):6.1f}ms | p95={pct(vs,95):6.1f}ms | mean={sum(vs)/len(vs):6.1f}ms | max={max(vs):6.1f}ms", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
