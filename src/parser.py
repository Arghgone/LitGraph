"""Visual AST parser: Docling layout, tables, and TOPLEFT provenance boxes."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import torch  # noqa: F401 — load before transformers/docling

from docling.datamodel.base_models import InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling_core.types.doc.items.node import DocItem
from docling_core.types.doc.items.table.table import TableItem
from docling_core.types.doc.labels import DocItemLabel

from src.paths import DOCLING_CACHE, RAW_PDFS, ensure_dirs

SKIP_LABELS = {
    DocItemLabel.PAGE_HEADER,
    DocItemLabel.PAGE_FOOTER,
    DocItemLabel.DOCUMENT_INDEX,
}

MIN_CHUNK_CHARS = 220
MAX_CHUNK_CHARS = 1200


def _page_height(doc, page_no: int) -> float | None:
    page = doc.pages.get(page_no)
    if page is None:
        return None
    size = getattr(page, "size", None)
    return float(size.height) if size is not None else None


def _prov(item: DocItem, doc) -> tuple[int, list[float] | None]:
    if not getattr(item, "prov", None):
        return 1, None
    p = item.prov[0]
    page_no = int(p.page_no)
    bbox = p.bbox
    height = _page_height(doc, page_no)
    if height is not None:
        tl = bbox.to_top_left_origin(height)
        return page_no, [float(tl.l), float(tl.t), float(tl.r), float(tl.b)]
    return page_no, [float(x) for x in bbox.as_tuple()]


def _flush(buf: list[dict], chunks: list[dict]) -> None:
    if not buf:
        return
    text = " ".join(p["text"] for p in buf).strip()
    if len(text) < 40:
        buf.clear()
        return
    first, last = buf[0], buf[-1]
    bbox = first.get("bbox")
    chunks.append(
        {
            "text": text,
            "page_no": first["page_no"],
            "bbox": bbox,
            "section": first.get("section") or "",
            "label": "section_chunk",
        }
    )
    buf.clear()


def parse_pdf(pdf_path: str, *, do_ocr: bool = False) -> Path:
    ensure_dirs()
    pdf_file = Path(pdf_path).resolve()
    if not pdf_file.exists():
        raise FileNotFoundError(pdf_file)
    print(f"Parsing: {pdf_file.name}...")

    dest = RAW_PDFS / pdf_file.name
    if pdf_file != dest:
        dest.write_bytes(pdf_file.read_bytes())
        pdf_file = dest

    pipeline_opts = PdfPipelineOptions()
    pipeline_opts.do_ocr = do_ocr
    pipeline_opts.do_table_structure = True

    converter = DocumentConverter(
        format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline_opts)}
    )
    doc = converter.convert(str(pdf_file)).document

    ast_data: dict = {
        "file_name": pdf_file.name,
        "title": pdf_file.stem,
        "text_chunks": [],
        "tables": [],
        "figures": [],
        "references": [],
        "summary_card": {
            "methodology": "",
            "benchmarks": "",
            "key_findings": "",
            "findings": "",
        },
    }

    abstract_parts: list[str] = []
    method_parts: list[str] = []
    finding_parts: list[str] = []
    in_abstract = False
    current_section = ""
    buf: list[dict] = []

    for item, _level in doc.iterate_items():
        label = getattr(item, "label", None)
        if label in SKIP_LABELS:
            continue
        if isinstance(item, TableItem):
            _flush(buf, ast_data["text_chunks"])
            page_no, bbox = _prov(item, doc)
            try:
                markdown = item.export_to_markdown(doc=doc)
            except TypeError:
                markdown = item.export_to_markdown()
            ast_data["tables"].append(
                {
                    "markdown": markdown,
                    "page_no": page_no,
                    "bbox": bbox,
                    "section": current_section,
                }
            )
            continue

        text = (getattr(item, "text", None) or "").strip()
        if not text:
            continue

        page_no, bbox = _prov(item, doc) if isinstance(item, DocItem) else (1, None)
        label_val = str(label) if label is not None else "text"

        if label in {DocItemLabel.TITLE} and len(text) < 240:
            ast_data["title"] = text
            continue

        if label == DocItemLabel.SECTION_HEADER or label_val == "section_header":
            _flush(buf, ast_data["text_chunks"])
            current_section = text
            in_abstract = bool(re.search(r"abstract", text, re.I))
            continue

        if in_abstract:
            abstract_parts.append(text)
            if len(" ".join(abstract_parts)) > 900:
                in_abstract = False

        lowered = f"{current_section} {text}".lower()
        if any(k in lowered for k in ("method", "approach", "architecture")):
            method_parts.append(text)
        if any(k in lowered for k in ("result", "finding", "conclusion", "evaluation")):
            finding_parts.append(text)

        if label == DocItemLabel.REFERENCE:
            ast_data["references"].append({"text": text, "page_no": page_no, "bbox": bbox})
            continue

        buf.append(
            {
                "text": text,
                "page_no": page_no,
                "bbox": bbox,
                "section": current_section,
            }
        )
        joined = " ".join(p["text"] for p in buf)
        if len(joined) >= MAX_CHUNK_CHARS:
            _flush(buf, ast_data["text_chunks"])
        elif len(joined) >= MIN_CHUNK_CHARS and label in {
            DocItemLabel.PARAGRAPH,
            DocItemLabel.TEXT,
        }:
            _flush(buf, ast_data["text_chunks"])

    _flush(buf, ast_data["text_chunks"])

    findings = " ".join(abstract_parts) or " ".join(
        c["text"] for c in ast_data["text_chunks"][:3]
    )
    ast_data["summary_card"] = {
        "methodology": " ".join(method_parts)[:800],
        "benchmarks": "",
        "key_findings": " ".join(finding_parts)[:800] or findings[:800],
        "findings": findings[:800],
    }

    out_file = DOCLING_CACHE / f"{pdf_file.stem}.json"
    out_file.write_text(json.dumps(ast_data, indent=2), encoding="utf-8")
    print(f"Saved layout data to: {out_file}")
    return out_file


def main() -> int:
    parser = argparse.ArgumentParser(description="Parse a PDF with Docling")
    parser.add_argument("--pdf", type=str, required=True)
    parser.add_argument("--ocr", action="store_true", help="Enable OCR (slow, GPU)")
    args = parser.parse_args()
    try:
        parse_pdf(args.pdf, do_ocr=args.ocr)
        return 0
    except Exception as exc:
        print(f"Parse failed: {exc}", file=sys.stderr)
        return 1
    finally:
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
