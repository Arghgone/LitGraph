"""Pass 2A zero-LLM, zero-network backend & voice pipeline unit tests."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np


class TestPass2AVoiceBackend(unittest.TestCase):
    def test_percentile_gain_ignores_keyclick_spike_and_caps_room_hiss(self):
        from src.voice_gate import normalize_pcm_percentile

        # Low-level speech-like sine wave (amp 0.05) with one huge key-click spike (amp 0.99)
        t = np.linspace(0.0, 1.0, 16000, endpoint=False)
        sig = (0.05 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
        sig[100] = 0.99
        normed, new_peak = normalize_pcm_percentile(sig, percentile=99.5, target_peak=0.85, max_gain=12.0)
        # Percentile ignores the single 0.99 click, so steady wave is boosted significantly
        self.assertGreater(float(np.percentile(np.abs(normed), 95)), 0.30)
        self.assertLessEqual(new_peak, 1.0)

        # Very quiet room hiss (below noise floor RMS) is NOT boosted 35x
        hiss = (np.random.default_rng(42).standard_normal(16000) * 0.0002).astype(np.float32)
        hiss_out, _ = normalize_pcm_percentile(hiss, percentile=99.5, target_peak=0.85, max_gain=12.0)
        self.assertTrue(np.allclose(hiss_out, hiss))

    def test_silero_outer_edge_trimmer_preserves_mid_utterance_pause_and_rejects_silence(self):
        from src.voice_gate import trim_speech_edges_silero

        sr = 16000
        # Pure silence rejected
        silence = np.zeros(sr * 2, dtype=np.float32)
        has_sp, trimmed = trim_speech_edges_silero(silence, sample_rate=sr)
        self.assertFalse(has_sp)
        self.assertEqual(len(trimmed), 0)

        # Speech + 1.0s mid-utterance pause + speech, with leading/trailing silence (mock probs cleanly)
        audio = np.ones(sr * 5, dtype=np.float32) * 0.1
        # Windows of 512 samples -> ~31.25 windows/sec; total ~156 windows
        fake_probs = np.zeros(156, dtype=np.float32)
        fake_probs[30:50] = 0.9   # burst 1
        fake_probs[80:100] = 0.9  # burst 2 after pause
        with (
            mock.patch("src.voice_gate._get_silero_session", return_value=None),
            mock.patch("src.voice_gate._energy_speech_probs", return_value=fake_probs),
        ):
            has_sp, out = trim_speech_edges_silero(audio, sample_rate=sr, threshold=0.35, speech_pad_ms=400)
        self.assertTrue(has_sp)
        # Must keep full span from burst 1 start (-400ms) through burst 2 end (+400ms), preserving the pause
        expected_min = (100 - 30) * 512
        self.assertGreaterEqual(len(out), expected_min)

    def test_keep_segment_dual_signal_filter(self):
        from src.voice_gate import keep_segment

        # Valid quiet speech (high no_speech_prob alone does NOT drop if avg_logprob is good)
        self.assertTrue(keep_segment(SimpleNamespace(text="hello world", no_speech_prob=0.80, avg_logprob=-0.35, compression_ratio=1.2)))
        # Noise/hallucination dropped when BOTH signals indicate low confidence
        self.assertFalse(keep_segment(SimpleNamespace(text="thank you", no_speech_prob=0.85, avg_logprob=-1.2, compression_ratio=1.1)))
        # Repetitive loop dropped
        self.assertFalse(keep_segment(SimpleNamespace(text="la la la la", no_speech_prob=0.1, avg_logprob=-0.9, compression_ratio=3.1)))
        # Empty dropped
        self.assertFalse(keep_segment(SimpleNamespace(text="   ", no_speech_prob=0.0, avg_logprob=-0.1, compression_ratio=1.0)))

    def test_voice_gate_does_not_mutate_hf_hub_offline_env(self):
        from src import voice_gate

        old_hf = os.environ.pop("HF_HUB_OFFLINE", None)
        old_tf = os.environ.pop("TRANSFORMERS_OFFLINE", None)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                with mock.patch.object(voice_gate, "_candidate_voice_dirs", return_value=[Path(tmp)]):
                    voice_gate.get_voice_readiness("base.en")
            self.assertNotIn("HF_HUB_OFFLINE", os.environ)
            self.assertNotIn("TRANSFORMERS_OFFLINE", os.environ)
        finally:
            if old_hf is not None:
                os.environ["HF_HUB_OFFLINE"] = old_hf
            if old_tf is not None:
                os.environ["TRANSFORMERS_OFFLINE"] = old_tf

    def test_stt_and_tts_locks_are_independent(self):
        from api.server import AppState
        from src import voice_engine

        self.assertIsNot(voice_engine._stt_lock, voice_engine._tts_lock)
        with voice_engine._stt_lock:
            got_tts = voice_engine._tts_lock.acquire(blocking=False)
            self.assertTrue(got_tts)
            voice_engine._tts_lock.release()

        st = AppState()
        self.assertIsNot(st.stt_lock, st.tts_lock)
        self.assertIs(st.voice_lock, st.stt_lock)
        with st.stt_lock:
            got_api_tts = st.tts_lock.acquire(blocking=False)
            self.assertTrue(got_api_tts)
            st.tts_lock.release()

    def test_language_selection_en_vs_multilingual(self):
        from src.voice_engine import _whisper_language_for_model

        self.assertEqual(_whisper_language_for_model("base.en"), "en")
        self.assertEqual(_whisper_language_for_model("small.en"), "en")
        self.assertIsNone(_whisper_language_for_model("base"))
        self.assertIsNone(_whisper_language_for_model("large-v3-turbo"))

    def test_cached_stt_tiers_reported_in_readiness(self):
        from src import voice_gate

        with tempfile.TemporaryDirectory() as tmp:
            vdir = Path(tmp) / "voice"
            snap_en = vdir / "stt" / "models--Systran--faster-whisper-tiny.en" / "snapshots" / "abc"
            snap_en.mkdir(parents=True, exist_ok=True)
            (snap_en / "model.bin").write_bytes(b"bin")
            snap_multi = vdir / "stt" / "models--Systran--faster-whisper-small"
            snap_multi.mkdir(parents=True, exist_ok=True)
            (snap_multi / "model.bin").write_bytes(b"bin")

            with mock.patch.object(voice_gate, "_candidate_voice_dirs", return_value=[vdir]):
                res = voice_gate.get_voice_readiness("tiny.en")
            self.assertEqual(res["cached_stt_tiers"], ["small", "tiny.en"])
            self.assertEqual(res["stt"]["cached_tiers"], ["small", "tiny.en"])

    def test_no_sullAvailExtendedVirtual_typo_remains(self):
        root = Path(__file__).resolve().parents[1]
        for folder in ("src", "api"):
            for fp in (root / folder).glob("*.py"):
                txt = fp.read_text(encoding="utf-8", errors="ignore")
                self.assertNotIn("sullAvailExtendedVirtual", txt, f"Typo found in {fp}")

    def test_transcribe_cancel_event_stops_between_segments(self):
        import io
        import threading
        import wave
        from src import voice_engine

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            t = np.linspace(0.0, 1.0, 16000, endpoint=False)
            pcm = (np.sin(2 * np.pi * 220 * t) * 12000).astype(np.int16)
            wf.writeframes(pcm.tobytes())
        wav_bytes = buf.getvalue()

        cancel_ev = threading.Event()
        seen: list[str] = []

        def _fake_segments():
            for idx in range(3):
                if idx == 1:
                    cancel_ev.set()
                seen.append(f"seg{idx}")
                yield SimpleNamespace(text=f"word{idx}", no_speech_prob=0.01, avg_logprob=-0.1, compression_ratio=1.0)

        fake_model = SimpleNamespace(transcribe=lambda *a, **kw: (_fake_segments(), None))
        with (
            mock.patch.object(voice_engine, "trim_speech_edges_silero", return_value=(True, np.ones(16000, dtype=np.float32) * 0.2)),
            mock.patch.object(voice_engine, "_ensure_stt_loaded", return_value=(fake_model, "base.en")),
        ):
            res = voice_engine.transcribe_wav_bytes(wav_bytes, partial=True, cancel_event=cancel_ev)
        self.assertEqual(res["text"], "word0")
        self.assertEqual(len(seen), 2)

    def test_select_stt_tier_prefers_cached_small_en_when_ram_sufficient(self):
        from src import voice_engine

        old_env = os.environ.pop("LITGRAPH_STT_MODEL", None)
        try:
            with (
                mock.patch.object(voice_engine, "available_ram_gb", return_value=4.5),
                mock.patch.object(voice_engine, "_is_stt_cached", side_effect=lambda t: t in {"small.en", "base.en", "tiny.en"}),
            ):
                self.assertEqual(voice_engine.select_stt_tier(), "small.en")

            with (
                mock.patch.object(voice_engine, "available_ram_gb", return_value=2.8),
                mock.patch.object(voice_engine, "_is_stt_cached", side_effect=lambda t: t in {"small.en", "base.en", "tiny.en"}),
            ):
                self.assertEqual(voice_engine.select_stt_tier(), "base.en")

            with (
                mock.patch.object(voice_engine, "available_ram_gb", return_value=4.5),
                mock.patch.object(voice_engine, "_is_stt_cached", side_effect=lambda t: t == "tiny.en"),
            ):
                self.assertEqual(voice_engine.select_stt_tier(), "tiny.en")
        finally:
            if old_env is not None:
                os.environ["LITGRAPH_STT_MODEL"] = old_env

    def test_transcribe_final_uses_beam_size_3_and_partial_uses_2(self):
        import io
        import wave
        from src import voice_engine

        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            t = np.linspace(0.0, 1.0, 16000, endpoint=False)
            pcm = (np.sin(2 * np.pi * 220 * t) * 12000).astype(np.int16)
            wf.writeframes(pcm.tobytes())
        wav_bytes = buf.getvalue()

        seen_beams: list[int] = []

        def _fake_transcribe(*_a, **kw):
            seen_beams.append(int(kw.get("beam_size", 0)))
            return (iter([SimpleNamespace(text="hello", no_speech_prob=0.01, avg_logprob=-0.1, compression_ratio=1.0)]), None)

        fake_model = SimpleNamespace(transcribe=_fake_transcribe)
        with (
            mock.patch.object(voice_engine, "trim_speech_edges_silero", return_value=(True, np.ones(16000, dtype=np.float32) * 0.2)),
            mock.patch.object(voice_engine, "_ensure_stt_loaded", return_value=(fake_model, "small.en")),
        ):
            voice_engine.transcribe_wav_bytes(wav_bytes, partial=True)
            voice_engine.transcribe_wav_bytes(wav_bytes, partial=False)
        self.assertEqual(seen_beams, [2, 3])


if __name__ == "__main__":
    unittest.main()
