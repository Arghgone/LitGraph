"""CPU ONNX embeddings + commit parsed AST JSONs into Neo4j or local graph store (instrumented)."""

from __future__ import annotations

import json
from pathlib import Path

from src.graph import GraphBackend, _embedder, connect_backend, embed_texts
from src.paths import DOCLING_CACHE, ensure_dirs
from src.telemetry import timed_span


class Neo4jIndexer:
    def __init__(self, backend: GraphBackend | None = None):
        ensure_dirs()
        self.backend = backend or connect_backend()
        self.embedder = _embedder()

    def init_schema(self) -> None:
        self.backend.init_schema()

    def indexed_paper_ids(self) -> set[str]:
        return self.backend.indexed_paper_ids()

    def index_json(self, json_path: str | Path) -> None:
        with timed_span("indexer.index_file", file=Path(json_path).name, backend=self.backend.name) as meta:
            data = json.loads(Path(json_path).read_text(encoding="utf-8"))
            title = (data.get("title") or data.get("file_name") or "").strip()
            chunks = data.get("text_chunks") or []
            meta["chunks"] = len(chunks)
            meta["tables"] = len(data.get("tables") or [])

            embed_inputs = []
            for c in chunks:
                sec = (c.get("section") or "").strip()
                prefix = f"{title} | {sec}\n" if sec else f"{title}\n"
                embed_inputs.append(f"{prefix}{c['text']}")

            embeddings = embed_texts(self.embedder, embed_inputs)
            for chunk, emb in zip(chunks, embeddings):
                chunk["embedding"] = emb

            data["text_chunks"] = chunks
            self.backend.index_json(data)

    def sync_cache(self, *, force: bool = False) -> int:
        with timed_span("indexer.sync_cache", force=force, backend=self.backend.name) as meta:
            self.init_schema()
            files = sorted(DOCLING_CACHE.glob("*.json"))
            if not files:
                print("No AST JSON files in data/docling_cache", flush=True)
                meta["synced"] = 0
                return 0

            existing = set() if force else self.indexed_paper_ids()
            count = 0
            for f in files:
                data = json.loads(f.read_text(encoding="utf-8"))
                file_name = data.get("file_name") or f"{f.stem}.pdf"
                if not force and file_name in existing:
                    continue
                self.index_json(f)
                count += 1
            meta["synced"] = count
            meta["total_cache_files"] = len(files)
            return count

    def close(self) -> None:
        self.backend.close()


def index_cache(*, force: bool = True) -> None:
    indexer = Neo4jIndexer()
    try:
        indexer.sync_cache(force=force)
    finally:
        indexer.close()


if __name__ == "__main__":
    index_cache(force=True)
