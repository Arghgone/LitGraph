"""Pure, domain-agnostic exporters: Comparison Matrix, BibTeX, and Citation Audit."""

from __future__ import annotations

import csv
import io
import json
import re
from pathlib import Path
from typing import Any

_YEAR_RE = re.compile(r"\b(19[89]\d|20[0-3]\d)\b")
_CITE_REF_RE = re.compile(r"\[([^\[\]]+?\.pdf),\s*(?:Page|p\.)\s*(\d+)\]", re.I)
_METRIC_RE = re.compile(r"\b\d+(?:\.\d+)?\s*%|\b(?:f1|accuracy|precision|recall|bleu|rouge|auc|mse|rmse|mae)\s*[:=]?\s*\d+(?:\.\d+)?", re.I)


def _load_asts(ast_dir: Path, paper_ids: list[str] | None = None) -> list[dict[str, Any]]:
    wanted = {Path(p).name.lower() for p in paper_ids} if paper_ids else None
    out: list[dict[str, Any]] = []
    if not ast_dir.exists():
        return out
    for fp in sorted(ast_dir.glob("*.json")):
        try:
            d = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        fname = str(d.get("file_name") or f"{fp.stem}.pdf")
        if wanted is not None and fname.lower() not in wanted and fp.stem.lower() not in {Path(p).stem.lower() for p in (paper_ids or [])}:
            continue
        d["_file_name"] = fname
        out.append(d)
    return out


def _clean_cell(text: str, *, max_len: int = 240) -> str:
    s = re.sub(r"\s+", " ", (text or "").replace("|", "/")).strip()
    if len(s) > max_len:
        s = s[: max_len - 3].rstrip() + "..."
    return s


def _extract_matrix_row(ast: dict[str, Any], columns: list[str]) -> dict[str, Any]:
    fname = ast["_file_name"]
    chunks = ast.get("text_chunks") or []
    summary = ast.get("summary_card") or {}
    tables = ast.get("tables") or []
    figures = ast.get("figures") or []
    refs = ast.get("references") or []
    formulas = int(ast.get("formulas_count", 0))

    first_chunk_txt = str(chunks[0].get("text") or "") if chunks else ""
    first_chunk_page = int(chunks[0].get("page_no") or 1) if chunks else 1

    metric_hits: list[str] = []
    for c in chunks:
        txt = str(c.get("text") or "")
        for m in _METRIC_RE.findall(txt):
            clean = m.strip()
            if clean and clean not in metric_hits:
                metric_hits.append(f"{clean} [{fname}, Page {int(c.get('page_no') or 1)}]")
            if len(metric_hits) >= 4:
                break
        if len(metric_hits) >= 4:
            break

    raw_map: dict[str, str] = {
        "paper_id": fname,
        "title": _clean_cell(str(ast.get("title") or Path(fname).stem), max_len=160),
        "overview": (
            f"{_clean_cell(str(summary.get('findings') or first_chunk_txt), max_len=200)} [{fname}, Page {first_chunk_page}]"
            if (summary.get("findings") or first_chunk_txt)
            else "N/A"
        ),
        "methodology": (
            f"{_clean_cell(str(summary.get('methodology') or ''), max_len=200)} [{fname}, Page 1]"
            if summary.get("methodology")
            else "N/A"
        ),
        "benchmarks": (
            f"{_clean_cell(str(summary.get('benchmarks') or ''), max_len=200)} [{fname}, Page 1]"
            if summary.get("benchmarks")
            else "N/A"
        ),
        "key_metrics": "; ".join(metric_hits) if metric_hits else "N/A",
        "key_findings": (
            f"{_clean_cell(str(summary.get('key_findings') or ''), max_len=200)} [{fname}, Page 1]"
            if summary.get("key_findings")
            else "N/A"
        ),
        "artifacts": f"chunks={len(chunks)}, tables={len(tables)}, figures={len(figures)}, formulas={formulas}, refs={len(refs)}",
        "parser_mode": str(ast.get("parse_mode") or ast.get("parser_mode") or "unknown"),
    }
    return {col: raw_map.get(col, "N/A") for col in columns}


