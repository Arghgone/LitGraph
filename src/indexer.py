"""CPU ONNX embeddings + commit parsed AST JSONs into Neo4j or local graph store (instrumented)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from src.graph import GraphBackend, _embedder, connect_backend, embed_texts
from src.paths import DOCLING_CACHE, ensure_dirs
from src.telemetry import log_event, timed_span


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

            existing_map = self.backend.existing_embeddings_by_hash()
            embed_inputs: list[str] = []
            missing_indices: list[int] = []
            resolved_embeddings: list[list[float] | None] = [None] * len(chunks)
            reused_count = 0

            for idx, c in enumerate(chunks):
                txt = c.get("text") or ""
                h = hashlib.sha1(txt.encode("utf-8")).hexdigest()
                cached_vec = existing_map.get(h)
                if cached_vec is not None:
                    resolved_embeddings[idx] = cached_vec
                    reused_count += 1
                else:
                    sec = (c.get("section") or "").strip()
                    prefix = f"{title} | {sec}\n" if sec else f"{title}\n"
                    embed_inputs.append(f"{prefix}{txt}")
                    missing_indices.append(idx)

            if embed_inputs:
                new_vecs = embed_texts(self.embedder, embed_inputs)
                for idx, vec in zip(missing_indices, new_vecs):
                    resolved_embeddings[idx] = vec

            for chunk, emb in zip(chunks, resolved_embeddings):
                chunk["embedding"] = emb

            meta["reused_embeddings"] = reused_count
            meta["encoded_embeddings"] = len(embed_inputs)
            log_event(
                "indexer.embeddings",
                "ok",
                file=Path(json_path).name,
                reused_embeddings=reused_count,
                encoded_embeddings=len(embed_inputs),
            )

            data["text_chunks"] = chunks
            self.backend.index_json(data)

    def index_files(self, json_paths: list[str | Path]) -> int:
        """Batch-embed all uncached chunks across multiple AST JSONs in one FastEmbed pass."""
        if not json_paths:
            return 0
        existing_map = self.backend.existing_embeddings_by_hash()
        docs: list[dict] = []
        pending_texts: list[str] = []
        pending_refs: list[tuple[int, int]] = []  # (doc_idx, chunk_idx)
        reused_total = 0

        for d_idx, jp in enumerate(json_paths):
            data = json.loads(Path(jp).read_text(encoding="utf-8"))
            title = (data.get("title") or data.get("file_name") or "").strip()
            chunks = data.get("text_chunks") or []
            for c_idx, c in enumerate(chunks):
                txt = c.get("text") or ""
                h = hashlib.sha1(txt.encode("utf-8")).hexdigest()
                cached_vec = existing_map.get(h)
                if cached_vec is not None:
                    c["embedding"] = cached_vec
                    reused_total += 1
                else:
                    sec = (c.get("section") or "").strip()
                    prefix = f"{title} | {sec}\n" if sec else f"{title}\n"
                    pending_texts.append(f"{prefix}{txt}")
                    pending_refs.append((d_idx, c_idx))
            docs.append(data)

        if pending_texts:
            new_vecs = embed_texts(self.embedder, pending_texts, batch_size=16)
            for (d_idx, c_idx), vec in zip(pending_refs, new_vecs):
                docs[d_idx]["text_chunks"][c_idx]["embedding"] = vec

        log_event(
            "indexer.batch_embeddings",
            "ok",
            files=len(docs),
            reused_embeddings=reused_total,
            encoded_embeddings=len(pending_texts),
        )

        is_local = self.backend.name == "local"
        for data in docs:
            if is_local:
                self.backend.index_json(data, save=False)
            else:
                self.backend.index_json(data)

        if is_local and docs:
            self.backend._save()
            self.backend._rebuild_search_caches()
        return len(docs)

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
