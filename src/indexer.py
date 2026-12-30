"""CPU ONNX embeddings + commit parsed AST JSONs into Neo4j or local graph store (instrumented)."""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from pathlib import Path

from fastembed import TextEmbedding

from src.config import FASTEMBED_CACHE_DIR, MODELS_DIR, get_settings
from src.graph import GraphBackend, connect_backend, embed_texts
from src.paths import ensure_dirs
from src.telemetry import log_event, timed_span
from src.workspaces import get_workspace_paths

ULTRABERT_QUERY_PROMPT = "Instruct: Given a question, retrieve passages that answer the question\nQuery: "
ULTRABERT_MODEL_ID = "dmis-lab/UltraBERT-Embed-150M"

_PAREN_ABBREV_RE = re.compile(r"\(([A-Z][A-Za-z0-9\-]{1,10})\)")
_EMBEDDER_LOCK = threading.RLock()
_EMBEDDER_CACHE: dict[tuple[str, str, int | None], tuple[object, bool]] = {}


def _resolve_embed_model_name(model_name: str | None = None) -> str:
    if model_name and model_name.strip():
        return model_name.strip()
    env_override = os.getenv("LITGRAPH_EMBED_MODEL", "").strip()
    if env_override:
        return env_override
    return get_settings().embed_model


def _resolve_local_ultrabert_dir(model_name: str) -> Path | None:
    norm = (model_name or "").strip()
    if not norm:
        return None
    low = norm.lower().replace("\\", "/")
    if low in {
        "ultrabert-150m",
        "ultrabert-embed-150m",
        "dmis-lab/ultrabert-embed-150m",
        "pastel-labs/ultrabert-embed-150m-onnx",
        "ultrabert_embed_150m_onnx",
    }:
        cand = MODELS_DIR / "ultrabert_embed_150m_onnx"
        if (cand / "onnx").is_dir() and (cand / "tokenizer.json").is_file():
            return cand
        return None
    p = Path(norm)
    if p.is_dir() and (p / "onnx").is_dir() and (p / "tokenizer.json").is_file():
        return p
    return None


