"""Tri-mode document-aware retriever: LOCAL, MULTI_PAPER, GRAPH, and GLOBAL summaries."""

from __future__ import annotations

import math
import re
import time
from collections import Counter
from pathlib import Path

from src.config import get_settings
from src.decomposer import decompose_query
from src.graph import GraphBackend, STOPWORDS, connect_backend, embed_texts, tokenize
from src.indexer import get_embedder
from src.reranker import LitGraphReranker, get_reranker
from src.server_manager import get_active_model_id, is_server_online
from src.telemetry import log_event

GLOBAL_PATTERNS = [
    r"\b(all|every|each|across)\b.*\b(papers?|documents?|(?<!\.)pdfs?|files?|studies|corpus)\b",
    r"\b(compare|contrast|comparison)\b.*\b(all|every|uploaded|indexed)\b",
    r"\b(summarize|overview|list)\b.*\b(all|every|uploaded|indexed)\b",
    r"\b(which)\s+(?:two|three|four|several)\s+(?:papers?|studies|documents?)\b",
    r"\bsynthesize\b.*\b(across|papers?|studies|corpus|documents?)\b",
    r"\bliterature review\b|\bliterature survey\b|\bcorpus overview\b",
]

GRAPH_PATTERNS = [
    r"\b(citation\s+graph|knowledge\s+graph|bibliographic|cross-paper\s+connections?)\b",
    r"\b(shared|common)\s+(concepts?|references?|citations?)\b",
]

COMPARATIVE_RE = re.compile(
    r"\b(compare|contrast|comparison|versus|vs\.?|between|differ(?:ence|s|ing)?|"
    r"complement(?:s|ary|ing)?|synthesize|synthesise|synthesis|"
    r"across\s+(?:the|all|both|multiple|different|three|four)|between\s+the|"
    r"both\s+(?:papers|studies)|disagreement|agree|contradict|conflict|"
    r"all\s+(?:documents|papers|studies|three|four)|across\s+the\s+corpus|"
    r"each\s+study|each\s+paper|which\s+papers?|which\s+(?:two|three|four)\s+papers?|"
    r"(?:two|three|four)\s+(?:\d{4}\s+)?[\w\s-]{0,30}?(?:papers|studies|models|systems))\b",
    re.I,
)

_SYNTHESIS_CUE_RE = re.compile(
    r"\b(compare|contrast|comparison|versus|vs\.?|differ(?:ence|s|ing)?|"
    r"complement(?:s|ary|ing)?|synthesize|synthesise|synthesis|"
    r"summarize|summary|discrepanc(?:y|ies)|conflicts?|reconcile|overview|"
    r"commonalit(?:y|ies)|similarit(?:y|ies)|trends?|patterns?|"
    r"across\s+(?:the|all|both|multiple|different|studies|papers|domains|fields)|"
    r"both\s+(?:papers|studies)|all\s+(?:three|four|papers|studies|documents)|"
    r"each\s+(?:study|paper)|which\s+(?:papers?|studies)|"
    r"(?:two|three|four)\s+(?:\d{4}\s+)?[\w\s-]{0,30}?(?:papers|studies|models|systems))\b",
    re.I,
)

_GLOBAL_SYNTHESIS_RE = re.compile(
    r"\b(across\s+(?:the\s+corpus|all|three|four)|all\s+(?:three|four)\b|"
    r"synthesize\b|synthesise\b|which\s+(?:three|four)\s+papers?|"
    r"studies\s+in\s+the\s+corpus|papers?\s+in\s+the\s+corpus|"
    r"different\s+papers?\s+in\s+the\s+corpus)\b",
    re.I,
)

_CLAUSE_SPLIT_RE = re.compile(r"\s*(?:,|;|\s+—\s+|\s+--\s+|\bversus\b|\bvs\.?\b|\bagainst\b|\band\b|\bacross\b)\s*", re.I)


def _split_query_clauses(query: str) -> list[str]:
    """Split a multi-paper/synthesis query into meaningful subject clauses (deduped)."""
    raw_parts = _CLAUSE_SPLIT_RE.split(query or "")
    out: list[str] = []
    seen: set[str] = set()
    for part in raw_parts:
        p = re.sub(r"\s+", " ", part).strip(" ,.;:?!\"'")
        toks = _content_tokens(p)
        if len(toks) < 2:
            continue
        key = " ".join(sorted(set(toks)))
        if key in seen:
            continue
        seen.add(key)
        out.append(p)
    return out[:8]


_ENUM_VERB_RE = re.compile(
    r"\b(summarize|summary|compare|contrast|list|identify|reconcile|"
    r"discrepanc(?:y|ies)|conflicts?|common(?:alit(?:y|ies))?|similarit(?:y|ies)|"
    r"differences?|across|between|trends?|patterns?|overview|synthesize|synthesise)\b",
    re.I,
)


def _is_enumeration_query(query: str) -> bool:
    """Detect grammatical 3+ clause synthesis enumerations (e.g., 'Summarize ... in A, B, and C')."""
    q = query or ""
    if not _ENUM_VERB_RE.search(q):
        return False
    if not (re.search(r",\s*and\b", q, re.I) or q.count(",") >= 2):
        return False
    return len(_split_query_clauses(q)) >= 3


def _select_diverse_topk(
    reranked: list[dict],
    *,
    top_k: int,
    target_papers: list[str] | None = None,
    min_rel_margin: float = 10.0,
    max_floor_papers: int = 4,
    mode: str = "MULTI_PAPER",
) -> list[dict]:
    """Diversity-aware post-rerank selection for MULTI_PAPER and GLOBAL modes only.

    Pass 1 (Coverage floor): pick the top-reranked chunk from each qualifying paper
    (ordered by each paper's best score) so relevant papers cannot be squeezed out.
    Pass 2 (Depth fill): fill remaining slots in descending rerank score order with a
    soft per-paper cap (4 when 2 papers qualify, 3 when 3+ papers qualify), relaxing
    only if fewer than top_k chunks exist.
    """
    if top_k <= 0 or not reranked:
        return []
    content = [r for r in reranked if str(r.get("paper_id") or "") != "knowledge-graph"]
    if not content:
        return []

    def _score(r: dict) -> float:
        rs = r.get("rerank_score")
        if rs is not None:
            return float(rs)
        return float(r.get("score") or 0.0)

    by_paper: dict[str, list[dict]] = {}
    for rec in content:
        pid = str(rec.get("paper_id") or "")
        if not pid:
            continue
        by_paper.setdefault(pid, []).append(rec)

    if len(by_paper) <= 1:
        return content[:top_k]

    for pid in by_paper:
        by_paper[pid].sort(key=_score, reverse=True)

    best_score = {pid: _score(recs[0]) for pid, recs in by_paper.items()}
    global_best = max(best_score.values()) if best_score else 0.0
    target_set = set(target_papers or ())

    # Qualifying papers: target papers present in pool (unless wildly irrelevant) + top scoring other papers
    unlisted_factor = 0.30 if mode == "MULTI_PAPER" else 0.45
    ordered_pids = sorted(by_paper.keys(), key=lambda p: (p not in target_set, -best_score[p]))
    qualifying: list[str] = []
    for pid in ordered_pids:
        if pid in target_set and (global_best - best_score[pid]) <= min_rel_margin:
            qualifying.append(pid)
        elif (global_best - best_score[pid]) <= (min_rel_margin * unlisted_factor):
            qualifying.append(pid)
    # Single dominant PDF (no genuine multi-document score competition): return pure rerank order
    # without forcing distractor floor slots or artificially capping the winning PDF.
    if len(qualifying) < 2:
        return sorted(content, key=_score, reverse=True)[:top_k]
    qualifying.sort(key=lambda p: best_score[p], reverse=True)

    picked: list[dict] = []
    seen_cids: set[str] = set()
    paper_counts: dict[str, int] = {}

    def _cid(rec: dict) -> str:
        return str(rec.get("cid") or f"{rec.get('paper_id')}_{rec.get('page_no')}_{id(rec)}")

    def _take(rec: dict) -> bool:
        c = _cid(rec)
        if c in seen_cids or len(picked) >= top_k:
            return False
        seen_cids.add(c)
        pid = str(rec.get("paper_id") or "")
        paper_counts[pid] = paper_counts.get(pid, 0) + 1
        picked.append(rec)
        return True

    # Pass 1: guaranteed 1 chunk per top qualifying paper (capped at max_floor_papers so distractors
    # do not crowd out 2nd evidence chunks from the top 3-4 most relevant papers)
    for pid in qualifying[:max(2, max_floor_papers)]:
        if len(picked) >= top_k:
            break
        _take(by_paper[pid][0])

    # Pass 2: depth fill with soft per-paper cap (GLOBAL caps at 3 to prevent hoarding)
    n_floor = min(len(qualifying), max(2, max_floor_papers))
    soft_cap = 3 if mode == "GLOBAL" else (4 if n_floor == 2 else 3)
    all_sorted = sorted(content, key=_score, reverse=True)
    for rec in all_sorted:
        if len(picked) >= top_k:
            break
        pid = str(rec.get("paper_id") or "")
        if paper_counts.get(pid, 0) >= soft_cap:
            continue
        _take(rec)

    # Relax cap only if fewer than top_k chunks were selected
    if len(picked) < top_k:
        for rec in all_sorted:
            if len(picked) >= top_k:
                break
            _take(rec)

    return picked

