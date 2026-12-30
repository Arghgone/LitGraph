"""Batch-parse PDFs with OpenDataLoader then index into the graph store (instrumented)."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
from collections.abc import Callable
from pathlib import Path

from src.indexer import CorpusIndexer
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


def _emit_event(event_cb: Callable[[dict], None] | None, payload: dict) -> None:
    if event_cb is None:
        return
    try:
        event_cb(payload)
    except Exception:
        pass


def run_ingest_pipeline(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
    hybrid_mode: str = "auto",
    verbose: bool = True,
    log_cb: Callable[[str], None] | None = None,
    event_cb: Callable[[dict], None] | None = None,
    embedder=None,
    store=None,
    provider_mode: str = "auto",
    gpu_mem_limit: int | None = None,
    force: bool = False,
    deep_scientific: bool = False,
    preinspected: dict[str, tuple[dict[int, float], dict]] | None = None,
) -> list[Path]:
    """Core callable ingestion pipeline reusable in-process by FastAPI and via CLI."""
    import time as _time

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
            force=force,
            deep_scientific=deep_scientific,
            in_process=log_cb is not None,
        ) as total_meta:
            json_paths = parse_pdfs(
                pdf_paths,
                do_ocr=do_ocr,
                mode=mode,
                hybrid_mode=hybrid_mode,
                verbose=verbose,
                force=force,
                deep_scientific=deep_scientific,
                event_cb=event_cb,
                preinspected=preinspected,
            )
            if not json_paths:
                total_meta["indexed"] = 0
                return []

            _emit_event(
                event_cb,
                {
                    "type": "phase",
                    "phase": "embed_index",
                    "ts_ms": round(_time.time() * 1000, 1),
                    "meta": {"file_count": len(json_paths), "provider_mode": provider_mode},
                },
            )
            _emit("[Ingest] Initializing graph store & FastEmbed...", log_cb)
            # Release parser/OCR GPU buffers before loading/running the embedder
            try:
                import gc
                import sys
                gc.collect()
                _torch = sys.modules.get("torch")
                if _torch is not None and _torch.cuda.is_available():
                    _torch.cuda.empty_cache()
            except Exception:
                pass
            with timed_span(
                "ingest.indexer_init",
                include_hw=True,
                reused_embedder=embedder is not None,
                reused_store=not owns_store,
                provider_mode=provider_mode,
            ) as init_meta:
                indexer = CorpusIndexer(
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

                indexed_shas = indexer.backend.indexed_paper_shas() if not force else {}

                pending_json_paths: list[str] = []
                pending_stats: list[tuple[str, dict]] = []
                skipped_delta = 0

                for jp in json_paths:
                    try:
                        ast_meta = json.loads(Path(jp).read_text(encoding="utf-8"))
                    except Exception:
                        pending_json_paths.append(str(jp))
                        continue
                    fname = str(ast_meta.get("file_name") or f"{Path(jp).stem}.pdf")
                    src_sha = str(ast_meta.get("source_sha256") or "")
                    stats = {
                        "chunks": len(ast_meta.get("text_chunks") or []),
                        "tables": len(ast_meta.get("tables") or []),
                        "figures": len(ast_meta.get("figures") or []),
                        "formulas": int(ast_meta.get("formulas_count", 0)),
                        "ocr_pages": len(ast_meta.get("ocr_pages") or []),
                        "unreadable_pages": list(ast_meta.get("unreadable_pages") or []),
                        "parser_warnings": list(ast_meta.get("parser_warnings") or []),
                    }
                    stored_sha = indexed_shas.get(fname, "")

                    if not force and src_sha and fname in indexed_shas and stored_sha == src_sha:
                        _emit(f"[Delta] Already indexed (unchanged): {fname}", log_cb)
                        log_event(
                            "ingest.delta_skip_indexed",
                            "ok",
                            file=fname,
                            source_sha256=src_sha[:12],
                        )
                        skipped_delta += 1
                        _emit_event(
                            event_cb,
                            {
                                "type": "paper_progress",
                                "phase": "delta_skip",
                                "paper_id": fname,
                                "completed": skipped_delta,
                                "total": len(json_paths),
                                "stats": stats,
                            },
                        )
                        continue

                    pending_json_paths.append(str(jp))
                    pending_stats.append((fname, stats))

                if pending_json_paths:
                    # Populate authors_json from PDF metadata (split on ';') or verified Page-1 LLM extraction
                    from src.authors import extract_authors_from_pdf
                    from src.paths import RAW_PDFS
                    from src.server_manager import get_active_model_id, is_server_online
                    from src.synthesizer import LitGraphSynthesizer

                    raw_dir = Path(pdf_paths[0]).parent if pdf_paths else RAW_PDFS
                    llm_client = None
                    llm_model = ""
                    if is_server_online():
                        try:
                            llm_client = LitGraphSynthesizer().client
                            llm_model = get_active_model_id()
                        except Exception:
                            llm_client = None
                    for jp_str in pending_json_paths:
                        jp = Path(jp_str)
                        try:
                            ast_obj = json.loads(jp.read_text(encoding="utf-8"))
                        except Exception:
                            continue
                        if ast_obj.get("authors"):
                            continue
                        fname = str(ast_obj.get("file_name") or f"{jp.stem}.pdf")
                        pdf_cand = raw_dir / fname
                        if pdf_cand.exists():
                            authors = extract_authors_from_pdf(pdf_cand, client=llm_client, model=llm_model)
                            if authors:
                                ast_obj["authors"] = authors
                                jp.write_text(json.dumps(ast_obj, ensure_ascii=False), encoding="utf-8")

                    _emit(
                        f"[Ingest] Batch-embedding & indexing {len(pending_json_paths)} file(s) -> {indexer.backend.name} "
                        f"(provider={'cuda' if indexer._use_cuda else 'cpu'}, skipped={skipped_delta})...",
                        log_cb,
                    )
                    total_all_files = len(json_paths)

                    def _embed_progress_cb(info: dict) -> None:
                        st_name = str(info.get("stage") or "embed")
                        if st_name == "graph_links":
                            _emit_event(
                                event_cb,
                                {
                                    "type": "phase",
                                    "phase": "graph_links",
                                    "current_stage": "graph_links",
                                    "ts_ms": round(_time.time() * 1000, 1),
                                    "meta": {
                                        "embedded_files": int(info.get("embedded_files", len(pending_stats))),
                                        "total_files": int(info.get("total_files", len(pending_stats))),
                                        "embedded_units": int(info.get("embedded_units", 0)),
                                        "total_units": int(info.get("total_units", 0)),
                                    },
                                },
                            )
                        else:
                            _emit_event(
                                event_cb,
                                {
                                    "type": "embed_progress",
                                    "current_stage": "embed",
                                    "embedded_units": int(info.get("embedded_units", 0)),
                                    "total_units": int(info.get("total_units", 0)),
                                    "embedded_files": int(info.get("embedded_files", 0)),
                                    "total_files": int(info.get("total_files", total_all_files)),
                                    "paper_id": str(info.get("paper_id") or ""),
                                },
                            )

                    indexer.index_files(pending_json_paths, progress_cb=_embed_progress_cb)
                    for idx_p, (fname, stats) in enumerate(pending_stats, start=1):
                        _emit_event(
                            event_cb,
                            {
                                "type": "paper_progress",
                                "phase": "embed_index",
                                "paper_id": fname,
                                "completed": idx_p,
                                "total": len(pending_stats),
                                "stats": stats,
                            },
                        )
                else:
                    _emit(
                        f"[Delta] All {len(json_paths)} file(s) unchanged; skipped re-embedding & re-indexing.",
                        log_cb,
                    )

                total_meta["backend"] = indexer.backend.name
                total_meta["indexed"] = len(pending_json_paths)
                total_meta["skipped_unchanged"] = skipped_delta
                total_meta["active_cuda"] = indexer._use_cuda
            finally:
                if owns_store:
                    indexer.close()
                # Release ephemeral batch-ingest CUDA arena immediately after indexing completes.
                if getattr(indexer, "_use_cuda", False):
                    try:
                        from src.indexer import release_embedder

                        release_embedder(indexer.embedder)
                    except Exception:
                        pass
            return json_paths


def ingest_batch(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
    hybrid_mode: str = "auto",
    verbose: bool = True,
    force: bool = False,
) -> list[Path]:
    return run_ingest_pipeline(
        pdf_paths,
        do_ocr=do_ocr,
        mode=mode,
        hybrid_mode=hybrid_mode,
        verbose=verbose,
        force=force,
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
    parser.add_argument("--force", action="store_true", help="Force re-parse and re-index even if SHA-256 unchanged")
    parser.add_argument("--quiet", action="store_true", help="Suppress verbose backend output")
    parser.add_argument("--run-id", default=None, help="Correlation run_id for telemetry")
    args = parser.parse_args()

    set_run_id(args.run_id or new_run_id("ingest"))
    sched = disable_ecoqos_and_set_normal_priority()
    log_event("ingest.scheduling", "ok" if sched.get("ecoqos_disabled") or sched.get("priority_set") else "noop", **sched)

    batch = [*(args.pdfs or []), *(args.pdf_list or [])]
    if not batch:
        parser.error("Provide at least one PDF via --pdf or --pdfs")

    log_event("ingest.cli", "start", pdfs=batch, mode=args.mode, hybrid_mode=args.hybrid_mode, ocr=args.ocr, force=args.force)
    ingest_batch(batch, do_ocr=args.ocr, mode=args.mode, hybrid_mode=args.hybrid_mode, verbose=not args.quiet, force=args.force)


if __name__ == "__main__":
    main()
