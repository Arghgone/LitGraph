"""FastAPI SSE backend for LitGraph v3.0 (chat streaming, live ingest, PDF serving, KG API)."""

from __future__ import annotations

import asyncio
import json
import urllib.request
import os
import re
import sys
import threading
import time
from collections import deque
from contextlib import asynccontextmanager
from enum import Enum
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src import user_db
from src.config import get_settings
from src.hybrid_manager import (
    is_hybrid_server_online,
    start_hybrid_server,
    stop_hybrid_server,
)
from src.exporter import build_bibtex, build_citation_audit, build_comparison_matrix
from src.indexer import Neo4jIndexer, get_embedder
from src.ingest import run_ingest_pipeline
from src.paths import ensure_dirs
from src.reranker import get_reranker
from src.streaming_stt import (
    MAX_SAMPLE_RATE,
    MAX_WS_AUDIO_CHUNK_BYTES,
    MIN_SAMPLE_RATE,
    STREAMING_STT_ENGINE,
    StreamingSTTSession,
    extract_acronyms_from_titles,
    get_streaming_recognizer,
    get_streaming_stt_error,
    is_streaming_stt_available,
    preload_streaming_stt_async,
)
from src.voice_engine import (
    TINYASR_ALLOWED_FILES,
    TINYASR_ENGINE,
    _maybe_evict_idle as _evict_idle_voice_models,
    is_tinyasr_available,
    synthesize_wav_bytes,
    tinyasr_assets_dir,
    transcribe_wav_bytes,
    unload_voice_models,
    voice_status,
    warmup_stt,
)
from src.voice_gate import MAX_AUDIO_BYTES, get_voice_readiness, validate_audio_payload
from src.workspaces import (
    create_workspace,
    delete_workspace,
    get_active_workspace,
    get_workspace_paths,
    list_workspaces,
    switch_workspace,
)
from src.retriever import LitGraphRetriever
from src.social import (
    astream_library_reply,
    classify_social_or_library,
    format_library_reply,
    social_reply,
    social_reply_detailed,
)
from src.server_manager import (
    choose_ingest_vram_tier,
    disable_ecoqos_and_set_normal_priority,
    ensure_hybrid_worker,
    evict_for_ingestion,
    get_active_model_id,
    get_gpu_vram_info,
    is_server_online,
    resume_after_ingestion,
    router_mode_enabled,
    should_keep_llm_warm_after_upload,
    start_llm_server,
    stop_llm_server,
    stop_scientific_hybrid_worker,
    unload_llm_model,
)
from src.synthesizer import LitGraphSynthesizer, validate_citations
from src.telemetry import (
    append_raw_log,
    build_markdown_report,
    clear_logs,
    log_event,
    new_run_id,
    run_probe,
    save_report,
    set_run_id,
    timed_span,
)

SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
}


def _dedupe_provenance_records(records: list[dict[str, Any]], *, max_items: int = 6) -> list[dict[str, Any]]:
    """Deduplicate provenance sources by (paper_id, page_no) and cap displayed count to <= max_items."""
    seen: set[tuple[str, int]] = set()
    out: list[dict[str, Any]] = []
    for rec in records:
        pid = str(rec.get("paper_id") or "")
        pno = int(rec.get("page_no") or 1)
        key = (pid, pno)
        if key in seen:
            continue
        seen.add(key)
        out.append(rec)
        if len(out) >= max_items:
            break
    return out


class LocateBBoxRequest(BaseModel):
    page_no: int = Field(default=1, ge=1)
    snippet: str = Field(default="")
    fallback_bbox: list[float] | None = None
    quote: str | None = None
    chunk_bbox: str | None = None


def _sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, default=str)}\n\n"


class GpuState(str, Enum):
    IDLE = "IDLE"
    LOADING_LLM = "LOADING_LLM"
    LLM_READY = "LLM_READY"
    SWAPPING_HYBRID = "SWAPPING_HYBRID"
    HYBRID_READY = "HYBRID_READY"
    ERROR = "ERROR"


class _ScopedLock:
    """Thread-safe lock usable with both sync `with` and FastAPI `async with`."""

    def __init__(self) -> None:
        self._lock = threading.Lock()

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        return self._lock.acquire(blocking, timeout)

    def release(self) -> None:
        self._lock.release()

    def locked(self) -> bool:
        return self._lock.locked()

    def __enter__(self) -> "_ScopedLock":
        self._lock.acquire()
        return self

    def __exit__(self, *args: Any) -> None:
        self._lock.release()

    async def __aenter__(self) -> "_ScopedLock":
        await asyncio.to_thread(self._lock.acquire)
        return self

    async def __aexit__(self, *args: Any) -> None:
        self._lock.release()


class AppState:
    def __init__(self) -> None:
        self.retriever: LitGraphRetriever | None = None
        self.synthesizer: LitGraphSynthesizer | None = None
        self.ingest_lock = _ScopedLock()
        self.db_reload_lock = _ScopedLock()
        self.llm_lock = _ScopedLock()
        self.stt_lock = _ScopedLock()
        self.tts_lock = _ScopedLock()
        self.voice_lock = self.stt_lock  # backward-compatible alias
        self.store_lock = self.ingest_lock  # backward-compatible alias
        self.gpu_state: GpuState = GpuState.IDLE
        self.gpu_error: str | None = None
        self.last_activity: float = time.monotonic()
        self.last_llm_ok_ts: float = 0.0
        self.active_requests: int = 0
        self.ingest_progress: dict[str, Any] = {
            "active": False,
            "current_stage": "ready",
            "total_pages": 0,
            "completed_pages": 0,
            "worker_count": 0,
            "pages_by_file": {},
        }


def _map_ingest_stage(raw_phase: str | None) -> str:
    p = (raw_phase or "").lower().strip()
    if p in ("preflight", "warmup", "llm_restore"):
        return "warmup"
    if p in ("odl_parse", "ast_build", "parsed", "parse_ocr"):
        return "parse_ocr"
    if p in ("embed_index", "embed", "delta_skip"):
        return "embed"
    if p in ("graph_links", "graph"):
        return "graph_links"
    if p in ("complete", "ready", ""):
        return "ready"
    return "parse_ocr"


def _fast_pdf_page_count(pdf_path: Path) -> int:
    """Fast header-only PyMuPDF page count (< 5 ms/PDF) when not already pre-inspected."""
    try:
        import pymupdf
        with pymupdf.open(str(pdf_path)) as doc:
            return len(doc)
    except Exception:
        return 1


state = AppState()


async def _llm_idle_watchdog() -> None:
    while True:
        await asyncio.sleep(30)
        try:
            _evict_idle_voice_models()
            s = get_settings()
            if s.llm_idle_timeout_s <= 0:
                continue
            if state.active_requests > 0 or state.llm_lock.locked():
                continue
            idle_s = time.monotonic() - state.last_activity
            if idle_s >= s.llm_idle_timeout_s and await asyncio.to_thread(is_server_online):
                async with state.llm_lock:
                    if state.active_requests > 0:
                        continue
                    if (time.monotonic() - state.last_activity) < s.llm_idle_timeout_s:
                        continue
                    if router_mode_enabled():
                        await asyncio.to_thread(unload_llm_model)
                    else:
                        await asyncio.to_thread(stop_llm_server)
                    state.gpu_state = GpuState.HYBRID_READY if is_hybrid_server_online() else GpuState.IDLE
                    state.gpu_error = None
                    log_event(
                        "api.llm_idle_evict",
                        "ok",
                        idle_s=round(idle_s, 1),
                        timeout_s=s.llm_idle_timeout_s,
                    )
        except asyncio.CancelledError:
            break
        except Exception as exc:
            state.gpu_state = GpuState.ERROR
            state.gpu_error = f"{type(exc).__name__}: {exc}"
            log_event("api.llm_idle_evict", "error", error=f"{type(exc).__name__}: {exc}", status="warn")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_dirs()
    t0 = time.perf_counter()
    sched_api = disable_ecoqos_and_set_normal_priority()
    log_event("api.scheduling", "ok" if sched_api.get("ecoqos_disabled") or sched_api.get("priority_set") else "noop", **sched_api)
    state.retriever = LitGraphRetriever()
    state.synthesizer = LitGraphSynthesizer()
    # Reconcile unindexed cached docs in the background so /api/health responds immediately on launch.
    def _bg_reconcile() -> None:
        try:
            count = _reconcile_cached_docs_into_db(state.retriever)
            if count:
                log_event("api.corpus_reconcile_bg", "ok", reconciled=count)
        except Exception as exc:
            log_event("api.corpus_reconcile", "error", error=f"{type(exc).__name__}: {exc}", status="warn")

    threading.Thread(target=_bg_reconcile, daemon=True, name="api-reconcile").start()
    state.last_activity = time.monotonic()
    watchdog = asyncio.create_task(_llm_idle_watchdog())

    def _warmup_workers() -> None:
        wt0 = time.perf_counter()
        try:
            # Query embedder is already cached on CPU via LitGraphRetriever; warm cross-encoder reranker
            get_embedder(provider_mode="cpu")
            reranker = get_reranker()
            warmed_ce = reranker.warm()
            log_event(
                "api.warmup",
                "ok",
                reranker_warmed=warmed_ce,
                reranker_enabled=reranker.enabled,
                router_mode=router_mode_enabled(),
                vram=get_gpu_vram_info(),
                elapsed_ms=round((time.perf_counter() - wt0) * 1000, 1),
            )
        except Exception as exc:
            log_event(
                "api.warmup",
                "error",
                error=f"{type(exc).__name__}: {exc}",
                status="warn",
            )

    threading.Thread(target=_warmup_workers, daemon=True, name="litgraph-warmup").start()
    log_event(
        "api.startup",
        "ok",
        backend=state.retriever.store_name,
        router_mode=router_mode_enabled(),
        elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
    )
    try:
        yield
    finally:
        watchdog.cancel()
        try:
            await watchdog
        except (asyncio.CancelledError, Exception):
            pass
        if state.retriever is not None:
            try:
                state.retriever.backend.close()
            except Exception:
                pass


app = FastAPI(title="LitGraph API", version="3.0.0-alpha", lifespan=lifespan)

from urllib.parse import urlparse

_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]", "testserver"}
_MUTATING_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


@app.middleware("http")
async def loopback_host_guard(request: Request, call_next):
    host_hdr = (request.headers.get("host") or "").strip().lower()
    if host_hdr:
        if host_hdr.startswith("["):
            host_only = host_hdr.split("]", 1)[0] + "]"
        else:
            host_only = host_hdr.split(":", 1)[0]
        if host_only not in _LOOPBACK_HOSTS:
            return JSONResponse(status_code=403, content={"detail": f"Forbidden host: {host_only}"})
    if request.method.upper() in _MUTATING_METHODS:
        origin = (request.headers.get("origin") or "").strip()
        if origin:
            origin_host = (urlparse(origin).hostname or "").strip().lower()
            if origin_host and origin_host not in _LOOPBACK_HOSTS:
                return JSONResponse(status_code=403, content={"detail": f"Forbidden origin: {origin_host}"})
    return await call_next(request)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:8501",
        "http://127.0.0.1:8501",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _require_services() -> tuple[LitGraphRetriever, LitGraphSynthesizer]:
    if state.retriever is None or state.synthesizer is None:
        raise HTTPException(status_code=503, detail="LitGraph services are still initializing.")
    return state.retriever, state.synthesizer


def _list_corpus_items() -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    ws_paths = get_workspace_paths()
    raw_pdfs = ws_paths["raw_pdfs"]
    docling_cache = ws_paths["docling_cache"]
    indexed_set: set[str] = set()
    if state.retriever is not None:
        try:
            indexed_set = {
                str(e.get("paper_id") or "")
                for e in (state.retriever.backend.paper_catalog() or [])
                if e.get("paper_id")
            }
        except Exception:
            indexed_set = set()
    for pdf in sorted(raw_pdfs.glob("*.pdf")):
        cache_path = docling_cache / f"{pdf.stem}.json"
        meta: dict[str, Any] = {
            "paper_id": pdf.name,
            "title": pdf.stem,
            "size_mb": round(pdf.stat().st_size / (1024 ** 2), 2),
            "parser_mode": "unparsed",
            "chunks": 0,
            "tables": 0,
            "figures": 0,
            "cached": cache_path.exists(),
            "indexed": pdf.name in indexed_set,
        }
        if cache_path.exists():
            try:
                d = json.loads(cache_path.read_text(encoding="utf-8"))
                meta["title"] = d.get("title") or pdf.stem
                meta["parser_mode"] = d.get("parser_mode") or "unknown"
                meta["chunks"] = len(d.get("text_chunks") or [])
                meta["tables"] = len(d.get("tables") or [])
                meta["figures"] = len(d.get("figures") or [])
            except Exception:
                pass
        items.append(meta)
    return items


class ChatRequest(BaseModel):
    query: str = Field(..., min_length=1)
    top_k: int | None = Field(default=None, ge=1, le=12)
    max_context_chars: int | None = Field(default=None, ge=2000, le=28000)
    temperature: float = Field(default=0.15, ge=0.0, le=1.0)
    rerank: bool | None = None
    decompose: bool | None = None
    disable_thinking: bool | None = None
    history: list[dict[str, str]] = Field(default_factory=list)
    active_paper_ids: list[str] = Field(default_factory=list)


class FollowupsRequest(BaseModel):
    query: str = Field(..., min_length=1)
    answer: str = Field(default="")
    records: list[dict[str, Any]] = Field(default_factory=list)
    history: list[dict[str, Any]] = Field(default_factory=list)


_FOLLOWUP_STOPWORDS = {
    "a", "an", "the", "of", "in", "on", "to", "for", "with", "and", "or", "is", "are",
    "was", "were", "be", "been", "being", "what", "how", "why", "does", "do", "did",
    "can", "could", "would", "should", "about", "this", "that", "these", "those",
    "from", "by", "at", "as", "it", "its", "their", "they", "which", "when", "where",
}


