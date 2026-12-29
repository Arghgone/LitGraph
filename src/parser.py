"""Hardware-adaptive batch PDF parser powered by OpenDataLoader PDF (instrumented)."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import unicodedata
from collections.abc import Callable
from pathlib import Path

import pymupdf

from src.config import get_settings
from src.paths import ensure_dirs
from src.server_manager import disable_ecoqos_and_set_normal_priority
from src.telemetry import log_event, set_run_id, timed_span
from src.workspaces import get_workspace_paths


def _sha256_file(path: Path) -> str:
    """Fast chunked SHA-256 hex digest for incremental delta ingest."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def _ast_worker_init() -> None:
    """Windows spawn-safe ProcessPoolExecutor initializer."""
    disable_ecoqos_and_set_normal_priority()


_EASYOCR_LOCK = threading.RLock()
_EASYOCR_READER: dict[bool, object] = {}


def _is_llama_online_safe() -> bool:
    try:
        from src.server_manager import is_server_online

        return bool(is_server_online())
    except Exception:
        return False


def _get_easyocr_reader():
    """Return cached singleton EasyOCR reader (GPU when free & available, else CPU)."""
    use_gpu = False
    if not _is_llama_online_safe():
        try:
            import torch

            use_gpu = bool(torch.cuda.is_available())
        except Exception:
            use_gpu = False
    with _EASYOCR_LOCK:
        if use_gpu in _EASYOCR_READER:
            return _EASYOCR_READER[use_gpu]
        import easyocr

        try:
            reader = easyocr.Reader(["en"], gpu=use_gpu, verbose=False)
        except Exception:
            use_gpu = False
            if False in _EASYOCR_READER:
                return _EASYOCR_READER[False]
            reader = easyocr.Reader(["en"], gpu=False, verbose=False)
        _EASYOCR_READER[use_gpu] = reader
        return reader


def classify_page_for_local_ocr(
    page: pymupdf.Page,
    *,
    existing_chars: int = 0,
    min_chars: int = 20,
) -> bool:
    """Return True iff a page has <min_chars native/extracted text AND is non-blank media/vector content."""
    native_text = page.get_text("text") or ""
    native_chars = len(re.sub(r"\s+", "", native_text))
    if max(native_chars, int(existing_chars or 0)) >= min_chars:
        return False
    has_media = len(page.get_images(full=False)) > 0 or len(page.get_cdrawings()) > 0
    if not has_media:
        return False
    try:
        pix = page.get_pixmap(dpi=36, alpha=False)
        if getattr(pix, "is_unicolor", False):
            return False
    except Exception:
        pass
    return True


def _apply_selective_local_ocr(
    ast_data: dict,
    pdf_file: Path,
    *,
    min_chars: int = 20,
    render_dpi: int = 150,
    ocr_fn: Callable[[pymupdf.Page, int], list[tuple[list[list[float]], str, float]]] | None = None,
) -> dict:
    """Run selective EasyOCR ONLY on flagged non-blank <20-char pages in local mode.

    Born-digital pages (>=20 non-whitespace chars) are never rendered or OCR'd (0 ms overhead).
    Tracks any non-blank pages that still yield <20 chars as ``unreadable_pages`` and appends
    a non-fatal warning to ``ast_data["parser_warnings"]``.
    """
    import numpy as np

    chunks = ast_data.setdefault("text_chunks", [])
    tables = ast_data.get("tables") or []
    warnings = ast_data.setdefault("parser_warnings", [])

    # Measure non-whitespace chars already extracted per 1-indexed page
    page_chars: dict[int, int] = {}
    for ch in chunks:
        pno = int(ch.get("page_no") or 1)
        page_chars[pno] = page_chars.get(pno, 0) + len(re.sub(r"\s+", "", str(ch.get("text") or "")))
    for tb in tables:
        pno = int(tb.get("page_no") or 1)
        page_chars[pno] = page_chars.get(pno, 0) + len(re.sub(r"\s+", "", str(tb.get("markdown") or "")))

    flagged_pages: list[int] = []
    ocr_pages: list[int] = []
    unreadable_pages: list[int] = []
    ocr_chunks_added = 0
    t_ocr0 = time.perf_counter()

    doc = pymupdf.open(str(pdf_file))
    try:
        for idx0 in range(len(doc)):
            pno = idx0 + 1
            page = doc[idx0]
            if not classify_page_for_local_ocr(page, existing_chars=page_chars.get(pno, 0), min_chars=min_chars):
                continue
            flagged_pages.append(pno)
            try:
                if ocr_fn is not None:
                    detections = ocr_fn(page, render_dpi)
                else:
                    pix = page.get_pixmap(dpi=render_dpi, alpha=False)
                    img = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
                    if pix.n == 4:
                        img = img[:, :, :3]
                    reader = _get_easyocr_reader()
                    detections = reader.readtext(img, detail=1, paragraph=False)
            except Exception as exc:
                unreadable_pages.append(pno)
                warnings.append(f"Page {pno}: local OCR failed ({type(exc).__name__}: {exc})"[:240])
                continue

            scale = 72.0 / float(render_dpi)
            # Sort top-to-bottom then left-to-right
            parsed_lines: list[tuple[float, float, float, float, str]] = []
            for det in detections or []:
                if len(det) < 2:
                    continue
                quad, txt = det[0], str(det[1] or "").strip()
                if not txt:
                    continue
                conf = float(det[2]) if len(det) >= 3 and det[2] is not None else 1.0
                if conf < 0.15:
                    continue
                try:
                    xs = [float(pt[0]) * scale for pt in quad]
                    ys = [float(pt[1]) * scale for pt in quad]
                    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
                except Exception:
                    x0, y0, x1, y1 = 0.0, 0.0, 0.0, 0.0
                parsed_lines.append((y0, x0, x1, y1, txt))

            parsed_lines.sort(key=lambda t: (round(t[0] / 10.0), t[1]))
            joined_text = "\n".join(t[4] for t in parsed_lines).strip()
            non_ws_len = len(re.sub(r"\s+", "", joined_text))
            if non_ws_len < min_chars:
                unreadable_pages.append(pno)
                continue

            # Split into normal-sized chunks (~TARGET_CHUNK_CHARS) preserving exact PDF-pt bounding boxes
            buf_lines: list[tuple[float, float, float, float, str]] = []
            buf_len = 0

            def _flush_ocr_buf() -> None:
                nonlocal ocr_chunks_added, buf_lines, buf_len
                if not buf_lines:
                    return
                txt_blk = "\n".join(t[4] for t in buf_lines).strip()
                if not txt_blk:
                    buf_lines = []
                    buf_len = 0
                    return
                ux0 = round(min(t[1] for t in buf_lines), 2)
                uy0 = round(min(t[0] for t in buf_lines), 2)
                ux1 = round(max(t[2] for t in buf_lines), 2)
                uy1 = round(max(t[3] for t in buf_lines), 2)
                bbox = [ux0, uy0, ux1, uy1] if ux1 > ux0 and uy1 > uy0 else None
                chunks.append({
                    "text": txt_blk,
                    "page_no": pno,
                    "section": f"Page {pno} (OCR)",
                    "bbox": bbox,
                    "bboxes": [bbox] if bbox else [],
                    "ocr": True,
                })
                ocr_chunks_added += 1
                buf_lines = []
                buf_len = 0

            for item in parsed_lines:
                buf_lines.append(item)
                buf_len += len(item[4]) + 1
                if buf_len >= TARGET_CHUNK_CHARS:
                    _flush_ocr_buf()
            _flush_ocr_buf()
            ocr_pages.append(pno)
    finally:
        doc.close()

    ocr_elapsed_s = round(time.perf_counter() - t_ocr0, 3) if flagged_pages else 0.0
    ast_data["ocr_flagged_pages"] = flagged_pages
    ast_data["ocr_pages"] = ocr_pages
    ast_data["ocr_chunks_added"] = ocr_chunks_added
    ast_data["ocr_elapsed_s"] = ocr_elapsed_s
    ast_data["unreadable_pages"] = sorted(unreadable_pages)
    if unreadable_pages:
        sample = sorted(unreadable_pages)[:20]
        suffix = f" (+{len(unreadable_pages) - 20} more)" if len(unreadable_pages) > 20 else ""
        warnings.append(
            f"{len(unreadable_pages)} non-blank page(s) yielded <{min_chars} readable characters even after local OCR: "
            f"{sample}{suffix}"
        )
    return {
        "flagged_pages": flagged_pages,
        "ocr_pages": ocr_pages,
        "ocr_chunks_added": ocr_chunks_added,
        "ocr_elapsed_s": ocr_elapsed_s,
        "unreadable_pages": sorted(unreadable_pages),
        "warnings": list(warnings),
    }


def _build_single_ast_worker(
    odl_json_str: str,
    pdf_file_str: str,
    heights: dict[int, float],
    actual_mode: str,
    out_file_str: str,
    source_sha256: str,
) -> dict:
    """Top-level picklable worker that builds and writes one canonical AST JSON."""
    odl_json = Path(odl_json_str)
    pdf_file = Path(pdf_file_str)
    out_file = Path(out_file_str)
    t_ast = time.perf_counter()
    raw_size_kb = round(odl_json.stat().st_size / 1024, 1)
    odl_doc = json.loads(odl_json.read_text(encoding="utf-8"))
    ast_data = _build_ast(odl_doc, pdf_file, heights, parser_mode=actual_mode)
    ocr_meta = {
        "flagged_pages": [],
        "ocr_pages": [],
        "ocr_chunks_added": 0,
        "ocr_elapsed_s": 0.0,
        "unreadable_pages": [],
        "warnings": list(ast_data.get("parser_warnings") or []),
    }
    if actual_mode == "local" and os.getenv("LITGRAPH_LOCAL_AUTO_OCR", "1").strip().lower() not in {"0", "false", "no", "off"}:
        ocr_meta = _apply_selective_local_ocr(ast_data, pdf_file)
    ast_data["source_sha256"] = source_sha256
    ast_data["parse_mode"] = actual_mode
    out_file.write_text(json.dumps(ast_data, indent=2, ensure_ascii=False), encoding="utf-8")

    chunks = ast_data["text_chunks"]
    tables = ast_data["tables"]
    figs = ast_data["figures"]
    c_bbox = sum(1 for c in chunks if isinstance(c.get("bbox"), list) and len(c["bbox"]) == 4)
    t_bbox = sum(1 for t in tables if isinstance(t.get("bbox"), list) and len(t["bbox"]) == 4)
    avg_len = round(sum(len(c["text"]) for c in chunks) / max(len(chunks), 1), 1)
    return {
        "out_file": str(out_file),
        "out_name": out_file.name,
        "file_name": pdf_file.name,
        "actual_mode": actual_mode,
        "pages": len(heights),
        "odl_json_kb": raw_size_kb,
        "chunks": len(chunks),
        "chunks_with_bbox": c_bbox,
        "avg_chunk_chars": avg_len,
        "tables": len(tables),
        "tables_with_bbox": t_bbox,
        "figures": len(figs),
        "formulas": int(ast_data.get("formulas_count", 0)),
        "noise_dropped": ast_data.get("noise_blocks_dropped", 0),
        "sample_bbox": next((c["bbox"] for c in chunks if c.get("bbox")), None),
        "ocr_pages": ocr_meta["ocr_pages"],
        "ocr_flagged_pages": ocr_meta["flagged_pages"],
        "ocr_chunks_added": ocr_meta["ocr_chunks_added"],
        "ocr_elapsed_s": ocr_meta["ocr_elapsed_s"],
        "unreadable_pages": ocr_meta["unreadable_pages"],
        "parser_warnings": ocr_meta["warnings"],
        "elapsed_ms": round((time.perf_counter() - t_ast) * 1000, 1),
    }

TARGET_CHUNK_CHARS = 850
MAX_CHUNK_CHARS = 1400
MIN_CHUNK_CHARS = 120

REF_SECTION_RE = re.compile(r"^\s*(\d+\.?\s*)?(bibliographical\s+)?(references|bibliography|works cited)\b", re.I)
ABSTRACT_RE = re.compile(r"\babstract\b", re.I)
FIGURE_CAPTION_RE = re.compile(r"^\s*(?:figure|fig\.?)\s+\d+\s*[:.\-–]", re.I)
TABLE_CAPTION_RE = re.compile(
    r"^\s*(?:(?:extended\s+data|supplementary)\s+)?table\s+(?:[a-z]\.?\d+|\d+|[ivxlc]+)(?:\.\d+)?(?:\s*[:.\-–—|]|\s+(?-i:[A-Z]{2,})\b)",
    re.I,
)
NUMBERED_SECTION_RE = re.compile(r"^\s*(?:[-•]\s*)?\d{1,2}\s+[A-Z][A-Za-z]")
BENCHMARK_RE = re.compile(
    r"\b(benchmark|dataset|accuracy|f1|bleu|rouge|teds|latency|throughput|baseline|sota|table\s+\d+|metric|evaluation)\b",
    re.I,
)
GRAPHIC_TYPES = {"image", "picture", "figure", "drawing", "graphic"}


def _check_runtime() -> None:
    if shutil.which("java") is None:
        raise RuntimeError(
            "Java 11+ is required by OpenDataLoader PDF but 'java' was not found on PATH. "
            "Install Eclipse Temurin JRE 17+ or add Java's bin directory to PATH."
        )


def _enable_offline_hf_if_cached() -> bool:
    """Enable HF offline mode when Docling layout + table snapshots already exist locally."""
    hf_home = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface"))
    hub_dir = hf_home / "hub"
    required = (
        "models--docling-project--docling-layout-heron",
        "models--docling-project--docling-models",
    )
    if all((hub_dir / r / "snapshots").exists() and any((hub_dir / r / "snapshots").iterdir()) for r in required):
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        return True
    return False


def _inspect_pdf(pdf_file: Path) -> tuple[dict[int, float], dict]:
    heights: dict[int, float] = {}
    text_pages = 0
    total_images = 0
    with pymupdf.open(str(pdf_file)) as doc:
        for idx, page in enumerate(doc, start=1):
            heights[idx] = float(page.rect.height)
            if len((page.get_text() or "").strip()) > 20:
                text_pages += 1
            total_images += len(page.get_images(full=False))
    stats = {
        "file": pdf_file.name,
        "size_mb": round(pdf_file.stat().st_size / (1024 ** 2), 2),
        "pages": len(heights),
        "text_pages": text_pages,
        "likely_scanned_pages": len(heights) - text_pages,
        "total_images": total_images,
    }
    return heights, stats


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


def _union_elem_bboxes(elem: dict, page_no: int, heights: dict[int, float]) -> list[float] | None:
    """Compute tight union bbox covering an element and all nested text kids/list items on the same page."""
    collected: list[list[float]] = []

    def _walk(obj: dict) -> None:
        obj_type = (obj.get("type") or "").lower().strip()
        if obj_type in GRAPHIC_TYPES:
            return
        obj_page = int(obj.get("page number") or page_no)
        if obj_page == page_no:
            bb = _to_top_left_bbox(obj.get("bounding box"), page_no, heights)
            if bb and (bb[3] - bb[1]) <= 320.0:
                collected.append(bb)
        for key in ("kids", "list items"):
            children = obj.get(key)
            if isinstance(children, list) and len(children) <= 200:
                for child in children:
                    if isinstance(child, dict):
                        _walk(child)

    _walk(elem)
    if collected:
        merged = _merge_bboxes(collected)
        return [round(v, 2) for v in merged] if merged else None
    return _to_top_left_bbox(elem.get("bounding box"), page_no, heights)


