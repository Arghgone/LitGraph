"""CPU ONNX Cross-Encoder reranker with MMR semantic deduplication & sigmoid calibration."""

from __future__ import annotations

import math
import os
import re
import threading
import time
from collections import Counter
from pathlib import Path
from typing import Any

from src.config import FASTEMBED_CACHE_DIR, MODELS_DIR, get_settings
from src.telemetry import log_event, timed_span

MD_SEP_LINE_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$")
_WORD_RE = re.compile(r"[a-z0-9]+")
_RERANKER_LOCK = threading.RLock()
_RERANKER_CACHE: dict[tuple[str, bool], "LitGraphReranker"] = {}
DEFAULT_MINILM_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2"


def _sigmoid(logit: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-20.0, min(20.0, logit))))


def _prob_to_logit(prob: float, *, eps: float = 1e-6) -> float:
    p = max(eps, min(1.0 - eps, float(prob)))
    return math.log(p / (1.0 - p))


def _resolve_reranker_model_name(model_name: str | None = None) -> str:
    """Resolve explicit model_name > LITGRAPH_RERANKER_MODEL > settings.reranker_model."""
    if model_name and model_name.strip():
        return model_name.strip()
    env_override = os.getenv("LITGRAPH_RERANKER_MODEL", "").strip()
    if env_override:
        return env_override
    return get_settings().reranker_model


def _resolve_local_ettin_dir(model_name: str) -> Path | None:
    """Return local Ettin/ModernBERT ONNX directory when model_name selects it."""
    norm = (model_name or "").strip()
    if not norm:
        return None
    low = norm.lower().replace("\\", "/")
    if low in {
        "ettin-reranker-150m-v1",
        "cross-encoder/ettin-reranker-150m-v1",
        "ettin_reranker_150m_v1",
    }:
        cand = MODELS_DIR / "ettin_reranker_150m_v1"
        if (cand / "onnx").is_dir() and (cand / "tokenizer.json").is_file():
            return cand
        return None
    p = Path(norm)
    if p.is_dir() and (p / "onnx").is_dir() and (p / "tokenizer.json").is_file():
        return p
    return None


def _filter_onnx_inputs(feeds: dict[str, Any], expected_names: set[str]) -> dict[str, Any]:
    """Keep only inputs declared by session.get_inputs() (ModernBERT omits token_type_ids)."""
    return {k: v for k, v in feeds.items() if k in expected_names}


def _map_rerank_scores(
    raw_score: float,
    *,
    is_probability: bool,
    logit_bias: float = 0.0,
    logit_scale: float = 1.0,
) -> tuple[float, float]:
    """Return (cal_logit, confidence) on a unified MiniLM-compatible logit scale with confidence=sigmoid(cal_logit)."""
    val = float(raw_score)
    if not math.isfinite(val):
        return -20.0, 0.0
    if is_probability:
        conf = max(0.0, min(1.0, val))
        logit = _prob_to_logit(conf)
        return logit, conf
    scale = max(0.05, float(logit_scale))
    cal_logit = (val - float(logit_bias)) * scale
    conf = _sigmoid(cal_logit)
    return cal_logit, conf


def _gelu_np(x: Any) -> Any:
    """Exact GELU activation in NumPy (matching torch.nn.GELU)."""
    import numpy as np

    vec_erf = np.vectorize(math.erf, otypes=[np.float32])
    return 0.5 * x * (1.0 + vec_erf(x / math.sqrt(2.0)))


class _EttinHead:
    """NumPy implementation of Ettin/ModernBERT modules.json scoring head."""

    def __init__(self, model_dir: Path) -> None:
        import numpy as np
        from safetensors.numpy import load_file

        d2 = load_file(str(model_dir / "2_Dense" / "model.safetensors"))
        ln = load_file(str(model_dir / "3_LayerNorm" / "model.safetensors"))
        d4 = load_file(str(model_dir / "4_Dense" / "model.safetensors"))
        self.w2 = d2["linear.weight"].astype(np.float32)
        self.ln_w = ln.get("norm.weight", ln.get("weight")).astype(np.float32)
        self.ln_b = ln.get("norm.bias", ln.get("bias")).astype(np.float32)
        self.w4 = d4["linear.weight"].astype(np.float32)
        self.b4 = d4["linear.bias"].astype(np.float32)

    def __call__(self, last_hidden: Any) -> Any:
        import numpy as np

        x = last_hidden[:, 0, :].astype(np.float32)
        x = _gelu_np(x @ self.w2.T)
        mean = x.mean(axis=-1, keepdims=True)
        var = x.var(axis=-1, keepdims=True)
        x = (x - mean) / np.sqrt(var + 1e-5)
        x = x * self.ln_w + self.ln_b
        return (x @ self.w4.T + self.b4).reshape(-1)


