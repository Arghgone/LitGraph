"""Batch-parse PDFs with OpenDataLoader then index into the graph store (instrumented)."""

from __future__ import annotations

import argparse
import contextlib
import io
from collections.abc import Callable
from pathlib import Path

from src.indexer import Neo4jIndexer
from src.parser import parse_pdfs
from src.server_manager import disable_ecoqos_and_set_normal_priority
from src.telemetry import log_event, new_run_id, set_run_id, timed_span


class _LineStreamRedirect(io.TextIOBase):
    """Forward line-buffered writes to a callback while keeping CLI stdout intact when None."""

    def __init__(self, cb: Callable[[str], None]):
        super().__init__()
        self._cb = cb
        self._buf = ""

    def write(self, s: str) -> int:
        if not s:
            return 0
        self._buf += s
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            clean = line.rstrip("\r")
            if clean:
                self._cb(clean)
        return len(s)

    def flush(self) -> None:
        if self._buf:
            clean = self._buf.rstrip("\r")
            if clean:
                self._cb(clean)
            self._buf = ""


def _emit(msg: str, log_cb: Callable[[str], None] | None) -> None:
    if log_cb is not None:
        log_cb(msg)
    else:
        print(msg, flush=True)


def run_ingest_pipeline(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
    hybrid_mode: str = "auto",
    verbose: bool = True,
    log_cb: Callable[[str], None] | None = None,
    embedder=None,
    store=None,
    provider_mode: str = "auto",
    gpu_mem_limit: int | None = None,
) -> list[Path]:
    """Core callable ingestion pipeline reusable in-process by FastAPI and via CLI."""
    owns_store = store is None
    redirect_ctx = (
        contextlib.redirect_stdout(_LineStreamRedirect(log_cb))
        if log_cb is not None
        else contextlib.nullcontext()
    )
    with redirect_ctx:
        with timed_span(
            "ingest.total",
            include_hw=True,
            file_count=len(pdf_paths),
            requested_mode=mode or "config_default",
            hybrid_mode=hybrid_mode,
            ocr=do_ocr,
            in_process=log_cb is not None,
        ) as total_meta:
            json_paths = parse_pdfs(
                pdf_paths,
                do_ocr=do_ocr,
                mode=mode,
                hybrid_mode=hybrid_mode,
                verbose=verbose,
            )
            if not json_paths:
                total_meta["indexed"] = 0
                return []

            _emit("[Ingest] Initializing graph store & FastEmbed...", log_cb)
            with timed_span(
                "ingest.indexer_init",
                include_hw=True,
                reused_embedder=embedder is not None,
                reused_store=not owns_store,
                provider_mode=provider_mode,
            ) as init_meta:
                indexer = Neo4jIndexer(
                    backend=store,
                    embedder=embedder,
                    provider_mode=provider_mode,
                    gpu_mem_limit=gpu_mem_limit,
                )
                init_meta["backend"] = indexer.backend.name
                init_meta["active_cuda"] = indexer._use_cuda

            try:
                with timed_span("ingest.init_schema", backend=indexer.backend.name):
                    indexer.init_schema()
                _emit(
                    f"[Ingest] Batch-embedding & indexing {len(json_paths)} file(s) -> {indexer.backend.name} "
                    f"(provider={'cuda' if indexer._use_cuda else 'cpu'})...",
                    log_cb,
                )
                indexer.index_files([str(jp) for jp in json_paths])
                total_meta["backend"] = indexer.backend.name
                total_meta["indexed"] = len(json_paths)
                total_meta["active_cuda"] = indexer._use_cuda
            finally:
                if owns_store:
                    indexer.close()
            return json_paths


def ingest_batch(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
    hybrid_mode: str = "auto",
    verbose: bool = True,
) -> list[Path]:
    return run_ingest_pipeline(
        pdf_paths,
        do_ocr=do_ocr,
        mode=mode,
        hybrid_mode=hybrid_mode,
        verbose=verbose,
    )


def ingest(pdf_path: str | Path, *, do_ocr: bool = False, mode: str | None = None) -> None:
    ingest_batch([pdf_path], do_ocr=do_ocr, mode=mode)


def main() -> None:
    parser = argparse.ArgumentParser(description="Batch-ingest PDFs into LitGraph")
    parser.add_argument("--pdf", action="append", dest="pdfs", help="Single PDF path (repeatable)")
    parser.add_argument("--pdfs", nargs="+", dest="pdf_list", help="Multiple PDF paths")
    parser.add_argument("--mode", choices=["hybrid", "local"], default=None, help="Override parser mode")
    parser.add_argument("--hybrid-mode", choices=["auto", "full"], default="auto", help="Hybrid triage mode")
    parser.add_argument("--ocr", action="store_true", help="Force OCR in hybrid mode")
    parser.add_argument("--quiet", action="store_true", help="Suppress verbose backend output")
    parser.add_argument("--run-id", default=None, help="Correlation run_id for telemetry")
    args = parser.parse_args()

    set_run_id(args.run_id or new_run_id("ingest"))
    sched = disable_ecoqos_and_set_normal_priority()
    log_event("ingest.scheduling", "ok" if sched.get("ecoqos_disabled") or sched.get("priority_set") else "noop", **sched)

    batch = [*(args.pdfs or []), *(args.pdf_list or [])]
    if not batch:
        parser.error("Provide at least one PDF via --pdf or --pdfs")

    log_event("ingest.cli", "start", pdfs=batch, mode=args.mode, hybrid_mode=args.hybrid_mode, ocr=args.ocr)
    ingest_batch(batch, do_ocr=args.ocr, mode=args.mode, hybrid_mode=args.hybrid_mode, verbose=not args.quiet)


if __name__ == "__main__":
    main()
