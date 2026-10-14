"""Hybrid local retrieval + global summary-card mode."""

from __future__ import annotations

import re

from src.graph import GraphBackend, connect_backend, embed_texts, _embedder

GLOBAL_PATTERNS = [
    r"\b(all|every|across)\b.*\b(papers?|methods?|models?)\b",
    r"\b(compare|comparison|summarize|overview|trend|timeline)\b",
    r"\bliterature review\b|\bstate of the art\b",
]


def route_query(query: str) -> str:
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

    def retrieve(self, query: str, top_k: int = 4) -> dict:
        mode = route_query(query)
        if mode == "GLOBAL":
            cards = self.backend.retrieve_global()
            records = []
            for card in cards:
                text_parts = [
                    f"Title: {card.get('title') or card.get('paper_id')}",
                    card.get("findings") or "",
                    card.get("methodology") or "",
                    card.get("key_findings") or "",
                ]
                records.append(
                    {
                        "text": "\n".join(p for p in text_parts if p),
                        "page_no": 1,
                        "bbox": [],
                        "paper_id": card.get("paper_id"),
                        "table_markdown": None,
                        "score": 1.0,
                        "mode": "GLOBAL",
                    }
                )
            return {"query": query, "mode": mode, "records": records}

        q_emb = embed_texts(self.embedder, [query])[0]
        records = self.backend.retrieve_local(query, q_emb, top_k=top_k)
        for rec in records:
            rec["mode"] = "LOCAL"
        return {"query": query, "mode": mode, "records": records}


if __name__ == "__main__":
    import json
    import sys

    q = " ".join(sys.argv[1:]) or "What is LitGraph?"
    r = LitGraphRetriever()
    print(json.dumps(r.retrieve(q), indent=2)[:4000])
