"""Parenthesis-safe sub-query decomposer for compound & multi-paper queries."""

from __future__ import annotations

import re
from typing import Iterable

from src.config import get_settings
from src.graph import STOPWORDS, tokenize
from src.server_manager import get_active_model_id

CLAUSE_CONJ_RE = re.compile(
    r",\s+and\s+(?=(?:what|how|why|which|where|when|who|list|explain|describe|compare|contrast|summarize|whether|do|does|did|is|are|can)\b)",
    re.I,
)
BOTH_RE = re.compile(r"\bboth\b", re.I)
VS_RE = re.compile(r"\s+(?:versus|vs\.?)\s+", re.I)
AS_WELL_AS_RE = re.compile(r"\s+as\s+well\s+as\s+", re.I)
QUESTION_LEAD_RE = re.compile(
    r"^(?:what|how|why|which|where|when|who|list|explain|describe|compare|contrast|summarize|look\s+up|find|give|show|does|do|did|is|are|can)\b",
    re.I,
)


def _content_word_count(text: str) -> int:
    return len([t for t in tokenize(text, drop_stopwords=True) if t not in STOPWORDS and len(t) > 1])


def _split_top_level(text: str, pattern: re.Pattern[str]) -> list[str]:
    """Split text on regex matches that occur outside (...) and [...] brackets."""
    depth = 0
    cuts: list[tuple[int, int]] = []
    i = 0
    while i < len(text):
        ch = text[i]
        if ch in "([":
            depth += 1
        elif ch in ")]" and depth > 0:
            depth -= 1
        elif depth == 0:
            m = pattern.match(text, i)
            if m:
                cuts.append((m.start(), m.end()))
                i = m.end()
                continue
        i += 1

    if not cuts:
        return [text]

    parts: list[str] = []
    prev = 0
    for start, end in cuts:
        parts.append(text[prev:start].strip())
        prev = end
    parts.append(text[prev:].strip())
    return [p for p in parts if p]


def _split_both_x_and_y(query: str) -> list[str]:
    """Expand '... on both X and Y' into ['... on X', '... on Y'] while respecting parentheses."""
    m = BOTH_RE.search(query)
    if not m:
        return []
    prefix = query[: m.start()].strip()
    tail = query[m.end() :].strip().rstrip("?.")
    parts = _split_top_level(tail, re.compile(r"\s+and\s+", re.I))
    if len(parts) != 2:
        return []
    left, right = parts[0].strip(" ,;"), parts[1].strip(" ,;")
    if _content_word_count(left) < 2 or _content_word_count(right) < 2:
        return []
    if prefix:
        return [f"{prefix} {left}".strip(), f"{prefix} {right}".strip()]
    return [left, right]


def _extract_shared_prefix(first_clause: str) -> str:
    """Pull leading scope/action phrase (e.g. 'In 1805.10824.pdf,' or 'Look up') for sibling clauses."""
    m_in = re.match(r"^((?:In|From|For|On|According\s+to)\s+[^,]{3,80}),\s*", first_clause, re.I)
    if m_in:
        return m_in.group(1).strip()
    m_verb = re.match(r"^(Look\s+up|Find|Compare|Contrast|List|Summarize|Describe)\b", first_clause, re.I)
    if m_verb:
        return m_verb.group(1).strip()
    return ""


ANAPHORA_OR_VAGUE = STOPWORDS | {
    "these", "those", "them", "they", "their", "its", "it", "same", "such",
    "exact", "specific", "score", "scores", "value", "values", "number", "numbers",
    "result", "results", "detail", "details", "reason", "reasons", "metric", "metrics",
    "one", "other", "both", "each", "either", "latter", "former",
}


def _has_independent_subject(text: str) -> bool:
    """Reject dangling clauses like 'what are those exact scores?' that lack a real topic."""
    toks = [t for t in tokenize(text, drop_stopwords=True) if len(t) > 1]
    independent = [t for t in toks if t not in ANAPHORA_OR_VAGUE]
    return len(independent) >= 2


def _clean_subqueries(raw: Iterable[str], *, max_subqueries: int = 3) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        s = re.sub(r"\s+", " ", (item or "").strip()).strip(" ,;")
        if not s:
            continue
        if _content_word_count(s) < 3 or not _has_independent_subject(s):
            continue
        key = s.lower().rstrip("?.!")
        if key in seen:
            continue
        seen.add(key)
        out.append(s)
        if len(out) >= max_subqueries:
            break
    return out