def _content_tokens(text: str) -> set[str]:
    words = re.findall(r"[a-z0-9]+", (text or "").lower())
    return {w for w in words if len(w) > 1 and w not in _FOLLOWUP_STOPWORDS}


def _norm_q_text(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", (text or "").lower())).strip()


def _filter_circular_followups(
    candidates: list[str],
    current_query: str,
    prior_queries: list[str] | None = None,
    *,
    max_jaccard: float = 0.60,
) -> list[str]:
    """Drop follow-ups that repeat or lightly paraphrase the current or recent user questions."""
    refs = [current_query, *(prior_queries or [])]
    ref_toks = [_content_tokens(q) for q in refs if (q or "").strip()]
    ref_norms = [_norm_q_text(q) for q in refs if _norm_q_text(q)]

    kept: list[str] = []
    seen_toks: list[set[str]] = []
    for cand in candidates or []:
        c_str = str(cand or "").strip()
        if not c_str:
            continue
        c_norm = _norm_q_text(c_str)
        c_toks = _content_tokens(c_str)
        if not c_norm or not c_toks:
            continue
        if any(c_norm == rn or (len(c_norm) >= 16 and (c_norm in rn or rn in c_norm)) for rn in ref_norms):
            continue
        duplicate = False
        for rt in (*ref_toks, *seen_toks):
            if not rt:
                continue
            union = len(c_toks | rt)
            if union > 0 and (len(c_toks & rt) / union) >= max_jaccard:
                duplicate = True
                break
        if duplicate:
            continue
        seen_toks.append(c_toks)
        kept.append(c_str)
    return kept


_JUNK_FOLLOWUP_SECTIONS = {
    "context",
    "<context>",
    "abstract",
    "introduction",
    "references",
    "bibliography",
    "acknowledgements",
    "acknowledgments",
    "appendix",
    "unknown",
    "library catalog",
}


def _short_paper_label(paper_id: str, title_map: dict[str, str] | None = None, max_len: int = 42) -> str:
    from src.authors import sanitize_paper_title

    clean_id = str(paper_id or "").strip()
    key = clean_id.lower()
    raw_title = (title_map or {}).get(key) or ""
    label = sanitize_paper_title(raw_title, clean_id) if raw_title else sanitize_paper_title("", clean_id)
    if len(label) > max_len:
        cut = label[:max_len]
        sp = cut.rfind(" ")
        label = (cut[:sp] if sp >= 18 else cut).rstrip(" ,;:-–—|") + "…"
    return label


def _deterministic_followups(
    records: list[dict[str, Any]],
    query: str,
    catalog: list[dict[str, Any]] | None = None,
) -> list[str]:
    title_map: dict[str, str] = {}
    for entry in catalog or []:
        pid = str(entry.get("paper_id") or "").strip().lower()
        t = str(entry.get("title") or "").strip()
        if pid and t:
            title_map[pid] = t
    for r in records or []:
        pid = str(r.get("paper_id") or "").strip().lower()
        t = str(r.get("title") or "").strip()
        if pid and t and pid not in title_map:
            title_map[pid] = t

    papers: list[tuple[str, str]] = []
    seen_pids: set[str] = set()
    sections: list[str] = []
    for r in records or []:
        pid = str(r.get("paper_id") or "").strip()
        if pid.lower().endswith(".pdf") and pid.lower() not in seen_pids:
            seen_pids.add(pid.lower())
            papers.append((pid, _short_paper_label(pid, title_map, max_len=36)))
        sec = str(r.get("section") or "").strip()
        sec_clean = sec.strip("<> ").lower()
        if (
            sec
            and sec.lower() not in _JUNK_FOLLOWUP_SECTIONS
            and sec_clean not in _JUNK_FOLLOWUP_SECTIONS
            and not sec.lower().startswith("page ")
            and len(sec) <= 42
            and sec not in sections
        ):
            sections.append(sec)
    out: list[str] = []
    if len(papers) >= 2:
        out.append(f"How do {papers[0][1]} and {papers[1][1]} differ in methodology?")
    if papers and sections:
        out.append(f"What evidence in '{sections[0]}' of {papers[0][1]} supports this?")
    if papers:
        out.append(f"What limitations or assumptions are noted in {papers[0][1]}?")
    if len(out) < 2:
        out.append("Which specific table or figure gives the exact numbers for this?")
        out.append("Are there any contradicting findings across the other loaded papers?")
    return [q[:95] for q in out[:3]]


def _library_followups(catalog: list[dict[str, Any]]) -> list[str]:
    if not catalog:
        return []
    return [
        "Summarize the core contributions across these papers",
        "Compare the evaluation metrics and datasets used",
        "Which papers share common references or methods?",
    ]


def _prior_user_queries(history: list[dict[str, Any]] | None, current_query: str, limit: int = 4) -> list[str]:
    cur_norm = _norm_q_text(current_query)
    out: list[str] = []
    for turn in reversed(history or []):
        if turn.get("role") != "user":
            continue
        txt = str(turn.get("content") or "").strip()
        if not txt or _norm_q_text(txt) == cur_norm:
            continue
        out.append(txt)
        if len(out) >= limit:
            break
    out.reverse()
    return out


def _call_llm_followups(req: FollowupsRequest, base_url: str, model_name: str) -> list[str]:
    root = base_url.rstrip("/")
    endpoint = f"{root}/chat/completions" if root.endswith("/v1") else f"{root}/v1/chat/completions"
    cited = []
    for r in (req.records or [])[:6]:
        pid = str(r.get("paper_id") or "")
        pg = r.get("page_no")
        sec = str(r.get("section") or "")
        if pid:
            cited.append(f"{pid} (p.{pg}{', ' + sec if sec else ''})")
    prior_qs = _prior_user_queries(req.history, req.query, limit=4)
    prior_block = ""
    if prior_qs:
        prior_block = "Prior user questions:\n" + "\n".join(f"- {q[:180]}" for q in prior_qs) + "\n\n"
    prompt = (
        "Based on the conversation and cited papers below, suggest exactly 3 genuinely NEXT-STEP "
        "follow-up research questions (deeper methodology, equations/assumptions, empirical numbers, "
        "limitations, or cross-paper comparisons). "
        "NEVER repeat, rephrase, or lightly paraphrase the current question or any prior question. "
        "Each question must be <= 85 characters. "
        "Return ONLY a strict JSON array of 3 strings: [\"...\", \"...\", \"...\"]\n\n"
        f"{prior_block}"
        f"Current question: {req.query[:300]}\n"
        f"Answer: {req.answer[:900]}\n"
        f"Cited: {'; '.join(cited)[:400]}"
    )
    body = json.dumps(
        {
            "model": model_name or "local",
            "messages": [
                {"role": "system", "content": "Output only a valid JSON array of 3 concise next-step follow-up question strings."},
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.3,
            "max_tokens": 90,
            "cache_prompt": True,
            "stream": False,
        }
    ).encode("utf-8")
    http_req = urllib.request.Request(
        endpoint,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(http_req, timeout=6.0) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="ignore"))
    raw = str((((data.get("choices") or [{}])[0]).get("message") or {}).get("content") or "").strip()
    raw = re.sub(r"<think>[\s\S]*?</think>", "", raw).strip()
    m = re.search(r"\[[\s\S]*\]", raw)
    if not m:
        return []
    parsed = json.loads(m.group(0))
    if not isinstance(parsed, list):
        return []
    cleaned = [str(item).strip().strip('"').strip("'")[:95] for item in parsed if str(item).strip()]
    return _filter_circular_followups(cleaned, req.query, prior_qs)[:3]


FOLLOWUP_ANAPHORA_RE = re.compile(
    r"(?:\b(it|its|this|that|they|them|their|former|latter|above|earlier|previous|same|"
    r"the\s+(?:pdf|paper|doc|document|file|figure|table|section|equation|author|authors)|"
    r"other\s+than\s+(?:this|that)|tell\s+me\s+more|elaborate|go\s+deeper|continue)\b)|"
    r"(?:^(?:really|are\s+you\s+sure|why|how\s+so|prove\s+it|elaborate|explain\s+more|"
    r"source|citation|expand)[?!.\s]*$)",
    re.I,
)
CITED_PDF_RE = re.compile(r"([A-Za-z0-9._\-]+\.pdf)", re.I)
SMALL_TALK_RE = re.compile(
    r"^(?:hi+|hello+|hey+|yo+|sup|hola|howdy|good\s+(?:morning|afternoon|evening)|"
    r"how\s+are\s+(?:you|u)|how(?:'s|\s+is)\s+it\s+going|what(?:'s|\s+is)\s+up|"
    r"thanks?|thank\s+you|thx|ok(?:ay)?|cool|nice|great|who\s+are\s+(?:you|u)|"
    r"what\s+can\s+(?:you|u)\s+do)[!?.\s]*$",
    re.I,
)
_GUARD_STOPWORDS = {
    "what", "where", "when", "which", "who", "whom", "whose", "why", "how",
    "the", "and", "for", "with", "from", "that", "this", "these", "those",
    "into", "onto", "about", "over", "under", "between", "through", "during",
    "paste", "give", "show", "tell", "explain", "describe", "summarize", "list",
    "entire", "verbatim", "exact", "block", "paragraph", "text", "quote", "section",
    "page", "paper", "pdf", "document", "file", "does", "did", "can", "could",
    "would", "should", "have", "has", "had", "are", "was", "were", "been", "being",
}


def _small_talk_reply(query: str, corpus_count: int) -> str | None:
    q = query.strip()
    if not q or len(q) > 48 or not SMALL_TALK_RE.match(q):
        return None
    ql = q.lower()
    if any(k in ql for k in ("thank", "thx")):
        return "You're welcome. Ask whenever you want to inspect another claim, table, or citation."
    if any(k in ql for k in ("who are", "what can")):
        return (
            f"I'm LitGraph, your local citation-grounded research assistant. "
            f"You currently have {corpus_count} paper{'s' if corpus_count != 1 else ''} indexed in this workspace — "
            f"ask me to compare methods, extract formulas or tables, or jump to exact page quotes."
        )
    if corpus_count > 0:
        return (
            f"Hey! All systems are ready with {corpus_count} local paper{'s' if corpus_count != 1 else ''} indexed. "
            f"What would you like to explore or verify?"
        )
    return "Hey! Drop a few PDFs onto the top shelf or sidebar whenever you're ready to explore them."


def _has_strong_lexical_hit(query: str, records: list[dict[str, Any]]) -> bool:
    """True when top surviving chunks literally contain the query's key terms, figure/table refs, or compound stems."""
    if not records:
        return False
    ql = query.lower()
    # Match Figure 4 / Fig. 4 / Table 2 / Eq. 3 / Section 3.1 directly across text & captions
    ref_patterns: list[re.Pattern[str]] = []
    for kind, num in re.findall(r"\b(fig(?:ure)?|table|tbl|eq(?:uation)?|section|sec)\.?\s*(\d+(?:\.\d+)?)\b", ql):
        if kind.startswith("fig"):
            ref_patterns.append(re.compile(rf"\bfig(?:ure)?\.?\s*{re.escape(num)}\b", re.I))
        elif kind.startswith(("tab", "tbl")):
            ref_patterns.append(re.compile(rf"\b(?:table|tbl)\.?\s*{re.escape(num)}\b", re.I))
        elif kind.startswith("eq"):
            ref_patterns.append(re.compile(rf"\beq(?:uation)?\.?\s*\(?{re.escape(num)}\)?\b", re.I))
        else:
            ref_patterns.append(re.compile(rf"\b(?:section|sec)\.?\s*{re.escape(num)}\b", re.I))

    tokens = [
        t.lower()
        for t in re.findall(r"[A-Za-z0-9]{3,}", query)
        if t.lower() not in _GUARD_STOPWORDS and t.lower() not in {"figure", "fig", "table", "section", "equation"}
    ]
    compounds = [tokens[i] + tokens[i + 1] for i in range(len(tokens) - 1)]

    for rec in records[:5]:
        captions = " ".join(rec.get("figure_captions") or [])
        hay = f"{rec.get('paper_id') or ''} {rec.get('section') or ''} {rec.get('text') or ''} {captions}".lower()
        if ref_patterns and any(pat.search(hay) for pat in ref_patterns):
            return True
        if compounds and any(c in hay for c in compounds):
            return True
        if tokens:
            hits = sum(
                1 for t in tokens
                if re.search(rf"(?<![a-z0-9]){re.escape(t)}(?![a-z0-9])", hay) is not None
            )
            if hits >= max(1, (len(tokens) + 1) // 2) and (hits >= 2 or len(tokens) == 1):
                return True
    return False


def _infer_followup_scope(req: ChatRequest, all_papers: set[str]) -> list[str]:
    """Infer target paper(s) ONLY for genuinely anaphoric follow-ups with no explicit paper mention."""
    q = req.query.strip()
    if not q:
        return []
    # 1. If the user explicitly names ANY paper (even a partial stem like crispr_2103.10667), never carry over old scope
    from src.retriever import extract_mentioned_papers
    if extract_mentioned_papers(q, all_papers):
        return []
    # 2. Only inherit prior paper(s) when explicit anaphoric/continuation cues exist (never blindly on short queries)
    if not FOLLOWUP_ANAPHORA_RE.search(q):
        return []
    for turn in reversed(req.history[-6:]):
        if turn.get("role") == "assistant":
            cited = CITED_PDF_RE.findall(turn.get("content") or "")
            resolved = []
            for name in cited:
                for pid in all_papers:
                    if pid.lower() == name.lower() and pid not in resolved:
                        resolved.append(pid)
            if resolved:
                return resolved[:2]
            break
    if req.active_paper_ids:
        return [pid for pid in req.active_paper_ids if pid in all_papers]
    return []


class HybridActionRequest(BaseModel):
    ocr: bool = False
    reload_llm: bool = True
    deep_scientific: bool = False


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"ok": True}


@app.get("/api/status")
def get_status() -> dict[str, Any]:
    retriever, _ = _require_services()
    s = get_settings()
    corpus = _list_corpus_items()
    llm_online = is_server_online()
    hybrid_online = is_hybrid_server_online()
    # Compute effective GPU state without mutating state.gpu_state outside state.llm_lock
    effective_gpu_state = state.gpu_state
    if effective_gpu_state not in (GpuState.LOADING_LLM, GpuState.SWAPPING_HYBRID, GpuState.ERROR):
        if llm_online:
            effective_gpu_state = GpuState.LLM_READY
        elif hybrid_online:
            effective_gpu_state = GpuState.HYBRID_READY
        else:
            effective_gpu_state = GpuState.IDLE
    return {
        "profile": s.profile,
        "has_gpu": s.has_gpu,
        "vram_mb": s.vram_mb,
        "parser_mode": s.parser_mode,
        "vram_swap": s.vram_swap,
        "use_neo4j": False,
        "llm_idle_timeout_s": s.llm_idle_timeout_s,
        "store": retriever.store_name,
        "gpu_state": effective_gpu_state.value,
        "gpu_error": state.gpu_error,
        "llm_online": llm_online,
        "llm_model": s.llm_model_name,
        "hybrid_warm_online": hybrid_online,
        "streaming_stt_available": is_streaming_stt_available(),
        "streaming_stt_engine": STREAMING_STT_ENGINE if is_streaming_stt_available() else None,
        "tinyasr_available": is_tinyasr_available(),
        "tinyasr_engine": TINYASR_ENGINE if is_tinyasr_available() else None,
        "corpus_count": len(corpus),
        "ingest_progress": dict(state.ingest_progress),
        "defaults": {
            "top_k": s.top_k,
            "max_context_chars": s.max_context_chars,
            "disable_thinking": s.disable_thinking,
            "reranker_enabled": s.reranker_enabled,
            "reranker_model": s.reranker_model,
            "decompose_enabled": s.decompose_enabled,
            "hybrid_warm_idle_s": s.hybrid_warm_idle_s,
        },
    }


@app.get("/api/corpus")
def get_corpus() -> dict[str, Any]:
    retriever, _ = _require_services()
    return {
        "store": retriever.store_name,
        "papers": _list_corpus_items(),
    }


@app.delete("/api/corpus")
async def wipe_corpus() -> dict[str, Any]:
    retriever, _ = _require_services()
    async with state.store_lock:
        rid = new_run_id("clear_corpus")
        set_run_id(rid)
        ws_paths = get_workspace_paths()
        removed_files = 0
        for folder in (ws_paths["raw_pdfs"], ws_paths["docling_cache"]):
            for fp in folder.glob("*"):
                if fp.is_file():
                    fp.unlink(missing_ok=True)
                    removed_files += 1
        await asyncio.to_thread(retriever.backend.clear_all)
        await asyncio.to_thread(_reload_retriever_store, retriever)
        log_event("api.clear_corpus", "ok", run_id=rid, backend=retriever.store_name, removed_files=removed_files)
    return {"ok": True, "removed_files": removed_files, "store": retriever.store_name}


@app.delete("/api/corpus/{paper_id}")
async def delete_corpus_item(paper_id: str) -> dict[str, Any]:
    retriever, _ = _require_services()
    safe_name = Path(paper_id).name
    if not safe_name.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail=f"Invalid paper_id: {safe_name}")
    async with state.store_lock:
        rid = new_run_id("delete_paper")
        set_run_id(rid)
        ws_paths = get_workspace_paths()
        raw_pdfs = ws_paths["raw_pdfs"]
        docling_cache = ws_paths["docling_cache"]
        pdf_path = (raw_pdfs / safe_name).resolve()
        if pdf_path.parent == raw_pdfs.resolve():
            pdf_path.unlink(missing_ok=True)
        cache_path = (docling_cache / f"{Path(safe_name).stem}.json").resolve()
        if cache_path.parent == docling_cache.resolve():
            cache_path.unlink(missing_ok=True)
        await asyncio.to_thread(retriever.backend.delete_paper, safe_name)
        await asyncio.to_thread(_reload_retriever_store, retriever)
        log_event("api.delete_paper", "ok", run_id=rid, paper_id=safe_name, backend=retriever.store_name)
    return {"ok": True, "deleted": safe_name, "store": retriever.store_name}


