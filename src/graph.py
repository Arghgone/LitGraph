"""Unified embedded SQLite graph/tri-index backend interface for LitGraph."""

from __future__ import annotations

import os
import re
import time

from fastembed import TextEmbedding

from src.config import FASTEMBED_CACHE_DIR, get_settings
from src.corpus_db import (
    EMBED_DIM,
    STOPWORDS,
    TOKEN_RE,
    UNICODE_ESC_RE,
    SQLiteBackend,
    _tokenize as tokenize,
    _wrrf as wrrf,
)
from src.telemetry import log_event, timed_span


def _embedder(model_name: str | None = None) -> TextEmbedding:
    """Load query-time TextEmbedding strictly on CPU using persistent FastEmbed cache."""
    resolved = model_name or get_settings().embed_model
    FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    threads = min(4, max(2, (os.cpu_count() or 4) // 2))
    with timed_span("embed.model_load", model=resolved, threads=threads, cuda=False):
        try:
            return TextEmbedding(
                model_name=resolved,
                cache_dir=str(FASTEMBED_CACHE_DIR),
                threads=threads,
                providers=["CPUExecutionProvider"],
            )
        except Exception:
            return TextEmbedding(
                model_name=resolved,
                cache_dir=str(FASTEMBED_CACHE_DIR),
                threads=threads,
            )


def embed_texts(embedder: TextEmbedding, texts: list[str], *, batch_size: int = 16) -> list[list[float]]:
    if not texts:
        return []
    t0 = time.perf_counter()
    if len(texts) <= 1:
        vecs = [e.tolist() for e in embedder.embed(texts)]
    else:
        order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
        sorted_texts = [texts[i] for i in order]
        sorted_vecs = [e.tolist() for e in embedder.embed(sorted_texts, batch_size=batch_size)]
        vecs = [[] for _ in range(len(texts))]
        for orig_i, vec in zip(order, sorted_vecs):
            vecs[orig_i] = vec

    log_event(
        "embed.encode",
        "ok",
        count=len(texts),
        batch_size=batch_size,
        elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
    )
    return vecs


class GraphBackend:
    name = "base"

    def init_schema(self) -> None:
        raise NotImplementedError

    def indexed_paper_ids(self) -> set[str]:
        raise NotImplementedError

    def indexed_paper_shas(self) -> dict[str, str]:
        return {}

    def existing_embeddings_by_hash(self, embed_model: str | None = None) -> dict[str, list[float]]:
        """Return cached chunk text SHA-256 -> embedding vector when available."""
        return {}

    def paper_catalog(self) -> list[dict]:
        raise NotImplementedError

    def index_json(self, data: dict, *, save: bool = True) -> None:
        raise NotImplementedError

    def refresh_internal_links(self, ast_dir=None) -> int:
        return 0

    def retrieve_local(
        self,
        query: str,
        q_emb: list[float],
        top_k: int = 6,
        *,
        paper_ids: set[str] | None = None,
        lexical_query: str | None = None,
    ) -> list[dict]:
        raise NotImplementedError

    def retrieve_global(self) -> list[dict]:
        raise NotImplementedError

    def graph_snapshot(self, *, min_shared: int = 2) -> dict:
        raise NotImplementedError

    def query_cross_paper_graph(self, query_terms: list[str], *, paper_ids: set[str] | None = None) -> dict:
        raise NotImplementedError

    def reload(self) -> None:
        return

    def clear_all(self) -> None:
        raise NotImplementedError

    def delete_paper(self, paper_id: str) -> None:
        raise NotImplementedError

    def close(self) -> None:
        return


def connect_backend() -> SQLiteBackend:
    log_event("backend.connect", "sqlite_default")
    return SQLiteBackend()


__all__ = [
    "EMBED_DIM",
    "STOPWORDS",
    "TOKEN_RE",
    "UNICODE_ESC_RE",
    "GraphBackend",
    "SQLiteBackend",
    "_embedder",
    "connect_backend",
    "embed_texts",
    "tokenize",
    "wrrf",
]