def _decompose_rules(query: str, *, max_subqueries: int = 3) -> list[str]:
    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q or _content_word_count(q) < 6:
        return [q] if q else []

    # 1. Multiple explicit questions separated by '?'
    if q.count("?") >= 2:
        q_parts = [p.strip() + "?" for p in q.split("?") if p.strip()]
        cleaned = _clean_subqueries(q_parts, max_subqueries=max_subqueries)
        if len(cleaned) >= 2:
            return cleaned

    # 2. Compound interrogative/imperative clause split (', and what/how/list/explain...')
    clause_parts = _split_top_level(q, CLAUSE_CONJ_RE)
    if len(clause_parts) >= 2:
        shared = _extract_shared_prefix(clause_parts[0])
        rebuilt: list[str] = [clause_parts[0]]
        for part in clause_parts[1:]:
            if shared and shared.lower().startswith(("in ", "from ", "for ")) and not part.lower().startswith(shared.lower()):
                rebuilt.append(f"{shared}, {part}")
            else:
                rebuilt.append(part)
        # Check if clause 0 itself also has a 'both X and Y' or 'X versus Y' split
        expanded: list[str] = []
        for idx, cl in enumerate(rebuilt):
            if idx == 0 and len(rebuilt) == 2:
                both_split = _split_both_x_and_y(cl)
                if both_split:
                    expanded.extend(both_split)
                    continue
            expanded.append(cl)
        cleaned = _clean_subqueries(expanded, max_subqueries=max_subqueries)
        if len(cleaned) >= 2:
            return cleaned

    # 3. 'both X and Y' expansion
    both_parts = _split_both_x_and_y(q)
    if len(both_parts) >= 2:
        cleaned = _clean_subqueries(both_parts, max_subqueries=max_subqueries)
        if len(cleaned) >= 2:
            return cleaned

    # 4. 'X versus / vs Y' split ONLY on explicit comparative prompts (not 'which model scores highest on A vs B')
    is_comparative = bool(re.search(r"\b(compare|contrast|comparison|differ(?:ence|s|ing)?)\b", q, re.I))
    starts_with_selector = bool(re.match(r"^(?:(?:in|from|for|on)\s+[^,]{2,60},\s*)?(?:which|what)\b", q, re.I))
    if is_comparative and not starts_with_selector:
        vs_parts = _split_top_level(q.rstrip("?."), VS_RE)
        if len(vs_parts) == 2 and _content_word_count(vs_parts[0]) >= 3 and _content_word_count(vs_parts[1]) >= 3:
            shared = _extract_shared_prefix(vs_parts[0])
            second = vs_parts[1]
            if shared and not QUESTION_LEAD_RE.match(second) and not second.lower().startswith(shared.lower()):
                second = f"{shared} {second}"
            cleaned = _clean_subqueries([vs_parts[0], second], max_subqueries=max_subqueries)
            if len(cleaned) >= 2:
                return cleaned

    # 5. 'X as well as Y' or long top-level 'X and Y' where both halves are rich clauses
    for pat in (AS_WELL_AS_RE, re.compile(r"\s+and\s+", re.I)):
        and_parts = _split_top_level(q.rstrip("?."), pat)
        if len(and_parts) == 2 and _content_word_count(and_parts[0]) >= 5 and _content_word_count(and_parts[1]) >= 5:
            shared = _extract_shared_prefix(and_parts[0])
            second = and_parts[1]
            if shared and not QUESTION_LEAD_RE.match(second) and not second.lower().startswith(shared.lower()):
                second = f"{shared} {second}"
            cleaned = _clean_subqueries([and_parts[0], second], max_subqueries=max_subqueries)
            if len(cleaned) >= 2:
                return cleaned

    return [q]