@app.api_route("/api/pdfs/{paper_id}", methods=["GET", "HEAD"])
def serve_pdf(paper_id: str) -> FileResponse:
    safe_name = Path(paper_id).name
    raw_pdfs = get_workspace_paths()["raw_pdfs"]
    target = (raw_pdfs / safe_name).resolve()
    if target.parent != raw_pdfs.resolve() or not target.exists() or target.suffix.lower() != ".pdf":
        raise HTTPException(status_code=404, detail=f"PDF not found: {safe_name}")
    return FileResponse(
        path=str(target),
        media_type="application/pdf",
        filename=safe_name,
        headers={"Cache-Control": "public, max-age=3600"},
    )


def _locate_quote_sub_bboxes(
    page,
    quote: str | None,
    chunk_bbox_str: str | None,
) -> dict[str, Any]:
    """Match the highest-overlap contiguous word window against quote using PyMuPDF words."""
    empty: dict[str, Any] = {
        "sub_bboxes": [],
        "sub_bboxes_norm": [],
        "matched_text": "",
        "match_score": 0.0,
    }
    if not quote or not quote.strip():
        return empty
    q_toks = re.findall(r"[a-z0-9]+", quote.lower())
    if not q_toks:
        return empty
    q_set = set(q_toks)
    words = page.get_text("words") or []
    if not words:
        return empty

    cb: list[float] | None = None
    if chunk_bbox_str:
        try:
            parts = [float(p.strip()) for p in chunk_bbox_str.split(",")]
            if len(parts) == 4:
                cb = parts
        except Exception:
            cb = None

    filtered_words = words
    if cb is not None:
        in_box = [
            w for w in words
            if float(w[2]) >= cb[0] - 8.0 and float(w[0]) <= cb[2] + 8.0
            and float(w[3]) >= cb[1] - 8.0 and float(w[1]) <= cb[3] + 8.0
        ]
        if in_box:
            filtered_words = in_box

    tok_words: list[tuple[str, tuple]] = []
    for w in filtered_words:
        norm = re.sub(r"[^a-z0-9]+", "", str(w[4]).lower())
        if norm:
            tok_words.append((norm, w))
    if not tok_words:
        return empty

    win_len = min(len(tok_words), max(1, len(q_toks)))
    best_score = 0.0
    best_slice: list[tuple[str, tuple]] = []
    step_sizes = sorted({win_len, max(1, int(win_len * 0.8)), min(len(tok_words), int(win_len * 1.25))})
    for ws in step_sizes:
        if ws <= 0 or ws > len(tok_words):
            continue
        for i in range(0, len(tok_words) - ws + 1):
            window = tok_words[i : i + ws]
            w_set = {tw[0] for tw in window}
            overlap = len(q_set & w_set)
            ratio = overlap / max(1, len(q_set))
            if ratio > best_score:
                best_score = ratio
                best_slice = window

    if best_score < 0.35 or not best_slice:
        return empty

    pw = float(page.rect.width or 1.0)
    ph = float(page.rect.height or 1.0)
    lines_map: dict[tuple[int, int], list[tuple]] = {}
    for _norm, w in best_slice:
        key = (int(w[5]), int(w[6]))
        lines_map.setdefault(key, []).append(w)

    sub_bboxes: list[list[float]] = []
    sub_bboxes_norm: list[list[float]] = []
    for _key in sorted(lines_map.keys()):
        grp = lines_map[_key]
        x0 = max(0.0, min(float(w[0]) for w in grp) - 1.5)
        y0 = max(0.0, min(float(w[1]) for w in grp) - 1.0)
        x1 = max(float(w[2]) for w in grp) + 1.5
        y1 = max(float(w[3]) for w in grp) + 1.0
        sub_bboxes.append([round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)])
        sub_bboxes_norm.append([
            round(x0 / pw, 5),
            round(y0 / ph, 5),
            round(x1 / pw, 5),
            round(y1 / ph, 5),
        ])

    matched_text = " ".join(str(w[4]) for _n, w in best_slice)
    return {
        "sub_bboxes": sub_bboxes,
        "sub_bboxes_norm": sub_bboxes_norm,
        "matched_text": matched_text,
        "match_score": round(best_score, 4),
    }


