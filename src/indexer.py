"""CPU embeddings + commit parsed JSON into Neo4j or the local graph store."""

from __future__ import annotations

import json
from pathlib import Path

from src.graph import GraphBackend, connect_backend, embed_texts, _embedder
from src.paths import DOCLING_CACHE, ensure_dirs


class Neo4jIndexer:
    def __init__(self, backend: GraphBackend | None = None):
        ensure_dirs()
        self.backend = backend or connect_backend()
        self.embedder = _embedder()

    def init_schema(self) -> None:
        self.backend.init_schema()

    def index_json(self, json_path: str) -> None:
        data = json.loads(Path(json_path).read_text(encoding="utf-8"))
        chunks = data.get("text_chunks") or []
        texts = [c["text"] for c in chunks]
        embeddings = embed_texts(self.embedder, texts)
        for chunk, emb in zip(chunks, embeddings):
            chunk["embedding"] = emb
        data["text_chunks"] = chunks
        self.backend.index_json(data)

    def close(self) -> None:
        self.backend.close()


def index_cache() -> None:
    indexer = Neo4jIndexer()
    indexer.init_schema()
    files = sorted(DOCLING_CACHE.glob("*.json"))
    if not files:
        print("No JSON files in data/docling_cache")
    for f in files:
        indexer.index_json(str(f))
    indexer.close()


if __name__ == "__main__":
    index_cache()
