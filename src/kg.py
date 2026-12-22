"""Deterministic cross-paper knowledge graph extraction (concepts, citations, internal links)."""

from __future__ import annotations

import re
from collections import Counter
from typing import Any

from src.graph import STOPWORDS, tokenize

# Generalized linguistic patterns for datasets/benchmarks, metrics, and technical acronyms
DATASET_PHRASE_RE = re.compile(
    r"\b([A-Z][A-Za-z0-9\-]*(?:\s+[A-Z0-9][A-Za-z0-9\-]*){0,3})\s+"
    r"(?:dataset|datasets|corpus|corpora|benchmark|benchmarks|treebank)\b"
)
METRIC_PATTERNS = [
    ("IoU", re.compile(r"\b(?:overall\s+)?IoU\b|intersection[- ]over[- ]union", re.I)),
    ("F1", re.compile(r"\bF1[- ]?(?:score|measure)?\b")),
    ("BLEU", re.compile(r"\bBLEU\b")),
    ("ROUGE", re.compile(r"\bROUGE(?:-[12L])?\b")),
    ("V-Measure", re.compile(r"\bV-Measure\b", re.I)),
    ("Many-to-One", re.compile(r"\bMany-to-One\b|\bM-1\b")),
    ("Average Precision", re.compile(r"\bAverage Precision\b")),
    ("Fleiss Kappa", re.compile(r"\bFleiss['’]?\s*Kappa\b", re.I)),
    ("Accuracy", re.compile(r"\b(?:Simple|Directed Dependency|Classification)\s+Accuracy\b", re.I)),
    ("Perplexity", re.compile(r"\bperplexity\b", re.I)),
    ("Precision@Threshold", re.compile(r"\bprecision@[\d.a-z]+\b", re.I)),
    ("Cross-Validation", re.compile(r"\b\d+-fold\s+cross[- ]validation\b", re.I)),
    ("Marginal Likelihood", re.compile(r"\bmarginal\s+(?:data\s+)?likelihood\b", re.I)),
]
METHOD_PATTERNS = [
    ("word2vec", re.compile(r"\bword2vec\b", re.I)),
    ("fastText", re.compile(r"\bfastText\b", re.I)),
    ("skip-gram", re.compile(r"\bskip-gram\b", re.I)),
    ("CBOW", re.compile(r"\bCBOW\b")),
    ("t-SNE", re.compile(r"\bt-SNE\b", re.I)),
    ("PCA", re.compile(r"\bPCA\b")),
    ("SVM", re.compile(r"\bSVMs?\b|support vector machine", re.I)),
    ("CNN", re.compile(r"\bCNNs?\b|convolutional neural network", re.I)),
    ("LSTM", re.compile(r"\bLSTMs?\b")),
    ("GRU", re.compile(r"\b(?:C-)?GRUs?\b")),
    ("MLP", re.compile(r"\bMLPs?\b|multi-layer perceptron", re.I)),
    ("Random Forest", re.compile(r"\brandom forest", re.I)),
    ("Naive Bayes", re.compile(r"\bnaive bayes\b", re.I)),
    ("GAN", re.compile(r"\bGANs?\b|generative adversarial", re.I)),
    ("VAE", re.compile(r"\bVAEs?\b|variational auto-?encoder", re.I)),
    ("HMM", re.compile(r"\bHMMs?\b|hidden Markov model", re.I)),
    ("DMV", re.compile(r"\b(?:E-)?DMV\b")),
    ("Dual Decomposition", re.compile(r"\bdual decomposition\b", re.I)),
    ("Gumbel-Softmax", re.compile(r"\bGumbel-Softmax\b", re.I)),
    ("REINFORCE", re.compile(r"\bREINFORCE\b")),
    ("Scikit-learn", re.compile(r"\bscikit-learn\b", re.I)),
    ("PyTorch", re.compile(r"\bPyTorch\b", re.I)),
    ("TensorFlow", re.compile(r"\bTensorFlow\b", re.I)),
    ("Keras", re.compile(r"\bKeras\b")),
    ("VGG", re.compile(r"\bVGG-?1[69]\b")),
    ("ResNet", re.compile(r"\bResNet-?\d+\b")),
    ("Adam", re.compile(r"\bAdam\b")),
    ("BERT", re.compile(r"\bBERT\b")),
    ("Transformer", re.compile(r"\bTransformers?\b")),
    ("MSTParser", re.compile(r"\bMSTParser\b")),
    ("GIZA++", re.compile(r"\bGIZA\+\+")),
    ("AMT", re.compile(r"\bAmazon Mechanical Turk\b|\bMechanical Turk\b", re.I)),
]