def _is_plot_noise(text: str) -> bool:
    """Reject raw vector-plot / scatter-plot glyph dumps that aren't prose."""
    if len(text) < 120:
        return False
    tokens = text.split()
    if len(tokens) < 30:
        return False
    short_ratio = sum(1 for t in tokens if len(t) <= 2) / len(tokens)
    alpha_words = sum(1 for t in tokens if len(t) >= 3 and any(ch.isalpha() for ch in t))
    if short_ratio > 0.65 and (alpha_words / len(tokens)) < 0.25:
        return True
    unique_ratio = len(set(tokens)) / len(tokens)
    if len(tokens) > 80 and unique_ratio < 0.08:
        return True
    return False


def _extract_text(node: dict, *, max_chars: int = 12000) -> str:
    parts: list[str] = []
    acc_len = 0

    def _walk(obj: dict) -> None:
        nonlocal acc_len
        if acc_len >= max_chars:
            return
        ntype = (obj.get("type") or "").lower().strip()
        if ntype in GRAPHIC_TYPES:
            return
        content = obj.get("content")
        if isinstance(content, str):
            s = content.strip()
            if s and not s.startswith("data:image/"):
                parts.append(s)
                acc_len += len(s) + 1
        for key in ("list items", "kids"):
            children = obj.get(key)
            if isinstance(children, list):
                if len(children) > 400:
                    # Guard against massive SVG/scatter-plot vector dumps
                    continue
                for child in children:
                    if acc_len >= max_chars:
                        break
                    if isinstance(child, dict):
                        _walk(child)
                    elif isinstance(child, str):
                        s = child.strip()
                        if s and not s.startswith("data:image/"):
                            parts.append(s)
                            acc_len += len(s) + 1

    _walk(node)
    return re.sub(r"\s+", " ", " ".join(parts)).strip()


def _extract_graphic_caption(node: dict) -> str:
    """Extract only genuine caption/alt/description text from an image/figure node."""
    for key in ("caption", "description", "alt"):
        val = node.get(key)
        if isinstance(val, str) and val.strip() and not val.strip().startswith("data:image/"):
            return re.sub(r"\s+", " ", val.strip())

    kids = node.get("kids")
    if isinstance(kids, list) and len(kids) <= 20:
        cap_parts = []
        for child in kids:
            if isinstance(child, dict) and (child.get("type") or "").lower().strip() == "caption":
                t = _extract_text(child, max_chars=1000)
                if t:
                    cap_parts.append(t)
        if cap_parts:
            return " ".join(cap_parts).strip()
    return ""


def _is_valid_table(md: str, bbox: list[float] | None = None) -> bool:
    """Reject tiny single-cell diagram labels and sparse fake cluster tables."""
    lines = [ln.strip() for ln in (md or "").splitlines() if ln.strip() and not ln.strip().startswith("**")]
    pipe_lines = [ln for ln in lines if "|" in ln]
    if len(pipe_lines) < 3:
        return False
    rows = []
    for ln in pipe_lines:
        stripped = ln.strip("|")
        cells = [c.strip() for c in re.split(r"(?<!\\)\|", stripped)]
        if cells and all(re.match(r"^:?-{2,}:?$", c) for c in cells if c):
            continue
        if any(cells):
            rows.append(cells)
    if len(rows) < 2:
        return False
    col_count = max(len(r) for r in rows)
    if col_count < 2:
        return False
    total_cells = sum(col_count for _ in rows)
    non_empty = sum(1 for r in rows for c in r if c)
    if total_cells == 0 or (non_empty / total_cells) < 0.30:
        return False
    if (non_empty / len(rows)) < 1.5:
        return False
    return True


def _table_to_markdown(node: dict) -> str:
    rows_raw = node.get("rows")
    if not isinstance(rows_raw, list) or not rows_raw:
        rows_raw = [k for k in (node.get("kids") or []) if isinstance(k, dict)]

    grid: list[list[str]] = []
    for row in rows_raw:
        if not isinstance(row, dict):
            continue
        cells_raw = row.get("cells") or row.get("kids") or []
        row_cells: list[str] = []
        for cell in cells_raw:
            if isinstance(cell, dict):
                txt = _extract_text(cell, max_chars=600).replace("|", "\\|").replace("\n", " ").strip()
                row_cells.append(txt)
            elif isinstance(cell, str):
                row_cells.append(cell.replace("|", "\\|").strip())
        if any(row_cells):
            grid.append(row_cells)

    if not grid:
        return _extract_text(node, max_chars=4000)

    col_count = max(len(r) for r in grid)
    normalized = [r + [""] * (col_count - len(r)) for r in grid]
    header = "| " + " | ".join(normalized[0]) + " |"
    sep = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in normalized[1:]]
    return "\n".join([header, sep, *body])


def _iter_elements(nodes: list[dict]):
    for node in nodes:
        if not isinstance(node, dict):
            continue
        ntype = (node.get("type") or "").lower().strip()
        pno = int(node.get("page number") or 1)
        if ntype == "footer" or (ntype == "header" and pno > 1):
            continue
        if ntype in GRAPHIC_TYPES:
            yield node
            continue
        if ntype in {"text block", "section", "document", "page"} and isinstance(node.get("kids"), list):
            yield from _iter_elements(node["kids"])
        elif ntype == "list":
            children = node.get("list items") or node.get("kids") or []
            raw_bb = node.get("bounding box")
            is_tall = isinstance(raw_bb, list) and len(raw_bb) == 4 and abs(float(raw_bb[3]) - float(raw_bb[1])) > 240.0
            if is_tall and isinstance(children, list) and children:
                yield from _iter_elements(children)
            else:
                yield node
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
        if len(sent) > limit:
            if cur:
                out.append(" ".join(cur).strip())
                cur, cur_len = [], 0
            for start in range(0, len(sent), limit):
                out.append(sent[start : start + limit].strip())
            continue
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


def _merge_adjacent_bboxes(boxes: list[list[float]], *, max_gap_y: float = 36.0) -> list[list[float]]:
    """Merge only vertically adjacent, horizontally overlapping boxes; keep distinct regions tight."""
    valid = [b for b in boxes if isinstance(b, list) and len(b) == 4]
    if not valid:
        return []
    merged: list[list[float]] = [list(valid[0])]
    for b in valid[1:]:
        prev = merged[-1]
        x_overlap = min(prev[2], b[2]) - max(prev[0], b[0])
        y_gap = b[1] - prev[3]
        new_h = max(prev[3], b[3]) - min(prev[1], b[1])
        if x_overlap > 0 and y_gap <= max_gap_y and y_gap >= -8 and new_h <= 240.0:
            merged[-1] = [
                round(min(prev[0], b[0]), 2),
                round(min(prev[1], b[1]), 2),
                round(max(prev[2], b[2]), 2),
                round(max(prev[3], b[3]), 2),
            ]
        else:
            merged.append([round(b[0], 2), round(b[1], 2), round(b[2], 2), round(b[3], 2)])
    return merged


TITLE_BANNER_RE = re.compile(
    r"^\s*(?:arxiv:\s*\d|published\s+as\s+a\s+conference|provided\s+proper\s+attribution|"
    r"preprint\b|under\s+review\b|proceedings\s+of\b|accepted\s+(?:at|to)\b|"
    r"permission\s+to\s+make\s+digital|copyright\b|workshop\s+track\b)",
    re.I,
)


def _is_banner_text(text: str) -> bool:
    t = re.sub(r"\s+", " ", (text or "")).strip()
    if not t or len(t) < 6:
        return True
    if TITLE_BANNER_RE.match(t):
        return True
    if re.search(r"arxiv:\s*\d{4}\.\d{4,5}", t, re.I) and len(t) < 80:
        return True
    return False


def extract_pdf_title(pdf_file: Path) -> str:
    """Extract document title from page 1 using font-size + position, excluding running headers/margins/rotated stamps."""
    try:
        with pymupdf.open(str(pdf_file)) as doc:
            n_pages = len(doc)
            if n_pages == 0:
                return pdf_file.stem

            # Detect running headers/footers repeating in top 10% or bottom 10% across >= 40% of pages (when >= 3 pages)
            repeating_hf: set[str] = set()
            if n_pages >= 3:
                hf_counts: dict[str, int] = {}
                for pg in doc:
                    ph = float(pg.rect.height or 792.0)
                    seen_on_page: set[str] = set()
                    for blk in (pg.get_text("dict").get("blocks") or []):
                        if blk.get("type") != 0:
                            continue
                        for ln in blk.get("lines") or []:
                            bb = ln.get("bbox") or [0, 0, 0, 0]
                            if bb[1] <= ph * 0.10 or bb[3] >= ph * 0.90:
                                txt = unicodedata.normalize(
                                    "NFKC",
                                    " ".join((sp.get("text") or "").strip() for sp in (ln.get("spans") or [])),
                                )
                                norm = re.sub(r"\d+", "#", re.sub(r"\s+", " ", txt).strip().lower())
                                if len(norm) >= 4 and norm not in seen_on_page:
                                    seen_on_page.add(norm)
                                    hf_counts[norm] = hf_counts.get(norm, 0) + 1
                threshold = max(2, int(n_pages * 0.40 + 0.9999))
                repeating_hf = {k for k, v in hf_counts.items() if v >= threshold}

            page = doc[0]
            page_w = float(page.rect.width or 612.0)
            page_h = float(page.rect.height or 792.0)
            data = page.get_text("dict")
            words_p1 = page.get_text("words")
    except Exception:
        return pdf_file.stem

    # Collect (font_size, line_bbox, line_text) from top 50% of page 1
    spans_by_line: list[tuple[float, list[float], str]] = []

    def _words_in_bbox(bb: list[float]) -> str:
        x0, y0, x1, y1 = bb
        cy_pad = 3.0
        hit = [
            w for w in (words_p1 or [])
            if w[0] >= x0 - 4.0 and w[2] <= x1 + 4.0 and w[1] >= y0 - cy_pad and w[3] <= y1 + cy_pad
        ]
        hit.sort(key=lambda w: w[0])
        return unicodedata.normalize("NFKC", " ".join(w[4] for w in hit)).strip()

    for block in data.get("blocks") or []:
        if block.get("type") != 0:
            continue
        for line in block.get("lines") or []:
            bbox = list(line.get("bbox") or [0, 0, 0, 0])
            # Restrict to top half and exclude extreme margins
            if bbox[1] > page_h * 0.50:
                continue
            if bbox[1] < page_h * 0.03 or bbox[3] > page_h * 0.97:
                continue
            if bbox[2] < page_w * 0.04 or bbox[0] > page_w * 0.96:
                continue
            # Exclude rotated/vertical margin stamps
            ldir = line.get("dir")
            if isinstance(ldir, (tuple, list)) and len(ldir) == 2:
                dx, dy = float(ldir[0]), float(ldir[1])
                if dx < 0.8 or abs(dy) > 0.2:
                    continue

            pieces: list[str] = []
            max_sz = 0.0
            for sp in line.get("spans") or []:
                txt = unicodedata.normalize("NFKC", sp.get("text") or "").strip()
                if not txt:
                    continue
                sz = float(sp.get("size") or 0.0)
                if sz > max_sz:
                    max_sz = sz
                pieces.append(txt)
            line_text = _words_in_bbox(bbox) or re.sub(r"\s+", " ", " ".join(pieces)).strip()
            line_text = re.sub(r"\s+:", ":", line_text)
            line_text = re.sub(r"\s+-\s+", "-", line_text)
            if not line_text or _is_banner_text(line_text):
                continue
            norm_line = re.sub(r"\d+", "#", re.sub(r"\s+", " ", line_text).strip().lower())
            if norm_line in repeating_hf:
                continue
            if len(re.findall(r"[A-Za-z]", line_text)) < 4:
                continue
            spans_by_line.append((max_sz, bbox, line_text))

    if not spans_by_line:
        return pdf_file.stem

    # Score candidate lines by font size with gentle preference for higher vertical position
    best_sz = max(
        sz - 0.5 * (bb[1] / max(page_h, 1.0))
        for sz, bb, _ in spans_by_line
    )
    anchor_sz = max(
        sz for sz, bb, _ in spans_by_line
        if (sz - 0.5 * (bb[1] / max(page_h, 1.0))) >= best_sz - 0.01
    )
    title_lines = [
        (bb[1], txt)
        for sz, bb, txt in spans_by_line
        if sz >= anchor_sz - 1.2
    ]
    title_lines.sort(key=lambda x: x[0])

    # Keep only vertically contiguous lines at the top-most title cluster
    picked: list[str] = []
    prev_y: float | None = None
    for y, txt in title_lines:
        if prev_y is not None and (y - prev_y) > max(36.0, anchor_sz * 2.4):
            break
        if _is_banner_text(txt):
            continue
        picked.append(txt)
        prev_y = y

    joined = re.sub(r"\s+", " ", " ".join(picked)).strip()
    joined = re.sub(r"([A-Za-z])-\s+([A-Za-z])", r"\1\2", joined)
    joined = re.sub(r"\s+:", ":", joined)
    if 6 <= len(joined) <= 260:
        return joined
    return pdf_file.stem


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
    tight_bboxes = _merge_adjacent_bboxes(same_page_boxes)
    bbox = tight_bboxes[0] if tight_bboxes else (_merge_bboxes(same_page_boxes) or buf[0].get("bbox"))
    if len(tight_bboxes) > 1:
        bbox = _merge_bboxes(tight_bboxes) or bbox
    section = buf[0].get("section") or ""

    for part in _split_oversized(combined, MAX_CHUNK_CHARS):
        if _is_plot_noise(part):
            continue
        chunks.append(
            {
                "chunk_index": len(chunks),
                "text": part,
                "page_no": first_page,
                "bbox": bbox,
                "bboxes": tight_bboxes if tight_bboxes else ([bbox] if bbox else []),
                "section": section,
                "label": "section_chunk",
            }
        )
    buf.clear()


