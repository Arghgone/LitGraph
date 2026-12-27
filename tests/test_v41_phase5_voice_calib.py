"""v4.1 Phase 5 zero-LLM, zero-network voice-gate calibration unit tests."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np


class TestV41Phase5VoiceCalib(unittest.TestCase):
    def test_calibrate_synthetic_clips_zero_false_positives(self):
        from eval.calibrate_voice_gate import build_synthetic_clips, evaluate_clips

        res = evaluate_clips(build_synthetic_clips(), threshold=0.35, speech_pad_ms=400)
        self.assertEqual(res["false_positives"], 0)
        self.assertTrue(res["segment_filter_ok"])
        self.assertTrue(res["tail_window_ok"])
        self.assertTrue(res["passed"])

    def test_calibrate_quiet_speech_keeps_outer_edge_pad(self):
        from src.voice_gate import trim_speech_edges_silero

        sr = 16000
        # 2.0s audio with voiced burst in [0.8s, 1.2s] (windows 25..37 of 62)
        audio = np.ones(sr * 2, dtype=np.float32) * 0.05
        probs = np.zeros(62, dtype=np.float32)
        probs[25:38] = 0.9
        with (
            mock.patch("src.voice_gate._get_silero_session", return_value=None),
            mock.patch("src.voice_gate._energy_speech_probs", return_value=probs),
        ):
            has_sp, trimmed = trim_speech_edges_silero(audio, sample_rate=sr, threshold=0.35, speech_pad_ms=400)
        self.assertTrue(has_sp)
        # Should span ~0.4s burst + 0.4s leading pad + 0.4s trailing pad ~= 1.2s (>= 1.0s)
        self.assertGreaterEqual(len(trimmed), int(sr * 1.0))

    def test_calibrate_exits_cleanly_on_empty_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.run(
                [sys.executable, "eval/calibrate_voice_gate.py", "--dir", tmp],
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc.returncode, 0)
            self.assertIn("No .wav files found", proc.stdout)


if __name__ == "__main__":
    unittest.main()