ACRONYM_TOKEN_RE = re.compile(r"\b[A-Z][A-Z0-9\-]{2,10}\b")
ACRONYM_BLACKLIST = {
    "THE", "AND", "FOR", "WITH", "FROM", "THIS", "THAT", "TABLE", "FIGURE", "FIG",
    "SECTION", "SEC", "APPENDIX", "PDF", "URL", "HTTP", "HTTPS", "YES", "ALL",
    "OUR", "OURS", "BOTH", "EACH", "OTHER", "OTHERS", "NOTE", "DATA", "TEST",
    "TRAIN", "DEV", "AVG", "ENS", "STD", "MAX", "MIN", "MAP", "HDI", "TOTAL",
    "PROC", "CONF", "IEEE", "ACM", "ACL", "EMNLP", "CVPR", "ICCV", "ECCV",
    "NIPS", "ICML", "ICLR", "NAACL", "AAAI", "COLING", "LREC", "JMLR", "TACL",
    "USA", "NEW", "YORK", "PRESS", "VOL", "PAGES", "PREPRINT", "ARXIV",
}

DATASET_LEAD_STOP = {
    "the", "this", "that", "these", "those", "our", "their", "its", "each", "both",
    "entire", "full", "whole", "original", "existing", "previous", "new", "large",
    "small", "synthetic", "public", "parallel", "training", "testing", "validation",
    "benchmark", "evaluation", "labeled", "unlabeled", "following", "other", "same",
    "different", "two", "three", "four", "first", "second", "third", "final", "best",
}

# Citation extraction patterns (inline + ACL/IEEE bibliography lines)
INLINE_CITE_RE = re.compile(
    r"\b([A-Z][A-Za-z\-]{2,22})(?:\s+et\s+al\.?|\s+(?:and|&)\s+[A-Z][A-Za-z\-]{2,22})?,?\s*\(?((?:19|20)\d{2}[a-b]?)\)?"
)
ARXIV_ID_RE = re.compile(r"\b(\d{4}\.\d{4,5})(?:v\d+)?\b")
DOI_RE = re.compile(r"\b(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)\b", re.I)
BIB_YEAR_RE = re.compile(r"\b((?:19|20)\d{2})[a-b]?\b")
SURNAME_BLACKLIST = {
    "table", "figure", "section", "appendix", "equation", "theorem", "algorithm",
    "proceedings", "conference", "workshop", "journal", "transactions", "university",
    "press", "association", "computational", "linguistics", "international",
    "semeval", "task", "dataset", "corpus", "model", "system", "april", "may",
    "june", "july", "august", "september", "october", "november", "december",
    "january", "february", "march", "winter", "summer", "spring", "fall", "since",
    "between", "during", "after", "before", "from", "with", "about", "over",
}


def _clean_dataset_name(raw: str) -> str | None:
    words = raw.strip().split()
    while words and words[0].lower() in DATASET_LEAD_STOP:
        words.pop(0)
    if not words:
        return None
    name = " ".join(words).strip(" -,:;.")
    if len(name) < 3 or len(name) > 48:
        return None
    if name.upper() in ACRONYM_BLACKLIST or name.lower() in STOPWORDS:
        return None
    return name


