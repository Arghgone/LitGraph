"""Sprint 5 zero-LLM, zero-network tests: offline voice gate & split concurrency locks."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock


class TestSprint5VoiceLocks(unittest.TestCase):
    def test_voice_gate_blocks_missing_models_offline(self):
        from src import voice_gate

        with tempfile.TemporaryDirectory() as tmp:
            empty_dir = Path(tmp) / "empty_models"
            empty_dir.mkdir(parents=True, exist_ok=True)
            with mock.patch.object(voice_gate, "_candidate_voice_dirs", return_value=[empty_dir]):
                res = voice_gate.get_voice_readiness("base.en")
            self.assertTrue(res["offline_only"])
            self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
            self.assertFalse(res["stt"]["available"])
            self.assertIsNone(res["stt"]["model_path"])
            self.assertFalse(res["tts"]["available"])
            self.assertIsNone(res["tts"]["model_path"])

    def test_voice_gate_defaults_to_cpu_under_6gb_budget(self):
        from src import voice_gate

        old = os.environ.get("LITGRAPH_VOICE_DEVICE")
        os.environ["LITGRAPH_VOICE_DEVICE"] = "cuda"
        try:
            with mock.patch.object(
                voice_gate,
                "get_gpu_vram_info",
                return_value={"supported": True, "free_mb": 800, "total_mb": 6144, "source": "mock"},
            ):
                dev, ctype = voice_gate.select_voice_device()
            self.assertEqual((dev, ctype), ("cpu", "int8"))
        finally:
            if old is None:
                os.environ.pop("LITGRAPH_VOICE_DEVICE", None)
            else:
                os.environ["LITGRAPH_VOICE_DEVICE"] = old

    def test_slice_tail_window_caps_pcm_and_preserves_tail(self):
        from src.voice_gate import slice_tail_window

        sr = 16000
        frame_bytes = 2  # 16-bit mono
        # 20s PCM with a distinct marker at the very end
        pcm_20s = (b"\x01\x00" * (sr * 19)) + (b"\x7f\x00" * (sr - 4)) + b"TAILMARK"
        sliced = slice_tail_window(pcm_20s, sample_rate=sr, sample_width=2, channels=1, max_seconds=8.0)
        self.assertEqual(len(sliced), sr * frame_bytes * 8)
        self.assertTrue(sliced.endswith(b"TAILMARK"))

        # 3s PCM stays untouched
        pcm_3s = b"\x02\x00" * (sr * 3)
        self.assertEqual(
            slice_tail_window(pcm_3s, sample_rate=sr, sample_width=2, channels=1, max_seconds=8.0),
            pcm_3s,
        )

    def test_validate_audio_payload_rejects_empty_and_oversized(self):
        from src.voice_gate import MAX_AUDIO_BYTES, validate_audio_payload

        with self.assertRaises(ValueError):
            validate_audio_payload(0)
        with self.assertRaises(ValueError):
            validate_audio_payload(-10)
        with self.assertRaises(ValueError):
            validate_audio_payload(26 * 1024 * 1024)
        validate_audio_payload(1024)
        validate_audio_payload(MAX_AUDIO_BYTES)

    def test_split_locks_do_not_block_voice_or_db_during_ingest(self):
        from api.server import AppState

        st = AppState()
        self.assertIs(st.store_lock, st.ingest_lock)
        with st.ingest_lock:
            got_voice = st.voice_lock.acquire(blocking=False)
            self.assertTrue(got_voice, "voice_lock must not be blocked by ingest_lock")
            st.voice_lock.release()

            got_db = st.db_reload_lock.acquire(blocking=False)
            self.assertTrue(got_db, "db_reload_lock must not be blocked by ingest_lock")
            st.db_reload_lock.release()


if __name__ == "__main__":
    unittest.main()