def build_comparison_matrix(
    ast_dir: Path,
    paper_ids: list[str] | None = None,
    columns: list[str] | None = None,
    fmt: str = "markdown",
) -> dict[str, Any]:
    default_cols = ["paper_id", "title", "overview", "methodology", "key_metrics", "artifacts"]
    cols = [c.strip() for c in (columns or default_cols) if c and c.strip()] or default_cols
    asts = _load_asts(ast_dir, paper_ids)
    rows = [_extract_matrix_row(ast, cols) for ast in asts]
    out_fmt = (fmt or "markdown").strip().lower()

    if out_fmt == "json":
        return {"format": "json", "content": rows, "paper_count": len(rows), "columns": cols}

    if out_fmt == "csv":
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=cols)
        writer.writeheader()
        for r in rows:
            writer.writerow(r)
        return {"format": "csv", "content": buf.getvalue(), "paper_count": len(rows), "columns": cols}

    # Markdown table
    if not rows:
        return {"format": "markdown", "content": "_No indexed documents available for comparison._", "paper_count": 0, "columns": cols}
    header = "| " + " | ".join(cols) + " |"
    sep = "| " + " | ".join(["---"] * len(cols)) + " |"
    body = ["| " + " | ".join(str(r.get(c, "")) for c in cols) + " |" for r in rows]
    return {"format": "markdown", "content": "\n".join([header, sep, *body]), "paper_count": len(rows), "columns": cols}


def _infer_year(ast: dict[str, Any]) -> str:
    fname = ast["_file_name"]
    m = _YEAR_RE.search(fname)
    if m:
        return m.group(1)
    chunks = ast.get("text_chunks") or []
    for c in chunks[:2]:
        if int(c.get("page_no") or 1) == 1:
            m2 = _YEAR_RE.search(str(c.get("text") or ""))
            if m2:
                return m2.group(1)
    return ""


def _first_url(ast: dict[str, Any]) -> str:
    urls = ast.get("urls") or []
    for u in urls:
        if isinstance(u, str) and u.startswith(("http://", "https://")):
            return u
        if isinstance(u, dict):
            val = str(u.get("url") or u.get("uri") or "")
            if val.startswith(("http://", "https://")):
                return val
    return ""


def build_bibtex(ast_dir: Path, paper_ids: list[str] | None = None) -> str:
    asts = _load_asts(ast_dir, paper_ids)
    entries: list[str] = []
    for ast in asts:
        fname = ast["_file_name"]
        key = re.sub(r"[^a-zA-Z0-9_]+", "_", Path(fname).stem).strip("_") or "doc"
        title = str(ast.get("title") or Path(fname).stem).replace("{", "\\{").replace("}", "\\}").strip()
        year = _infer_year(ast)
        url = _first_url(ast)
        entry_type = "article" if year and len(ast.get("references") or []) >= 5 else "misc"
        lines = [f"@{entry_type}{{{key},", f"  title = {{{title}}},"]
        if year:
            lines.append(f"  year = {{{year}}},")
        if url:
            lines.append(f"  url = {{{url}}},")
        lines.append(f"  note = {{Local file: {fname}}}")
        lines.append("}")
        entries.append("\n".join(lines))
    return "\n\n".join(entries)


