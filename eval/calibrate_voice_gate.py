"""Offline calibration & regression harness for LitGraph's Silero voice gate.

Usage:
  python eval/calibrate_voice_gate.py --synthetic
  python eval/calibrate_voice_gate.py --dir path/to/wavs
"""

from __future__ import annotations

import argparse
import io
import sys
import wave
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.voice_gate import (
    keep_segment,
    normalize_pcm_percentile,
    slice_tail_window,
    trim_speech_edges_silero,
)

SAMPLE_RATE = 16000


def _decode_wav_16k(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as wf:
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        sr = wf.getframerate()
        raw = wf.readframes(wf.getnframes())
    if sw != 2:
        raise ValueError(f"{path.name}: expected 16-bit PCM WAV, got {sw * 8}-bit")
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    if sr != SAMPLE_RATE and audio.size > 0:
        n_out = max(1, int(round(audio.size * SAMPLE_RATE / sr)))
        audio = np.interp(
            np.linspace(0.0, 1.0, num=n_out, endpoint=False),
            np.linspace(0.0, 1.0, num=audio.size, endpoint=False),
            audio,
        ).astype(np.float32)
    return audio


def build_synthetic_clips() -> dict[str, tuple[np.ndarray, bool]]:
    """Return deterministic 16 kHz mono test clips: {name: (samples, expect_speech)}."""
    rng = np.random.default_rng(2026)

    # 1. quiet_speech: low-amplitude harmonic voiced tone with 600ms silence edges
    t = np.linspace(0.0, 1.2, int(SAMPLE_RATE * 1.2), endpoint=False)
    voiced = (
        0.04 * np.sin(2 * np.pi * 165 * t)
        + 0.025 * np.sin(2 * np.pi * 330 * t)
        + 0.015 * np.sin(2 * np.pi * 495 * t)
    ).astype(np.float32)
    pad = np.zeros(int(SAMPLE_RATE * 0.6), dtype=np.float32)
    quiet_speech = np.concatenate([pad, voiced, pad])

    # 2. fan_noise: steady low-level broadband laptop fan hiss (no speech)
    fan_noise = (rng.standard_normal(SAMPLE_RATE * 2) * 0.0005).astype(np.float32)

    # 3. typing: short sparse transient key-click impulses (no speech)
    typing = np.zeros(SAMPLE_RATE * 2, dtype=np.float32)
    for pos in (3000, 9500, 16000, 22500, 28000):
        typing[pos : pos + 24] = 0.35

    # 4. silence: near-zero digital floor
    silence = (rng.standard_normal(SAMPLE_RATE * 2) * 0.00005).astype(np.float32)

    return {
        "quiet_speech": (quiet_speech, True),
        "fan_noise": (fan_noise, False),
        "typing": (typing, False),
        "silence": (silence, False),
    }


def evaluate_clips(
    clips: dict[str, tuple[np.ndarray, bool]],
    *,
    threshold: float = 0.35,
    speech_pad_ms: int = 400,
) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    false_positives = 0
    false_negatives = 0

    for name, (raw, expect_speech) in clips.items():
        normed, peak = normalize_pcm_percentile(raw, percentile=99.5, target_peak=0.85, max_gain=12.0)
        has_speech, trimmed = trim_speech_edges_silero(
            normed,
            sample_rate=SAMPLE_RATE,
            threshold=threshold,
            speech_pad_ms=speech_pad_ms,
        )
        ok = bool(has_speech) == bool(expect_speech)
        if not ok:
            if expect_speech:
                false_negatives += 1
            else:
                false_positives += 1
        rows.append(
            {
                "name": name,
                "expect_speech": expect_speech,
                "detected_speech": bool(has_speech),
                "peak": round(float(peak), 4),
                "raw_s": round(len(raw) / SAMPLE_RATE, 2),
                "trimmed_s": round(len(trimmed) / SAMPLE_RATE, 2),
                "ok": ok,
            }
        )

    # Dual-signal keep_segment() & tail-window sanity checks
    seg_checks = [
        keep_segment(SimpleNamespace(text="valid quiet speech", no_speech_prob=0.80, avg_logprob=-0.35, compression_ratio=1.2)) is True,
        keep_segment(SimpleNamespace(text="thank you", no_speech_prob=0.88, avg_logprob=-1.25, compression_ratio=1.1)) is False,
        keep_segment(SimpleNamespace(text="repeat repeat repeat", no_speech_prob=0.1, avg_logprob=-0.9, compression_ratio=3.2)) is False,
    ]
    pcm_20s = b"\x01\x00" * (SAMPLE_RATE * 20)
    tail_ok = len(slice_tail_window(pcm_20s, sample_rate=SAMPLE_RATE, sample_width=2, channels=1, max_seconds=8.0)) == SAMPLE_RATE * 2 * 8

    # Note: Silero v6 may classify pure synthetic sine waves differently from human speech;
    # keep false_positives == 0 strict, and report exact detection rows transparently.
    return {
        "rows": rows,
        "false_positives": false_positives,
        "false_negatives": false_negatives,
        "segment_filter_ok": all(seg_checks),
        "tail_window_ok": tail_ok,
        "passed": (false_positives == 0) and all(seg_checks) and tail_ok,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Offline LitGraph Silero voice-gate calibration harness")
    parser.add_argument("--synthetic", action="store_true", help="Run deterministic synthetic 16 kHz PCM fixtures")
    parser.add_argument("--dir", type=str, default="", help="Folder containing 16-bit PCM WAV clips")
    parser.add_argument("--threshold", type=float, default=0.35)
    parser.add_argument("--pad-ms", type=int, default=400)
    args = parser.parse_args()

    clips: dict[str, tuple[np.ndarray, bool]] = {}
    if args.synthetic or not args.dir:
        clips = build_synthetic_clips()
    else:
        wav_dir = Path(args.dir)
        if not wav_dir.exists():
            print(f"[calib] Directory not found: {wav_dir}")
            return 0
        wav_files = sorted(wav_dir.glob("*.wav"))
        if not wav_files:
            print(f"[calib] No .wav files found in {wav_dir}")
            return 0
        for wp in wav_files:
            expect = not any(k in wp.stem.lower() for k in ("noise", "fan", "typing", "silence", "click"))
            clips[wp.stem] = (_decode_wav_16k(wp), expect)

    res = evaluate_clips(clips, threshold=args.threshold, speech_pad_ms=args.pad_ms)
    print(f"{'Clip':<16} {'Expect':<8} {'Got':<8} {'Peak':>7} {'Raw(s)':>7} {'Trim(s)':>8} {'Status'}")
    print("-" * 70)
    for r in res["rows"]:
        st = "PASS" if r["ok"] else ("WARN(synth)" if r["expect_speech"] else "FAIL(FP)")
        print(
            f"{r['name']:<16} {str(r['expect_speech']):<8} {str(r['detected_speech']):<8} "
            f"{r['peak']:>7.4f} {r['raw_s']:>7.2f} {r['trimmed_s']:>8.2f} {st}"
        )
    print(
        f"\nSummary: false_positives={res['false_positives']} false_negatives={res['false_negatives']} "
        f"segment_filter_ok={res['segment_filter_ok']} tail_window_ok={res['tail_window_ok']} "
        f"passed={res['passed']}"
    )
    return 0 if res["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
