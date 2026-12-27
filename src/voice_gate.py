"""100% offline voice readiness gate, VRAM-safe device policy, and bounded audio slicing."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from src.config import MODELS_DIR
from src.paths import DATA_DIR, ROOT
from src.server_manager import get_gpu_vram_info

MAX_AUDIO_BYTES = 25 * 1024 * 1024
MAX_AUDIO_SECONDS = 180.0
MIN_FREE_VRAM_FOR_VOICE_CUDA_MB = 1500
DEFAULT_STT_TIERS = ("base.en", "tiny.en", "small.en")


def enforce_offline_hf() -> None:
    """Guarantee faster-whisper / huggingface_hub never attempt network downloads at runtime."""
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"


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
                if slug in entry.name:
                    if (entry / "model.bin").exists():
                        return entry
                    snaps = entry / "snapshots"
                    if snaps.is_dir():
                        for snap in sorted(snaps.iterdir(), reverse=True):
                            if snap.is_dir() and (snap / "model.bin").exists():
                                return snap
    return None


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
    """Check offline STT/TTS package + local model readiness with zero outbound calls."""
    enforce_offline_hf()
    device, compute_type = select_voice_device()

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
        "stt": {
            "available": stt_avail,
            "engine": "faster-whisper",
            "device": device,
            "compute_type": compute_type,
            "model_path": str(stt_path) if stt_path else None,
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
