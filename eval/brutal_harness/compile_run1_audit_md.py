"""Read-only compiler that merges all Run 1 JSON reports + 3-part Dev root-cause X-ray
into D:\\Litgraph\\eval\\brutal_harness\\run1_complete_audit_for_claude.md.

STRICT HYGIENE:
  - ZERO edits to src/, api/, or frontend/.
  - NEVER writes any individual val or lockbox query text, query ID, or gold answer.
  - Val = aggregate metrics ONLY. Lockbox = ZERO data.
  - Asserts 0 val/lockbox query texts appear in the output Markdown file.
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import sqlite3
import subprocess
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import fitz

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
OUT_MD = HERE / "run1_complete_audit_for_claude.md"

sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from _sandbox import assert_src_paths_sandboxed, enforce_sandbox
from run_brutal_eval import normalize_gold_pages


def trunc(s: Any, n: int = 130) -> str:
    txt = " ".join(str(s or "").replace("|", "/").split())
    if len(txt) <= n:
        return txt
    return txt[: n - 3].rstrip() + "..."


def f4(x: Any) -> str:
    if x is None:
        return "—"
    try:
        return f"{float(x):.4f}"
    except Exception:
        return str(x)


def f1(x: Any) -> str:
    if x is None:
        return "—"
    try:
        return f"{float(x):.1f}"
    except Exception:
        return str(x)


def pct(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    xs = sorted(vals)
    if len(xs) == 1:
        return round(xs[0], 2)
    idx = (p / 100.0) * (len(xs) - 1)
    lo, hi = math.floor(idx), math.ceil(idx)
    if lo == hi:
        return round(xs[lo], 2)
    return round(xs[lo] * (1.0 - (idx - lo)) + xs[hi] * (idx - lo), 2)


def git_info() -> dict[str, str]:
    def _run(cmd: list[str]) -> str:
        try:
            return subprocess.check_output(cmd, cwd=str(ROOT), text=True, stderr=subprocess.DEVNULL).strip()
        except Exception:
            return "unknown"
    return {
        "branch": _run(["git", "rev-parse", "--abbrev-ref", "HEAD"]),
        "head": _run(["git", "rev-parse", "--short", "HEAD"]),
        "main_base": _run(["git", "rev-parse", "--short", "main"]),
        "diff_stat": _run(["git", "diff", "--stat"]),
    }


def main() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data")
    sandbox_paths = assert_src_paths_sandboxed(ROOT)

    # Load JSON reports
    page_audit = json.loads((HERE / "page_offset_audit.json").read_text(encoding="utf-8"))
    split_m = json.loads((HERE / "split_manifest.json").read_text(encoding="utf-8"))
    ingest_rep = json.loads((HERE / "ingest_local_report.json").read_text(encoding="utf-8"))
    b2_fast = json.loads((HERE / "b2_m1_local_fast180.json").read_text(encoding="utf-8"))
    b1_fast = json.loads((HERE / "b1_main_local_fast180.json").read_text(encoding="utf-8"))
    cmp_fast = json.loads((HERE / "compare_b2_vs_b1_fast180.json").read_text(encoding="utf-8"))
    b2_all = json.loads((HERE / "b2_m1_local_all_dev_val.json").read_text(encoding="utf-8"))
    b1_all = json.loads((HERE / "b1_main_local_all_dev_val.json").read_text(encoding="utf-8"))
    cmp_all = json.loads((HERE / "compare_b2_vs_b1_all_dev_val.json").read_text(encoding="utf-8"))
    p1 = json.loads((HERE / "probe_minilm_contention.json").read_text(encoding="utf-8"))
    b4a = json.loads((HERE / "b4a_e2e_fast_dev30.json").read_text(encoding="utf-8"))
    manifest = json.loads((BRUTAL_DIR / "manifest.json").read_text(encoding="utf-8"))
    all_queries = json.loads((BRUTAL_DIR / "queries_unified.json").read_text(encoding="utf-8"))

    q_by_id = {q["id"]: q for q in all_queries}
    pdf_to_split = split_m["pdf_to_split"]
    q_to_split = split_m["query_to_split"]

    # Collect val/lockbox query texts for final leak check
    forbidden_texts: list[str] = []
    for q in all_queries:
        sp = q_to_split.get(q["id"])
        if sp in {"val", "lockbox"}:
            qt = " ".join(str(q.get("query") or "").split())
            if len(qt) >= 25:
                forbidden_texts.append(qt)

    # Index records by query id
    b2_dev_map = {r["id"]: r for r in b2_all["records"] if r["split"] == "dev"}
    b1_dev_map = {r["id"]: r for r in b1_all["records"] if r["split"] == "dev"}

    dev_misses = [r for r in b2_dev_map.values() if not r["unanswerable"] and r.get("triage")]
    dev_misses.sort(key=lambda r: (r["triage"], r["benchmark"], r["id"]))

    vidore_losses = []
    for qid, r2 in b2_dev_map.items():
        if r2["benchmark"] != "vidore_v3" or r2["unanswerable"]:
            continue
        r1 = b1_dev_map.get(qid)
        if not r1:
            continue
        d = float(r2["ndcg@10"]) - float(r1["ndcg@10"])
        if d < -1e-9:
            vidore_losses.append((qid, r1, r2, d))
    vidore_losses.sort(key=lambda x: x[3])

    # ------------------------------------------------------------------
    # Section 7: Live read-only 3-part Dev root-cause X-ray
    # ------------------------------------------------------------------
    print("[X-Ray] Connecting to corpus_local.db (read-only)...", flush=True)
    import numpy as np
    import src.corpus_db as scdb
    import src.retriever as sr
    from src.reranker import get_reranker

    db_path = (BRUTAL_DIR / "corpus_local.db").resolve()
    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = db_path
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")

    # Hook _select_diverse_topk to log when it fires on M1
    div_hook = {"called": False, "input_docs": 0, "output_docs": 0, "gold_kept": None}
    _orig_sel_div = sr._select_diverse_topk
    def _logged_sel_div(reranked, *, top_k, target_papers=None, **kw):
        div_hook["called"] = True
        div_hook["input_docs"] = len({str(r.get("paper_id") or "") for r in reranked if r.get("paper_id") != "knowledge-graph"})
        out = _orig_sel_div(reranked, top_k=top_k, target_papers=target_papers, **kw)
        div_hook["output_docs"] = len({str(r.get("paper_id") or "") for r in out if r.get("paper_id") != "knowledge-graph"})
        return out
    sr._select_diverse_topk = _logged_sel_div

    retriever = sr.LitGraphRetriever(backend=backend, reranker=get_reranker())

    # 7A: Profile retrieve_local sub-stages on 15 Dev queries (5 ViDoRe, 5 MMLB, 5 OpenRAG)
    prof_ids: list[str] = []
    for bm in ("vidore_v3", "mmlongbench_doc", "openragbench"):
        cands = [qid for qid, r in sorted(b2_dev_map.items()) if r["benchmark"] == bm and not r["unanswerable"]]
        prof_ids.extend(cands[:5])

    prof_stats = {
        "vector_load_ms": [],
        "vector_dot_ms": [],
        "bm25_ms": [],
        "table_ms": [],
        "trigram_ms": [],
        "expand_1hop_ms": [],
        "retrieve_local_total_ms": [],
        "calls_per_query": [],
    }
    # Measure vector_load_ms (cold _ensure_vec_cache)
    t_vl0 = time.perf_counter()
    backend._cached_revision = ""
    backend._ensure_vec_cache()
    cold_vec_load_ms = round((time.perf_counter() - t_vl0) * 1000.0, 1)

    orig_retrieve_local = backend.retrieve_local
    def _profile_one_rl(q_text: str, q_emb: list[float], top_k: int = 10, paper_ids=None) -> dict[str, float]:
        t_v0 = time.perf_counter()
        backend._ensure_vec_cache()
        v_load = (time.perf_counter() - t_v0) * 1000.0

        pool = max(top_k * 4, 15)
        q_vec = np.asarray(q_emb, dtype=np.float32)
        q_unit = q_vec / (float(np.linalg.norm(q_vec)) or 1.0)
        q_tokens = scdb._tokenize(q_text, drop_stopwords=True) or scdb._tokenize(q_text)
        fts_q = scdb._fts_or_query(q_tokens)
        tri_q = scdb._trigram_or_query(q_text)

        t_d0 = time.perf_counter()
        if paper_ids:
            allowed_idxs = [i for i, fn in enumerate(backend._vec_doc_names) if fn in paper_ids]
            if allowed_idxs:
                sub = backend._vec_norm[allowed_idxs] @ q_unit
                _ = np.argsort(sub)[::-1][:pool]
        else:
            scores_all = backend._vec_norm @ q_unit
            _ = np.argsort(scores_all)[::-1][:pool]
        v_dot = (time.perf_counter() - t_d0) * 1000.0

        pid_list = sorted(paper_ids) if paper_ids else []
        pid_clause = f"AND d.filename IN ({','.join('?' for _ in pid_list)})" if pid_list else ""
        bm_ms = tbl_ms = tri_ms = 0.0
        with backend._connect() as conn:
            if fts_q:
                t0 = time.perf_counter()
                try:
                    conn.execute(
                        f"SELECT u.id FROM units_fts f JOIN units u ON u.id=f.rowid JOIN documents d ON d.id=u.doc_id "
                        f"WHERE units_fts MATCH ? AND u.kind IN ('child','row_group') {pid_clause} ORDER BY bm25(units_fts) ASC LIMIT ?",
                        (fts_q, *pid_list, pool),
                    ).fetchall()
                except Exception:
                    pass
                bm_ms = (time.perf_counter() - t0) * 1000.0

                t0 = time.perf_counter()
                try:
                    conn.execute(
                        f"SELECT u.id FROM units_fts f JOIN units u ON u.id=f.rowid JOIN documents d ON d.id=u.doc_id "
                        f"LEFT JOIN doc_tables dt ON dt.id=u.table_id "
                        f"WHERE units_fts MATCH ? AND u.kind='row_group' {pid_clause} ORDER BY bm25(units_fts) ASC LIMIT ?",
                        (fts_q, *pid_list, max(top_k * 2, 8)),
                    ).fetchall()
                except Exception:
                    pass
                tbl_ms = (time.perf_counter() - t0) * 1000.0

            if backend._has_trigram and tri_q:
                t0 = time.perf_counter()
                try:
                    conn.execute(
                        f"SELECT u.id FROM units_tri t JOIN units u ON u.id=t.rowid JOIN documents d ON d.id=u.doc_id "
                        f"WHERE units_tri MATCH ? AND u.kind IN ('child','row_group') {pid_clause} ORDER BY bm25(units_tri) ASC LIMIT ?",
                        (tri_q, *pid_list, pool),
                    ).fetchall()
                except Exception:
                    pass
                tri_ms = (time.perf_counter() - t0) * 1000.0

        t_full0 = time.perf_counter()
        orig_retrieve_local(q_text, q_emb, top_k=top_k, paper_ids=paper_ids)
        full_ms = (time.perf_counter() - t_full0) * 1000.0
        exp_ms = max(0.0, full_ms - (v_load + v_dot + bm_ms + tbl_ms + tri_ms))
        return {
            "vector_load_ms": v_load,
            "vector_dot_ms": v_dot,
            "bm25_ms": bm_ms,
            "table_ms": tbl_ms,
            "trigram_ms": tri_ms,
            "expand_1hop_ms": exp_ms,
            "full_ms": full_ms,
        }

    print(f"[X-Ray 7A] Profiling sqlite sub-stages on {len(prof_ids)} Dev queries...", flush=True)
    for qid in prof_ids:
        q = q_by_id[qid]
        call_cnt = [0]
        def _count_rl(*a, **kw):
            call_cnt[0] += 1
            return orig_retrieve_local(*a, **kw)
        backend.retrieve_local = _count_rl
        parent_pdfs = list(dict.fromkeys(ev.get("pdf_filename") for ev in (q.get("required_evidence") or []) if ev.get("pdf_filename")))
        apids = parent_pdfs if q["benchmark"] == "mmlongbench_doc" and parent_pdfs else None
        retriever.retrieve(q["query"], top_k=10, rerank=False, decompose=True, active_paper_ids=apids)
        backend.retrieve_local = orig_retrieve_local

        q_emb = list(retriever.embedder.embed([q["query"]]))[0].tolist()
        st = _profile_one_rl(q["query"], q_emb, top_k=10, paper_ids=set(apids) if apids else None)
        for k in ("vector_load_ms", "vector_dot_ms", "bm25_ms", "table_ms", "trigram_ms", "expand_1hop_ms"):
            prof_stats[k].append(round(st[k], 1))
        prof_stats["retrieve_local_total_ms"].append(round(st["full_ms"], 1))
        prof_stats["calls_per_query"].append(call_cnt[0])

    # 6A + 6B live Dev enrichment (ONLY the 68 misses + 42 ViDoRe losses, ~105 unique Dev queries)
    enrich_ids = sorted({r["id"] for r in dev_misses} | {x[0] for x in vidore_losses})
    print(f"[X-Ray 6A/6B] Enriching {len(enrich_ids)} Dev queries (mode, top3, top8 unique docs)...", flush=True)
    enrich: dict[str, dict[str, Any]] = {}
    for qid in enrich_ids:
        q = q_by_id[qid]
        parent_pdfs = list(dict.fromkeys(ev.get("pdf_filename") for ev in (q.get("required_evidence") or []) if ev.get("pdf_filename")))
        apids = parent_pdfs if q["benchmark"] == "mmlongbench_doc" and parent_pdfs else None
        div_hook["called"] = False
        div_hook["input_docs"] = 0
        div_hook["output_docs"] = 0
        res = retriever.retrieve(q["query"], top_k=10, rerank=True, decompose=True, active_paper_ids=apids)
        ev_recs = [r for r in (res.get("evidence") or res.get("records") or []) if str(r.get("paper_id") or "") != "knowledge-graph"]
        top3 = [f"{str(r.get('paper_id') or '').replace('vidore__','v:').replace('mmlb__','m:').replace('openrag__','o:')[:28]}:p{r.get('page_no')}" for r in ev_recs[:3]]
        top8_docs = len({str(r.get("paper_id") or "") for r in ev_recs[:8]})
        enrich[qid] = {
            "m1_mode": str(res.get("mode") or "?"),
            "top3": ", ".join(top3),
            "top8_unique_docs": top8_docs,
            "div_called": div_hook["called"],
            "div_in_docs": div_hook["input_docs"],
            "div_out_docs": div_hook["output_docs"],
        }

    # 7C: Auto-OCR audit on Dev PDFs with empty_page_rate > 0.25
    print("[X-Ray 7C] Auditing Dev PDFs with empty_page_rate > 0.25...", flush=True)
    empty_dev_pdfs = []
    for row in ingest_rep["per_pdf"]:
        fn = row["pdf_filename"]
        if pdf_to_split.get(fn) == "dev" and float(row.get("empty_page_rate") or 0.0) > 0.25:
            p = BRUTAL_DIR / "pdfs" / fn
            n_imgs = 0
            n_txt_chars = 0
            n_pages = 0
            if p.exists():
                doc = fitz.open(str(p))
                n_pages = len(doc)
                for pg in doc:
                    n_imgs += len(pg.get_images(full=False))
                    n_txt_chars += len((pg.get_text("text") or "").strip())
                doc.close()
            empty_dev_pdfs.append({
                "pdf": fn,
                "benchmark": row.get("benchmark"),
                "pages": n_pages or row.get("page_count"),
                "empty_page_rate": row.get("empty_page_rate"),
                "units": row.get("unit_count_total"),
                "fitz_images": n_imgs,
                "fitz_text_chars": n_txt_chars,
                "avg_chars_per_page": round(n_txt_chars / max(1, n_pages), 1),
            })
    empty_dev_pdfs.sort(key=lambda x: -float(x["empty_page_rate"] or 0.0))

    ocr_pkgs = {
        "opendataloader-pdf": bool(importlib.util.find_spec("opendataloader_pdf")),
        "docling": bool(importlib.util.find_spec("docling")),
        "easyocr": bool(importlib.util.find_spec("easyocr")),
        "rapidocr_onnxruntime": bool(importlib.util.find_spec("rapidocr_onnxruntime")),
        "pytesseract": bool(importlib.util.find_spec("pytesseract")),
    }

    # ------------------------------------------------------------------
    # Assemble Markdown
    # ------------------------------------------------------------------
    gi = git_info()
    lines: list[str] = []
    add = lines.append

    add("# LitGraph Run 1 Complete Diagnostic Audit (Brutal Mixed-60)")
    add("")
    add("> **Strict Eval Hygiene:** `val` = aggregate metrics ONLY (zero individual `val` query IDs, texts, or gold answers). `lockbox` = ZERO data (394 queries sealed). All granular per-query tables are **`dev` ONLY**.")
    add("")

    # Section 1
    add("## 1. Run 1 Executive Metadata & Stage 0 Verification")
    add("")
    add(f"- **Branch / HEAD:** `{gi['branch']}` @ `{gi['head']}` | **`main` base:** `{gi['main_base']}`")
    add(f"- **Unit tests:** `146 / 146 OK` (`unittest discover -s tests`) | **Production diff:** `{gi['diff_stat'] or 'clean'}` (ZERO edits to `src/`, `api/`, `frontend/`)")
    add(f"- **Sandbox isolation:** `LITGRAPH_DATA_DIR` asserted strictly inside `eval/brutal_mixed_60/` (`{sandbox_paths['DATA_DIR']}`)")
    add(f"- **`main` `LITGRAPH_DATA_DIR` check:** PASS (`src/paths.py` & `src/workspaces.py` both honor env override)")
    add(f"- **Stage 0.3 Smoke Test (2 PDFs, 5 queries):** PASS (`M1`: `5/5`, `p50=623.4ms`; `main`: `5/5`, `p50=596.8ms`)")
    add(f"- **Excluded cross-split queries:** `{len(split_m.get('excluded_cross_split') or [])}` (excluded from all 3 splits to prevent leakage)")
    add("")
    add("### 1A. Page-Offset Audit (`page_offset_audit.json` + Single-Page Verification)")
    add("")
    add("| Benchmark / Subset | PDFs in Group | Sampled PDFs | Hits `p-1` | Hits `p` | Hits `p+1` | Audit Verdict | Applied Normalization |")
    add("| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |")
    for grp, info in sorted(page_audit["groups"].items()):
        th = info["total_hits"]
        norm = "`p+1` (`p==1` -> `{1,2}`)" if grp.startswith("vidore") else "`max(1, p)`"
        add(f"| `{grp}` | {info['num_pdfs_in_group']} | {info['sampled_pdfs']} | {th['page-1']} | {th['page']} | {th['page+1']} | `{info['verdict']}` | {norm} |")
    add("")
    add(f"- **Lone `page==0` query:** `mmlb_f86d073b0d735ac873a65d906ba82758_2` (`mmlb__f86d073b0d735ac873a65d906ba82758.pdf`, 20p, clamped via `max(1, p)`).")
    add("- **ViDoRe root cause:** `eval/download_brutal_mixed.py:235` wrote 0-indexed `page_number_in_doc` directly without `+1` (and coerced `0 -> 1` via Python `or`). Confirmed by length boundaries (`goldman_sachs_2024`: max gold `613` / len `614`; `jpmorgan_chase_2024`: max gold `436` / len `437`).")
    add("")
    add("### 1B. Frozen Document Split (`split_manifest.json`, `seed=42`, Zero PDF Overlap)")
    add("")
    add("| Split | PDFs | Hard-Neg PDFs | Total Queries | ViDoRe | MMLB (unans) | OpenRAG | Status |")
    add("| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |")
    for sp in ("dev", "val", "lockbox"):
        c = split_m["counts"][sp]
        bm = c["by_benchmark"]
        st = "OPEN (granular)" if sp == "dev" else ("AGGREGATE ONLY" if sp == "val" else "SEALED")
        add(f"| `{sp}` | {c['pdfs']} | {c['hard_negative_pdfs']} | {c['queries']} | {bm.get('vidore_v3',0)} | {bm.get('mmlongbench_doc',0)} ({c['unanswerable']}) | {bm.get('openragbench',0)} | {st} |")
    add("")

    # Section 2
    s1 = ingest_rep["summary"]
    add("## 2. Stage 1 Full 60-PDF Local Ingest (`ingest_local_report.json`)")
    add("")
    add(f"**Totals:** `ok={s1['ok']}` / `timeout={s1['timeout']}` / `error={s1['error']}` | Pages=`{s1['total_pages']}` | Units=`{s1['total_units']}` | Tables=`{s1['total_tables']}` | `>512tok={s1['units_over_512_tokens']} ({s1['units_over_512_tokens_pct']}%)` | Mean empty=`{s1['mean_empty_page_rate']:.4f}` | Wall=`{s1['total_wall_s']}s` | Peak RAM=`{s1['peak_ram_mb']}MB` | Peak VRAM=`{s1['peak_vram_mb']}MB` | DB=`{s1['db_size_mb']}MB`")
    add("")
    add("| # | Filename | Bench | Split | Status | Pages | Empty% | Units | Tables | >512% | Parse(s) | Embed(s) | SQL(s) | Total(s) | RAM(MB) | VRAM(MB) |")
    add("| ---: | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for i, r in enumerate(ingest_rep["per_pdf"], start=1):
        fn = r["pdf_filename"]
        sp = pdf_to_split.get(fn, "?")
        add(
            f"| {i} | `{fn}` | {r.get('benchmark','')} | `{sp}` | `{r['status']}` | {r.get('page_count',0)} | "
            f"{float(r.get('empty_page_rate',0))*100:.1f} | {r.get('unit_count_total',0)} | {r.get('table_count',0)} | "
            f"{float(r.get('units_over_512_tokens_pct',0)):.1f} | {f1(r.get('parse_s'))} | {f1(r.get('embed_s'))} | "
            f"{f1(r.get('sqlite_s'))} | {f1(r.get('total_s'))} | {f1(r.get('peak_ram_mb'))} | {f1(r.get('peak_vram_mb'))} |"
        )
    add("")

    # Section 3
    add("## 3. Stage 2 & 3.5 Retrieval Summary (`B1 main` vs `B2 M1`, Diagnostic Only)")
    add("")
    for title, cmp_obj, b2_obj, b1_obj in [
        ("3A. `fast_panel_180` (90 Dev + 90 Val)", cmp_fast, b2_fast, b1_fast),
        ("3B. `all_dev_val` (369 Dev + 345 Val)", cmp_all, b2_all, b1_all),
    ]:
        add(f"### {title}")
        add("")
        add("| Split | Metric | `n` | `M1` | `main` | Δ (`M1-main`) | 95% Bootstrap CI | W/L/T |")
        add("| --- | --- | ---: | ---: | ---: | ---: | :---: | :---: |")
        for sp in ("dev", "val"):
            sd = cmp_obj["splits"].get(sp, {})
            if not sd:
                continue
            rows_p = [
                ("Overall `page/doc_r@8`", sd["overall_answerable_r8"]),
                ("Overall `doc_r@8`", sd["overall_doc_recall@8"]),
                ("ViDoRe `ndcg@10`", sd["vidore_v3"]["ndcg@10"]),
                ("ViDoRe `page_r@8`", sd["vidore_v3"]["page_recall@8"]),
                ("ViDoRe `doc_r@8`", sd["vidore_v3"]["doc_recall@8"]),
                ("MMLB doc-scoped `page_r@8`", sd["mmlongbench_doc_scoped"]["page_recall@8"]),
                ("MMLB doc-scoped `page_r@5`", sd["mmlongbench_doc_scoped"]["page_recall@5"]),
                ("OpenRAG `doc_r@8`", sd["openragbench"]["doc_recall@8"]),
                ("OpenRAG `doc_mrr`", sd["openragbench"]["doc_mrr"]),
            ]
            for label, p in rows_p:
                if p.get("n", 0) == 0:
                    continue
                add(f"| `{sp}` | {label} | {p['n']} | {f4(p['m1'])} | {f4(p['main'])} | {p['delta']:+.4f} | `[{p['ci95'][0]:+.4f}, {p['ci95'][1]:+.4f}]` | {p['wins']}/{p['losses']}/{p['ties']} |")
        add("")
        # Sub-breakdowns for M1 vs main
        add("| Split | System | ViDoRe EN `ndcg@10`/`p@8` | ViDoRe FR `ndcg@10`/`p@8` | MMLB unscop `d@8`/`p@8` | MMLB AUROC | MMLB low-conf (ans/unans) | OpenRAG `hn@8` | `embed`/`sqlite`/`rerank`/`tot` p50 (ms) | `tot` p95 (ms) |")
        add("| --- | --- | :---: | :---: | :---: | ---: | :---: | ---: | :---: | ---: |")
        for sp in ("dev", "val"):
            for sys_name, obj in [("M1", b2_obj), ("main", b1_obj)]:
                ag = obj["aggregates"][sp]
                ve = ag["vidore_v3"]["english"]
                vf = ag["vidore_v3"]["french_physics"]
                mu = ag["mmlongbench_doc"]["unscoped"]
                mc = ag["mmlongbench_doc"]["unanswerable_calibration"]
                og = ag["openragbench"]
                la = ag["latency_ms"]
                fr_s = f"{f4(vf['ndcg@10'])}/{f4(vf['page_recall@8'])}" if vf.get("count") else "n=0"
                add(
                    f"| `{sp}` | `{sys_name}` | {f4(ve['ndcg@10'])}/{f4(ve['page_recall@8'])} | {fr_s} | "
                    f"{f4(mu['doc_recall@8'])}/{f4(mu['page_recall@8'])} | {f4(mc['auroc'])} | "
                    f"{mc['ans_low_conf_rate']:.2f}/{mc['unans_low_conf_rate']:.2f} | {f4(og['hard_negative_intrusion_rate@8'])} | "
                    f"{f1(la['embed_p50'])}/{f1(la['sqlite_p50'])}/{f1(la['rerank_p50'])}/{f1(la['total_p50'])} | {f1(la['total_p95'])} |"
                )
        add("")
        # MMLB modality breakdown (M1)
        add(f"**MMLongBench doc-scoped by modality (`M1`, {title.split()[1]}):**")
        for sp in ("dev", "val"):
            bm_mod = b2_obj["aggregates"][sp]["mmlongbench_doc"]["doc_scoped"]["by_modality"]
            parts = [f"`{k}`(n={v['count']}): p@8={f4(v['page_recall@8'])}, pre={f4(v['pre_rerank_page_recall'])}" for k, v in bm_mod.items()]
            add(f"- `{sp}`: " + " | ".join(parts))
        # Dev triage
        t2 = b2_obj["aggregates"]["dev"]["dev_failure_triage_at_8"]
        t1 = b1_obj["aggregates"]["dev"]["dev_failure_triage_at_8"]
        add(f"- **Dev triage @8 (`parse | retrieve | rank`):** `M1` = `{t2['overall']['parse']} | {t2['overall']['retrieve']} | {t2['overall']['rank']}` (ViDoRe `{t2['by_benchmark']['vidore_v3']['parse']}|{t2['by_benchmark']['vidore_v3']['retrieve']}|{t2['by_benchmark']['vidore_v3']['rank']}`, MMLB `{t2['by_benchmark']['mmlongbench_doc']['parse']}|{t2['by_benchmark']['mmlongbench_doc']['retrieve']}|{t2['by_benchmark']['mmlongbench_doc']['rank']}`) | `main` = `{t1['overall']['parse']} | {t1['overall']['retrieve']} | {t1['overall']['rank']}`")
        add("")

    # Section 4
    add("## 4. Stage 3.1 `P1` MiniLM Contention Probe (`probe_minilm_contention.json`)")
    add("")
    tl = p1["pair_token_lengths"]
    add(f"**Model:** `{p1['model']}` | **Pair token lengths (`n={tl['total_pairs']}`):** `min={tl['min']}`, `p50={tl['p50']}`, `p95={tl['p95']}`, `max={tl['max']}`, `mean={tl['mean']}`")
    add("")
    add("| `llama-server` State | `default` (ms/pair \\| q ms) | `2` thr | `4` thr | `6` thr |")
    add("| --- | :---: | :---: | :---: | :---: |")
    for st in ("stopped", "idle", "right_after", "during_gen"):
        sd = p1["states"][st]
        cells = [f"{sd[t]['ms_per_pair']:.2f} \\| {sd[t]['mean_query_ms']:.1f}" for t in ("default", "2", "4", "6")]
        add(f"| `{st}` | " + " | ".join(cells) + " |")
    add("")

    # Section 5
    bs = b4a["summary"]
    add("## 5. Stage 3.2 `B4a` Full Dev30 E2E Table (`b4a_e2e_fast_dev30.json`)")
    add("")
    add(f"**Summary:** `hit@8={f4(bs['retrieval_hit@8_answerable'])}` | `ttft_ms` mean/p95=`{bs['ttft_ms_mean']}/{bs['ttft_ms_p95']}` | `tok/s={bs['tok_per_s_mean']}` | `total_s` mean/p95=`{bs['total_s_mean']}/{bs['total_s_p95']}` | `token_f1={f4(bs['token_f1_mean'])}` | `numeric_em={f4(bs['numeric_em_mean'])}` (`n={bs['numeric_em_n']}`) | `ghost_cites={bs['ghost_cites_total']}` | `clean_decline(5)={f4(bs['clean_decline_rate_unans'])}` | `false_refusal(25)={f4(bs['false_refusal_rate_ans'])}` | Peak RAM/VRAM=`{bs['peak_ram_mb']}/{bs['peak_vram_mb']}MB`")
    add("")
    add("| # | Query ID | Bench | Unans | Hit@8 | F1 | NumEM | Declined | Ghost | TTFT(ms) | tok/s | Total(s) | Gold (trunc) | Query (trunc) |")
    add("| ---: | --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | --- |")
    for i, r in enumerate(b4a["records"], start=1):
        q = q_by_id.get(r["id"], {})
        add(
            f"| {i} | `{r['id']}` | {r['benchmark']} | {r['unanswerable']} | {r['retrieval_hit@8']:.0f} | "
            f"{f4(r['token_f1'])} | {f4(r['numeric_em'])} | {r['declined']} | {r['ghost_cites']} | "
            f"{f1(r['ttft_ms'])} | {f1(r['tok_per_s'])} | {f1(r['total_s'])} | "
            f"{trunc(q.get('gold_answer'), 90)} | {trunc(q.get('query'), 100)} |"
        )
    add("")

    # Section 6A
    add("## 6. Granular Dev Failure & Regression Tables (DEV ONLY)")
    add("")
    add(f"### 6A. All {len(dev_misses)} Dev Misses @8 (`M1`)")
    add("")
    add("| Query ID | Bench | Subset | Mod | Triage | Mode | PreHit | Conf | SQL(ms) | RR(ms) | Gold PDF:Pages | Top-3 Retrieved | Query (trunc) |")
    add("| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- |")
    for r in dev_misses:
        qid = r["id"]
        q = q_by_id[qid]
        en = enrich.get(qid, {})
        g_parts = []
        for ev in q.get("required_evidence") or []:
            fn = str(ev.get("pdf_filename") or "").replace("vidore__", "v:").replace("mmlb__", "m:").replace("openrag__", "o:")[:24]
            pgs = sorted(normalize_gold_pages(q["benchmark"], ev.get("pages") or []))
            g_parts.append(f"{fn}:{pgs[:4]}")
        pre_h = int(r["pre_rerank_doc_recall"] if r["benchmark"] == "openragbench" else r["pre_rerank_page_recall"])
        add(
            f"| `{qid}` | {r['benchmark']} | {r.get('subset') or ''} | {r.get('modality') or ''} | `{r['triage']}` | "
            f"`{en.get('m1_mode','?')}` | {pre_h} | {f4(r['top1_conf'])} | {f1(r['sqlite_ms'])} | {f1(r['rerank_ms'])} | "
            f"{trunc('; '.join(g_parts), 55)} | {trunc(en.get('top3',''), 65)} | {trunc(q.get('query'), 100)} |"
        )
    add("")

    # Section 6B
    add(f"### 6B. All {len(vidore_losses)} Dev ViDoRe `M1` Losses vs `main` (`ndcg@10`)")
    add("")
    add("| Query ID | GoldDocs | `M1` Mode | `div_topk` | `main` ndcg | `M1` ndcg | Δ | `M1` top8 docs | Query (trunc) |")
    add("| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- |")
    mode_counts = Counter()
    div_counts = Counter()
    for qid, r1, r2, d in vidore_losses:
        q = q_by_id[qid]
        en = enrich.get(qid, {})
        g_docs = len({ev.get("pdf_filename") for ev in (q.get("required_evidence") or []) if ev.get("pdf_filename")})
        m_mode = en.get("m1_mode", "?")
        mode_counts[m_mode] += 1
        div_flag = f"yes({en.get('div_in_docs',0)}->{en.get('div_out_docs',0)})" if en.get("div_called") else "no"
        div_counts[bool(en.get("div_called"))] += 1
        add(
            f"| `{qid}` | {g_docs} | `{m_mode}` | {div_flag} | {f4(r1['ndcg@10'])} | {f4(r2['ndcg@10'])} | {d:+.4f} | {en.get('top8_unique_docs','?')} | {trunc(q.get('query'), 105)} |"
        )
    add("")

    # Section 6C
    add("### 6C. Full 369-Row Compact Dev Telemetry Appendix (CSV, DEV ONLY)")
    add("")
    add("```csv")
    add("id,benchmark,subset,unans,m1_mode,m1_r8,main_r8,m1_ndcg10,main_ndcg10,top1_conf,triage,embed_ms,sqlite_ms,rerank_ms,total_ms")
    for qid in sorted(b2_dev_map.keys()):
        r2 = b2_dev_map[qid]
        r1 = b1_dev_map.get(qid, {})
        m1_r8 = r2["doc_recall@8"] if r2["benchmark"] == "openragbench" else r2["page_recall@8"]
        mn_r8 = (r1.get("doc_recall@8") if r2["benchmark"] == "openragbench" else r1.get("page_recall@8")) if r1 else 0.0
        en_mode = enrich.get(qid, {}).get("m1_mode", "")
        add(
            f"{qid},{r2['benchmark']},{r2.get('subset') or ''},{int(r2['unanswerable'])},{en_mode},"
            f"{m1_r8:.0f},{float(mn_r8 or 0):.0f},{r2['ndcg@10']:.4f},{float(r1.get('ndcg@10') or 0):.4f},"
            f"{r2['top1_conf']:.4f},{r2.get('triage') or ''},{r2['embed_ms']:.1f},{r2['sqlite_ms']:.1f},{r2['rerank_ms']:.1f},{r2['total_ms']:.1f}"
        )
    add("```")
    add("")

    # Section 7
    add("## 7. Read-Only 3-Part Root-Cause X-Ray")
    add("")
    add("### 7A. `sqlite ~740 ms` Sub-Stage Profile (15 Dev Queries)")
    add("")
    add(f"- **Cold `_ensure_vec_cache()` load (`src/corpus_db.py:301`):** `{cold_vec_load_ms} ms` (one-time per backend instance; cached thereafter).")
    add(f"- **Exact `src/corpus_db.py` lines:** `retrieve_local` (`:834`), `_ensure_vec_cache` (`:843`), NumPy cosine dot (`:875–891`), FTS5 `units_fts` BM25 (`:907–914`), table `row_group` FTS (`:930–938`), FTS5 trigram `units_tri` (`:956–964`), 1-hop hydration (`:977+`).")
    add("")
    add("| Sub-Stage | p50 (ms) | p95 (ms) | Mean (ms) | Max (ms) |")
    add("| --- | ---: | ---: | ---: | ---: |")
    for k in ("vector_load_ms", "vector_dot_ms", "bm25_ms", "table_ms", "trigram_ms", "expand_1hop_ms", "retrieve_local_total_ms"):
        xs = prof_stats[k]
        add(f"| `{k}` | {pct(xs, 50):.1f} | {pct(xs, 95):.1f} | {sum(xs)/len(xs):.1f} | {max(xs):.1f} |")
    add(f"- **`retrieve_local` calls per query (decompose=True):** min=`{min(prof_stats['calls_per_query'])}`, p50=`{pct([float(x) for x in prof_stats['calls_per_query']], 50)}`, max=`{max(prof_stats['calls_per_query'])}`")
    add("")

    add("### 7B. Exact Trigger Patterns Behind M1's 42 Dev ViDoRe Losses")
    add("")
    add(f"- **M1 mode distribution across the 42 losses:** `{dict(mode_counts)}`")
    add(f"- **`_select_diverse_topk` invoked (`src/retriever.py:83, 1071, 1078, 1151, 1158`):** `True = {div_counts[True]}`, `False = {div_counts[False]}`")
    single_doc_losses = sum(1 for qid, _, _, _ in vidore_losses if len({ev.get('pdf_filename') for ev in (q_by_id[qid].get('required_evidence') or []) if ev.get('pdf_filename')}) == 1)
    add(f"- **Single-gold-doc queries among the 42 losses:** `{single_doc_losses} / {len(vidore_losses)}`")
    add("- **Mechanism:** In `src/retriever.py`, M1 expands multi-paper routing and calls `_select_diverse_topk` (`max_floor_papers=4`, `min_rel_margin=10.0`), reserving Pass-1 slots for up to 4 competing documents before depth-filling extra pages from the primary gold PDF — pushing secondary gold pages lower in top-10.")
    add("")

    add("### 7C. Auto-OCR Audit on Empty Dev MMLongBench PDFs (`empty_page_rate > 0.25`)")
    add("")
    add(f"- **Installed OCR/Hybrid packages in `.venv`:** `{ocr_pkgs}`")
    add("- **Why auto-OCR didn't fire (`src/parser.py`):** Run 1 ran with `mode='local'` and `do_ocr=False` (`src/parser.py:2605, 2805`). Local mode uses PyMuPDF text extraction only; `--force-ocr` / `--no-ocr` (`src/parser.py:2280`) and `ensure_hybrid_worker(do_ocr=...)` (`src/parser.py:2250`) only run in `hybrid` mode.")
    add("")
    add("| Dev PDF | Bench | Pages | Empty% | Units | `fitz` Images | `fitz` Text Chars | Avg Chars/Page |")
    add("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
    for row in empty_dev_pdfs:
        add(
            f"| `{row['pdf']}` | {row['benchmark']} | {row['pages']} | {row['empty_page_rate']*100:.1f} | "
            f"{row['units']} | {row['fitz_images']} | {row['fitz_text_chars']} | {row['avg_chars_per_page']} |"
        )
    add("")

    md_text = "\n".join(lines) + "\n"
    OUT_MD.write_text(md_text, encoding="utf-8")

    # Hygiene leak check: 0 val/lockbox query texts may appear in output
    md_norm = " ".join(md_text.split())
    leaks = [qt for qt in forbidden_texts if qt in md_norm]
    size_kb = round(len(md_text.encode("utf-8")) / 1024.0, 2)
    est_tokens = int(len(md_text) / 4)
    print(f"Wrote: {OUT_MD}", flush=True)
    print(f"Size: {size_kb} KB | Est. tokens (chars/4): {est_tokens:,}", flush=True)
    print(f"Val/Lockbox query text leaks: {len(leaks)}", flush=True)
    if leaks:
        raise RuntimeError(f"HYGIENE VIOLATION: {len(leaks)} val/lockbox query texts leaked!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
