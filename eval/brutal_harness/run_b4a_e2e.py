"""Stage 3.2: Lean E2E Fast Baseline B4a (e2e_panel_dev30.json).

Runs 30 Dev queries (10 ViDoRe + 5 MMLB ans + 5 MMLB unans + 10 OpenRAG)
through untouched M1 + Qwen2.5-7B-Instruct-Q4_K_M (decompose_use_llm=False, disable_thinking=True).
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from collections import Counter
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
OUT_PATH = HERE / "b4a_e2e_fast_dev30.json"

sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from _sandbox import assert_src_paths_sandboxed, enforce_sandbox, get_ram_mb, get_vram_used_mb
from run_brutal_eval import normalize_gold_pages

_REFUSAL_RE = re.compile(
    r"(does not contain|not (?:mentioned|provided|stated|found|available|specified|supported) in the|"
    r"cannot (?:determine|answer|be determined)|no (?:information|evidence|data|mention)|"
    r"insufficient (?:evidence|information)|not enough information|unable to find|"
    r"evidence does not|provided documents? do not|missing from the)",
    re.I,
)
_NUM_RE = re.compile(r"-?\d+(?:,\d{3})*(?:\.\d+)?")
_WORD_RE = re.compile(r"[a-z0-9]+")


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


def token_f1(pred: str, gold: str) -> float:
    pt = _WORD_RE.findall((pred or "").lower())
    gt = _WORD_RE.findall((gold or "").lower())
    if not gt:
        return 0.0
    if not pt:
        return 0.0
    common = sum((Counter(pt) & Counter(gt)).values())
    if common == 0:
        return 0.0
    prec = common / len(pt)
    rec = common / len(gt)
    return round(2 * prec * rec / (prec + rec), 4)


def numeric_em(pred: str, gold: str) -> float | None:
    g_nums = [x.replace(",", "") for x in _NUM_RE.findall(gold or "")]
    if not g_nums:
        return None
    p_nums = {x.replace(",", "") for x in _NUM_RE.findall(pred or "")}
    hits = sum(1 for n in g_nums if n in p_nums)
    return round(hits / len(g_nums), 4)


def _is_llama_up(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/models", timeout=2) as r:
            return r.status == 200
    except Exception:
        return False


def _stop_llama() -> None:
    try:
        import psutil
        for proc in psutil.process_iter(["name", "pid"]):
            try:
                name = (proc.info.get("name") or "").lower()
                if "llama-server" in name:
                    proc.terminate()
            except Exception:
                pass
        time.sleep(0.5)
        for proc in psutil.process_iter(["name", "pid"]):
            try:
                name = (proc.info.get("name") or "").lower()
                if "llama-server" in name:
                    proc.kill()
            except Exception:
                pass
    except Exception:
        pass
    time.sleep(0.5)


def _start_llama(settings) -> subprocess.Popen:
    cmd = [
        str(settings.llama_server_bin),
        "-m", str(settings.llm_model_path),
        "-ngl", str(settings.llm_n_gpu_layers),
        "-c", str(settings.llm_ctx_size),
        "-t", str(settings.llm_threads),
        "--host", settings.llm_host,
        "--port", str(settings.llm_port),
    ]
    if settings.llm_flash_attn:
        cmd.extend(["-fa", "on"])
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(90):
        if _is_llama_up(settings.llm_base_url):
            return proc
        if proc.poll() is not None:
            raise RuntimeError(f"llama-server exited early with rc={proc.returncode}")
        time.sleep(1.0)
    raise RuntimeError("llama-server failed to become ready in 90s")


def main() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data")
    assert_src_paths_sandboxed(ROOT)
    os.environ["DECOMPOSE_USE_LLM"] = "false"
    os.environ["LLM_DISABLE_THINKING"] = "true"

    from src.config import get_settings
    import src.corpus_db as scdb
    from src.retriever import LitGraphRetriever
    from src.synthesizer import LitGraphSynthesizer, build_evidence_map, rewrite_evidence_ids

    settings = get_settings()
    db_path = (BRUTAL_DIR / "corpus_local.db").resolve()
    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = db_path
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")

    synth = LitGraphSynthesizer()
    retriever = LitGraphRetriever(backend=backend)
    panel = json.loads((HERE / "e2e_panel_dev30.json").read_text(encoding="utf-8"))["queries"]
    ckpt_path = OUT_PATH.with_suffix(".ckpt.jsonl")

    done: dict[str, dict[str, Any]] = {}
    if ckpt_path.exists():
        for ln in ckpt_path.read_text(encoding="utf-8").splitlines():
            if ln.strip():
                r = json.loads(ln)
                done[r["id"]] = r

    proc = None
    peak_ram = get_ram_mb()
    peak_vram = get_vram_used_mb()
    try:
        if not _is_llama_up(settings.llm_base_url):
            print("[B4a] Starting llama-server...", flush=True)
            proc = _start_llama(settings)
        print(f"[B4a] Running {len(panel)} Dev queries...", flush=True)

        for idx, q in enumerate(panel, start=1):
            qid = q["id"]
            if qid in done:
                continue
            bm = q["benchmark"]
            unans = bool(q.get("unanswerable"))
            parent_pdfs = q.get("parent_pdfs") or []
            active_pids = parent_pdfs if bm == "mmlongbench_doc" and parent_pdfs else None

            t0 = time.perf_counter()
            ret_res = retriever.retrieve(
                q["query"],
                top_k=8,
                rerank=True,
                decompose=True,
                active_paper_ids=active_pids,
            )
            ret_s = time.perf_counter() - t0
            recs = ret_res.get("evidence") or ret_res.get("records") or []
            content_recs = [r for r in recs if str(r.get("paper_id") or "") != "knowledge-graph"]

            # Retrieval hit@8
            ret_hit = 0.0
            if not unans:
                gold_docs = {str(ev.get("pdf_filename") or "") for ev in (q.get("required_evidence") or []) if ev.get("pdf_filename")}
                if bm == "openragbench":
                    ret_hit = 1.0 if ({str(r.get("paper_id") or "") for r in content_recs[:8]} & gold_docs) else 0.0
                else:
                    gp_map = {}
                    for ev in q.get("required_evidence") or []:
                        fn = str(ev.get("pdf_filename") or "")
                        if fn:
                            gp_map.setdefault(fn, set()).update(normalize_gold_pages(bm, ev.get("pages") or []))
                    for r in content_recs[:8]:
                        if str(r.get("paper_id") or "") in gp_map and int(r.get("page_no") or 0) in gp_map[str(r.get("paper_id") or "")]:
                            ret_hit = 1.0
                            break

            ev_map = build_evidence_map(content_recs)
            t_gen0 = time.perf_counter()
            ttft_ms = 0.0
            chunks: list[str] = []
            try:
                for tok in synth.stream_response(ret_res, disable_thinking=True):
                    if not chunks:
                        ttft_ms = (time.perf_counter() - t_gen0) * 1000.0
                    chunks.append(tok)
            except Exception as exc:
                chunks.append(f"[ERROR: {type(exc).__name__}: {exc}]")
            gen_s = time.perf_counter() - t_gen0
            total_s = time.perf_counter() - t0
            raw_ans = "".join(chunks)
            rewritten, warnings = rewrite_evidence_ids(raw_ans, ev_map)
            ghost_cites = sum(1 for w in warnings if "Unknown evidence ID" in w)
            approx_toks = max(1, len(raw_ans) // 4)
            tok_per_s = round(approx_toks / max(0.05, gen_s), 2)
            declined = bool(_REFUSAL_RE.search(raw_ans))

            gold_ans = str(q.get("gold_answer") or "")
            row = {
                "id": qid,
                "benchmark": bm,
                "unanswerable": unans,
                "retrieval_hit@8": ret_hit,
                "retrieve_s": round(ret_s, 2),
                "ttft_ms": round(ttft_ms, 1),
                "gen_s": round(gen_s, 2),
                "total_s": round(total_s, 2),
                "tok_per_s": tok_per_s,
                "approx_out_tokens": approx_toks,
                "ghost_cites": ghost_cites,
                "declined": declined,
                "token_f1": token_f1(rewritten, gold_ans) if not unans else None,
                "numeric_em": numeric_em(rewritten, gold_ans) if not unans else None,
            }
            done[qid] = row
            with ckpt_path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
            peak_ram = max(peak_ram, get_ram_mb())
            peak_vram = max(peak_vram, get_vram_used_mb())
            print(
                f"[B4a] {idx:02d}/{len(panel)} {bm:15s} unans={str(unans):5s} | "
                f"hit@8={ret_hit:.0f} ttft={ttft_ms:.0f}ms {tok_per_s:.1f}tok/s tot={total_s:.1f}s "
                f"f1={row['token_f1']} ghost={ghost_cites} declined={declined}",
                flush=True,
            )
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except Exception:
                proc.kill()
        _stop_llama()

    rows = [done[q["id"]] for q in panel if q["id"] in done]
    ans = [r for r in rows if not r["unanswerable"]]
    un = [r for r in rows if r["unanswerable"]]
    num_vals = [r["numeric_em"] for r in ans if r["numeric_em"] is not None]
    summary = {
        "total_queries": len(rows),
        "n_answerable": len(ans),
        "n_unanswerable": len(un),
        "retrieval_hit@8_answerable": round(sum(r["retrieval_hit@8"] for r in ans) / max(1, len(ans)), 4),
        "ttft_ms_mean": round(sum(r["ttft_ms"] for r in rows) / max(1, len(rows)), 1),
        "ttft_ms_p95": pct([r["ttft_ms"] for r in rows], 95),
        "tok_per_s_mean": round(sum(r["tok_per_s"] for r in rows) / max(1, len(rows)), 2),
        "total_s_mean": round(sum(r["total_s"] for r in rows) / max(1, len(rows)), 2),
        "total_s_p95": pct([r["total_s"] for r in rows], 95),
        "token_f1_mean": round(sum(float(r["token_f1"] or 0.0) for r in ans) / max(1, len(ans)), 4),
        "numeric_em_mean": round(sum(num_vals) / max(1, len(num_vals)), 4) if num_vals else None,
        "numeric_em_n": len(num_vals),
        "ghost_cites_total": sum(r["ghost_cites"] for r in rows),
        "clean_decline_rate_unans": round(sum(1 for r in un if r["declined"]) / max(1, len(un)), 4),
        "false_refusal_rate_ans": round(sum(1 for r in ans if r["declined"]) / max(1, len(ans)), 4),
        "peak_ram_mb": peak_ram,
        "peak_vram_mb": peak_vram,
    }
    OUT_PATH.write_text(json.dumps({"summary": summary, "records": rows}, indent=2, ensure_ascii=False), encoding="utf-8")
    print("\n=== B4a SUMMARY ===", flush=True)
    print(json.dumps(summary, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