@app.post("/api/pdf/{paper_id}/locate")
def locate_pdf_snippet(paper_id: str, req: LocateBBoxRequest) -> dict[str, Any]:
    """Locate the tightest line/row bbox (and optional sentence-level sub_bboxes) using PyMuPDF."""
    import pymupdf

    safe_name = Path(paper_id).name
    raw_pdfs = get_workspace_paths()["raw_pdfs"]
    target = (raw_pdfs / safe_name).resolve()
    fallback = req.fallback_bbox if (isinstance(req.fallback_bbox, list) and len(req.fallback_bbox) == 4) else None
    empty_sub = {"sub_bboxes": [], "sub_bboxes_norm": [], "matched_text": "", "match_score": 0.0}
    if target.parent != raw_pdfs.resolve() or not target.exists() or target.suffix.lower() != ".pdf":
        return {"bbox": fallback, "exact": False, "page_no": req.page_no, **empty_sub}

    snippet = re.sub(r"\[[^\[\]]+?\.pdf,\s*Page\s+\d+\]", " ", req.snippet or "", flags=re.I)
    snippet = re.sub(r"[*_`#>\[\]()]+", " ", snippet)
    snippet = re.sub(r"\s+", " ", snippet).strip()
    if not snippet and not (req.quote and req.quote.strip()):
        return {"bbox": fallback, "exact": False, "page_no": req.page_no, **empty_sub}

    try:
        with pymupdf.open(str(target)) as doc:
            pno = max(1, min(int(req.page_no), len(doc)))
            page = doc[pno - 1]
            sub_info = _locate_quote_sub_bboxes(page, req.quote, req.chunk_bbox)
            if not snippet:
                return {"bbox": fallback, "exact": bool(sub_info["sub_bboxes"]), "page_no": pno, **sub_info}

            # 1. Build high-signal exact phrases (URLs, emails, quoted terms, proper names, numbers, 2-4 word spans)
            phrases: list[str] = []
            seen_ph: set[str] = set()

            def _add_ph(p: str) -> None:
                p_clean = re.sub(r"\s+", " ", p).strip(" ,.;:")
                if len(p_clean) >= 4 and p_clean.lower() not in seen_ph:
                    seen_ph.add(p_clean.lower())
                    phrases.append(p_clean)

            # Highest priority: URLs (full + host/domain stem for PDF line-break resilience)
            for u in re.findall(r"https?://[^\s\)\]>\"',;]+", snippet, flags=re.I):
                u_clean = u.rstrip(".,;:)")
                _add_ph(u_clean)
                host = re.sub(r"^https?://", "", u_clean, flags=re.I).split("/", 1)[0]
                if len(host) >= 5:
                    _add_ph(host)
            for dom in re.findall(r"\b[a-z0-9\-]+\.(?:vercel\.app|github\.com|huggingface\.co|edu|org|io|ai|com)\b", snippet, flags=re.I):
                _add_ph(dom)
            # Emails
            for em in re.findall(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}", snippet):
                _add_ph(em)
            # Quoted terms
            for qt in re.findall(r'["“]([^"”]{3,60})["”]', snippet):
                _add_ph(qt)
            # Proper names / multi-word capitalized phrases
            for nm in re.findall(r"\b[A-Z][a-zA-Z0-9]+\s+[A-Z][a-zA-Z0-9]+\b", snippet):
                _add_ph(nm)
            words = [w for w in snippet.split() if len(w) >= 2]
            for span_n in (4, 3, 2):
                for i in range(0, max(0, len(words) - span_n + 1)):
                    ph = " ".join(words[i : i + span_n])
                    if any(ch.isupper() or ch.isdigit() or "@" in ch for ch in ph):
                        _add_ph(ph)
                    if len(phrases) >= 28:
                        break
                if len(phrases) >= 28:
                    break
            for num in re.findall(r"\b\d+(?:[.,]\d+)?%?\b", snippet):
                if len(num) >= 2:
                    _add_ph(num)

            hit_rects: list[list[float]] = []
            for ph in phrases:
                rects = page.search_for(ph) or []
                for r in rects[:3]:
                    hit_rects.append([float(r.x0), float(r.y0), float(r.x1), float(r.y1)])
                # Lock onto the very first exact URL/email hit band immediately
                if hit_rects and ("@" in ph or "http" in ph.lower() or "." in ph and len(ph) >= 8):
                    break
                if len(hit_rects) >= 12:
                    break

            if hit_rects:
                # Cluster rects within 60 pt vertically and pick the densest band
                best_cluster: list[list[float]] = []
                for anchor in hit_rects:
                    ay = (anchor[1] + anchor[3]) / 2.0
                    cluster = [rc for rc in hit_rects if abs(((rc[1] + rc[3]) / 2.0) - ay) <= 60.0]
                    if len(cluster) > len(best_cluster):
                        best_cluster = cluster
                x0 = min(r[0] for r in best_cluster) - 3.0
                y0 = min(r[1] for r in best_cluster) - 2.0
                x1 = max(r[2] for r in best_cluster) + 3.0
                y1 = max(r[3] for r in best_cluster) + 2.0
                if (y1 - y0) > 140.0:
                    mid = (y0 + y1) / 2.0
                    y0, y1 = max(0.0, mid - 70.0), mid + 70.0
                return {
                    "bbox": [round(max(0.0, x0), 2), round(max(0.0, y0), 2), round(x1, 2), round(y1, 2)],
                    "exact": True,
                    "page_no": pno,
                    **sub_info,
                }

            # 2. Fallback: score PyMuPDF text lines by token overlap with snippet
            stop = {"the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "has", "have", "page"}
            q_toks = {t for t in re.findall(r"[a-z0-9@._\-]{2,}", snippet.lower()) if t not in stop}
            lines: list[tuple[int, list[float]]] = []
            for blk in (page.get_text("dict").get("blocks") or []):
                if blk.get("type") != 0:
                    continue
                for ln in blk.get("lines") or []:
                    bb = list(ln.get("bbox") or [])
                    if len(bb) != 4:
                        continue
                    txt = " ".join(sp.get("text") or "" for sp in (ln.get("spans") or []))
                    l_toks = set(re.findall(r"[a-z0-9@._\-]{2,}", txt.lower()))
                    ov = len(q_toks & l_toks)
                    if ov > 0:
                        lines.append((ov, [float(v) for v in bb]))

            if lines:
                lines.sort(key=lambda x: (-x[0], x[1][1]))
                top_ov, anchor = lines[0]
                ay = (anchor[1] + anchor[3]) / 2.0
                picked = [
                    bb for ov, bb in lines
                    if ov >= max(1, top_ov - 1) and abs(((bb[1] + bb[3]) / 2.0) - ay) <= 50.0
                ]
                x0 = min(r[0] for r in picked) - 3.0
                y0 = min(r[1] for r in picked) - 2.0
                x1 = max(r[2] for r in picked) + 3.0
                y1 = max(r[3] for r in picked) + 2.0
                if (y1 - y0) > 140.0:
                    y1 = y0 + 140.0
                return {
                    "bbox": [round(max(0.0, x0), 2), round(max(0.0, y0), 2), round(x1, 2), round(y1, 2)],
                    "exact": False,
                    "page_no": pno,
                    **sub_info,
                }
    except Exception:
        pass

    return {"bbox": fallback, "exact": False, "page_no": req.page_no, **empty_sub}


@app.get("/api/graph")
def get_knowledge_graph(min_shared: int = Query(default=2, ge=1, le=10)) -> dict[str, Any]:
    retriever, _ = _require_services()
    catalog = retriever.backend.paper_catalog()
    snap = retriever.backend.graph_snapshot(min_shared=min_shared)

    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []
    seen_nodes: set[str] = set()

    for entry in catalog:
        pid = entry["paper_id"]
        nid = f"paper::{pid}"
        seen_nodes.add(nid)
        nodes.append(
            {
                "id": nid,
                "type": "paper",
                "label": pid,
                "title": entry.get("title") or pid,
                "paper_id": pid,
            }
        )

    for c in snap.get("shared_concepts") or []:
        cid = f"concept::{c['kind']}::{c['name'].lower()}"
        if cid not in seen_nodes:
            seen_nodes.add(cid)
            nodes.append(
                {
                    "id": cid,
                    "type": "concept",
                    "kind": c["kind"],
                    "label": c["name"],
                    "paper_count": len(c.get("papers") or []),
                }
            )
        for pid in c.get("papers") or []:
            edges.append({"source": f"paper::{pid}", "target": cid, "type": "USES_CONCEPT", "label": c["kind"]})

    for r in snap.get("shared_citations") or []:
        rid = f"citation::{r['key']}"
        if rid not in seen_nodes:
            seen_nodes.add(rid)
            nodes.append(
                {
                    "id": rid,
                    "type": "citation",
                    "label": r["label"],
                    "paper_count": len(r.get("papers") or []),
                }
            )
        for pid in r.get("papers") or []:
            edges.append({"source": f"paper::{pid}", "target": rid, "type": "CITES_REF", "label": "cites"})

    for dc in snap.get("direct_citations") or []:
        edges.append(
            {
                "source": f"paper::{dc['source']}",
                "target": f"paper::{dc['target']}",
                "type": "CITES_PAPER",
                "label": dc.get("via") or "cites",
            }
        )

    return {
        "store": retriever.store_name,
        "stats": {
            "papers": len(catalog),
            "shared_concepts": len(snap.get("shared_concepts") or []),
            "shared_citations": len(snap.get("shared_citations") or []),
            "direct_citations": len(snap.get("direct_citations") or []),
            "nodes": len(nodes),
            "edges": len(edges),
        },
        "nodes": nodes,
        "edges": edges,
        "raw": snap,
    }


META_CONV_RE = re.compile(
    r"\b(?:my\s+(?:first|previous|last|earlier|initial)\s+(?:prompt|question|message|query)|what\s+did\s+i\s+ask)\b",
    re.I,
)


@app.post("/api/chat/stream")
async def chat_stream(req: ChatRequest, request: Request) -> StreamingResponse:
    retriever, synthesizer = _require_services()
    settings = get_settings()
    run_id = new_run_id("query")
    set_run_id(run_id)

    async def event_gen():
        t_q = time.perf_counter()
        state.active_requests += 1
        state.last_activity = time.monotonic()
        try:
            # Answer zero-LLM small talk immediately without waiting on state.llm_lock
            all_papers_fast = await asyncio.to_thread(retriever.backend.indexed_paper_ids)
            small_talk = _small_talk_reply(req.query, len(all_papers_fast))
            if small_talk is not None:
                yield _sse(
                    "meta",
                    {
                        "run_id": run_id,
                        "store": retriever.store_name,
                        "mode": "CHAT",
                        "standalone_query": req.query,
                        "low_confidence": False,
                        "mentioned": [],
                        "inferred": [],
                        "sub_queries": [],
                        "retrieval_ms": 0.0,
                        "records": [],
                    },
                )
                yield _sse("token", {"text": small_talk})
                yield _sse("done", {"run_id": run_id, "elapsed_ms": 5, "total_chars": len(small_talk)})
                return

            async with state.llm_lock:
                t_ret = time.perf_counter()
                all_papers = all_papers_fast

                # Ensure clean GPU VRAM before LLM inference (skip redundant probes if verified within 10s)
                if settings.vram_swap and is_hybrid_server_online():
                    state.gpu_state = GpuState.SWAPPING_HYBRID
                    yield _sse("status", {"message": "Releasing HybridServer VRAM before inference..."})
                    await asyncio.to_thread(stop_hybrid_server)
                    await asyncio.to_thread(stop_scientific_hybrid_worker)
                    state.last_llm_ok_ts = 0.0
                now_mono = time.monotonic()
                llm_cached_ok = (now_mono - state.last_llm_ok_ts) < 10.0 and state.gpu_state == GpuState.LLM_READY
                if not llm_cached_ok and not await asyncio.to_thread(is_server_online):
                    state.gpu_state = GpuState.LOADING_LLM
                    state.gpu_error = None
                    yield _sse("status", {"message": "Starting local LLM server..."})
                    ok = await asyncio.to_thread(start_llm_server, 45)
                    if not ok:
                        state.gpu_state = GpuState.ERROR
                        state.gpu_error = "Local LLM server failed to start."
                        yield _sse("error", {"message": state.gpu_error})
                        return
                    state.last_activity = time.monotonic()
                state.last_llm_ok_ts = time.monotonic()
                state.gpu_state = GpuState.LLM_READY
                state.gpu_error = None

                scope_ids = _infer_followup_scope(req, all_papers)
                payload = await asyncio.to_thread(
                    lambda: retriever.retrieve(
                        req.query,
                        req.top_k,
                        rerank=req.rerank,
                        decompose=req.decompose,
                        active_paper_ids=scope_ids or None,
                        history=req.history[-16:],
                    )
                )
                ret_ms = round((time.perf_counter() - t_ret) * 1000, 1)
                standalone_q = str(payload.get("standalone_query") or req.query)
                low_conf = bool(payload.get("low_confidence"))
                payload["standalone_query"] = standalone_q
                payload["low_confidence"] = low_conf

                if not payload.get("mentioned"):
                    allow_social = bool(low_conf or not payload.get("records"))
                    active_model_id = get_active_model_id()
                    prev_user_msg = None
                    prev_assistant_msg = None
                    if len(req.query.split()) <= 14:
                        for turn in reversed(req.history or []):
                            role = turn.get("role")
                            cand = str(turn.get("content") or "").strip()
                            if not cand:
                                continue
                            if role == "assistant" and prev_assistant_msg is None:
                                prev_assistant_msg = cand[:240]
                            elif role == "user" and prev_user_msg is None:
                                prev_user_msg = cand
                                break

                    def _load_library_catalog() -> list[dict[str, Any]]:
                        try:
                            from src.authors import backfill_authors

                            backfill_authors(
                                retriever.backend,
                                get_workspace_paths()["raw_pdfs"],
                                client=synthesizer.client,
                                model=active_model_id,
                            )
                        except Exception as bf_exc:
                            log_event("api.authors_backfill", "warn", error=f"{type(bf_exc).__name__}: {bf_exc}")
                        return retriever.backend.paper_catalog()

                    social_kind = await asyncio.to_thread(
                        classify_social_or_library,
                        synthesizer.client,
                        active_model_id,
                        standalone_q,
                        allow_social=allow_social,
                        allow_library=True,
                        prev_user_message=prev_user_msg,
                        prev_assistant_message=prev_assistant_msg,
                    )
                    if social_kind == "LIBRARY":
                        lib_catalog = await asyncio.to_thread(_load_library_catalog)
                        lib_records: list[dict[str, Any]] = []
                        for i, entry in enumerate(lib_catalog or []):
                            pid = str(entry.get("paper_id") or "").strip()
                            if not pid:
                                continue
                            title = str(entry.get("title") or pid).strip()
                            lib_records.append(
                                {
                                    "cid": f"lib-{i + 1}",
                                    "paper_id": pid,
                                    "page_no": 1,
                                    "section": "Library Catalog",
                                    "score": 1.0,
                                    "text": title,
                                    "title": title,
                                }
                            )
                        yield _sse(
                            "meta",
                            {
                                "run_id": run_id,
                                "store": retriever.store_name,
                                "mode": "LIBRARY",
                                "is_library": True,
                                "standalone_query": req.query,
                                "low_confidence": False,
                                "mentioned": [],
                                "inferred": [],
                                "sub_queries": [],
                                "retrieval_ms": ret_ms,
                                "records": lib_records,
                            },
                        )
                        total_lib_chars = 0
                        async for tok in astream_library_reply(
                            settings.llm_base_url,
                            active_model_id,
                            standalone_q,
                            lib_catalog,
                            prev_user_message=prev_user_msg,
                        ):
                            total_lib_chars += len(tok)
                            yield _sse("token", {"text": tok})
                        if lib_catalog:
                            yield _sse("followups", {"followups": _library_followups(lib_catalog)})
                        yield _sse(
                            "done",
                            {
                                "run_id": run_id,
                                "elapsed_ms": round((time.perf_counter() - t_q) * 1000, 1),
                                "total_chars": total_lib_chars,
                            },
                        )
                        return
                    if social_kind == "SOCIAL":
                        from src.social import REPLY as _SOCIAL_REPLY_SYS, _ask as _social_ask

                        try:
                            social_text = await asyncio.to_thread(
                                _social_ask,
                                synthesizer.client,
                                active_model_id,
                                _SOCIAL_REPLY_SYS,
                                standalone_q,
                                80,
                                0.6,
                            )
                        except Exception:
                            social_text = ""
                        if social_text:
                            yield _sse(
                                "meta",
                                {
                                    "run_id": run_id,
                                    "store": retriever.store_name,
                                    "mode": "CHAT",
                                    "standalone_query": req.query,
                                    "low_confidence": False,
                                    "mentioned": [],
                                    "inferred": [],
                                    "sub_queries": [],
                                    "retrieval_ms": ret_ms,
                                    "records": [],
                                },
                            )
                            yield _sse("token", {"text": social_text})
                            yield _sse(
                                "done",
                                {
                                    "run_id": run_id,
                                    "elapsed_ms": round((time.perf_counter() - t_q) * 1000, 1),
                                    "total_chars": len(social_text),
                                },
                            )
                            return

                deduped_recs = _dedupe_provenance_records(payload.get("records") or [], max_items=12)
                catalog = retriever.backend.paper_catalog()
                if payload.get("mode") == "GLOBAL" and any(not (e.get("authors") or []) for e in catalog):
                    try:
                        from src.authors import backfill_authors

                        updated = await asyncio.to_thread(
                            backfill_authors,
                            retriever.backend,
                            get_workspace_paths()["raw_pdfs"],
                            client=synthesizer.client,
                            model=get_active_model_id(),
                        )
                        if updated:
                            catalog = retriever.backend.paper_catalog()
                    except Exception as bf_exc:
                        log_event("api.authors_backfill", "warn", error=f"{type(bf_exc).__name__}: {bf_exc}")
                prep = synthesizer.prepare_prompt_context(
                    payload,
                    max_context_chars=req.max_context_chars,
                    paper_catalog=catalog,
                )
                ev_map = prep["evidence_map"]
                meta_payload: dict[str, Any] = {
                    "run_id": run_id,
                    "store": retriever.store_name,
                    "mode": payload.get("mode"),
                    "standalone_query": standalone_q,
                    "low_confidence": low_conf,
                    "mentioned": payload.get("mentioned") or [],
                    "inferred": payload.get("inferred") or [],
                    "sub_queries": payload.get("sub_queries") or [],
                    "retrieval_ms": ret_ms,
                    "stage_ms": payload.get("stage_ms") or {},
                    "prompt_chars": len(prep.get("context") or ""),
                    "records": deduped_recs,
                    "evidence_map": ev_map,
                }
                if os.environ.get("LITGRAPH_EVAL_INCLUDE_CONTEXT") == "1":
                    meta_payload["context_text"] = prep.get("context") or ""
                yield _sse("meta", meta_payload)
                tel = payload.get("telemetry") or {}
                for ev_key in ("query_route", "retrieval_candidates", "rerank_survivors"):
                    ev_obj = tel.get(ev_key)
                    if isinstance(ev_obj, dict):
                        yield _sse(ev_key, ev_obj)
                rr_ev = tel.get("rerank_survivors") or {}
                top1_logit = rr_ev.get("top1_logit")
                survivor_cnt = len(rr_ev.get("survivors") or [])
                is_meta_conv = bool(META_CONV_RE.search(req.query))
                lexical_grounded = _has_strong_lexical_hit(standalone_q, payload.get("records") or [])
                if is_meta_conv or lexical_grounded:
                    payload["low_confidence"] = False
                if not is_meta_conv:
                    if survivor_cnt == 0 or (low_conf and not lexical_grounded and (top1_logit is None or float(top1_logit) <= -6.0)):
                        yield _sse(
                            "abstain",
                            {
                                "type": "abstain",
                                "reason": "no_surviving_records" if survivor_cnt == 0 else "low_rerank_confidence",
                                "top1_logit": top1_logit,
                            },
                        )
                        if len(deduped_recs) == 0:
                            has_docs = bool(retriever.backend.paper_catalog())
                            refusal = (
                                "No grounded evidence was found in the loaded papers for this query, "
                                "so I cannot answer it based on the current workspace."
                                if has_docs
                                else "No papers are currently indexed in this workspace. Add PDFs or run Sync Cache first."
                            )
                            yield _sse("token", {"text": refusal})
                            yield _sse(
                                "done",
                                {
                                    "run_id": run_id,
                                    "elapsed_ms": round((time.perf_counter() - t_q) * 1000, 1),
                                    "total_chars": len(refusal),
                                    "citation_warnings": [],
                                    "validated_text": refusal,
                                },
                            )
                            return
                    elif low_conf and not lexical_grounded:
                        yield _sse(
                            "low_confidence",
                            {
                                "type": "low_confidence",
                                "reason": "marginal_rerank_confidence",
                                "top1_logit": top1_logit,
                            },
                        )

                # Stream tokens via cancellable async httpx (aborts immediately on client disconnect)
                cancel_ev = asyncio.Event()
                total_chars = 0
                answer_parts: list[str] = []

                async def _watch_disconnect() -> None:
                    while not cancel_ev.is_set():
                        try:
                            if await request.is_disconnected():
                                cancel_ev.set()
                                return
                        except Exception:
                            return
                        await asyncio.sleep(0.15)

                disc_task = asyncio.create_task(_watch_disconnect())
                try:
                    async for piece in synthesizer.astream_response(
                        req.query,
                        payload.get("records") or [],
                        mode=str(payload.get("mode") or "LOCAL"),
                        history=req.history[-16:],
                        max_context_chars=req.max_context_chars,
                        temperature=req.temperature,
                        cancel_event=cancel_ev,
                    ):
                        if cancel_ev.is_set():
                            break
                        total_chars += len(piece)
                        answer_parts.append(piece)
                        state.last_activity = time.monotonic()
                        yield _sse("token", {"text": piece})
                except Exception as exc:
                    if not cancel_ev.is_set():
                        yield _sse("error", {"message": str(exc)})
                        return
                finally:
                    cancel_ev.set()
                    disc_task.cancel()
                    try:
                        await disc_task
                    except (asyncio.CancelledError, Exception):
                        pass

                if await request.is_disconnected():
                    return

                full_answer = "".join(answer_parts)
                validated_answer, citation_warnings = validate_citations(
                    full_answer,
                    payload.get("records") or [],
                    ev_map,
                )
                elapsed_ms = round((time.perf_counter() - t_q) * 1000, 1)
                log_event(
                    "api.query_complete",
                    "ok",
                    run_id=run_id,
                    retrieval_ms=ret_ms,
                    elapsed_ms=elapsed_ms,
                    store=retriever.store_name,
                    mode=payload.get("mode"),
                    hits=len(payload.get("records") or []),
                    citation_warnings=len(citation_warnings),
                )
                await asyncio.to_thread(save_report)
                if deduped_recs and validated_answer.strip():
                    prior_qs = _prior_user_queries(req.history, req.query, limit=4)
                    fu_req = FollowupsRequest(
                        query=req.query,
                        answer=validated_answer,
                        records=deduped_recs,
                        history=req.history[-10:],
                    )
                    try:
                        fu_items = await asyncio.to_thread(
                            _call_llm_followups,
                            fu_req,
                            settings.llm_base_url,
                            get_active_model_id(),
                        )
                    except Exception:
                        fu_items = []
                    if len(fu_items) < 2:
                        fallback_fus = _filter_circular_followups(
                            _deterministic_followups(deduped_recs, req.query, catalog=catalog),
                            req.query,
                            prior_qs,
                        )
                        for f in fallback_fus:
                            if f not in fu_items:
                                fu_items.append(f)
                            if len(fu_items) >= 3:
                                break
                    if fu_items:
                        yield _sse("followups", {"followups": fu_items[:3]})
                done_payload: dict[str, Any] = {
                    "run_id": run_id,
                    "elapsed_ms": elapsed_ms,
                    "total_chars": total_chars,
                    "citation_warnings": citation_warnings,
                    "validated_text": validated_answer,
                }
                yield _sse("done", done_payload)
        except Exception as exc:
            yield _sse("error", {"message": f"{type(exc).__name__}: {exc}"})
        finally:
            state.active_requests = max(0, state.active_requests - 1)
            state.last_activity = time.monotonic()

    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=SSE_HEADERS)


