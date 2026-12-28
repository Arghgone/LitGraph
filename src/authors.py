"""PDF author extraction (metadata first, verified Page-1 LLM fallback) & one-time backfill."""
from __future__ import annotations

import json
import re
from pathlib import Path

_FOOTNOTE_RE = re.compile(r"[*†‡§¶¹²³⁴⁵⁶⁷⁸⁹⁰^]+")
_WS_RE = re.compile(r"\s+")
_ARXIV_STAMP_RE = re.compile(
    r"\barxiv\s*:\s*\d{4}\.\d{4,5}(?:v\d+)?(?:\s*\[[^\]]+\])?(?:\s+\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})?",
    re.I,
)
_EMAIL_RE = re.compile(r"\S+@\S+\.\S+")
_JUNK_META_RE = re.compile(
    r"\b(?:anonymous|unknown|microsoft|adobe|latex|pdflatex|xelatex|lualatex|arxiv|user|author|admin|owner|default)\b|https?://|www\.|@",
    re.I,
)


def _readable_filename_stem(file_name: str) -> str:
    stem = Path(file_name or "").stem
    stem = re.sub(r"[_]+", " ", stem)
    return _WS_RE.sub(" ", stem).strip() or "Untitled Paper"


def sanitize_paper_title(title: str, file_name: str = "") -> str:
    """Clean OCR/author/arXiv debris and dangling brackets from a paper title."""
    s = (title or "").replace("\u00a0", " ")
    s = _ARXIV_STAMP_RE.sub(" ", s)
    s = _EMAIL_RE.sub(" ", s)
    s = _FOOTNOTE_RE.sub("", s)
    s = _WS_RE.sub(" ", s).strip(" \t\r\n,;:-–—|")

    # Drop obvious trailing standalone file extension
    s = re.sub(r"\.pdf$", "", s, flags=re.I).strip()

    # Cap overly long OCR titles cleanly at a sentence or word boundary
    max_len = 180
    if len(s) > max_len:
        cut = s[:max_len]
        for sep in (". ", "; ", " — ", " - "):
            pos = cut.find(sep)
            if pos >= 40:
                cut = cut[:pos]
                break
        else:
            sp = cut.rfind(" ")
            if sp >= 40:
                cut = cut[:sp]
        s = cut.strip(" ,;:-–—|")

    # Strip dangling unmatched opening parens/brackets at the end (e.g. "Title ... (")
    while s.endswith(("(", "[", "{")):
        s = s[:-1].rstrip(" ,;:-–—|")
    if s.count("(") > s.count(")"):
        pos = s.rfind("(")
        if pos >= 12:
            s = s[:pos].rstrip(" ,;:-–—|")
    if s.count("[") > s.count("]"):
        pos = s.rfind("[")
        if pos >= 12:
            s = s[:pos].rstrip(" ,;:-–—|")

    s = _WS_RE.sub(" ", s).strip(" ,;:-–—|")
    if len(s) < 3 or sum(c.isalpha() for c in s) < 2:
        return _readable_filename_stem(file_name)
    return s
_EXTRACT_AUTHORS_PROMPT = (
    "Extract ONLY the paper author full names from this Page 1 text. "
    "Return ONLY a JSON array of strings, e.g. [\"Alice Smith\", \"Bob Jones\"]. "
    "Do not include affiliations, emails, institutions, or titles. If unsure, return []."
)


def _norm_cmp(text: str) -> str:
    cleaned = _FOOTNOTE_RE.sub(" ", text or "")
    cleaned = cleaned.replace("\u00a0", " ")
    return _WS_RE.sub(" ", cleaned).strip().lower()


def _clean_meta_authors(raw: str) -> list[str]:
    if not raw or not raw.strip():
        return []
    out: list[str] = []
    seen: set[str] = set()
    for part in raw.split(";"):
        name = _WS_RE.sub(" ", _FOOTNOTE_RE.sub("", part)).strip(" ,;.")
        if len(name) < 3 or len(name) > 80:
            continue
        if _JUNK_META_RE.search(name):
            continue
        if sum(c.isalpha() for c in name) < 3:
            continue
        key = name.lower()
        if key not in seen:
            seen.add(key)
            out.append(name)
    return out


def _ask_authors(client, model: str, page1_text: str) -> list[str]:
    if hasattr(client, "with_options"):
        client = client.with_options(max_retries=0)
    res = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": _EXTRACT_AUTHORS_PROMPT},
            {"role": "user", "content": page1_text[:2500]},
        ],
        max_tokens=200,
        temperature=0.0,
        timeout=8,
    )
    raw = (res.choices[0].message.content or "").strip()
    m = re.search(r"\[[\s\S]*\]", raw)
    if not m:
        return []
    parsed = json.loads(m.group(0))
    if not isinstance(parsed, list):
        return []
    return [str(x).strip() for x in parsed if isinstance(x, str) and str(x).strip()]


