"""Resumable per-PDF local ingest for brutal_mixed_60 (Stage 0.3 smoke & Stage 1 full).

Runs each PDF in an isolated child process with:
    timeout_s = max(300, int(page_count * 3))
and commits strictly into a sandboxed corpus DB inside eval/brutal_mixed_60/.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from _sandbox import BRUTAL_DIR, assert_src_paths_sandboxed, enforce_sandbox, get_vram_used_mb


def _db_stats_for_paper(db_path: Path, paper_id: str, page_count: int) -> dict[str, Any]:
    """Query SQLite (units + documents + doc_tables) after ingesting one PDF."""
    if not db_path.exists():
        return {}
    con = sqlite3.connect(str(db_path), timeout=30)
    try:
        cur = con.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "units" not in tables or "documents" not in tables:
            return {"tables_present": sorted(tables)}

        row_doc = cur.execute("SELECT id FROM documents WHERE filename = ?", (paper_id,)).fetchone()
        if not row_doc:
            return {"unit_count_total": 0, "pages_with_units": 0, "empty_page_rate": 1.0 if page_count > 0 else 0.0,
                    "unit_counts": {}, "table_count": 0, "units_over_512_tokens": 0, "units_over_512_tokens_pct": 0.0}
        doc_id = row_doc[0]

        row_cnt = cur.execute("SELECT COUNT(*) FROM units WHERE doc_id = ?", (doc_id,)).fetchone()[0]
        pages_with_units = cur.execute(
            "SELECT COUNT(DISTINCT page_no) FROM units WHERE doc_id = ? AND page_no > 0", (doc_id,)
        ).fetchone()[0]

        unit_counts: dict[str, int] = {}
        for k, v in cur.execute(
            "SELECT COALESCE(kind, 'unknown'), COUNT(*) FROM units WHERE doc_id = ? GROUP BY kind", (doc_id,)
        ).fetchall():
            unit_counts[str(k)] = int(v)

        table_count = 0
        if "doc_tables" in tables:
            table_count = cur.execute("SELECT COUNT(*) FROM doc_tables WHERE doc_id = ?", (doc_id,)).fetchone()[0]

        over_512 = cur.execute(
            "SELECT COUNT(*) FROM units WHERE doc_id = ? AND COALESCE(token_count, 0) > 512", (doc_id,)
        ).fetchone()[0]

        empty_rate = round(max(0.0, 1.0 - (pages_with_units / max(1, page_count))), 4) if page_count > 0 else 0.0
        over_512_pct = round(100.0 * over_512 / max(1, row_cnt), 2) if row_cnt > 0 else 0.0
        return {
            "unit_count_total": int(row_cnt),
            "pages_with_units": int(pages_with_units),
            "empty_page_rate": empty_rate,
            "unit_counts": unit_counts,
            "table_count": int(table_count),
            "units_over_512_tokens": int(over_512),
            "units_over_512_tokens_pct": over_512_pct,
        }
    finally:
        con.close()


def _run_single_worker(args: argparse.Namespace) -> int:
    """Worker entrypoint executed in a fresh subprocess for one PDF."""
    sandbox_dir = enforce_sandbox(Path(args.sandbox_data))
    paths = assert_src_paths_sandboxed(ROOT)
    os.environ["LITGRAPH_PROFILE"] = "gpu_6gb"
    os.environ["PARSER_MODE"] = "local"

    import psutil
    import src.corpus_db as scdb
    from src.parser import parse_pdfs
    from src.indexer import CorpusIndexer

    pdf_path = Path(args.pdf).resolve()
    db_path = Path(args.db).resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = db_path
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")

    peak_ram = [0.0]
    peak_vram = [0.0]
    stop_evt = threading.Event()

    def _monitor() -> None:
        proc = psutil.Process(os.getpid())
        while not stop_evt.is_set():
            try:
                rss = proc.memory_info().rss / (1024 * 1024)
                if rss > peak_ram[0]:
                    peak_ram[0] = rss
            except Exception:
                pass
            v = get_vram_used_mb()
            if v > peak_vram[0]:
                peak_vram[0] = v
            stop_evt.wait(1.0)

    mon = threading.Thread(target=_monitor, daemon=True)
    mon.start()

    t_start = time.perf_counter()
    parse_s = 0.0
    embed_s = 0.0
    sqlite_s = 0.0
    status = "ok"
    error_msg = ""

    try:
        # Check if already indexed
        backend.init_schema()
        existing = backend.indexed_paper_ids()
        paper_id = pdf_path.name
        if paper_id in existing and not args.force:
            status = "skipped_existing"
        else:
            tp0 = time.perf_counter()
            json_paths = parse_pdfs(
                [pdf_path],
                do_ocr=False,
                mode="local",
                verbose=False,
                force=args.force,
            )
            parse_s = round(time.perf_counter() - tp0, 2)
            if not json_paths:
                status = "error"
                error_msg = "parse_pdfs returned empty list"
            else:
                ti0 = time.perf_counter()
                indexer = CorpusIndexer(backend=backend, provider_mode="auto")
                indexer.init_schema()
                # Time embed vs sqlite roughly via indexer.backend.index_json hook
                orig_index_json = backend.index_json
                sql_acc = [0.0]

                def _timed_index_json(data: dict, *, save: bool = True):
                    ts0 = time.perf_counter()
                    res = orig_index_json(data, save=save)
                    sql_acc[0] += time.perf_counter() - ts0
                    return res

                backend.index_json = _timed_index_json
                indexer.index_files([str(json_paths[0])])
                total_idx = time.perf_counter() - ti0
                sqlite_s = round(sql_acc[0], 2)
                embed_s = round(max(0.0, total_idx - sql_acc[0]), 2)
    except Exception as exc:
        status = "error"
        error_msg = f"{type(exc).__name__}: {exc}"
    finally:
        stop_evt.set()
        mon.join(timeout=2.0)

    total_s = round(time.perf_counter() - t_start, 2)
    db_stats = _db_stats_for_paper(db_path, pdf_path.name, int(args.page_count))
    result = {
        "pdf_filename": pdf_path.name,
        "page_count": int(args.page_count),
        "status": status,
        "error": error_msg,
        "parse_s": parse_s,
        "embed_s": embed_s,
        "sqlite_s": sqlite_s,
        "total_s": total_s,
        "peak_ram_mb": round(peak_ram[0], 1),
        "peak_vram_mb": round(peak_vram[0], 1),
        "sandbox_paths": paths,
        **db_stats,
    }
    print("WORKER_JSON:" + json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if status in {"ok", "skipped_existing"} else 1


def _run_parent(args: argparse.Namespace) -> int:
    sandbox_dir = enforce_sandbox(Path(args.sandbox_data))
    paths = assert_src_paths_sandboxed(ROOT)
    print(f"[Ingest] Sandbox verified: {paths['DATA_DIR']}", flush=True)

    manifest = json.loads((BRUTAL_DIR / "manifest.json").read_text(encoding="utf-8"))
    docs = list(manifest["documents"])
    if args.only_pdfs:
        wanted = {x.strip() for x in args.only_pdfs.split(",") if x.strip()}
        docs = [d for d in docs if d["pdf_filename"] in wanted]
    if args.limit and args.limit > 0:
        docs = docs[: args.limit]

    db_path = Path(args.db).resolve()
    if not str(db_path).startswith(str(BRUTAL_DIR)):
        raise RuntimeError(f"SANDBOX VIOLATION: db_path={db_path} outside {BRUTAL_DIR}")
    report_path = Path(args.report).resolve()
    report_path.parent.mkdir(parents=True, exist_ok=True)

    # Load prior report for resumability
    per_pdf: dict[str, dict[str, Any]] = {}
    if report_path.exists() and not args.force:
        try:
            old = json.loads(report_path.read_text(encoding="utf-8"))
            for row in old.get("per_pdf") or []:
                per_pdf[row["pdf_filename"]] = row
        except Exception:
            pass

    pdfs_dir = BRUTAL_DIR / "pdfs"
    total_docs = len(docs)
    t_suite = time.perf_counter()

    for idx, doc in enumerate(docs, start=1):
        fn = doc["pdf_filename"]
        pages = int(doc.get("page_count") or 1)
        prev = per_pdf.get(fn)
        if prev and prev.get("status") == "ok" and not args.force:
            print(f"[{idx:02d}/{total_docs}] SKIP (already ok): {fn} ({pages}p)", flush=True)
            continue

        timeout_s = max(300, int(pages * 3))
        pdf_path = pdfs_dir / fn
        cmd = [
            sys.executable,
            str(Path(__file__).resolve()),
            "--worker",
            "--pdf", str(pdf_path),
            "--page-count", str(pages),
            "--db", str(db_path),
            "--sandbox-data", str(sandbox_dir),
        ]
        if args.force:
            cmd.append("--force")

        print(f"[{idx:02d}/{total_docs}] INGEST {fn} ({pages}p, timeout={timeout_s}s)...", flush=True)
        tw0 = time.perf_counter()
        env = os.environ.copy()
        env["LITGRAPH_DATA_DIR"] = str(sandbox_dir)
        env["HF_HUB_OFFLINE"] = "1"
        env["TRANSFORMERS_OFFLINE"] = "1"
        env["LITGRAPH_PROFILE"] = "gpu_6gb"
        env["PARSER_MODE"] = "local"

        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout_s,
                env=env,
                encoding="utf-8",
                errors="replace",
            )
            wall_s = round(time.perf_counter() - tw0, 2)
            row = None
            for line in (proc.stdout or "").splitlines():
                if line.startswith("WORKER_JSON:"):
                    row = json.loads(line[len("WORKER_JSON:"):])
            if row is None:
                row = {
                    "pdf_filename": fn,
                    "page_count": pages,
                    "status": "error",
                    "error": f"No WORKER_JSON (rc={proc.returncode}): {(proc.stderr or '')[-500:]}",
                    "total_s": wall_s,
                }
            row["benchmark"] = doc.get("benchmark")
            row["subset"] = doc.get("subset")
            row["timeout_s"] = timeout_s
            per_pdf[fn] = row
        except subprocess.TimeoutExpired:
            wall_s = round(time.perf_counter() - tw0, 2)
            per_pdf[fn] = {
                "pdf_filename": fn,
                "benchmark": doc.get("benchmark"),
                "subset": doc.get("subset"),
                "page_count": pages,
                "status": "timeout",
                "error": f"Timeout after {timeout_s}s",
                "total_s": wall_s,
                "timeout_s": timeout_s,
            }

        # Checkpoint report after EVERY PDF
        _write_report(report_path, db_path, per_pdf, time.perf_counter() - t_suite)
        r = per_pdf[fn]
        print(
            f"    -> {r['status']} | {r.get('total_s', 0)}s "
            f"(parse={r.get('parse_s', 0)}s embed={r.get('embed_s', 0)}s sql={r.get('sqlite_s', 0)}s) | "
            f"units={r.get('unit_count_total', 0)} empty={r.get('empty_page_rate', 0)} "
            f"tbl={r.get('table_count', 0)} >512tok={r.get('units_over_512_tokens_pct', 0)}% | "
            f"RAM={r.get('peak_ram_mb', 0)}MB VRAM={r.get('peak_vram_mb', 0)}MB",
            flush=True,
        )

    summary = _write_report(report_path, db_path, per_pdf, time.perf_counter() - t_suite)
    print("\n=== INGEST SUMMARY ===", flush=True)
    print(json.dumps(summary, indent=2), flush=True)
    return 0 if summary["error"] == 0 and summary["timeout"] == 0 else 1


def _write_report(report_path: Path, db_path: Path, per_pdf: dict[str, dict[str, Any]], elapsed_s: float) -> dict[str, Any]:
    rows = list(per_pdf.values())
    ok = sum(1 for r in rows if r.get("status") in {"ok", "skipped_existing"})
    timeout = sum(1 for r in rows if r.get("status") == "timeout")
    err = sum(1 for r in rows if r.get("status") == "error")
    total_pages = sum(int(r.get("page_count") or 0) for r in rows)
    total_units = sum(int(r.get("unit_count_total") or 0) for r in rows)
    total_tables = sum(int(r.get("table_count") or 0) for r in rows)
    total_over512 = sum(int(r.get("units_over_512_tokens") or 0) for r in rows)
    empty_rates = [float(r["empty_page_rate"]) for r in rows if "empty_page_rate" in r]
    summary = {
        "total_pdfs": len(rows),
        "ok": ok,
        "timeout": timeout,
        "error": err,
        "total_pages": total_pages,
        "total_units": total_units,
        "total_tables": total_tables,
        "units_over_512_tokens": total_over512,
        "units_over_512_tokens_pct": round(100.0 * total_over512 / max(1, total_units), 2),
        "mean_empty_page_rate": round(sum(empty_rates) / max(1, len(empty_rates)), 4) if empty_rates else 0.0,
        "peak_ram_mb": max((float(r.get("peak_ram_mb") or 0.0) for r in rows), default=0.0),
        "peak_vram_mb": max((float(r.get("peak_vram_mb") or 0.0) for r in rows), default=0.0),
        "total_wall_s": round(elapsed_s, 1),
        "db_path": str(db_path),
        "db_size_mb": round(db_path.stat().st_size / (1024 * 1024), 2) if db_path.exists() else 0.0,
    }
    report_path.write_text(
        json.dumps({"summary": summary, "per_pdf": rows}, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    return summary


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--worker", action="store_true")
    ap.add_argument("--pdf", default="")
    ap.add_argument("--page-count", type=int, default=1)
    ap.add_argument("--db", default=str(BRUTAL_DIR / "corpus_local.db"))
    ap.add_argument("--report", default=str(ROOT / "eval" / "brutal_harness" / "ingest_local_report.json"))
    ap.add_argument("--sandbox-data", default=str(BRUTAL_DIR / "_sandbox_data"))
    ap.add_argument("--only-pdfs", default="")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    if args.worker:
        return _run_single_worker(args)
    return _run_parent(args)


if __name__ == "__main__":
    raise SystemExit(main())