@app.post("/api/chat/followups")
async def chat_followups(req: FollowupsRequest) -> dict[str, list[str]]:
    settings = get_settings()
    cat_rows = state.retriever.backend.paper_catalog() if state.retriever is not None else []
    fallback = _deterministic_followups(req.records, req.query, catalog=cat_rows)
    if not req.answer.strip():
        return {"followups": fallback}
    try:
        online = await asyncio.to_thread(is_server_online)
        if not online:
            return {"followups": fallback}
        items = await asyncio.to_thread(
            _call_llm_followups,
            req,
            settings.llm_base_url,
            get_active_model_id(),
        )
        return {"followups": items if items else fallback}
    except Exception:
        return {"followups": fallback}


class ChatTitleRequest(BaseModel):
    query: str = Field(..., min_length=1)
    answer: str = Field(default="")


def _deterministic_title(query: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9\s-]", " ", query or "").strip()
    stop = {"the", "a", "an", "of", "in", "on", "to", "for", "with", "and", "or", "is", "are", "what", "how", "why", "does", "do", "can", "you", "me", "about", "this", "that", "from", "by", "at", "as"}
    words = [w for w in clean.split() if w.lower() not in stop][:5]
    if not words:
        words = clean.split()[:4]
    title = " ".join(words).strip()
    return (title[:1].upper() + title[1:])[:48] if title else "New conversation"


def _call_llm_title(query: str, answer: str, base_url: str, model: str) -> str:
    prompt = (
        "Write a crisp 3 to 5 word title for this research chat turn. "
        "Output ONLY the title with no quotes or trailing punctuation.\n\n"
        f"Question: {(query or '')[:240]}\n"
        f"Answer: {(answer or '')[:320]}"
    )
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.2,
        "max_tokens": 20,
        "stream": False,
    }
    url = base_url.rstrip("/") + "/chat/completions"
    req_obj = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req_obj, timeout=4.0) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    raw = str(data.get("choices", [{}])[0].get("message", {}).get("content") or "")
    raw = re.sub(r"<think>[\s\S]*?</think>", "", raw, flags=re.I).strip()
    raw = raw.splitlines()[0].strip() if raw else ""
    raw = raw.strip(" \"'`.,:;!?-*#")
    return raw[:56]


@app.post("/api/chat/title")
async def chat_title(req: ChatTitleRequest) -> dict[str, str]:
    settings = get_settings()
    fallback = _deterministic_title(req.query)
    try:
        online = await asyncio.to_thread(is_server_online)
        if not online:
            return {"title": fallback}
        title = await asyncio.to_thread(
            _call_llm_title,
            req.query,
            req.answer,
            settings.llm_base_url,
            get_active_model_id(),
        )
        return {"title": title if len(title) >= 2 else fallback}
    except Exception:
        return {"title": fallback}