def verify_authors_on_page1(candidates: list[str], page1_text: str) -> list[str]:
    """Keep a candidate name ONLY if it appears verbatim on Page 1 (ignoring case, spaces, footnotes)."""
    norm_p1 = _norm_cmp(page1_text)
    if not norm_p1:
        return []
    verified: list[str] = []
    seen: set[str] = set()
    for raw in candidates:
        name = _WS_RE.sub(" ", _FOOTNOTE_RE.sub("", str(raw or ""))).strip(" ,;.")
        if len(name) < 3 or len(name) > 80:
            continue
        if sum(c.isalpha() for c in name) < 2:
            continue
        norm_name = _norm_cmp(name)
        if not norm_name or norm_name not in norm_p1:
            continue
        if norm_name not in seen:
            seen.add(norm_name)
            verified.append(name)
    return verified


_INST_LABEL_RE = re.compile(
    r"^\s*(?:prepared|issued|audited|submitted|report|published|conducted|authored)\s+by\s*[:\-–—]\s*(.+)$",
    re.I,
)
_INST_KEYWORD_RE = re.compile(
    r"\b(?:authority|commission|department|ministry|agency|board|bureau|institute|office|committee|council|auditor|auditors|directorate|division|foundation|association|regulator|inspectorate)\b",
    re.I,
)


def _extract_institutional_authors(page1_text: str) -> list[str]:
    """Fallback for regulatory/government/audit PDFs: capture issuing organization from Page 1."""
    if not page1_text or not page1_text.strip():
        return []
    lines = [ln.strip() for ln in page1_text.splitlines() if ln.strip()]
    out: list[str] = []
    seen: set[str] = set()

    def _add(raw: str) -> None:
        cleaned = _WS_RE.sub(" ", _FOOTNOTE_RE.sub("", raw)).strip(" ,;.:-–—|")
        cleaned = _EMAIL_RE.sub("", cleaned).strip(" ,;.:-–—|")
        if len(cleaned) < 4 or len(cleaned) > 90:
            return
        if sum(c.isalpha() for c in cleaned) < 4:
            return
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            out.append(cleaned)

    for ln in lines[:40]:
        m = _INST_LABEL_RE.match(ln)
        if m:
            for part in re.split(r"\s*(?:;|,(?=\s*(?:the\s+)?[A-Z]))\s*", m.group(1)):
                _add(part)
            if out:
                return out[:3]

    for ln in lines[:18]:
        if _EMAIL_RE.search(ln) or "http" in ln.lower() or len(ln) > 90:
            continue
        if _INST_KEYWORD_RE.search(ln) and not ln.endswith("."):
            _add(ln)
            if len(out) >= 2:
                break
    return out[:2]


def extract_authors_from_pdf(
    pdf_path: Path,
    *,
    client=None,
    model: str = "",
) -> list[str]:
    """Extract authors from PDF metadata (split on ';'), falling back to verified Page-1 LLM or institutional extraction."""
    if not pdf_path.exists():
        return []
    import pymupdf

    try:
        with pymupdf.open(str(pdf_path)) as doc:
            meta_author = str((doc.metadata or {}).get("author") or "")
            meta_list = _clean_meta_authors(meta_author)
            if meta_list:
                return meta_list
            if len(doc) == 0:
                return []
            page1_text = doc[0].get_text() or ""
    except Exception:
        return []

    if not page1_text.strip():
        return []
    if client is not None and model:
        try:
            candidates = _ask_authors(client, model, page1_text)
            verified = verify_authors_on_page1(candidates, page1_text)
            if verified:
                return verified
        except Exception:
            pass
    return _extract_institutional_authors(page1_text)


def backfill_authors(
    backend,
    raw_pdfs_dir: Path,
    *,
    client=None,
    model: str = "",
) -> int:
    """One-time backfill updating ONLY documents.authors_json for already-indexed papers (no re-chunk/re-embed)."""
    if not hasattr(backend, "_connect") or not hasattr(backend, "update_document_authors"):
        return 0
    with backend._connect() as conn:
        rows = conn.execute(
            "SELECT filename, authors_json FROM documents WHERE authors_json IS NULL OR authors_json IN ('', '[]')"
        ).fetchall()
    updated = 0
    for r in rows:
        fname = str(r["filename"])
        pdf_path = raw_pdfs_dir / fname
        if not pdf_path.exists():
            continue
        authors = extract_authors_from_pdf(pdf_path, client=client, model=model)
        if authors:
            backend.update_document_authors(fname, authors)
            updated += 1
    return updated
