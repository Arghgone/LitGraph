"""Unit tests for LIBRARY SSE records/follow-ups and STT domain prompt + RMS floor."""
from __future__ import annotations

import asyncio
import io
import json
import unittest
import wave
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import numpy as np

from api import server
from src import voice_engine


class _FakeRequest:
    async def is_disconnected(self) -> bool:
        return False


def _make_wav(samples: np.ndarray, sample_rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        pcm = np.clip(samples * 32767.0, -32768, 32767).astype(np.int16)
        wf.writeframes(pcm.tobytes())
    return buf.getvalue()


def _parse_sse(raw: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    cur_event = ""
    cur_data = ""
    for line in raw.splitlines():
        if line.startswith("event:"):
            cur_event = line.split(":", 1)[1].strip()
        elif line.startswith("data:"):
            cur_data = line.split(":", 1)[1].strip()
        elif not line.strip() and cur_event:
            events.append((cur_event, json.loads(cur_data) if cur_data else {}))
            cur_event = ""
            cur_data = ""
    if cur_event:
        events.append((cur_event, json.loads(cur_data) if cur_data else {}))
    return events


class TestFollowupsLibraryAndStt(unittest.TestCase):
    def test_library_sse_emits_clickable_records_and_followups(self) -> None:
        catalog = [
            {"paper_id": "alpha.pdf", "title": "Alpha Study", "authors": ["Alice"]},
            {"paper_id": "beta.pdf", "title": "Beta Study", "authors": ["Bob"]},
        ]
        fake_backend = MagicMock()
        fake_backend.indexed_paper_ids.return_value = {"alpha.pdf", "beta.pdf"}
        fake_backend.paper_catalog.return_value = catalog

        fake_retriever = MagicMock()
        fake_retriever.store_name = "sqlite"
        fake_retriever.backend = fake_backend
        fake_retriever.retrieve.return_value = {
            "mode": "LOCAL",
            "standalone_query": "list all papers",
            "low_confidence": False,
            "mentioned": [],
            "inferred": [],
            "sub_queries": [],
            "records": [{"paper_id": "alpha.pdf", "page_no": 1, "text": "x"}],
        }
        fake_synth = MagicMock()

        async def _run() -> str:
            resp = await server.chat_stream(
                server.ChatRequest(query="list all papers"),
                _FakeRequest(),
            )
            chunks: list[str] = []
            async for ch in resp.body_iterator:
                chunks.append(ch.decode("utf-8") if isinstance(ch, bytes) else str(ch))
            return "".join(chunks)

        async def _fake_stream(*_a, **_kw):
            yield "2 papers loaded..."

        with (
            patch.object(server.state, "retriever", fake_retriever),
            patch.object(server.state, "synthesizer", fake_synth),
            patch.object(server, "is_server_online", return_value=True),
            patch.object(server, "is_hybrid_server_online", return_value=False),
            patch.object(server, "classify_social_or_library", return_value="LIBRARY"),
            patch.object(server, "astream_library_reply", side_effect=_fake_stream),
        ):
            raw = asyncio.run(_run())

        events = _parse_sse(raw)
        by_name = {name: data for name, data in events}
        self.assertIn("meta", by_name)
        records = by_name["meta"].get("records") or []
        self.assertEqual([r["paper_id"] for r in records], ["alpha.pdf", "beta.pdf"])
        self.assertEqual([r["page_no"] for r in records], [1, 1])
        self.assertIn("followups", by_name)
        self.assertEqual(len(by_name["followups"].get("followups") or []), 3)

    def test_transcribe_passes_domain_initial_prompt_and_suppresses_low_rms(self) -> None:
        # 1. Normal speech clip verifies initial_prompt containing "PDFs" and tightened thresholds
        t = np.linspace(0.0, 1.5, 24000, endpoint=False)
        speech_wav = _make_wav((np.sin(2 * np.pi * 220 * t) * 0.25).astype(np.float32))
        captured_kwargs: dict = {}

        def _fake_transcribe(*_a, **kw):
            captured_kwargs.update(kw)
            return (
                iter([SimpleNamespace(text="list all PDFs", no_speech_prob=0.05, avg_logprob=-0.1, compression_ratio=1.0)]),
                None,
            )

        fake_model = SimpleNamespace(transcribe=_fake_transcribe)
        with (
            patch.object(
                voice_engine,
                "trim_speech_edges_silero",
                return_value=(True, np.ones(16000, dtype=np.float32) * 0.2),
            ) as mock_vad,
            patch.object(voice_engine, "_ensure_stt_loaded", return_value=(fake_model, "small.en")),
        ):
            res = voice_engine.transcribe_wav_bytes(speech_wav, partial=False)

        self.assertEqual(res["text"], "list all PDFs")
        self.assertIn("PDFs", captured_kwargs.get("initial_prompt") or "")
        self.assertEqual(captured_kwargs.get("no_speech_threshold"), 0.60)
        self.assertEqual(mock_vad.call_args.kwargs.get("threshold"), 0.38)
        self.assertEqual(mock_vad.call_args.kwargs.get("speech_pad_ms"), 400)

        # 2. Low pre-norm RMS room noise returns empty without calling model.transcribe
        quiet_wav = _make_wav((np.ones(24000, dtype=np.float32) * 0.001))
        with patch.object(voice_engine, "_ensure_stt_loaded") as mock_load:
            res_quiet = voice_engine.transcribe_wav_bytes(quiet_wav, partial=False)
        self.assertEqual(res_quiet["text"], "")
        mock_load.assert_not_called()

        # 3. Low post-norm trimmed RMS returns empty without calling model.transcribe
        with (
            patch.object(
                voice_engine,
                "trim_speech_edges_silero",
                return_value=(True, np.ones(16000, dtype=np.float32) * 0.002),
            ),
            patch.object(voice_engine, "_ensure_stt_loaded") as mock_load2,
        ):
            res_post_quiet = voice_engine.transcribe_wav_bytes(speech_wav, partial=False)
        self.assertEqual(res_post_quiet["text"], "")
        mock_load2.assert_not_called()


if __name__ == "__main__":
    unittest.main()