class _EttinOnnxCrossEncoder:
    """GPU ONNX Runtime cross-encoder wrapper for ModernBERT/Ettin with dynamic padding."""

    def __init__(self, model_dir: Path, *, max_length: int = 1024) -> None:
        import onnxruntime as ort
        from tokenizers import Tokenizer

        if hasattr(ort, "preload_dlls"):
            try:
                ort.preload_dlls(directory="")
            except Exception:
                pass

        onnx_path = model_dir / "onnx" / "model_O4.onnx"
        if not onnx_path.is_file():
            onnx_path = model_dir / "onnx" / "model.onnx"
        if not onnx_path.is_file():
            raise FileNotFoundError(f"No ONNX model found under {model_dir / 'onnx'}")

        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self._sess = ort.InferenceSession(
            str(onnx_path),
            sess_options=so,
            providers=[
                ("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested"}),
                "CPUExecutionProvider",
            ],
        )
        if "CUDAExecutionProvider" not in self._sess.get_providers():
            raise RuntimeError(f"CUDAExecutionProvider unavailable for Ettin ONNX: {self._sess.get_providers()}")

        self._input_names = {i.name for i in self._sess.get_inputs()}
        out_shape = self._sess.get_outputs()[0].shape
        self._head = _EttinHead(model_dir) if len(out_shape) == 3 else None
        self._tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
        self._pad_id = self._tok.token_to_id("[PAD]")
        if self._pad_id is None:
            self._pad_id = 0
        self.max_length = int(max_length)
        self.onnx_path = onnx_path
        self.is_probability = False
        # Exact mean/std moment-matched against MiniLM on 20 Dev queries (bias=7.6061, scale=1.9006)
        self.logit_bias = float(os.getenv("LITGRAPH_RERANKER_LOGIT_BIAS", "7.6061") or 7.6061)
        self.logit_scale = float(os.getenv("LITGRAPH_RERANKER_LOGIT_SCALE", "1.9006") or 1.9006)
        self.doc_max_chars = int(os.getenv("LITGRAPH_RERANKER_DOC_MAX_CHARS", "720") or 720)
        self.manages_batching = True

    def _run_encoded_batch(self, encs: list[Any]) -> list[float]:
        import numpy as np

        max_len = max(len(e.ids) for e in encs)
        bs = len(encs)
        input_ids = np.full((bs, max_len), self._pad_id, dtype=np.int64)
        attention_mask = np.zeros((bs, max_len), dtype=np.int64)
        token_type_ids = np.zeros((bs, max_len), dtype=np.int64)
        for i, e in enumerate(encs):
            length = len(e.ids)
            input_ids[i, :length] = e.ids
            attention_mask[i, :length] = e.attention_mask
        feeds = _filter_onnx_inputs(
            {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
                "token_type_ids": token_type_ids,
            },
            self._input_names,
        )
        arr = self._sess.run(None, feeds)[0]
        if arr.ndim == 3 and self._head is not None:
            scores = self._head(arr)
        else:
            scores = np.asarray(arr, dtype=np.float32).reshape(-1)
        return [float(s) if math.isfinite(float(s)) else -20.0 for s in scores]

    @staticmethod
    def _adaptive_batch_size(max_len: int) -> int:
        if max_len <= 384:
            return 16
        if max_len <= 640:
            return 8
        return 4

    def rerank(self, query: str, documents: list[str], batch_size: int | None = None) -> list[float]:
        if not documents:
            return []
        self._tok.enable_truncation(max_length=self.max_length)
        self._tok.no_padding()
        encs = self._tok.encode_batch([(query, d) for d in documents])
        # Sort by exact token length and pick adaptive VRAM-safe micro-batch size by chunk length
        order = sorted(range(len(encs)), key=lambda i: len(encs[i].ids))
        out = [-20.0] * len(encs)
        pos = 0
        while pos < len(order):
            cap = int(batch_size) if batch_size is not None else self._adaptive_batch_size(len(encs[order[pos]].ids))
            # If the next item in the sorted window jumps into a larger length tier, tighten cap immediately
            probe_end = min(len(order), pos + cap)
            tier_max = len(encs[order[probe_end - 1]].ids)
            if batch_size is None:
                cap = min(cap, self._adaptive_batch_size(tier_max))
            idxs = order[pos : pos + max(1, cap)]
            sub_scores = self._run_encoded_batch([encs[i] for i in idxs])
            for idx, sc in zip(idxs, sub_scores):
                out[idx] = sc
            pos += len(idxs)
        return out


def _text_cosine(a: Counter[str], b: Counter[str]) -> float:
    if not a or not b:
        return 0.0
    common = set(a) & set(b)
    if not common:
        return 0.0
    dot = sum(a[k] * b[k] for k in common)
    na = math.sqrt(sum(v * v for v in a.values()))
    nb = math.sqrt(sum(v * v for v in b.values()))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (na * nb)


def _compact_table_for_ce(tbl: str, *, max_chars: int = 950) -> str:
    """Strip Markdown divider lines and cap length for cross-attention."""
    cleaned_lines = [
        re.sub(r"\s+", " ", ln).strip()
        for ln in tbl.splitlines()
        if ln.strip() and not MD_SEP_LINE_RE.match(ln)
    ]
    compact = "\n".join(cleaned_lines)
    if len(compact) <= max_chars:
        return compact
    head = compact[: int(max_chars * 0.60)].rstrip()
    tail = compact[-int(max_chars * 0.35) :].lstrip()
    return f"{head}\n...\n{tail}"


