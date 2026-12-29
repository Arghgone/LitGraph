"""Isolated cloned-DB re-ingest of ONLY OCR-flagged PDFs (Fix #1).

Leaves all born-digital PDFs (0 flagged pages) bit-for-bit untouched in corpus_local_ocr.db.
Saves per-PDF telemetry to eval/brutal_harness/ingest_local_ocr_report.json.
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pymupdf

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
SRC_DB = BRUTAL_DIR / "corpus_local.db"
DST_DB = BRUTAL_DIR / "corpus_local_ocr.db"
SANDBOX_DIR = BRUTAL_DIR / "_sandbox_data_ocr"
REPORT_PATH = HERE / "ingest_local_ocr_report.json"

sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from _sandbox import assert_src_paths_sandboxed, enforce_sandbox


def _db_stats(db_path: Path, filename: str, page_count: int) -> dict[str, Any]:
    con = sqlite3.connect(str(db_path), timeout=30)
    try:
        row = con.execute("SELECT id FROM documents WHERE filename = ?", (filename,)).fetchone()
        if not row:
            return {"units": 0, "pages_with_units": 0, "empty_page_rate": 1.0 if page_count > 0 else 0.0, "tables": 0}
        did = row[0]
        units = con.execute("SELECT COUNT(*) FROM units WHERE doc_id = ?", (did,)).fetchone()[0]
        pwu = con.execute("SELECT COUNT(DISTINCT page_no) FROM units WHERE doc_id = ? AND page_no > 0", (did,)).fetchone()[0]
        tbls = con.execute("SELECT COUNT(*) FROM doc_tables WHERE doc_id = ?", (did,)).fetchone()[0]
        return {
            "units": int(units),
            "pages_with_units": int(pwu),
            "empty_page_rate": round(max(0.0, 1.0 - (pwu / max(1, page_count))), 4),
            "tables": int(tbls),
        }
    finally:
        con.close()


def _worker(args_pdf: str, page_count: int) -> int:
    enforce_sandbox(SANDBOX_DIR)
    assert_src_paths_sandboxed(ROOT)
    os.environ["LITGRAPH_PROFILE"] = "gpu_6gb"
    os.environ["PARSER_MODE"] = "local"
    os.environ["LITGRAPH_LOCAL_AUTO_OCR"] = "1"

    import src.corpus_db as scdb
    from src.indexer import CorpusIndexer
    from src.parser import parse_pdfs

    pdf_path = Path(args_pdf).resolve()
    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = DST_DB
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")

    t0 = time.perf_counter()
    json_paths = parse_pdfs([pdf_path], do_ocr=False, mode="local", verbose=False, force=True)
    parse_s = round(time.perf_counter() - t0, 2)
    ast_meta = json.loads(Path(json_paths[0]).read_text(encoding="utf-8"))

    # Remove old document rows cleanly before re-indexing
    with backend._connect() as conn:
        row = conn.execute("SELECT id FROM documents WHERE filename = ?", (pdf_path.name,)).fetchone()
        if row:
            conn.execute("DELETE FROM documents WHERE id = ?", (row[0],))
            conn.commit()
    backend._cached_revision = ""

    t1 = time.perf_counter()
    indexer = CorpusIndexer(backend=backend, provider_mode="auto")
    indexer.init_schema()
    indexer.index_files([str(json_paths[0])])
    index_s = round(time.perf_counter() - t1, 2)

    out = {
        "pdf_filename": pdf_path.name,
        "page_count": page_count,
        "parse_s": parse_s,
        "index_s": index_s,
        "ocr_flagged_pages": list(ast_meta.get("ocr_flagged_pages") or []),
        "ocr_pages": list(ast_meta.get("ocr_pages") or []),
        "ocr_chunks_added": int(ast_meta.get("ocr_chunks_added") or 0),
        "ocr_elapsed_s": float(ast_meta.get("ocr_elapsed_s") or 0.0),
        "unreadable_pages": list(ast_meta.get("unreadable_pages") or []),
        "parser_warnings": list(ast_meta.get("parser_warnings") or []),
    }
    print("OCR_WORKER_JSON:" + json.dumps(out, ensure_ascii=False), flush=True)
    return 0


def _parent(scan_only: bool = False) -> int:
    enforce_sandbox(SANDBOX_DIR)
    assert_src_paths_sandboxed(ROOT)
    from src.parser import classify_page_for_local_ocr

    manifest = json.loads((BRUTAL_DIR / "manifest.json").read_text(encoding="utf-8"))
    split_m = json.loads((HERE / "split_manifest.json").read_text(encoding="utf-8"))
    pdfs_dir = BRUTAL_DIR / "pdfs"

    flagged: list[dict[str, Any]] = []
    for d in manifest["documents"]:
        fn = d["pdf_filename"]
        doc = pymupdf.open(str(pdfs_dir / fn))
        fpages = [i + 1 for i in range(len(doc)) if classify_page_for_local_ocr(doc[i])]
        doc.close()
        if fpages:
            flagged.append({
                "pdf_filename": fn,
                "benchmark": d["benchmark"],
                "split": split_m["pdf_to_split"][fn],
                "page_count": int(d["page_count"]),
                "flagged_count": len(fpages),
                "flagged_pages": fpages,
            })

    total_fp = sum(x["flagged_count"] for x in flagged)
    print(f"[OCR] Flagged PDFs: {len(flagged)} / 60 ({total_fp} total flagged pages)", flush=True)
    for x in flagged:
        print(f"  {x['split']:7s} | {x['benchmark']:15s} | {x['flagged_count']:3d}/{x['page_count']:3d}p | {x['pdf_filename']}", flush=True)

    if scan_only:
        return 0

    if not DST_DB.exists():
        shutil.copy2(SRC_DB, DST_DB)
        print(f"[OCR] Cloned {SRC_DB.name} -> {DST_DB.name}", flush=True)

    rows: list[dict[str, Any]] = []
    for idx, x in enumerate(flagged, start=1):
        fn = x["pdf_filename"]
        pages = x["page_count"]
        before = _db_stats(SRC_DB, fn, pages)
        print(f"[{idx:02d}/{len(flagged)}] OCR RE-INGEST {fn} ({x['flagged_count']}/{pages}p flagged)...", flush=True)
        timeout_s = max(600, int(x["flagged_count"] * 25 + pages * 2))
        env = os.environ.copy()
        env["LITGRAPH_DATA_DIR"] = str(SANDBOX_DIR)
        env["HF_HUB_OFFLINE"] = "1"
        env["TRANSFORMERS_OFFLINE"] = "1"
        env["LITGRAPH_LOCAL_AUTO_OCR"] = "1"

        tw0 = time.perf_counter()
        try:
            proc = subprocess.run(
                [sys.executable, str(Path(__file__).resolve()), "--worker", str(pdfs_dir / fn), str(pages)],
                capture_output=True,
                text=True,
                timeout=timeout_s,
                env=env,
                encoding="utf-8",
                errors="replace",
            )
            wdata = None
            for ln in (proc.stdout or "").splitlines():
                if ln.startswith("OCR_WORKER_JSON:"):
                    wdata = json.loads(ln[len("OCR_WORKER_JSON:"):])
            if wdata is None:
                raise RuntimeError(f"No OCR_WORKER_JSON (rc={proc.returncode}): {(proc.stderr or '')[-400:]}")
            after = _db_stats(DST_DB, fn, pages)
            row = {
                **x,
                "status": "ok",
                "before": before,
                "after": after,
                "parse_s": wdata["parse_s"],
                "index_s": wdata["index_s"],
                "ocr_elapsed_s": wdata["ocr_elapsed_s"],
                "ocr_pages_count": len(wdata["ocr_pages"]),
                "ocr_chunks_added": wdata["ocr_chunks_added"],
                "unreadable_pages": wdata["unreadable_pages"],
                "parser_warnings": wdata["parser_warnings"],
                "wall_s": round(time.perf_counter() - tw0, 2),
            }
        except Exception as exc:
            row = {
                **x,
                "status": "error",
                "error": f"{type(exc).__name__}: {exc}",
                "before": before,
                "after": _db_stats(DST_DB, fn, pages),
                "wall_s": round(time.perf_counter() - tw0, 2),
            }
        rows.append(row)
        print(
            f"    -> {row['status']} | units {row['before']['units']} -> {row['after']['units']} | "
            f"empty {row['before']['empty_page_rate']*100:.1f}% -> {row['after']['empty_page_rate']*100:.1f}% | "
            f"ocr={row.get('ocr_elapsed_s',0)}s | unreadable={len(row.get('unreadable_pages') or [])}",
            flush=True,
        )
        REPORT_PATH.write_text(
            json.dumps({
                "total_pdfs": 60,
                "flagged_pdfs": len(flagged),
                "untouched_born_digital_pdfs": 60 - len(flagged),
                "total_flagged_pages": total_fp,
                "per_pdf": rows,
            }, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )
    return 0


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "--worker":
        raise SystemExit(_worker(sys.argv[2], int(sys.argv[3])))
    raise SystemExit(_parent(scan_only="--scan-only" in sys.argv))