def build_citation_audit(
    query: str,
    answer: str,
    records: list[dict[str, Any]],
    fmt: str = "markdown",
) -> dict[str, Any]:
    cited_pairs: set[tuple[str, int]] = set()
    for m in _CITE_REF_RE.finditer(answer or ""):
        cited_pairs.add((m.group(1).strip().lower(), int(m.group(2))))

    rows: list[dict[str, Any]] = []
    for rec in records or []:
        pid = str(rec.get("paper_id") or "")
        pno = int(rec.get("page_no") or 1)
        is_cited = (pid.lower(), pno) in cited_pairs
        rr_score = rec.get("rerank_score")
        rows.append({
            "paper_id": pid,
            "page_no": pno,
            "cited_in_answer": is_cited,
            "rerank_score": round(float(rr_score), 4) if rr_score is not None else None,
            "score": round(float(rec.get("score") or 0.0), 4),
            "bbox": rec.get("bbox"),
            "snippet": _clean_cell(str(rec.get("text") or ""), max_len=200),
        })

    out_fmt = (fmt or "markdown").strip().lower()
    if out_fmt == "json":
        return {"format": "json", "query": query, "rows": rows, "cited_count": sum(1 for r in rows if r["cited_in_answer"])}

    lines = [
        f"### Citation Audit",
        f"**Query:** {query}",
        "",
        "| Paper | Page | Cited | Rerank | Score | BBox | Snippet |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for r in rows:
        bbox_s = json.dumps(r["bbox"]) if r["bbox"] else "—"
        rr_s = f"{r['rerank_score']:.4f}" if r["rerank_score"] is not None else "—"
        lines.append(
            f"| {r['paper_id']} | {r['page_no']} | {'yes' if r['cited_in_answer'] else 'no'} "
            f"| {rr_s} | {r['score']:.4f} | `{bbox_s}` | {r['snippet']} |"
        )
    return {"format": "markdown", "content": "\n".join(lines), "row_count": len(rows)}


def render_chat_pdf_bytes(
    title: str,
    workspace_name: str,
    messages: list[dict[str, Any]],
) -> bytes:
    """Render a Unicode & math-safe multi-page chat PDF via PyMuPDF Story + subset_fonts()."""
    import html
    from datetime import datetime

    import pymupdf

    ts = datetime.now().strftime("%Y-%m-%d %H:%M")
    safe_title = html.escape((title or "LitGraph Conversation").strip()[:120])
    safe_ws = html.escape((workspace_name or "default").strip())

    blocks: list[str] = [
        f"<h1>{safe_title}</h1>",
        f"<p class='meta'>Workspace: {safe_ws} &nbsp;|&nbsp; Exported: {html.escape(ts)}</p>",
        "<hr/>",
    ]
    for msg in messages:
        role = str(msg.get("role") or "assistant").strip().lower()
        label = "YOU" if role == "user" else "LITGRAPH"
        cls = "user" if role == "user" else "assistant"
        content = str(msg.get("content") or "").strip()
        if not content:
            continue
        escaped = html.escape(content).replace("\r\n", "\n").replace("\n", "<br/>")
        blocks.append(f"<div class='msg {cls}'><div class='role'>{label}</div><div class='body'>{escaped}</div></div>")

    css = """
    body { font-family: sans-serif; font-size: 9.8pt; color: #161622; line-height: 1.45; }
    h1 { font-size: 16pt; color: #0f0f20; margin: 0 0 4pt 0; }
    .meta { font-size: 8.5pt; color: #66667a; margin: 0 0 8pt 0; }
    hr { border: none; border-top: 0.6pt solid #c4c4d4; margin: 4pt 0 12pt 0; }
    .msg { margin: 0 0 12pt 0; padding-bottom: 8pt; border-bottom: 0.4pt solid #e2e2ec; }
    .role { font-size: 8pt; font-weight: bold; letter-spacing: 0.5pt; margin-bottom: 3pt; color: #3c3ca6; }
    .msg.user .role { color: #2b2b38; }
    .body { font-size: 9.8pt; }
    """
    full_html = f"<html><head><style>{css}</style></head><body>{''.join(blocks)}</body></html>"

    mediabox = pymupdf.paper_rect("a4")
    where = mediabox + (44, 44, -44, -44)
    story = pymupdf.Story(html=full_html)
    writer = pymupdf.DocumentWriter
    buf = io.BytesIO()
    with writer(buf) as w:
        more = 1
        while more:
            dev = w.begin_page(mediabox)
            more, _ = story.place(where)
            story.draw(dev)
            w.end_page()

    # Re-open to stamp page numbers and subset embedded fonts cleanly
    doc = pymupdf.open(stream=buf.getvalue(), filetype="pdf")
    total = len(doc)
    for i in range(total):
        doc[i].insert_text(
            (44, mediabox.height - 24),
            f"Page {i + 1} of {total}  ·  LitGraph",
            fontsize=8,
            color=(0.45, 0.45, 0.55),
        )
    try:
        doc.subset_fonts()
    except Exception:
        pass
    out_bytes = doc.tobytes(garbage=3, deflate=True)
    doc.close()
    return out_bytes