def _build_ast(odl_doc: dict, pdf_file: Path, heights: dict[int, float], parser_mode: str) -> dict:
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
    seen_fig_captions: set[str] = set()
    in_abstract = False
    in_references = False
    title_captured = False
    current_section = ""
    pending_table_caption = ""
    noise_dropped = 0
    formulas_count = 0
    buf: list[dict] = []

    def _add_figure(caption: str, page_no: int, bbox: list[float] | None) -> None:
        key = caption[:120].lower()
        if not caption or key in seen_fig_captions or _is_plot_noise(caption):
            return
        seen_fig_captions.add(key)
        ast_data["figures"].append(
            {
                "caption": caption,
                "page_no": page_no,
                "bbox": bbox,
                "section": current_section,
            }
        )

    elements = list(_iter_elements(odl_doc.get("kids") or []))
    for elem in elements:
        ntype = (elem.get("type") or "").lower().strip()
        page_no = int(elem.get("page number") or 1)
        bbox = _to_top_left_bbox(elem.get("bounding box"), page_no, heights)

        if ntype == "table":
            _flush_buffer(buf, ast_data["text_chunks"], force=True)
            md = _table_to_markdown(elem)
            if md and _is_valid_table(md, bbox):
                if pending_table_caption:
                    md = f"**{pending_table_caption}**\n{md}"
                    pending_table_caption = ""
                ast_data["tables"].append(
                    {
                        "markdown": md,
                        "page_no": page_no,
                        "bbox": bbox,
                        "section": current_section,
                    }
                )
            continue

        if ntype in GRAPHIC_TYPES:
            cap = _extract_graphic_caption(elem)
            if cap:
                _add_figure(cap, page_no, bbox)
            continue

        if ntype == "formula":
            latex = (elem.get("content") or "").strip()
            if not latex:
                latex = _extract_text(elem, max_chars=2000)
            if latex:
                formulas_count += 1
                wrapped = latex if latex.startswith("$$") else f"$$\n{latex}\n$$"
                buf.append({"text": wrapped, "page_no": page_no, "bbox": bbox, "section": current_section})
            continue

        text = _extract_text(elem)
        if not text:
            continue
        bbox = _union_elem_bboxes(elem, page_no, heights) or bbox
        if _is_plot_noise(text):
            noise_dropped += 1
            continue

        if len(text) < 700 and TABLE_CAPTION_RE.match(text):
            if (
                ast_data["tables"]
                and ast_data["tables"][-1]["page_no"] == page_no
                and not ast_data["tables"][-1]["markdown"].startswith("**")
            ):
                ast_data["tables"][-1]["markdown"] = f"**{text}**\n{ast_data['tables'][-1]['markdown']}"
            else:
                pending_table_caption = text

        if ntype == "caption" or (len(text) < 900 and FIGURE_CAPTION_RE.match(text)):
            _add_figure(text, page_no, bbox)
            buf.append({"text": f"[Caption] {text}", "page_no": page_no, "bbox": bbox, "section": current_section})
            continue

        if ntype == "heading":
            _flush_buffer(buf, ast_data["text_chunks"], force=True)
            level = int(elem.get("heading level") or 1)
            if not title_captured and page_no == 1 and level == 1 and len(text) < 240:
                if not _is_banner_text(text):
                    ast_data["title"] = text
                    title_captured = True
                continue
            if _is_valid_heading(text):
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

        if not in_abstract and page_no == 1 and ABSTRACT_RE.match(text):
            in_abstract = True

        if in_abstract:
            abstract_parts.append(text)
            if len(" ".join(abstract_parts)) > 950:
                in_abstract = False

        lowered = f"{current_section} {text}".lower()
        if any(k in lowered for k in ("method", "approach", "architecture", "algorithm", "pipeline", "framework", "model")):
            method_parts.append(text)
        if BENCHMARK_RE.search(lowered):
            benchmark_parts.append(text)
        if any(k in lowered for k in ("result", "finding", "conclusion", "evaluation", "discussion", "contribution")):
            finding_parts.append(text)

        current_len = sum(len(item["text"]) for item in buf)
        if buf:
            should_flush = current_len + len(text) + 1 > MAX_CHUNK_CHARS
            if not should_flush and NUMBERED_SECTION_RE.match(text):
                should_flush = True
            if not should_flush and page_no != buf[0]["page_no"]:
                should_flush = True
            if not should_flush and bbox and buf[-1].get("bbox"):
                prev_bb = buf[-1]["bbox"]
                if bbox[1] - prev_bb[3] > 36.0:
                    should_flush = True
                same_page_boxes = [item["bbox"] for item in buf if item["page_no"] == page_no and item.get("bbox")]
                if same_page_boxes:
                    merged_bb = _merge_bboxes([*same_page_boxes, bbox])
                    if merged_bb and (merged_bb[3] - merged_bb[1]) > 240.0:
                        should_flush = True
                    buf_x0 = min(b[0] for b in same_page_boxes)
                    buf_x1 = max(b[2] for b in same_page_boxes)
                    if min(buf_x1, bbox[2]) - max(buf_x0, bbox[0]) <= 0:
                        should_flush = True
            if should_flush:
                _flush_buffer(buf, ast_data["text_chunks"], force=True)

        buf.append({"text": text, "page_no": page_no, "bbox": bbox, "section": current_section})

        if sum(len(item["text"]) for item in buf) >= TARGET_CHUNK_CHARS:
            _flush_buffer(buf, ast_data["text_chunks"], force=True)

    _flush_buffer(buf, ast_data["text_chunks"], force=True)

    if not title_captured and ast_data["text_chunks"]:
        first_line = ast_data["text_chunks"][0]["text"].splitlines()[0][:180].strip()
        if len(first_line) >= 12:
            ast_data["title"] = first_line

    # Prefer PyMuPDF largest-font page-1 title extraction (avoids ODL mis-tagging author lines as H1)
    pdf_title = extract_pdf_title(pdf_file)
    if pdf_title and pdf_title != pdf_file.stem and len(pdf_title) >= 10:
        ast_data["title"] = pdf_title

    overview = " ".join(abstract_parts) or " ".join(c["text"] for c in ast_data["text_chunks"][:2])
    ast_data["summary_card"] = {
        "findings": overview[:800],
        "methodology": " ".join(method_parts)[:750],
        "benchmarks": " ".join(benchmark_parts)[:700],
        "key_findings": (" ".join(finding_parts)[:750]) if finding_parts else "",
    }
    ast_data["noise_blocks_dropped"] = noise_dropped
    ast_data["formulas_count"] = formulas_count
    ast_data = _apply_coverage_guard_and_links(ast_data, pdf_file)
    return _cap_tall_chunk_bboxes(ast_data, pdf_file, max_h=260.0)


def _cap_tall_chunk_bboxes(ast_data: dict, pdf_file: Path, *, max_h: float = 260.0) -> dict:
    """Tighten any non-table text chunk bbox taller than max_h using real PyMuPDF line coords."""
    chunks = ast_data.get("text_chunks") or []
    tall_indices = [
        i for i, c in enumerate(chunks)
        if isinstance(c.get("bbox"), list) and len(c["bbox"]) == 4 and abs(float(c["bbox"][3]) - float(c["bbox"][1])) > max_h
    ]
    if not tall_indices or not pdf_file.exists():
        return ast_data

    tok_re = re.compile(r"[a-z0-9]{3,}")

    def _toks(s: str) -> set[str]:
        return set(tok_re.findall(unicodedata.normalize("NFKC", s or "").lower()))

    lines_by_page: dict[int, list[tuple[list[float], set[str]]]] = {}
    with pymupdf.open(str(pdf_file)) as doc:
        needed_pages = {int(chunks[i].get("page_no") or 1) for i in tall_indices}
        for pno in needed_pages:
            if 1 <= pno <= len(doc):
                page = doc[pno - 1]
                plines: list[tuple[list[float], set[str]]] = []
                for blk in (page.get_text("dict").get("blocks") or []):
                    if blk.get("type") != 0:
                        continue
                    for ln in blk.get("lines") or []:
                        bb = list(ln.get("bbox") or [])
                        if len(bb) != 4:
                            continue
                        txt = " ".join((sp.get("text") or "") for sp in (ln.get("spans") or []))
                        tset = _toks(txt)
                        if tset:
                            plines.append(([float(v) for v in bb], tset))
                plines.sort(key=lambda x: (x[0][1], x[0][0]))
                lines_by_page[pno] = plines

    for i in tall_indices:
        c = chunks[i]
        orig_bb = [float(v) for v in c["bbox"]]
        pno = int(c.get("page_no") or 1)
        ctoks = _toks(c.get("text") or "")
        plines = lines_by_page.get(pno) or []
        in_region = [
            (bb, tset) for bb, tset in plines
            if bb[2] >= orig_bb[0] - 6 and bb[0] <= orig_bb[2] + 6 and bb[3] >= orig_bb[1] - 6 and bb[1] <= orig_bb[3] + 6
        ]
        scored: list[tuple[list[float], int]] = []
        for bb, tset in in_region:
            ov = len(tset & ctoks)
            if ov > 0:
                scored.append((bb, ov))

        new_bb: list[float] | None = None
        if scored:
            # Find highest-scoring vertical window with height <= max_h
            best_score = -1
            best_window: list[list[float]] = []
            for start_idx in range(len(scored)):
                y_top = scored[start_idx][0][1]
                win_boxes: list[list[float]] = []
                win_score = 0
                for end_idx in range(start_idx, len(scored)):
                    b_cur, sc = scored[end_idx]
                    if win_boxes and (max(b_cur[3], max(wb[3] for wb in win_boxes)) - min(y_top, b_cur[1]) > max_h):
                        break
                    win_boxes.append(b_cur)
                    win_score += sc
                if win_boxes and win_score > best_score:
                    best_score = win_score
                    best_window = win_boxes
            if best_window:
                merged = _merge_bboxes(best_window)
                if merged:
                    new_bb = [round(v, 2) for v in merged]

        if new_bb is None or (new_bb[3] - new_bb[1]) > max_h:
            # Fallback: hard-clamp height to max_h around center
            mid_y = (orig_bb[1] + orig_bb[3]) / 2.0
            y0 = max(orig_bb[1], mid_y - max_h / 2.0)
            y1 = min(orig_bb[3], y0 + max_h)
            new_bb = [round(orig_bb[0], 2), round(y0, 2), round(orig_bb[2], 2), round(y1, 2)]

        c["bbox"] = new_bb
        c["bboxes"] = [new_bb]
    return ast_data


INLINE_URI_RE = re.compile(
    r"(?:https?://[^\s<>\"'\)\]]+|mailto:[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,})",
    re.I,
)


def _extract_page_links_and_blocks(
    pdf_file: Path,
) -> tuple[dict[int, list[str]], dict[int, list[dict]], list[dict]]:
    """Extract embedded + inline URIs and visible text blocks per page via PyMuPDF."""
    links_by_page: dict[int, list[str]] = {}
    blocks_by_page: dict[int, list[dict]] = {}
    structured_urls: list[dict] = []
    seen_global_urls: set[str] = set()

    def _record_url(raw_uri: str, pno: int, bbox: list[float] | None) -> str | None:
        uri = raw_uri.strip().rstrip(".,;:")
        low = uri.lower()
        if not (low.startswith("http://") or low.startswith("https://") or low.startswith("mailto:")):
            return None
        if uri not in seen_global_urls:
            seen_global_urls.add(uri)
            structured_urls.append(
                {
                    "url": uri,
                    "page_no": pno,
                    "bbox": [round(float(v), 2) for v in bbox] if (bbox and len(bbox) == 4) else None,
                }
            )
        return uri

    with pymupdf.open(str(pdf_file)) as doc:
        for pno, page in enumerate(doc, start=1):
            seen_uris: set[str] = set()
            link_uris_on_page: set[str] = set()
            page_links: list[str] = []
            ext_links: list[tuple[str, object]] = []
            for lnk in page.get_links() or []:
                raw_uri = (lnk.get("uri") or "").strip()
                if not raw_uri:
                    continue
                low_uri = raw_uri.lower()
                if not (
                    low_uri.startswith("http://")
                    or low_uri.startswith("https://")
                    or low_uri.startswith("mailto:")
                ):
                    continue
                ext_links.append((raw_uri, lnk.get("from")))

            page_words: list = []
            if any(rect is not None for _u, rect in ext_links):
                try:
                    page_words = page.get_text("words") or []
                except Exception:
                    page_words = []

            for raw_uri, rect in ext_links:
                rect_bb = (
                    [float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1)]
                    if rect is not None
                    else None
                )
                uri = _record_url(raw_uri, pno, rect_bb)
                if not uri or uri in seen_uris:
                    continue
                seen_uris.add(uri)
                link_uris_on_page.add(uri.rstrip("/").lower())
                anchor = ""
                if rect is not None and page_words:
                    rx0, ry0, rx1, ry1 = float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1)
                    matched_words = [
                        str(w[4])
                        for w in page_words
                        if w[0] < rx1 and w[2] > rx0 and w[1] < ry1 and w[3] > ry0
                    ]
                    anchor = " ".join(matched_words).strip()[:80]
                page_links.append(f"{anchor} -> {uri}" if anchor and anchor not in uri else uri)

            # Inline URIs from line-joined page text (collapsing '/' and '-' wraps)
            raw_text = page.get_text("text") or ""
            joined_text = re.sub(r"([/-])\s*\n\s*", r"\1", raw_text)
            for m_uri in INLINE_URI_RE.findall(joined_text):
                clean = m_uri.strip().rstrip(".,;:")
                clean_norm = clean.rstrip("/").lower()
                if clean in seen_global_urls or clean_norm in link_uris_on_page:
                    continue
                hit_bb: list[float] | None = None
                try:
                    rects = page.search_for(clean[:48]) or []
                    if rects:
                        r0 = rects[0]
                        hit_bb = [float(r0.x0), float(r0.y0), float(r0.x1), float(r0.y1)]
                except Exception:
                    hit_bb = None
                uri = _record_url(clean, pno, hit_bb)
                if uri and uri not in seen_uris:
                    seen_uris.add(uri)
                    page_links.append(uri)

            if page_links:
                links_by_page[pno] = page_links

            p_blocks: list[dict] = []
            for b in page.get_text("blocks") or []:
                if len(b) < 7 or int(b[6]) != 0:
                    continue
                txt = " ".join(str(b[4]).split()).strip()
                if len(txt) < 30:
                    continue
                bbox = [round(float(b[0]), 2), round(float(b[1]), 2), round(float(b[2]), 2), round(float(b[3]), 2)]
                p_blocks.append({"text": txt, "bbox": bbox})
            if p_blocks:
                blocks_by_page[pno] = p_blocks
    return links_by_page, blocks_by_page, structured_urls


def _bbox_overlap_ratio(inner: list[float], outer: list[float]) -> float:
    ix0, iy0, ix1, iy1 = inner
    ox0, oy0, ox1, oy1 = outer
    inter_w = max(0.0, min(ix1, ox1) - max(ix0, ox0))
    inter_h = max(0.0, min(iy1, oy1) - max(iy0, oy0))
    inner_area = max(1.0, (ix1 - ix0) * (iy1 - iy0))
    return (inter_w * inter_h) / inner_area


def _bbox_iou(a: list[float], b: list[float]) -> float:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    inter_w = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    inter_h = max(0.0, min(ay1, by1) - max(ay0, by0))
    inter = inter_w * inter_h
    if inter <= 0.0:
        return 0.0
    area_a = max(0.0, (ax1 - ax0) * (ay1 - ay0))
    area_b = max(0.0, (bx1 - bx0) * (by1 - by0))
    union = area_a + area_b - inter
    return inter / union if union > 0.0 else 0.0


def _token_jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / len(a | b)


