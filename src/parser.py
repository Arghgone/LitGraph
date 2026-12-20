"""Hardware-adaptive batch PDF parser powered by OpenDataLoader PDF."""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

import pymupdf

from src.config import get_settings
from src.paths import DOCLING_CACHE, RAW_PDFS, ensure_dirs

TARGET_CHUNK_CHARS = 850
MAX_CHUNK_CHARS = 1400
MIN_CHUNK_CHARS = 120

REF_SECTION_RE = re.compile(r"^\s*(\d+\.?\s*)?(references|bibliography|works cited)\b", re.I)
ABSTRACT_RE = re.compile(r"\babstract\b", re.I)
BENCHMARK_RE = re.compile(
    r"\b(benchmark|dataset|accuracy|f1|bleu|rouge|teds|latency|throughput|baseline|sota|table\s+\d+)\b",
    re.I,
)


def _check_runtime() -> None:
    if shutil.which("java") is None:
        raise RuntimeError(
            "Java 11+ is required by OpenDataLoader PDF but 'java' was not found on PATH. "
            "Install Eclipse Temurin JRE 17+ or add Java's bin directory to PATH."
        )


def _page_heights(pdf_file: Path) -> dict[int, float]:
    heights: dict[int, float] = {}
    with pymupdf.open(str(pdf_file)) as doc:
        for idx, page in enumerate(doc, start=1):
            heights[idx] = float(page.rect.height)
    return heights


def _to_top_left_bbox(raw_bbox: list | None, page_no: int, heights: dict[int, float]) -> list[float] | None:
    """Convert OpenDataLoader [left, bottom, right, top] to PyMuPDF [x0, y0, x1, y1]."""
    if not raw_bbox or len(raw_bbox) != 4:
        return None
    left, bottom, right, top = [float(c) for c in raw_bbox]
    h = heights.get(page_no)
    if h is None:
        return [left, min(bottom, top), right, max(bottom, top)]
    y0 = max(0.0, min(h, h - top))
    y1 = max(0.0, min(h, h - bottom))
    return [left, min(y0, y1), right, max(y0, y1)]


def _merge_bboxes(bboxes: list[list[float]]) -> list[float] | None:
    valid = [b for b in bboxes if b and len(b) == 4]
    if not valid:
        return None
    return [
        min(b[0] for b in valid),
        min(b[1] for b in valid),
        max(b[2] for b in valid),
        max(b[3] for b in valid),
    ]


def _extract_text(node: dict) -> str:
    """Recursively extract clean plain text from any OpenDataLoader JSON element."""
    parts: list[str] = []
    content = node.get("content")
    if isinstance(content, str) and content.strip():
        parts.append(content.strip())

    for key in ("list items", "kids"):
        children = node.get(key)
        if isinstance(children, list):
            for child in children:
                if isinstance(child, dict):
                    t = _extract_text(child)
                    if t:
                        parts.append(t)
                elif isinstance(child, str) and child.strip():
                    parts.append(child.strip())

    return re.sub(r"\s+", " ", " ".join(parts)).strip()


def _table_to_markdown(node: dict) -> str:
    """Convert an OpenDataLoader table JSON object into clean GitHub-Flavored Markdown."""
    rows_raw = node.get("rows")
    if not isinstance(rows_raw, list) or not rows_raw:
        # Fallback if rows are stored under kids
        rows_raw = [k for k in (node.get("kids") or []) if isinstance(k, dict)]

    grid: list[list[str]] = []
    for row in rows_raw:
        if not isinstance(row, dict):
            continue
        cells_raw = row.get("cells") or row.get("kids") or []
        row_cells: list[str] = []
        for cell in cells_raw:
            if isinstance(cell, dict):
                txt = _extract_text(cell).replace("|", "\\|").replace("\n", " ").strip()
                row_cells.append(txt)
            elif isinstance(cell, str):
                row_cells.append(cell.replace("|", "\\|").strip())
        if any(row_cells):
            grid.append(row_cells)

    if not grid:
        return _extract_text(node)

    col_count = max(len(r) for r in grid)
    normalized = [r + [""] * (col_count - len(r)) for r in grid]
    header = "| " + " | ".join(normalized[0]) + " |"
    sep = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in normalized[1:]]
    return "\n".join([header, sep, *body])


def _iter_elements(nodes: list[dict]):
    """Yield semantic document elements in reading order, unwrapping container blocks."""
    for node in nodes:
        if not isinstance(node, dict):
            continue
        ntype = (node.get("type") or "").lower().strip()
        if ntype in {"header", "footer"}:
            continue
        if ntype in {"text block", "section", "document", "page"} and isinstance(node.get("kids"), list):
            yield from _iter_elements(node["kids"])
        else:
            yield node


def _split_oversized(text: str, limit: int = MAX_CHUNK_CHARS) -> list[str]:
    if len(text) <= limit:
        return [text]
    sentences = re.split(r"(?<=[.!?])\s+", text)
    out: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for sent in sentences:
        if cur and cur_len + len(sent) + 1 > limit:
            out.append(" ".join(cur).strip())
            cur = [sent]
            cur_len = len(sent)
        else:
            cur.append(sent)
            cur_len += len(sent) + 1
    if cur:
        out.append(" ".join(cur).strip())
    return [s for s in out if s]