def _query_centered_window(text: str, query: str, max_chars: int = 560) -> str:
    txt = (text or "").strip()
    if len(txt) <= max_chars:
        return txt
    q_terms = [t for t in _WORD_RE.findall((query or "").lower()) if len(t) >= 3]
    if not q_terms:
        return txt[:max_chars]
    low = txt.lower()
    best_pos = 0
    best_hits = -1
    step = 80
    for start in range(0, max(1, len(txt) - max_chars + 1), step):
        seg = low[start : start + max_chars]
        hits = sum(1 for t in q_terms if t in seg)
        if hits > best_hits:
            best_hits = hits
            best_pos = start
    if best_hits <= 0:
        return txt[:max_chars]
    return txt[best_pos : best_pos + max_chars]


def _build_candidate_doc(
    rec: dict,
    query: str = "",
    *,
    max_chars: int = 720,
    use_table_spillover: bool = False,
) -> str:
    """Assemble a query-centered passage + table snippet capped at max_chars (720 for MiniLM, 3600 for Ettin)."""
    parts: list[str] = []
    title = (rec.get("paper_title") or rec.get("paper_id") or "").strip()
    section = (rec.get("section") or "").strip()
    page_no = rec.get("page_no") or 1

    header = f"Paper: {title[:80]}"
    if section:
        header += f" | Section: {section[:50]}"
    header += f" | Page {page_no}"
    parts.append(header)

    text = (rec.get("text") or "").strip()
    tbl = (rec.get("table_markdown") or "").strip()

    if max_chars > 720 or not use_table_spillover:
        # Phase 2B exact budget for LOCAL single-doc mode (or large context models)
        text_cap = max(560, int(max_chars * 0.78)) if max_chars > 720 else 560
        tbl_cap = max(420, int(max_chars * 0.35)) if max_chars > 720 else 420
    else:
        # Spillover budget inside 720 chars (MULTI_PAPER / GLOBAL only): 60/40 base split with rollover
        avail = max(160, max_chars - len(header) - 10)
        if tbl and text:
            sep_len = 8  # "\nTable:\n"
            eff = max(120, avail - sep_len)
            text_base = int(eff * 0.60)
            tbl_base = eff - text_base
            text_unused = max(0, text_base - len(text))
            tbl_unused = max(0, tbl_base - len(tbl))
            text_cap = min(eff, text_base + tbl_unused)
            tbl_cap = min(eff, tbl_base + text_unused)
        elif tbl:
            text_cap = 0
            tbl_cap = min(680, avail)
        else:
            text_cap = min(680, avail)
            tbl_cap = 0

    if text and text_cap > 0:
        parts.append(_query_centered_window(text, query, max_chars=text_cap))

    if tbl and tbl_cap > 0:
        parts.append(f"Table:\n{_compact_table_for_ce(tbl, max_chars=tbl_cap)}")

    figs = rec.get("figure_captions") or []
    if figs:
        parts.append("Figures: " + "; ".join(figs[:1])[:100])

    return "\n".join(parts)[:max_chars]


def _cap_per_doc_pool(records: list[dict], max_cands: int = 20, max_per_doc: int = 8) -> list[dict]:
    """Keep top WRRF hits intact while ensuring no single document takes all slots when other docs also rank high."""
    distinct_docs = {str(r.get("paper_id") or "") for r in records if r.get("paper_id")}
    if len(distinct_docs) <= 1 or len(records) <= max_cands:
        return records[:max_cands]
    top10_docs = {str(r.get("paper_id") or "") for r in records[:10] if r.get("paper_id")}
    effective_cap = 5 if len(top10_docs) >= 3 else (7 if len(top10_docs) == 2 else 10)
    picked: list[dict] = []
    picked_ids: set[int] = set()
    doc_counts: dict[str, int] = {}
    for r in records:
        if len(picked) >= max_cands:
            break
        pid = str(r.get("paper_id") or "")
        if doc_counts.get(pid, 0) >= effective_cap:
            continue
        picked.append(r)
        picked_ids.add(id(r))
        doc_counts[pid] = doc_counts.get(pid, 0) + 1
    if len(picked) < max_cands:
        for r in records:
            if len(picked) >= max_cands:
                break
            if id(r) not in picked_ids:
                picked.append(r)
                picked_ids.add(id(r))
    return picked


def _table_data_row_count(md_str: str) -> int:
    pipe_lines = [ln.strip() for ln in (md_str or "").splitlines() if ln.strip().startswith("|")]
    if not pipe_lines:
        return 0
    sep_found = any(MD_SEP_LINE_RE.match(ln) for ln in pipe_lines[1:3])
    return max(0, len(pipe_lines) - (2 if sep_found else 1))


def _expandable_table_key(item: dict) -> tuple[str, str] | None:
    """Return (paper_id, table_id) when a row_group will expand to its full table at synthesis time."""
    if not item.get("is_row_group"):
        return None
    t_id = str(item.get("table_id") or "").strip()
    if not t_id:
        return None
    full_md = str(item.get("full_table_md") or "").strip()
    if not full_md or len(full_md) > 2400 or _table_data_row_count(full_md) > 24:
        return None
    return (str(item.get("paper_id") or ""), t_id)