@app.post("/api/ingest/stream")
async def ingest_stream(
    files: list[UploadFile] = File(...),
    mode: str = Form(default="auto"),
    hybrid_mode: str = Form(default="auto"),
    ocr: bool = Form(default=False),
    force_ocr: bool = Form(default=False),
    vram_swap: bool | None = Form(default=None),
    keep_hybrid_warm: bool = Form(default=False),
    force: bool = Form(default=False),
    deep_scientific: bool = Form(default=False),
    verbose: bool = Form(default=True),
) -> StreamingResponse:
    retriever, _ = _require_services()
    settings = get_settings()

    # Validate parser mode BEFORE persisting any uploaded bytes to disk
    req_mode = (mode or "auto").lower().strip()
    if req_mode not in {"auto", "local", "hybrid", "pymupdf"}:
        raise HTTPException(status_code=400, detail=f"Invalid parser mode: {mode}")

    # Atomic all-or-nothing validation BEFORE writing any file into raw_pdfs/
    import tempfile
    from src.parser import _inspect_pdf

    staged_bytes: list[tuple[str, bytes]] = []
    preinspected: dict[str, tuple[dict[int, float], dict]] = {}
    rejected: list[str] = []
    for uf in files:
        safe_name = Path(uf.filename or "document.pdf").name
        if not safe_name.lower().endswith(".pdf"):
            rejected.append(f"{safe_name}: not a .pdf")
            continue
        raw = await uf.read()
        if not raw or len(raw) < 5 or not raw[:1024].lstrip().startswith(b"%PDF-"):
            rejected.append(f"{safe_name}: empty or invalid PDF header")
            continue
        # Validate PDF opens cleanly via _inspect_pdf on a temp file before touching raw_pdfs/
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tf:
                tf.write(raw)
                tmp_path = Path(tf.name)
            heights, st_info = _inspect_pdf(tmp_path)
            st_info = {**st_info, "file": safe_name}
            preinspected[safe_name] = (heights, st_info)
        except Exception as exc:
            rejected.append(f"{safe_name}: corrupt or unreadable PDF ({exc})")
            continue
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
        staged_bytes.append((safe_name, raw))

    if rejected:
        raise HTTPException(
            status_code=400,
            detail=f"Upload rejected (no files saved): {'; '.join(rejected)}",
        )
    if not staged_bytes:
        raise HTTPException(status_code=400, detail="No valid PDF files provided.")

    saved_paths: list[Path] = []
    file_meta: list[dict[str, Any]] = []
    pages_by_file: dict[str, int] = {}
    scanned_pages_by_file: dict[str, int] = {}
    raw_pdfs_dir = get_workspace_paths()["raw_pdfs"]
    for safe_name, raw in staged_bytes:
        dest = raw_pdfs_dir / safe_name
        dest.write_bytes(raw)
        saved_paths.append(dest)
        pre_info = preinspected.get(safe_name, ({}, {}))[1]
        page_cnt = int(pre_info.get("pages") or 0)
        if page_cnt <= 0:
            page_cnt = _fast_pdf_page_count(dest)
        scanned_cnt = int(pre_info.get("likely_scanned_pages") or 0)
        pages_by_file[safe_name] = page_cnt
        scanned_pages_by_file[safe_name] = scanned_cnt
        file_meta.append({
            "name": safe_name,
            "size_mb": round(len(raw) / (1024 ** 2), 2),
            "pages": page_cnt,
            "likely_scanned_pages": scanned_cnt,
        })
    total_pages = sum(pages_by_file.values())

    effective_ocr = bool(ocr or force_ocr)
    scanned_detected = False
    if deep_scientific or effective_ocr:
        resolved_mode = "hybrid"
    elif req_mode == "auto":
        has_scanned = any(
            st_info.get("likely_scanned_pages", 0) > 0
            for _, st_info in preinspected.values()
        )
        scanned_detected = has_scanned
        resolved_mode = "hybrid" if has_scanned else "local"
    else:
        resolved_mode = req_mode

    vram_decision = choose_ingest_vram_tier(resolved_mode, file_count=len(saved_paths))
    tier = str(vram_decision["tier"])
    provider_mode = str(vram_decision["provider_mode"])
    gpu_mem_limit = vram_decision["gpu_mem_limit"]
    if vram_swap is None:
        should_swap = bool(vram_decision["evict_llm"]) and settings.vram_swap
    else:
        should_swap = bool(vram_swap)

    run_id = new_run_id("upload")
    set_run_id(run_id)

    async def event_gen():
        t_batch = time.perf_counter()
        recent_lines: deque[str] = deque(maxlen=80)

        def _stamp(msg: str) -> str:
            line = f"[+{time.perf_counter() - t_batch:6.2f}s] {msg}"
            recent_lines.append(line)
            append_raw_log(run_id, line)
            return line

        async with state.store_lock:
            log_event(
                "api.upload_start",
                "ok",
                run_id=run_id,
                include_hw=True,
                files=file_meta,
                parser_mode=resolved_mode,
                hybrid_mode=hybrid_mode,
                ocr=ocr,
                vram_swap=should_swap,
                vram_tier=tier,
                vram_reason=vram_decision.get("reason"),
                vram_free_mb=vram_decision.get("free_mb"),
                keep_hybrid_warm=keep_hybrid_warm,
                force=force,
                in_process=True,
            )
            yield _sse(
                "log",
                {
                    "line": _stamp(
                        f"Run ID: {run_id} | mode={resolved_mode} | tier={tier} "
                        f"| free_vram={vram_decision.get('free_mb')}MB | swap={should_swap} | warm={keep_hybrid_warm} | force={force}"
                    )
                },
            )
            state.ingest_progress = {
                "active": True,
                "current_stage": "warmup",
                "total_pages": total_pages,
                "completed_pages": 0,
                "worker_count": len(saved_paths),
                "pages_by_file": dict(pages_by_file),
                "scanned_pages_by_file": dict(scanned_pages_by_file),
            }
            yield f"data: {json.dumps({'type': 'phase', 'phase': 'preflight', 'ts_ms': round(time.time() * 1000, 1), 'current_stage': 'warmup', 'total_pages': total_pages, 'completed_pages': 0, 'worker_count': len(saved_paths), 'meta': {'file_count': len(saved_paths), 'total_pages': total_pages, 'completed_pages': 0, 'current_stage': 'warmup', 'pages_by_file': pages_by_file, 'scanned_pages_by_file': scanned_pages_by_file, 'worker_count': len(saved_paths)}}, ensure_ascii=False)}\n\n"

            did_evict = False
            await asyncio.to_thread(unload_voice_models)
            if should_swap or (resolved_mode == "hybrid" and keep_hybrid_warm):
                async with state.llm_lock:
                    state.gpu_state = GpuState.SWAPPING_HYBRID
                    state.gpu_error = None
                    if should_swap:
                        action_label = (
                            "Unloading LLM model via router mode..."
                            if router_mode_enabled()
                            else "Evicting llama-server from VRAM..."
                        )
                        yield _sse("log", {"line": _stamp(action_label)})
                        did_evict = await asyncio.to_thread(evict_for_ingestion, force=True)
                        yield _sse("log", {"line": _stamp("LLM unloaded from VRAM." if did_evict else "VRAM eviction skipped.")})
                    if resolved_mode == "hybrid" and keep_hybrid_warm:
                        yield _sse("log", {"line": _stamp("Ensuring warm HybridServer daemon is online...")})
                        warm_url = await asyncio.to_thread(
                            ensure_hybrid_worker,
                            do_ocr=ocr,
                            enrich_formula=deep_scientific,
                        )
                        state.gpu_state = GpuState.HYBRID_READY if warm_url else GpuState.IDLE
                        yield _sse("log", {"line": _stamp(f"Warm HybridServer ready at {warm_url}" if warm_url else "Warm daemon unavailable; falling back to per-batch server.")})
                    else:
                        state.gpu_state = GpuState.IDLE

            loop = asyncio.get_running_loop()
            line_queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

            def _log_cb(clean: str) -> None:
                if clean:
                    loop.call_soon_threadsafe(line_queue.put_nowait, ("line", clean))

            def _event_cb(ev: dict[str, Any]) -> None:
                if isinstance(ev, dict):
                    loop.call_soon_threadsafe(line_queue.put_nowait, ("event", ev))

            def _run_in_process() -> None:
                set_run_id(run_id)
                try:
                    sched_ing = disable_ecoqos_and_set_normal_priority()
                    log_event(
                        "api.ingest_scheduling",
                        "ok" if sched_ing.get("ecoqos_disabled") or sched_ing.get("priority_set") else "noop",
                        run_id=run_id,
                        in_process=True,
                        **sched_ing,
                    )
                    with timed_span(
                        "api.ingest_in_process",
                        run_id=run_id,
                        include_hw=True,
                        vram_tier=tier,
                        provider_mode=provider_mode,
                        deep_scientific=deep_scientific,
                    ) as sub_meta:
                        warm_emb = (
                            retriever.embedder
                            if provider_mode == "cpu"
                            else get_embedder(
                                provider_mode=provider_mode,
                                gpu_mem_limit=int(gpu_mem_limit) if isinstance(gpu_mem_limit, int) else None,
                            )
                        )
                        try:
                            indexed = run_ingest_pipeline(
                                saved_paths,
                                do_ocr=bool((effective_ocr or scanned_detected) and resolved_mode == "hybrid"),
                                mode=resolved_mode,
                                hybrid_mode=hybrid_mode,
                                verbose=verbose,
                                log_cb=_log_cb,
                                event_cb=_event_cb,
                                embedder=warm_emb,
                                store=retriever.backend,
                                provider_mode=provider_mode,
                                gpu_mem_limit=int(gpu_mem_limit) if isinstance(gpu_mem_limit, int) else None,
                                force=force,
                                deep_scientific=deep_scientific,
                                preinspected=preinspected,
                            )
                        finally:
                            if warm_emb is not retriever.embedder:
                                from src.indexer import release_embedder

                                release_embedder(warm_emb)
                        sub_meta["indexed"] = len(indexed)
                        sub_meta["returncode"] = 0
                        loop.call_soon_threadsafe(line_queue.put_nowait, ("rc", 0))
                except Exception as exc:
                    loop.call_soon_threadsafe(line_queue.put_nowait, ("err", f"{type(exc).__name__}: {exc}"))

            threading.Thread(target=_run_in_process, daemon=True, name=f"ingest-{run_id}").start()

            rc = 0
            unreadable_by_file: dict[str, list[int]] = {}
            upload_warnings: list[str] = []
            completed_pages_by_file: dict[str, int] = {}
            current_stage = "warmup"
            while True:
                kind, val = await line_queue.get()
                if kind == "line":
                    yield _sse("log", {"line": _stamp(val)})
                elif kind == "event":
                    if isinstance(val, dict) and val.get("type") == "phase":
                        current_stage = _map_ingest_stage(str(val.get("phase") or ""))
                        done_pages = sum(completed_pages_by_file.values())
                        meta_obj = dict(val.get("meta") or {})
                        meta_obj.setdefault("total_pages", total_pages)
                        meta_obj.setdefault("completed_pages", done_pages)
                        meta_obj.setdefault("current_stage", current_stage)
                        meta_obj.setdefault("pages_by_file", pages_by_file)
                        meta_obj.setdefault("worker_count", len(saved_paths))
                        val = {
                            **val,
                            "current_stage": current_stage,
                            "total_pages": total_pages,
                            "completed_pages": done_pages,
                            "worker_count": len(saved_paths),
                            "meta": meta_obj,
                        }
                        state.ingest_progress = {
                            "active": current_stage != "ready",
                            "current_stage": current_stage,
                            "total_pages": total_pages,
                            "completed_pages": done_pages,
                            "worker_count": len(saved_paths),
                            "pages_by_file": dict(pages_by_file),
                            "scanned_pages_by_file": dict(scanned_pages_by_file),
                        }
                    elif isinstance(val, dict) and val.get("type") == "paper_progress":
                        st = val.get("stats") or {}
                        pid_ev = str(val.get("paper_id") or "")
                        ev_phase = str(val.get("phase") or "")
                        current_stage = _map_ingest_stage(ev_phase)
                        doc_pages = int(pages_by_file.get(pid_ev, 0) or st.get("pages") or 1)
                        if ev_phase in ("parsed", "embed_index", "delta_skip"):
                            completed_pages_by_file[pid_ev] = max(completed_pages_by_file.get(pid_ev, 0), doc_pages)
                        done_pages = sum(completed_pages_by_file.values())
                        val = {
                            **val,
                            "pages": doc_pages,
                            "completed_pages": done_pages,
                            "total_pages": total_pages,
                            "current_stage": current_stage,
                            "worker_count": len(saved_paths),
                        }
                        state.ingest_progress = {
                            "active": True,
                            "current_stage": current_stage,
                            "total_pages": total_pages,
                            "completed_pages": done_pages,
                            "worker_count": len(saved_paths),
                            "pages_by_file": dict(pages_by_file),
                            "scanned_pages_by_file": dict(scanned_pages_by_file),
                        }
                        upgs = st.get("unreadable_pages") or []
                        if pid_ev and upgs:
                            unreadable_by_file[pid_ev] = list(upgs)
                        for w in st.get("parser_warnings") or []:
                            w_str = f"{pid_ev}: {w}" if pid_ev else str(w)
                            if w_str not in upload_warnings:
                                upload_warnings.append(w_str)
                    elif isinstance(val, dict) and val.get("type") == "embed_progress":
                        current_stage = "embed"
                        done_pages = sum(completed_pages_by_file.values())
                        state.ingest_progress = {
                            "active": True,
                            "current_stage": "embed",
                            "total_pages": total_pages,
                            "completed_pages": done_pages,
                            "worker_count": len(saved_paths),
                            "pages_by_file": dict(pages_by_file),
                            "scanned_pages_by_file": dict(scanned_pages_by_file),
                            "embedded_units": int(val.get("embedded_units", 0)),
                            "total_units": int(val.get("total_units", 0)),
                            "embedded_files": int(val.get("embedded_files", 0)),
                            "total_files": int(val.get("total_files", len(saved_paths))),
                        }
                    yield f"data: {json.dumps(val, ensure_ascii=False, default=str)}\n\n"
                elif kind == "err":
                    rc = 1
                    yield _sse("error", {"message": val})
                    break
                else:
                    rc = int(val)
                    break

            if resolved_mode == "hybrid" and keep_hybrid_warm:
                yield _sse("log", {"line": _stamp("HybridServer kept warm for next upload. Reload LLM when ready to chat.")})
            elif not did_evict and await asyncio.to_thread(lambda: should_keep_llm_warm_after_upload(did_evict=did_evict)):
                state.last_activity = time.monotonic()
                state.gpu_state = GpuState.LLM_READY
                yield _sse("log", {"line": _stamp("LLM remained warm (skipping cold reload).")})
            elif did_evict or not await asyncio.to_thread(is_server_online):
                async with state.llm_lock:
                    state.gpu_state = GpuState.LOADING_LLM
                    state.gpu_error = None
                    yield f"data: {json.dumps({'type': 'phase', 'phase': 'llm_restore', 'ts_ms': round(time.time() * 1000, 1), 'meta': {}}, ensure_ascii=False)}\n\n"
                    reload_label = (
                        "Reloading LLM model via router mode..."
                        if router_mode_enabled() and await asyncio.to_thread(is_server_online)
                        else "Restoring local LLM into memory/VRAM..."
                    )
                    yield _sse("log", {"line": _stamp(reload_label)})
                    ok = await asyncio.to_thread(resume_after_ingestion, 45)
                    if not ok:
                        for _ in range(6):
                            await asyncio.sleep(1.0)
                            if await asyncio.to_thread(is_server_online):
                                ok = True
                                break
                    state.gpu_state = GpuState.LLM_READY if ok else GpuState.ERROR
                    if ok:
                        state.last_activity = time.monotonic()
                    else:
                        state.gpu_error = "LLM server did not come online after ingestion."
                    yield _sse("log", {"line": _stamp("LLM server online." if ok else "WARNING: LLM server did not come online.")})

            await asyncio.to_thread(_reload_retriever_store, retriever)
            total_s = round(time.perf_counter() - t_batch, 2)
            state.ingest_progress = {
                "active": False,
                "current_stage": "ready",
                "total_pages": total_pages,
                "completed_pages": total_pages if rc == 0 else sum(completed_pages_by_file.values()),
                "worker_count": len(saved_paths),
                "pages_by_file": dict(pages_by_file),
                "scanned_pages_by_file": dict(scanned_pages_by_file),
            }
            yield f"data: {json.dumps({'type': 'phase', 'phase': 'complete', 'ts_ms': round(time.time() * 1000, 1), 'current_stage': 'ready', 'total_pages': total_pages, 'completed_pages': total_pages if rc == 0 else sum(completed_pages_by_file.values()), 'worker_count': len(saved_paths), 'meta': {'returncode': rc, 'elapsed_s': total_s, 'total_pages': total_pages, 'completed_pages': total_pages if rc == 0 else sum(completed_pages_by_file.values()), 'current_stage': 'ready'}}, ensure_ascii=False)}\n\n"
            log_event(
                "api.upload_complete",
                "ok" if rc == 0 else "error",
                run_id=run_id,
                include_hw=True,
                elapsed_ms=round(total_s * 1000, 1),
                returncode=rc,
                parser_mode=resolved_mode,
            )
            await asyncio.to_thread(save_report)
            yield _sse("log", {"line": _stamp(f"=== Batch finished in {total_s:.2f}s (rc={rc}) ===")})
            yield _sse(
                "done",
                {
                    "run_id": run_id,
                    "returncode": rc,
                    "elapsed_s": total_s,
                    "warnings": upload_warnings,
                    "unreadable_pages": unreadable_by_file,
                    "corpus": _list_corpus_items(),
                },
            )

    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=SSE_HEADERS)


@app.post("/api/llm/start")
async def api_start_llm() -> dict[str, Any]:
    async with state.llm_lock:
        state.last_activity = time.monotonic()
        ok = await asyncio.to_thread(is_server_online)
        if not ok:
            state.gpu_error = None
            if get_settings().vram_swap:
                if is_hybrid_server_online():
                    state.gpu_state = GpuState.SWAPPING_HYBRID
                    await asyncio.to_thread(stop_hybrid_server)
                await asyncio.to_thread(stop_scientific_hybrid_worker)
            state.gpu_state = GpuState.LOADING_LLM
            ok = await asyncio.to_thread(start_llm_server, 45)
        state.gpu_state = GpuState.LLM_READY if ok else GpuState.ERROR
        if ok:
            state.last_activity = time.monotonic()
        else:
            state.gpu_error = "Local LLM server failed to start."
        log_event("api.llm_start", "ok" if ok else "error", llm_online=ok, gpu_state=state.gpu_state.value)
        return {"ok": bool(ok), "llm_online": bool(ok), "gpu_state": state.gpu_state.value}


@app.post("/api/llm/stop")
async def api_stop_llm() -> dict[str, Any]:
    async with state.llm_lock:
        await asyncio.to_thread(stop_llm_server)
        online = await asyncio.to_thread(is_server_online)
        state.gpu_state = GpuState.LLM_READY if online else (GpuState.HYBRID_READY if is_hybrid_server_online() else GpuState.IDLE)
        state.gpu_error = None
        log_event("api.llm_stop", "ok", llm_online=online, gpu_state=state.gpu_state.value)
        return {"ok": True, "llm_online": online, "gpu_state": state.gpu_state.value}


@app.post("/api/hybrid/start")
async def api_start_hybrid(req: HybridActionRequest) -> dict[str, Any]:
    async with state.llm_lock:
        settings = get_settings()
        state.gpu_state = GpuState.SWAPPING_HYBRID
        state.gpu_error = None
        if settings.vram_swap and await asyncio.to_thread(is_server_online):
            await asyncio.to_thread(evict_for_ingestion, force=True)
        url = await asyncio.to_thread(
            ensure_hybrid_worker,
            do_ocr=req.ocr,
            enrich_formula=req.deep_scientific,
        )
        state.gpu_state = GpuState.HYBRID_READY if url else GpuState.ERROR
        if not url:
            state.gpu_error = "HybridServer failed to start."
        return {
            "ok": bool(url),
            "url": url,
            "llm_online": is_server_online(),
            "gpu_state": state.gpu_state.value,
        }