class UltraBertOnnxEmbedder:
    """ONNX Runtime wrapper for UltraBERT-Embed-150M (CLS pooling, L2 norm, asymmetric query prompt)."""

    def __init__(
        self,
        model_dir: Path,
        *,
        use_cuda: bool = True,
        doc_max_length: int = 1024,
        query_max_length: int = 512,
        gpu_mem_limit: int | None = None,
    ) -> None:
        import onnxruntime as ort
        from tokenizers import Tokenizer

        if hasattr(ort, "preload_dlls"):
            try:
                ort.preload_dlls(directory="")
            except Exception:
                pass

        onnx_path = model_dir / "onnx" / "model_fp16.onnx"
        if not onnx_path.is_file():
            onnx_path = model_dir / "onnx" / "model.onnx"
        if not onnx_path.is_file():
            raise FileNotFoundError(f"No ONNX model found under {model_dir / 'onnx'}")

        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        providers: list[object]
        if use_cuda and "CUDAExecutionProvider" in (ort.get_available_providers() or []):
            cuda_opts: dict[str, object] = {"arena_extend_strategy": "kSameAsRequested"}
            if gpu_mem_limit:
                cuda_opts["gpu_mem_limit"] = int(gpu_mem_limit)
            providers = [("CUDAExecutionProvider", cuda_opts), "CPUExecutionProvider"]
        else:
            providers = ["CPUExecutionProvider"]

        self._sess = ort.InferenceSession(str(onnx_path), sess_options=so, providers=providers)
        self._input_names = {i.name for i in self._sess.get_inputs()}
        self._tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
        pad_id = self._tok.token_to_id("[PAD]")
        self._pad_id = 0 if pad_id is None else int(pad_id)
        self.doc_max_length = int(doc_max_length)
        self.query_max_length = int(query_max_length)
        self.dim = 768
        self.model_name = ULTRABERT_MODEL_ID
        self.use_cuda = "CUDAExecutionProvider" in self._sess.get_providers()

    @staticmethod
    def adaptive_batch_size(max_len: int) -> int:
        if max_len <= 256:
            return 32
        if max_len <= 512:
            return 16
        if max_len <= 1024:
            return 8
        return 4

    def _encode_batch(self, texts: list[str], *, max_length: int, is_query: bool, batch_size: int | None = None):
        import numpy as np

        if not texts:
            return np.empty((0, self.dim), dtype=np.float32)
        prefixed = [f"{ULTRABERT_QUERY_PROMPT}{t}" for t in texts] if is_query else list(texts)
        self._tok.enable_truncation(max_length=max_length)
        self._tok.no_padding()
        encs = self._tok.encode_batch(prefixed)
        order = sorted(range(len(encs)), key=lambda i: len(encs[i].ids))
        out = np.zeros((len(encs), self.dim), dtype=np.float32)
        pos = 0
        while pos < len(order):
            if batch_size is not None and batch_size > 0:
                cap = int(batch_size)
            else:
                cap = self.adaptive_batch_size(len(encs[order[pos]].ids))
                probe_end = min(len(order), pos + cap)
                cap = min(cap, self.adaptive_batch_size(len(encs[order[probe_end - 1]].ids)))
            idxs = order[pos : pos + max(1, cap)]
            sub = [encs[i] for i in idxs]
            mlen = max(len(e.ids) for e in sub)
            ids = np.full((len(sub), mlen), self._pad_id, dtype=np.int64)
            mask = np.zeros((len(sub), mlen), dtype=np.int64)
            for j, e in enumerate(sub):
                length = len(e.ids)
                ids[j, :length] = e.ids
                mask[j, :length] = e.attention_mask
            feeds = {k: v for k, v in {"input_ids": ids, "attention_mask": mask}.items() if k in self._input_names}
            arr = self._sess.run(None, feeds)[0]
            pooled = arr[:, 0, :].astype(np.float32) if arr.ndim == 3 else np.asarray(arr, dtype=np.float32)
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            norms[norms == 0.0] = 1.0
            pooled = pooled / norms
            for j, orig_i in enumerate(idxs):
                out[orig_i] = pooled[j]
            pos += len(idxs)
        return out

    def embed(self, texts: list[str], batch_size: int | None = None):
        return self._encode_batch(texts, max_length=self.doc_max_length, is_query=False, batch_size=batch_size)

    def embed_queries(self, texts: list[str], batch_size: int | None = None):
        return self._encode_batch(texts, max_length=self.query_max_length, is_query=True, batch_size=batch_size)

    def close(self) -> None:
        """Explicitly release the ONNX Runtime session and its CUDA arena."""
        self._sess = None
        self.use_cuda = False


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
):
    """Thread-safe cached embedder accessor keyed by (model, resolved_provider, gpu_mem_limit)."""
    settings = get_settings()
    resolved_model = _resolve_embed_model_name(model_name)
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

        ub_dir = _resolve_local_ultrabert_dir(resolved_model)
        if ub_dir is not None:
            doc_ml = int(os.getenv("LITGRAPH_EMBED_DOC_MAX_LENGTH", "1024") or 1024)
            q_ml = int(os.getenv("LITGRAPH_EMBED_QUERY_MAX_LENGTH", "512") or 512)
            try:
                with timed_span(
                    "embed.model_load",
                    model=resolved_model,
                    backend="ultrabert_onnx",
                    cuda=resolved_provider == "cuda",
                ) as meta:
                    ub = UltraBertOnnxEmbedder(
                        ub_dir,
                        use_cuda=(resolved_provider == "cuda"),
                        doc_max_length=doc_ml,
                        query_max_length=q_ml,
                        gpu_mem_limit=norm_limit,
                    )
                    meta["active_cuda"] = ub.use_cuda
                setattr(ub, "_litgraph_use_cuda", ub.use_cuda)
                setattr(ub, "_litgraph_provider_key", cache_key)
                _EMBEDDER_CACHE[cache_key] = (ub, ub.use_cuda)
                return ub
            except Exception as exc:
                log_event(
                    "embed.ultrabert_init_fallback",
                    "warn",
                    model=resolved_model,
                    error=f"{type(exc).__name__}: {exc}"[:240],
                )
                resolved_model = "BAAI/bge-small-en-v1.5"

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


