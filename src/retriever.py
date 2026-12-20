"""Tri-mode paper-aware retriever: LOCAL, MULTI_PAPER balanced retrieval, and GLOBAL summaries."""

from __future__ import annotations

import math
import re
import time
from pathlib import Path

from src.config import get_settings
from src.graph import GraphBackend, _embedder, connect_backend, embed_texts
from src.telemetry import log_event

GLOBAL_PATTERNS = [
    r"\b(all|every|each|across)\b.*\b(papers?|documents?|(?<!\.)pdfs?|files?|studies|corpus)\b",
    r"\b(compare|contrast|comparison)\b.*\b(all|every|uploaded|indexed)\b.*\b(papers?|documents?|(?<!\.)pdfs?|studies)?\b",
    r"\b(summarize|overview|list)\b.*\b(all|every|uploaded|indexed)\b",
    r"\bliterature review\b|\bliterature survey\b|\bcorpus overview\b",
]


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


def _strip_paper_names(query: str, mentioned: list[str]) -> str:
    cleaned = query
    for pid in mentioned:
        cleaned = re.sub(re.escape(pid), " ", cleaned, flags=re.I)
        stem = Path(pid).stem
        if len(stem) >= 4:
            cleaned = re.sub(rf"(?<![a-z0-9]){re.escape(stem)}(?![a-z0-9])", " ", cleaned, flags=re.I)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or query


def route_query(query: str, *, paper_count: int = 2, mentioned_count: int = 0) -> str:
    if mentioned_count == 1:
        return "LOCAL"
    if mentioned_count >= 2:
        return "MULTI_PAPER"
    if paper_count <= 1:
        return "LOCAL"
    q = query.lower()
    for pattern in GLOBAL_PATTERNS:
        if re.search(pattern, q):
            return "GLOBAL"
    return "LOCAL"


class LitGraphRetriever:
    def __init__(self, backend: GraphBackend | None = None):
        self.backend = backend or connect_backend()
        self.embedder = _embedder()

    @property
    def store_name(self) -> str:
        return self.backend.name

    def reload_store(self) -> None:
        """Refresh the graph store from disk without reloading FastEmbed."""
        self.backend.reload()

    def retrieve(self, query: str, top_k: int | None = None) -> dict:
        t0 = time.perf_counter()
        settings = get_settings()
        k = top_k if top_k is not None else settings.top_k
        all_papers = self.backend.indexed_paper_ids()
        paper_count = len(all_papers)
        mentioned = extract_mentioned_papers(query, all_papers)
        mode = route_query(query, paper_count=paper_count, mentioned_count=len(mentioned))

        lex_q = _strip_paper_names(query, mentioned) if mentioned else query
        q_emb = embed_texts(self.embedder, [lex_q])[0]

        if mode == "GLOBAL":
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
            local_boost = self.backend.retrieve_local(query, q_emb, top_k=min(2, k))
            for rec in local_boost:
                rec["mode"] = "LOCAL_BOOST"
                records.append(rec)

        elif mode == "MULTI_PAPER":
            per_paper_k = max(2, math.ceil(k / len(mentioned)))
            buckets: list[list[dict]] = []
            for pid in mentioned:
                hits = self.backend.retrieve_local(
                    query,
                    q_emb,
                    top_k=per_paper_k,
                    paper_ids={pid},
                    lexical_query=lex_q,
                )
                for rec in hits:
                    rec["mode"] = "MULTI_PAPER"
                buckets.append(hits)

            # Interleave round-robin so every named paper gets top representation
            records = []
            for slot in range(per_paper_k):
                for bucket in buckets:
                    if slot < len(bucket):
                        records.append(bucket[slot])

        else:
            scoped = {mentioned[0]} if len(mentioned) == 1 else None
            records = self.backend.retrieve_local(
                query,
                q_emb,
                top_k=k,
                paper_ids=scoped,
                lexical_query=lex_q,
            )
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
            }
            for r in records
        ]
        log_event(
            "retrieve.total",
            "ok",
            store=self.store_name,
            mode=mode,
            mentioned=mentioned,
            paper_count=paper_count,
            top_k=k,
            query_preview=query[:100],
            hits=len(records),
            hits_with_bbox=sum(1 for h in hit_summary if h["bbox"]),
            hit_summary=hit_summary[:10],
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        return {"query": query, "mode": mode, "mentioned": mentioned, "records": records}


if __name__ == "__main__":
    import sys

    q = " ".join(sys.argv[1:]) or "What does hedonism mean?"
    r = LitGraphRetriever()
    payload = r.retrieve(q)
    print(f"Store: {r.store_name} | Mode: {payload['mode']} | Hits: {len(payload['records'])}")
    for idx, rec in enumerate(payload["records"], start=1):
        print(
            f"\n[{idx}] {rec['paper_id']} p.{rec['page_no']} | bbox={bool(rec.get('bbox'))} | "
            f"sec='{rec['section']}' | score={rec['score']} | signals={rec['signals']}"
        )
        print("  text :", rec["text"][:220].replace("\n", " "))
        if rec.get("prev_text"):
            print("  +prev:", rec["prev_text"][-120:].replace("\n", " "))
        if rec.get("next_text"):
            print("  +next:", rec["next_text"][:120].replace("\n", " "))
        if rec.get("table_markdown"):
            print("  +tbl :", rec["table_markdown"].splitlines()[0][:140])
