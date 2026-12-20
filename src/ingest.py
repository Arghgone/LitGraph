"""Batch-parse PDFs with OpenDataLoader then index into the graph store."""

from __future__ import annotations

import argparse
from pathlib import Path

from src.indexer import Neo4jIndexer
from src.parser import parse_pdfs


def ingest_batch(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
) -> list[Path]:
    json_paths = parse_pdfs(pdf_paths, do_ocr=do_ocr, mode=mode)
    if not json_paths:
        return []

    indexer = Neo4jIndexer()
    try:
        indexer.init_schema()
        for jp in json_paths:
            indexer.index_json(str(jp))
    finally:
        indexer.close()
    return json_paths


def ingest(pdf_path: str | Path, *, do_ocr: bool = False, mode: str | None = None) -> None:
    ingest_batch([pdf_path], do_ocr=do_ocr, mode=mode)


def main() -> None:
    parser = argparse.ArgumentParser(description="Batch-ingest PDFs into LitGraph")
    parser.add_argument("--pdf", action="append", dest="pdfs", help="Single PDF path (repeatable)")
    parser.add_argument("--pdfs", nargs="+", dest="pdf_list", help="Multiple PDF paths")
    parser.add_argument("--mode", choices=["hybrid", "local"], default=None, help="Override parser mode")
    parser.add_argument("--ocr", action="store_true", help="Force OCR in hybrid mode")
    args = parser.parse_args()

    batch = [*(args.pdfs or []), *(args.pdf_list or [])]
    if not batch:
        parser.error("Provide at least one PDF via --pdf or --pdfs")

    ingest_batch(batch, do_ocr=args.ocr, mode=args.mode)


if __name__ == "__main__":
    main()
