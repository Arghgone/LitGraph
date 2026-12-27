"""100% offline voice readiness gate, VRAM-safe device policy, VAD outer-edge trimming & audio slicing."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import numpy as np

from src.config import MODELS_DIR
from src.paths import DATA_DIR, ROOT
from src.server_manager import get_gpu_vram_info

MAX_AUDIO_BYTES = 25 * 1024 * 1024
MAX_AUDIO_SECONDS = 180.0
MIN_FREE_VRAM_FOR_VOICE_CUDA_MB = 1500
DEFAULT_STT_TIERS = ("base.en", "tiny.en", "small.en")
ALL_KNOWN_STT_TIERS = (
    "tiny.en", "base.en", "small.en", "medium.en",
    "tiny", "base", "small", "medium", "large-v3", "large-v3-turbo",
)

_silero_session: Any = None
_silero_load_attempted = False


def validate_audio_payload(size_bytes: int) -> None:
    """Reject empty or oversized audio payloads before buffering/decoding."""
    n = int(size_bytes or 0)
    if n <= 0:
        raise ValueError("Empty audio payload")
    if n > MAX_AUDIO_BYTES:
        raise ValueError(f"Audio payload exceeds {MAX_AUDIO_BYTES // (1024 * 1024)} MB limit")


def slice_tail_window(
    pcm_bytes: bytes,
    *,
    sample_rate: int = 16000,
    sample_width: int = 2,
    channels: int = 1,
    max_seconds: float = 8.0,
) -> bytes:
    """Return only the trailing <= max_seconds window of raw PCM bytes in O(1) time."""
    if not pcm_bytes or max_seconds <= 0:
        return b""
    frame_bytes = max(1, int(sample_width) * max(1, int(channels)))
    max_frames = max(1, int(round(float(sample_rate) * float(max_seconds))))
    max_bytes = max_frames * frame_bytes
    if len(pcm_bytes) <= max_bytes:
        return pcm_bytes
    tail = pcm_bytes[-max_bytes:]
    rem = len(tail) % frame_bytes
    if rem:
        tail = tail[rem:]
    return tail


def slice_tail_samples(
    samples: Any,
    sample_rate: int = 16000,
    max_seconds: float = 8.0,
) -> Any:
    """Return only the trailing <= max_seconds slice of a 1D audio sample sequence/array."""
    if samples is None or max_seconds <= 0:
        return samples
    max_len = max(1, int(round(float(sample_rate) * float(max_seconds))))
    if len(samples) <= max_len:
        return samples
    return samples[-max_len:]


def normalize_pcm_percentile(
    samples: np.ndarray,
    *,
    percentile: float = 99.5,
    target_peak: float = 0.85,
    max_gain: float = 12.0,
    min_rms: float = 0.0008,
) -> tuple[np.ndarray, float]:
    """Normalize float32 audio using percentile amplitude to ignore key-click spikes and cap hiss gain."""
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0:
        return arr, 0.0
    rms = float(np.sqrt(np.mean(arr * arr)))
    peak = float(np.max(np.abs(arr)))
    if rms < min_rms or peak < 0.0004:
        return arr, peak
    ref = float(np.percentile(np.abs(arr), percentile))
    if ref <= 1e-6:
        return arr, peak
    gain = min(float(max_gain), float(target_peak) / ref)
    if gain <= 1.0:
        return arr, peak
    normed = np.clip(arr * gain, -1.0, 1.0).astype(np.float32)
    return normed, float(np.max(np.abs(normed)))


def _get_silero_session() -> Any:
    """Load faster-whisper's bundled offline Silero VAD ONNX model once (zero downloads)."""
    global _silero_session, _silero_load_attempted
    if _silero_load_attempted:
        return _silero_session
    _silero_load_attempted = True
    try:
        import faster_whisper  # type: ignore
        import onnxruntime as ort  # type: ignore

        assets_dir = Path(faster_whisper.__file__).resolve().parent / "assets"
        vad_path = None
        for name in ("silero_vad_v6.onnx", "silero_vad.onnx"):
            cand = assets_dir / name
            if cand.exists():
                vad_path = cand
                break
        if vad_path is None:
            return None
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        _silero_session = ort.InferenceSession(
            str(vad_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
    except Exception:
        _silero_session = None
    return _silero_session


def _energy_speech_probs(arr: np.ndarray, window: int = 512) -> np.ndarray:
    n_win = len(arr) // window
    if n_win == 0:
        return np.array([], dtype=np.float32)
    frames = arr[: n_win * window].reshape(n_win, window)
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    # Map RMS softly into [0, 1] around typical speech energy
    return np.clip((rms - 0.004) / 0.025, 0.0, 1.0).astype(np.float32)


def trim_speech_edges_silero(
    samples: np.ndarray,
    *,
    sample_rate: int = 16000,
    threshold: float = 0.35,
    speech_pad_ms: int = 400,
) -> tuple[bool, np.ndarray]:
    """Outer-edge speech gate & trimmer: preserves mid-utterance pauses completely.

    Returns (has_speech, trimmed_audio).
    """
    arr = np.asarray(samples, dtype=np.float32)
    window = 512  # 32ms at 16 kHz (Silero v5/v6 standard)
    if arr.size < window:
        return False, np.array([], dtype=np.float32)

    probs: np.ndarray | None = None
    if sample_rate == 16000:
        sess = _get_silero_session()
        if sess is not None:
            try:
                input_names = {i.name for i in sess.get_inputs()}
                n_win = len(arr) // window
                p_list: list[float] = []
                if "state" in input_names:
                    state = np.zeros((2, 1, 128), dtype=np.float32)
                    sr_arr = np.array(16000, dtype=np.int64)
                    context = np.zeros((1, 64), dtype=np.float32)
                    for i in range(n_win):
                        chunk = arr[i * window : (i + 1) * window].reshape(1, window)
                        inp = np.concatenate([context, chunk], axis=1)
                        out = sess.run(None, {"input": inp, "state": state, "sr": sr_arr})
                        p_list.append(float(np.asarray(out[0]).reshape(-1)[0]))
                        state = out[1]
                        context = chunk[:, -64:]
                elif "h" in input_names and "c" in input_names:
                    h = np.zeros((2, 1, 64), dtype=np.float32)
                    c = np.zeros((2, 1, 64), dtype=np.float32)
                    sr_arr = np.array(16000, dtype=np.int64)
                    for i in range(n_win):
                        chunk = arr[i * window : (i + 1) * window].reshape(1, window)
                        out = sess.run(None, {"input": chunk, "h": h, "c": c, "sr": sr_arr})
                        p_list.append(float(np.asarray(out[0]).reshape(-1)[0]))
                        h, c = out[1], out[2]
                if p_list:
                    probs = np.asarray(p_list, dtype=np.float32)
            except Exception:
                probs = None

    if probs is None:
        probs = _energy_speech_probs(arr, window=window)

    # Require >= 2 consecutive 32ms windows (>= 64ms) to reject isolated transient key-click impulses
    above = probs >= float(threshold)
    if len(above) >= 2:
        consec = np.where(above[:-1] & above[1:])[0]
        hits = np.array([int(consec[0]), int(consec[-1]) + 1], dtype=np.int64) if consec.size > 0 else np.array([], dtype=np.int64)
    else:
        hits = np.where(above)[0]
    if hits.size == 0:
        return False, np.array([], dtype=np.float32)

    pad_samples = int(round((float(speech_pad_ms) / 1000.0) * float(sample_rate)))
    start = max(0, int(hits[0]) * window - pad_samples)
    end = min(len(arr), (int(hits[-1]) + 1) * window + pad_samples)
    return True, arr[start:end].astype(np.float32)


def keep_segment(seg: Any) -> bool:
    """Dual-signal hallucination/noise filter preserving quiet valid speech."""
    text = str(getattr(seg, "text", "") or "").strip()
    if not text:
        return False
    no_speech = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
    avg_lp = float(getattr(seg, "avg_logprob", 0.0) or 0.0)
    comp = float(getattr(seg, "compression_ratio", 1.0) or 1.0)
    if no_speech > 0.72 and avg_lp < -0.8:
        return False
    if comp > 2.6 and avg_lp < -0.6:
        return False
    return True


def select_voice_device() -> tuple[str, str]:
    """Return VRAM-safe (device, compute_type) for STT. Defaults to CPU int8 under 6 GB budget."""
    requested = os.getenv("LITGRAPH_VOICE_DEVICE", "cpu").strip().lower()
    if requested == "cuda":
        try:
            vram = get_gpu_vram_info() or {}
            free_mb = int(vram.get("free_mb") or 0)
            if bool(vram.get("supported")) and free_mb >= MIN_FREE_VRAM_FOR_VOICE_CUDA_MB:
                return "cuda", "float16"
        except Exception:
            pass
    return "cpu", "int8"


def _candidate_voice_dirs() -> list[Path]:
    dirs: list[Path] = [
        DATA_DIR / "models" / "voice",
        MODELS_DIR / "voice",
        ROOT / "data" / "models" / "voice",
    ]
    custom = os.getenv("LITGRAPH_VOICE_DIR", "").strip()
    if custom:
        dirs.insert(0, Path(custom))
    out: list[Path] = []
    seen: set[str] = set()
    for d in dirs:
        key = str(d.resolve()) if d.exists() else str(d)
        if key not in seen:
            seen.add(key)
            out.append(d)
    return out


def find_local_stt_model(tier: str | None = None) -> Path | None:
    """Locate a local faster-whisper snapshot directory containing model.bin without network access."""
    tiers = (tier,) + tuple(t for t in DEFAULT_STT_TIERS if t != tier) if tier else DEFAULT_STT_TIERS
    for vdir in _candidate_voice_dirs():
        stt_root = vdir / "stt"
        if not stt_root.exists():
            continue
        for t in tiers:
            slug = f"faster-whisper-{t}"
            for entry in stt_root.iterdir():
                if not entry.is_dir():
                    continue
                if entry.name.endswith(slug) or slug in entry.name:
                    if (entry / "model.bin").exists():
                        return entry
                    snaps = entry / "snapshots"
                    if snaps.is_dir():
                        for snap in sorted(snaps.iterdir(), reverse=True):
                            if snap.is_dir() and (snap / "model.bin").exists():
                                return snap
    return None


def list_cached_stt_tiers() -> list[str]:
    """Return sorted list of faster-whisper tiers actually present locally on disk."""
    found: set[str] = set()
    for vdir in _candidate_voice_dirs():
        stt_root = vdir / "stt"
        if not stt_root.exists():
            continue
        for entry in stt_root.iterdir():
            if not entry.is_dir():
                continue
            has_bin = (entry / "model.bin").exists()
            if not has_bin:
                snaps = entry / "snapshots"
                if snaps.is_dir():
                    has_bin = any(
                        s.is_dir() and (s / "model.bin").exists()
                        for s in snaps.iterdir()
                    )
            if not has_bin:
                continue
            name_low = entry.name.lower()
            for t in sorted(ALL_KNOWN_STT_TIERS, key=len, reverse=True):
                if name_low.endswith(f"faster-whisper-{t}") or f"faster-whisper-{t}" == name_low:
                    found.add(t)
                    break
    return sorted(found)


def find_local_tts_files(prefer_low_ram: bool = False) -> tuple[Path | None, Path | None, str]:
    """Locate local Kokoro ONNX model + voices-v1.0.bin files without network access."""
    for vdir in _candidate_voice_dirs():
        voices = vdir / "voices-v1.0.bin"
        if not voices.exists():
            continue
        fp16 = vdir / "kokoro-v1.0.fp16.onnx"
        int8 = vdir / "kokoro-v1.0.int8.onnx"
        fp32 = vdir / "kokoro-v1.0.onnx"
        candidates = (
            [(int8, "int8"), (fp16, "fp16"), (fp32, "fp32")]
            if prefer_low_ram
            else [(fp16, "fp16"), (fp32, "fp32"), (int8, "int8")]
        )
        for path, tier in candidates:
            if path.exists():
                return path, voices, tier
        return None, voices, "missing_model"
    return None, None, "missing_voices"


def get_voice_readiness(
    stt_tier: str | None = None,
    *,
    prefer_low_ram: bool = False,
) -> dict[str, Any]:
    """Check offline STT/TTS package + local model readiness with zero outbound calls and zero env mutation."""
    device, compute_type = select_voice_device()
    cached_tiers = list_cached_stt_tiers()

    stt_pkg = False
    try:
        import faster_whisper  # noqa: F401

        stt_pkg = True
    except Exception:
        pass

    tts_pkg = False
    try:
        import kokoro_onnx  # noqa: F401

        tts_pkg = True
    except Exception:
        pass

    stt_path = find_local_stt_model(stt_tier)
    if not stt_pkg:
        stt_avail = False
        stt_reason = "faster-whisper package not installed"
    elif stt_path is None:
        stt_avail = False
        stt_reason = "no local faster-whisper model.bin found (offline-only mode)"
    else:
        stt_avail = True
        stt_reason = "ready"

    tts_model_path, tts_voices_path, tts_tier = find_local_tts_files(prefer_low_ram=prefer_low_ram)
    if not tts_pkg:
        tts_avail = False
        tts_reason = "kokoro-onnx package not installed"
    elif tts_model_path is None or tts_voices_path is None:
        tts_avail = False
        tts_reason = f"local Kokoro ONNX files missing ({tts_tier})"
    else:
        tts_avail = True
        tts_reason = "ready"

    return {
        "offline_only": True,
        "cached_stt_tiers": cached_tiers,
        "stt": {
            "available": stt_avail,
            "engine": "faster-whisper",
            "device": device,
            "compute_type": compute_type,
            "model_path": str(stt_path) if stt_path else None,
            "cached_tiers": cached_tiers,
            "reason": stt_reason,
        },
        "tts": {
            "available": tts_avail,
            "engine": "kokoro-onnx",
            "device": "cpu",
            "tier": tts_tier if tts_avail else "browser_fallback",
            "model_path": str(tts_model_path) if tts_model_path else None,
            "voices_path": str(tts_voices_path) if tts_voices_path else None,
            "reason": tts_reason,
        },
    }