def _table_md_stats(md_text: str) -> tuple[int, int, int, float, float]:
    """Return (row_count, col_count, non_empty_cells, empty_ratio, col_variance)."""
    row_lengths: list[int] = []
    non_empty_counts: list[int] = []
    for ln in (md_text or "").splitlines():
        s = ln.strip()
        if "|" not in s or s.startswith("**"):
            continue
        parts = [c.strip() for c in re.split(r"(?<!\\)\|", s.strip("|"))]
        if parts and all(re.match(r"^:?-{2,}:?$", c) for c in parts if c):
            continue
        ne = sum(1 for c in parts if c)
        if ne > 0:
            row_lengths.append(len(parts))
            non_empty_counts.append(ne)
    if not row_lengths:
        return 0, 0, 0, 1.0, 1.0
    rows_cnt = len(row_lengths)
    col_cnt = max(row_lengths)
    total_cells = max(1, rows_cnt * col_cnt)
    ne_total = sum(non_empty_counts)
    empty_ratio = max(0.0, 1.0 - (ne_total / total_cells))
    col_var = (max(non_empty_counts) - min(non_empty_counts)) / max(col_cnt, 1)
    return rows_cnt, col_cnt, ne_total, empty_ratio, col_var


def _build_row_index_text(md_text: str) -> str:
    """Build a pipe-free 'Header: Cell' index string per table row for retrieval."""
    grid: list[list[str]] = []
    for ln in (md_text or "").splitlines():
        s = ln.strip()
        if "|" not in s or s.startswith("**"):
            continue
        parts = [c.replace("\\|", "|").strip() for c in re.split(r"(?<!\\)\|", s.strip("|"))]
        if parts and all(re.match(r"^:?-{2,}:?$", c) for c in parts if c):
            continue
        if any(parts):
            grid.append(parts)
    if len(grid) < 2:
        return ""
    header = grid[0]
    row_lines: list[str] = []
    for r in grid[1:]:
        pairs = []
        for idx, val in enumerate(r):
            if not val:
                continue
            h = header[idx] if idx < len(header) and header[idx] else f"Col {idx + 1}"
            pairs.append(f"{h}: {val}")
        if pairs:
            row_lines.append("; ".join(pairs))
    return "\n".join(row_lines)


def _is_valid_heading(s: str) -> bool:
    """Minimal general heading validity check using length, alpha run, and alpha ratio."""
    text = " ".join((s or "").split()).strip()
    if not text or len(text) > 120:
        return False
    chars = re.sub(r"\s", "", text)
    if len(chars) < 3:
        return False
    if not re.search(r"[A-Za-z]{3}", text):
        return False
    return (sum(c.isalpha() for c in chars) / len(chars)) > 0.60


_LEADING_SECTION_ID_RE = re.compile(
    r"^(?:(?:table|annex|appendix|section|part|fig(?:ure)?)\s+[A-Za-z0-9.\-]+(?:\s+of\s+\d+)?|\d+(?:\.\d+)*)\s*[:.\-–—]?\s*",
    re.I,
)


def _is_heading_only_duplicate(text: str, page_existing_norms: set[str], page_combined_norm: str) -> bool:
    """True when a recovered PyMuPDF block is a bare heading duplicate rather than real content."""
    raw = (text or "").strip()
    if not raw or "\n" in raw:
        return False
    s = " ".join(raw.split()).strip()
    if len(s) > 140:
        return False
    remainder = _LEADING_SECTION_ID_RE.sub("", s).strip()
    if ". " in remainder:
        return False
    ns = re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s).lower()).strip()
    if ns in page_existing_norms or (len(ns) >= 12 and ns in page_combined_norm):
        return True
    if not re.search(r"\d", remainder) and _is_valid_heading(s):
        return True
    return False


