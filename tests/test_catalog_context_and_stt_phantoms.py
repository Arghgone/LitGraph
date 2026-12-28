"""Unit tests for authoritative paper catalog context injection and partial STT phantom filtering."""
from __future__ import annotations

import io
import unittest
import wave
from types import SimpleNamespace
from unittest import mock

import numpy as np

from src import voice_engine
from src.synthesizer import LitGraphSynthesizer


class TestCatalogContextAndSttPhantoms(unittest.TestCase):
    def test_global_context_injects_exact_catalog_and_separates_title_from_section(self) -> None:
        syn = LitGraphSynthesizer()
        catalog = [
            {"paper_id": "alpha.pdf", "title": "Alpha Study", "authors": ["Alice Smith", "Bob Jones"]},
            {"paper_id": "beta.pdf", "title": "Beta Study", "authors": []},
        ]
        payload = {
            "mode": "GLOBAL",
            "query": "Summarize all papers",
            "records": [
                {
                    "paper_id": "alpha.pdf",
                    "page_no": 5,
                    "section": "7 FUTURE WORK",
                    "text": "Future work explores scaling laws.",
                }
            ],
        }
        prep = syn.prepare_prompt_context(payload, paper_catalog=catalog)
        ctx = prep["context"]
        self.assertIn("WORKSPACE CATALOG (exact total: 2 papers", ctx)
        self.assertIn("alpha.pdf | Title: Alpha Study | Authors: Alice Smith, Bob Jones", ctx)
        self.assertIn("beta.pdf | Title: Beta Study | Authors: not detected", ctx)
        self.assertIn("title: Alpha Study", ctx)
        self.assertIn("authors: Alice Smith, Bob Jones", ctx)
        self.assertIn("section (not a paper title): 7 FUTURE WORK", ctx)

    def test_local_context_excludes_unrelated_papers_but_enriches_retrieved(self) -> None:
        syn = LitGraphSynthesizer()
        catalog = [
            {"paper_id": "alpha.pdf", "title": "Alpha Study", "authors": ["Alice Smith"]},
            {"paper_id": "unrelated.pdf", "title": "Unrelated Distractor", "authors": ["Eve Mallory"]},
        ]
        payload = {
            "mode": "LOCAL",
            "query": "What does Alpha Study report?",
            "records": [
                {
                    "paper_id": "alpha.pdf",
                    "page_no": 2,
                    "section": "5 EVALUATION",
                    "text": "Alpha achieved 93.4%.",
                }
            ],
        }
        prep = syn.prepare_prompt_context(payload, paper_catalog=catalog)
        ctx = prep["context"]
        self.assertNotIn("WORKSPACE CATALOG", ctx)
        self.assertNotIn("unrelated.pdf", ctx)
        self.assertNotIn("Unrelated Distractor", ctx)
        self.assertIn("title: Alpha Study", ctx)
        self.assertIn("authors: Alice Smith", ctx)
        self.assertIn("section (not a paper title): 5 EVALUATION", ctx)

    def test_partial_stt_suppresses_phantom_interjections(self) -> None:
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            t = np.linspace(0.0, 2.0, 32000, endpoint=False)
            pcm = (np.sin(2 * np.pi * 220 * t) * 12000).astype(np.int16)
            wf.writeframes(pcm.tobytes())
        wav_bytes = buf.getvalue()

        for phantom in ("Yeah...", "Whoaah...", "Um...", "Thanks for watching."):
            fake_model = SimpleNamespace(
                transcribe=lambda *_a, _txt=phantom, **_kw: (
                    iter([SimpleNamespace(text=_txt, no_speech_prob=0.1, avg_logprob=-0.2, compression_ratio=1.0)]),
                    None,
                )
            )
            with (
                mock.patch.object(
                    voice_engine,
                    "trim_speech_edges_silero",
                    return_value=(True, np.ones(32000, dtype=np.float32) * 0.2),
                ),
                mock.patch.object(voice_engine, "_ensure_stt_loaded", return_value=(fake_model, "small.en")),
            ):
                res = voice_engine.transcribe_wav_bytes(wav_bytes, partial=True)
            self.assertEqual(res["text"], "", f"expected phantom {phantom!r} to be suppressed")

        # Real multi-word partial speech must NOT be suppressed
        real_model = SimpleNamespace(
            transcribe=lambda *_a, **_kw: (
                iter([SimpleNamespace(text="Yeah that paper reports 93 percent", no_speech_prob=0.05, avg_logprob=-0.1, compression_ratio=1.0)]),
                None,
            )
        )
        with (
            mock.patch.object(
                voice_engine,
                "trim_speech_edges_silero",
                return_value=(True, np.ones(32000, dtype=np.float32) * 0.2),
            ),
            mock.patch.object(voice_engine, "_ensure_stt_loaded", return_value=(real_model, "small.en")),
        ):
            res_real = voice_engine.transcribe_wav_bytes(wav_bytes, partial=True)
        self.assertEqual(res_real["text"], "Yeah that paper reports 93 percent")


if __name__ == "__main__":
    unittest.main()