def release_embedder(embedder: object | None = None) -> int:
    """Release an ephemeral embedder (or all cached CUDA embedders) and reclaim its VRAM arena.

    CPU query embedders are preserved when `embedder is None` so live query latency stays fast.
    """
    import gc
    import sys

    released = 0
    to_close: list[object] = []
    with _EMBEDDER_LOCK:
        if embedder is not None:
            key = getattr(embedder, "_litgraph_provider_key", None)
            if key is not None and _EMBEDDER_CACHE.get(key, (None, False))[0] is embedder:
                _EMBEDDER_CACHE.pop(key, None)
            else:
                for k, (cached_emb, _) in list(_EMBEDDER_CACHE.items()):
                    if cached_emb is embedder:
                        _EMBEDDER_CACHE.pop(k, None)
            to_close.append(embedder)
            released = 1
        else:
            for k, (cached_emb, is_cuda) in list(_EMBEDDER_CACHE.items()):
                if is_cuda or is_embedder_cuda(cached_emb):  # type: ignore[arg-type]
                    _EMBEDDER_CACHE.pop(k, None)
                    to_close.append(cached_emb)
                    released += 1

    for obj in to_close:
        close_fn = getattr(obj, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass
        for attr in ("_sess", "model"):
            if hasattr(obj, attr):
                try:
                    setattr(obj, attr, None)
                except Exception:
                    pass
    to_close.clear()

    if released > 0:
        gc.collect()
        _torch = sys.modules.get("torch")
        if _torch is not None:
            try:
                if _torch.cuda.is_available():
                    _torch.cuda.empty_cache()
            except Exception:
                pass
    return released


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


def _estimate_tokens(text: str, *, max_tokens: int = 1024) -> int:
    """Conservative ~3 chars/token estimate clamped to [1, max_tokens]."""
    return min(max_tokens, max(1, (len(text) + 2) // 3))


def _encode_ram_aware(
    embedder,
    texts: list[str],
    base_batch_size: int,
    *,
    max_chars: int = 1500,
    use_cuda: bool = False,
    cuda_batch_cap: int | None = None,
    cuda_token_budget: int | None = None,
    progress_cb=None,
) -> list[list[float]]:
    """Length-sort, truncate to max_chars, and encode using dynamic token-budget batching on CUDA."""
    if not texts:
        return []
    truncated = [t[:max_chars] for t in texts]
    order = sorted(range(len(truncated)), key=lambda i: len(truncated[i]))
    sorted_texts = [truncated[i] for i in order]

    # Dynamic token-budget batching on CUDA (keeps original input order via `order`).
    token_budget = cuda_token_budget
    bs_cap = cuda_batch_cap
    if use_cuda:
        if token_budget is None or bs_cap is None:
            try:
                from src.server_manager import get_gpu_vram_info

                free_mb = get_gpu_vram_info().get("free_mb")
                if isinstance(free_mb, int) and free_mb >= 2800:
                    token_budget = token_budget or 4096
                else:
                    token_budget = token_budget or 3072
            except Exception:
                token_budget = token_budget or 3072
            bs_cap = bs_cap or 16
        token_budget = max(512, int(token_budget))
        bs_cap = max(1, min(16, int(bs_cap)))

    sorted_vecs: list[list[float]] = []
    idx = 0
    total_units = len(sorted_texts)
    while idx < total_units:
        if use_cuda:
            # Grow batch while padded token cost (count * max_seq_len_in_batch) fits within budget.
            cur_max_tok = _estimate_tokens(sorted_texts[idx])
            end = idx + 1
            while end < total_units and (end - idx) < bs_cap:  # type: ignore[operator]
                next_max_tok = max(cur_max_tok, _estimate_tokens(sorted_texts[end]))
                if next_max_tok * (end - idx + 1) > token_budget:  # type: ignore[operator]
                    break
                cur_max_tok = next_max_tok
                end += 1
            bs = end - idx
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
        if progress_cb is not None:
            try:
                progress_cb({
                    "stage": "embed",
                    "embedded_units": idx,
                    "total_units": total_units,
                })
            except Exception:
                pass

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
        self._gpu_mem_limit = gpu_mem_limit
        self._provider_mode = provider_mode
        self._last_oom_retries = 0

    def _encode_with_fallback(self, texts: list[str], base_batch_size: int, *, progress_cb=None) -> list[list[float]]:
        if not texts:
            return []
        self._last_oom_retries = 0
        if not self._use_cuda:
            return _encode_ram_aware(
                self.embedder,
                texts,
                base_batch_size,
                max_chars=self._max_embed_chars,
                use_cuda=False,
                progress_cb=progress_cb,
            )

        # Retry on CUDA by halving batch cap & token budget down to bs=1 BEFORE ever falling back to CPU.
        try:
            from src.server_manager import get_gpu_vram_info

            free_mb = get_gpu_vram_info().get("free_mb")
            token_budget = 4096 if (isinstance(free_mb, int) and free_mb >= 2800) else 3072
        except Exception:
            token_budget = 3072
        batch_cap = 16
        last_exc: Exception | None = None

        while batch_cap >= 1:
            try:
                return _encode_ram_aware(
                    self.embedder,
                    texts,
                    base_batch_size,
                    max_chars=self._max_embed_chars,
                    use_cuda=True,
                    cuda_batch_cap=batch_cap,
                    cuda_token_budget=token_budget,
                    progress_cb=progress_cb,
                )
            except Exception as exc:
                last_exc = exc
                if batch_cap == 1:
                    break
                self._last_oom_retries += 1
                next_cap = max(1, batch_cap // 2)
                next_budget = max(512, token_budget // 2)
                log_event(
                    "embed.cuda_oom_retry",
                    "warn",
                    model=self.embed_model,
                    chunks=len(texts),
                    prev_batch_cap=batch_cap,
                    next_batch_cap=next_cap,
                    prev_token_budget=token_budget,
                    next_token_budget=next_budget,
                    retry=self._last_oom_retries,
                    error=f"{type(exc).__name__}: {exc}"[:200],
                )
                try:
                    import gc
                    import sys

                    gc.collect()
                    _torch = sys.modules.get("torch")
                    if _torch is not None and _torch.cuda.is_available():
                        _torch.cuda.empty_cache()
                except Exception:
                    pass
                batch_cap = next_cap
                token_budget = next_budget

        log_event(
            "embed.cuda_fallback_cpu",
            "warn",
            model=self.embed_model,
            chunks=len(texts),
            oom_retries=self._last_oom_retries,
            error=f"{type(last_exc).__name__}: {last_exc}"[:240] if last_exc else "unknown",
        )
        self._use_cuda = False
        self.embedder = get_embedder(provider_mode="cpu", model_name=self.embed_model)
        return _encode_ram_aware(
            self.embedder,
            texts,
            base_batch_size,
            max_chars=self._max_embed_chars,
            use_cuda=False,
            progress_cb=progress_cb,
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

    def index_files(self, json_paths: list[str | Path], *, progress_cb=None) -> int:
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

        import time as _t_emb

        t_emb0 = _t_emb.perf_counter()
        if pending_texts:
            base_bs = get_settings().embed_batch_size
            if progress_cb is not None:
                try:
                    progress_cb({
                        "stage": "embed",
                        "embedded_units": 0,
                        "total_units": len(pending_texts),
                        "embedded_files": 0,
                        "total_files": len(docs),
                    })
                except Exception:
                    pass
            new_vecs = self._encode_with_fallback(pending_texts, base_bs, progress_cb=progress_cb)
            for ref, vec in zip(pending_refs, new_vecs):
                kind, d_idx, loc = ref
                if kind == "c":
                    docs[d_idx]["text_chunks"][loc]["embedding"] = vec
                else:
                    t_i, rg_i = loc
                    docs[d_idx]["tables"][t_i]["row_groups"][rg_i]["embedding"] = vec
        emb_elapsed = max(0.001, _t_emb.perf_counter() - t_emb0)
        active_provider = "CUDAExecutionProvider" if self._use_cuda else "CPUExecutionProvider"
        chunks_per_s = round(len(pending_texts) / emb_elapsed, 1) if pending_texts else 0.0
        cap_mb_str = (
            f"{round(self._gpu_mem_limit / (1024 * 1024))}MB"
            if isinstance(self._gpu_mem_limit, int) and self._gpu_mem_limit > 0
            else "uncapped"
        )
        print(
            f"[EMBED] model={self.embed_model} active_provider={active_provider} "
            f"tier={self._provider_mode} cap_mb={cap_mb_str} chunks={len(pending_texts)} "
            f"elapsed_s={emb_elapsed:.2f} chunks/s={chunks_per_s} oom_retries={self._last_oom_retries}",
            flush=True,
        )

        log_event(
            "indexer.batch_embeddings",
            "ok",
            files=len(docs),
            reused_embeddings=reused_total,
            encoded_embeddings=len(pending_texts),
            provider=active_provider,
            cap_mb=cap_mb_str,
            oom_retries=self._last_oom_retries,
            chunks_per_s=chunks_per_s,
            elapsed_s=round(emb_elapsed, 3),
        )

        for f_idx, data in enumerate(docs, start=1):
            self.backend.index_json(data, save=False)
            if progress_cb is not None:
                try:
                    progress_cb({
                        "stage": "embed",
                        "embedded_units": len(pending_texts),
                        "total_units": len(pending_texts),
                        "embedded_files": f_idx,
                        "total_files": len(docs),
                        "paper_id": str(data.get("file_name") or ""),
                    })
                except Exception:
                    pass

        if docs:
            if progress_cb is not None:
                try:
                    progress_cb({
                        "stage": "graph_links",
                        "embedded_units": len(pending_texts),
                        "total_units": len(pending_texts),
                        "embedded_files": len(docs),
                        "total_files": len(docs),
                    })
                except Exception:
                    pass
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