def extract_concepts(data: dict) -> list[dict[str, Any]]:
    """Extract normalized dataset, method, metric, and acronym concepts with mention counts."""
    chunks = data.get("text_chunks") or []
    card = data.get("summary_card") or {}
    corpus_text = "\n".join(
        [
            data.get("title") or "",
            card.get("findings") or "",
            card.get("methodology") or "",
            card.get("benchmarks") or "",
            *(c.get("text") or "" for c in chunks),
        ]
    )

    counts: dict[tuple[str, str], tuple[str, int]] = {}  # (norm_name, kind) -> (display, count)

    def _add(display: str, kind: str, n: int = 1) -> None:
        if n <= 0:
            return
        norm = re.sub(r"\s+", " ", display.strip()).lower()
        key = (norm, kind)
        prev = counts.get(key)
        counts[key] = (prev[0] if prev else display.strip(), (prev[1] if prev else 0) + n)

    # 1. Explicit dataset/corpus/benchmark/treebank noun phrases
    ds_counter: Counter[str] = Counter()
    ds_display: dict[str, str] = {}
    for m in DATASET_PHRASE_RE.finditer(corpus_text):
        cleaned = _clean_dataset_name(m.group(1))
        if not cleaned:
            continue
        low = cleaned.lower()
        ds_counter[low] += 1
        ds_display.setdefault(low, cleaned)
    for low, cnt in ds_counter.items():
        if cnt >= 1:
            _add(ds_display[low], "dataset", cnt)

    # 2. Well-defined methods & toolkits
    for label, pat in METHOD_PATTERNS:
        hits = len(pat.findall(corpus_text))
        if hits >= 1:
            _add(label, "method", hits)

    # 3. Evaluation metrics
    for label, pat in METRIC_PATTERNS:
        hits = len(pat.findall(corpus_text))
        if hits >= 1:
            _add(label, "metric", hits)

    # 4. Recurring paper-specific uppercase acronyms (e.g., TDIUC, VQA, LRP, POS, WSJ, NLP, LBIE)
    already_named = {norm for (norm, _) in counts}
    acro_counts = Counter(m.group(0) for m in ACRONYM_TOKEN_RE.finditer(corpus_text))
    for acro, cnt in acro_counts.items():
        if cnt < 2:
            continue
        if acro in ACRONYM_BLACKLIST or acro.lower() in already_named:
            continue
        if acro.isdigit():
            continue
        _add(acro, "acronym", cnt)

    out = [
        {"name": display, "norm": norm, "kind": kind, "count": cnt}
        for (norm, kind), (display, cnt) in counts.items()
    ]
    out.sort(key=lambda x: (-x["count"], x["kind"], x["norm"]))
    return out[:60]


def _extract_surname_from_bib(line: str) -> tuple[str | None, str | None]:
    """Parse (surname, year) from an ACL/APA or IEEE bibliography entry."""
    clean = re.sub(r"^\s*\[\d+\]\s*", "", line).strip()
    m_year = BIB_YEAR_RE.search(clean)
    if not m_year:
        return None, None
    year = m_year.group(1)

    # Pattern A: "[Bach et al.2015]" or "Author (2015)"
    m_bracket = re.match(r"^\[([A-Z][A-Za-z\-]{2,22})\s+et\s+al", line.strip())
    if m_bracket:
        s = m_bracket.group(1)
        return (s, year) if s.lower() not in SURNAME_BLACKLIST else (None, None)

    # Pattern B: "Surname, F." at start of entry
    m_comma = re.match(r"^([A-Z][A-Za-z\-]{2,22}),\s+[A-Z]", clean)
    if m_comma:
        s = m_comma.group(1)
        return (s, year) if s.lower() not in SURNAME_BLACKLIST else (None, None)

    # Pattern C: "First [M.] Surname," or "F. M. Surname," (IEEE / ACL)
    first_author = re.split(r",|\band\b|&|\(", clean, maxsplit=1)[0].strip()
    words = [w.strip(".") for w in first_author.split() if re.match(r"^[A-Za-z\-]+\.?$", w)]
    if words:
        cand = words[-1]
        if len(cand) >= 3 and cand[0].isupper() and cand.lower() not in SURNAME_BLACKLIST:
            return cand, year
    return None, None


def _norm_doi(raw: str | None) -> str | None:
    if not raw:
        return None
    m = DOI_RE.search(raw)
    if not m:
        return None
    return m.group(1).strip().rstrip(".,;:)").lower()


def extract_citations(data: dict) -> list[dict[str, Any]]:
    """Extract canonical citation references (surname_year + optional arXiv ID / DOI) from refs & text."""
    refs_map: dict[str, dict[str, Any]] = {}
    own_arxiv = ARXIV_ID_RE.search(data.get("file_name") or "")
    own_arxiv_id = own_arxiv.group(1) if own_arxiv else None
    own_doi = _norm_doi(data.get("doi") or "")

    def _register(
        surname: str,
        year: str,
        raw: str = "",
        arxiv_id: str | None = None,
        doi: str | None = None,
    ) -> None:
        if not surname or surname.lower() in SURNAME_BLACKLIST:
            return
        yr_num = int(year[:4])
        if yr_num < 1950 or yr_num > 2030:
            return
        key = f"{surname.lower()}_{year[:4]}"
        label = f"{surname} ({year[:4]})"
        entry = refs_map.get(key)
        clean_doi = doi if (doi and doi != own_doi) else None
        if entry is None:
            refs_map[key] = {
                "key": key,
                "label": label,
                "surname": surname.lower(),
                "year": year[:4],
                "arxiv_id": arxiv_id if arxiv_id != own_arxiv_id else None,
                "doi": clean_doi,
                "raw": raw[:220],
            }
        else:
            if arxiv_id and arxiv_id != own_arxiv_id and not entry.get("arxiv_id"):
                entry["arxiv_id"] = arxiv_id
            if clean_doi and not entry.get("doi"):
                entry["doi"] = clean_doi
            if len(raw) > len(entry.get("raw") or ""):
                entry["raw"] = raw[:220]

    # 1. Explicit bibliography entries
    for ref in data.get("references") or []:
        txt = (ref.get("text") or "").strip()
        if not txt:
            continue
        m_arx = ARXIV_ID_RE.search(txt)
        arx = m_arx.group(1) if m_arx else None
        doi = _norm_doi(txt)
        surname, year = _extract_surname_from_bib(txt)
        if surname and year:
            _register(surname, year, raw=txt, arxiv_id=arx, doi=doi)

    # 2. Inline author-year citations across chunks (ensures coverage even if bibliography wasn't split)
    for chunk in data.get("text_chunks") or []:
        txt = chunk.get("text") or ""
        for m in INLINE_CITE_RE.finditer(txt):
            _register(m.group(1), m.group(2))

    return sorted(refs_map.values(), key=lambda r: r["key"])