def _decompose_llm(query: str, *, max_subqueries: int = 3) -> list[str]:
    """Optional local LLM decomposer (only called when DECOMPOSE_USE_LLM=true)."""
    s = get_settings()
    try:
        from openai import OpenAI

        client = OpenAI(base_url=s.llm_base_url, api_key="llama-server", timeout=15.0)
        resp = client.chat.completions.create(
            model=get_active_model_id(),
            temperature=0.0,
            max_tokens=140,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "Split a compound research question into 1 to 3 self-contained search sub-queries. "
                        "Output ONLY one sub-query per line with no numbering or bullets. "
                        "If the question is already single-intent, return it unchanged."
                    ),
                },
                {"role": "user", "content": query},
            ],
        )
        text = (resp.choices[0].message.content or "").strip()
        lines = [re.sub(r"^\s*(?:\d+[.)]|[-*•])\s*", "", ln).strip() for ln in text.splitlines() if ln.strip()]
        cleaned = _clean_subqueries(lines, max_subqueries=max_subqueries)
        return cleaned if cleaned else [query]
    except Exception:
        return _decompose_rules(query, max_subqueries=max_subqueries)


_SPLIT_CLAUSE_RE = re.compile(
    r";\s+|,?\s+and\s+(?=(?:what|how|which|where|when|why|report|state|compare|calculate|compute|list)\b)|,?\s+while\s+",
    re.I,
)
_VS_CLAUSE_RE = re.compile(r"\s+(?:versus|vs\.?)\s+", re.I)


def _split_grammatical_clauses(query: str, max_subqueries: int = 3) -> list[str]:
    """Pure English grammatical splitter: returns [full_query, clause_1, ...] up to max_subqueries."""
    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q:
        return []
    out: list[str] = [q]
    seen_low = {q.lower().rstrip("?.!")}

    def _add_clause(raw: str) -> None:
        c = re.sub(r"\s+", " ", (raw or "").strip(" ,;:")).strip()
        if not c:
            return
        if _content_word_count(c) < 3:
            return
        key = c.lower().rstrip("?.!")
        if key in seen_low or len(out) >= max_subqueries:
            return
        seen_low.add(key)
        out.append(c)

    # 1. Explicit 'versus' / 'vs.' comparison: keep shared prefix/suffix context when a side is short
    m_vs = _VS_CLAUSE_RE.search(q)
    if m_vs:
        left_full = q[: m_vs.start()].strip()
        right_full = q[m_vs.end() :].strip()
        shared_suffix = ""
        if ":" in right_full:
            r_head, r_tail = right_full.split(":", 1)
            right_entity = r_head.strip(" ,;:")
            shared_suffix = r_tail.strip()
        else:
            right_entity = right_full.rstrip("?.!")
        left_clean = re.sub(r"^(?:compare|contrast)\s+", "", left_full, flags=re.I).strip(" ,;:")
        if len(left_clean.split()) < 4 or len(right_entity.split()) < 4:
            if shared_suffix:
                _add_clause(f"{left_clean} {shared_suffix}")
                _add_clause(f"{right_entity} {shared_suffix}")
            else:
                _add_clause(left_clean)
                _add_clause(right_entity)
        else:
            _add_clause(left_full)
            _add_clause(right_full)

    # 2. Structural separators: '; ', ', and what/how/...', ', while '
    if len(out) < max_subqueries:
        for part in _split_top_level(q, _SPLIT_CLAUSE_RE):
            if part.strip() != q:
                _add_clause(part)

    # 3. Fallback to existing rule splitter for multi-question / 'both X and Y' prompts
    if len(out) == 1:
        for part in _decompose_rules(q, max_subqueries=max_subqueries):
            _add_clause(part)

    return out[:max_subqueries]


def decompose_query(
    query: str,
    *,
    enabled: bool | None = None,
    use_llm: bool | None = None,
    max_subqueries: int = 3,
) -> list[str]:
    """Return 1..max_subqueries self-contained search queries (zero-LLM by default)."""
    import os

    s = get_settings()
    q_clean = (query or "").strip()
    is_enabled = s.decompose_enabled if enabled is None else enabled
    if not is_enabled:
        return [q_clean] if q_clean else []
    env_llm = os.getenv("LITGRAPH_LLM_DECOMPOSE", "").strip().lower() in {"1", "true", "yes"}
    want_llm = (env_llm or s.decompose_use_llm) if use_llm is None else use_llm
    if want_llm:
        return _decompose_llm(q_clean, max_subqueries=max_subqueries)
    return _split_grammatical_clauses(q_clean, max_subqueries=max_subqueries)