def _select_score_driven(
    pool_sorted: list[dict],
    top_k: int,
    max_per_page: int = 2,
    doc_margin: float = 2.5,
    num_subclauses: int = 0,
) -> list[dict]:
    """Agnostic diversity + xQuAD sub-clause aspect selection driven purely by cross-encoder logits."""
    if not pool_sorted:
        return []
    top1 = float(pool_sorted[0].get("rerank_score", 0.0))
    floor = max(-2.0, top1 - doc_margin)

    best_per_doc: dict[str, float] = {}
    for r in pool_sorted:
        pid = str(r.get("paper_id") or "")
        if not pid or pid == "knowledge-graph":
            continue
        sc = float(r.get("rerank_score", -99.0))
        if pid not in best_per_doc or sc > best_per_doc[pid]:
            best_per_doc[pid] = sc

    competitive_docs = [
        pid for pid, sc in sorted(best_per_doc.items(), key=lambda kv: kv[1], reverse=True)
        if sc >= floor
    ][:4]

    chosen: list[dict] = []
    seen_ids: set[int] = set()
    page_counts: dict[tuple[str, int], int] = {}
    selected_expandable_tables: set[tuple[str, str]] = set()
    sel_vecs: list[Counter] = []
    cap = max_per_page if (max_per_page is not None and max_per_page > 0) else 10**6

    def _try_add(r: dict) -> bool:
        if id(r) in seen_ids:
            return False
        tkey = _expandable_table_key(r)
        if tkey is not None and tkey in selected_expandable_tables:
            return False
        pk = (str(r.get("paper_id") or ""), int(r.get("page_no") or 0))
        if page_counts.get(pk, 0) >= cap:
            return False
        v = Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
        if any(_text_cosine(v, sv) > 0.82 for sv in sel_vecs):
            return False
        chosen.append(r)
        seen_ids.add(id(r))
        if tkey is not None:
            selected_expandable_tables.add(tkey)
        page_counts[pk] = page_counts.get(pk, 0) + 1
        sel_vecs.append(v)
        return True

    # 1. Aspect guarantee (xQuAD-style): top-1 winner per sub-clause (if logit >= -1.5)
    max_q_len = max((len(r.get("_q_scores") or []) for r in pool_sorted), default=0)
    n_sub = max(num_subclauses, max(0, max_q_len - 1))
    if n_sub >= 1:
        for ci in range(1, n_sub + 1):
            if len(chosen) >= top_k:
                break
            clause_cands = [
                r for r in pool_sorted
                if isinstance(r.get("_q_scores"), list) and len(r["_q_scores"]) > ci and float(r["_q_scores"][ci]) >= -1.5
            ]
            clause_cands.sort(key=lambda r: float(r["_q_scores"][ci]), reverse=True)
            for r in clause_cands:
                if _try_add(r):
                    break

    # 2. Competitive-document guarantee (only when >= 2 papers genuinely scored well)
    if len(competitive_docs) >= 2:
        per_doc_guarantee = 2 if len(competitive_docs) <= 3 and top_k >= 6 else 1
        for _ in range(per_doc_guarantee):
            for pid in competitive_docs:
                if len(chosen) >= top_k:
                    break
                for r in pool_sorted:
                    if r.get("paper_id") == pid and _try_add(r):
                        break

    # 3. Fill remaining slots strictly by descending cross-encoder score
    for r in pool_sorted:
        if len(chosen) >= top_k:
            break
        _try_add(r)

    chosen.sort(key=lambda r: float(r.get("rerank_score", -99.0)), reverse=True)
    return chosen[:top_k]


def _select_multi_paper_balanced(
    pool_sorted: list[dict],
    targets: list[str],
    top_k: int,
    min_per_paper: int,
    max_per_page: int,
) -> list[dict]:
    chosen: list[dict] = []
    seen_ids: set[int] = set()
    page_counts: dict[tuple[str, int], int] = {}
    selected_expandable_tables: set[tuple[str, str]] = set()
    sel_vecs: list[Counter] = []
    cap = max_per_page if (max_per_page is not None and max_per_page > 0) else 10**6

    def _try_add(r: dict) -> bool:
        if id(r) in seen_ids:
            return False
        tkey = _expandable_table_key(r)
        if tkey is not None and tkey in selected_expandable_tables:
            return False
        pk = (str(r.get("paper_id") or ""), int(r.get("page_no") or 0))
        if page_counts.get(pk, 0) >= cap:
            return False
        v = Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
        if any(_text_cosine(v, sv) > 0.90 for sv in sel_vecs):
            return False
        chosen.append(r)
        seen_ids.add(id(r))
        if tkey is not None:
            selected_expandable_tables.add(tkey)
        page_counts[pk] = page_counts.get(pk, 0) + 1
        sel_vecs.append(v)
        return True

    # Pass 1: Guarantee up to min_per_paper top-scoring chunks for every target paper
    for _round_i in range(min_per_paper):
        for pid in targets:
            if len(chosen) >= top_k:
                break
            for r in pool_sorted:
                if r.get("paper_id") == pid and _try_add(r):
                    break

    # Pass 2: Fill remaining slots by global cross-encoder score
    for r in pool_sorted:
        if len(chosen) >= top_k:
            break
        _try_add(r)
    return chosen[:top_k]


