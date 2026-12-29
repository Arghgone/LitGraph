from __future__ import annotations

import gc
import io
import os
import re
import threading
import time
import wave
from pathlib import Path
from typing import Any

import numpy as np

from src.paths import ROOT
from src.voice_gate import (
    find_local_stt_model,
    find_local_tts_files,
    get_voice_readiness,
    keep_segment,
    list_cached_stt_tiers,
    normalize_pcm_percentile,
    slice_tail_samples,
    trim_speech_edges_silero,
    validate_audio_payload,
)

VOICE_DIR = ROOT / "data" / "models" / "voice"
STT_CACHE_DIR = VOICE_DIR / "stt"
IDLE_UNLOAD_SEC = 300.0  # Reclaim RAM after 5 min idle

TINYASR_ENGINE = "tinyasr-en-ru-uk"
TINYASR_ALLOWED_FILES = {
    "tinyasr.wasm": "application/wasm",
    "tinyasr-relaxed.wasm": "application/wasm",
    "en-ru-uk.tzf": "application/octet-stream",
    "silero_vad.onnx": "application/octet-stream",
}


def tinyasr_assets_dir() -> Path:
    """Resolve local TinyASR offline asset directory (overridable via LITGRAPH_TINYASR_MODEL_DIR)."""
    env_dir = os.environ.get("LITGRAPH_TINYASR_MODEL_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return ROOT / "models" / "tinyasr"


def is_tinyasr_available() -> bool:
    """Return True iff the required TinyASR WASM and model assets are staged locally."""
    d = tinyasr_assets_dir()
    if not d.is_dir():
        return False
    return all(
        (d / fn).is_file() and (d / fn).stat().st_size > 0
        for fn in ("en-ru-uk.tzf", "silero_vad.onnx", "tinyasr.wasm")
    )

DEFAULT_KOKORO_VOICES = [
    {"id": "af_heart", "label": "Heart (US Female)", "lang": "en-us"},
    {"id": "af_bella", "label": "Bella (US Female)", "lang": "en-us"},
    {"id": "am_michael", "label": "Michael (US Male)", "lang": "en-us"},
    {"id": "am_adam", "label": "Adam (US Male)", "lang": "en-us"},
    {"id": "bf_emma", "label": "Emma (UK Female)", "lang": "en-gb"},
    {"id": "bm_george", "label": "George (UK Male)", "lang": "en-gb"},
]

_HALLUCINATION_RE = re.compile(
    r"^(?:thank you|thanks for watching|thanks|you|bye|yeah|whoa+h*|uh+|um+|hmm+|huh|oh|okay|ok|\[blank_audio\]|\(blank audio\)|\.+)[.!?…\s]*$",
    re.IGNORECASE,
)

_stt_lock = threading.RLock()
_tts_lock = threading.RLock()
_lock = _stt_lock  # backward-compatible alias
_stt_model: Any = None
_stt_model_name: str | None = None
_stt_last_used: float = 0.0

_tts_model: Any = None
_tts_model_file: str | None = None
_tts_last_used: float = 0.0


def available_ram_gb() -> float:
    """Return available system RAM in GB without touching GPU VRAM."""
    try:
        import psutil  # type: ignore

        return psutil.virtual_memory().available / (1024.0**3)
    except Exception:
        pass
    if os.name == "nt":
        try:
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return stat.ullAvailPhys / (1024.0**3)
        except Exception:
            pass
    return 4.0


def _find_local_stt_snapshot(tier: str) -> Path | None:
    """Locate a downloaded local faster-whisper snapshot directory containing model.bin."""
    return find_local_stt_model(tier)


def _is_stt_cached(tier: str) -> bool:
    return _find_local_stt_snapshot(tier) is not None


def select_stt_tier(override: str | None = None) -> str:
    """Memory-aware faster-whisper CPU int8 tier selection (prefers cached local tiers for offline speed)."""
    if override and override in {"tiny.en", "base.en", "small.en"}:
        if _is_stt_cached(override):
            return override
        for fb in ("base.en", "tiny.en", "small.en"):
            if _is_stt_cached(fb):
                return fb
        return override
    env_override = os.getenv("LITGRAPH_STT_MODEL", "").strip()
    if env_override in {"tiny.en", "base.en", "small.en"}:
        return env_override

    avail = available_ram_gb()
    if avail < 2.0 and _is_stt_cached("tiny.en"):
        return "tiny.en"
    order = ("small.en", "base.en", "tiny.en") if avail >= 3.5 else ("base.en", "tiny.en", "small.en")
    for candidate in order:
        if _is_stt_cached(candidate):
            return candidate
    if avail < 2.0:
        return "tiny.en"
    return "base.en"


def _select_kokoro_files() -> tuple[Path | None, Path | None, str]:
    """Memory-aware Kokoro ONNX precision selection (fp16 -> int8 -> fp32)."""
    return find_local_tts_files(prefer_low_ram=available_ram_gb() < 2.8)


def _maybe_evict_idle() -> None:
    global _stt_model, _stt_model_name, _tts_model, _tts_model_file
    now = time.monotonic()
    evicted = False
    if _stt_lock.acquire(blocking=False):
        try:
            if _stt_model is not None and (now - _stt_last_used) > IDLE_UNLOAD_SEC:
                _stt_model = None
                _stt_model_name = None
                evicted = True
        finally:
            _stt_lock.release()
    if _tts_lock.acquire(blocking=False):
        try:
            if _tts_model is not None and (now - _tts_last_used) > IDLE_UNLOAD_SEC:
                _tts_model = None
                _tts_model_file = None
                evicted = True
        finally:
            _tts_lock.release()
    if evicted:
        gc.collect()


def unload_voice_models() -> None:
    """Explicitly release STT & TTS RAM (e.g., before heavy ingest)."""
    global _stt_model, _stt_model_name, _tts_model, _tts_model_file
    with _stt_lock:
        _stt_model = None
        _stt_model_name = None
    with _tts_lock:
        _tts_model = None
        _tts_model_file = None
    gc.collect()


def _whisper_language_for_model(tier: str) -> str | None:
    return "en" if str(tier or "").strip().lower().endswith(".en") else None


def _ensure_stt_loaded(model_override: str | None = None) -> tuple[Any, str]:
    global _stt_model, _stt_model_name, _stt_last_used
    tier = select_stt_tier(model_override)
    stt_info = get_voice_readiness(tier)["stt"]
    snap_path = stt_info.get("model_path")
    if not snap_path or not stt_info.get("available"):
        raise RuntimeError(
            f"Offline STT model not ready ({stt_info.get('reason', 'missing local model')}). "
            "Place faster-whisper model.bin under data/models/voice/stt/."
        )
    from faster_whisper import WhisperModel  # type: ignore

    device = str(stt_info.get("device") or "cpu")
    compute_type = str(stt_info.get("compute_type") or "int8")
    if _stt_model is None or _stt_model_name != tier:
        _stt_model = None
        gc.collect()
        threads = max(2, min(6, (os.cpu_count() or 4) // 2))
        # Direct local path + local_files_only=True guarantees zero DNS / zero HTTP without mutating os.environ
        _stt_model = WhisperModel(
            str(snap_path),
            device=device,
            compute_type=compute_type,
            cpu_threads=threads,
            local_files_only=True,
        )
        _stt_model_name = tier
    _stt_last_used = time.monotonic()
    return _stt_model, tier


def warmup_stt(model_override: str | None = None) -> dict[str, Any]:
    """Pre-load faster-whisper into RAM on mic open so the first live partial is instant."""
    t0 = time.perf_counter()
    with _stt_lock:
        _maybe_evict_idle()
        _model, tier = _ensure_stt_loaded(model_override)
    return {"model": tier, "elapsed_ms": int((time.perf_counter() - t0) * 1000)}


def voice_status() -> dict[str, Any]:
    _maybe_evict_idle()
    tier = select_stt_tier()
    avail = round(available_ram_gb(), 2)
    readiness = get_voice_readiness(tier, prefer_low_ram=avail < 2.8)
    cached_tiers = list_cached_stt_tiers()
    return {
        **readiness,
        "available_ram_gb": avail,
        "cached_stt_tiers": cached_tiers,
        "stt_ready": bool(readiness["stt"]["available"]),
        "stt_tier": tier,
        "stt_loaded": _stt_model_name,
        "tts_ready": bool(readiness["tts"]["available"]),
        "tts_tier": readiness["tts"]["tier"],
        "tts_loaded": _tts_model_file,
        "voices": DEFAULT_KOKORO_VOICES,
    }


def _decode_pcm_wav_16k(wav_bytes: bytes) -> np.ndarray:
    """Decode standard 16-bit PCM WAV bytes into float32 mono array (no ffmpeg needed)."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        rate = wf.getframerate()
        raw = wf.readframes(wf.getnframes())

    if sampwidth != 2:
        raise ValueError(f"Expected 16-bit PCM WAV, got {sampwidth * 8}-bit")

    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)

    if rate != 16000 and len(audio) > 0:
        target_len = max(1, int(round(len(audio) * 16000.0 / rate)))
        x_old = np.linspace(0.0, 1.0, num=len(audio), endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
        audio = np.interp(x_new, x_old, audio).astype(np.float32)
    return audio


BASE_STT_PROMPT = (
    "Research papers, PDFs, corpus, authors, citations, tables, figures, arXiv, LitGraph."
)
_STT_ACRONYM_RE = re.compile(r"\b[A-Z][A-Z0-9-]{1,6}\b")
_STT_SKIP_WORDS = {
    "THE", "AND", "FOR", "WITH", "FROM", "THAT", "THIS", "INTO", "OVER", "UNDER", "USING",
    "PDF", "PDFS", "ARXIV", "FIG", "TABLE", "PAGE", "PART", "VOL", "SECTION",
    "the", "and", "for", "with", "from", "that", "this", "into", "over", "under", "using",
    "based", "study", "paper", "model", "models", "analysis", "results", "data",
}


def build_stt_initial_prompt(
    catalog: list[dict[str, Any]] | None = None,
    active_paper_id: str | None = None,
    prompt_hints: str | None = None,
    *,
    max_chars: int = 180,
) -> str:
    """Build a concise dynamic Whisper initial_prompt biased toward workspace/active-PDF acronyms."""
    terms: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        t = (tok or "").strip(" ,.;:()[]{}\"'")
        if not t or len(t) < 2:
            return
        k = t.lower()
        if k in seen or t in _STT_SKIP_WORDS or k in _STT_SKIP_WORDS:
            return
        seen.add(k)
        terms.append(t)

    if prompt_hints:
        for tok in re.split(r"[,;\s]+", prompt_hints):
            _add(tok)

    rows = list(catalog or [])
    if active_paper_id:
        aid = active_paper_id.strip().lower()
        rows.sort(key=lambda r: 0 if str(r.get("paper_id") or "").strip().lower() == aid else 1)

    # First pass: high-signal uppercase acronyms (e.g. DFT, BFT, RAG, LLM, CRISPR, M87)
    for row in rows[:20]:
        title = str(row.get("title") or "")
        for acr in _STT_ACRONYM_RE.findall(title):
            if any(c.isalpha() for c in acr):
                _add(acr)
        for alias in (row.get("aliases") or [])[:4]:
            al = str(alias or "").strip()
            if _STT_ACRONYM_RE.fullmatch(al):
                _add(al)

    # Second pass: distinctive title words (active paper prioritized)
    for row in rows[:10]:
        title = str(row.get("title") or "")
        for w in re.findall(r"[A-Za-z][A-Za-z0-9-]{3,16}", title):
            _add(w)
            if len(terms) >= 18:
                break

    if not terms:
        return BASE_STT_PROMPT
    out = BASE_STT_PROMPT
    for t in terms:
        cand = f"{out} {t}" if out.endswith(".") else f"{out}, {t}"
        if len(cand) > max_chars:
            break
        out = cand
    return out


def transcribe_wav_bytes(
    wav_bytes: bytes,
    model_override: str | None = None,
    partial: bool = False,
    cancel_event: threading.Event | None = None,
    prompt_hints: str | None = None,
) -> dict[str, Any]:
    """Run 100% offline faster-whisper CPU int8 transcription on 16kHz PCM WAV."""
    global _stt_last_used

    t0 = time.perf_counter()
    validate_audio_payload(len(wav_bytes))
    audio = _decode_pcm_wav_16k(wav_bytes)
    if partial:
        audio = slice_tail_samples(audio, sample_rate=16000, max_seconds=15.0)
    if len(audio) < 1600:  # < 0.1s
        return {
            "text": "",
            "model": _stt_model_name or select_stt_tier(model_override),
            "elapsed_ms": 0,
            "peak": 0.0,
            "duration_s": round(len(audio) / 16000.0, 2),
        }

    # Pre-normalization room-noise floor (prevents boosting quiet silence into hallucinations)
    raw_rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float32))))
    if raw_rms < 0.0025:
        return {
            "text": "",
            "model": _stt_model_name or select_stt_tier(model_override),
            "elapsed_ms": 0,
            "peak": 0.0,
            "duration_s": round(len(audio) / 16000.0, 2),
        }

    # 99.5th-percentile gain normalization (ignores key-click spikes, caps fan/room hiss gain)
    audio, peak = normalize_pcm_percentile(audio, percentile=99.5, target_peak=0.85, max_gain=6.0)
    if peak < 0.0004:
        return {
            "text": "",
            "model": _stt_model_name or select_stt_tier(model_override),
            "elapsed_ms": 0,
            "peak": round(peak, 5),
            "duration_s": round(len(audio) / 16000.0, 2),
        }

    # Offline Silero VAD outer-edge speech gate (identical threshold for live preview and final pass)
    vad_thresh = 0.38
    vad_pad_ms = 400
    has_speech, audio = trim_speech_edges_silero(audio, sample_rate=16000, threshold=vad_thresh, speech_pad_ms=vad_pad_ms)
    if not has_speech or len(audio) < 1600:
        return {
            "text": "",
            "model": _stt_model_name or select_stt_tier(model_override),
            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
            "peak": round(peak, 5),
            "duration_s": 0.0,
        }

    post_rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float32))))
    if post_rms < 0.008:
        return {
            "text": "",
            "model": _stt_model_name or select_stt_tier(model_override),
            "elapsed_ms": int((time.perf_counter() - t0) * 1000),
            "peak": round(peak, 5),
            "duration_s": 0.0,
        }

    if partial:
        acquired = _stt_lock.acquire(blocking=False)
        if not acquired:
            return {
                "text": "",
                "skipped": True,
                "model": _stt_model_name or select_stt_tier(model_override),
                "elapsed_ms": 0,
                "peak": round(peak, 5),
                "duration_s": round(len(audio) / 16000.0, 2),
            }
    else:
        acquired = _stt_lock.acquire(timeout=15.0)
        if not acquired:
            raise TimeoutError("STT engine busy — please try again")

    try:
        _maybe_evict_idle()
        model, tier = _ensure_stt_loaded(model_override)
        _stt_last_used = time.monotonic()

        eff_prompt = (
            build_stt_initial_prompt(prompt_hints=prompt_hints)
            if prompt_hints
            else BASE_STT_PROMPT
        )
        segments, _info = model.transcribe(
            audio,
            language=_whisper_language_for_model(tier),
            initial_prompt=eff_prompt,
            beam_size=2 if partial else 3,
            best_of=1,
            vad_filter=False,
            without_timestamps=True,
            condition_on_previous_text=False,
            no_speech_threshold=0.60,
            temperature=0.0,
        )
        parts: list[str] = []
        for seg in segments:
            if cancel_event is not None and cancel_event.is_set():
                break
            if keep_segment(seg):
                parts.append(seg.text.strip())
        text = re.sub(r"\s+", " ", " ".join(parts)).strip()
        if _HALLUCINATION_RE.match(text) and (partial or len(audio) < 16000 * 1.4):
            text = ""
        _stt_last_used = time.monotonic()
    finally:
        _stt_lock.release()

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "text": text,
        "skipped": False,
        "model": tier,
        "elapsed_ms": elapsed_ms,
        "peak": round(peak, 5),
        "duration_s": round(len(audio) / 16000.0, 2),
    }


def clean_text_for_speech(text: str) -> str:
    """Strip citations, markdown links/syntax, code blocks, and LaTeX noise for natural TTS."""
    s = text or ""
    s = re.sub(r"```[\s\S]*?```", " code block omitted. ", s)
    s = re.sub(r"\$\$[\s\S]*?\$\$", " equation. ", s)
    s = re.sub(r"\$[^$\n]+\$", " formula ", s)
    s = re.sub(r"\[([^\]]+)\]\(https?://[^)]+\)", r"\1", s)
    s = re.sub(r"\[[^\]]*\.pdf[^\]]*\]", "", s, flags=re.IGNORECASE)
    s = re.sub(r"\[E\d+(?:\s*[-–,]\s*E?\d+)*\]", "", s)
    s = re.sub(r"\[(\d+)\]", "", s)
    s = re.sub(r"https?://\S+", "", s)
    s = re.sub(r"[#*_`~>|]", " ", s)
    s = re.sub(r"\s+", " ", s).strip()
    return s[:1800]


def _encode_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    arr = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
    pcm = (arr * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def synthesize_wav_bytes(text: str, voice: str = "af_heart", speed: float = 1.05) -> tuple[bytes, str]:
    """Run 100% offline Kokoro ONNX TTS on CPU and return (wav_bytes, tier)."""
    global _tts_model, _tts_model_file, _tts_last_used

    cleaned = clean_text_for_speech(text)
    if not cleaned:
        raise ValueError("Empty text after cleaning")

    lang = "en-gb" if voice.startswith("b") else "en-us"
    speed = max(0.7, min(1.5, float(speed)))

    with _tts_lock:
        _maybe_evict_idle()
        tts_info = get_voice_readiness(prefer_low_ram=available_ram_gb() < 2.8)["tts"]
        mp_str = tts_info.get("model_path")
        vp_str = tts_info.get("voices_path")
        tier = str(tts_info.get("tier") or "unknown")
        if not tts_info.get("available") or not mp_str or not vp_str:
            raise RuntimeError(
                f"Kokoro ONNX model files not ready ({tts_info.get('reason', 'missing files')})"
            )
        model_path = Path(mp_str)
        voices_path = Path(vp_str)

        os.environ["ONNX_PROVIDER"] = "CPUExecutionProvider"
        from kokoro_onnx import Kokoro  # type: ignore

        if _tts_model is None or _tts_model_file != model_path.name:
            _tts_model = None
            gc.collect()
            _tts_model = Kokoro(str(model_path), str(voices_path))
            _tts_model_file = model_path.name

        _tts_last_used = time.monotonic()
        samples, sample_rate = _tts_model.create(cleaned, voice=voice, speed=speed, lang=lang)
        _tts_last_used = time.monotonic()

    return _encode_wav_bytes(samples, sample_rate), tier