@app.post("/api/hybrid/stop")
async def api_stop_hybrid(req: HybridActionRequest) -> dict[str, Any]:
    async with state.llm_lock:
        state.gpu_state = GpuState.SWAPPING_HYBRID
        state.gpu_error = None
        stopped = await asyncio.to_thread(stop_hybrid_server)
        await asyncio.to_thread(stop_scientific_hybrid_worker)
        llm_ok = is_server_online()
        if req.reload_llm and not llm_ok:
            state.gpu_state = GpuState.LOADING_LLM
            llm_ok = await asyncio.to_thread(start_llm_server, 45)
        state.gpu_state = GpuState.LLM_READY if llm_ok else GpuState.IDLE
        return {
            "ok": True,
            "hybrid_stopped": stopped,
            "llm_online": llm_ok,
            "gpu_state": state.gpu_state.value,
        }


@app.post("/api/sync")
async def api_sync_cache() -> dict[str, Any]:
    retriever, _ = _require_services()
    async with state.store_lock:
        rid = new_run_id("sync")
        set_run_id(rid)

        def _do_sync() -> int:
            idx = Neo4jIndexer()
            try:
                return idx.sync_cache(force=True)
            finally:
                idx.close()

        synced = await asyncio.to_thread(_do_sync)
        await asyncio.to_thread(_reload_retriever_store, retriever)
        await asyncio.to_thread(save_report)
    return {"ok": True, "synced": synced, "store": retriever.store_name}


@app.post("/api/diagnostics/probe")
async def api_run_probe() -> dict[str, Any]:
    probe = await asyncio.to_thread(run_probe, save=True)
    return probe


@app.get("/api/diagnostics/report", response_class=PlainTextResponse)
def api_get_report() -> str:
    return build_markdown_report(limit_runs=6, include_probe=True, include_raw_tail=100)


@app.delete("/api/diagnostics/logs")
def api_clear_logs() -> dict[str, Any]:
    return {"ok": True, "removed": clear_logs()}


class CreateWorkspaceRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    description: str = Field(default="", max_length=300)
    switch: bool = True


class ExportMatrixRequest(BaseModel):
    paper_ids: list[str] | None = None
    columns: list[str] | None = None
    format: str = Field(default="markdown")


class ExportAuditRequest(BaseModel):
    query: str = Field(default="")
    answer: str = Field(default="")
    records: list[dict[str, Any]] = Field(default_factory=list)
    format: str = Field(default="markdown")


@app.get("/api/workspaces")
def api_list_workspaces() -> dict[str, Any]:
    return {
        "active": get_active_workspace(),
        "workspaces": list_workspaces(),
    }


@app.post("/api/workspaces")
async def api_create_workspace(req: CreateWorkspaceRequest) -> dict[str, Any]:
    retriever, _ = _require_services()
    try:
        ws = await asyncio.to_thread(create_workspace, req.name, req.description)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if req.switch:
        async with state.store_lock:
            ws = await asyncio.to_thread(switch_workspace, ws["id"])
            await asyncio.to_thread(_reload_retriever_store, retriever)
    return {
        "ok": True,
        "workspace": ws,
        "active": get_active_workspace(),
        "workspaces": list_workspaces(),
    }


@app.post("/api/workspaces/{workspace_id}/switch")
async def api_switch_workspace(workspace_id: str) -> dict[str, Any]:
    retriever, _ = _require_services()
    async with state.store_lock:
        try:
            ws = await asyncio.to_thread(switch_workspace, workspace_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        await asyncio.to_thread(_reload_retriever_store, retriever)
        await asyncio.to_thread(_reconcile_cached_docs_into_db, retriever)
        corpus = _list_corpus_items()
    return {
        "ok": True,
        "active": ws["id"],
        "workspace": ws,
        "corpus_count": len(corpus),
    }


@app.delete("/api/workspaces/{workspace_id}")
async def api_delete_workspace(workspace_id: str) -> dict[str, Any]:
    retriever, _ = _require_services()
    async with state.store_lock:
        try:
            res = await asyncio.to_thread(delete_workspace, workspace_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if res.get("switched_to_default"):
            await asyncio.to_thread(_reload_retriever_store, retriever)
    return {"ok": True, **res, "workspaces": list_workspaces()}


@app.post("/api/export/matrix")
def api_export_matrix(req: ExportMatrixRequest) -> dict[str, Any]:
    ast_dir = get_workspace_paths()["docling_cache"]
    return build_comparison_matrix(
        ast_dir,
        paper_ids=req.paper_ids,
        columns=req.columns,
        fmt=req.format,
    )


@app.get("/api/export/bibtex")
def api_export_bibtex(
    paper_ids: str | None = Query(default=None),
    format: str = Query(default="text"),
):
    ast_dir = get_workspace_paths()["docling_cache"]
    ids = [p.strip() for p in paper_ids.split(",") if p.strip()] if paper_ids else None
    bib = build_bibtex(ast_dir, paper_ids=ids)
    if format.strip().lower() == "json":
        return {"format": "json", "content": bib}
    return PlainTextResponse(content=bib, media_type="text/plain; charset=utf-8")


@app.post("/api/export/audit")
def api_export_audit(req: ExportAuditRequest) -> dict[str, Any]:
    return build_citation_audit(req.query, req.answer, req.records, fmt=req.format)


# ---------------------------------------------------------------------------
# Chat Export to PDF (workspace-scoped chat_exports/ outside raw_pdfs/)
# ---------------------------------------------------------------------------
class ChatExportPdfRequest(BaseModel):
    title: str = Field(default="LitGraph Conversation")
    messages: list[dict[str, str]] = Field(default_factory=list)


def _get_chat_exports_dir() -> Path:
    ws_root = get_workspace_paths()["root"]
    out_dir = ws_root / "chat_exports"
    out_dir.mkdir(parents=True, exist_ok=True)
    return out_dir


def _safe_export_path(filename: str) -> Path:
    base = _get_chat_exports_dir().resolve()
    name = Path(filename).name
    if not name.lower().endswith(".pdf") or name != filename:
        raise HTTPException(status_code=400, detail="Invalid export filename")
    candidate = (base / name).resolve()
    if candidate.parent != base:
        raise HTTPException(status_code=400, detail="Invalid export path")
    return candidate


def _pdf_escape_latin1(text: str) -> str:
    safe = (
        text.replace("\u2014", "--")
        .replace("\u2013", "-")
        .replace("\u2018", "'")
        .replace("\u2019", "'")
        .replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2026", "...")
        .replace("\u00a0", " ")
    )
    safe = safe.encode("latin-1", "replace").decode("latin-1")
    return safe.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _wrap_text_lines(text: str, max_chars: int = 86) -> list[str]:
    import textwrap

    lines: list[str] = []
    for raw_para in (text or "").replace("\r\n", "\n").split("\n"):
        if not raw_para.strip():
            lines.append("")
            continue
        wrapped = textwrap.wrap(
            raw_para,
            width=max_chars,
            break_long_words=True,
            break_on_hyphens=False,
        )
        lines.extend(wrapped or [""])
    return lines


def _strip_inline_markdown(text: str) -> str:
    """Remove raw inline Markdown markers while preserving readable text."""
    s = re.sub(r"\*\*(.+?)\*\*", r"\1", text)
    s = re.sub(r"__(.+?)__", r"\1", s)
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"\*(?!\s)(.+?)(?<!\s)\*", r"\1", s)
    return s


def _classify_markdown_line(raw_line: str) -> tuple[str, str]:
    """Return (kind, cleaned_text) where kind in {'blank','heading','bullet','text'}."""
    stripped = raw_line.strip()
    if not stripped:
        return ("blank", "")
    m_head = re.match(r"^#{1,6}\s+(.*)$", stripped)
    if m_head:
        return ("heading", _strip_inline_markdown(m_head.group(1)).strip())
    m_bullet = re.match(r"^[-*+]\s+(.*)$", stripped)
    if m_bullet:
        return ("bullet", "- " + _strip_inline_markdown(m_bullet.group(1)).strip())
    # Pure bold standalone line acts as a section subheading
    if re.match(r"^(\*\*|__).+(\*\*|__)$", stripped) and len(stripped) <= 100:
        return ("heading", _strip_inline_markdown(stripped).strip())
    return ("text", _strip_inline_markdown(stripped))


def _build_pure_python_pdf(
    title: str,
    workspace_name: str,
    timestamp_str: str,
    messages: list[dict[str, str]],
) -> bytes:
    """Zero-dependency pure-Python PDF 1.4 writer (A4, Helvetica, paginated)."""
    page_w, page_h = 595, 842
    margin_x = 50
    top_y = page_h - 56
    bottom_y = 54

    pages_ops: list[list[str]] = [[]]
    y = top_y

    def new_page() -> None:
        nonlocal y
        pages_ops.append([])
        y = top_y

    def ensure_space(needed: float) -> None:
        if y - needed < bottom_y:
            new_page()

    def draw_text(x: float, ty: float, txt: str, size: int = 10, bold: bool = False, gray: float = 0.08) -> None:
        font = "/F2" if bold else "/F1"
        esc = _pdf_escape_latin1(txt)
        pages_ops[-1].append(
            f"BT {font} {size} Tf {gray:.2f} g {x:.1f} {ty:.1f} Td ({esc}) Tj ET"
        )

    # Header
    draw_text(margin_x, y, title[:90] or "LitGraph Conversation", size=16, bold=True, gray=0.05)
    y -= 20
    draw_text(margin_x, y, f"Workspace: {workspace_name}   |   Exported: {timestamp_str}", size=9, gray=0.40)
    y -= 14
    pages_ops[-1].append(f"0.75 G 0.6 w {margin_x} {y:.1f} m {page_w - margin_x} {y:.1f} l S")
    y -= 22

    for msg in messages:
        role = str(msg.get("role") or "assistant").strip().lower()
        label = "YOU" if role == "user" else "LITGRAPH"
        content = str(msg.get("content") or "").strip()
        if not content:
            continue

        ensure_space(40)
        draw_text(margin_x, y, label, size=9, bold=True, gray=0.22 if role == "user" else 0.15)
        y -= 16

        for raw_line in content.replace("\r\n", "\n").split("\n"):
            kind, cleaned = _classify_markdown_line(raw_line)
            if kind == "blank":
                y -= 6
                continue
            if kind == "heading":
                ensure_space(24)
                y -= 4
                for line in _wrap_text_lines(cleaned, max_chars=78):
                    ensure_space(16)
                    draw_text(margin_x, y, line, size=11, bold=True, gray=0.06)
                    y -= 15
                y -= 2
                continue
            for line in _wrap_text_lines(cleaned, max_chars=88):
                ensure_space(16)
                if line:
                    draw_text(margin_x, y, line, size=10, bold=False, gray=0.10)
                y -= 14

        y -= 10
        pages_ops[-1].append(f"0.88 G 0.4 w {margin_x} {y:.1f} m {page_w - margin_x} {y:.1f} l S")
        y -= 16

    total_pages = len(pages_ops)
    for idx, ops in enumerate(pages_ops, start=1):
        footer = f"Page {idx} of {total_pages}  -  LitGraph"
        esc = _pdf_escape_latin1(footer)
        ops.append(f"BT /F1 8 Tf 0.45 g {margin_x} 28 Td ({esc}) Tj ET")

    # Assemble PDF objects
    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog_id = add_obj(b"")  # placeholder 1
    pages_id = add_obj(b"")    # placeholder 2
    font_reg_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    font_bold_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>")

    page_ids: list[int] = []
    for ops in pages_ops:
        stream_data = ("\n".join(ops) + "\n").encode("latin-1", "replace")
        content_id = add_obj(
            f"<< /Length {len(stream_data)} >>\nstream\n".encode("ascii")
            + stream_data
            + b"endstream"
        )
        pid = add_obj(
            f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 {page_w} {page_h}] "
            f"/Resources << /Font << /F1 {font_reg_id} 0 R /F2 {font_bold_id} 0 R >> >> "
            f"/Contents {content_id} 0 R >>".encode("ascii")
        )
        page_ids.append(pid)

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[catalog_id - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")
    objects[pages_id - 1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for i, obj in enumerate(objects, start=1):
        offsets.append(len(out))
        out.extend(f"{i} 0 obj\n".encode("ascii"))
        out.extend(obj)
        out.extend(b"\nendobj\n")

    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))

    out.extend(
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\n"
        f"startxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    return bytes(out)


def _render_chat_pdf_bytes(title: str, workspace_name: str, messages: list[dict[str, str]]) -> bytes:
    from datetime import datetime

    try:
        from src.exporter import render_chat_pdf_bytes

        return render_chat_pdf_bytes(title, workspace_name, messages)
    except Exception:
        ts = datetime.now().strftime("%Y-%m-%d %H:%M")
        return _build_pure_python_pdf(title, workspace_name, ts, messages)


@app.post("/api/chat/export-pdf")
def api_export_chat_pdf(req: ChatExportPdfRequest) -> dict[str, Any]:
    from datetime import datetime

    title = (req.title or "LitGraph Conversation").strip()
    slug = re.sub(r"[^a-z0-9_-]+", "_", title.lower()).strip("_")[:48] or "chat"
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{slug}_{stamp}.pdf"
    ws_id = get_active_workspace()
    ws_name = ws_id
    for ws in list_workspaces():
        if ws.get("id") == ws_id:
            ws_name = str(ws.get("name") or ws_id)
            break

    pdf_bytes = _render_chat_pdf_bytes(title, ws_name, req.messages)
    out_path = _get_chat_exports_dir() / filename
    out_path.write_bytes(pdf_bytes)
    st = out_path.stat()
    return {
        "filename": filename,
        "title": title,
        "size_bytes": st.st_size,
        "created_at": st.st_mtime,
        "url": f"/api/exports/{filename}",
    }


@app.get("/api/exports")
def api_list_exports() -> dict[str, Any]:
    exp_dir = _get_chat_exports_dir()
    items: list[dict[str, Any]] = []
    for p in exp_dir.glob("*.pdf"):
        try:
            st = p.stat()
            stem = re.sub(r"_\d{8}_\d{6}$", "", p.stem).replace("_", " ").strip() or p.stem
            items.append(
                {
                    "filename": p.name,
                    "title": stem,
                    "size_bytes": st.st_size,
                    "created_at": st.st_mtime,
                    "url": f"/api/exports/{p.name}",
                }
            )
        except OSError:
            continue
    items.sort(key=lambda x: x["created_at"], reverse=True)
    return {"exports": items}


@app.get("/api/exports/{filename}")
def api_serve_export(filename: str):
    path = _safe_export_path(filename)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Export not found")
    return FileResponse(str(path), media_type="application/pdf", filename=path.name)


@app.delete("/api/exports/{filename}")
def api_delete_export(filename: str) -> dict[str, Any]:
    path = _safe_export_path(filename)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Export not found")
    path.unlink()
    return {"ok": True, "deleted": path.name}


class VoiceSpeakRequest(BaseModel):
    text: str
    voice: str = "af_heart"
    speed: float = 1.05


def _reload_retriever_store(retriever: LitGraphRetriever) -> None:
    """Fast pointer-swap reload guarded only by db_reload_lock."""
    with state.db_reload_lock:
        retriever.reload_store()


def _reconcile_cached_docs_into_db(retriever: LitGraphRetriever) -> int:
    """Index any cached docling_cache/*.json papers missing from the active workspace's corpus.db."""
    ws_paths = get_workspace_paths()
    raw_pdfs = ws_paths["raw_pdfs"]
    cache_dir = ws_paths["docling_cache"]
    if not raw_pdfs.exists() or not cache_dir.exists():
        return 0

    with state.db_reload_lock:
        indexed_ids = {
            str(e.get("paper_id") or "")
            for e in (retriever.backend.paper_catalog() or [])
            if e.get("paper_id")
        }
        missing_jsons: list[Path] = []
        for pdf in sorted(raw_pdfs.glob("*.pdf")):
            if pdf.name in indexed_ids:
                continue
            jp = cache_dir / f"{pdf.stem}.json"
            if jp.exists():
                missing_jsons.append(jp)

    if not missing_jsons:
        return 0

    tier_info = choose_ingest_vram_tier("local", file_count=len(missing_jsons))
    prov_mode = str(tier_info.get("provider_mode") or "cpu")
    cap_bytes = int(tier_info["gpu_mem_limit"]) if isinstance(tier_info.get("gpu_mem_limit"), int) else None
    rec_emb = (
        retriever.embedder
        if prov_mode == "cpu"
        else get_embedder(provider_mode=prov_mode, gpu_mem_limit=cap_bytes)
    )
    try:
        indexer = Neo4jIndexer(
            backend=retriever.backend,
            embedder=rec_emb,
            provider_mode=prov_mode,
            gpu_mem_limit=cap_bytes,
        )
        indexer.init_schema()
        indexer.index_files([str(p) for p in missing_jsons])
    finally:
        if rec_emb is not retriever.embedder:
            from src.indexer import release_embedder

            release_embedder(rec_emb)
    _reload_retriever_store(retriever)
    log_event(
        "api.corpus_reconcile",
        "ok",
        workspace=get_active_workspace(),
        reconciled=len(missing_jsons),
        provider_mode=prov_mode,
    )
    return len(missing_jsons)


@app.get("/api/voice/status")
def api_voice_status() -> dict[str, Any]:
    out = voice_status()
    streaming_ok = is_streaming_stt_available()
    tinyasr_ok = is_tinyasr_available()
    out["streaming_stt_available"] = streaming_ok
    out["streaming_stt_engine"] = STREAMING_STT_ENGINE if streaming_ok else None
    out["tinyasr_available"] = tinyasr_ok
    out["tinyasr_engine"] = TINYASR_ENGINE if tinyasr_ok else None
    return out


@app.get("/api/voice/tinyasr/{filename}")
def api_voice_tinyasr_asset(filename: str) -> FileResponse:
    media_type = TINYASR_ALLOWED_FILES.get(filename)
    if not media_type:
        raise HTTPException(status_code=404, detail="Unknown TinyASR asset")
    asset_path = (tinyasr_assets_dir() / filename).resolve()
    base_dir = tinyasr_assets_dir().resolve()
    if asset_path.parent != base_dir or not asset_path.is_file():
        raise HTTPException(status_code=404, detail="TinyASR asset not found")
    return FileResponse(
        path=str(asset_path),
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=86400"},
    )


def _extract_workspace_acronyms(active_paper_id: str = "") -> list[str]:
    if state.retriever is None:
        return []
    try:
        rows = list(state.retriever.backend.paper_catalog() or [])
    except Exception:
        return []
    aid = active_paper_id.strip().lower()
    if aid:
        rows.sort(key=lambda r: 0 if str(r.get("paper_id") or "").strip().lower() == aid else 1)
    return extract_acronyms_from_titles(str(row.get("title") or "") for row in rows[:40])


def _is_ws_request_allowed(ws: WebSocket) -> tuple[bool, str]:
    host_hdr = (ws.headers.get("host") or "").strip().lower()
    if host_hdr:
        if host_hdr.startswith("["):
            host_only = host_hdr.split("]", 1)[0] + "]"
        else:
            host_only = host_hdr.split(":", 1)[0]
        if host_only not in _LOOPBACK_HOSTS:
            return False, f"Forbidden host: {host_only}"
    origin = (ws.headers.get("origin") or "").strip()
    if origin:
        origin_host = (urlparse(origin).hostname or "").strip().lower()
        if origin_host and origin_host not in _LOOPBACK_HOSTS:
            return False, f"Forbidden origin: {origin_host}"
    return True, ""


@app.websocket("/ws/voice/stream")
async def ws_voice_stream(
    ws: WebSocket,
    active_paper_id: str = "",
    sample_rate: int = 16000,
) -> None:
    allowed, reason = _is_ws_request_allowed(ws)
    if not allowed:
        await ws.close(code=1008, reason=reason)
        return
    if not (MIN_SAMPLE_RATE <= int(sample_rate) <= MAX_SAMPLE_RATE):
        await ws.close(
            code=1008,
            reason=f"sample_rate must be between {MIN_SAMPLE_RATE} and {MAX_SAMPLE_RATE}",
        )
        return

    await ws.accept()
    recognizer = await asyncio.to_thread(get_streaming_recognizer)
    if recognizer is None:
        await ws.send_json(
            {
                "type": "error",
                "detail": get_streaming_stt_error() or "Streaming STT unavailable",
            }
        )
        await ws.close()
        return

    extra_acronyms = await asyncio.to_thread(_extract_workspace_acronyms, active_paper_id)
    session = StreamingSTTSession(
        recognizer=recognizer,
        extra_acronyms=extra_acronyms,
        sample_rate=int(sample_rate),
    )
    await ws.send_json(
        {"type": "ready", "engine": STREAMING_STT_ENGINE, "sample_rate": int(sample_rate)}
    )

    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            raw_bytes = msg.get("bytes")
            if raw_bytes is not None:
                if len(raw_bytes) > MAX_WS_AUDIO_CHUNK_BYTES:
                    await ws.send_json(
                        {
                            "type": "error",
                            "detail": f"Audio chunk exceeds {MAX_WS_AUDIO_CHUNK_BYTES} bytes",
                        }
                    )
                    await ws.close(code=1009, reason="Audio chunk too large")
                    break
                if not raw_bytes:
                    continue
                text, endpoint_hit = await asyncio.to_thread(session.accept_pcm16, raw_bytes)
                if text is not None:
                    await ws.send_json(
                        {"type": "partial", "text": text, "endpoint": endpoint_hit}
                    )
                continue
            raw_text = msg.get("text")
            if raw_text:
                if len(raw_text) > 4096:
                    continue
                try:
                    payload = json.loads(raw_text)
                except Exception:
                    continue
                if isinstance(payload, dict) and payload.get("type") == "stop":
                    final_text = await asyncio.to_thread(session.finish)
                    await ws.send_json({"type": "final", "text": final_text})
                    break
    except WebSocketDisconnect:
        pass
    finally:
        try:
            await ws.close()
        except Exception:
            pass


class VoiceWarmupRequest(BaseModel):
    model: str | None = None


@app.post("/api/voice/warmup")
async def api_voice_warmup(req: VoiceWarmupRequest | None = None) -> dict[str, Any]:
    model = req.model if req else None
    if model == "zipformer":
        if not is_streaming_stt_available():
            raise HTTPException(
                status_code=503,
                detail=get_streaming_stt_error() or "Streaming STT unavailable",
            )
        thread = preload_streaming_stt_async()
        return {
            "model": STREAMING_STT_ENGINE,
            "status": "loading" if thread is not None else "ready",
        }
    try:
        async with state.stt_lock:
            return await asyncio.to_thread(warmup_stt, model)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"STT warmup failed: {exc}") from exc