def _select_with_mmr(
    scored: list[dict],
    *,
    top_k: int,
    dup_cosine: float = 0.90,
    max_per_page: int | None = None,
) -> list[dict]:
    """Select top_k diverse candidates via lightweight cosine dedup (> 0.90) + soft max_per_page cap."""
    if not scored:
        return []
    tf_vecs = [
        Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
        for r in scored
    ]
    selected: list[dict] = []
    selected_vecs: list[Counter[str]] = []
    skipped_for_page_cap: list[dict] = []
    page_counts: dict[tuple[str, int], int] = {}
    selected_expandable_tables: set[tuple[str, str]] = set()
    enforce_cap = max_per_page is not None and max_per_page > 0

    for rec, vec in zip(scored, tf_vecs):
        if len(selected) >= top_k:
            break
        tkey = _expandable_table_key(rec)
        if tkey is not None and tkey in selected_expandable_tables:
            continue
        if any(_text_cosine(vec, sv) > dup_cosine for sv in selected_vecs):
            continue
        pkey = (str(rec.get("paper_id") or ""), int(rec.get("page_no", 0) or 0))
        if enforce_cap and page_counts.get(pkey, 0) >= max_per_page:
            skipped_for_page_cap.append(rec)
            continue
        selected.append(rec)
        selected_vecs.append(vec)
        if tkey is not None:
            selected_expandable_tables.add(tkey)
        page_counts[pkey] = page_counts.get(pkey, 0) + 1

    # Soft fallback: never starve short/single-page PDFs if page cap left slots unfilled
    if enforce_cap and len(selected) < top_k and skipped_for_page_cap:
        for rec in skipped_for_page_cap:
            if len(selected) >= top_k:
                break
            selected.append(rec)
    return selected