# Pure English and generic document function words only (no domain vocabulary).
GENERIC_ACADEMIC_STOP = STOPWORDS | {
    "paper", "papers", "study", "studies", "document", "documents",
    "file", "files", "article", "articles", "work", "works",
    "using", "based", "analysis", "result", "results", "compare",
    "contrast", "comparison", "versus", "between", "both",
}

ACRONYM_RE = re.compile(r"\b[A-Za-z][A-Za-z0-9\-]{1,15}\b")


def extract_mentioned_papers(
    query: str,
    paper_ids: set[str],
    aliases: dict[str, list[str]] | None = None,
) -> list[str]:
    """Detect explicitly named documents (filename, stem, or unique Page-1 alias) with strict boundaries."""
    q_low = query.lower()
    found: list[tuple[int, str]] = []
    for pid in sorted(paper_ids):
        pid_low = pid.lower()
        stem_low = Path(pid).stem.lower()
        m_full = re.search(rf"(?<![a-z0-9._-]){re.escape(pid_low)}(?![a-z0-9._-])", q_low)
        pos = m_full.start() if m_full else -1
        if pos == -1 and len(stem_low) >= 4:
            m_stem = re.search(rf"(?<![a-z0-9]){re.escape(stem_low)}(?![a-z0-9])", q_low)
            if m_stem:
                pos = m_stem.start()
        if pos == -1 and aliases:
            for al in aliases.get(pid) or ():
                al_str = str(al or "").strip()
                if len(al_str) < 3:
                    continue
                # Match derived Page-1 aliases case-sensitively with strict alphanumeric boundaries
                m_al = re.search(rf"(?<![A-Za-z0-9]){re.escape(al_str)}(?![A-Za-z0-9])", query)
                if m_al:
                    pos = m_al.start()
                    break
        if pos != -1:
            found.append((pos, pid))
    found.sort(key=lambda x: x[0])
    return [pid for _, pid in found]


def _extract_acronyms(text: str) -> set[str]:
    out: set[str] = set()
    for tok in ACRONYM_RE.findall(text or ""):
        upper_cnt = sum(1 for c in tok if c.isupper())
        has_digit = any(c.isdigit() for c in tok)
        if upper_cnt >= 2 or (upper_cnt >= 1 and has_digit and len(tok) >= 3):
            low = tok.lower()
            if low not in GENERIC_ACADEMIC_STOP:
                out.add(low)
    return out


def _content_tokens(text: str) -> list[str]:
    out: list[str] = []
    for tok in tokenize(text, drop_stopwords=True):
        parts = [tok] + ([p for p in tok.split("-") if len(p) >= 2] if "-" in tok else [])
        for p in parts:
            if p not in GENERIC_ACADEMIC_STOP and len(p) >= 2:
                out.append(p)
    return out


def _bigrams(tokens: list[str]) -> set[tuple[str, str]]:
    return {(tokens[i], tokens[i + 1]) for i in range(len(tokens) - 1)}


def infer_papers_by_topic(
    query: str,
    catalog: list[dict],
    *,
    min_score: float = 1.6,
    max_papers: int = 6,
) -> list[tuple[str, float]]:
    """Rank candidate documents using IDF-weighted title, author, findings, aliases, bigrams, and clause fragments."""
    if len(catalog) < 2:
        return []

    q_tokens = _content_tokens(query)
    if not q_tokens:
        return []
    q_tok_set = set(q_tokens)
    q_bg_set = _bigrams(q_tokens)
    n_docs = len(catalog)

    profiles: list[dict] = []
    df_tok: Counter[str] = Counter()
    df_meta: Counter[str] = Counter()
    df_bg: Counter[tuple[str, str]] = Counter()
    df_acro: Counter[str] = Counter()

    for entry in catalog:
        authors_raw = entry.get("authors") or []
        if isinstance(authors_raw, list):
            authors_str = " ".join(str(a) for a in authors_raw)
        else:
            authors_str = str(authors_raw)
        aliases_raw = entry.get("aliases") or []
        aliases_str = " ".join(str(a) for a in aliases_raw) if isinstance(aliases_raw, list) else str(aliases_raw)
        title_str = str(entry.get("title") or "")
        stem_str = Path(str(entry.get("paper_id") or "")).stem.replace("_", " ").replace("-", " ")
        findings_str = str(entry.get("findings") or "")[:450]

        t_toks = _content_tokens(f"{title_str} {stem_str}")
        t_tok_set = set(t_toks)
        a_tok_set = set(_content_tokens(f"{authors_str} {aliases_str}"))
        f_tok_set = set(_content_tokens(findings_str))
        m_tok_set = a_tok_set | f_tok_set
        t_bg_set = _bigrams(t_toks)
        acros = _extract_acronyms(f"{title_str} {aliases_str} {findings_str}")

        for t in t_tok_set:
            df_tok[t] += 1
        for t in m_tok_set:
            df_meta[t] += 1
        for bg in t_bg_set:
            df_bg[bg] += 1
        for ac in acros:
            df_acro[ac] += 1

        profiles.append(
            {
                "paper_id": entry["paper_id"],
                "t_tok_set": t_tok_set,
                "a_tok_set": a_tok_set,
                "f_tok_set": f_tok_set,
                "t_bg_set": t_bg_set,
                "acros": acros,
            }
        )

    scored: list[tuple[str, float]] = []
    for prof in profiles:
        score = 0.0
        for bg in q_bg_set.intersection(prof["t_bg_set"]):
            score += math.log((n_docs + 1) / (df_bg[bg] + 1)) + 1.0
        for ac in q_tok_set.intersection(prof["acros"]):
            score += math.log((n_docs + 1) / (df_acro[ac] + 1)) + 1.0
        for tok in q_tok_set.intersection(prof["t_tok_set"]):
            score += math.log((n_docs + 1) / (df_tok[tok] + 1))
        for tok in q_tok_set.intersection(prof["a_tok_set"]) - prof["t_tok_set"]:
            score += max(0.5, math.log((n_docs + 1) / (df_meta[tok] + 1)))
        for tok in q_tok_set.intersection(prof["f_tok_set"]) - prof["t_tok_set"] - prof["a_tok_set"]:
            score += 0.65 * math.log((n_docs + 1) / (df_meta[tok] + 1))

        if score >= min_score:
            scored.append((prof["paper_id"], round(score, 2)))

    scored.sort(key=lambda x: x[1], reverse=True)
    return scored[:max_papers]


