"""Batch-parse PDFs with OpenDataLoader then index into the graph store (instrumented)."""

from __future__ import annotations

import argparse
import contextlib
import io
import json
from collections.abc import Callable
from pathlib import Path

from src.indexer import Neo4jIndexer
from src.parser import parse_pdfs
from src.server_manager import disable_ecoqos_and_set_normal_priority
from src.telemetry import log_event, new_run_id, set_run_id, timed_span
from src.workspaces import get_workspace_paths


def _manifest_path() -> Path:
    return get_workspace_paths()["local_graph"] / "indexed_manifest.json"


def _load_indexed_manifest() -> dict[str, str]:
    try:
        mp = _manifest_path()
        if mp.exists():
            data = json.loads(mp.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items() if v}
    except Exception:
        pass
    return {}


def _save_indexed_manifest(manifest: dict[str, str]) -> None:
    try:
        mp = _manifest_path()
        mp.parent.mkdir(parents=True, exist_ok=True)
        mp.write_text(json.dumps(manifest, indent=2, sort_keys=True), encoding="utf-8")
    except Exception:
        pass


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

                indexed_ids = indexer.indexed_paper_ids() if not force else set()
                manifest = _load_indexed_manifest()
                papers_meta = (
                    getattr(indexer.backend, "data", {}).get("papers")
                    if getattr(indexer.backend, "name", "") == "local"
                    else None
                )

                pending_json_paths: list[str] = []
                pending_shas: list[tuple[str, str]] = []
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
                    }
                    stored_sha = ""
                    if isinstance(papers_meta, dict) and isinstance(papers_meta.get(fname), dict):
                        stored_sha = str(papers_meta[fname].get("source_sha256") or "")
                    if not stored_sha:
                        stored_sha = manifest.get(fname, "")

                    if not force and src_sha and fname in indexed_ids and stored_sha == src_sha:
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
                    if src_sha:
                        pending_shas.append((fname, src_sha))

                if pending_json_paths:
                    _emit(
                        f"[Ingest] Batch-embedding & indexing {len(pending_json_paths)} file(s) -> {indexer.backend.name} "
                        f"(provider={'cuda' if indexer._use_cuda else 'cpu'}, skipped={skipped_delta})...",
                        log_cb,
                    )
                    indexer.index_files(pending_json_paths)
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
                    if pending_shas:
                        for fname, src_sha in pending_shas:
                            manifest[fname] = src_sha
                            if isinstance(papers_meta, dict) and isinstance(papers_meta.get(fname), dict):
                                papers_meta[fname]["source_sha256"] = src_sha
                        _save_indexed_manifest(manifest)
                        if getattr(indexer.backend, "name", "") == "local" and hasattr(indexer.backend, "_save"):
                            try:
                                indexer.backend._save()
                            except Exception:
                                pass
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
