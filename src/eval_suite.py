"""Automated dual-mode (local vs. hybrid) 9-paper benchmark runner for LitGraph."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

from src.config import get_settings
from src.ingest import ingest_batch
from src.paths import DOCLING_CACHE, LOGS_DIR, RAW_PDFS, ensure_dirs
from src.retriever import LitGraphRetriever
from src.server_manager import is_server_online, start_llm_server, stop_llm_server
from src.synthesizer import LitGraphSynthesizer
from src.telemetry import log_event, new_run_id, set_run_id

QUESTIONS: list[tuple[str, str, str]] = [
    ("Q1", "Single-Paper Math", "What are the two invertibility requirements for the neural projector in 1808.09111.pdf, and what trivial failure occurs if the Jacobian regularization term is omitted?"),
    ("Q2", "Single-Paper Numbers", "In the resource-rational perspective-taking simulation (1807.09000.pdf), what are the optimal speaker and listener weights at beta = 0.1, and what happens to listener error rates across trials in Experiment 2?"),
    ("Q3", "Single-Paper + Fig", "Why does 1606.07298.pdf argue that Layer-wise Relevance Propagation (LRP) explains NLP CNN predictions better than Sensitivity Analysis (SA), and how do they differ on the word 'ride' in document sci.space 61393?"),
    ("Q4", "Single-Paper Loss", "In 1711.06288.pdf, why did the authors replace REINFORCE with the Gumbel-Softmax reparameterization trick, and what loss function is used for language-based colorization?"),
    ("Q5", "Dense Tables", "From the tables in 1808.09111.pdf, compare the 4-layer, 8-layer, and 16-layer models against the Gaussian baseline on both WSJ POS induction (M-1 and VM) and unsupervised dependency parsing (length <= 10 and all)."),
    ("Q6", "Dense Table (TDIUC)", "In 1703.09684.pdf, which model scores highest on TDIUC Simple Accuracy versus all four bias-compensated metrics (Arithmetic/Harmonic MPT and N-MPT), and what are those exact scores?"),
    ("Q7", "Tables + Errors", "In 1805.10824.pdf, compare the dev vs. test scores of averaging (Avg) and stepwise ensembling (Ens) on EI-Reg-a and EI-Oc-a, and list the four error categories identified in Table 7."),
    ("Q8", "Deep Appendix + Multi-Doc Tables", "Look up the Bayesian model comparison marginal likelihoods in Appendix C of 1807.09000.pdf and the CoSaL relational-vs-direct IoU results in Table 2 of 1711.06288.pdf."),
    ("Q9", "Cross-Paper VQA", "Compare how 1608.08188.pdf and 1703.09684.pdf diagnose flaws in the original VQA (COCO-VQA) benchmark—specifically contrasting their findings on yes/no, number/counting, and language priors."),
    ("Q10", "Cross-Paper Parsing", "Compare how 1808.09111.pdf and 1603.08594.pdf use the Penn Treebank for dependency parsing, including their supervision regimes, core algorithms, and limitations."),
    ("Q11", "3-Paper Cross Reasoning", "Across 1808.09111.pdf, 1805.10824.pdf, and 1606.07298.pdf, compare how word2vec embeddings are configured (architecture, dimensionality, window size, corpus) and whether they stay fixed or get transformed."),
    ("Q12", "Cross-Paper SVM", "Compare how 1806.05513.pdf and 1805.10824.pdf apply RBF-kernel SVMs and 10-fold cross-validation to Twitter classification, and explain why SVM wins in one paper but not the other."),
    ("Q13", "GLOBAL Corpus Summary", "Compare all uploaded papers and summarize their datasets, core methods, and primary evaluation metrics."),
    ("Q14", "Internal Discrepancy", "How many English-Hindi code-mixed tweets are in the humor corpus in 1806.05513.pdf, and what is the Fleiss' Kappa inter-annotator agreement?"),
    ("Q15", "Cost/Effort Math", "In 1608.08188.pdf, how much human effort and money does the dynamic answer-collection system save over the Status Quo on 121,512 visual questions, and what assumptions are those savings based on?"),
    ("Q16", "Anti-Hallucination Trap", "Do any of the uploaded papers evaluate BERT, GPT-3, or Llama on these benchmarks?"),
]


def _wipe_corpus(retriever: LitGraphRetriever | None = None) -> None:
    for folder in (RAW_PDFS, DOCLING_CACHE):
        for fp in folder.glob("*"):
            if fp.is_file():
                fp.unlink(missing_ok=True)
    if retriever is not None:
        retriever.backend.clear_all()
    else:
        from src.graph import connect_backend

        b = connect_backend()
        try:
            b.clear_all()
        finally:
            b.close()


def _audit_cache() -> list[dict]:
    rows = []
    for cf in sorted(DOCLING_CACHE.glob("*.json")):
        d = json.loads(cf.read_text(encoding="utf-8"))
        chunks = d.get("text_chunks") or []
        tables = d.get("tables") or []
        figs = d.get("figures") or []
        rows.append(
            {
                "file": d.get("file_name", cf.name),
                "mode": d.get("parser_mode", "?"),
                "chunks": len(chunks),
                "chunks_bbox": sum(1 for c in chunks if isinstance(c.get("bbox"), list) and len(c["bbox"]) == 4),
                "tables": len(tables),
                "tables_bbox": sum(1 for t in tables if isinstance(t.get("bbox"), list) and len(t["bbox"]) == 4),
                "figures": len(figs),
            }
        )
    return rows


def run_mode(mode: str, pdfs: list[Path], *, skip_llm: bool = False) -> dict:
    run_id = new_run_id(f"eval_{mode}")
    set_run_id(run_id)
    settings = get_settings()
    print(f"\n================ [{mode.upper()}] Starting Clean Evaluation ({len(pdfs)} PDFs) ================", flush=True)

    # 1. Evict LLM before hybrid parse so GPU has full VRAM
    if mode == "hybrid" and settings.vram_swap and is_server_online():
        print(f"[{mode.upper()}] Stopping llama-server for clean GPU VRAM...", flush=True)
        stop_llm_server()

    # 2. Clean corpus wipe so prior mode never intervenes
    _wipe_corpus()

    # 3. Single batched parse + index
    t_ing = time.perf_counter()
    ingest_batch(pdfs, mode=mode, hybrid_mode="auto", verbose=False)
    ingest_s = round(time.perf_counter() - t_ing, 2)
    cache_audit = _audit_cache()
    print(f"[{mode.upper()}] Batch ingest complete in {ingest_s}s ({len(cache_audit)} papers).", flush=True)

    # 4. Boot LLM if synthesizing
    if not skip_llm:
        if not is_server_online():
            print(f"[{mode.upper()}] Booting llama-server...", flush=True)
            if not start_llm_server(timeout=60):
                raise RuntimeError("llama-server failed to come online.")

    retriever = LitGraphRetriever()
    synthesizer = LitGraphSynthesizer()
    qa_results = []

    try:
        for qid, category, question in QUESTIONS:
            print(f"[{mode.upper()}] Running {qid} ({category})...", flush=True)
            t_r = time.perf_counter()
            payload = retriever.retrieve(question)
            ret_ms = round((time.perf_counter() - t_r) * 1000, 1)

            recs = payload.get("records") or []
            answer = "(LLM skipped)"
            gen_ms = 0.0
            if not skip_llm:
                t_g = time.perf_counter()
                answer = "".join(synthesizer.stream_response(payload)).strip()
                gen_ms = round((time.perf_counter() - t_g) * 1000, 1)

            qa_results.append(
                {
                    "qid": qid,
                    "category": category,
                    "question": question,
                    "route_mode": payload.get("mode"),
                    "ret_ms": ret_ms,
                    "gen_ms": gen_ms,
                    "hits": [
                        {
                            "paper": r.get("paper_id"),
                            "page": r.get("page_no"),
                            "bbox": bool(isinstance(r.get("bbox"), list) and len(r["bbox"]) == 4),
                            "has_table": bool(r.get("table_markdown")),
                            "signals": r.get("signals"),
                            "score": r.get("score"),
                        }
                        for r in recs
                    ],
                    "answer": answer,
                }
            )
    finally:
        retriever.backend.close()

    log_event("eval.mode_complete", "ok", run_id=run_id, mode=mode, ingest_s=ingest_s, questions=len(qa_results))
    return {
        "mode": mode,
        "run_id": run_id,
        "store": retriever.store_name,
        "ingest_s": ingest_s,
        "cache_audit": cache_audit,
        "qa": qa_results,
    }


def render_report(results: list[dict]) -> str:
    now = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    lines = [
        "# LitGraph Dual-Mode Evaluation Report (`local` vs. `hybrid`)",
        f"Generated: `{now}`",
        "",
        "## 1. Ingestion & AST Extraction Summary",
        "| Mode | Store | Total Ingest (s) | Papers | Total Chunks (with bbox) | Total Tables (with bbox) | Total Figs | Avg Ret (ms) | Avg LLM (s) |",
        "| :--- | :--- | ---: | ---: | :---: | :---: | ---: | ---: | ---: |",
    ]
    for r in results:
        ca = r["cache_audit"]
        tc = sum(x["chunks"] for x in ca)
        tcb = sum(x["chunks_bbox"] for x in ca)
        tt = sum(x["tables"] for x in ca)
        ttb = sum(x["tables_bbox"] for x in ca)
        tf = sum(x["figures"] for x in ca)
        avg_ret = round(sum(q["ret_ms"] for q in r["qa"]) / max(len(r["qa"]), 1), 1)
        avg_gen = round(sum(q["gen_ms"] for q in r["qa"]) / max(len(r["qa"]), 1) / 1000.0, 2)
        lines.append(
            f"| **`{r['mode']}`** | `{r['store']}` | {r['ingest_s']} | {len(ca)} | "
            f"{tc} ({tcb}) | {tt} ({ttb}) | {tf} | {avg_ret} | {avg_gen} |"
        )

    lines.append("\n### Per-Paper AST Breakdown")
    for r in results:
        lines.append(f"\n#### Mode: `{r['mode']}`")
        lines.append("| Paper | Actual Mode | Chunks (bbox) | Tables (bbox) | Figures |")
        lines.append("| :--- | :--- | :---: | :---: | ---: |")
        for x in r["cache_audit"]:
            lines.append(
                f"| `{x['file']}` | `{x['mode']}` | {x['chunks']} ({x['chunks_bbox']}) | "
                f"{x['tables']} ({x['tables_bbox']}) | {x['figures']} |"
            )

    lines.append("\n## 2. Question-by-Question Comparison (`Q1`–`Q16`)")
    by_mode = {r["mode"]: {q["qid"]: q for q in r["qa"]} for r in results}
    for qid, cat, question in QUESTIONS:
        lines.append(f"\n---\n### {qid} — {cat}")
        lines.append(f"**Question:** {question}\n")
        for r in results:
            m = r["mode"]
            q = by_mode[m][qid]
            top_cites = ", ".join(
                f"`{h['paper']} p.{h['page']}`{'[tbl]' if h['has_table'] else ''}"
                for h in q["hits"][:6]
            )
            lines.append(
                f"**[{m.upper()}]** Route=`{q['route_mode']}` | Ret=`{q['ret_ms']} ms` | "
                f"LLM=`{round(q['gen_ms'] / 1000, 2)}s` | Hits: {top_cites}\n"
            )
            lines.append(q["answer"])
            lines.append("")

    return "\n".join(lines)


def _port_open(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _ensure_neo4j(timeout: int = 35):
    settings = get_settings()
    if not (settings.neo4j_uri and settings.neo4j_user and settings.neo4j_password):
        return None
    if _port_open("127.0.0.1", 7687):
        print("[Eval] Neo4j is already online on port 7687.", flush=True)
        return None
    if settings.neo4j_bin and settings.neo4j_bin.exists():
        print(f"[Eval] Starting Neo4j ({settings.neo4j_bin})...", flush=True)
        flags = subprocess.CREATE_NEW_CONSOLE if os.name == "nt" else 0
        proc = subprocess.Popen([str(settings.neo4j_bin), "console"], creationflags=flags)
        start = time.time()
        while time.time() - start < timeout:
            if _port_open("127.0.0.1", 7687):
                print(f"[Eval] Neo4j online in {round(time.time() - start, 1)}s.", flush=True)
                return proc
            time.sleep(1)
        print("[Eval] Neo4j boot timed out; continuing with local offline store.", flush=True)
        return proc
    print("[Eval] NEO4J_URI set but NEO4J_BAT not found; using local offline store.", flush=True)
    return None


def main() -> int:
    ensure_dirs()
    parser = argparse.ArgumentParser(description="Run clean dual-mode (local vs hybrid) LitGraph eval")
    parser.add_argument("--pdf-dir", required=True, help="Folder containing the 9 benchmark PDFs")
    parser.add_argument("--modes", nargs="+", choices=["local", "hybrid"], default=["local", "hybrid"])
    parser.add_argument("--skip-llm", action="store_true", help="Benchmark parse + retrieval only")
    args = parser.parse_args()

    src_dir = Path(args.pdf_dir).resolve()
    found = sorted(src_dir.glob("*.pdf"))
    if not found:
        raise SystemExit(f"No PDFs found in {src_dir}")

    # Copy PDFs to a safe temp staging folder so wiping data/raw_pdfs/ never deletes source files
    neo4j_proc = _ensure_neo4j()
    try:
        with tempfile.TemporaryDirectory(prefix="litgraph_eval_src_") as tmp:
            staged_src = []
            for p in found:
                dst = Path(tmp) / p.name
                shutil.copy2(p, dst)
                staged_src.append(dst)

            all_results = []
            for mode in args.modes:
                all_results.append(run_mode(mode, staged_src, skip_llm=args.skip_llm))
    finally:
        if neo4j_proc is not None:
            print("[Eval] Stopping Neo4j process started for eval...", flush=True)
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(neo4j_proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                neo4j_proc.terminate()

    report = render_report(all_results)
    out_path = LOGS_DIR / "dual_mode_eval_report.md"
    out_path.write_text(report, encoding="utf-8")
    print(f"\n=== Saved unified report -> {out_path} ===", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