@app.post("/api/voice/transcribe")
async def api_voice_transcribe(
    request: Request,
    audio: UploadFile = File(...),
    model: str | None = Form(None),
    partial: bool = Form(False),
    active_paper_id: str | None = Form(None),
    prompt_hints: str | None = Form(None),
) -> dict[str, Any]:
    data = await audio.read()
    try:
        validate_audio_payload(len(data))
    except ValueError as exc:
        code = 413 if len(data) > MAX_AUDIO_BYTES else 400
        raise HTTPException(status_code=code, detail=str(exc)) from exc
    eff_hints = prompt_hints
    if not eff_hints:
        try:
            from src.voice_engine import build_stt_initial_prompt

            cat = state.retriever.backend.paper_catalog() if state.retriever is not None else []
            eff_hints = build_stt_initial_prompt(
                catalog=cat,
                active_paper_id=active_paper_id,
            )
        except Exception:
            eff_hints = None
    cancel_event = threading.Event()
    watcher_task: asyncio.Task[None] | None = None
    try:
        if partial:
            async def _watch_disconnect() -> None:
                try:
                    while not cancel_event.is_set():
                        if await request.is_disconnected():
                            cancel_event.set()
                            return
                        await asyncio.sleep(0.15)
                except asyncio.CancelledError:
                    cancel_event.set()
                    return

            watcher_task = asyncio.create_task(_watch_disconnect())
        async with state.stt_lock:
            result = await asyncio.to_thread(
                transcribe_wav_bytes,
                data,
                model,
                partial,
                cancel_event,
                eff_hints,
            )
        return {
            "text": result.get("text", ""),
            "model": result.get("model", ""),
            "elapsed_ms": result.get("elapsed_ms", 0),
            "skipped": bool(result.get("skipped", False)),
            "peak": result.get("peak", 0.0),
            "duration_s": result.get("duration_s", 0.0),
        }
    except asyncio.CancelledError:
        cancel_event.set()
        raise
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        cancel_event.set()
        if watcher_task is not None:
            watcher_task.cancel()


@app.post("/api/voice/speak")
async def api_voice_speak(req: VoiceSpeakRequest):
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="Empty text")
    try:
        async with state.tts_lock:
            wav_bytes, tier = await asyncio.to_thread(
                synthesize_wav_bytes, req.text, req.voice, req.speed
            )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Synthesis failed: {exc}") from exc
    return Response(content=wav_bytes, media_type="audio/wav", headers={"X-Voice-Tier": tier})


# ====================================================================
# User Data Persistence (per-workspace user.db)
# ====================================================================


class ThreadPatchRequest(BaseModel):
    title: str | None = None
    pinned: bool | None = None


class ChatMigrateRequest(BaseModel):
    threads: list[dict[str, Any]] = Field(default_factory=list)
    findings: list[dict[str, Any]] = Field(default_factory=list)


@app.get("/api/chats")
def api_list_chats() -> dict[str, Any]:
    return {"threads": user_db.list_threads()}


@app.put("/api/chats/{thread_id}")
def api_upsert_chat(thread_id: str, thread: dict[str, Any]) -> dict[str, Any]:
    payload = dict(thread)
    payload["id"] = thread_id
    try:
        return {"ok": True, "thread": user_db.upsert_thread(payload)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.patch("/api/chats/{thread_id}")
def api_patch_chat(thread_id: str, req: ThreadPatchRequest) -> dict[str, Any]:
    ok = user_db.patch_thread(thread_id, title=req.title, pinned=req.pinned)
    if not ok:
        raise HTTPException(status_code=404, detail=f"Thread '{thread_id}' not found.")
    return {"ok": True, "id": thread_id}


@app.delete("/api/chats/{thread_id}")
def api_delete_chat(thread_id: str) -> dict[str, Any]:
    ok = user_db.delete_thread(thread_id)
    if not ok:
        raise HTTPException(status_code=404, detail=f"Thread '{thread_id}' not found.")
    return {"ok": True, "deleted": thread_id}


@app.post("/api/chats/migrate")
def api_migrate_chats(req: ChatMigrateRequest) -> dict[str, Any]:
    existing_threads = {t["id"] for t in user_db.list_threads()}
    existing_findings = {f["id"] for f in user_db.list_findings()}
    migrated_threads = 0
    migrated_findings = 0
    for th in req.threads:
        tid = str(th.get("id") or "").strip()
        if not tid or tid in existing_threads:
            continue
        user_db.upsert_thread(th)
        existing_threads.add(tid)
        migrated_threads += 1
    for fn in req.findings:
        fid = str(fn.get("id") or "").strip()
        if not fid or fid in existing_findings:
            continue
        user_db.upsert_finding(fn)
        existing_findings.add(fid)
        migrated_findings += 1
    return {
        "ok": True,
        "migrated_threads": migrated_threads,
        "migrated_findings": migrated_findings,
    }


@app.get("/api/findings")
def api_list_findings() -> dict[str, Any]:
    return {"findings": user_db.list_findings()}


@app.post("/api/findings")
def api_upsert_finding(finding: dict[str, Any]) -> dict[str, Any]:
    try:
        return {"ok": True, "finding": user_db.upsert_finding(finding)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/findings/{finding_id}")
def api_delete_finding(finding_id: str) -> dict[str, Any]:
    ok = user_db.delete_finding(finding_id)
    if not ok:
        raise HTTPException(status_code=404, detail=f"Finding '{finding_id}' not found.")
    return {"ok": True, "deleted": finding_id}


# Optional production static serve if Next.js static export exists at frontend/out
FRONTEND_OUT = ROOT / "frontend" / "out"
if FRONTEND_OUT.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_OUT), html=True), name="frontend")
