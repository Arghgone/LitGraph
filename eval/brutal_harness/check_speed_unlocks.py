"""50-query Dev parity & speed benchmark for Speed Unlocks 1, 2, and 3.

Runs strictly against corpus_local_ocr.db on Dev queries only (ZERO Val/Lockbox).
"""

from __future__ import annotations

import json
import math
import os
import sys
import time
from pathlib import Path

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
    return round(xs[lo] * (1.0 - (idx - lo)) + xs[hi] * (idx - lo), 2)


def load_50_dev():
    sm = json.loads((HERE / "split_manifest.json").read_text(encoding="utf-8"))
    all_q = json.loads((BRUTAL_DIR / "queries_unified.json").read_text(encoding="utf-8"))
    dev_qs = [q for q in all_q if sm["query_to_split"].get(q["id"]) == "dev" and not q.get("unanswerable")]
    # Take stratified 50 (25 ViDoRe, 15 MMLB, 10 OpenRAG)
    out = []
    for bm, cap in [("vidore_v3", 25), ("mmlongbench_doc", 15), ("openragbench", 10)]:
        out.extend([q for q in dev_qs if q["benchmark"] == bm][:cap])
    return out


def make_backend():
    import src.corpus_db as scdb

    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = DB_PATH
        return p
    scdb.get_workspace_paths = _patched_gwp
    return scdb.SQLiteBackend(workspace_id="default")


def cmd_rerank_parity() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data_ocr")
    assert_src_paths_sandboxed(ROOT)
    from src.reranker import LitGraphReranker, _build_candidate_doc
    from src.retriever import LitGraphRetriever

    backend = make_backend()
    qs = load_50_dev()

    # Pre-capture identical candidate pools once
    class _Cap:
        def __init__(self):
            self.items = []
        def rerank_multi(self, sub_qs, cands, *a, **kw):
            self.items.append((list(sub_qs), list(cands)))
            return cands[:10]

    cap = _Cap()
    ret = LitGraphRetriever(backend=backend, reranker=cap)
    batches = []
    for q in qs:
        cap.items.clear()
        apids = list(dict.fromkeys(ev.get("pdf_filename") for ev in (q.get("required_evidence") or []) if ev.get("pdf_filename"))) if q["benchmark"] == "mmlongbench_doc" else None
        ret.retrieve(q["query"], top_k=10, rerank=True, decompose=True, active_paper_ids=apids)
        if cap.items:
            batches.append((cap.items[0][0][0] if cap.items[0][0] else q["query"], cap.items[0][1][:22]))

    print(f"[Unlock1] Captured {len(batches)} batches for CPU vs CUDA parity.", flush=True)

    # CPU baseline
    os.environ["LITGRAPH_RERANKER_DEVICE"] = "cpu"
    rr_cpu = LitGraphReranker()
    enc_cpu = rr_cpu._ensure_loaded()
    # warmup
    list(enc_cpu.rerank(batches[0][0], [_build_candidate_doc(batches[0][1][0], query=batches[0][0])]))
    cpu_scores = []
    cpu_ms = []
    for qt, cands in batches:
        docs = [_build_candidate_doc(c, query=qt) for c in cands]
        t0 = time.perf_counter()
        sc = [float(x) for x in enc_cpu.rerank(qt, docs)]
        cpu_ms.append((time.perf_counter() - t0) * 1000.0)
        cpu_scores.append(sc)

    # CUDA
    os.environ["LITGRAPH_RERANKER_DEVICE"] = "cuda"
    rr_gpu = LitGraphReranker()
    enc_gpu = rr_gpu._ensure_loaded()
    sess = getattr(getattr(enc_gpu, "model", None), "model", None)
    provs = sess.get_providers() if sess is not None and hasattr(sess, "get_providers") else []
    print(f"[Unlock1] GPU encoder active providers: {provs}", flush=True)
    # warmup
    list(enc_gpu.rerank(batches[0][0], [_build_candidate_doc(batches[0][1][0], query=batches[0][0])]))
    gpu_scores = []
    gpu_ms = []
    for qt, cands in batches:
        docs = [_build_candidate_doc(c, query=qt) for c in cands]
        t0 = time.perf_counter()
        sc = [float(x) for x in enc_gpu.rerank(qt, docs)]
        gpu_ms.append((time.perf_counter() - t0) * 1000.0)
        gpu_scores.append(sc)

    max_diff = 0.0
    top8_matches = 0
    top8_total = 0
    for sc_c, sc_g in zip(cpu_scores, gpu_scores):
        for a, b in zip(sc_c, sc_g):
            max_diff = max(max_diff, abs(a - b))
        ord_c = sorted(range(len(sc_c)), key=lambda i: sc_c[i], reverse=True)[:8]
        ord_g = sorted(range(len(sc_g)), key=lambda i: sc_g[i], reverse=True)[:8]
        top8_matches += sum(1 for a, b in zip(ord_c, ord_g) if a == b)
        top8_total += len(ord_c)
    rank_parity = 100.0 * top8_matches / max(1, top8_total)

    print(f"[Unlock1] CPU  rerank_p50={pct(cpu_ms,50):.1f}ms | p95={pct(cpu_ms,95):.1f}ms | mean={sum(cpu_ms)/len(cpu_ms):.1f}ms", flush=True)
    print(f"[Unlock1] CUDA rerank_p50={pct(gpu_ms,50):.1f}ms | p95={pct(gpu_ms,95):.1f}ms | mean={sum(gpu_ms)/len(gpu_ms):.1f}ms", flush=True)
    print(f"[Unlock1] max_score_diff={max_diff:.6f} | top8_rank_parity={rank_parity:.2f}% ({top8_matches}/{top8_total})", flush=True)
    return 0


