"""Parse a PDF then index it into the graph store."""

from __future__ import annotations

import argparse

from src.indexer import Neo4jIndexer
from src.parser import parse_pdf


def ingest(pdf_path: str, *, do_ocr: bool = False) -> None:
    json_path = parse_pdf(pdf_path, do_ocr=do_ocr)
    indexer = Neo4jIndexer()
    indexer.init_schema()
    indexer.index_json(str(json_path))
    indexer.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pdf", required=True)
    parser.add_argument("--ocr", action="store_true")
    args = parser.parse_args()
    ingest(args.pdf, do_ocr=args.ocr)


if __name__ == "__main__":
    main()
