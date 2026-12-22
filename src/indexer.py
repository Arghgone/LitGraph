"""CPU ONNX embeddings + commit parsed AST JSONs into Neo4j or local graph store (instrumented)."""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

from fastembed import TextEmbedding

from src.config import FASTEMBED_CACHE_DIR, get_settings
from src.graph import GraphBackend, connect_backend, embed_texts
from src.paths import DOCLING_CACHE, ensure_dirs
from src.telemetry import log_event, timed_span

_PAREN_ABBREV_RE = re.compile(r"\(([A-Z][A-Za-z0-9\-]{1,10})\)")


def _extract_structural_aliases(data: dict) -> list[str]:
    """Extract structural abbreviations from title colon-prefixes and page-1 parenthesized tags."""
    title = (data.get("title") or "").strip()
    page1_texts = [
        (c.get("text") or "")
        for c in (data.get("text_chunks") or [])
        if int(c.get("page_no") or 1) == 1
    ]
    seen: set[str] = set()
    out: list[str] = []

    def _add(tok: str) -> None:
        clean = tok.strip()
        low = clean.lower()
        if len(clean) < 2 or len(clean) > 16 or low in seen:
            return
        seen.add(low)
        out.append(clean)

    # 1. Title colon prefix (e.g. "TERM: Subtitle")
    if ":" in title:
        prefix = title.split(":", 1)[0].strip()
        if 2 <= len(prefix) <= 16 and " " not in prefix and re.match(r"^[A-Za-z0-9\-]+$", prefix):
            _add(prefix)

    # 2. Parenthesized abbreviations in title and page-1 text
    for m in _PAREN_ABBREV_RE.findall(title):
        if sum(1 for ch in m if ch.isupper()) >= 2:
            _add(m)
    for txt in page1_texts[:3]:
        for m in _PAREN_ABBREV_RE.findall(txt):
            if sum(1 for ch in m if ch.isupper()) >= 2:
                _add(m)
                if len(out) >= 12:
                    return out
    return out


def _available_ram_gb() -> float | None:
    try:
        import psutil

        return psutil.virtual_memory().available / (1024 ** 3)
    except Exception:
        return None


def _encode_ram_aware(
    embedder,
    texts: list[str],
    base_batch_size: int,
    *,
    max_chars: int = 1500,
    use_cuda: bool = False,
) -> list[list[float]]:
    """Length-sort, truncate to max_chars, and encode (batch_size=64 on CUDA, RAM-aware on CPU)."""
    if not texts:
        return []
    truncated = [t[:max_chars] for t in texts]
    order = sorted(range(len(truncated)), key=lambda i: len(truncated[i]))
    sorted_texts = [truncated[i] for i in order]

    sorted_vecs: list[list[float]] = []
    idx = 0
    while idx < len(sorted_texts):
        if use_cuda:
            bs = 64
        else:
            avail = _available_ram_gb()
            if avail is None:
                bs = max(1, int(base_batch_size))
            elif avail >= 3.5:
                bs = 32
            elif avail >= 2.5:
                bs = 16
            elif avail >= 1.5:
                bs = 8
            else:
                bs = 4
        chunk = sorted_texts[idx : idx + bs]
        sorted_vecs.extend(embed_texts(embedder, chunk, batch_size=len(chunk)))
        idx += len(chunk)

    out: list[list[float]] = [[] for _ in range(len(texts))]
    for orig_i, vec in zip(order, sorted_vecs):
        out[orig_i] = vec
    return out


class Neo4jIndexer:
    def __init__(self, backend: GraphBackend | None = None):
        ensure_dirs()
        self.backend = backend or connect_backend()
        settings = get_settings()
        model_name = settings.embed_model
        self.embed_model = model_name
        self._max_embed_chars = 1000 if "minilm" in model_name.lower() else 1500
        self._use_cuda = False
        FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        threads = min(8, max(2, (os.cpu_count() or 4) // 2))
        cuda_available = False
        if settings.llm_n_gpu_layers > 0:
            try:
                import onnxruntime as ort

                try:
                    ort.preload_dlls(directory="")
                except Exception:
                    pass
                cuda_available = "CUDAExecutionProvider" in (ort.get_available_providers() or [])
            except Exception:
                cuda_available = False

        with timed_span("embed.model_load", model=model_name, threads=threads, cuda=cuda_available):
            if cuda_available:
                try:
                    self.embedder = TextEmbedding(
                        model_name=model_name,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
                    )
                    self._use_cuda = True
                except Exception:
                    self._use_cuda = False
                    self.embedder = TextEmbedding(
                        model_name=model_name,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        threads=threads,
                        providers=["CPUExecutionProvider"],
                    )
            else:
                try:
                    self.embedder = TextEmbedding(
                        model_name=model_name,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        threads=threads,
                        providers=["CPUExecutionProvider"],
                    )
                except TypeError:
                    self.embedder = TextEmbedding(
                        model_name=model_name,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        threads=threads,
                    )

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

            stored_model = getattr(self.backend, "embed_model", None)
            if stored_model and stored_model != self.embed_model and getattr(self.backend, "data", {}).get("chunks"):
                existing_map = {}
            else:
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
                base_bs = get_settings().embed_batch_size
                new_vecs = _encode_ram_aware(
                    self.embedder,
                    embed_inputs,
                    base_bs,
                    max_chars=self._max_embed_chars,
                    use_cuda=self._use_cuda,
                )
                for idx, vec in zip(missing_indices, new_vecs):
                    resolved_embeddings[idx] = vec

            for chunk, emb in zip(chunks, resolved_embeddings):
                chunk["embedding"] = emb

            data["aliases"] = _extract_structural_aliases(data)
            data["urls"] = list(data.get("urls") or [])
            data["embed_model"] = self.embed_model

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
        stored_model = getattr(self.backend, "embed_model", None)
        if stored_model and stored_model != self.embed_model and getattr(self.backend, "data", {}).get("chunks"):
            existing_map = {}
        else:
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
            data["aliases"] = _extract_structural_aliases(data)
            data["urls"] = list(data.get("urls") or [])
            data["embed_model"] = self.embed_model
            docs.append(data)

        if pending_texts:
            base_bs = get_settings().embed_batch_size
            new_vecs = _encode_ram_aware(
                self.embedder,
                pending_texts,
                base_bs,
                max_chars=self._max_embed_chars,
                use_cuda=self._use_cuda,
            )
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
