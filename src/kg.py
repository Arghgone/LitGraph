"""Domain-agnostic, 100% offline Knowledge Graph extraction (real YAKE KeywordExtractor + Schwartz-Hearst aliases + strict citations)."""

from __future__ import annotations

import re
from typing import Any

import yake

ARXIV_ID_RE = re.compile(r"\b(\d{4}\.\d{4,5})(?:v\d+)?\b")
DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\]\)]+)", re.I)

_ROMAN_RE = re.compile(r"^[IVXLCDM]+$")
_ABBR_PAREN_RE = re.compile(r"\(([A-Za-z][A-Za-z0-9\-/]{1,11})\)")
_AUTHOR_YEAR_RE = re.compile(
    r"\b([A-Z][a-zA-Z\-']{2,24})(?:\s+et\s+al\.?|\s+(?:and|&)\s+[A-Z][a-zA-Z\-']{2,24})?,?\s*\(?((?:19|20)\d{2}[a-z]?)\)?"
)

_STOPWORD_CACHE: set[str] | None = None


def _get_yake_stopwords() -> set[str]:
    """Return YAKE's bundled English stopword set (zero hardcoded wordlists)."""
    global _STOPWORD_CACHE
    if _STOPWORD_CACHE is None:
        ext = yake.KeywordExtractor(lan="en")
        _STOPWORD_CACHE = {str(w).lower() for w in (getattr(ext, "stopword_set", None) or ())}
    return _STOPWORD_CACHE


