"""Tri-mode paper-aware retriever: LOCAL, filename/topic MULTI_PAPER, and GLOBAL summaries."""

from __future__ import annotations

import math
import re
import time
from collections import Counter
from pathlib import Path

from src.config import get_settings
from src.decomposer import decompose_query
from src.graph import GraphBackend, STOPWORDS, _embedder, connect_backend, embed_texts, tokenize
from src.reranker import LitGraphReranker
from src.telemetry import log_event

GLOBAL_PATTERNS = [
    r"\b(all|every|each|across)\b.*\b(papers?|documents?|(?<!\.)pdfs?|files?|studies|corpus)\b",
    r"\b(compare|contrast|comparison)\b.*\b(all|every|uploaded|indexed)\b.*\b(papers?|documents?|(?<!\.)pdfs?|studies)?\b",
    r"\b(summarize|overview|list)\b.*\b(all|every|uploaded|indexed)\b",
    r"\bliterature review\b|\bliterature survey\b|\bcorpus overview\b",
]

GRAPH_PATTERNS = [
    r"\b(which|what)\s+(?:uploaded\s+|indexed\s+)?(papers?|documents?|studies)\b.*\b(share|common|cite|citing|connect|overlap|both\s+use|also\s+use)\b",
    r"\b(shared|common)\s+(datasets?|corpora|benchmarks?|methods?|metrics?|references?|citations?)\b",
    r"\b(citation\s+graph|knowledge\s+graph|bibliographic|cross-paper\s+connections?)\b",
    r"\b(cite|citing|cited)\s+[A-Z][a-z]+\b",
]

COMPARATIVE_RE = re.compile(
    r"\b(compare|contrast|comparison|versus|vs\.?|between|both|differ(?:ence|s|ing)?)\b",
    re.I,
)

GENERIC_ACADEMIC_STOP = STOPWORDS | {
    "paper", "papers", "study", "studies", "document", "documents", "model", "models",
    "method", "methods", "approach", "approaches", "system", "systems", "task", "tasks",
    "using", "based", "learning", "neural", "data", "dataset", "datasets", "analysis",
    "result", "results", "evaluation", "benchmark", "benchmarks", "compare", "contrast",
    "comparison", "versus", "between", "both", "work", "novel", "new", "proposed",
    "framework", "algorithm", "algorithms", "experiment", "experiments", "performance",
}

ACRONYM_RE = re.compile(r"\b[A-Za-z][A-Za-z0-9\-]{1,15}\b")


def extract_mentioned_papers(query: str, paper_ids: set[str]) -> list[str]:
    """Detect explicitly named papers (filename or stem) in order of appearance."""
    q_low = query.lower()
    found: list[tuple[int, str]] = []
    for pid in sorted(paper_ids):
        pid_low = pid.lower()
        stem_low = Path(pid).stem.lower()
        pos = q_low.find(pid_low)
        if pos == -1 and len(stem_low) >= 4:
            m = re.search(rf"(?<![a-z0-9]){re.escape(stem_low)}(?![a-z0-9])", q_low)
            if m:
                pos = m.start()
        if pos != -1:
            found.append((pos, pid))
    found.sort(key=lambda x: x[0])
    return [pid for _, pid in found]