def _norm_ref_text(text: str) -> str:
    s = (text or "").lower()
    s = s.replace("\u2013", "-").replace("\u2014", "-").replace("\u00ad", "")
    s = re.sub(r"-\s+", "", s)  # rejoin line-break hyphenated words inside refs
    s = re.sub(r"[^a-z0-9:\-\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def detect_internal_paper_citations(
    source_paper_id: str,
    source_data: dict,
    source_citations: list[dict[str, Any]],
    catalog: list[dict[str, Any]],
) -> list[dict[str, str]]:
    """Find verified (source_paper)-[:CITES_PAPER]->(target_paper) links per individual ref entry."""
    edges: list[dict[str, str]] = []
    raw_refs = [
        (r.get("text") or "").strip()
        for r in (source_data.get("references") or [])
        if (r.get("text") or "").strip()
    ]
    # Also scan chunks inside/after References sections when parsed references list is sparse
    if len(raw_refs) < 5:
        in_ref_tail = False
        for c in source_data.get("text_chunks") or []:
            sec = (c.get("section") or "").lower()
            txt = (c.get("text") or "").strip()
            if "reference" in sec or "bibliograph" in sec:
                in_ref_tail = True
            if in_ref_tail and txt:
                raw_refs.append(txt)

    # Split merged multi-citation blocks on "[12] " boundaries so matching stays per-entry
    ref_entries: list[tuple[str, str]] = []
    for block in raw_refs:
        parts = re.split(r"(?m)(?:^|\n)\s*\[\d+\]\s+", block)
        for p in parts:
            norm = _norm_ref_text(p)
            if len(norm) >= 16:
                ref_entries.append((p, norm))

    cited_arxivs = {c["arxiv_id"] for c in source_citations if c.get("arxiv_id")}
    cited_dois = {c["doi"] for c in source_citations if c.get("doi")}
    for raw_p, _ in ref_entries:
        d = _norm_doi(raw_p)
        if d:
            cited_dois.add(d)

    for target in catalog:
        t_pid = target.get("paper_id") or ""
        if not t_pid or t_pid == source_paper_id:
            continue

        # 1. Exact normalized DOI match
        t_doi = _norm_doi(target.get("doi") or "")
        if t_doi and t_doi in cited_dois:
            edges.append({"target_id": t_pid, "via": f"doi:{t_doi}"})
            continue

        # 2. Exact arXiv ID match inside references
        m_arx = ARXIV_ID_RE.search(t_pid)
        if m_arx and m_arx.group(1) in cited_arxivs:
            edges.append({"target_id": t_pid, "via": f"arxiv:{m_arx.group(1)}"})
            continue

        # 3. Strict normalized full or pre-colon title match against a SINGLE split bibliography entry
        raw_title = (target.get("title") or "").strip()
        if not raw_title or re.match(r"^\s*arxiv:\s*\d", raw_title, re.I):
            continue
        t_norm = _norm_ref_text(raw_title)
        if not ref_entries:
            continue

        phrases: list[str] = []
        if len(t_norm) >= 18:
            phrases.append(t_norm)
        if ":" in raw_title:
            main_part = _norm_ref_text(raw_title.split(":", 1)[0])
            if len(main_part) >= 16 and main_part not in phrases:
                phrases.append(main_part)

        matched_via = ""
        for _raw_p, norm_line in ref_entries:
            if any(ph in norm_line for ph in phrases):
                matched_via = "title_phrase"
                break

        if matched_via:
            edges.append({"target_id": t_pid, "via": matched_via})

    return edges