def _build_table_row_groups(table: dict, *, max_rows: int = 5) -> list[dict]:
    """Split a Markdown table into standalone row-group units repeating caption & header row."""
    md_text = (table.get("markdown") or "").strip()
    if not md_text:
        return []
    lines = [ln.strip() for ln in md_text.splitlines() if ln.strip()]
    pipe_lines = [ln for ln in lines if "|" in ln]
    if len(pipe_lines) < 3:
        return []
    sep_idx = -1
    for idx in range(1, min(3, len(pipe_lines))):
        if re.match(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$", pipe_lines[idx]):
            sep_idx = idx
            break
    if sep_idx == -1:
        header_lines = [pipe_lines[0]]
        body_lines = pipe_lines[1:]
    else:
        header_lines = pipe_lines[: sep_idx + 1]
        body_lines = pipe_lines[sep_idx + 1 :]
    if not body_lines:
        return []

    cap = (table.get("caption") or "").strip()
    sec = (table.get("section") or "").strip()
    pno = int(table.get("page_no") or 1)
    bbox = table.get("bbox")
    groups: list[dict] = []
    for start in range(0, len(body_lines), max_rows):
        slice_rows = body_lines[start : start + max_rows]
        parts = []
        if cap:
            parts.append(cap)
        parts.extend(header_lines)
        parts.extend(slice_rows)
        group_md = "\n".join(parts)
        row_idx_txt = _build_row_index_text("\n".join([*header_lines, *slice_rows]))
        search_parts = [p for p in (cap, sec, row_idx_txt or group_md) if p]
        groups.append(
            {
                "page_no": pno,
                "section": sec,
                "caption": cap,
                "bbox": bbox,
                "markdown": group_md,
                "search_text": "\n".join(search_parts) if search_parts else group_md,
                "row_start": start,
                "row_end": start + len(slice_rows) - 1,
            }
        )
    return groups


def _split_oversized_chunk_with_line_boxes(
    chunk: dict,
    page_lines: list[tuple[str, list[float]]],
    *,
    max_chars: int = 1800,
    target_chars: int = 1000,
) -> list[dict]:
    """Split single chunks > ~450 tokens by sentence and map each slice to PyMuPDF line boxes."""
    text = (chunk.get("text") or "").strip()
    if len(text) <= max_chars:
        bb = chunk.get("bbox")
        out_c = dict(chunk)
        if not out_c.get("bboxes") and isinstance(bb, list) and len(bb) == 4:
            out_c["bboxes"] = [bb]
        return [out_c]

    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", text) if s.strip()]
    if len(sentences) <= 1:
        sentences = [text[i : i + target_chars] for i in range(0, len(text), target_chars)]

    buckets: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for sent in sentences:
        if cur and cur_len + len(sent) + 1 > target_chars:
            buckets.append(" ".join(cur))
            cur = [sent]
            cur_len = len(sent)
        else:
            cur.append(sent)
            cur_len += len(sent) + 1
    if cur:
        buckets.append(" ".join(cur))

    norm_lines = [
        (re.sub(r"\s+", " ", lt.lower()).strip(), lb)
        for lt, lb in page_lines
        if lt and len(lb) == 4
    ]
    out: list[dict] = []
    fallback_bb = chunk.get("bbox")
    for b_txt in buckets:
        matched_boxes: list[list[float]] = []
        b_low = re.sub(r"\s+", " ", b_txt.lower()).strip()
        for lt, lb in norm_lines:
            if len(lt) >= 12 and lt[:28] in b_low:
                matched_boxes.append(lb)
        if matched_boxes:
            union = [
                round(min(b[0] for b in matched_boxes), 1),
                round(min(b[1] for b in matched_boxes), 1),
                round(max(b[2] for b in matched_boxes), 1),
                round(max(b[3] for b in matched_boxes), 1),
            ]
            bboxes = matched_boxes
        elif isinstance(fallback_bb, list) and len(fallback_bb) == 4:
            union = fallback_bb
            bboxes = [fallback_bb]
        else:
            union = []
            bboxes = []
        nc = dict(chunk)
        nc["text"] = b_txt
        nc["bbox"] = union
        nc["bboxes"] = bboxes
        out.append(nc)
    return out


def _merge_orphan_short_chunks(chunks: list[dict], min_chars: int = 160, max_merged_chars: int = 1350) -> list[dict]:
    if len(chunks) <= 1:
        return chunks
    out: list[dict] = []
    i = 0
    while i < len(chunks):
        cur = dict(chunks[i])
        cur_txt = (cur.get("text") or "").strip()
        is_short = len(cur_txt) < min_chars or len(cur_txt.split()) < 22
        if is_short and i + 1 < len(chunks) and chunks[i + 1].get("page_no") == cur.get("page_no"):
            nxt = dict(chunks[i + 1])
            nxt_txt = (nxt.get("text") or "").strip()
            if len(cur_txt) + len(nxt_txt) + 1 <= max_merged_chars:
                nxt["text"] = f"{cur_txt}\n{nxt_txt}" if cur_txt else nxt_txt
                cur_boxes = list(cur.get("bboxes") or ([cur["bbox"]] if cur.get("bbox") else []))
                nxt_boxes = list(nxt.get("bboxes") or ([nxt["bbox"]] if nxt.get("bbox") else []))
                merged_boxes = cur_boxes + nxt_boxes
                if merged_boxes:
                    nxt["bboxes"] = merged_boxes
                    nxt["bbox"] = [
                        min(b[0] for b in merged_boxes),
                        min(b[1] for b in merged_boxes),
                        max(b[2] for b in merged_boxes),
                        max(b[3] for b in merged_boxes),
                    ]
                chunks[i + 1] = nxt
                i += 1
                continue
        if is_short and out and out[-1].get("page_no") == cur.get("page_no"):
            prev = out[-1]
            prev_txt = (prev.get("text") or "").strip()
            if len(prev_txt) + len(cur_txt) + 1 <= max_merged_chars:
                prev["text"] = f"{prev_txt}\n{cur_txt}" if cur_txt else prev_txt
                prev_boxes = list(prev.get("bboxes") or ([prev["bbox"]] if prev.get("bbox") else []))
                cur_boxes = list(cur.get("bboxes") or ([cur["bbox"]] if cur.get("bbox") else []))
                merged_boxes = prev_boxes + cur_boxes
                if merged_boxes:
                    prev["bboxes"] = merged_boxes
                    prev["bbox"] = [
                        min(b[0] for b in merged_boxes),
                        min(b[1] for b in merged_boxes),
                        max(b[2] for b in merged_boxes),
                        max(b[3] for b in merged_boxes),
                    ]
                i += 1
                continue
        out.append(cur)
        i += 1
    for idx, c in enumerate(out):
        c["chunk_index"] = idx
    return out


def _build_parent_and_row_groups(ast_data: dict, pdf_file: Path) -> None:
    """Build parent windows (~2400-3400 chars), split oversized child chunks, and emit table row groups."""
    raw_chunks = ast_data.get("text_chunks") or []
    tables = ast_data.get("tables") or []

    # Extract per-page PyMuPDF line boxes only when at least one chunk is oversized (> 1800 chars)
    lines_by_page: dict[int, list[tuple[str, list[float]]]] = {}
    if any(len((c.get("text") or "")) > 1800 for c in raw_chunks):
        try:
            with pymupdf.open(str(pdf_file)) as doc:
                for pno, page in enumerate(doc, start=1):
                    p_lines: list[tuple[str, list[float]]] = []
                    for blk in (page.get_text("dict") or {}).get("blocks", []):
                        for ln in blk.get("lines", []):
                            txt = "".join(sp.get("text", "") for sp in ln.get("spans", [])).strip()
                            bb = ln.get("bbox")
                            if txt and bb and len(bb) == 4:
                                p_lines.append((txt, [round(float(x), 1) for x in bb]))
                    lines_by_page[pno] = p_lines
        except Exception:
            lines_by_page = {}

    children: list[dict] = []
    for c in raw_chunks:
        pno = int(c.get("page_no") or 1)
        for piece in _split_oversized_chunk_with_line_boxes(c, lines_by_page.get(pno, [])):
            piece["chunk_index"] = len(children)
            children.append(piece)

    children = _merge_orphan_short_chunks(children)

    # Group contiguous children on the same (page_no, section) into 600-900 token parent windows (~3000 chars)
    parents: list[dict] = []
    cur_group: list[dict] = []
    cur_len = 0
    cur_key: tuple[int, str] | None = None

    def _flush_parent() -> None:
        nonlocal cur_group, cur_len, cur_key
        if not cur_group:
            return
        p_idx = len(parents)
        pno, sec = cur_key if cur_key else (1, "")
        p_text = "\n\n".join((ch.get("text") or "").strip() for ch in cur_group if (ch.get("text") or "").strip())
        all_boxes = [
            b
            for ch in cur_group
            for b in (ch.get("bboxes") or ([ch["bbox"]] if isinstance(ch.get("bbox"), list) and len(ch["bbox"]) == 4 else []))
            if isinstance(b, list) and len(b) == 4
        ]
        p_bbox = (
            [
                round(min(b[0] for b in all_boxes), 1),
                round(min(b[1] for b in all_boxes), 1),
                round(max(b[2] for b in all_boxes), 1),
                round(max(b[3] for b in all_boxes), 1),
            ]
            if all_boxes
            else []
        )
        parents.append(
            {
                "parent_index": p_idx,
                "page_no": pno,
                "section": sec,
                "text": p_text,
                "bbox": p_bbox,
                "bboxes": all_boxes,
            }
        )
        for ch in cur_group:
            ch["parent_index"] = p_idx
        cur_group = []
        cur_len = 0
        cur_key = None

    for ch in children:
        key = (int(ch.get("page_no") or 1), str(ch.get("section") or ""))
        tlen = len(ch.get("text") or "")
        if cur_group and (key != cur_key or (cur_len + tlen > 3200 and cur_len >= 1200)):
            _flush_parent()
        cur_key = key
        cur_group.append(ch)
        cur_len += tlen
    _flush_parent()

    all_row_groups: list[dict] = []
    for t_idx, tbl in enumerate(tables):
        t_id = f"{pdf_file.name}:p{int(tbl.get('page_no') or 1)}:t{t_idx}"
        tbl["table_id"] = t_id
        full_md = (tbl.get("markdown") or "").strip()
        rgs = _build_table_row_groups(tbl, max_rows=5)
        for rg in rgs:
            rg["table_index"] = t_idx
            rg["table_id"] = t_id
            rg["full_table_md"] = full_md
        tbl["row_groups"] = rgs
        all_row_groups.extend(rgs)

    ast_data["text_chunks"] = children
    ast_data["parent_chunks"] = parents
    ast_data["table_row_groups"] = all_row_groups
    ast_data["chunker_version"] = "pc-4"


def _sort_blocks_column_aware(blocks: list[tuple], page_width: float) -> list[tuple]:
    """Order PyMuPDF text blocks without interleaving 2-column academic layouts."""
    if len(blocks) <= 1 or page_width <= 0:
        return sorted(blocks, key=lambda b: (round(float(b[1]), 1), round(float(b[0]), 1)))
    mid_x = page_width * 0.5
    wide_thresh = page_width * 0.58

    def _kind(b: tuple) -> str:
        x0, y0, x1, y1 = float(b[0]), float(b[1]), float(b[2]), float(b[3])
        w = x1 - x0
        if w >= wide_thresh or (x0 < mid_x - 25.0 and x1 > mid_x + 25.0):
            return "wide"
        cx = (x0 + x1) * 0.5
        return "left" if cx < mid_x else "right"

    kinds = [_kind(b) for b in blocks]
    if kinds.count("left") < 2 or kinds.count("right") < 2:
        return sorted(blocks, key=lambda b: (round(float(b[1]), 1), round(float(b[0]), 1)))

    wides = sorted([b for b, k in zip(blocks, kinds) if k == "wide"], key=lambda b: float(b[1]))
    narrow = [(b, k) for b, k in zip(blocks, kinds) if k != "wide"]

    ordered: list[tuple] = []
    prev_y = -1e9
    for wb in wides:
        wy0 = float(wb[1])
        band_left = sorted(
            [b for b, k in narrow if k == "left" and prev_y <= float(b[1]) < wy0],
            key=lambda b: float(b[1]),
        )
        band_right = sorted(
            [b for b, k in narrow if k == "right" and prev_y <= float(b[1]) < wy0],
            key=lambda b: float(b[1]),
        )
        ordered.extend(band_left)
        ordered.extend(band_right)
        ordered.append(wb)
        prev_y = wy0 + 0.01
        narrow = [(b, k) for b, k in narrow if float(b[1]) >= wy0]

    rem_left = sorted([b for b, k in narrow if k == "left"], key=lambda b: float(b[1]))
    rem_right = sorted([b for b, k in narrow if k == "right"], key=lambda b: float(b[1]))
    ordered.extend(rem_left)
    ordered.extend(rem_right)
    return ordered


def _caption_horizontally_aligned(
    chunk_bbox: list[float],
    table_bbox: list[float],
    page_width: float = 595.0,
) -> bool:
    """Require horizontal overlap (>=0.30) or close center alignment to prevent cross-column caption hijacks."""
    cx0, _, cx1, _ = [float(v) for v in chunk_bbox]
    tx0, _, tx1, _ = [float(v) for v in table_bbox]
    cw = max(1.0, cx1 - cx0)
    tw = max(1.0, tx1 - tx0)
    overlap_x = max(0.0, min(cx1, tx1) - max(cx0, tx0))
    if overlap_x / min(cw, tw) >= 0.30:
        return True
    c_cx = (cx0 + cx1) * 0.5
    t_cx = (tx0 + tx1) * 0.5
    return abs(c_cx - t_cx) <= (page_width * 0.25)


def _extract_booktabs_tables_pymupdf(
    page: Any,
    existing_table_bboxes: list[list[float]] | None = None,
) -> list[dict[str, Any]]:
    """Word-coordinate horizontal-rule-bounded booktabs table extractor (100% domain-agnostic).

    NEVER splits words mid-token and NEVER leaks prose outside [y_toprule, y_bottomrule].
    """
    import math

    existing = [
        b for b in (existing_table_bboxes or [])
        if isinstance(b, list) and len(b) == 4
    ]
    pw = float(page.rect.width)
    ph = float(page.rect.height)
    if pw <= 10 or ph <= 10:
        return []

    try:
        drawings = page.get_drawings() or []
    except Exception:
        return []
    if len(drawings) > 8000 or not drawings:
        return []

    # 1. Collect thin horizontal vector rules (lines or flat filled rects)
    raw_rules: list[tuple[float, float, float]] = []  # (y, x0, x1)
    min_seg_w = 0.08 * pw
    for d in drawings:
        for it in (d.get("items") or []):
            if not it:
                continue
            op = it[0]
            if op == "l" and len(it) >= 3:
                x0, y0 = float(it[1].x), float(it[1].y)
                x1, y1 = float(it[2].x), float(it[2].y)
                if abs(y1 - y0) <= 2.5 and abs(x1 - x0) >= min_seg_w:
                    raw_rules.append(((y0 + y1) * 0.5, min(x0, x1), max(x0, x1)))
            elif op == "re" and len(it) >= 2:
                rc = it[1]
                rh = float(rc.y1) - float(rc.y0)
                rw = float(rc.x1) - float(rc.x0)
                if 0.0 <= rh <= 3.0 and rw >= min_seg_w:
                    raw_rules.append(((float(rc.y0) + float(rc.y1)) * 0.5, float(rc.x0), float(rc.x1)))
        # Also catch single-rect drawings with no "re" item
        rect = d.get("rect")
        if rect is not None and not (d.get("items") or []):
            rh = float(rect.y1) - float(rect.y0)
            rw = float(rect.x1) - float(rect.x0)
            if 0.0 <= rh <= 3.0 and rw >= min_seg_w:
                raw_rules.append(((float(rect.y0) + float(rect.y1)) * 0.5, float(rect.x0), float(rect.x1)))

    if not raw_rules:
        return []

    # 2. Merge collinear horizontal segments on the same Y line (|y_a - y_b| <= 2.5 pt)
    raw_rules.sort(key=lambda r: (r[0], r[1]))
    merged_rules: list[tuple[float, float, float]] = []
    cur_group: list[tuple[float, float, float]] = [raw_rules[0]]
    for rr in raw_rules[1:]:
        if abs(rr[0] - cur_group[0][0]) <= 2.5:
            cur_group.append(rr)
        else:
            # Merge X intervals allowing tiny gaps (<= 6pt) or span if >= 2 segments share Y
            cur_y = sum(g[0] for g in cur_group) / len(cur_group)
            xs = sorted((g[1], g[2]) for g in cur_group)
            mx0, mx1 = xs[0]
            segs: list[tuple[float, float]] = []
            for a, b in xs[1:]:
                if a <= mx1 + 12.0:
                    mx1 = max(mx1, b)
                else:
                    segs.append((mx0, mx1))
                    mx0, mx1 = a, b
            segs.append((mx0, mx1))
            for sx0, sx1 in segs:
                if (sx1 - sx0) >= 0.30 * pw:
                    merged_rules.append((cur_y, sx0, sx1))
            cur_group = [rr]
    if cur_group:
        cur_y = sum(g[0] for g in cur_group) / len(cur_group)
        xs = sorted((g[1], g[2]) for g in cur_group)
        mx0, mx1 = xs[0]
        segs = []
        for a, b in xs[1:]:
            if a <= mx1 + 12.0:
                mx1 = max(mx1, b)
            else:
                segs.append((mx0, mx1))
                mx0, mx1 = a, b
        segs.append((mx0, mx1))
        for sx0, sx1 in segs:
            if (sx1 - sx0) >= 0.30 * pw:
                merged_rules.append((cur_y, sx0, sx1))

    wide_rules = [r for r in merged_rules if (r[2] - r[1]) >= 0.35 * pw]
    if len(wide_rules) < 2:
        return []

    def _x_overlap_frac(a: tuple[float, float, float], b: tuple[float, float, float]) -> float:
        ov = max(0.0, min(a[2], b[2]) - max(a[1], b[1]))
        denom = max(1.0, min(a[2] - a[1], b[2] - b[1]))
        return ov / denom

    # 3. Group vertically consecutive wide rules whose X intervals overlap >= 70%
    wide_rules.sort(key=lambda r: r[0])
    stacks: list[list[tuple[float, float, float]]] = []
    for wr in wide_rules:
        placed = False
        for st in stacks:
            prev = st[-1]
            # Stop splitting into separate tables if gap is huge and a caption/prose sits between them
            if (
                _x_overlap_frac(prev, wr) >= 0.70
                and (wr[0] - prev[0]) <= 0.65 * ph
            ):
                # Do not swallow a second distinct table if there is an intervening wide text block
                st.append(wr)
                placed = True
                break
        if not placed:
            stacks.append([wr])

    def _overlaps_existing(tbbox: list[float]) -> bool:
        t_area = max(1.0, (tbbox[2] - tbbox[0]) * (tbbox[3] - tbbox[1]))
        for ob in existing:
            ix0 = max(tbbox[0], ob[0])
            iy0 = max(tbbox[1], ob[1])
            ix1 = min(tbbox[2], ob[2])
            iy1 = min(tbbox[3], ob[3])
            if ix1 <= ix0 or iy1 <= iy0:
                continue
            inter = (ix1 - ix0) * (iy1 - iy0)
            o_area = max(1.0, (ob[2] - ob[0]) * (ob[3] - ob[1]))
            iou = inter / max(1.0, t_area + o_area - inter)
            if iou > 0.50 or (inter / min(t_area, o_area)) > 0.60:
                return True
        return False

    page_text_for_cap = ""
    extracted: list[dict[str, Any]] = []

    for st in stacks:
        if len(st) < 2:
            continue
        y_top = st[0][0]
        y_bot = st[-1][0]
        height = y_bot - y_top
        if height < 30.0 or height > 0.90 * ph:
            continue
        x_min = min(r[1] for r in st)
        x_max = max(r[2] for r in st)
        tbbox = [round(x_min, 2), round(y_top, 2), round(x_max, 2), round(y_bot, 2)]
        if _overlaps_existing(tbbox):
            continue

        # 2-rule stacks require a nearby Table caption
        if len(st) == 2:
            if not page_text_for_cap:
                try:
                    cap_rect = pymupdf.Rect(max(0, x_min - 20), max(0, y_top - 90), min(pw, x_max + 20), min(ph, y_bot + 90))
                    page_text_for_cap = page.get_text("text", clip=cap_rect) or ""
                except Exception:
                    page_text_for_cap = ""
            if not re.search(r"\b(?:Table|TABLE|Extended\s+Data\s+Table|Supplementary\s+Table)\s+[A-Za-z0-9.\-]+", page_text_for_cap):
                continue

        # 4. Word-atomic extraction strictly inside [y_toprule, y_bottomrule]
        clip_rect = pymupdf.Rect(max(0.0, x_min - 4.0), y_top, min(pw, x_max + 4.0), y_bot)
        raw_words = page.get_text("words", clip=clip_rect) or []
        if len(raw_words) < 6:
            continue

        words_sorted = sorted(
            raw_words,
            key=lambda w: ((float(w[1]) + float(w[3])) * 0.5, float(w[0])),
        )
        word_heights = sorted(max(1.0, float(w[3]) - float(w[1])) for w in words_sorted)
        median_h = word_heights[len(word_heights) // 2]
        space_gap = min(9.0, max(4.2, 0.55 * median_h))

        # Cluster into visual rows (|y_mid - row_y_mid| <= 3.5 pt)
        rows: list[dict[str, Any]] = []
        for w in words_sorted:
            wx0, wy0, wx1, wy1, txt = float(w[0]), float(w[1]), float(w[2]), float(w[3]), str(w[4]).strip()
            if not txt:
                continue
            ym = (wy0 + wy1) * 0.5
            if rows and abs(ym - rows[-1]["ym"]) <= 3.5:
                rows[-1]["words"].append((wx0, wy0, wx1, wy1, txt))
                cnt = len(rows[-1]["words"])
                rows[-1]["ym"] = (rows[-1]["ym"] * (cnt - 1) + ym) / cnt
            else:
                rows.append({"ym": ym, "words": [(wx0, wy0, wx1, wy1, txt)]})

        if len(rows) < 3:
            continue

        # Merge adjacent words on each row into atomic phrases
        phrase_rows: list[tuple[float, list[tuple[float, float, str]]]] = []
        for r in rows:
            ws = sorted(r["words"], key=lambda w: w[0])
            phrases: list[tuple[float, float, str]] = []
            px0, _py0, px1, _py1, ptxt = ws[0]
            for wx0, _wy0, wx1, _wy1, txt in ws[1:]:
                if (wx0 - px1) <= space_gap:
                    px1 = max(px1, wx1)
                    ptxt = f"{ptxt} {txt}"
                else:
                    phrases.append((px0, px1, ptxt))
                    px0, px1, ptxt = wx0, wx1, txt
            phrases.append((px0, px1, ptxt))
            phrase_rows.append((float(r["ym"]), phrases))

        # Identify y_midrule
        y_mid: float | None = None
        if len(st) >= 3:
            for cand_rule in st[1:-1]:
                ry = cand_rule[0]
                if (y_top + 8.0) <= ry <= (y_bot - 12.0):
                    above = sum(1 for ym, _ in phrase_rows if ym < ry)
                    below = sum(1 for ym, _ in phrase_rows if ym > ry)
                    if above >= 1 and below >= 2:
                        y_mid = ry
                        break
        if y_mid is None:
            # Fallback for 2-rule stack: first row is header
            y_mid = (phrase_rows[0][0] + phrase_rows[1][0]) * 0.5

        header_rows = [pr for ym, pr in phrase_rows if ym < y_mid]
        body_rows = [pr for ym, pr in phrase_rows if ym > y_mid]
        if not header_rows or len(body_rows) < 2:
            continue

        # 5. Column valley projection across body rows
        ix_min = int(math.floor(x_min))
        ix_max = int(math.ceil(x_max))
        span = ix_max - ix_min + 1
        if span <= 10:
            continue
        occ = [0] * span
        for pr in body_rows:
            for px0, px1, _ptxt in pr:
                a = max(0, int(math.floor(px0)) - ix_min)
                b = min(span - 1, int(math.ceil(px1)) - ix_min)
                for k in range(a, b + 1):
                    occ[k] += 1

        max_noise = max(0, len(body_rows) // 12) if len(body_rows) >= 12 else 0
        # Find active content segments separated by valleys of width >= 3 pt
        is_gap = [c <= max_noise for c in occ]
        col_ranges: list[tuple[float, float]] = []
        i = 0
        while i < span:
            if not is_gap[i]:
                seg_start = i
                while i < span and not is_gap[i]:
                    i += 1
                col_ranges.append((float(ix_min + seg_start), float(ix_min + i - 1)))
            else:
                i += 1

        # Merge segments separated by gaps < 3 pt
        merged_cols: list[tuple[float, float]] = []
        for cr in col_ranges:
            if merged_cols and (cr[0] - merged_cols[-1][1]) < 3.0:
                merged_cols[-1] = (merged_cols[-1][0], cr[1])
            else:
                merged_cols.append(cr)

        num_cols = len(merged_cols)
        if num_cols < 2 or num_cols > 14:
            continue

        # Compute column boundary cutpoints (midpoints of whitespace valleys)
        cuts: list[float] = [float("-inf")]
        for ci in range(num_cols - 1):
            cuts.append((merged_cols[ci][1] + merged_cols[ci + 1][0]) * 0.5)
        cuts.append(float("inf"))

        def _assign_col(cx: float) -> int:
            for ci in range(num_cols):
                if cuts[ci] <= cx < cuts[ci + 1]:
                    return ci
            return num_cols - 1

        # Build merged header row + body grid
        headers_acc: list[list[str]] = [[] for _ in range(num_cols)]
        for hr in header_rows:
            for px0, px1, ptxt in hr:
                ci = _assign_col((px0 + px1) * 0.5)
                headers_acc[ci].append(ptxt.replace("|", "\\|"))
        headers = [" ".join(h).strip() for h in headers_acc]

        grid: list[list[str]] = []
        for br in body_rows:
            row_cells: list[list[str]] = [[] for _ in range(num_cols)]
            for px0, px1, ptxt in br:
                ci = _assign_col((px0 + px1) * 0.5)
                row_cells[ci].append(ptxt.replace("|", "\\|"))
            cleaned_row = [" ".join(c).strip() for c in row_cells]
            if any(cleaned_row):
                grid.append(cleaned_row)

        if len(grid) < 2:
            continue

        # Merge a 2-line spanning booktabs header (e.g. "Greedy | Daily foresight" above "Input | Exact | Surrogate")
        if (
            len(grid) >= 3
            and any(not h for h in headers)
            and not any(any(ch.isdigit() for ch in c) for c in grid[0])
        ):
            headers = [
                f"{h} {sub}".strip() if (h and sub) else (h or sub)
                for h, sub in zip(headers, grid[0])
            ]
            grid = grid[1:]

        # 6. Strict geometric quality gate
        all_body = [c for r in grid for c in r]
        non_empty = [c for c in all_body if c]
        if not non_empty:
            continue
        non_empty_ratio = len(non_empty) / max(1, len(all_body))
        if non_empty_ratio < 0.45:
            continue
        avg_len = sum(len(c) for c in non_empty) / len(non_empty)
        if avg_len > 80.0:
            continue
        digit_cells = sum(1 for c in non_empty if any(ch.isdigit() for ch in c))
        if digit_cells < 2:
            continue
        # Reject single-letter word-fragment columns (unless numeric)
        bad_frag_col = False
        for ci in range(num_cols):
            col_vals = [r[ci] for r in grid if r[ci]]
            if not col_vals:
                continue
            lens = sorted(len(v) for v in col_vals)
            med_len = lens[len(lens) // 2]
            if med_len < 2 and not all(any(ch.isdigit() for ch in v) for v in col_vals):
                bad_frag_col = True
                break
        if bad_frag_col:
            continue

        # Avoid all-empty headers by keeping first row label if needed
        if not any(headers):
            headers = [f"Col {ci + 1}" for ci in range(num_cols)]

        md_lines = [
            "| " + " | ".join(headers) + " |",
            "| " + " | ".join(["---"] * num_cols) + " |",
            *["| " + " | ".join(r) + " |" for r in grid],
        ]
        md = "\n".join(md_lines)
        extracted.append(
            {
                "markdown": md,
                "bbox": tbbox,
                "caption": "",
                "source": "pymupdf_booktabs_v2",
                "needs_hybrid": False,
            }
        )

    return extracted


def _apply_coverage_guard_and_links(ast_data: dict, pdf_file: Path) -> dict:
    """Recover missed blocks (IoU+Jaccard deduped), reconcile tables, inherit captions, and extract URIs."""
    links_by_page, blocks_by_page, structured_urls = _extract_page_links_and_blocks(pdf_file)
    chunks = ast_data.setdefault("text_chunks", [])
    tables = ast_data.setdefault("tables", [])
    figures = ast_data.get("figures") or []
    references = ast_data.get("references") or []

    # Build NFKC-normalized full-page token sets and element lists for IoU + Jaccard deduplication
    tok_re = re.compile(r"[a-z]{3,}")
    existing_by_page: dict[int, set[str]] = {}
    existing_items_by_page: dict[int, list[tuple[list[float] | None, set[str]]]] = {}
    fig_boxes_by_page: dict[int, list[list[float]]] = {}
    tbl_pages: set[int] = set()

    def _norm_toks(s: str) -> list[str]:
        return tok_re.findall(unicodedata.normalize("NFKC", s or "").lower())

    def _norm_str(s: str) -> str:
        return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s or "").lower()).strip()

    existing_norms_by_page: dict[int, set[str]] = {}
    existing_blob_by_page: dict[int, str] = {}

    for c in chunks:
        pno = int(c.get("page_no") or 1)
        ts = set(_norm_toks(c.get("text") or ""))
        existing_by_page.setdefault(pno, set()).update(ts)
        bb = c.get("bbox") if (isinstance(c.get("bbox"), list) and len(c["bbox"]) == 4) else None
        existing_items_by_page.setdefault(pno, []).append((bb, ts))
        c_norm = _norm_str(c.get("text") or "")
        s_norm = _norm_str(c.get("section") or "")
        if c_norm:
            existing_norms_by_page.setdefault(pno, set()).add(c_norm)
            existing_blob_by_page[pno] = (existing_blob_by_page.get(pno, "") + " " + c_norm).strip()
        if s_norm:
            existing_norms_by_page.setdefault(pno, set()).add(s_norm)
            existing_blob_by_page[pno] = (existing_blob_by_page.get(pno, "") + " " + s_norm).strip()
    for t in tables:
        pno = int(t.get("page_no") or 1)
        tbl_pages.add(pno)
        ts = set(_norm_toks(t.get("markdown") or ""))
        existing_by_page.setdefault(pno, set()).update(ts)
        bb = t.get("bbox") if (isinstance(t.get("bbox"), list) and len(t["bbox"]) == 4) else None
        existing_items_by_page.setdefault(pno, []).append((bb, ts))
        cap_norm = _norm_str(t.get("caption") or "")
        if cap_norm:
            existing_norms_by_page.setdefault(pno, set()).add(cap_norm)
            existing_blob_by_page[pno] = (existing_blob_by_page.get(pno, "") + " " + cap_norm).strip()
    for f in figures:
        pno = int(f.get("page_no") or 1)
        ts = set(_norm_toks(f.get("caption") or ""))
        existing_by_page.setdefault(pno, set()).update(ts)
        bb = f.get("bbox") if (isinstance(f.get("bbox"), list) and len(f["bbox"]) == 4) else None
        existing_items_by_page.setdefault(pno, []).append((bb, ts))
        if bb is not None:
            fig_boxes_by_page.setdefault(pno, []).append(bb)
        cap_norm = _norm_str(f.get("caption") or "")
        if cap_norm:
            existing_norms_by_page.setdefault(pno, set()).add(cap_norm)
            existing_blob_by_page[pno] = (existing_blob_by_page.get(pno, "") + " " + cap_norm).strip()
    for r in references:
        pno = int(r.get("page_no") or 1)
        existing_by_page.setdefault(pno, set()).update(_norm_toks(r.get("text") or ""))

    # 1. Coverage guard: recover genuinely missed prose blocks with geometry (IoU) + token-Jaccard dedup
    recovered = 0
    for pno, p_blocks in sorted(blocks_by_page.items()):
        page_toks = existing_by_page.get(pno, set())
        page_items = existing_items_by_page.setdefault(pno, [])
        fig_boxes = fig_boxes_by_page.get(pno, [])
        page_norms = existing_norms_by_page.get(pno, set())
        page_blob = existing_blob_by_page.get(pno, "")
        missing_blks: list[dict] = []
        for blk in sorted(p_blocks, key=lambda b: (b["bbox"][1], b["bbox"][0])):
            if _is_heading_only_duplicate(blk["text"], page_norms, page_blob):
                continue
            b_toks = set(_norm_toks(blk["text"]))
            # Skip numeric/axis/tick noise (< 4 alphabetic words)
            if len(b_toks) < 4:
                continue
            # Skip blocks sitting inside an already-captured figure region
            if any(_bbox_overlap_ratio(blk["bbox"], fb) > 0.50 for fb in fig_boxes):
                continue
            # Drop if bbox IoU >= 0.45 OR NFKC token Jaccard >= 0.60 against any existing chunk/table/figure on page
            if any(
                (ex_bb is not None and _bbox_iou(blk["bbox"], ex_bb) >= 0.45)
                or _token_jaccard(b_toks, ex_ts) >= 0.60
                for ex_bb, ex_ts in page_items
            ):
                continue
            overlap = len(b_toks & page_toks) / len(b_toks)
            if overlap < 0.30:
                missing_blks.append(blk)
                page_toks.update(b_toks)
                page_items.append((blk["bbox"], b_toks))
                recovered += 1

        groups: list[list[dict]] = []
        for blk in missing_blks:
            bb = blk["bbox"]
            if groups:
                prev_grp = groups[-1]
                prev_last = prev_grp[-1]["bbox"]
                grp_x0 = min(x["bbox"][0] for x in prev_grp)
                grp_x1 = max(x["bbox"][2] for x in prev_grp)
                grp_y0 = min(x["bbox"][1] for x in prev_grp)
                grp_y1 = max(x["bbox"][3] for x in prev_grp)
                x_overlap = min(grp_x1, bb[2]) - max(grp_x0, bb[0])
                y_gap = bb[1] - prev_last[3]
                merged_h = max(grp_y1, bb[3]) - min(grp_y0, bb[1])
                if x_overlap > 0 and -4 <= y_gap <= 16.0 and merged_h <= 150.0:
                    prev_grp.append(blk)
                    continue
            groups.append([blk])

        for grp in groups:
            grp_boxes = [x["bbox"] for x in grp]
            union_bb = _merge_bboxes(grp_boxes) or grp_boxes[0]
            chunks.append(
                {
                    "chunk_index": len(chunks),
                    "text": "\n".join(x["text"] for x in grp),
                    "page_no": pno,
                    "bbox": [round(v, 2) for v in union_bb],
                    "bboxes": grp_boxes,
                    "section": f"Page {pno} (Recovered)",
                    "label": "coverage_guard",
                }
            )

    # 1b. Table reconciliation (all PDFs, all pages) during local parsing via PyMuPDF find_tables()
    def _rows_to_md(raw_rows: list) -> tuple[str, int, int, int, float, float] | None:
        clean_rows = [
            [str(cell or "").replace("\n", " ").replace("|", "\\|").strip() for cell in r]
            for r in raw_rows
            if r and any(str(cell or "").strip() for cell in r)
        ]
        if len(clean_rows) < 2:
            return None
        col_count = max(len(r) for r in clean_rows)
        if col_count < 2:
            return None
        norm = [r + [""] * (col_count - len(r)) for r in clean_rows]
        md = "\n".join([
            "| " + " | ".join(norm[0]) + " |",
            "| " + " | ".join(["---"] * col_count) + " |",
            *["| " + " | ".join(r) + " |" for r in norm[1:]],
        ])
        rc, cc, ne, empty_r, col_var = _table_md_stats(md)
        if rc < 2 or cc < 2 or (1.0 - empty_r) < 0.30:
            return None
        return md, rc, cc, ne, empty_r, col_var

    is_local_mode = (ast_data.get("parser_mode") or "").lower() == "local"
    if is_local_mode and blocks_by_page:
        try:
            with pymupdf.open(str(pdf_file)) as doc:
                for pno in sorted(blocks_by_page.keys()):
                    if pno < 1 or pno > len(doc):
                        continue
                    page = doc[pno - 1]
                    if not hasattr(page, "find_tables"):
                        continue
                    page_odl_idxs = [i for i, t in enumerate(tables) if int(t.get("page_no") or 1) == pno]
                    try:
                        drawings = page.get_drawings() or []
                        n_drawings = len(drawings)
                    except Exception:
                        drawings = []
                        n_drawings = 0
                    try:
                        bt_existing = [
                            tables[i]["bbox"]
                            for i in page_odl_idxs
                            if isinstance(tables[i].get("bbox"), list) and len(tables[i]["bbox"]) == 4
                        ]
                        bt_tables = _extract_booktabs_tables_pymupdf(page, bt_existing)
                        for bt in bt_tables:
                            bt["page_no"] = pno
                            bt["section"] = f"Page {pno}"
                            tables.append(bt)
                            page_odl_idxs.append(len(tables) - 1)
                    except Exception:
                        pass
                    if n_drawings > 1200 or (n_drawings < 2 and not page_odl_idxs):
                        continue
                    try:
                        found = page.find_tables()
                        for tbl in getattr(found, "tables", []) or []:
                            built = _rows_to_md(tbl.extract() or [])
                            if built is None:
                                continue
                            md, pym_rows, _pym_cols, pym_cells, pym_empty, pym_var = built
                            tb = tbl.bbox
                            tbbox = (
                                [round(float(tb[0]), 2), round(float(tb[1]), 2), round(float(tb[2]), 2), round(float(tb[3]), 2)]
                                if tb
                                else None
                            )
                            if not _is_valid_table(md, tbbox):
                                continue

                            matched_idx: int | None = None
                            best_iou = 0.0
                            if tbbox:
                                for ti in page_odl_idxs:
                                    ob = tables[ti].get("bbox")
                                    if not (isinstance(ob, list) and len(ob) == 4):
                                        continue
                                    iou = _bbox_iou(tbbox, ob)
                                    if iou > 0.30 and iou > best_iou:
                                        best_iou = iou
                                        matched_idx = ti

                            if matched_idx is not None:
                                odl_md = tables[matched_idx].get("markdown") or ""
                                odl_rows, _oc, odl_cells, _oe, odl_var = _table_md_stats(odl_md)
                                better_rows = pym_rows > odl_rows
                                better_cells = pym_rows == odl_rows and pym_cells > odl_cells
                                cleaner_cols = pym_rows >= odl_rows and pym_cells >= odl_cells and pym_var < odl_var
                                if better_rows or better_cells or cleaner_cols:
                                    cap_line = odl_md.splitlines()[0] if odl_md.startswith("**") else ""
                                    tables[matched_idx]["markdown"] = f"{cap_line}\n{md}" if cap_line else md
                                    tables[matched_idx]["bbox"] = tbbox
                                    if cap_line:
                                        tables[matched_idx].setdefault("caption", cap_line.strip("* "))
                            else:
                                tables.append(
                                    {
                                        "markdown": md,
                                        "page_no": pno,
                                        "bbox": tbbox,
                                        "section": f"Page {pno}",
                                        "caption": "",
                                        "needs_hybrid": bool(pym_var > 0.35 or pym_empty > 0.55),
                                    }
                                )
                                page_odl_idxs.append(len(tables) - 1)
                    except Exception:
                        continue
        except Exception:
            pass

    # 1c. Finalize every table: caption inheritance (nearest preceding heading/caption within 120 pt),
    # needs_hybrid raggedness flag, and pipe-free row_index_text.
    for t in tables:
        md = t.get("markdown") or ""
        pno = int(t.get("page_no") or 1)
        _rc, _cc, _ne, empty_r, col_var = _table_md_stats(md)
        t["needs_hybrid"] = bool(col_var > 0.35 or empty_r > 0.55)

        cap = (t.get("caption") or "").strip()
        if not cap and md.startswith("**"):
            first_ln = md.splitlines()[0].strip()
            if first_ln.startswith("**") and first_ln.endswith("**"):
                cap = first_ln.strip("* ").strip()

        if not cap and isinstance(t.get("bbox"), list) and len(t["bbox"]) == 4:
            ty0 = float(t["bbox"][1])
            candidates: list[tuple[float, str, str]] = []
            for c in chunks:
                if int(c.get("page_no") or 1) != pno:
                    continue
                cbb = c.get("bbox")
                if not (isinstance(cbb, list) and len(cbb) == 4):
                    continue
                if not _caption_horizontally_aligned(cbb, t["bbox"]):
                    continue
                dist = ty0 - float(cbb[3])
                if -8.0 <= dist <= 120.0:
                    txt = (c.get("text") or "").strip()
                    lines_c = [ln.strip() for ln in txt.splitlines() if ln.strip()]
                    cap_line = next((ln[:220] for ln in lines_c if TABLE_CAPTION_RE.match(ln)), "")
                    pick_line = cap_line or (lines_c[0][:220] if lines_c else "")
                    sec_lbl = (c.get("section") or "").strip()
                    if pick_line and (cap_line or len(pick_line) <= 140):
                        # Prefer explicit caption lines over generic body lines at similar distance
                        bias = -40.0 if cap_line else 0.0
                        candidates.append((dist + bias, pick_line, sec_lbl))
            if candidates:
                candidates.sort(key=lambda x: x[0])
                _, inherited_cap, inherited_sec = candidates[0]
                cap = inherited_cap
                if not (t.get("section") or "").strip() or (t.get("section") or "").strip().startswith("Page "):
                    if cap:
                        t["section"] = cap[:120]
                    elif _is_valid_heading(inherited_sec):
                        t["section"] = inherited_sec
                    else:
                        t["section"] = f"Page {pno}"
        elif cap and (not (t.get("section") or "").strip() or (t.get("section") or "").strip().startswith("Page ")):
            t["section"] = cap[:120]

        t["caption"] = cap
        t["row_index_text"] = _build_row_index_text(md)

    # Fallback: for any table still missing a caption, scan PyMuPDF text blocks directly above y_top
    uncaptioned = [
        t for t in tables
        if not (t.get("caption") or "").strip()
        and isinstance(t.get("bbox"), list)
        and len(t["bbox"]) == 4
    ]
    if uncaptioned and pdf_file.exists():
        try:
            with pymupdf.open(str(pdf_file)) as cap_doc:
                for t in uncaptioned:
                    pno = int(t.get("page_no") or 1)
                    if pno < 1 or pno > len(cap_doc):
                        continue
                    page = cap_doc[pno - 1]
                    tb = t["bbox"]
                    ty0 = float(tb[1])
                    raw_cands: list[tuple[float, str]] = []
                    for blk in (page.get_text("blocks") or []):
                        if len(blk) < 7 or int(blk[6]) != 0:
                            continue
                        cbb = [float(blk[0]), float(blk[1]), float(blk[2]), float(blk[3])]
                        if not _caption_horizontally_aligned(cbb, tb):
                            continue
                        dist = ty0 - cbb[3]
                        if -10.0 <= dist <= 120.0:
                            blk_txt = " ".join(str(blk[4]).split()).strip()[:220]
                            if blk_txt and TABLE_CAPTION_RE.match(blk_txt):
                                raw_cands.append((dist, blk_txt))
                    if raw_cands:
                        raw_cands.sort(key=lambda x: x[0])
                        t["caption"] = raw_cands[0][1]
                        if not (t.get("section") or "").strip() or (t.get("section") or "").strip().startswith("Page "):
                            t["section"] = raw_cands[0][1][:120]
        except Exception:
            pass

    # 2. Hyperlink injection: append real embedded PDF URI annotations per page
    for pno, link_lines in sorted(links_by_page.items()):
        link_block = f"[Embedded Links on Page {pno}]:\n" + "\n".join(f"- {ln}" for ln in link_lines)
        page_chunks = [c for c in chunks if int(c.get("page_no") or 1) == pno]
        if page_chunks:
            target = page_chunks[-1]
            if "[Embedded Links on Page" not in (target.get("text") or ""):
                target["text"] = f"{target['text'].rstrip()}\n\n{link_block}"
        else:
            chunks.append(
                {
                    "chunk_index": len(chunks),
                    "text": link_block,
                    "page_no": pno,
                    "bbox": [0.0, 0.0, 100.0, 100.0],
                    "section": f"Page {pno} Links",
                    "label": "pdf_links",
                }
            )

    if recovered:
        ast_data["coverage_guard_recovered"] = recovered
    if links_by_page:
        ast_data["embedded_links_count"] = sum(len(v) for v in links_by_page.values())
    ast_data["urls"] = structured_urls
    _build_parent_and_row_groups(ast_data, pdf_file)
    return ast_data


def _run_opendataloader(
    pdf_files: list[Path],
    output_dir: Path,
    *,
    mode: str,
    hybrid_mode: str,
    do_ocr: bool,
    verbose: bool,
    deep_scientific: bool = False,
    on_file_ready: Callable[[str], None] | None = None,
) -> str:
    with timed_span("parser.import_odl"):
        import opendataloader_pdf

    input_paths = [str(p) for p in pdf_files]
    quiet = not verbose
    effective_hybrid_mode = "full" if deep_scientific else hybrid_mode
    result_mode = "hybrid_scientific" if deep_scientific else "hybrid"

    def _convert_hybrid(hybrid_url: str) -> None:
        kwargs: dict = {
            "input_path": input_paths,
            "output_dir": str(output_dir),
            "format": "json",
            "hybrid": "docling-fast",
            "hybrid_mode": effective_hybrid_mode,
            "hybrid_url": hybrid_url,
            "hybrid_fallback": True,
            "image_output": "off",
            "reading_order": "xycut",
            "quiet": quiet,
        }
        if deep_scientific:
            kwargs["use_struct_tree"] = False
        try:
            opendataloader_pdf.convert(**kwargs)
        except TypeError:
            kwargs.pop("use_struct_tree", None)
            opendataloader_pdf.convert(**kwargs)

    if (mode == "hybrid" or deep_scientific) and hasattr(opendataloader_pdf, "HybridServer"):
        from src.hybrid_manager import get_warm_hybrid_url, touch_hybrid_server
        from src.server_manager import ensure_hybrid_worker

        if deep_scientific:
            sci_url = ensure_hybrid_worker(do_ocr=do_ocr, enrich_formula=True)
            if sci_url:
                print(f"[Parser] Using deep scientific HybridServer (--enrich-formula) at {sci_url} on {len(pdf_files)} PDF(s)...", flush=True)
                with timed_span(
                    "parser.odl_convert",
                    include_hw=True,
                    mode=result_mode,
                    hybrid_mode=effective_hybrid_mode,
                    file_count=len(pdf_files),
                    deep_scientific=True,
                ):
                    _convert_hybrid(sci_url)
                return result_mode
        else:
            warm_url = get_warm_hybrid_url(do_ocr=do_ocr)
            if warm_url:
                print(f"[Parser] Reusing warm HybridServer at {warm_url} (0s boot). Converting {len(pdf_files)} PDF(s)...", flush=True)
                with timed_span(
                    "parser.odl_convert",
                    include_hw=True,
                    mode="hybrid",
                    hybrid_mode=effective_hybrid_mode,
                    file_count=len(pdf_files),
                    warm_reuse=True,
                ):
                    _convert_hybrid(warm_url)
                touch_hybrid_server()
                return "hybrid"

        offline_cached = _enable_offline_hf_if_cached()
        server_args = ["--device", "auto", "--force-ocr" if do_ocr else "--no-ocr"]
        if deep_scientific:
            server_args.append("--enrich-formula")
        server_obj = None
        try:
            print(
                f"[Parser] Starting OpenDataLoader HybridServer (args={' '.join(server_args)}, "
                f"hybrid_mode={effective_hybrid_mode}, offline_hf={offline_cached}, quiet={quiet})...",
                flush=True,
            )
            server_obj = opendataloader_pdf.HybridServer(args=server_args)
            with timed_span(
                "parser.hybrid_server_boot",
                include_hw=True,
                args=server_args,
                offline_hf=offline_cached,
            ) as boot_meta:
                server = server_obj.__enter__()
                boot_meta["url"] = getattr(server, "url", None)

            print(
                f"[Parser] HybridServer ready at {getattr(server, 'url', '?')}. Converting {len(pdf_files)} PDF(s)...",
                flush=True,
            )
            with timed_span(
                "parser.odl_convert",
                include_hw=True,
                mode=result_mode,
                hybrid_mode=effective_hybrid_mode,
                file_count=len(pdf_files),
                deep_scientific=deep_scientific,
            ):
                _convert_hybrid(server.url)
            return result_mode
        except Exception as exc:
            log_event(
                "parser.hybrid_fallback",
                "triggered",
                error=f"{type(exc).__name__}: {exc}",
                status="warn",
            )
            print(
                f"[Parser] HybridServer unavailable ({exc}); falling back to local Java XY-Cut++ mode.",
                file=sys.stderr,
                flush=True,
            )
        finally:
            if server_obj is not None:
                with timed_span("parser.hybrid_server_stop", include_hw=True):
                    try:
                        server_obj.__exit__(None, None, None)
                    except Exception:
                        pass

    effective_quiet = quiet or (not sys.stdout.isatty())
    explicit_odl_opts = os.environ.get("LITGRAPH_ODL_JAVA_OPTS", "").strip()
    prev_java_opts = os.environ.get("JAVA_TOOL_OPTIONS")
    applied_java_opts = prev_java_opts
    injected = False
    if explicit_odl_opts:
        applied_java_opts = explicit_odl_opts
        os.environ["JAVA_TOOL_OPTIONS"] = explicit_odl_opts
        injected = True

    print(
        f"[Parser] Running OpenDataLoader Local (Java XY-Cut++) on {len(pdf_files)} PDF(s) (quiet={effective_quiet})...",
        flush=True,
    )
    t_odl = time.perf_counter()
    stop_watch = threading.Event()
    watcher: threading.Thread | None = None
    if on_file_ready is not None and len(pdf_files) > 0:
        stem_to_name = {p.stem: p.name for p in pdf_files}
        seen_sizes: dict[str, int] = {}
        emitted: set[str] = set()

        def _watch_odl_outputs() -> None:
            while not stop_watch.wait(0.25):
                for stem, fname in stem_to_name.items():
                    if fname in emitted:
                        continue
                    jf = output_dir / f"{stem}.json"
                    try:
                        if not jf.exists():
                            continue
                        sz = jf.stat().st_size
                        if sz > 0 and seen_sizes.get(fname) == sz:
                            emitted.add(fname)
                            try:
                                on_file_ready(fname)
                            except Exception:
                                pass
                        elif sz > 0:
                            seen_sizes[fname] = sz
                    except OSError:
                        pass

        watcher = threading.Thread(target=_watch_odl_outputs, daemon=True, name="odl-watch")
        watcher.start()

    try:
        with timed_span(
            "parser.odl_convert",
            include_hw=True,
            mode="local",
            file_count=len(pdf_files),
            quiet=effective_quiet,
            java_opts=applied_java_opts,
        ) as odl_meta:
            import subprocess as _sp
            import sys as _sys

            odl_script = (
                "import json, sys, opendataloader_pdf; "
                "p = json.loads(sys.argv[1]); "
                "opendataloader_pdf.convert("
                "input_path=p['input_path'], output_dir=p['output_dir'], "
                "format='json', table_method='cluster', image_output='off', "
                "reading_order='xycut', quiet=p['quiet'])"
            )
            payload_json = json.dumps({
                "input_path": input_paths,
                "output_dir": str(output_dir),
                "quiet": effective_quiet,
            })
            timeout_s = max(120, 60 * len(pdf_files))
            proc = _sp.Popen([_sys.executable, "-c", odl_script, payload_json])
            try:
                rc = proc.wait(timeout=timeout_s)
                if rc != 0:
                    raise RuntimeError(f"OpenDataLoader subprocess exited with code {rc}")
            except _sp.TimeoutExpired as exc:
                from src.server_manager import _terminate_pid_tree

                _terminate_pid_tree(int(proc.pid), timeout=5.0)
                raise TimeoutError(f"OpenDataLoader timed out after {timeout_s}s and was terminated") from exc
            odl_meta["wall_ms"] = round((time.perf_counter() - t_odl) * 1000, 1)
    finally:
        stop_watch.set()
        if watcher is not None:
            watcher.join(timeout=1.0)
        if injected:
            if prev_java_opts is None:
                os.environ.pop("JAVA_TOOL_OPTIONS", None)
            else:
                os.environ["JAVA_TOOL_OPTIONS"] = prev_java_opts
    return "local"


def _parse_with_pymupdf(pdf_file: Path) -> dict:
    """Zero-dependency pure-Python fallback parser producing the canonical LitGraph AST."""
    text_chunks: list[dict] = []
    tables: list[dict] = []
    figures: list[dict] = []
    references: list[dict] = []
    in_references = False
    abstract_parts: list[str] = []
    method_parts: list[str] = []
    benchmark_parts: list[str] = []
    finding_parts: list[str] = []
    title = pdf_file.stem

    parser_warnings: list[str] = []
    with pymupdf.open(str(pdf_file)) as doc:
        if len(doc) == 0:
            parser_warnings.append("PDF contains 0 pages")
        for page_idx, page in enumerate(doc, start=1):
            raw_blocks = page.get_text("blocks") or []
            blocks = _sort_blocks_column_aware(raw_blocks, float(page.rect.width or 595.0))

            if page_idx == 1 and blocks:
                for b in blocks[:4]:
                    cand = " ".join(str(b[4]).split()).strip()
                    if 12 <= len(cand) <= 180 and not cand.lower().startswith("arxiv"):
                        title = cand
                        break

            buf_text: list[str] = []
            buf_boxes: list[list[float]] = []

            def _flush_pymupdf() -> None:
                if not buf_text:
                    return
                joined = "\n".join(buf_text).strip()
                if len(joined) < 40:
                    buf_text.clear()
                    buf_boxes.clear()
                    return
                x0 = min(bb[0] for bb in buf_boxes)
                y0 = min(bb[1] for bb in buf_boxes)
                x1 = max(bb[2] for bb in buf_boxes)
                y1 = max(bb[3] for bb in buf_boxes)
                bbox = [round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)]
                for part in _split_oversized(joined, MAX_CHUNK_CHARS):
                    text_chunks.append(
                        {
                            "chunk_index": len(text_chunks),
                            "text": part,
                            "page_no": page_idx,
                            "bbox": bbox,
                            "section": f"Page {page_idx}",
                            "label": "pymupdf_block",
                        }
                    )
                    if page_idx <= 2 and len(abstract_parts) < 3:
                        abstract_parts.append(part[:320])
                    if BENCHMARK_RE.search(part) and len(benchmark_parts) < 4:
                        benchmark_parts.append(part[:300])
                buf_text.clear()
                buf_boxes.clear()

            for b in blocks:
                if len(b) < 7 or int(b[6]) != 0:
                    continue
                txt = str(b[4]).strip()
                if not txt:
                    continue
                bbox = [round(float(b[0]), 2), round(float(b[1]), 2), round(float(b[2]), 2), round(float(b[3]), 2)]
                first_line = txt.splitlines()[0].strip()
                if REF_SECTION_RE.match(first_line):
                    _flush_pymupdf()
                    in_references = True
                    continue
                if in_references:
                    references.append({"text": " ".join(txt.split())[:350], "page_no": page_idx})
                    continue
                if FIGURE_CAPTION_RE.match(first_line):
                    figures.append({"caption": " ".join(txt.split())[:400], "page_no": page_idx, "bbox": bbox, "section": ""})
                    continue
                buf_text.append(txt)
                buf_boxes.append(bbox)
                if sum(len(x) for x in buf_text) >= TARGET_CHUNK_CHARS:
                    _flush_pymupdf()

            _flush_pymupdf()

            if hasattr(page, "find_tables"):
                try:
                    n_drawings = len(page.get_drawings())
                except Exception:
                    n_drawings = 0
                if 2 <= n_drawings <= 800:
                    try:
                        found = page.find_tables()
                        for tbl in getattr(found, "tables", []) or []:
                            rows = tbl.extract() or []
                            clean_rows = [
                                [str(c or "").replace("\n", " ").replace("|", "\\|").strip() for c in r]
                                for r in rows
                                if r and any(str(c or "").strip() for c in r)
                            ]
                            if len(clean_rows) < 2:
                                continue
                            col_count = max(len(r) for r in clean_rows)
                            norm = [r + [""] * (col_count - len(r)) for r in clean_rows]
                            md = "\n".join([
                                "| " + " | ".join(norm[0]) + " |",
                                "| " + " | ".join(["---"] * col_count) + " |",
                                *["| " + " | ".join(r) + " |" for r in norm[1:]],
                            ])
                            tb = tbl.bbox
                            tbbox = [round(float(tb[0]), 2), round(float(tb[1]), 2), round(float(tb[2]), 2), round(float(tb[3]), 2)] if tb else []
                            tables.append({"markdown": md, "page_no": page_idx, "bbox": tbbox, "section": f"Page {page_idx}"})
                    except Exception:
                        pass

    return {
        "file_name": pdf_file.name,
        "title": title,
        "parser_mode": "pymupdf",
        "text_chunks": text_chunks,
        "parser_warnings": parser_warnings,
        "tables": tables,
        "figures": figures,
        "references": references[:150],
        "noise_blocks_dropped": 0,
        "summary_card": {
            "methodology": " ".join(method_parts)[:600],
            "benchmarks": " ".join(benchmark_parts)[:600],
            "key_findings": " ".join(finding_parts)[:600],
            "findings": " ".join(abstract_parts)[:700],
        },
    }


def _emit_ast_result(res: dict, *, requested_mode: str, hybrid_mode: str) -> None:
    log_event(
        "parser.ast_built",
        "ok",
        file=res["file_name"],
        requested_mode=requested_mode,
        actual_mode=res["actual_mode"],
        hybrid_mode=hybrid_mode,
        pages=res["pages"],
        odl_json_kb=res["odl_json_kb"],
        chunks=res["chunks"],
        chunks_with_bbox=res["chunks_with_bbox"],
        avg_chunk_chars=res["avg_chunk_chars"],
        tables=res["tables"],
        tables_with_bbox=res["tables_with_bbox"],
        figures=res["figures"],
        noise_dropped=res["noise_dropped"],
        sample_bbox=res["sample_bbox"],
        elapsed_ms=res["elapsed_ms"],
    )
    print(
        f"Saved AST ({res['actual_mode']}): {res['out_name']} "
        f"[{res['chunks']} chunks ({res['chunks_with_bbox']} bbox), {res['tables']} tables ({res['tables_with_bbox']} bbox), "
        f"{res['figures']} figures, noise_dropped={res['noise_dropped']}, avg {res['avg_chunk_chars']} chars]",
        flush=True,
    )


def _emit_parser_event(event_cb: Callable[[dict], None] | None, payload: dict) -> None:
    if event_cb is None:
        return
    try:
        event_cb(payload)
    except Exception:
        pass


def parse_pdfs(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
    hybrid_mode: str = "auto",
    verbose: bool = True,
    force: bool = False,
    deep_scientific: bool = False,
    event_cb: Callable[[dict], None] | None = None,
    preinspected: dict[str, tuple[dict[int, float], dict]] | None = None,
) -> list[Path]:
    """Parse one or more PDFs in a single JVM batch (or pure-Python PyMuPDF fallback) and save canonical AST JSONs."""
    ensure_dirs()
    resolved_mode = "hybrid" if deep_scientific else (mode or get_settings().parser_mode).lower().strip()
    use_pymupdf = resolved_mode == "pymupdf" and not deep_scientific
    _emit_parser_event(
        event_cb,
        {
            "type": "phase",
            "phase": "preflight",
            "ts_ms": round(time.time() * 1000, 1),
            "meta": {"file_count": len(pdf_paths), "mode": "hybrid_scientific" if deep_scientific else resolved_mode, "deep_scientific": deep_scientific},
        },
    )
    fallback_warnings: list[str] = []
    if not use_pymupdf:
        try:
            with timed_span("parser.check_java"):
                _check_runtime()
        except RuntimeError as exc:
            use_pymupdf = True
            warn_msg = f"Java unavailable ({exc}); fell back to pure-Python PyMuPDF parser."
            fallback_warnings.append(warn_msg)
            log_event("parser.java_missing_fallback", "pymupdf", error=str(exc), status="warn")
            print(f"[Parser] {warn_msg}", flush=True)

    staged: list[Path] = []
    heights_map: dict[str, dict[int, float]] = {}
    sha_map: dict[str, str] = {}
    pdf_stats: list[dict] = []
    ws_paths = get_workspace_paths()
    raw_pdfs_dir = ws_paths["raw_pdfs"]
    docling_cache_dir = ws_paths["docling_cache"]
    with timed_span("parser.stage_and_inspect", count=len(pdf_paths)) as meta:
        for raw in pdf_paths:
            src = Path(raw).resolve()
            if not src.exists():
                raise FileNotFoundError(src)
            dest = raw_pdfs_dir / src.name
            if src != dest:
                dest.write_bytes(src.read_bytes())
            staged.append(dest)
            if preinspected and dest.name in preinspected:
                heights, st_info = preinspected[dest.name]
            else:
                heights, st_info = _inspect_pdf(dest)
            heights_map[dest.name] = heights
            sha_map[dest.name] = _sha256_file(dest)
            pdf_stats.append(st_info)
        meta["pdfs"] = pdf_stats
        meta["total_pages"] = sum(x["pages"] for x in pdf_stats)

    if not staged:
        return []

    out_files: list[Path] = []
    pdfs_to_parse: list[Path] = []
    expected_parse_mode = "pymupdf" if use_pymupdf else ("hybrid_scientific" if deep_scientific else resolved_mode)
    delta_completed = 0

    for pdf_file in staged:
        cached_ast = docling_cache_dir / f"{pdf_file.stem}.json"
        if not force and cached_ast.exists():
            try:
                cached_data = json.loads(cached_ast.read_text(encoding="utf-8"))
                cached_sha = cached_data.get("source_sha256")
                cached_mode = cached_data.get("parse_mode") or cached_data.get("parser_mode")
                if cached_sha and cached_sha == sha_map[pdf_file.name] and cached_mode == expected_parse_mode:
                    print(f"[Delta] Reusing cached AST: {pdf_file.name}", flush=True)
                    log_event(
                        "parser.delta_reuse_ast",
                        "ok",
                        file=pdf_file.name,
                        parse_mode=cached_mode,
                        source_sha256=cached_sha[:12],
                    )
                    delta_completed += 1
                    _emit_parser_event(
                        event_cb,
                        {
                            "type": "paper_progress",
                            "phase": "delta_skip",
                            "paper_id": pdf_file.name,
                            "completed": delta_completed,
                            "total": len(staged),
                            "stats": {
                                "chunks": len(cached_data.get("text_chunks") or []),
                                "tables": len(cached_data.get("tables") or []),
                                "figures": len(cached_data.get("figures") or []),
                                "formulas": int(cached_data.get("formulas_count", 0)),
                            },
                        },
                    )
                    out_files.append(cached_ast)
                    continue
            except Exception:
                pass
        pdfs_to_parse.append(pdf_file)

    if not pdfs_to_parse:
        return out_files

    if use_pymupdf:
        _emit_parser_event(
            event_cb,
            {
                "type": "phase",
                "phase": "ast_build",
                "ts_ms": round(time.time() * 1000, 1),
                "meta": {"mode": "pymupdf", "pending": len(pdfs_to_parse)},
            },
        )
        for idx_done, pdf_file in enumerate(pdfs_to_parse, start=1):
            t_ast = time.perf_counter()
            ast_data = _apply_coverage_guard_and_links(_parse_with_pymupdf(pdf_file), pdf_file)
            if fallback_warnings:
                ast_data.setdefault("fallback_warnings", []).extend(fallback_warnings)
            ast_data["source_sha256"] = sha_map[pdf_file.name]
            ast_data["parse_mode"] = "pymupdf"
            out_file = docling_cache_dir / f"{pdf_file.stem}.json"
            out_file.write_text(json.dumps(ast_data, indent=2, ensure_ascii=False), encoding="utf-8")
            chunks = ast_data["text_chunks"]
            tables = ast_data["tables"]
            figs = ast_data["figures"]
            log_event(
                "parser.ast_built",
                "ok",
                file=pdf_file.name,
                requested_mode=resolved_mode,
                actual_mode="pymupdf",
                pages=len(heights_map[pdf_file.name]),
                chunks=len(chunks),
                tables=len(tables),
                figures=len(figs),
                elapsed_ms=round((time.perf_counter() - t_ast) * 1000, 1),
            )
            print(f"Saved AST (pymupdf): {out_file.name} [{len(chunks)} chunks, {len(tables)} tables, {len(figs)} figures]", flush=True)
            _emit_parser_event(
                event_cb,
                {
                    "type": "paper_progress",
                    "phase": "ast_build",
                    "paper_id": pdf_file.name,
                    "completed": idx_done,
                    "total": len(pdfs_to_parse),
                    "stats": {
                        "chunks": len(chunks),
                        "tables": len(tables),
                        "figures": len(figs),
                        "formulas": 0,
                    },
                },
            )
            out_files.append(out_file)
        return out_files

    with tempfile.TemporaryDirectory(prefix="litgraph_odl_") as tmp:
        tmp_dir = Path(tmp)
        _emit_parser_event(
            event_cb,
            {
                "type": "phase",
                "phase": "odl_parse",
                "ts_ms": round(time.time() * 1000, 1),
                "meta": {"mode": expected_parse_mode, "pending": len(pdfs_to_parse), "deep_scientific": deep_scientific},
            },
        )
        odl_done_count = 0
        odl_lock = threading.Lock()

        def _on_odl_file_ready(pid: str) -> None:
            nonlocal odl_done_count
            with odl_lock:
                odl_done_count += 1
                n_done = odl_done_count
            _emit_parser_event(
                event_cb,
                {
                    "type": "paper_progress",
                    "paper_id": pid,
                    "phase": "parsed",
                    "completed": n_done,
                    "total": len(pdfs_to_parse),
                    "stats": {},
                },
            )

        actual_mode = _run_opendataloader(
            pdfs_to_parse,
            tmp_dir,
            mode=resolved_mode,
            hybrid_mode=hybrid_mode,
            do_ocr=do_ocr,
            verbose=verbose,
            deep_scientific=deep_scientific,
            on_file_ready=_on_odl_file_ready,
        )

        jobs: list[tuple[str, str, dict[int, float], str, str, str]] = []
        for pdf_file in pdfs_to_parse:
            odl_json = tmp_dir / f"{pdf_file.stem}.json"
            if not odl_json.exists():
                raise FileNotFoundError(f"OpenDataLoader did not emit JSON for {pdf_file.name}")
            out_file = docling_cache_dir / f"{pdf_file.stem}.json"
            jobs.append((
                str(odl_json),
                str(pdf_file),
                heights_map[pdf_file.name],
                actual_mode,
                str(out_file),
                sha_map[pdf_file.name],
            ))

        _emit_parser_event(
            event_cb,
            {
                "type": "phase",
                "phase": "ast_build",
                "ts_ms": round(time.time() * 1000, 1),
                "meta": {"mode": actual_mode, "pending": len(jobs)},
            },
        )
        use_pool = len(pdfs_to_parse) >= 2 and os.getenv("LITGRAPH_AST_WORKERS", "").strip() != "1"
        results: list[dict] = []
        ast_done = 0

        def _record_ast(res: dict) -> None:
            nonlocal ast_done
            ast_done += 1
            _emit_ast_result(res, requested_mode=resolved_mode, hybrid_mode=hybrid_mode)
            _emit_parser_event(
                event_cb,
                {
                    "type": "paper_progress",
                    "phase": "ast_build",
                    "paper_id": res["file_name"],
                    "completed": ast_done,
                    "total": len(jobs),
                    "stats": {
                        "chunks": int(res.get("chunks", 0)),
                        "tables": int(res.get("tables", 0)),
                        "figures": int(res.get("figures", 0)),
                        "formulas": int(res.get("formulas", 0)),
                        "ocr_pages": len(res.get("ocr_pages") or []),
                        "unreadable_pages": list(res.get("unreadable_pages") or []),
                        "parser_warnings": list(res.get("parser_warnings") or []),
                    },
                },
            )
            results.append(res)
            out_files.append(Path(res["out_file"]))

        if use_pool:
            max_workers = min(4, max(1, (os.cpu_count() or 4) // 2), len(pdfs_to_parse))
            try:
                with concurrent.futures.ProcessPoolExecutor(
                    max_workers=max_workers,
                    initializer=_ast_worker_init,
                ) as pool:
                    fut_map = {pool.submit(_build_single_ast_worker, *job): job[1] for job in jobs}
                    for fut in concurrent.futures.as_completed(fut_map):
                        _record_ast(fut.result())
            except Exception as exc:
                log_event(
                    "parser.ast_pool_fallback",
                    "warn",
                    error=f"{type(exc).__name__}: {exc}"[:200],
                )
                done_names = {r["file_name"] for r in results}
                for job in jobs:
                    if Path(job[1]).name in done_names:
                        continue
                    _record_ast(_build_single_ast_worker(*job))
        else:
            for job in jobs:
                _record_ast(_build_single_ast_worker(*job))

    return out_files


def parse_pdf(pdf_path: str | Path, *, do_ocr: bool = False, mode: str | None = None, force: bool = False) -> Path:
    return parse_pdfs([pdf_path], do_ocr=do_ocr, mode=mode, force=force)[0]


def main() -> int:
    parser = argparse.ArgumentParser(description="Batch-parse PDFs with OpenDataLoader PDF")
    parser.add_argument("--pdf", action="append", dest="pdfs", help="Single PDF path (repeatable)")
    parser.add_argument("--pdfs", nargs="+", dest="pdf_list", help="Multiple PDF paths in one batch")
    parser.add_argument("--mode", choices=["hybrid", "local", "pymupdf"], default=None, help="Override parser mode")
    parser.add_argument("--hybrid-mode", choices=["auto", "full"], default="auto", help="Hybrid triage mode")
    parser.add_argument("--ocr", action="store_true", help="Force OCR in hybrid mode")
    parser.add_argument("--force", action="store_true", help="Bypass SHA-256 cached AST reuse")
    parser.add_argument("--quiet", action="store_true", help="Suppress OpenDataLoader verbose logs")
    parser.add_argument("--run-id", default=None, help="Correlation run_id for telemetry")
    args = parser.parse_args()

    if args.run_id:
        set_run_id(args.run_id)

    batch = [*(args.pdfs or []), *(args.pdf_list or [])]
    if not batch:
        parser.error("Provide at least one PDF via --pdf or --pdfs")

    try:
        parse_pdfs(
            batch,
            do_ocr=args.ocr,
            mode=args.mode,
            hybrid_mode=args.hybrid_mode,
            verbose=not args.quiet,
            force=args.force,
        )
        return 0
    except Exception as exc:
        log_event("parser.fatal", "error", error=f"{type(exc).__name__}: {exc}", status="error")
        print(f"Parse failed: {exc}", file=sys.stderr, flush=True)
        return 1
    finally:
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
                log_event("parser.cuda_empty_cache", "ok", include_hw=True)
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