def _norm_key(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()
    return re.sub(r"\s+", " ", s)


def _is_valid_acronym(token: str) -> bool:
    t = (token or "").strip()
    if not (2 <= len(t) <= 10):
        return False
    if t.isdigit() or _ROMAN_RE.match(t):
        return False
    upper_cnt = sum(1 for c in t if c.isupper())
    alpha_cnt = sum(1 for c in t if c.isalpha())
    if alpha_cnt < 2 or upper_cnt < 2:
        return False
    if t.lower() in _get_yake_stopwords():
        return False
    return True


def _schwartz_hearst_match(short_form: str, preceding_text: str) -> str | None:
    """Find the shortest valid long-form phrase ending at `preceding_text` matching `short_form`."""
    sf = re.sub(r"[^A-Za-z0-9]", "", short_form).lower()
    if len(sf) < 2:
        return None
    stopwords = _get_yake_stopwords()
    tail = re.split(r"[.;:!?,\(\)\[\]]", preceding_text)[-1].strip()
    words = [w for w in re.findall(r"[A-Za-z0-9][A-Za-z0-9\-']*", tail) if w]
    if not words:
        return None

    max_words = min(len(words), min(len(sf) + 4, 9))
    cand_words = words[-max_words:]

    best: str | None = None
    for start in range(len(cand_words) - 1, -1, -1):
        span = cand_words[start:]
        if not span:
            continue
        first_word = span[0].lower()
        if first_word in stopwords or first_word[0] != sf[0]:
            continue
        if len(span) == 1 and _norm_key(span[0]) == _norm_key(short_form):
            continue
        lf_str = " ".join(span).lower()
        s_idx = len(sf) - 1
        l_idx = len(lf_str) - 1
        while s_idx >= 0 and l_idx >= 0:
            ch = sf[s_idx]
            if lf_str[l_idx] == ch:
                if s_idx == 0:
                    if l_idx == 0:
                        s_idx -= 1
                        break
                else:
                    s_idx -= 1
            l_idx -= 1
        if s_idx < 0:
            subwords = re.findall(r"[A-Za-z0-9]+", " ".join(span))
            content_words = [w for w in subwords if w.lower() not in stopwords]
            if len(content_words) >= max(1, len(sf) // 2):
                best = " ".join(span).strip(" -'")
                break
    return best


def extract_abbreviations(texts: list[str]) -> dict[str, dict[str, Any]]:
    """Extract canonical long-form <-> acronym pairs across any domain."""
    found: dict[str, dict[str, Any]] = {}
    full_blob = "\n".join(texts)

    for txt in texts:
        for m in _ABBR_PAREN_RE.finditer(txt):
            abbr = m.group(1).strip()
            if not _is_valid_acronym(abbr):
                continue
            prefix = txt[max(0, m.start() - 140) : m.start()]
            long_form = _schwartz_hearst_match(abbr, prefix)
            if not long_form:
                continue
            cnorm = _norm_key(long_form)
            anorm = _norm_key(abbr)
            if not cnorm or len(cnorm) < 4 or cnorm == anorm:
                continue
            entry = found.get(cnorm)
            if entry is None:
                found[cnorm] = {"name": long_form, "aliases": {abbr}, "count": 0}
            else:
                entry["aliases"].add(abbr)

    low_blob = full_blob.lower()
    for cnorm, entry in found.items():
        cnt = len(re.findall(rf"(?<![a-z0-9]){re.escape(cnorm)}(?![a-z0-9])", low_blob))
        for al in entry["aliases"]:
            cnt += len(re.findall(rf"(?<![A-Za-z0-9]){re.escape(al)}(?![A-Za-z0-9])", full_blob))
        entry["count"] = max(1, cnt)
    return found


def extract_concepts(data: dict, max_concepts: int = 24) -> list[dict[str, Any]]:
    """Domain-agnostic Schwartz-Hearst alias + real YAKE keyphrase extractor."""
    title = str(data.get("title") or "").strip()
    chunks = data.get("text_chunks") or []
    tables = data.get("tables") or []

    doc_segments: list[str] = []
    if title:
        doc_segments.append(title)
    for c in chunks:
        t = str(c.get("text") or "").strip()
        if t:
            doc_segments.append(t)
    for tb in tables:
        cap = str(tb.get("caption") or "").strip()
        if cap:
            doc_segments.append(cap)

    if not doc_segments:
        return []

    abbrevs = extract_abbreviations(doc_segments)

    concepts: list[dict[str, Any]] = []
    seen_norms: set[str] = set()
    covered_aliases: set[str] = set()

    for cnorm, info in sorted(abbrevs.items(), key=lambda kv: (-kv[1]["count"], kv[0])):
        if len(concepts) >= max_concepts:
            break
        aliases = sorted(info["aliases"])
        concepts.append(
            {
                "norm": cnorm,
                "kind": "entity",
                "name": info["name"],
                "count": int(info["count"]),
                "aliases": aliases,
            }
        )
        seen_norms.add(cnorm)
        for al in aliases:
            covered_aliases.add(_norm_key(al))

    full_text = "\n\n".join(doc_segments)
    low_blob = full_text.lower()
    extractor = yake.KeywordExtractor(
        lan="en",
        n=3,
        dedupLim=0.7,
        dedupFunc="seqm",
        top=max(10, max_concepts * 2),
    )
    for phrase, _score in extractor.extract_keywords(full_text):
        if len(concepts) >= max_concepts:
            break
        name = str(phrase or "").strip()
        norm_p = _norm_key(name)
        if not norm_p or len(norm_p) < 3 or norm_p in seen_norms or norm_p in covered_aliases:
            continue
        cnt = len(re.findall(rf"(?<![a-z0-9]){re.escape(norm_p)}(?![a-z0-9])", low_blob))
        concepts.append(
            {
                "norm": norm_p,
                "kind": "concept",
                "name": name,
                "count": max(1, cnt),
                "aliases": [],
            }
        )
        seen_norms.add(norm_p)

    return concepts


def extract_citations(data: dict, max_refs: int = 80) -> list[dict[str, Any]]:
    """Extract normalized bibliographic citations (DOI, arXiv ID, author-year) from AST references or tail chunks."""
    raw_refs: list[str] = []
    for r in data.get("references") or []:
        if isinstance(r, str) and r.strip():
            raw_refs.append(r.strip())
        elif isinstance(r, dict):
            txt = str(r.get("raw") or r.get("text") or r.get("title") or "").strip()
            if txt:
                raw_refs.append(txt)

    if not raw_refs:
        for c in data.get("text_chunks") or []:
            sec = str(c.get("section") or "").lower()
            if "reference" in sec or "bibliograph" in sec:
                for ln in str(c.get("text") or "").splitlines():
                    ln = ln.strip()
                    if len(ln) >= 20:
                        raw_refs.append(ln)

    citations: list[dict[str, Any]] = []
    seen_keys: set[str] = set()
    for ref in raw_refs:
        if len(citations) >= max_refs:
            break
        m_doi = DOI_RE.search(ref)
        m_arx = ARXIV_ID_RE.search(ref)
        m_ay = _AUTHOR_YEAR_RE.search(ref)

        doi = m_doi.group(1).rstrip(".,;)") if m_doi else ""
        arxiv_id = m_arx.group(1) if m_arx else ""
        surname = m_ay.group(1) if m_ay else ""
        year = m_ay.group(2)[:4] if m_ay else ""

        if doi:
            key = f"doi:{doi.lower()}"
            label = f"{surname} ({year})" if (surname and year) else doi
        elif arxiv_id:
            key = f"arxiv:{arxiv_id}"
            label = f"{surname} ({year}) arXiv:{arxiv_id}" if (surname and year) else f"arXiv:{arxiv_id}"
        elif surname and year:
            key = f"ay:{surname.lower()}:{year}"
            label = f"{surname} ({year})"
        else:
            continue

        if key in seen_keys:
            continue
        seen_keys.add(key)
        citations.append(
            {
                "key": key,
                "label": label[:120],
                "surname": surname,
                "year": year,
                "doi": doi,
                "arxiv_id": arxiv_id,
                "raw": ref[:260],
            }
        )
    return citations


def detect_internal_paper_citations(
    source_id: str,
    data: dict,
    citations: list[dict[str, Any]],
    catalog: list[dict[str, Any]],
) -> list[dict[str, str]]:
    """Detect high-precision internal citation edges between papers inside the same workspace."""
    if not catalog or len(catalog) < 2:
        return []

    stopwords = _get_yake_stopwords()
    ref_dois = {str(c.get("doi") or "").lower() for c in citations if c.get("doi")}
    ref_arxivs = {str(c.get("arxiv_id") or "") for c in citations if c.get("arxiv_id")}
    ref_blob = "\n".join(str(c.get("raw") or c.get("label") or "") for c in citations).lower()
    if not ref_blob:
        ref_chunks = [
            str(c.get("text") or "")
            for c in (data.get("text_chunks") or [])
            if "reference" in str(c.get("section") or "").lower()
        ]
        ref_blob = "\n".join(ref_chunks).lower()

    edges: list[dict[str, str]] = []
    seen_targets: set[str] = set()
    for target in catalog:
        tid = str(target.get("paper_id") or "")
        if not tid or tid == source_id or tid in seen_targets:
            continue

        via = ""
        t_doi = str(target.get("doi") or "").strip().lower()
        m_arx = ARXIV_ID_RE.search(tid)
        t_arx = m_arx.group(1) if m_arx else ""

        if t_doi and (t_doi in ref_dois or t_doi in ref_blob):
            via = f"doi:{t_doi}"
        elif t_arx and (t_arx in ref_arxivs or t_arx in ref_blob):
            via = f"arxiv:{t_arx}"
        else:
            t_title = str(target.get("title") or "").strip()
            t_tokens = [
                w for w in re.findall(r"[a-z0-9]{4,}", t_title.lower())
                if w not in stopwords
            ]
            uniq_t = list(dict.fromkeys(t_tokens))
            if len(uniq_t) >= 5 and ref_blob:
                hits = sum(1 for w in uniq_t if re.search(rf"(?<![a-z0-9]){re.escape(w)}(?![a-z0-9])", ref_blob))
                if hits / len(uniq_t) >= 0.80:
                    via = "title_match"

        if via:
            seen_targets.add(tid)
            edges.append({"source_id": source_id, "target_id": tid, "via": via})

    return edges