def _flush_buffer(buf: list[dict], chunks: list[dict], *, force: bool = False) -> None:
    if not buf:
        return
    combined = "\n".join(item["text"] for item in buf).strip()
    if not force and len(combined) < MIN_CHUNK_CHARS:
        return
    if len(combined) < 40:
        buf.clear()
        return

    first_page = buf[0]["page_no"]
    same_page_boxes = [item["bbox"] for item in buf if item["page_no"] == first_page and item.get("bbox")]
    bbox = _merge_bboxes(same_page_boxes) or buf[0].get("bbox")
    section = buf[0].get("section") or ""

    for part in _split_oversized(combined, MAX_CHUNK_CHARS):
        chunks.append(
            {
                "chunk_index": len(chunks),
                "text": part,
                "page_no": first_page,
                "bbox": bbox,
                "section": section,
                "label": "section_chunk",
            }
        )
    buf.clear()


def _build_ast(odl_doc: dict, pdf_file: Path, parser_mode: str) -> dict:
    heights = _page_heights(pdf_file)
    ast_data: dict = {
        "file_name": pdf_file.name,
        "title": pdf_file.stem,
        "parser_mode": parser_mode,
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
    benchmark_parts: list[str] = []
    finding_parts: list[str] = []
    in_abstract = False
    in_references = False
    title_captured = False
    current_section = ""
    buf: list[dict] = []

    elements = list(_iter_elements(odl_doc.get("kids") or []))
    for elem in elements:
        ntype = (elem.get("type") or "").lower().strip()
        page_no = int(elem.get("page number") or 1)
        bbox = _to_top_left_bbox(elem.get("bounding box"), page_no, heights)

        if ntype == "table":
            _flush_buffer(buf, ast_data["text_chunks"], force=True)
            md = _table_to_markdown(elem)
            if md:
                ast_data["tables"].append(
                    {
                        "markdown": md,
                        "page_no": page_no,
                        "bbox": bbox,
                        "section": current_section,
                    }
                )
            continue

        if ntype == "image":
            alt = _extract_text(elem) or (elem.get("description") or "").strip()
            if alt:
                ast_data["figures"].append(
                    {
                        "caption": alt,
                        "page_no": page_no,
                        "bbox": bbox,
                        "section": current_section,
                    }
                )
            continue

        text = _extract_text(elem)
        if not text:
            continue

        if ntype == "caption":
            ast_data["figures"].append(
                {
                    "caption": text,
                    "page_no": page_no,
                    "bbox": bbox,
                    "section": current_section,
                }
            )
            # Also attach caption text into the stream so figure questions retrieve it directly
            buf.append({"text": f"[Caption] {text}", "page_no": page_no, "bbox": bbox, "section": current_section})
            continue

        if ntype == "heading":
            _flush_buffer(buf, ast_data["text_chunks"], force=True)
            level = int(elem.get("heading level") or 1)
            if not title_captured and page_no == 1 and level == 1 and len(text) < 240:
                ast_data["title"] = text
                title_captured = True
                continue
            current_section = text
            in_abstract = bool(ABSTRACT_RE.search(text))
            in_references = bool(REF_SECTION_RE.search(text))
            continue

        if in_references:
            ast_data["references"].append({"text": text, "page_no": page_no, "bbox": bbox})
            continue

        if ntype == "list":
            items = elem.get("list items") or []
            bullet_lines = [f"- {_extract_text(li)}" for li in items if isinstance(li, dict) and _extract_text(li)]
            if bullet_lines:
                text = "\n".join(bullet_lines)

        if in_abstract:
            abstract_parts.append(text)
            if len(" ".join(abstract_parts)) > 1200:
                in_abstract = False

        lowered = f"{current_section} {text}".lower()
        if any(k in lowered for k in ("method", "approach", "architecture", "algorithm", "pipeline")):
            method_parts.append(text)
        if BENCHMARK_RE.search(lowered):
            benchmark_parts.append(text)
        if any(k in lowered for k in ("result", "finding", "conclusion", "evaluation", "discussion")):
            finding_parts.append(text)

        # Flush before appending if adding this element would exceed MAX_CHUNK_CHARS
        current_len = sum(len(item["text"]) for item in buf)
        if buf and current_len + len(text) + 1 > MAX_CHUNK_CHARS:
            _flush_buffer(buf, ast_data["text_chunks"], force=True)

        buf.append({"text": text, "page_no": page_no, "bbox": bbox, "section": current_section})

        if sum(len(item["text"]) for item in buf) >= TARGET_CHUNK_CHARS:
            _flush_buffer(buf, ast_data["text_chunks"], force=True)

    _flush_buffer(buf, ast_data["text_chunks"], force=True)

    # Fallback title from first chunk if document had no level-1 heading
    if not title_captured and ast_data["text_chunks"]:
        first_line = ast_data["text_chunks"][0]["text"].splitlines()[0][:180].strip()
        if len(first_line) >= 12:
            ast_data["title"] = first_line

    findings = " ".join(abstract_parts) or " ".join(c["text"] for c in ast_data["text_chunks"][:3])
    ast_data["summary_card"] = {
        "methodology": " ".join(method_parts)[:1200],
        "benchmarks": " ".join(benchmark_parts)[:1000],
        "key_findings": " ".join(finding_parts)[:1200] or findings[:1200],
        "findings": findings[:1200],
    }
    return ast_data


def _run_opendataloader(
    pdf_files: list[Path],
    output_dir: Path,
    *,
    mode: str,
    do_ocr: bool,
) -> str:
    """Execute a single batched OpenDataLoader conversion and return the actual mode used."""
    import opendataloader_pdf

    input_paths = [str(p) for p in pdf_files]

    if mode == "hybrid" and hasattr(opendataloader_pdf, "HybridServer"):
        server_args = ["--device", "auto", "--force-ocr" if do_ocr else "--no-ocr"]
        try:
            print(f"[Parser] Starting OpenDataLoader HybridServer ({' '.join(server_args)})...")
            with opendataloader_pdf.HybridServer(args=server_args) as server:
                opendataloader_pdf.convert(
                    input_path=input_paths,
                    output_dir=str(output_dir),
                    format="json",
                    hybrid="docling-fast",
                    hybrid_mode="auto",
                    hybrid_url=server.url,
                    hybrid_fallback=True,
                    image_output="off",
                    reading_order="xycut",
                    quiet=True,
                )
            return "hybrid"
        except Exception as exc:
            print(
                f"[Parser] HybridServer unavailable ({exc}); falling back to local Java XY-Cut++ mode.",
                file=sys.stderr,
            )

    print(f"[Parser] Running OpenDataLoader Local (Java XY-Cut++) on {len(pdf_files)} PDF(s)...")
    opendataloader_pdf.convert(
        input_path=input_paths,
        output_dir=str(output_dir),
        format="json",
        table_method="cluster",
        image_output="off",
        reading_order="xycut",
        quiet=True,
    )
    return "local"


def parse_pdfs(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
) -> list[Path]:
    """Parse one or more PDFs in a single JVM batch and save canonical AST JSONs."""
    ensure_dirs()
    _check_runtime()

    staged: list[Path] = []
    for raw in pdf_paths:
        src = Path(raw).resolve()
        if not src.exists():
            raise FileNotFoundError(src)
        dest = RAW_PDFS / src.name
        if src != dest:
            dest.write_bytes(src.read_bytes())
        staged.append(dest)

    if not staged:
        return []

    resolved_mode = (mode or get_settings().parser_mode).lower().strip()
    out_files: list[Path] = []

    with tempfile.TemporaryDirectory(prefix="litgraph_odl_") as tmp:
        tmp_dir = Path(tmp)
        actual_mode = _run_opendataloader(staged, tmp_dir, mode=resolved_mode, do_ocr=do_ocr)

        for pdf_file in staged:
            odl_json = tmp_dir / f"{pdf_file.stem}.json"
            if not odl_json.exists():
                raise FileNotFoundError(f"OpenDataLoader did not emit JSON for {pdf_file.name}")

            odl_doc = json.loads(odl_json.read_text(encoding="utf-8"))
            ast_data = _build_ast(odl_doc, pdf_file, parser_mode=actual_mode)

            out_file = DOCLING_CACHE / f"{pdf_file.stem}.json"
            out_file.write_text(json.dumps(ast_data, indent=2, ensure_ascii=False), encoding="utf-8")
            print(
                f"Saved AST ({actual_mode}): {out_file.name} "
                f"[{len(ast_data['text_chunks'])} chunks, {len(ast_data['tables'])} tables, "
                f"{len(ast_data['figures'])} figures]"
            )
            out_files.append(out_file)

    return out_files


def parse_pdf(pdf_path: str | Path, *, do_ocr: bool = False, mode: str | None = None) -> Path:
    return parse_pdfs([pdf_path], do_ocr=do_ocr, mode=mode)[0]


def main() -> int:
    parser = argparse.ArgumentParser(description="Batch-parse PDFs with OpenDataLoader PDF")
    parser.add_argument("--pdf", action="append", dest="pdfs", help="Single PDF path (repeatable)")
    parser.add_argument("--pdfs", nargs="+", dest="pdf_list", help="Multiple PDF paths in one batch")
    parser.add_argument("--mode", choices=["hybrid", "local"], default=None, help="Override parser mode")
    parser.add_argument("--ocr", action="store_true", help="Force OCR in hybrid mode")
    args = parser.parse_args()

    batch = [*(args.pdfs or []), *(args.pdf_list or [])]
    if not batch:
        parser.error("Provide at least one PDF via --pdf or --pdfs")

    try:
        parse_pdfs(batch, do_ocr=args.ocr, mode=args.mode)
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