class LitGraphReranker:
    """Lazy-loading FastEmbed TextCrossEncoder wrapper with MMR dedup & sigmoid confidence gating."""

    def __init__(self, model_name: str | None = None, *, enabled: bool | None = None):
        s = get_settings()
        self.model_name = _resolve_reranker_model_name(model_name)
        self.enabled = s.reranker_enabled if enabled is None else enabled
        self.default_max_per_page = s.reranker_max_per_page
        self._encoder: Any = None
        self._load_failed = False
        self._is_probability = False
        self._logit_bias = 0.0
        self._logit_scale = 1.0
        self._lock = threading.RLock()

    def _ensure_loaded(self) -> Any | None:
        if not self.enabled or self._load_failed:
            return None
        if self._encoder is not None:
            return self._encoder

        with self._lock:
            if not self.enabled or self._load_failed:
                return None
            if self._encoder is not None:
                return self._encoder

            # Physical-core count avoids hyperthread oversubscription on CPU ONNX
            threads = min(8, max(2, (os.cpu_count() or 4) // 2))
            FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            req_dev = os.getenv("LITGRAPH_RERANKER_DEVICE", "auto").strip().lower()
            use_cuda = False
            if req_dev != "cpu":
                try:
                    import onnxruntime as ort

                    if "CUDAExecutionProvider" in ort.get_available_providers():
                        if req_dev == "cuda":
                            use_cuda = True
                        else:
                            # Auto: only use GPU when >= 512 MB VRAM is free
                            import subprocess

                            out = subprocess.check_output(
                                ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                                stderr=subprocess.DEVNULL,
                                text=True,
                                timeout=2,
                            ).strip()
                            free_mb = max((int(ln.strip()) for ln in out.splitlines() if ln.strip().isdigit()), default=0)
                            use_cuda = free_mb >= 512
                except Exception:
                    use_cuda = False

            # Optional Ettin/ModernBERT GPU ONNX backend (falls back to fast CPU MiniLM if CUDA unavailable/tight)
            ettin_dir = _resolve_local_ettin_dir(self.model_name)
            if ettin_dir is not None:
                if use_cuda:
                    try:
                        max_len = int(os.getenv("LITGRAPH_RERANKER_MAX_LENGTH", "1024") or 1024)
                        with timed_span("rerank.model_load", model=self.model_name, backend="ettin_onnx_cuda", max_length=max_len):
                            enc = _EttinOnnxCrossEncoder(ettin_dir, max_length=max_len)
                        self._encoder = enc
                        self._is_probability = enc.is_probability
                        self._logit_bias = enc.logit_bias
                        self._logit_scale = enc.logit_scale
                        return self._encoder
                    except Exception as exc:
                        log_event(
                            "rerank.model_load",
                            "ettin_cuda_fallback_minilm_cpu",
                            model=self.model_name,
                            error=f"{type(exc).__name__}: {exc}",
                            status="warn",
                        )
                else:
                    log_event(
                        "rerank.model_load",
                        "ettin_vram_guard_fallback_minilm_cpu",
                        model=self.model_name,
                        status="warn",
                    )
                fallback_model = DEFAULT_MINILM_MODEL
                use_cuda = False
            else:
                fallback_model = self.model_name

            try:
                from fastembed.rerank.cross_encoder import TextCrossEncoder

                with timed_span("rerank.model_load", model=fallback_model, threads=threads, cuda=use_cuda):
                    loaded = False
                    if use_cuda:
                        try:
                            self._encoder = TextCrossEncoder(
                                model_name=fallback_model,
                                cache_dir=str(FASTEMBED_CACHE_DIR),
                                providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
                            )
                            loaded = True
                        except Exception:
                            loaded = False
                    if not loaded:
                        try:
                            self._encoder = TextCrossEncoder(
                                model_name=fallback_model,
                                cache_dir=str(FASTEMBED_CACHE_DIR),
                                threads=threads,
                                providers=["CPUExecutionProvider"],
                            )
                        except TypeError:
                            self._encoder = TextCrossEncoder(
                                model_name=fallback_model,
                                cache_dir=str(FASTEMBED_CACHE_DIR),
                                threads=threads,
                            )
                # Tune ONNX SessionOptions directly when fastembed exposes an underlying session
                try:
                    import onnxruntime as ort

                    sess = getattr(getattr(self._encoder, "model", None), "model", None)
                    tok = getattr(getattr(self._encoder, "model", None), "tokenizer", None)
                    if tok is not None and hasattr(tok, "enable_truncation"):
                        tok.enable_truncation(max_length=320)
                    if sess is not None and hasattr(sess, "get_session_options"):
                        opts = sess.get_session_options()
                        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
                        opts.inter_op_num_threads = 1
                        opts.intra_op_num_threads = threads
                except Exception:
                    pass
                return self._encoder
            except Exception as exc:
                self._load_failed = True
                log_event(
                    "rerank.model_load",
                    "unavailable_fallback_wrrf",
                    model=self.model_name,
                    error=f"{type(exc).__name__}: {exc}",
                    status="warn",
                )
                return None

    def warm(self) -> bool:
        """Eagerly load the cross-encoder model into memory."""
        return self._ensure_loaded() is not None

    def _score_one(self, encoder: Any, query: str, docs: list[str], *, batch_size: int = 8) -> list[float]:
        """Score docs using length-sorted micro-batches so padding stays minimal, preserving original order."""
        if not docs:
            return []
        if getattr(encoder, "manages_batching", False):
            return [float(sc) for sc in encoder.rerank(query, docs)]
        if len(docs) <= batch_size:
            try:
                return [float(sc) for sc in encoder.rerank(query, docs, batch_size=len(docs))]
            except TypeError:
                return [float(sc) for sc in encoder.rerank(query, docs)]

        order = sorted(range(len(docs)), key=lambda i: len(docs[i]))
        out = [0.0] * len(docs)
        for start in range(0, len(order), batch_size):
            idxs = order[start : start + batch_size]
            sub_docs = [docs[i] for i in idxs]
            try:
                sub_scores = [float(sc) for sc in encoder.rerank(query, sub_docs, batch_size=len(sub_docs))]
            except TypeError:
                sub_scores = [float(sc) for sc in encoder.rerank(query, sub_docs)]
            for idx, sc in zip(idxs, sub_scores):
                out[idx] = sc
        return out

    def rerank(
        self,
        query: str,
        records: list[dict],
        *,
        top_k: int,
        max_per_page: int | None = None,
    ) -> list[dict]:
        return self.rerank_multi([query], records, top_k=top_k, max_per_page=max_per_page)

    def rerank_multi(
        self,
        queries: list[str],
        records: list[dict],
        *,
        top_k: int,
        max_per_page: int | None = None,
        target_papers: list[str] | None = None,
        min_per_paper: int = 0,
        score_driven: bool = False,
        max_cands: int = 22,
        table_spillover: bool = False,
    ) -> list[dict]:
        """Score candidates across 1+ queries, apply MMR dedup, and gate on sigmoid relative margin."""
        effective_max_per_page = self.default_max_per_page if max_per_page is None else max_per_page
        if not records:
            return []
        if len(records) <= 1 or not self.enabled:
            return _select_with_mmr(records, top_k=top_k, max_per_page=effective_max_per_page)

        encoder = self._ensure_loaded()
        if encoder is None:
            return _select_with_mmr(records, top_k=top_k, max_per_page=effective_max_per_page)

        valid_queries = [q.strip() for q in queries if q and q.strip()]
        if not valid_queries:
            return records[:top_k]

        # Deduplicate by cid BEFORE scoring and cap pool for <=400ms CPU reranking
        deduped_records: list[dict] = []
        seen_cids: set[str] = set()
        for r in records:
            rcid = str(r.get("cid") or id(r))
            if rcid in seen_cids:
                continue
            seen_cids.add(rcid)
            deduped_records.append(r)

        scored_queries = valid_queries[:4]
        scored_records = _cap_per_doc_pool(deduped_records, max_cands=max(22, int(max_cands)))

        t0 = time.perf_counter()
        joined_q = " ".join(scored_queries)
        doc_max_chars = int(getattr(encoder, "doc_max_chars", 720) or 720)
        docs = [
            _build_candidate_doc(
                r,
                query=joined_q,
                max_chars=doc_max_chars,
                use_table_spillover=table_spillover,
            )
            for r in scored_records
        ]
        top1_before = f"{scored_records[0].get('paper_id')}:p.{scored_records[0].get('page_no')}"

        # Sparse cross-encoding: score ALL candidates vs full query (q0),
        # and only candidates surfaced by sub-clause ci (up to 6 each) vs ci.
        score_matrix: list[list[float]] = [[-99.0] * len(scored_records) for _ in scored_queries]
        sparse_pairs: list[tuple[int, int]] = [(0, i) for i in range(len(scored_records))]
        for ci in range(1, len(scored_queries)):
            picked_for_ci: list[int] = []
            for idx, rec in enumerate(scored_records):
                cidxs = rec.get("_clause_idxs") or rec.get("_matched_clauses") or set()
                if ci in cidxs:
                    picked_for_ci.append(idx)
                    if len(picked_for_ci) >= 4:
                        break
            if not picked_for_ci:
                picked_for_ci = list(range(min(3, len(scored_records))))
            for idx in picked_for_ci:
                sparse_pairs.append((ci, idx))

        try:
            by_q: dict[int, list[int]] = {}
            for ci, idx in sparse_pairs:
                by_q.setdefault(ci, []).append(idx)
            for ci, idxs in by_q.items():
                sub_docs = [docs[i] for i in idxs]
                sub_scores = self._score_one(encoder, scored_queries[ci], sub_docs)
                for idx, sc in zip(idxs, sub_scores):
                    score_matrix[ci][idx] = float(sc)
        except Exception as exc:
            log_event(
                "retrieve.rerank",
                "error_fallback_wrrf",
                model=self.model_name,
                candidates=len(scored_records),
                queries=len(scored_queries),
                error=f"{type(exc).__name__}: {exc}",
                status="warn",
            )
            return _select_with_mmr(records, top_k=top_k, max_per_page=effective_max_per_page)

        enriched_by_idx: list[dict] = []
        for idx, rec in enumerate(scored_records):
            item = dict(rec)
            q_scores_for_rec = [float(qs[idx]) for qs in score_matrix]
            scored_vals = [v for v in q_scores_for_rec if v > -90.0] or [0.0]
            max_all = max(scored_vals)
            if len(scored_vals) > 1:
                full_q_sc = q_scores_for_rec[0] if q_scores_for_rec[0] > -90.0 else max_all
                best_ce = 0.70 * full_q_sc + 0.30 * max_all
            else:
                best_ce = max_all
            mapped_logit, conf = _map_rerank_scores(
                best_ce,
                is_probability=self._is_probability,
                logit_bias=self._logit_bias,
                logit_scale=self._logit_scale,
            )
            item["_q_scores"] = q_scores_for_rec
            item["_ce_pairs_scored"] = len(sparse_pairs)
            item["wrrf_score"] = item.get("score", 0.0)
            item["rerank_score"] = round(mapped_logit, 4)
            item["confidence"] = round(conf, 4)
            item["low_confidence"] = False
            sigs = set(item.get("signals") or [])
            sigs.add("reranked")
            if len(valid_queries) > 1:
                sigs.add("subquery")
            item["signals"] = sorted(sigs)
            enriched_by_idx.append(item)

        enriched = sorted(
            enriched_by_idx,
            key=lambda r: (r["confidence"], r["rerank_score"], r["wrrf_score"]),
            reverse=True,
        )
        top1_conf = float(enriched[0]["confidence"])
        low_conf = top1_conf < 0.10

        def _pad_non_dup(current: list[dict], pool_sorted: list[dict], limit: int) -> list[dict]:
            if len(current) >= limit:
                return current[:limit]
            seen_ids = {id(r) for r in current}
            sel_vecs = [
                Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
                for r in current
            ]
            res = list(current)
            for r in pool_sorted:
                if len(res) >= limit:
                    break
                if id(r) in seen_ids:
                    continue
                v = Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
                if any(_text_cosine(v, sv) > 0.90 for sv in sel_vecs):
                    continue
                res.append(r)
                seen_ids.add(id(r))
                sel_vecs.append(v)
            return res[:limit]

        if score_driven:
            out = _select_score_driven(
                enriched,
                top_k=top_k,
                max_per_page=effective_max_per_page or 2,
                num_subclauses=max(0, len(scored_queries) - 1),
            )
            if low_conf:
                for r in out:
                    r["low_confidence"] = True
        elif target_papers and min_per_paper > 0:
            out = _select_multi_paper_balanced(
                enriched,
                target_papers,
                top_k=top_k,
                min_per_paper=min_per_paper,
                max_per_page=effective_max_per_page or 0,
            )
            out.sort(key=lambda r: (float(r.get("rerank_score") or -99.0), float(r.get("wrrf_score") or 0.0)), reverse=True)
            if low_conf:
                for r in out:
                    r["low_confidence"] = True
        elif len(scored_queries) > 1:
            # Balanced sub-query coverage: pick top-2 unique non-duplicate candidates per sub-query first
            target_k = min(len(enriched_by_idx), 4) if low_conf else top_k
            selected: list[dict] = []
            selected_idxs: set[int] = set()
            selected_vecs: list[Counter[str]] = []
            page_counts: dict[tuple[str, int], int] = {}
            selected_expandable_tables: set[tuple[str, str]] = set()
            enforce_cap = effective_max_per_page is not None and effective_max_per_page > 0
            cand_vecs = [
                Counter(_WORD_RE.findall(f"{r.get('text') or ''} {r.get('table_markdown') or ''}".lower()))
                for r in enriched_by_idx
            ]
            for qi in range(len(scored_queries)):
                q_order = sorted(
                    range(len(scored_records)),
                    key=lambda i: score_matrix[qi][i],
                    reverse=True,
                )
                picked_for_q = 0
                for idx in q_order:
                    if idx in selected_idxs:
                        continue
                    cand = enriched_by_idx[idx]
                    tkey = _expandable_table_key(cand)
                    if tkey is not None and tkey in selected_expandable_tables:
                        continue
                    vec = cand_vecs[idx]
                    if any(_text_cosine(vec, sv) > 0.90 for sv in selected_vecs):
                        continue
                    pkey = (str(cand.get("paper_id") or ""), int(cand.get("page_no", 0) or 0))
                    if enforce_cap and page_counts.get(pkey, 0) >= effective_max_per_page:
                        continue
                    selected.append(cand)
                    selected_idxs.add(idx)
                    selected_vecs.append(vec)
                    if tkey is not None:
                        selected_expandable_tables.add(tkey)
                    page_counts[pkey] = page_counts.get(pkey, 0) + 1
                    picked_for_q += 1
                    if picked_for_q >= 2 or len(selected) >= target_k:
                        break
                if len(selected) >= target_k:
                    break

            # Fill remaining slots up to target_k by max score, sharing the same page_counts & dup filter
            if len(selected) < target_k:
                leftover_idxs = [idx for idx in range(len(enriched_by_idx)) if idx not in selected_idxs]
                leftover_idxs.sort(
                    key=lambda i: (
                        enriched_by_idx[i]["confidence"],
                        enriched_by_idx[i]["rerank_score"],
                        enriched_by_idx[i]["wrrf_score"],
                    ),
                    reverse=True,
                )
                skipped_cap: list[int] = []
                for idx in leftover_idxs:
                    if len(selected) >= target_k:
                        break
                    cand = enriched_by_idx[idx]
                    tkey = _expandable_table_key(cand)
                    if tkey is not None and tkey in selected_expandable_tables:
                        continue
                    vec = cand_vecs[idx]
                    if any(_text_cosine(vec, sv) > 0.90 for sv in selected_vecs):
                        continue
                    pkey = (str(cand.get("paper_id") or ""), int(cand.get("page_no", 0) or 0))
                    if enforce_cap and page_counts.get(pkey, 0) >= effective_max_per_page:
                        skipped_cap.append(idx)
                        continue
                    selected.append(cand)
                    selected_idxs.add(idx)
                    selected_vecs.append(vec)
                    if tkey is not None:
                        selected_expandable_tables.add(tkey)
                    page_counts[pkey] = page_counts.get(pkey, 0) + 1
                if enforce_cap and len(selected) < target_k and skipped_cap:
                    for idx in skipped_cap:
                        if len(selected) >= target_k:
                            break
                        selected.append(enriched_by_idx[idx])
                        selected_idxs.add(idx)
            out = selected[:target_k]
            if low_conf:
                for r in out:
                    r["low_confidence"] = True
        elif low_conf:
            # Keep up to 4 top candidates so header/metadata chunks still reach the synthesizer
            target_k = min(top_k, len(enriched), 4)
            out = _select_with_mmr(enriched, top_k=target_k, max_per_page=effective_max_per_page)
            out = _pad_non_dup(out, enriched, target_k)
            for r in out:
                r["low_confidence"] = True
        else:
            # Relative-margin sigmoid filter with guaranteed floor of min(top_k, len, max(1, top_k - 2))
            floor_k = min(top_k, len(enriched), max(1, top_k - 2))
            filtered = [
                r for i, r in enumerate(enriched)
                if i == 0 or r["confidence"] >= 0.15 or r["confidence"] >= (top1_conf - 0.35)
            ]
            if len(filtered) < floor_k:
                filtered = enriched[:floor_k]
            out = _select_with_mmr(filtered, top_k=top_k, max_per_page=effective_max_per_page)
            out = _pad_non_dup(out, enriched, floor_k)

        top1_after = f"{out[0].get('paper_id')}:p.{out[0].get('page_no')}" if out else "none"
        log_event(
            "retrieve.rerank",
            "ok",
            model=self.model_name,
            queries=len(scored_queries),
            candidates=len(scored_records),
            kept=len(out),
            top_k=top_k,
            top1_before=top1_before,
            top1_after=top1_after,
            top1_confidence=round(top1_conf, 4),
            low_confidence=low_conf,
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        return out


def get_reranker(
    model_name: str | None = None,
    *,
    enabled: bool | None = None,
    warm: bool = False,
) -> LitGraphReranker:
    """Thread-safe cached LitGraphReranker accessor keyed by (model_name, enabled)."""
    s = get_settings()
    resolved_model = _resolve_reranker_model_name(model_name)
    resolved_enabled = s.reranker_enabled if enabled is None else bool(enabled)
    key = (resolved_model, resolved_enabled)
    with _RERANKER_LOCK:
        inst = _RERANKER_CACHE.get(key)
        if inst is None:
            inst = LitGraphReranker(model_name=resolved_model, enabled=resolved_enabled)
            _RERANKER_CACHE[key] = inst
    if warm and resolved_enabled:
        inst.warm()
    return inst