def _extract_acronyms(text: str) -> set[str]:
    """Extract acronyms / CamelCase / alphanumeric tags (e.g. LRP, TDIUC, CoSaL, UG18)."""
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
    min_score: float = 2.4,
    max_papers: int = 4,
) -> list[tuple[str, float]]:
    """Match papers by IDF-weighted title tokens, title bigrams, and rare acronyms."""
    if len(catalog) < 2:
        return []

    q_tokens = _content_tokens(query)
    if not q_tokens:
        return []
    q_tok_set = set(q_tokens)
    q_bg_set = _bigrams(q_tokens)
    n_docs = len(catalog)

    profiles: list[dict] = []
    df_title_tok: Counter[str] = Counter()
    df_title_bg: Counter[tuple[str, str]] = Counter()
    df_acro: Counter[str] = Counter()

    for entry in catalog:
        t_toks = _content_tokens(entry.get("title") or "")
        t_tok_set = set(t_toks)
        t_bg_set = _bigrams(t_toks)
        acros = _extract_acronyms(f"{entry.get('title') or ''} {entry.get('findings') or ''}")

        for t in t_tok_set:
            df_title_tok[t] += 1
        for bg in t_bg_set:
            df_title_bg[bg] += 1
        for ac in acros:
            df_acro[ac] += 1

        profiles.append(
            {
                "paper_id": entry["paper_id"],
                "t_tok_set": t_tok_set,
                "t_bg_set": t_bg_set,
                "acros": acros,
            }
        )

    scored: list[tuple[str, float]] = []
    for prof in profiles:
        score = 0.0

        # 1. Title bigram matches (highest precision signal)
        for bg in q_bg_set.intersection(prof["t_bg_set"]):
            df = df_title_bg[bg]
            score += 4.0 if df == 1 else (1.5 if df <= max(2, n_docs // 3) else 0.0)

        # 2. Rare/unique acronym matches (e.g. LRP, TDIUC, CoSaL, DMV, MSTParser)
        for ac in q_tok_set.intersection(prof["acros"]):
            df = df_acro[ac]
            if df == 1:
                score += 3.5
            elif df <= max(2, n_docs // 3):
                score += 1.2

        # 3. Distinctive title token matches (IDF-weighted)
        for tok in q_tok_set.intersection(prof["t_tok_set"]):
            df = df_title_tok[tok]
            if df == 1 and len(tok) >= 4:
                score += 2.2
            elif df == 1:
                score += 1.5
            elif df / n_docs <= 0.35:
                score += 0.75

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


def _format_kg_record(kg_res: dict, title: str = "Cross-Paper Knowledge Graph") -> dict | None:
    parts: list[str] = []
    if kg_res.get("shared_citations"):
        cite_lines = [
            f"- {r['label']}: {', '.join(r['papers'])}"
            for r in kg_res["shared_citations"][:15]
        ]
        parts.append("Shared / Matched Citations:\n" + "\n".join(cite_lines))
    if kg_res.get("shared_concepts"):
        concept_lines = [
            f"- {c['name']} ({c['kind']}): {', '.join(c['papers'])}"
            for c in kg_res["shared_concepts"][:20]
        ]
        parts.append("Shared / Matched Concepts:\n" + "\n".join(concept_lines))
    if kg_res.get("direct_citations"):
        direct_lines = [
            f"- {d['source']} -> {d['target']} ({d.get('via') or 'cites'})"
            for d in kg_res["direct_citations"][:15]
        ]
        parts.append("Direct Paper-to-Paper Citations:\n" + "\n".join(direct_lines))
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
    if _is_global_query(query):
        return "GLOBAL"
    if inferred_count >= 2 and COMPARATIVE_RE.search(query):
        return "MULTI_PAPER"
    return "LOCAL"


class LitGraphRetriever:
    def __init__(self, backend: GraphBackend | None = None, reranker: LitGraphReranker | None = None):
        self.backend = backend or connect_backend()
        self.embedder = _embedder()
        self.reranker = reranker or LitGraphReranker()

    @property
    def store_name(self) -> str:
        return self.backend.name

    def reload_store(self) -> None:
        """Refresh the graph store from disk without reloading FastEmbed."""
        self.backend.reload()

    def _retrieve_pool_for_subqueries(
        self,
        sub_queries: list[str],
        sub_embs: list[list[float]],
        *,
        cand_k: int,
        paper_ids: set[str] | None,
    ) -> list[dict]:
        """Run backend retrieval across 1+ sub-queries and merge unique chunks by best WRRF score."""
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

        ranked = sorted(merged.values(), key=lambda r: float(r.get("score") or 0.0), reverse=True)
        return ranked[: max(cand_k, len(sub_queries) * 8)]

    def retrieve(
        self,
        query: str,
        top_k: int | None = None,
        *,
        rerank: bool | None = None,
        decompose: bool | None = None,
    ) -> dict:
        t0 = time.perf_counter()
        settings = get_settings()
        k = top_k if top_k is not None else settings.top_k
        use_rerank = settings.reranker_enabled if rerank is None else rerank
        use_decompose = settings.decompose_enabled if decompose is None else decompose
        pool_cap = settings.reranker_candidate_pool
        all_papers = self.backend.indexed_paper_ids()
        paper_count = len(all_papers)

        mentioned = extract_mentioned_papers(query, all_papers)
        inferred_scored: list[tuple[str, float]] = []
        if not mentioned and paper_count > 1 and not _is_global_query(query) and COMPARATIVE_RE.search(query):
            catalog = self.backend.paper_catalog()
            inferred_scored = infer_papers_by_topic(query, catalog)

        inferred_ids = [pid for pid, _ in inferred_scored]
        if not mentioned and paper_count > 1 and not _is_global_query(query) and _is_graph_query(query):
            mode = "GRAPH"
        else:
            mode = route_query(
                query,
                paper_count=paper_count,
                mentioned_count=len(mentioned),
                inferred_count=len(inferred_ids),
            )

        # Decompose compound/multi-part queries (skip for GLOBAL corpus summaries)
        sub_queries_raw = [query] if mode == "GLOBAL" else decompose_query(query, enabled=use_decompose)
        if not sub_queries_raw:
            sub_queries_raw = [query]

        # Strip explicit filenames per sub-query, keeping topic words intact
        clean_subs = [_strip_paper_names(sq, mentioned) if mentioned else sq for sq in sub_queries_raw]
        sub_embs = embed_texts(self.embedder, clean_subs)
        q_emb = sub_embs[0]

        if mode == "GRAPH":
            q_terms = tokenize(query, drop_stopwords=True)
            is_open_overview = bool(
                re.search(r"\b(shared|common)\b", query, re.I)
                and not re.search(r"\b(cite|citing|cited)\b", query, re.I)
            )
            kg_res = self.backend.query_cross_paper_graph([] if is_open_overview else q_terms)
            kg_rec = _format_kg_record(kg_res, title="Cross-Paper Knowledge Graph")
            records = [kg_rec] if kg_rec else []

            targets = kg_res.get("matched_papers")[:4] if kg_res.get("matched_papers") else sorted(all_papers)[:4]
            if targets:
                per_paper_k = max(1, math.ceil(k / len(targets)))
                per_paper_pool = max(per_paper_k * 3, 6) if use_rerank else per_paper_k
                buckets: list[list[dict]] = []
                for pid in targets:
                    hits = self._retrieve_pool_for_subqueries(
                        clean_subs,
                        sub_embs,
                        cand_k=per_paper_pool,
                        paper_ids={pid},
                    )
                    if use_rerank:
                        hits = self.reranker.rerank_multi(clean_subs, hits, top_k=per_paper_k)
                    else:
                        hits = hits[:per_paper_k]
                    for rec in hits:
                        rec["mode"] = "GRAPH_EVIDENCE"
                    buckets.append(hits)
                for slot in range(per_paper_k):
                    for bucket in buckets:
                        if slot < len(bucket):
                            records.append(bucket[slot])

        elif mode == "GLOBAL":
            cards = self.backend.retrieve_global()
            records: list[dict] = []
            for card in cards:
                parts = [f"Title: {card.get('title') or card.get('paper_id')}"]
                if card.get("findings"):
                    parts.append(f"Overview: {card['findings']}")
                if card.get("methodology"):
                    parts.append(f"Methodology: {card['methodology']}")
                if card.get("benchmarks"):
                    parts.append(f"Benchmarks: {card['benchmarks']}")
                if card.get("key_findings"):
                    parts.append(f"Key Findings: {card['key_findings']}")
                records.append(
                    {
                        "cid": f"summary::{card.get('paper_id')}",
                        "chunk_index": None,
                        "text": "\n".join(parts),
                        "prev_text": "",
                        "next_text": "",
                        "page_no": 1,
                        "bbox": [],
                        "section": "Paper Summary",
                        "paper_id": card.get("paper_id"),
                        "paper_title": card.get("title") or card.get("paper_id"),
                        "table_markdown": None,
                        "figure_captions": [],
                        "signals": ["global_summary"],
                        "score": 1.0,
                        "mode": "GLOBAL",
                    }
                )
            boost_k = min(2, k)
            boost_pool = max(boost_k * 4, 8) if use_rerank else boost_k
            local_boost = self.backend.retrieve_local(query, q_emb, top_k=boost_pool)
            if use_rerank:
                local_boost = self.reranker.rerank(query, local_boost, top_k=boost_k)
            for rec in local_boost:
                rec["mode"] = "LOCAL_BOOST"
                records.append(rec)

        elif mode == "MULTI_PAPER":
            targets = mentioned if len(mentioned) >= 2 else inferred_ids
            per_paper_k = max(2, math.ceil(k / len(targets)))
            per_paper_pool = max(per_paper_k * 3, 8) if use_rerank else per_paper_k
            buckets: list[list[dict]] = []
            for pid in targets:
                # Paper-targeted sub-queries: if specific sub-queries name this paper, use only those
                matched_idxs = [
                    i for i, raw_sq in enumerate(sub_queries_raw)
                    if pid in extract_mentioned_papers(raw_sq, {pid})
                ]
                if matched_idxs:
                    target_subs = [clean_subs[i] for i in matched_idxs]
                    target_embs = [sub_embs[i] for i in matched_idxs]
                else:
                    target_subs = clean_subs
                    target_embs = sub_embs

                hits = self._retrieve_pool_for_subqueries(
                    target_subs,
                    target_embs,
                    cand_k=per_paper_pool,
                    paper_ids={pid},
                )
                if use_rerank:
                    hits = self.reranker.rerank_multi(target_subs, hits, top_k=per_paper_k)
                else:
                    hits = hits[:per_paper_k]
                for rec in hits:
                    rec["mode"] = "MULTI_PAPER"
                buckets.append(hits)

            records = []
            for slot in range(per_paper_k):
                for bucket in buckets:
                    if slot < len(bucket):
                        records.append(bucket[slot])

            # Attach concise shared KG context when comparing 2+ papers
            kg_res = self.backend.query_cross_paper_graph([], paper_ids=set(targets))
            kg_rec = _format_kg_record(kg_res, title="Shared Graph Context")
            if kg_rec:
                records.insert(0, kg_rec)

        else:
            scoped = {mentioned[0]} if len(mentioned) == 1 else None
            cand_k = max(k * 3, pool_cap) if use_rerank else k
            records = self._retrieve_pool_for_subqueries(
                clean_subs,
                sub_embs,
                cand_k=cand_k,
                paper_ids=scoped,
            )
            if use_rerank:
                records = self.reranker.rerank_multi(clean_subs, records, top_k=k)
            else:
                records = records[:k]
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
        return {
            "query": query,
            "mode": mode,
            "mentioned": mentioned,
            "inferred": inferred_scored,
            "sub_queries": clean_subs,
            "records": records,
        }


if __name__ == "__main__":
    import sys

    q = " ".join(sys.argv[1:]) or "Compare the LRP paper and the TDIUC paper on evaluation methods"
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
