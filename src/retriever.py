"""Dual-mode tri-retriever: WRRF (semantic + lexical + tables) + 1-hop graph + global summaries."""

from __future__ import annotations

import re

from src.config import get_settings
from src.graph import GraphBackend, _embedder, connect_backend, embed_texts

GLOBAL_PATTERNS = [
    r"\b(all|every|each|across)\b.*\b(papers?|documents?|pdfs?|files?|studies|corpus)\b",
    r"\b(compare|contrast|comparison)\b.*\b(papers?|documents?|pdfs?|studies|uploaded)\b",
    r"\b(summarize|overview|list)\b.*\b(all|every|uploaded|indexed)\b",
    r"\bliterature review\b|\bliterature survey\b|\bcorpus overview\b",
]


def route_query(query: str, *, paper_count: int = 2) -> str:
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

    def retrieve(self, query: str, top_k: int | None = None) -> dict:
        settings = get_settings()
        k = top_k if top_k is not None else settings.top_k
        paper_count = len(self.backend.indexed_paper_ids())
        mode = route_query(query, paper_count=paper_count)

        q_emb = embed_texts(self.embedder, [query])[0]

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
            # Blend in top-2 targeted local hits so specific terms in broad prompts aren't lost
            local_boost = self.backend.retrieve_local(query, q_emb, top_k=min(2, k))
            for rec in local_boost:
                rec["mode"] = "LOCAL_BOOST"
                records.append(rec)
            return {"query": query, "mode": mode, "records": records}

        records = self.backend.retrieve_local(query, q_emb, top_k=k)
        for rec in records:
            rec["mode"] = "LOCAL"
        return {"query": query, "mode": mode, "records": records}


if __name__ == "__main__":
    import json
    import sys

    q = " ".join(sys.argv[1:]) or "What does hedonism mean?"
    r = LitGraphRetriever()
    payload = r.retrieve(q)
    print(f"Store: {r.store_name} | Mode: {payload['mode']} | Hits: {len(payload['records'])}")
    for idx, rec in enumerate(payload["records"], start=1):
        print(
            f"\n[{idx}] {rec['paper_id']} p.{rec['page_no']} | sec='{rec['section']}' "
            f"| score={rec['score']} | signals={rec['signals']}"
        )
        print("  text :", rec["text"][:220].replace("\n", " "))
        if rec.get("prev_text"):
            print("  +prev:", rec["prev_text"][-120:].replace("\n", " "))
        if rec.get("next_text"):
            print("  +next:", rec["next_text"][:120].replace("\n", " "))
        if rec.get("table_markdown"):
            print("  +tbl :", rec["table_markdown"].splitlines()[0][:140])
