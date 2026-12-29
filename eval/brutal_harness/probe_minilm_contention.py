"""Stage 3.1: Upgraded MiniLM Contention Probe (P1).

Tests 10 Dev queries across ONNX intra_op_num_threads in [default, 2, 4, 6].
RECREATES a fresh ONNX InferenceSession for every thread count setting (never reuses
an existing session across thread counts; monkey-patched in probe script only).

Measures rerank_ms under FOUR llama-server load states:
  a. stopped        - llama-server NOT running
  b. idle           - llama-server loaded in VRAM, no active request
  c. right_after    - immediately after a streaming completion finishes
  d. during_gen     - concurrent with an active streaming completion

Also records tokenized sequence lengths per (query, candidate) pair:
  min, p50, p95, max, mean tokens, and total_pairs.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
OUT_PATH = HERE / "probe_minilm_contention.json"

sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from _sandbox import assert_src_paths_sandboxed, enforce_sandbox, get_ram_mb, get_vram_used_mb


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


def _stream_completion(base_url: str, model_name: str, max_tokens: int = 256, stop_evt: threading.Event | None = None) -> None:
    payload = json.dumps({
        "model": model_name,
        "messages": [
            {"role": "system", "content": "Be detailed and thorough."},
            {"role": "user", "content": "Explain the architecture, tradeoffs, and mathematical details of transformer self-attention and cross-encoder reranking."},
        ],
        "max_tokens": max_tokens,
        "stream": True,
        "temperature": 0.2,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            for _line in resp:
                if stop_evt and stop_evt.is_set():
                    break
    except Exception:
        pass


def main() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data")
    assert_src_paths_sandboxed(ROOT)

    import onnxruntime as ort
    from src.config import get_settings
    from src.corpus_db import SQLiteBackend
    from src.reranker import LitGraphReranker
    from src.retriever import LitGraphRetriever

    import src.corpus_db as scdb
    db_path = (BRUTAL_DIR / "corpus_local.db").resolve()
    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = db_path
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")

    # Load 10 Dev queries from fast_panel_180
    fp = json.loads((HERE / "fast_panel_180.json").read_text(encoding="utf-8"))
    dev_qs = [q for q in fp["dev"] if not q.get("unanswerable")][:10]

    # Pre-capture (query, candidate_docs) once so EVERY thread/state test scores the EXACT same pairs!
    class _Capturer:
        def __init__(self, inner):
            self.inner = inner
            self.items = []
        def rerank_multi(self, sub_qs, cands, *a, **kw):
            self.items.append((list(sub_qs), list(cands)))
            return cands[:10]
        def __getattr__(self, n):
            return getattr(self.inner, n)

    base_rr = LitGraphReranker()
    cap = _Capturer(base_rr)
    ret = LitGraphRetriever(backend=backend, reranker=cap)
    print(f"[P1] Pre-capturing candidate pools for {len(dev_qs)} Dev queries...", flush=True)
    captured_batches: list[tuple[str, list[dict]]] = []
    for q in dev_qs:
        cap.items.clear()
        ret.retrieve(q["query"], top_k=10, rerank=True, decompose=True)
        if cap.items:
            sub_qs, cands = cap.items[0]
            captured_batches.append((sub_qs[0] if sub_qs else q["query"], cands[:22]))
    print(f"[P1] Captured {len(captured_batches)} batches.", flush=True)

    # Locate MiniLM ONNX model + tokenizer inside FASTEMBED_CACHE_DIR
    from fastembed.rerank.cross_encoder import TextCrossEncoder
    from src.reranker import _build_candidate_doc
    settings = get_settings()

    # Compute pair token length distribution using the model's actual tokenizer
    enc_tmp = TextCrossEncoder(
        model_name=settings.reranker_model,
        cache_dir=str(ROOT / "models" / "fastembed_cache"),
        providers=["CPUExecutionProvider"],
    )
    tok = getattr(enc_tmp.model, "tokenizer", None)
    pair_lens: list[int] = []
    for q_text, cands in captured_batches:
        for c in cands:
            doc_txt = _build_candidate_doc(c, query=q_text)
            if tok is not None:
                try:
                    encoded = tok.encode(q_text, doc_txt)
                    pair_lens.append(len(encoded.ids))
                except Exception:
                    pair_lens.append(max(1, (len(q_text) + len(doc_txt)) // 4))
            else:
                pair_lens.append(max(1, (len(q_text) + len(doc_txt)) // 4))
    del enc_tmp

    tok_stats = {
        "total_pairs": len(pair_lens),
        "min": int(min(pair_lens)) if pair_lens else 0,
        "p50": pct([float(x) for x in pair_lens], 50),
        "p95": pct([float(x) for x in pair_lens], 95),
        "max": int(max(pair_lens)) if pair_lens else 0,
        "mean": round(sum(pair_lens) / max(1, len(pair_lens)), 2),
    }
    print(f"[P1] Pair token lengths: {tok_stats}", flush=True)

    # Monkey-patch onnxruntime.InferenceSession ONLY in this probe script to force intra_op_num_threads
    orig_ort_session = ort.InferenceSession
    def _make_encoder_fresh(thread_setting: str | int):
        def _patched_session(path_or_bytes, sess_options=None, *a, **kw):
            so = sess_options or ort.SessionOptions()
            if isinstance(thread_setting, int):
                so.intra_op_num_threads = thread_setting
                so.inter_op_num_threads = 1
            return orig_ort_session(path_or_bytes, sess_options=so, *a, **kw)

        ort.InferenceSession = _patched_session
        try:
            cache_dir = str(ROOT / "models" / "fastembed_cache")
            threads_arg = None if thread_setting == "default" else int(thread_setting)
            enc = TextCrossEncoder(
                model_name=settings.reranker_model,
                cache_dir=cache_dir,
                threads=threads_arg,
                providers=["CPUExecutionProvider"],
            )
            # Verify actual session thread setting
            sess = getattr(getattr(enc, "model", None), "model", None)
            actual = None
            if sess is not None and hasattr(sess, "get_session_options"):
                actual = sess.get_session_options().intra_op_num_threads
            return enc, actual
        finally:
            ort.InferenceSession = orig_ort_session

    def _run_batch(enc) -> dict[str, Any]:
        # 1 warm-up pair
        if captured_batches and captured_batches[0][1]:
            q0, c0 = captured_batches[0]
            list(enc.rerank(q0, [_build_candidate_doc(c0[0], query=q0)]))
        q_ms: list[float] = []
        tot_pairs = 0
        for q_text, cands in captured_batches:
            docs = [_build_candidate_doc(c, query=q_text) for c in cands]
            t0 = time.perf_counter()
            list(enc.rerank(q_text, docs))
            q_ms.append((time.perf_counter() - t0) * 1000.0)
            tot_pairs += len(docs)
        tot_ms = sum(q_ms)
        return {
            "queries": len(q_ms),
            "total_pairs": tot_pairs,
            "total_ms": round(tot_ms, 1),
            "mean_query_ms": round(tot_ms / max(1, len(q_ms)), 1),
            "p50_query_ms": pct(q_ms, 50),
            "p95_query_ms": pct(q_ms, 95),
            "ms_per_pair": round(tot_ms / max(1, tot_pairs), 2),
        }

    thread_settings: list[str | int] = ["default", 2, 4, 6]
    results: dict[str, dict[str, Any]] = {}

    def _run_state(state_name: str, with_concurrent_gen: bool = False, after_gen: bool = False) -> None:
        results[state_name] = {}
        for ts in thread_settings:
            key = str(ts)
            # ALWAYS recreate a fresh ONNX InferenceSession per thread setting
            enc, actual_threads = _make_encoder_fresh(ts)
            stop_evt = threading.Event()
            gen_thread = None
            if after_gen:
                _stream_completion(settings.llm_base_url, settings.llm_model_name, max_tokens=200)
            if with_concurrent_gen:
                def _bg_gen():
                    while not stop_evt.is_set():
                        _stream_completion(settings.llm_base_url, settings.llm_model_name, max_tokens=300, stop_evt=stop_evt)
                gen_thread = threading.Thread(target=_bg_gen, daemon=True)
                gen_thread.start()
                time.sleep(0.5)
            try:
                metrics = _run_batch(enc)
                metrics["actual_intra_op_threads"] = actual_threads
                metrics["ram_mb"] = get_ram_mb()
                metrics["vram_mb"] = get_vram_used_mb()
                results[state_name][key] = metrics
                print(
                    f"[P1] state={state_name:11s} threads={key:7s} (actual={actual_threads}) | "
                    f"mean={metrics['mean_query_ms']:6.1f}ms p95={metrics['p95_query_ms']:6.1f}ms "
                    f"ms/pair={metrics['ms_per_pair']:5.2f}ms",
                    flush=True,
                )
            finally:
                stop_evt.set()
                if gen_thread is not None:
                    gen_thread.join(timeout=5.0)
                del enc

    # State a: stopped
    _stop_llama()
    _run_state("stopped")

    # Start llama-server for states b, c, d
    proc = None
    try:
        print("[P1] Starting llama-server for idle / right_after / during_gen states...", flush=True)
        proc = _start_llama(settings)
        time.sleep(2.0)
        _run_state("idle")
        _run_state("right_after", after_gen=True)
        _run_state("during_gen", with_concurrent_gen=True)
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except Exception:
                proc.kill()
        _stop_llama()

    out = {
        "model": settings.reranker_model,
        "num_queries": len(captured_batches),
        "pair_token_lengths": tok_stats,
        "thread_settings": [str(x) for x in thread_settings],
        "states": results,
    }
    OUT_PATH.write_text(json.dumps(out, indent=2), encoding="utf-8")
    print(f"[P1] Saved probe results to {OUT_PATH}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