def _strip_paper_names(query: str, mentioned: list[str]) -> str:
    cleaned = query
    for pid in mentioned:
        cleaned = re.sub(re.escape(pid), " ", cleaned, flags=re.I)
        stem = Path(pid).stem
        if len(stem) >= 4:
            cleaned = re.sub(rf"(?<![a-z0-9]){re.escape(stem)}(?![a-z0-9])", " ", cleaned, flags=re.I)
    cleaned = re.sub(r"\(\s*\)", " ", cleaned)
    cleaned = re.sub(r"\b(?:in|from|of|for)\s*(?=[,?.]|$)", " ", cleaned, flags=re.I)
    cleaned = re.sub(r"^\s*[,;:]\s*", "", cleaned)
    cleaned = re.sub(r"\s+([,?.])", r"\1", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or query


def _is_global_query(query: str) -> bool:
    q = query.lower()
    return any(re.search(pattern, q) for pattern in GLOBAL_PATTERNS)


def _is_graph_query(query: str) -> bool:
    return any(re.search(pattern, query, re.I) for pattern in GRAPH_PATTERNS)


_HISTORY_CUE_RE = re.compile(
    r"\b(it|its|they|them|their|this|that|these|those|previous|above|same|compare\s+with|why|really|continue|elaborate|tell\s+me\s+more|prove\s+it|explain\s+more)\b",
    re.I,
)


def _rewrite_query_with_history(
    query: str,
    history: list[dict[str, str]] | None,
    raw_mentioned: list[str] | None = None,
) -> dict:
    """Turn follow-up queries into standalone search queries; skip standalone new-topic questions."""
    default = {
        "standalone_query": query,
        "continue_prior_docs": False,
        "intent": "",
    }
    if not history or not is_server_online():
        return default
    # Standalone queries without any follow-up cue should search the whole corpus untouched!
    if not _HISTORY_CUE_RE.search(query):
        return default
    s = get_settings()
    recent = [
        {"role": m.get("role", "user"), "content": str(m.get("content") or "")[:600]}
        for m in history[-4:]
        if m.get("role") in {"user", "assistant"} and str(m.get("content") or "").strip()
    ]
    if not recent:
        return default
    try:
        import json as _json
        from openai import OpenAI

        client = OpenAI(base_url=s.llm_base_url, api_key="llama-server", timeout=3.0)
        transcript = "\n".join(f"{m['role']}: {m['content']}" for m in recent)
        explicit_hint = (
            f" The user explicitly named these paper(s): {', '.join(raw_mentioned)}. "
            f"Keep the query focused ONLY on those paper(s) and set continue_prior_docs to false."
            if raw_mentioned
            else ""
        )
        resp = client.chat.completions.create(
            model=get_active_model_id(),
            temperature=0.0,
            max_tokens=120,
            messages=[
                {
                    "role": "system",
                    "content": (
                        "Rewrite the user's latest message into a standalone search query using the conversation history. "
                        "CRITICAL: If the latest query introduces a NEW concept/topic or explicitly names a NEW paper, "
                        "do NOT inject paper names from earlier turns and set continue_prior_docs to false. "
                        "Only set continue_prior_docs to true when the user is clearly continuing on the same document."
                        f"{explicit_hint} "
                        "Respond with strict JSON only: "
                        '{"standalone_query": "...", "continue_prior_docs": true/false, "intent": "local|multi|graph|global"}'
                    ),
                },
                {
                    "role": "user",
                    "content": f"History:\n{transcript}\n\nLatest query: {query}",
                },
            ],
        )
        raw = (resp.choices[0].message.content or "").strip()
        m_json = re.search(r"\{[\s\S]*\}", raw)
        if not m_json:
            return default
        parsed = _json.loads(m_json.group(0))
        sq = str(parsed.get("standalone_query") or "").strip() or query
        intent = str(parsed.get("intent") or "").strip().lower()
        if intent not in {"local", "multi", "graph", "global"}:
            intent = ""
        return {
            "standalone_query": sq,
            "continue_prior_docs": bool(parsed.get("continue_prior_docs", False)),
            "intent": intent,
        }
    except Exception as exc:
        log_event("retrieve.rewrite_fallback", "warn", error=str(exc))
        return default


def _format_kg_record(kg_res: dict, title: str = "Cross-Paper Knowledge Graph") -> dict | None:
    parts: list[str] = []
    out_map = kg_res.get("outgoing_citations") or {}
    in_map = kg_res.get("incoming_citations") or {}
    shared_refs_map = kg_res.get("shared_references") or {}
    if out_map:
        lines = [
            f"- {pid} -> " + ", ".join(f"{e['target']} ({e.get('via') or 'cites'})" for e in edges)
            for pid, edges in sorted(out_map.items())
            if edges
        ]
        if lines:
            parts.append("Outgoing Citations:\n" + "\n".join(lines))
    if in_map:
        lines = [
            f"- {pid} <- " + ", ".join(f"{e['source']} ({e.get('via') or 'cites'})" for e in edges)
            for pid, edges in sorted(in_map.items())
            if edges
        ]
        if lines:
            parts.append("Incoming Citations:\n" + "\n".join(lines))
    if shared_refs_map:
        lines = [
            f"- {pid}: " + ", ".join(refs[:10])
            for pid, refs in sorted(shared_refs_map.items())
            if refs
        ]
        if lines:
            parts.append("Shared References:\n" + "\n".join(lines))
    if not out_map and not in_map and kg_res.get("direct_citations"):
        direct_lines = [
            f"- {d['source']} -> {d['target']} ({d.get('via') or 'cites'})"
            for d in kg_res["direct_citations"]
        ]
        parts.append("Direct Paper-to-Paper Citations:\n" + "\n".join(direct_lines))
    if kg_res.get("shared_citations"):
        cite_lines = [
            f"- {r['label']}: {', '.join(r['papers'])}"
            for r in kg_res["shared_citations"]
        ]
        parts.append("Shared / Matched Citations:\n" + "\n".join(cite_lines))
    if kg_res.get("shared_concepts"):
        concept_lines = [
            f"- {c['name']} ({c['kind']}): {', '.join(c['papers'])}"
            for c in kg_res["shared_concepts"]
        ]
        parts.append("Shared / Matched Concepts:\n" + "\n".join(concept_lines))
    if not parts:
        return None
    return {
        "cid": "kg::cross_paper",
        "chunk_index": None,
        "text": "\n\n".join(parts),
        "prev_text": "",
        "next_text": "",
        "page_no": 1,
        "bbox": [],
        "section": title,
        "paper_id": "knowledge-graph",
        "paper_title": title,
        "table_markdown": None,
        "figure_captions": [],
        "signals": ["knowledge_graph"],
        "score": 1.0,
        "mode": "GRAPH",
    }


def route_query(
    query: str,
    *,
    paper_count: int = 2,
    mentioned_count: int = 0,
    inferred_count: int = 0,
) -> str:
    if mentioned_count == 1:
        return "LOCAL"
    if mentioned_count >= 2:
        return "MULTI_PAPER"
    if paper_count <= 1:
        return "LOCAL"
    if _is_graph_query(query):
        return "GRAPH"
    if _is_global_query(query):
        return "GLOBAL"
    if inferred_count >= 2 and COMPARATIVE_RE.search(query):
        return "MULTI_PAPER"
    return "LOCAL"


class LitGraphRetriever:
    def __init__(
        self,
        backend: GraphBackend | None = None,
        reranker: LitGraphReranker | None = None,
        *,
        embedder=None,
    ):
        self.backend = backend or connect_backend()
        self.embedder = embedder if embedder is not None else get_embedder(provider_mode="cpu")
        self.reranker = reranker or get_reranker()

    @property
    def store_name(self) -> str:
        return self.backend.name

    def reload_store(self) -> None:
        """Refresh the graph store from disk without reloading FastEmbed."""
        self.backend.reload()

    def _discover_multi_targets(
        self,
        query: str,
        q_emb: list[float],
        mentioned: list[str],
        inferred_ids: list[str],
        max_targets: int = 4,
    ) -> list[str]:
        """Length-debiased multi-paper discovery: clause-aware metadata score + broad top-60 hybrid scan."""
        targets: list[str] = []
        for pid in mentioned + inferred_ids:
            if pid not in targets:
                targets.append(pid)

        catalog = self.backend.paper_catalog()
        cat_scores: dict[str, float] = {}
        # Full-query IDF metadata score
        for pid, sc in infer_papers_by_topic(query, catalog, min_score=1.2, max_papers=max_targets + 2):
            cat_scores[pid] = max(cat_scores.get(pid, 0.0), sc * 0.55)

        # Clause-level IDF metadata matching so paper #3 isn't drowned out by papers #1 and #2
        clauses = _split_query_clauses(query)
        for clause in clauses:
            for pid, sc in infer_papers_by_topic(clause, catalog, min_score=1.4, max_papers=2):
                cat_scores[pid] = max(cat_scores.get(pid, 0.0), sc * 0.70)

        # Broad corpus-wide hybrid scan (top 60, lightweight unhydrated) for length-debiased paper routing
        try:
            probe = self.backend.retrieve_local(query, q_emb, top_k=60, hydrate=False)
        except TypeError:
            probe = self.backend.retrieve_local(query, q_emb, top_k=60)
        per_paper_rr: dict[str, list[float]] = {}
        for rank, rec in enumerate(probe, start=1):
            pid = str(rec.get("paper_id") or "")
            if not pid or pid == "knowledge-graph":
                continue
            per_paper_rr.setdefault(pid, []).append(1.0 / (5.0 + rank))

        combined: dict[str, float] = dict(cat_scores)
        for pid, vals in per_paper_rr.items():
            top2 = sum(sorted(vals, reverse=True)[:2])
            combined[pid] = combined.get(pid, 0.0) + top2

        ranked = sorted(combined.items(), key=lambda kv: kv[1], reverse=True)
        top_score = ranked[0][1] if ranked else 0.0
        for pid, sc in ranked:
            if pid in targets:
                continue
            if sc >= max(0.10, top_score * 0.25) or pid in cat_scores:
                targets.append(pid)
            if len(targets) >= max_targets:
                break
        return targets[:max_targets]

    def _build_balanced_pool(
        self,
        query: str,
        q_emb: list[float],
        targets: list[str],
        *,
        per_paper_quota: int = 5,
        pool_cap: int = 34,
        broad_k: int = 60,
    ) -> list[dict]:
        """Build a paper-balanced pre-rerank candidate pool across discovered target papers + broad hybrid hits."""
        merged: dict[str, dict] = {}
        ordered: list[dict] = []
        seen_cids: set[str] = set()

        def _store(rec: dict) -> dict | None:
            cid = str(rec.get("cid") or f"{rec.get('paper_id')}_{rec.get('page_no')}_{id(rec)}")
            existing = merged.get(cid)
            if existing is None:
                item = dict(rec)
                item["signals"] = list(rec.get("signals") or [])
                merged[cid] = item
                return item
            if float(rec.get("score") or 0.0) > float(existing.get("score") or 0.0):
                existing["score"] = rec["score"]
            existing["signals"] = sorted(set(existing.get("signals") or []) | set(rec.get("signals") or []))
            if rec.get("table_markdown") and not existing.get("table_markdown"):
                existing["table_markdown"] = rec["table_markdown"]
            for t_key in ("full_table_md", "table_id", "is_row_group"):
                if rec.get(t_key) and not existing.get(t_key):
                    existing[t_key] = rec[t_key]
            return existing

        def _push(rec: dict) -> bool:
            cid = str(rec.get("cid") or "")
            if not cid or cid in seen_cids or len(ordered) >= pool_cap:
                return False
            ordered.append(merged.get(cid, rec))
            seen_cids.add(cid)
            return True

        # Map clause fragments to matching target papers for precision per-paper retrieval
        catalog = self.backend.paper_catalog()
        clauses = _split_query_clauses(query)
        paper_clauses: dict[str, str] = {}
        for clause in clauses:
            hits_meta = infer_papers_by_topic(clause, catalog, min_score=1.4, max_papers=1)
            for pid, _sc in hits_meta:
                if pid in targets and pid not in paper_clauses:
                    paper_clauses[pid] = clause

        # Batch-embed any distinct per-paper clauses once
        unique_clauses = sorted(set(paper_clauses.values()))
        clause_embs: dict[str, list[float]] = {}
        if unique_clauses:
            vecs = embed_texts(self.embedder, unique_clauses, is_query=True)
            for cl, v in zip(unique_clauses, vecs):
                clause_embs[cl] = v

        # Per-paper balanced quota fan-out
        per_paper_buckets: dict[str, list[dict]] = {}
        for pid in targets:
            cl = paper_clauses.get(pid)
            pq = cl if cl else query
            pe = clause_embs.get(cl, q_emb) if cl else q_emb
            try:
                hits = self.backend.retrieve_local(
                    pq,
                    pe,
                    top_k=per_paper_quota,
                    paper_ids={pid},
                    lexical_query=pq,
                    hydrate=False,
                )
            except TypeError:
                hits = self.backend.retrieve_local(
                    pq,
                    pe,
                    top_k=per_paper_quota,
                    paper_ids={pid},
                    lexical_query=pq,
                )
            bucket: list[dict] = []
            for h in hits:
                s = _store(h)
                if s is not None:
                    bucket.append(s)
            # If clause differed from full query, pull up to 2 extra full-query hits for this paper
            if cl and len(bucket) < per_paper_quota:
                try:
                    fq_hits = self.backend.retrieve_local(
                        query,
                        q_emb,
                        top_k=per_paper_quota,
                        paper_ids={pid},
                        lexical_query=query,
                        hydrate=False,
                    )
                except TypeError:
                    fq_hits = self.backend.retrieve_local(
                        query,
                        q_emb,
                        top_k=per_paper_quota,
                        paper_ids={pid},
                        lexical_query=query,
                    )
                for h in fq_hits:
                    s = _store(h)
                    if s is not None and s not in bucket:
                        bucket.append(s)
            per_paper_buckets[pid] = bucket

        # Broad hybrid scan so any unlisted relevant paper can still enter remaining slots
        try:
            broad_hits = self.backend.retrieve_local(
                query, q_emb, top_k=broad_k, paper_ids=None, lexical_query=query, hydrate=False
            )
        except TypeError:
            broad_hits = self.backend.retrieve_local(
                query, q_emb, top_k=broad_k, paper_ids=None, lexical_query=query
            )
        for h in broad_hits:
            _store(h)

        # Round-robin fill from target paper buckets up to per_paper_quota
        for r_idx in range(per_paper_quota):
            for pid in targets:
                b = per_paper_buckets.get(pid) or []
                if r_idx < len(b):
                    _push(b[r_idx])

        # Fill remaining slots from broad scan in descending score order
        for h in broad_hits:
            if len(ordered) >= pool_cap:
                break
            _push(h)

        if any(r.get("_needs_hydrate") for r in ordered) and hasattr(self.backend, "hydrate_units"):
            ordered = self.backend.hydrate_units(ordered)
        return ordered

    def _expand_pool_with_graph(
        self,
        query: str,
        q_emb: list[float],
        ordered: list[dict],
        targets: list[str],
        *,
        max_linked: int = 3,
        per_linked_k: int = 2,
    ) -> tuple[list[dict], int]:
        """1-hop doc_links expansion strictly for MULTI_PAPER and GLOBAL modes.

        Returns (expanded_pool, n_added_candidates). Safe no-op when doc_links is empty.
        """
        expand_fn = getattr(self.backend, "expand_doc_links", None)
        if not callable(expand_fn) or max_linked <= 0:
            return ordered, 0

        seed_pids: list[str] = []
        for pid in targets:
            if pid and pid != "knowledge-graph" and pid not in seed_pids:
                seed_pids.append(pid)
        for rec in sorted(ordered, key=lambda r: float(r.get("score") or 0.0), reverse=True):
            pid = str(rec.get("paper_id") or "")
            if pid and pid != "knowledge-graph" and pid not in seed_pids:
                seed_pids.append(pid)
            if len(seed_pids) >= max(4, len(targets) + 2):
                break
        if not seed_pids:
            return ordered, 0

        q_terms = _content_tokens(query)
        linked = expand_fn(seed_pids, query_terms=q_terms, max_docs=max_linked)
        if not linked:
            return ordered, 0

        seen_cids = {str(r.get("cid") or "") for r in ordered if r.get("cid")}
        paper_counts: Counter[str] = Counter(
            str(r.get("paper_id") or "") for r in ordered if r.get("paper_id")
        )
        added: list[dict] = []
        for edge in linked:
            lpid = str(edge.get("paper_id") or "")
            if not lpid or lpid == "knowledge-graph":
                continue
            if paper_counts.get(lpid, 0) >= per_linked_k:
                continue
            need_k = max(1, per_linked_k - paper_counts.get(lpid, 0))
            try:
                hits = self.backend.retrieve_local(
                    query,
                    q_emb,
                    top_k=need_k,
                    paper_ids={lpid},
                    lexical_query=query,
                    hydrate=False,
                )
            except TypeError:
                hits = self.backend.retrieve_local(
                    query,
                    q_emb,
                    top_k=need_k,
                    paper_ids={lpid},
                    lexical_query=query,
                )
            for h in hits:
                cid = str(h.get("cid") or "")
                if not cid or cid in seen_cids:
                    continue
                item = dict(h)
                sigs = list(item.get("signals") or [])
                if "graph_1hop" not in sigs:
                    sigs.append("graph_1hop")
                item["signals"] = sigs
                item["graph_link_type"] = edge.get("link_type") or ""
                item["graph_via"] = edge.get("via") or ""
                seen_cids.add(cid)
                paper_counts[lpid] += 1
                added.append(item)

        if not added:
            return ordered, 0
        if any(r.get("_needs_hydrate") for r in added) and hasattr(self.backend, "hydrate_units"):
            added = self.backend.hydrate_units(added)
        return ordered + added, len(added)

    def _federated_clause_candidates(
        self,
        full_query: str,
        full_emb: list[float],
        sub_queries: list[str],
        *,
        cand_k: int,
        mentioned: list[str],
    ) -> list[dict]:
        """Union soft-mention boost + unscoped full-query pool + per-clause sub-query pools."""
        merged: dict[str, dict] = {}

        def _merge(hits: list[dict], clause_idx: int) -> None:
            for rec in hits:
                cid = str(rec.get("cid") or f"{rec.get('paper_id')}_{rec.get('page_no')}_{id(rec)}")
                existing = merged.get(cid)
                if existing is None:
                    item = dict(rec)
                    item["signals"] = list(rec.get("signals") or [])
                    item["_matched_clauses"] = {clause_idx}
                    item["_clause_idxs"] = {clause_idx}
                    merged[cid] = item
                else:
                    if float(rec.get("score") or 0.0) > float(existing.get("score") or 0.0):
                        existing["score"] = rec["score"]
                    existing["signals"] = sorted(set(existing.get("signals") or []) | set(rec.get("signals") or []))
                    existing.setdefault("_matched_clauses", set()).add(clause_idx)
                    existing.setdefault("_clause_idxs", set()).add(clause_idx)
                    if rec.get("table_markdown") and not existing.get("table_markdown"):
                        existing["table_markdown"] = rec["table_markdown"]
                    for t_key in ("full_table_md", "table_id", "is_row_group"):
                        if rec.get(t_key) and not existing.get(t_key):
                            existing[t_key] = rec[t_key]
                    if rec.get("is_row_group") and rec.get("parent_text") and not existing.get("parent_text"):
                        existing["parent_text"] = rec["parent_text"]

        # 1. Soft mention boost (never hard-exclude the rest of the corpus on auto-detected mentions)
        try:
            full_unscoped = self.backend.retrieve_local(
                full_query, full_emb, top_k=cand_k, paper_ids=None, lexical_query=full_query, hydrate=False
            )
        except TypeError:
            full_unscoped = self.backend.retrieve_local(
                full_query, full_emb, top_k=cand_k, paper_ids=None, lexical_query=full_query
            )
        if mentioned:
            try:
                mention_hits = self.backend.retrieve_local(
                    full_query, full_emb, top_k=14, paper_ids=set(mentioned), lexical_query=full_query, hydrate=False
                )
            except TypeError:
                mention_hits = self.backend.retrieve_local(
                    full_query, full_emb, top_k=14, paper_ids=set(mentioned), lexical_query=full_query
                )
            _merge(mention_hits, 0)
        _merge(full_unscoped, 0)

        # 2. Per-clause federated retrieval in one single batched embed call
        clauses = [sq for sq in sub_queries[1:] if sq and sq.lower() != full_query.lower()]
        clause_pools: list[list[dict]] = []
        if clauses:
            c_embs = embed_texts(self.embedder, clauses, is_query=True)
            for ci, (sq, sq_emb) in enumerate(zip(clauses, c_embs), start=1):
                try:
                    c_hits = self.backend.retrieve_local(sq, sq_emb, top_k=14, lexical_query=sq, hydrate=False)
                except TypeError:
                    c_hits = self.backend.retrieve_local(sq, sq_emb, top_k=14, lexical_query=sq)
                _merge(c_hits, ci)
                clause_pools.append(c_hits[:4])

        # 3. Preserve full top-16 from q0 + reserve >=3 per matched paper when >=2 mentioned + up to 4 new per sub-clause (cap 22)
        ordered: list[dict] = []
        seen_cids: set[str] = set()
        pool_cap = 22

        def _push(rec: dict) -> bool:
            cid = str(rec.get("cid") or "")
            if not cid or cid not in merged or cid in seen_cids or len(ordered) >= pool_cap:
                return False
            ordered.append(merged[cid])
            seen_cids.add(cid)
            return True

        # Multi-paper reservation when >=2 papers explicitly mentioned
        if len(mentioned) >= 2:
            per_paper_reserved: dict[str, int] = {}
            by_score = sorted(merged.values(), key=lambda r: float(r.get("score") or 0.0), reverse=True)
            for pid in mentioned:
                for rec in by_score:
                    if str(rec.get("paper_id") or "") != pid:
                        continue
                    if per_paper_reserved.get(pid, 0) >= 3:
                        break
                    if _push(rec):
                        per_paper_reserved[pid] = per_paper_reserved.get(pid, 0) + 1

        # Always retain full top-16 from unscoped full query (q0)
        for rec in full_unscoped[:16]:
            _push(rec)

        # Append up to 4 new candidates per sub-clause
        for cp in clause_pools:
            added_ci = 0
            for rec in cp:
                if _push(rec):
                    added_ci += 1
                    if added_ci >= 4:
                        break

        for cid, rec in sorted(merged.items(), key=lambda kv: float(kv[1].get("score") or 0.0), reverse=True):
            if len(ordered) >= pool_cap:
                break
            _push(rec)
        if any(r.get("_needs_hydrate") for r in ordered) and hasattr(self.backend, "hydrate_units"):
            ordered = self.backend.hydrate_units(ordered)
        return ordered

    def _retrieve_pool_for_subqueries(
        self,
        sub_queries: list[str],
        sub_embs: list[list[float]],
        *,
        cand_k: int,
        paper_ids: set[str] | None,
    ) -> list[dict]:
        """Run backend retrieval across 1+ sub-queries and merge unique chunks by best score."""
        if len(sub_queries) == 1:
            return self.backend.retrieve_local(
                sub_queries[0],
                sub_embs[0],
                top_k=cand_k,
                paper_ids=paper_ids,
                lexical_query=sub_queries[0],
            )

        per_sub_k = max(6, math.ceil(cand_k * 0.75))
        merged: dict[str, dict] = {}
        for sq, emb in zip(sub_queries, sub_embs):
            try:
                hits = self.backend.retrieve_local(
                    sq,
                    emb,
                    top_k=per_sub_k,
                    paper_ids=paper_ids,
                    lexical_query=sq,
                    hydrate=False,
                )
            except TypeError:
                hits = self.backend.retrieve_local(
                    sq,
                    emb,
                    top_k=per_sub_k,
                    paper_ids=paper_ids,
                    lexical_query=sq,
                )
            for rec in hits:
                cid = rec["cid"]
                existing = merged.get(cid)
                if existing is None:
                    item = dict(rec)
                    item["signals"] = list(rec.get("signals") or [])
                    merged[cid] = item
                else:
                    if float(rec.get("score") or 0.0) > float(existing.get("score") or 0.0):
                        existing["score"] = rec["score"]
                    existing["signals"] = sorted(set(existing.get("signals") or []) | set(rec.get("signals") or []))
                    if rec.get("table_markdown") and not existing.get("table_markdown"):
                        existing["table_markdown"] = rec["table_markdown"]
                    for t_key in ("full_table_md", "table_id", "is_row_group"):
                        if rec.get(t_key) and not existing.get(t_key):
                            existing[t_key] = rec[t_key]
                    if rec.get("is_row_group") and rec.get("parent_text") and not existing.get("parent_text"):
                        existing["parent_text"] = rec["parent_text"]

        ranked = sorted(merged.values(), key=lambda r: float(r.get("score") or 0.0), reverse=True)
        out_ranked = ranked[: max(cand_k, len(sub_queries) * 8)]
        if any(r.get("_needs_hydrate") for r in out_ranked) and hasattr(self.backend, "hydrate_units"):
            out_ranked = self.backend.hydrate_units(out_ranked)
        return out_ranked

    def retrieve(
        self,
        query: str,
        top_k: int | None = None,
        *,
        rerank: bool | None = None,
        decompose: bool | None = None,
        active_paper_ids: list[str] | None = None,
        history: list[dict[str, str]] | None = None,
    ) -> dict:
        """Public retrieve entrypoint with a strictly per-query retrieve_local dedup cache."""
        backend = self.backend
        orig_rl = getattr(backend, "retrieve_local", None)
        if orig_rl is None:
            return self._retrieve_inner(
                query,
                top_k=top_k,
                rerank=rerank,
                decompose=decompose,
                active_paper_ids=active_paper_ids,
                history=history,
            )

        rl_cache: dict[tuple, list[dict]] = {}

        def _cached_rl(q_str, q_emb, top_k=6, *, paper_ids=None, lexical_query=None, hydrate=True):
            key = (
                q_str,
                int(top_k),
                tuple(sorted(paper_ids)) if paper_ids else None,
                lexical_query,
                bool(hydrate),
            )
            cached = rl_cache.get(key)
            if cached is not None:
                return [dict(item) for item in cached]
            try:
                res = orig_rl(
                    q_str,
                    q_emb,
                    top_k=top_k,
                    paper_ids=paper_ids,
                    lexical_query=lexical_query,
                    hydrate=hydrate,
                )
            except TypeError:
                res = orig_rl(
                    q_str,
                    q_emb,
                    top_k=top_k,
                    paper_ids=paper_ids,
                    lexical_query=lexical_query,
                )
            rl_cache[key] = [dict(item) for item in res]
            return res

        backend.retrieve_local = _cached_rl
        try:
            return self._retrieve_inner(
                query,
                top_k=top_k,
                rerank=rerank,
                decompose=decompose,
                active_paper_ids=active_paper_ids,
                history=history,
            )
        finally:
            backend.retrieve_local = orig_rl

    def _retrieve_inner(
        self,
        query: str,
        top_k: int | None = None,
        *,
        rerank: bool | None = None,
        decompose: bool | None = None,
        active_paper_ids: list[str] | None = None,
        history: list[dict[str, str]] | None = None,
    ) -> dict:
        t0 = time.perf_counter()
        settings = get_settings()
        k = top_k if top_k is not None else settings.top_k
        use_rerank = settings.reranker_enabled if rerank is None else rerank
        use_decompose = settings.decompose_enabled if decompose is None else decompose
        pool_cap = settings.reranker_candidate_pool
        all_papers = self.backend.indexed_paper_ids()
        paper_count = len(all_papers)

        # Check explicit paper mentions (filename/stem + corpus-unique Page-1 aliases) on RAW query FIRST
        unique_aliases = (
            self.backend.unique_page1_aliases()
            if hasattr(self.backend, "unique_page1_aliases")
            else None
        )
        raw_mentioned = extract_mentioned_papers(query, all_papers, aliases=unique_aliases)
        t_rw0 = time.perf_counter()
        rewrite_meta = _rewrite_query_with_history(query, history, raw_mentioned=raw_mentioned)
        rewrite_ms = round((time.perf_counter() - t_rw0) * 1000, 1)
        effective_query = rewrite_meta["standalone_query"]

        if raw_mentioned:
            mentioned = raw_mentioned
        else:
            mentioned = extract_mentioned_papers(effective_query, all_papers, aliases=unique_aliases)
            if not mentioned and active_paper_ids:
                mentioned = [pid for pid in active_paper_ids if pid in all_papers]
            if not mentioned and rewrite_meta["continue_prior_docs"] and history:
                for turn in reversed(history[-4:]):
                    if turn.get("role") == "assistant":
                        prior_cited = extract_mentioned_papers(str(turn.get("content") or ""), all_papers, aliases=unique_aliases)
                        if prior_cited:
                            mentioned = prior_cited
                            break

        single_doc_scoped = bool(
            active_paper_ids and len([pid for pid in active_paper_ids if pid in all_papers]) == 1
        )
        inferred_scored: list[tuple[str, float]] = []
        if paper_count > 1 and not single_doc_scoped and not _is_graph_query(effective_query):
            if len(mentioned) < 2 and (
                _is_global_query(effective_query)
                or COMPARATIVE_RE.search(effective_query)
                or _SYNTHESIS_CUE_RE.search(effective_query)
                or _is_enumeration_query(effective_query)
            ):
                catalog = self.backend.paper_catalog()
                inferred_scored = infer_papers_by_topic(effective_query, catalog)
                for cl in _split_query_clauses(effective_query):
                    existing = {pid for pid, _ in inferred_scored}
                    for pid, sc in infer_papers_by_topic(cl, catalog, min_score=1.5, max_papers=2):
                        if pid not in existing:
                            inferred_scored.append((pid, sc))
                            existing.add(pid)
                inferred_scored.sort(key=lambda x: x[1], reverse=True)
                inferred_scored = inferred_scored[:6]

        inferred_ids = [pid for pid, _ in inferred_scored]
        intent_map = {"local": "LOCAL", "multi": "MULTI_PAPER", "graph": "GRAPH", "global": "GLOBAL"}
        if rewrite_meta["intent"] in intent_map and paper_count > 1:
            mode = intent_map[rewrite_meta["intent"]]
            if mode == "MULTI_PAPER" and len(mentioned) < 2 and len(inferred_ids) < 2:
                mode = route_query(
                    effective_query,
                    paper_count=paper_count,
                    mentioned_count=len(mentioned),
                    inferred_count=len(inferred_ids),
                )
        else:
            mode = route_query(
                effective_query,
                paper_count=paper_count,
                mentioned_count=len(mentioned),
                inferred_count=len(inferred_ids),
            )
        route_ms = round((time.perf_counter() - t0) * 1000, 1)

        if mode == "GLOBAL":
            clauses = _split_query_clauses(effective_query)
            sub_queries_raw = [effective_query] + [
                cl for cl in clauses if cl.lower() != effective_query.lower()
            ][:3]
        else:
            sub_queries_raw = decompose_query(effective_query, enabled=use_decompose)
        if not sub_queries_raw:
            sub_queries_raw = [effective_query]

        clean_subs = [_strip_paper_names(sq, mentioned) if mentioned else sq for sq in sub_queries_raw]
        t_recall_start = time.perf_counter()
        t_emb0 = time.perf_counter()
        sub_embs = embed_texts(self.embedder, clean_subs, is_query=True)
        embed_ms = round((time.perf_counter() - t_emb0) * 1000, 1)
        q_emb = sub_embs[0]
        raw_candidates: list[dict] = []
        recall_ms = 0.0
        rerank_ms = 0.0

        # Deterministic routing: GRAPH, GLOBAL (3+ synthesis / corpus-wide), MULTI_PAPER (2+ comparative/bridge), or LOCAL
        multi_targets: list[str] = []
        if single_doc_scoped:
            mode = "LOCAL"
        elif len(mentioned) >= 2 and mode == "GLOBAL":
            mode = "MULTI_PAPER"
        elif mode == "LOCAL" and paper_count > 1 and len(mentioned) < 2 and not _is_graph_query(effective_query):
            has_multi_cue = bool(
                _SYNTHESIS_CUE_RE.search(effective_query)
                or _is_enumeration_query(effective_query)
            )
            n_discovered = len(set(mentioned) | set(inferred_ids))
            if _GLOBAL_SYNTHESIS_RE.search(effective_query) or (has_multi_cue and n_discovered >= 3):
                mode = "GLOBAL"
            elif has_multi_cue and n_discovered >= 2:
                mode = "MULTI_PAPER"

        if mode in {"MULTI_PAPER", "GLOBAL"}:
            max_t = 6 if mode == "GLOBAL" else 4
            t_r0 = time.perf_counter()
            multi_targets = self._discover_multi_targets(
                effective_query,
                q_emb,
                mentioned,
                inferred_ids,
                max_targets=max_t,
            )
            recall_ms += (time.perf_counter() - t_r0) * 1000

        if mode == "GRAPH":
            q_terms = tokenize(effective_query, drop_stopwords=True)
            kg_res = self.backend.query_cross_paper_graph(q_terms)
            try:
                snap = self.backend.graph_snapshot(min_shared=2)
                kg_res["outgoing_citations"] = snap.get("outgoing_citations") or {}
                kg_res["incoming_citations"] = snap.get("incoming_citations") or {}
                kg_res["shared_references"] = snap.get("shared_references") or {}
            except Exception:
                pass
            kg_rec = _format_kg_record(kg_res, title="Cross-Paper Knowledge Graph")
            records: list[dict] = [kg_rec] if kg_rec else []

            targets = kg_res.get("matched_papers")[:4] if kg_res.get("matched_papers") else sorted(all_papers)[:4]
            if targets:
                per_paper_k = max(1, math.ceil(k / len(targets)))
                per_paper_pool = max(per_paper_k * 3, 6) if use_rerank else per_paper_k
                buckets: list[list[dict]] = []
                for pid in targets:
                    t_r0 = time.perf_counter()
                    hits = self._retrieve_pool_for_subqueries(
                        clean_subs,
                        sub_embs,
                        cand_k=per_paper_pool,
                        paper_ids={pid},
                    )
                    recall_ms += (time.perf_counter() - t_r0) * 1000
                    raw_candidates.extend(hits)
                    if use_rerank:
                        t_rr0 = time.perf_counter()
                        hits = self.reranker.rerank_multi(clean_subs, hits, top_k=per_paper_k)
                        rerank_ms += (time.perf_counter() - t_rr0) * 1000
                    else:
                        hits = hits[:per_paper_k]
                    for rec in hits:
                        rec["mode"] = "GRAPH_EVIDENCE"
                    buckets.append(hits)
                # Group evidence chunks contiguously by paper_id (after KG header)
                for bucket in buckets:
                    records.extend(bucket)

        elif mode == "GLOBAL":
            cards = self.backend.retrieve_global()
            targets = multi_targets if multi_targets else inferred_ids[:6]
            t_r0 = time.perf_counter()
            if targets:
                candidates = self._build_balanced_pool(
                    effective_query,
                    q_emb,
                    targets,
                    per_paper_quota=5,
                    pool_cap=36,
                    broad_k=60,
                )
            else:
                candidates = self._federated_clause_candidates(
                    effective_query,
                    q_emb,
                    sub_queries_raw,
                    cand_k=max(40, k * 6),
                    mentioned=mentioned,
                )
            candidates, graph_added = self._expand_pool_with_graph(
                effective_query,
                q_emb,
                candidates,
                targets,
                max_linked=6,
                per_linked_k=2,
            )
            recall_ms += (time.perf_counter() - t_r0) * 1000
            raw_candidates = list(candidates)
            effective_k = min(10, max(k, 8))
            if use_rerank and candidates:
                t_rr0 = time.perf_counter()
                reranked_all = self.reranker.rerank_multi(
                    sub_queries_raw,
                    candidates,
                    top_k=len(candidates),
                    score_driven=True,
                    max_cands=36 + graph_added,
                    table_spillover=True,
                )
                reranked = _select_diverse_topk(
                    reranked_all,
                    top_k=effective_k,
                    target_papers=targets,
                    max_floor_papers=5,
                    mode="GLOBAL",
                )
                rerank_ms += (time.perf_counter() - t_rr0) * 1000
            else:
                reranked = _select_diverse_topk(
                    candidates,
                    top_k=effective_k,
                    target_papers=targets,
                    max_floor_papers=5,
                    mode="GLOBAL",
                )
            records = list(reranked)
            covered = {r.get("paper_id") for r in records}
            uncovered_cards = [
                card for card in cards
                if card.get("paper_id") and card.get("paper_id") not in covered
            ]
            # Cap summary cards so unrelated summaries never crowd out real retrieved evidence chunks.
            max_summary_cards = min(len(uncovered_cards), max(0, min(4, 12 - len(records))))
            budget_chars = max(2000, int(get_settings().max_context_chars))
            summary_budget = int(budget_chars * 0.30)
            per_paper_cap = max(220, (summary_budget // max(1, max_summary_cards)) - 80)
            added_summaries = 0
            for card in uncovered_cards:
                if added_summaries >= max_summary_cards:
                    break
                pid = card.get("paper_id")
                summary_text = " ".join(
                    f"{lbl}: {card[fld]}"
                    for lbl, fld in (("Findings", "findings"), ("Methodology", "methodology"), ("Benchmarks", "benchmarks"))
                    if card.get(fld)
                ).strip()
                if not summary_text:
                    continue
                if len(summary_text) > per_paper_cap:
                    summary_text = summary_text[:per_paper_cap].rstrip() + "..."
                records.append(
                    {
                        "cid": f"{pid}_summary",
                        "chunk_index": None,
                        "text": summary_text,
                        "prev_text": "",
                        "next_text": "",
                        "page_no": 1,
                        "bbox": [],
                        "section": "Paper Summary",
                        "paper_id": pid,
                        "paper_title": card.get("title") or pid,
                        "table_markdown": None,
                        "figure_captions": [],
                        "signals": ["global_summary"],
                        "score": 0.0,
                        "mode": "GLOBAL",
                        "is_summary": True,
                    }
                )
                added_summaries += 1

        elif mode == "MULTI_PAPER":
            targets = multi_targets if len(multi_targets) >= 2 else (mentioned if len(mentioned) >= 2 else inferred_ids)
            effective_k = min(10, max(k, 8))
            t_r0 = time.perf_counter()
            combined_hits = self._build_balanced_pool(
                effective_query,
                q_emb,
                targets,
                per_paper_quota=6,
                pool_cap=32,
                broad_k=60,
            )
            combined_hits, graph_added = self._expand_pool_with_graph(
                effective_query,
                q_emb,
                combined_hits,
                targets,
                max_linked=3,
                per_linked_k=2,
            )
            recall_ms += (time.perf_counter() - t_r0) * 1000
            raw_candidates.extend(combined_hits)
            if use_rerank and combined_hits:
                t_rr0 = time.perf_counter()
                rerank_subs = [effective_query] + [sq for sq in sub_queries_raw[1:] if sq.lower() != effective_query.lower()]
                reranked_all = self.reranker.rerank_multi(
                    rerank_subs,
                    combined_hits,
                    top_k=len(combined_hits),
                    target_papers=targets,
                    min_per_paper=1,
                    max_cands=32 + graph_added,
                    table_spillover=True,
                )
                records = _select_diverse_topk(
                    reranked_all,
                    top_k=effective_k,
                    target_papers=targets,
                    max_floor_papers=4,
                    mode="MULTI_PAPER",
                )
                rerank_ms += (time.perf_counter() - t_rr0) * 1000
            else:
                records = _select_diverse_topk(
                    combined_hits,
                    top_k=effective_k,
                    target_papers=targets,
                    max_floor_papers=4,
                    mode="MULTI_PAPER",
                )
            for rec in records:
                rec["mode"] = "MULTI_PAPER"

            kg_res = self.backend.query_cross_paper_graph([], paper_ids=set(targets))
            kg_rec = _format_kg_record(kg_res, title="Shared Graph Context")
            if kg_rec:
                records.insert(0, kg_rec)

        else:
            cand_k = max(40, k * 6) if use_rerank else k
            t_r0 = time.perf_counter()
            records = self._federated_clause_candidates(
                effective_query,
                q_emb,
                sub_queries_raw,
                cand_k=cand_k,
                mentioned=mentioned,
            )
            if len(mentioned) >= 2:
                seen_cids = {str(r.get("cid") or "") for r in records}
                for m_pid in mentioned:
                    per_cnt = sum(1 for r in records if r.get("paper_id") == m_pid)
                    if per_cnt < 4:
                        m_hits = self.backend.retrieve_local(
                            effective_query,
                            q_emb,
                            top_k=6,
                            paper_ids={m_pid},
                            lexical_query=effective_query,
                        )
                        for mh in m_hits:
                            mcid = str(mh.get("cid") or "")
                            if mcid and mcid not in seen_cids:
                                records.append(mh)
                                seen_cids.add(mcid)
            recall_ms = (time.perf_counter() - t_r0) * 1000
            raw_candidates = list(records)
            effective_k = min(10, max(k, 8))
            if use_rerank:
                t_rr0 = time.perf_counter()
                rerank_subs = [effective_query] + [sq for sq in sub_queries_raw[1:] if sq.lower() != effective_query.lower()]
                if len(mentioned) >= 2:
                    min_per = min(2, max(1, effective_k // len(mentioned)))
                    records = self.reranker.rerank_multi(
                        rerank_subs,
                        records,
                        top_k=effective_k,
                        target_papers=list(mentioned),
                        min_per_paper=min_per,
                    )
                else:
                    records = self.reranker.rerank_multi(
                        rerank_subs,
                        records,
                        top_k=effective_k,
                        score_driven=True,
                    )
                rerank_ms = (time.perf_counter() - t_rr0) * 1000
            else:
                records = records[:effective_k]

            distinct_selected = {
                str(r.get("paper_id") or "")
                for r in records
                if r.get("paper_id") and r.get("paper_id") != "knowledge-graph"
            }
            if len(distinct_selected) >= 2:
                mode = "MULTI_PAPER"
                for rec in records:
                    rec["mode"] = "MULTI_PAPER"
                kg_res = self.backend.query_cross_paper_graph([], paper_ids=distinct_selected)
                kg_rec = _format_kg_record(kg_res, title="Shared Graph Context")
                if kg_rec:
                    records.insert(0, kg_rec)
            else:
                mode = "LOCAL"
                for rec in records:
                    rec["mode"] = "LOCAL"

        hit_summary = [
            {
                "paper": r.get("paper_id"),
                "p": r.get("page_no"),
                "bbox": bool(isinstance(r.get("bbox"), list) and len(r["bbox"]) == 4),
                "tbl": bool(r.get("table_markdown")),
                "sig": r.get("signals"),
                "score": r.get("score"),
                "rerank_score": r.get("rerank_score"),
            }
            for r in records
        ]
        log_event(
            "retrieve.total",
            "ok",
            store=self.store_name,
            mode=mode,
            mentioned=mentioned,
            inferred=inferred_scored,
            sub_queries=clean_subs,
            paper_count=paper_count,
            top_k=k,
            rerank_enabled=use_rerank,
            decompose_enabled=use_decompose,
            query_preview=query[:100],
            hits=len(records),
            hits_with_bbox=sum(1 for h in hit_summary if h["bbox"]),
            hit_summary=hit_summary[:10],
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        content_recs = [r for r in records if r.get("paper_id") != "knowledge-graph"]
        low_confidence = bool(content_recs) and all(bool(r.get("low_confidence")) for r in content_recs)
        survivor_logits = [
            float(r["rerank_score"])
            for r in records
            if r.get("rerank_score") is not None
        ]
        top1_logit = round(max(survivor_logits), 4) if survivor_logits else None
        pruned_count = max(0, len(raw_candidates) - sum(1 for r in records if r.get("paper_id") != "knowledge-graph"))
        telemetry_events = {
            "query_route": {
                "type": "query_route",
                "mode": mode,
                "rewrite_from": query if effective_query != query else None,
                "rewrite_to": effective_query if effective_query != query else None,
                "route_ms": route_ms,
            },
            "retrieval_candidates": {
                "type": "retrieval_candidates",
                "candidates": [
                    {
                        "paper_id": str(c.get("paper_id") or ""),
                        "page": int(c["page_no"]) if c.get("page_no") is not None else None,
                        "score": round(float(c.get("score") or 0.0), 4),
                    }
                    for c in raw_candidates[:24]
                ],
                "recall_ms": round(recall_ms, 1),
            },
            "rerank_survivors": {
                "type": "rerank_survivors",
                "survivors": [
                    {
                        "paper_id": str(r.get("paper_id") or ""),
                        "page": int(r["page_no"]) if r.get("page_no") is not None else None,
                        "logit": round(float(r.get("rerank_score") if r.get("rerank_score") is not None else (r.get("score") or 0.0)), 4),
                    }
                    for r in records
                    if r.get("paper_id") != "knowledge-graph"
                ],
                "pruned_count": pruned_count,
                "top1_logit": top1_logit,
                "low_conf": low_confidence,
                "rerank_ms": round(rerank_ms, 1),
            },
            "abstain": (
                {
                    "type": "abstain",
                    "reason": "low_rerank_confidence",
                    "top1_logit": top1_logit,
                }
                if low_confidence
                else None
            ),
        }
        sqlite_ms = round(max(0.0, recall_ms - embed_ms), 1)
        return {
            "query": query,
            "standalone_query": effective_query,
            "mode": mode,
            "mentioned": mentioned,
            "inferred": inferred_scored,
            "sub_queries": clean_subs,
            "low_confidence": low_confidence,
            "records": records,
            "stage_ms": {
                "rewrite_ms": rewrite_ms,
                "embed_ms": embed_ms,
                "sqlite_ms": sqlite_ms,
                "rerank_ms": round(rerank_ms, 1),
            },
            "telemetry": telemetry_events,
        }


if __name__ == "__main__":
    import sys

    q = " ".join(sys.argv[1:]) or "Summarize all uploaded documents"
    r = LitGraphRetriever()
    try:
        payload = r.retrieve(q)
        print(
            f"Store: {r.store_name} | Mode: {payload['mode']} | "
            f"Mentioned: {payload['mentioned']} | Inferred: {payload['inferred']} | "
            f"Hits: {len(payload['records'])}"
        )
        for idx, rec in enumerate(payload["records"], start=1):
            print(
                f"\n[{idx}] {rec['paper_id']} p.{rec['page_no']} | bbox={bool(rec.get('bbox'))} | "
                f"sec='{rec['section']}' | score={rec['score']} | rerank={rec.get('rerank_score')} | signals={rec['signals']}"
            )
            print("  text :", rec["text"][:200].replace("\n", " "))
            if rec.get("table_markdown"):
                print("  +tbl :", rec["table_markdown"].splitlines()[0][:140])
    finally:
        r.backend.close()
