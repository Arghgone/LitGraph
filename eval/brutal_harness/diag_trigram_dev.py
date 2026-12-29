"""Dev-only read-only diagnostic explaining trigram-off misses & trigger rates.

ZERO src/ edits, ZERO Val/Lockbox inspection.
"""

from __future__ import annotations

import json
import os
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
from run_brutal_eval import normalize_gold_pages


def main() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data_ocr")
    assert_src_paths_sandboxed(ROOT)
    os.environ["LITGRAPH_ENABLE_TRIGRAM"] = "0"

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
    emb = get_embedder()

    r_on = json.loads((HERE / "b2_m1_local_ocr_all_dev_val.json").read_text(encoding="utf-8"))
    r_off = json.loads((HERE / "b2_m1_local_ocr_notri_all_dev_val.json").read_text(encoding="utf-8"))
    all_q = {q["id"]: q for q in json.loads((BRUTAL_DIR / "queries_unified.json").read_text(encoding="utf-8"))}

    on_dev = {r["id"]: r for r in r_on["records"] if r["split"] == "dev"}
    off_dev = {r["id"]: r for r in r_off["records"] if r["split"] == "dev"}

    # 1. Dev queries where ON hit@8 and OFF missed@8
    lost_r8 = []
    for qid, ron in on_dev.items():
        if ron["unanswerable"]:
            continue
        roff = off_dev[qid]
        k = "doc_recall@8" if ron["benchmark"] == "openragbench" else "page_recall@8"
        if ron[k] >= 1.0 and roff[k] < 1.0:
            lost_r8.append((qid, ron, roff))

    # Top 5 Dev ViDoRe ndcg@10 drops
    ndcg_drops = []
    for qid, ron in on_dev.items():
        if ron["benchmark"] != "vidore_v3" or ron["unanswerable"]:
            continue
        roff = off_dev[qid]
        d = float(roff["ndcg@10"]) - float(ron["ndcg@10"])
        if d < -1e-9:
            ndcg_drops.append((d, qid, ron, roff))
    ndcg_drops.sort(key=lambda x: x[0])
    top5_ndcg = ndcg_drops[:5]

    print(f"=== 1. DEV LOST @8 (ON=1, OFF=0): {len(lost_r8)} queries ===", flush=True)
    inspect_ids = [(qid, "lost_r8", float(off_dev[qid]["ndcg@10"]) - float(on_dev[qid]["ndcg@10"])) for qid, _, _ in lost_r8]
    seen = {x[0] for x in inspect_ids}
    for d, qid, _, _ in top5_ndcg:
        if qid not in seen:
            inspect_ids.append((qid, "top5_ndcg_drop", d))
            seen.add(qid)

    def _fts_count(conn, tok: str) -> int:
        try:
            q_expr = f'"{tok}"'
            return conn.execute(
                "SELECT COUNT(*) FROM units_fts WHERE units_fts MATCH ?", (q_expr,)
            ).fetchone()[0]
        except Exception:
            return 0

    def _tri_hits_for_tok(conn, tok: str, gold_pairs: set[tuple[str, int]], pool: int = 40) -> tuple[int, bool, float]:
        t0 = time.perf_counter()
        if len(tok) < 3:
            return 0, False, 0.0
        try:
            rows = conn.execute(
                "SELECT d.filename, u.page_no FROM units_tri t "
                "JOIN units u ON u.id=t.rowid JOIN documents d ON d.id=u.doc_id "
                "WHERE units_tri MATCH ? AND u.kind IN ('child','row_group') "
                "ORDER BY bm25(units_tri) ASC LIMIT ?",
                (f'"{tok}"', pool),
            ).fetchall()
            ms = (time.perf_counter() - t0) * 1000.0
            hit_gold = any((str(fn), int(pno)) in gold_pairs for fn, pno in rows)
            return len(rows), hit_gold, ms
        except Exception:
            return 0, False, (time.perf_counter() - t0) * 1000.0

    with backend._connect() as conn:
        for qid, tag, d_ndcg in inspect_ids:
            q = all_q[qid]
            bm = q["benchmark"]
            qt = str(q.get("query") or "")
            q_emb = list(emb.embed([qt]))[0].tolist()
            q_vec = np.asarray(q_emb, dtype=np.float32)
            q_unit = q_vec / (float(np.linalg.norm(q_vec)) or 1.0)
            cos_all = backend._vec_norm @ q_unit
            vec_top1 = float(np.max(cos_all)) if len(cos_all) else 0.0
            # Gold pairs
            gold_pairs: set[tuple[str, int]] = set()
            for ev in q.get("required_evidence") or []:
                fn = str(ev.get("pdf_filename") or "")
                for pg in normalize_gold_pages(bm, ev.get("pages") or []):
                    gold_pairs.add((fn, pg))
            toks = scdb._tokenize(qt, drop_stopwords=True) or scdb._tokenize(qt)
            fts_q = scdb._fts_or_query(toks)
            bm25_hits = 0
            bm25_gold = False
            if fts_q:
                rows = conn.execute(
                    "SELECT d.filename, u.page_no FROM units_fts f "
                    "JOIN units u ON u.id=f.rowid JOIN documents d ON d.id=u.doc_id "
                    "WHERE units_fts MATCH ? AND u.kind IN ('child','row_group') "
                    "ORDER BY bm25(units_fts) ASC LIMIT 40",
                    (fts_q,),
                ).fetchall()
                bm25_hits = len(rows)
                bm25_gold = any((str(fn), int(pno)) in gold_pairs for fn, pno in rows)

            # Check each token's FTS df and trigram gold hit
            tok_info = []
            tri_any_gold = False
            for tk in toks[:8]:
                df = _fts_count(conn, tk)
                n_tri, g_tri, _ms = _tri_hits_for_tok(conn, tk, gold_pairs, pool=40)
                if g_tri:
                    tri_any_gold = True
                tok_info.append(f"{tk}(df={df}{'*G' if g_tri else ''})")

            reason = "tri_direct_gold" if (tri_any_gold and not bm25_gold) else ("rrf_2nd_vote" if tri_any_gold else "indirect/other")
            print(f"\n[{tag}] {qid} | {bm} | d_ndcg={d_ndcg:+.4f}", flush=True)
            print(f"  Q: {qt[:130]}", flush=True)
            print(f"  bm25_hits={bm25_hits} (gold_in_bm25={bm25_gold}) | vec_top1_cos={vec_top1:.4f} | tri_gold={tri_any_gold} -> {reason}", flush=True)
            print(f"  tokens: {', '.join(tok_info)}", flush=True)

        # 3. Across ALL 369 Dev queries: trigger rates & rare-token trigram speed
        print("\n=== 3. TRIGGER RATES ACROSS ALL 369 DEV QUERIES ===", flush=True)
        dev_ids = sorted(on_dev.keys())
        dev_texts = [str(all_q[qid].get("query") or "") for qid in dev_ids]
        dev_embs = [e.tolist() for e in emb.embed(dev_texts, batch_size=32)]

        trig_bm25_lt5 = 0
        trig_cos_lt60 = 0
        trig_rare_tok = 0
        rare_tok_tri_ms: list[float] = []
        rare_tok_counts: list[int] = []
        full_tri_ms: list[float] = []

        for idx, (qid, qt, qe) in enumerate(zip(dev_ids, dev_texts, dev_embs)):
            q_vec = np.asarray(qe, dtype=np.float32)
            q_unit = q_vec / (float(np.linalg.norm(q_vec)) or 1.0)
            top1_c = float(np.max(backend._vec_norm @ q_unit))
            if top1_c < 0.60:
                trig_cos_lt60 += 1

            toks = scdb._tokenize(qt, drop_stopwords=True) or scdb._tokenize(qt)
            fq = scdb._fts_or_query(toks)
            bh = 0
            if fq:
                bh = len(conn.execute(
                    "SELECT f.rowid FROM units_fts f JOIN units u ON u.id=f.rowid "
                    "WHERE units_fts MATCH ? AND u.kind IN ('child','row_group') LIMIT 40",
                    (fq,),
                ).fetchall())
            if bh < 5:
                trig_bm25_lt5 += 1

            rare = [tk for tk in toks if len(tk) >= 3 and _fts_count(conn, tk) < 20]
            rare_tok_counts.append(len(rare))
            if rare:
                trig_rare_tok += 1
                if len(rare_tok_tri_ms) < 40:
                    rt_expr = " OR ".join(f'"{tk}"' for tk in rare[:2])
                    t0 = time.perf_counter()
                    conn.execute(
                        "SELECT t.rowid FROM units_tri t WHERE units_tri MATCH ? ORDER BY bm25(units_tri) ASC LIMIT 40",
                        (rt_expr,),
                    ).fetchall()
                    rare_tok_tri_ms.append((time.perf_counter() - t0) * 1000.0)
            if len(full_tri_ms) < 40:
                tq = scdb._trigram_or_query(qt)
                if tq:
                    t0 = time.perf_counter()
                    conn.execute(
                        "SELECT t.rowid FROM units_tri t WHERE units_tri MATCH ? ORDER BY bm25(units_tri) ASC LIMIT 40",
                        (tq,),
                    ).fetchall()
                    full_tri_ms.append((time.perf_counter() - t0) * 1000.0)

        n = len(dev_ids)
        rare_tok_tri_ms.sort()
        full_tri_ms.sort()
        p50_rare = rare_tok_tri_ms[len(rare_tok_tri_ms) // 2] if rare_tok_tri_ms else 0.0
        p50_full = full_tri_ms[len(full_tri_ms) // 2] if full_tri_ms else 0.0
        print(f"  (a) len(bm25_hits) < 5 : {trig_bm25_lt5}/{n} ({100*trig_bm25_lt5/n:.1f}%)", flush=True)
        print(f"  (b) vec_top1_cos < 0.60: {trig_cos_lt60}/{n} ({100*trig_cos_lt60/n:.1f}%)", flush=True)
        print(f"  (c) rare tok (df<20)   : {trig_rare_tok}/{n} ({100*trig_rare_tok/n:.1f}%) | avg rare toks={sum(rare_tok_counts)/n:.2f}", flush=True)
        print(f"  Speed (sample n=40): rare(1-2 tok) tri p50={p50_rare:.1f}ms vs full-query tri p50={p50_full:.1f}ms", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
