from __future__ import annotations

import os
import unittest
import wave
from pathlib import Path
from unittest import mock

import numpy as np
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from src.streaming_stt import (
    DEFAULT_MAX_GAIN,
    MAX_WS_AUDIO_CHUNK_BYTES,
    STREAMING_STT_ENGINE,
    StreamingSTTSession,
    extract_acronyms_from_titles,
    format_zipformer_text,
    get_streaming_recognizer,
    is_mostly_uppercase_title,
    is_streaming_stt_available,
    resolve_sherpa_model_dir,
)


def _find_test_wav(filename: str) -> Path | None:
    model_dir = resolve_sherpa_model_dir()
    candidates = []
    if model_dir is not None:
        candidates.append(model_dir / "test_wavs" / filename)
    candidates.append(
        Path(r"D:\streaming_stt_test\model\sherpa-onnx-streaming-zipformer-en-2023-06-26\test_wavs")
        / filename
    )
    for path in candidates:
        if path.is_file():
            return path
    return None


def _read_wav_pcm16(path: Path) -> tuple[bytes, int]:
    with wave.open(str(path), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2
        return wf.readframes(wf.getnframes()), wf.getframerate()


class _FakeStream:
    def __init__(self) -> None:
        self.samples: list[np.ndarray] = []

    def accept_waveform(self, _sr: int, samples: np.ndarray) -> None:
        self.samples.append(np.asarray(samples, dtype=np.float32))

    def input_finished(self) -> None:
        pass


class _FakeRecognizer:
    def create_stream(self) -> _FakeStream:
        return _FakeStream()

    def is_ready(self, _stream: _FakeStream) -> bool:
        return False

    def decode_stream(self, _stream: _FakeStream) -> None:
        pass

    def get_result(self, _stream: _FakeStream) -> str:
        return ""

    def is_endpoint(self, _stream: _FakeStream) -> bool:
        return False

    def reset(self, _stream: _FakeStream) -> None:
        pass


class TestStreamingSTTUnit(unittest.TestCase):
    def test_format_zipformer_text_preserves_acronyms_and_blocks_stopwords(self) -> None:
        formatted = format_zipformer_text(["WHAT DOES DFT STAND FOR IN THESE PDFS"])
        self.assertEqual(formatted, "What does DFT stand for in these PDFs")

        # Even if caller passes common words in extra_acronyms, they must never be uppercased
        safe = format_zipformer_text(
            ["the state of the art in rag"],
            extra_acronyms=["THE", "OF", "IN", "CRISPR"],
        )
        self.assertEqual(safe, "The state of the art in RAG")

        with_live = format_zipformer_text(
            ["I'M CHECKING RAG ON LITGRAPH"],
            live="COMPARE CRISPR AND BFT",
            extra_acronyms=["CRISPR", "THE", "OF"],
        )
        self.assertEqual(with_live, "I'm checking RAG on LitGraph Compare CRISPR and BFT")

        self.assertEqual(format_zipformer_text([], live=""), "")

    def test_extract_acronyms_skips_uppercase_titles_and_stopwords(self) -> None:
        titles = [
            "THE EFFECTS OF QUANTUM NOISE ON SENSORS",  # mostly uppercase -> skipped
            "A Study of DFT and CRISPR for the Analysis of RNA in PDFs",
            "OF THE AND FOR WITH",  # mostly uppercase + stopwords -> skipped
        ]
        self.assertTrue(is_mostly_uppercase_title(titles[0]))
        self.assertFalse(is_mostly_uppercase_title(titles[1]))
        acronyms = extract_acronyms_from_titles(titles)
        self.assertIn("DFT", acronyms)
        self.assertIn("CRISPR", acronyms)
        self.assertIn("RNA", acronyms)
        for bad in ("THE", "OF", "AND", "FOR", "WITH", "NOISE", "PDF"):
            self.assertNotIn(bad, acronyms)

    def test_session_validates_sample_rate(self) -> None:
        fake = _FakeRecognizer()
        with self.assertRaises(ValueError):
            StreamingSTTSession(recognizer=fake, sample_rate=1000)
        with self.assertRaises(ValueError):
            StreamingSTTSession(recognizer=fake, sample_rate=192000)

    def test_bounded_gain_never_boosts_silence_and_caps_quiet_speech(self) -> None:
        session = StreamingSTTSession(recognizer=_FakeRecognizer(), sample_rate=16000)
        silence = np.zeros(1600, dtype="<i2").tobytes()
        session.accept_pcm16(silence)
        self.assertEqual(session.last_gain, 1.0)

        # Very quiet tone (above noise floor so gain engages, far below target peak)
        t = np.linspace(0, 0.1, 1600, endpoint=False, dtype=np.float32)
        quiet = (0.01 * np.sin(2 * np.pi * 440.0 * t))
        quiet_pcm = (quiet * 32767.0).astype("<i2").tobytes()
        session.accept_pcm16(quiet_pcm)
        self.assertGreater(session.last_gain, 1.0)
        self.assertLessEqual(session.last_gain, DEFAULT_MAX_GAIN)


@unittest.skipUnless(is_streaming_stt_available(), "Sherpa Zipformer model not installed")
class TestStreamingSTTModelAndWebSocket(unittest.TestCase):
    def test_resolve_sherpa_model_dir_finds_local_copy(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LITGRAPH_SHERPA_MODEL_DIR", None)
            model_dir = resolve_sherpa_model_dir()
        self.assertIsNotNone(model_dir)
        assert model_dir is not None
        self.assertTrue((model_dir / "tokens.txt").is_file())
        expected = (
            Path(__file__).resolve().parents[1]
            / "models"
            / "sherpa-onnx-streaming-zipformer-en-2023-06-26"
        )
        self.assertEqual(model_dir.resolve(), expected.resolve())

    def test_real_speech_wav_and_quiet_mic_transcription(self) -> None:
        wav_path = _find_test_wav("0.wav")
        if wav_path is None:
            self.skipTest("Zipformer test_wavs/0.wav not available")

        pcm_bytes, sr = _read_wav_pcm16(wav_path)
        recognizer = get_streaming_recognizer()
        self.assertIsNotNone(recognizer)

        # 1. Normal volume
        session = StreamingSTTSession(recognizer=recognizer, sample_rate=sr)
        chunk_bytes = int(sr * 0.1) * 2
        for i in range(0, len(pcm_bytes), chunk_bytes):
            session.accept_pcm16(pcm_bytes[i : i + chunk_bytes])
        transcript = session.finish().lower()
        self.assertTrue(transcript, "Expected non-empty transcript for 0.wav")
        for word in ("nightfall", "yellow", "lamps"):
            self.assertIn(word, transcript)

        # 2. Quiet-mic speech (attenuated by 0.08 ~= -22 dB)
        arr = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32) * 0.08
        quiet_bytes = np.clip(arr, -32768, 32767).astype("<i2").tobytes()
        quiet_session = StreamingSTTSession(recognizer=recognizer, sample_rate=sr)
        for i in range(0, len(quiet_bytes), chunk_bytes):
            quiet_session.accept_pcm16(quiet_bytes[i : i + chunk_bytes])
        quiet_transcript = quiet_session.finish().lower()
        self.assertGreater(quiet_session.last_gain, 1.5)
        self.assertLessEqual(quiet_session.last_gain, quiet_session.max_gain)
        self.assertTrue(quiet_transcript, "Expected non-empty transcript for quiet 0.wav")
        for word in ("nightfall", "yellow", "lamps"):
            self.assertIn(word, quiet_transcript)

    def test_websocket_resamples_8k_speech_and_enforces_security_guards(self) -> None:
        import api.server as server

        with TestClient(server.app) as client:
            status_resp = client.get("/api/voice/status")
            self.assertEqual(status_resp.status_code, 200)
            payload = status_resp.json()
            self.assertTrue(payload.get("streaming_stt_available"))
            self.assertEqual(payload.get("streaming_stt_engine"), STREAMING_STT_ENGINE)

            # Reject foreign Host before accept()
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect(
                    "/ws/voice/stream?sample_rate=16000",
                    headers={"host": "evil.example.com"},
                ):
                    pass

            # Reject foreign Origin before accept()
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect(
                    "/ws/voice/stream?sample_rate=16000",
                    headers={"origin": "https://evil.example.com"},
                ):
                    pass

            # Reject invalid sample_rate before accept()
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect("/ws/voice/stream?sample_rate=1000"):
                    pass

            # Reject oversized binary audio message
            with client.websocket_connect("/ws/voice/stream?sample_rate=16000") as ws:
                ready = ws.receive_json()
                self.assertEqual(ready.get("type"), "ready")
                ws.send_bytes(b"\x00" * (MAX_WS_AUDIO_CHUNK_BYTES + 2))
                err_msg = ws.receive_json()
                self.assertEqual(err_msg.get("type"), "error")

            # Stream real 8 kHz WAV through WebSocket so sherpa resamples native rate
            wav_8k = _find_test_wav("8k.wav")
            if wav_8k is None:
                self.skipTest("Zipformer test_wavs/8k.wav not available")
            pcm_bytes, sr = _read_wav_pcm16(wav_8k)
            with client.websocket_connect(
                f"/ws/voice/stream?sample_rate={sr}&active_paper_id=demo.pdf"
            ) as ws:
                ready = ws.receive_json()
                self.assertEqual(ready.get("type"), "ready")
                self.assertEqual(ready.get("engine"), STREAMING_STT_ENGINE)
                self.assertEqual(ready.get("sample_rate"), sr)

                chunk_bytes = int(sr * 0.1) * 2
                for i in range(0, len(pcm_bytes), chunk_bytes):
                    ws.send_bytes(pcm_bytes[i : i + chunk_bytes])

                ws.send_json({"type": "stop"})
                msg = ws.receive_json()
                while msg.get("type") == "partial":
                    msg = ws.receive_json()
                self.assertEqual(msg.get("type"), "final")
                text_lower = str(msg.get("text") or "").lower()
                self.assertTrue(text_lower, "Expected non-empty transcript for 8k.wav")
                hits = [w for w in ("thoughts", "hester", "hope", "apprehension") if w in text_lower]
                self.assertTrue(hits, f"Unexpected 8k.wav transcript: {text_lower!r}")


if __name__ == "__main__":
    unittest.main()
