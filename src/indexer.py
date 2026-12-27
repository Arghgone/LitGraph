"""CPU ONNX embeddings + commit parsed AST JSONs into Neo4j or local graph store (instrumented)."""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from pathlib import Path

from fastembed import TextEmbedding

from src.config import FASTEMBED_CACHE_DIR, get_settings
from src.graph import GraphBackend, connect_backend, embed_texts
from src.paths import ensure_dirs
from src.telemetry import log_event, timed_span
from src.workspaces import get_workspace_paths

_PAREN_ABBREV_RE = re.compile(r"\(([A-Z][A-Za-z0-9\-]{1,10})\)")
_EMBEDDER_LOCK = threading.RLock()
_EMBEDDER_CACHE: dict[tuple[str, str, int | None], tuple[TextEmbedding, bool]] = {}


def _cuda_provider_available() -> bool:
    try:
        import onnxruntime as ort

        try:
            ort.preload_dlls(directory="")
        except Exception:
            pass
        return "CUDAExecutionProvider" in (ort.get_available_providers() or [])
    except Exception:
        return False


def get_embedder(
    provider_mode: str = "auto",
    gpu_mem_limit: int | None = None,
    *,
    model_name: str | None = None,
) -> TextEmbedding:
    """Thread-safe cached TextEmbedding accessor keyed by (model, resolved_provider, gpu_mem_limit)."""
    settings = get_settings()
    resolved_model = model_name or settings.embed_model
    mode = (provider_mode or "auto").strip().lower()
    if mode == "auto":
        use_cuda_req = settings.llm_n_gpu_layers > 0 and _cuda_provider_available()
        resolved_provider = "cuda" if use_cuda_req else "cpu"
    elif mode == "cuda":
        use_cuda_req = _cuda_provider_available()
        resolved_provider = "cuda" if use_cuda_req else "cpu"
    else:
        use_cuda_req = False
        resolved_provider = "cpu"

    norm_limit = int(gpu_mem_limit) if (resolved_provider == "cuda" and gpu_mem_limit) else None
    cache_key = (resolved_model, resolved_provider, norm_limit)

    with _EMBEDDER_LOCK:
        cached = _EMBEDDER_CACHE.get(cache_key)
        if cached is not None:
            return cached[0]

        FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        threads = min(8, max(2, (os.cpu_count() or 4) // 2))
        use_cuda = False
        emb: TextEmbedding | None = None

        with timed_span(
            "embed.model_load",
            model=resolved_model,
            threads=threads,
            provider_mode=mode,
            cuda=resolved_provider == "cuda",
            gpu_mem_limit_mb=round(norm_limit / (1024 * 1024), 1) if norm_limit else None,
        ) as meta:
            if resolved_provider == "cuda":
                cuda_provider: object = (
                    ("CUDAExecutionProvider", {"gpu_mem_limit": norm_limit})
                    if norm_limit
                    else "CUDAExecutionProvider"
                )
                try:
                    emb = TextEmbedding(
                        model_name=resolved_model,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        providers=[cuda_provider, "CPUExecutionProvider"],
                    )
                    use_cuda = True
                except Exception as exc:
                    meta["cuda_init_error"] = f"{type(exc).__name__}: {exc}"[:200]
                    log_event(
                        "embed.cuda_init_fallback",
                        "warn",
                        model=resolved_model,
                        gpu_mem_limit_mb=round(norm_limit / (1024 * 1024), 1) if norm_limit else None,
                        error=f"{type(exc).__name__}: {exc}"[:240],
                    )
                    use_cuda = False

            if emb is None:
                try:
                    emb = TextEmbedding(
                        model_name=resolved_model,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        threads=threads,
                        providers=["CPUExecutionProvider"],
                    )
                except TypeError:
                    emb = TextEmbedding(
                        model_name=resolved_model,
                        cache_dir=str(FASTEMBED_CACHE_DIR),
                        threads=threads,
                    )
            meta["active_cuda"] = use_cuda

        try:
            setattr(emb, "_litgraph_use_cuda", use_cuda)
            setattr(emb, "_litgraph_provider_key", cache_key)
        except Exception:
            pass
        _EMBEDDER_CACHE[cache_key] = (emb, use_cuda)
        return emb


def is_embedder_cuda(embedder: TextEmbedding) -> bool:
    """Return True if the cached TextEmbedding was initialized with CUDAExecutionProvider."""
    return bool(getattr(embedder, "_litgraph_use_cuda", False))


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


class CorpusIndexer:
    def __init__(
        self,
        backend: GraphBackend | None = None,
        *,
        embedder: TextEmbedding | None = None,
        provider_mode: str = "auto",
        gpu_mem_limit: int | None = None,
    ):
        ensure_dirs()
        self.backend = backend or connect_backend()
        settings = get_settings()
        self.embed_model = settings.embed_model
        self._max_embed_chars = 1000 if "minilm" in self.embed_model.lower() else 1500
        if embedder is not None:
            self.embedder = embedder
        else:
            self.embedder = get_embedder(
                provider_mode=provider_mode,
                gpu_mem_limit=gpu_mem_limit,
                model_name=self.embed_model,
            )
        self._use_cuda = is_embedder_cuda(self.embedder)

    def _encode_with_fallback(self, texts: list[str], base_batch_size: int) -> list[list[float]]:
        if not texts:
            return []
        try:
            return _encode_ram_aware(
                self.embedder,
                texts,
                base_batch_size,
                max_chars=self._max_embed_chars,
                use_cuda=self._use_cuda,
            )
        except Exception as exc:
            if not self._use_cuda:
                raise
            log_event(
                "embed.cuda_fallback_cpu",
                "warn",
                model=self.embed_model,
                chunks=len(texts),
                error=f"{type(exc).__name__}: {exc}"[:240],
            )
            self._use_cuda = False
            self.embedder = get_embedder(provider_mode="cpu", model_name=self.embed_model)
            return _encode_ram_aware(
                self.embedder,
                texts,
                base_batch_size,
                max_chars=self._max_embed_chars,
                use_cuda=False,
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
            existing_map = (
                {}
                if (stored_model and stored_model != self.embed_model)
                else self.backend.existing_embeddings_by_hash(self.embed_model)
            )
            embed_inputs: list[str] = []
            missing_indices: list[int] = []
            resolved_embeddings: list[list[float] | None] = [None] * len(chunks)
            reused_count = 0

            for idx, c in enumerate(chunks):
                txt = c.get("text") or ""
                sec = (c.get("section") or "").strip()
                search_text = f"{title} | {sec}\n{txt}" if sec else f"{title}\n{txt}"
                c["search_text"] = search_text
                h = hashlib.sha256(search_text.encode("utf-8")).hexdigest()
                cached_vec = existing_map.get(h)
                if cached_vec is not None:
                    resolved_embeddings[idx] = cached_vec
                    reused_count += 1
                else:
                    embed_inputs.append(search_text)
                    missing_indices.append(idx)

            if embed_inputs:
                base_bs = get_settings().embed_batch_size
                new_vecs = self._encode_with_fallback(embed_inputs, base_bs)
                for idx, vec in zip(missing_indices, new_vecs):
                    resolved_embeddings[idx] = vec

            for chunk, emb in zip(chunks, resolved_embeddings):
                chunk["embedding"] = emb

            rg_inputs: list[str] = []
            rg_refs: list[dict] = []
            for t in (data.get("tables") or []):
                for rg in (t.get("row_groups") or []):
                    rg_st = f"{title} | {rg.get('caption') or ''} | {rg.get('section') or ''}\n{rg.get('search_text') or rg.get('markdown') or ''}"[:1500]
                    rg["search_text"] = rg_st
                    h = hashlib.sha256(rg_st.encode("utf-8")).hexdigest()
                    cached_vec = existing_map.get(h)
                    if cached_vec is not None:
                        rg["embedding"] = cached_vec
                        reused_count += 1
                    else:
                        rg_inputs.append(rg_st)
                        rg_refs.append(rg)
            if rg_inputs:
                base_bs = get_settings().embed_batch_size
                for rg_obj, vec in zip(rg_refs, self._encode_with_fallback(rg_inputs, base_bs)):
                    rg_obj["embedding"] = vec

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
        existing_map = (
            {}
            if (stored_model and stored_model != self.embed_model)
            else self.backend.existing_embeddings_by_hash(self.embed_model)
        )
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
                sec = (c.get("section") or "").strip()
                search_text = f"{title} | {sec}\n{txt}" if sec else f"{title}\n{txt}"
                c["search_text"] = search_text
                h = hashlib.sha256(search_text.encode("utf-8")).hexdigest()
                cached_vec = existing_map.get(h)
                if cached_vec is not None:
                    c["embedding"] = cached_vec
                    reused_total += 1
                else:
                    pending_texts.append(search_text)
                    pending_refs.append(("c", d_idx, c_idx))
            for t_idx, t in enumerate(data.get("tables") or []):
                for rg_idx, rg in enumerate(t.get("row_groups") or []):
                    rg_st = f"{title} | {rg.get('caption') or ''} | {rg.get('section') or ''}\n{rg.get('search_text') or rg.get('markdown') or ''}"[:1500]
                    rg["search_text"] = rg_st
                    h = hashlib.sha256(rg_st.encode("utf-8")).hexdigest()
                    cached_vec = existing_map.get(h)
                    if cached_vec is not None:
                        rg["embedding"] = cached_vec
                        reused_total += 1
                    else:
                        pending_texts.append(rg_st)
                        pending_refs.append(("rg", d_idx, (t_idx, rg_idx)))
            data["aliases"] = _extract_structural_aliases(data)
            data["urls"] = list(data.get("urls") or [])
            data["embed_model"] = self.embed_model
            docs.append(data)

        if pending_texts:
            base_bs = get_settings().embed_batch_size
            new_vecs = self._encode_with_fallback(pending_texts, base_bs)
            for ref, vec in zip(pending_refs, new_vecs):
                kind, d_idx, loc = ref
                if kind == "c":
                    docs[d_idx]["text_chunks"][loc]["embedding"] = vec
                else:
                    t_i, rg_i = loc
                    docs[d_idx]["tables"][t_i]["row_groups"][rg_i]["embedding"] = vec

        log_event(
            "indexer.batch_embeddings",
            "ok",
            files=len(docs),
            reused_embeddings=reused_total,
            encoded_embeddings=len(pending_texts),
        )

        for data in docs:
            self.backend.index_json(data, save=False)

        if docs:
            self.backend.refresh_internal_links()
            self.backend.reload()
        return len(docs)

    def sync_cache(self, *, force: bool = False) -> int:
        with timed_span("indexer.sync_cache", force=force, backend=self.backend.name) as meta:
            self.init_schema()
            cache_dir = get_workspace_paths()["docling_cache"]
            files = sorted(cache_dir.glob("*.json"))
            if not files:
                print(f"No AST JSON files in {cache_dir}", flush=True)
                meta["synced"] = 0
                return 0

            from src.corpus_db import CHUNKER_VERSION

            if hasattr(self.backend, "get_chunker_version"):
                cur_cv = self.backend.get_chunker_version()
                if cur_cv and cur_cv != CHUNKER_VERSION:
                    print(
                        f"[Indexer] Chunker version changed ({cur_cv} -> {CHUNKER_VERSION}); rebuilding index.",
                        flush=True,
                    )
                    force = True
                    if hasattr(self.backend, "set_chunker_version"):
                        self.backend.set_chunker_version(CHUNKER_VERSION)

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


Neo4jIndexer = CorpusIndexer


def index_cache(*, force: bool = True) -> None:
    indexer = CorpusIndexer()
    try:
        indexer.sync_cache(force=force)
    finally:
        indexer.close()


if __name__ == "__main__":
    index_cache(force=True)
