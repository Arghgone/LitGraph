"""Hardware-adaptive batch PDF parser powered by OpenDataLoader PDF (instrumented)."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path

import pymupdf

from src.config import get_settings
from src.paths import DOCLING_CACHE, RAW_PDFS, ensure_dirs
from src.telemetry import log_event, set_run_id, timed_span

TARGET_CHUNK_CHARS = 850
MAX_CHUNK_CHARS = 1400
MIN_CHUNK_CHARS = 120

REF_SECTION_RE = re.compile(r"^\s*(\d+\.?\s*)?(bibliographical\s+)?(references|bibliography|works cited)\b", re.I)
ABSTRACT_RE = re.compile(r"\babstract\b", re.I)
FIGURE_CAPTION_RE = re.compile(r"^\s*(?:figure|fig\.?)\s+\d+\s*[:.\-–]", re.I)
TABLE_CAPTION_RE = re.compile(r"^\s*table\s+(?:\d+|[ivxlc]+)\s*[:.\-–]", re.I)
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
        if ntype in {"header", "footer"}:
            continue
        if ntype in GRAPHIC_TYPES:
            yield node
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
        if _is_plot_noise(part):
            continue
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
            if md:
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

        text = _extract_text(elem)
        if not text:
            continue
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
        if buf and current_len + len(text) + 1 > MAX_CHUNK_CHARS:
            _flush_buffer(buf, ast_data["text_chunks"], force=True)

        buf.append({"text": text, "page_no": page_no, "bbox": bbox, "section": current_section})

        if sum(len(item["text"]) for item in buf) >= TARGET_CHUNK_CHARS:
            _flush_buffer(buf, ast_data["text_chunks"], force=True)

    _flush_buffer(buf, ast_data["text_chunks"], force=True)

    if not title_captured and ast_data["text_chunks"]:
        first_line = ast_data["text_chunks"][0]["text"].splitlines()[0][:180].strip()
        if len(first_line) >= 12:
            ast_data["title"] = first_line

    overview = " ".join(abstract_parts) or " ".join(c["text"] for c in ast_data["text_chunks"][:2])
    ast_data["summary_card"] = {
        "findings": overview[:800],
        "methodology": " ".join(method_parts)[:750],
        "benchmarks": " ".join(benchmark_parts)[:700],
        "key_findings": (" ".join(finding_parts)[:750]) if finding_parts else "",
    }
    ast_data["noise_blocks_dropped"] = noise_dropped
    return ast_data


def _run_opendataloader(
    pdf_files: list[Path],
    output_dir: Path,
    *,
    mode: str,
    hybrid_mode: str,
    do_ocr: bool,
    verbose: bool,
) -> str:
    with timed_span("parser.import_odl"):
        import opendataloader_pdf

    input_paths = [str(p) for p in pdf_files]
    quiet = not verbose

    if mode == "hybrid" and hasattr(opendataloader_pdf, "HybridServer"):
        from src.hybrid_manager import get_warm_hybrid_url, touch_hybrid_server

        warm_url = get_warm_hybrid_url(do_ocr=do_ocr)
        if warm_url:
            print(f"[Parser] Reusing warm HybridServer at {warm_url} (0s boot). Converting {len(pdf_files)} PDF(s)...", flush=True)
            with timed_span(
                "parser.odl_convert",
                include_hw=True,
                mode="hybrid",
                hybrid_mode=hybrid_mode,
                file_count=len(pdf_files),
                warm_reuse=True,
            ):
                opendataloader_pdf.convert(
                    input_path=input_paths,
                    output_dir=str(output_dir),
                    format="json",
                    hybrid="docling-fast",
                    hybrid_mode=hybrid_mode,
                    hybrid_url=warm_url,
                    hybrid_fallback=True,
                    image_output="off",
                    reading_order="xycut",
                    quiet=quiet,
                )
            touch_hybrid_server()
            return "hybrid"

        offline_cached = _enable_offline_hf_if_cached()
        server_args = ["--device", "auto", "--force-ocr" if do_ocr else "--no-ocr"]
        server_obj = None
        try:
            print(
                f"[Parser] Starting OpenDataLoader HybridServer (args={' '.join(server_args)}, "
                f"hybrid_mode={hybrid_mode}, offline_hf={offline_cached}, quiet={quiet})...",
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
                mode="hybrid",
                hybrid_mode=hybrid_mode,
                file_count=len(pdf_files),
            ):
                opendataloader_pdf.convert(
                    input_path=input_paths,
                    output_dir=str(output_dir),
                    format="json",
                    hybrid="docling-fast",
                    hybrid_mode=hybrid_mode,
                    hybrid_url=server.url,
                    hybrid_fallback=True,
                    image_output="off",
                    reading_order="xycut",
                    quiet=quiet,
                )
            return "hybrid"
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

    print(
        f"[Parser] Running OpenDataLoader Local (Java XY-Cut++) on {len(pdf_files)} PDF(s) (quiet={quiet})...",
        flush=True,
    )
    with timed_span("parser.odl_convert", include_hw=True, mode="local", file_count=len(pdf_files)):
        opendataloader_pdf.convert(
            input_path=input_paths,
            output_dir=str(output_dir),
            format="json",
            table_method="cluster",
            image_output="off",
            reading_order="xycut",
            quiet=quiet,
        )
    return "local"


def parse_pdfs(
    pdf_paths: list[str | Path],
    *,
    do_ocr: bool = False,
    mode: str | None = None,
    hybrid_mode: str = "auto",
    verbose: bool = True,
) -> list[Path]:
    """Parse one or more PDFs in a single JVM batch and save canonical AST JSONs."""
    ensure_dirs()
    with timed_span("parser.check_java"):
        _check_runtime()

    staged: list[Path] = []
    heights_map: dict[str, dict[int, float]] = {}
    pdf_stats: list[dict] = []
    with timed_span("parser.stage_and_inspect", count=len(pdf_paths)) as meta:
        for raw in pdf_paths:
            src = Path(raw).resolve()
            if not src.exists():
                raise FileNotFoundError(src)
            dest = RAW_PDFS / src.name
            if src != dest:
                dest.write_bytes(src.read_bytes())
            staged.append(dest)
            heights, st_info = _inspect_pdf(dest)
            heights_map[dest.name] = heights
            pdf_stats.append(st_info)
        meta["pdfs"] = pdf_stats
        meta["total_pages"] = sum(x["pages"] for x in pdf_stats)

    if not staged:
        return []

    resolved_mode = (mode or get_settings().parser_mode).lower().strip()
    out_files: list[Path] = []

    with tempfile.TemporaryDirectory(prefix="litgraph_odl_") as tmp:
        tmp_dir = Path(tmp)
        actual_mode = _run_opendataloader(
            staged,
            tmp_dir,
            mode=resolved_mode,
            hybrid_mode=hybrid_mode,
            do_ocr=do_ocr,
            verbose=verbose,
        )

        for pdf_file in staged:
            odl_json = tmp_dir / f"{pdf_file.stem}.json"
            if not odl_json.exists():
                raise FileNotFoundError(f"OpenDataLoader did not emit JSON for {pdf_file.name}")

            t_ast = time.perf_counter()
            raw_size_kb = round(odl_json.stat().st_size / 1024, 1)
            odl_doc = json.loads(odl_json.read_text(encoding="utf-8"))
            ast_data = _build_ast(odl_doc, pdf_file, heights_map[pdf_file.name], parser_mode=actual_mode)

            out_file = DOCLING_CACHE / f"{pdf_file.stem}.json"
            out_file.write_text(json.dumps(ast_data, indent=2, ensure_ascii=False), encoding="utf-8")

            chunks = ast_data["text_chunks"]
            tables = ast_data["tables"]
            figs = ast_data["figures"]
            c_bbox = sum(1 for c in chunks if isinstance(c.get("bbox"), list) and len(c["bbox"]) == 4)
            t_bbox = sum(1 for t in tables if isinstance(t.get("bbox"), list) and len(t["bbox"]) == 4)
            avg_len = round(sum(len(c["text"]) for c in chunks) / max(len(chunks), 1), 1)
            pages = len(heights_map[pdf_file.name])

            log_event(
                "parser.ast_built",
                "ok",
                file=pdf_file.name,
                requested_mode=resolved_mode,
                actual_mode=actual_mode,
                hybrid_mode=hybrid_mode,
                pages=pages,
                odl_json_kb=raw_size_kb,
                chunks=len(chunks),
                chunks_with_bbox=c_bbox,
                avg_chunk_chars=avg_len,
                tables=len(tables),
                tables_with_bbox=t_bbox,
                figures=len(figs),
                noise_dropped=ast_data.get("noise_blocks_dropped", 0),
                sample_bbox=next((c["bbox"] for c in chunks if c.get("bbox")), None),
                elapsed_ms=round((time.perf_counter() - t_ast) * 1000, 1),
            )
            print(
                f"Saved AST ({actual_mode}): {out_file.name} "
                f"[{len(chunks)} chunks ({c_bbox} bbox), {len(tables)} tables ({t_bbox} bbox), "
                f"{len(figs)} figures, noise_dropped={ast_data.get('noise_blocks_dropped', 0)}, avg {avg_len} chars]",
                flush=True,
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
    parser.add_argument("--hybrid-mode", choices=["auto", "full"], default="auto", help="Hybrid triage mode")
    parser.add_argument("--ocr", action="store_true", help="Force OCR in hybrid mode")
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