def cmd_retrieve_snapshot(out_file: str, *, use_cuda_rr: bool = False) -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data_ocr")
    assert_src_paths_sandboxed(ROOT)
    os.environ["LITGRAPH_RERANKER_DEVICE"] = "cuda" if use_cuda_rr else "cpu"
    import src.corpus_db as scdb
    from src.retriever import LitGraphRetriever

    backend = make_backend()
    orig_rl = backend.retrieve_local
    sq_acc = [0.0]
    rl_calls = [0]
    def _timed_rl(*a, **kw):
        t0 = time.perf_counter()
        rl_calls[0] += 1
        res = orig_rl(*a, **kw)
        sq_acc[0] += (time.perf_counter() - t0) * 1000.0
        return res
    backend.retrieve_local = _timed_rl

    # Capture reranker input candidates to check exact equivalence for Unlock 3
    from src.reranker import get_reranker
    inner = get_reranker()
    cap_cands = [[]]
    class _Proxy:
        def rerank_multi(self, sub_qs, cands, *a, **kw):
            cap_cands[0] = [(str(c.get("cid") or ""), str(c.get("text") or "")[:120], str(c.get("table_markdown") or "")[:120]) for c in cands]
            return inner.rerank_multi(sub_qs, cands, *a, **kw)
        def __getattr__(self, n):
            return getattr(inner, n)

    ret = LitGraphRetriever(backend=backend, reranker=_Proxy())
    qs = load_50_dev()
    snap = {}
    sq_list = []
    tot_list = []
    call_list = []
    for q in qs:
        sq_acc[0] = 0.0
        rl_calls[0] = 0
        cap_cands[0] = []
        apids = list(dict.fromkeys(ev.get("pdf_filename") for ev in (q.get("required_evidence") or []) if ev.get("pdf_filename"))) if q["benchmark"] == "mmlongbench_doc" else None
        t0 = time.perf_counter()
        res = ret.retrieve(q["query"], top_k=10, rerank=True, decompose=True, active_paper_ids=apids)
        tot_ms = (time.perf_counter() - t0) * 1000.0
        ev = res.get("evidence") or res.get("records") or []
        snap[q["id"]] = {
            "top_ids": [str(r.get("cid") or f"{r.get('paper_id')}:{r.get('page_no')}") for r in ev],
            "top_scores": [round(float(r.get("rerank_score") or r.get("score") or 0.0), 4) for r in ev],
            "pre_cands": cap_cands[0],
            "sqlite_ms": round(sq_acc[0], 1),
            "total_ms": round(tot_ms, 1),
            "rl_calls": rl_calls[0],
        }
        sq_list.append(sq_acc[0])
        tot_list.append(tot_ms)
        call_list.append(rl_calls[0])

    out_p = Path(out_file)
    out_p.write_text(json.dumps({
        "sqlite_p50": pct(sq_list, 50),
        "total_p50": pct(tot_list, 50),
        "avg_rl_calls": round(sum(call_list) / len(call_list), 2),
        "queries": snap,
    }, indent=2), encoding="utf-8")
    print(f"[Snapshot] {out_p.name} | sqlite_p50={pct(sq_list,50):.1f}ms | total_p50={pct(tot_list,50):.1f}ms | avg_rl_calls={sum(call_list)/len(call_list):.2f}", flush=True)
    return 0


def cmd_compare(before_p: str, after_p: str) -> int:
    b = json.loads(Path(before_p).read_text(encoding="utf-8"))
    a = json.loads(Path(after_p).read_text(encoding="utf-8"))
    id_mismatches = 0
    score_mismatches = 0
    cand_mismatches = 0
    for qid, bq in b["queries"].items():
        aq = a["queries"][qid]
        if bq["top_ids"] != aq["top_ids"]:
            id_mismatches += 1
        if bq["top_scores"] != aq["top_scores"]:
            score_mismatches += 1
        if bq["pre_cands"] != aq["pre_cands"]:
            cand_mismatches += 1
    print(
        f"[Compare] sqlite_p50: {b['sqlite_p50']:.1f} -> {a['sqlite_p50']:.1f}ms | "
        f"total_p50: {b['total_p50']:.1f} -> {a['total_p50']:.1f}ms | "
        f"avg_rl_calls: {b['avg_rl_calls']} -> {a['avg_rl_calls']} | "
        f"id_mism={id_mismatches} score_mism={score_mismatches} pre_cand_mism={cand_mismatches}",
        flush=True,
    )
    return 0 if id_mismatches == 0 else 1


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "rerank_parity":
        raise SystemExit(cmd_rerank_parity())
    elif mode == "snapshot":
        raise SystemExit(cmd_retrieve_snapshot(sys.argv[2], use_cuda_rr="--cuda" in sys.argv))
    elif mode == "compare":
        raise SystemExit(cmd_compare(sys.argv[2], sys.argv[3]))
    raise SystemExit(2)
