"""v4.1 Phase 1 zero-LLM, zero-network speed & telemetry atomicity unit tests."""

from __future__ import annotations

import asyncio
import json
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


class TestV41Phase1Speed(unittest.TestCase):
    def test_synthesizer_payload_enables_cache_prompt_and_static_system_prefix(self):
        from src.synthesizer import LitGraphSynthesizer, SYSTEM_PROMPT

        syn = LitGraphSynthesizer()
        captured_payloads: list[dict] = []

        class _FakeResp:
            status_code = 200

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def aiter_lines(self):
                yield 'data: {"choices":[{"delta":{"content":"ok"}}]}'
                yield "data: [DONE]"

        class _FakeClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            def stream(self, method, url, *, json=None, headers=None):
                captured_payloads.append(json or {})
                return _FakeResp()

        async def _run():
            recs = [{"paper_id": "a.pdf", "page_no": 1, "text": "sample evidence", "score": 1.0}]
            chunks = []
            async for ev in syn.astream_response("test?", recs):
                chunks.append(ev)
            return chunks

        with (
            mock.patch("src.synthesizer.httpx.AsyncClient", _FakeClient),
            mock.patch("src.synthesizer.get_active_model_id", return_value="local-model"),
        ):
            asyncio.run(_run())

        self.assertEqual(len(captured_payloads), 1)
        payload = captured_payloads[0]
        self.assertTrue(payload.get("cache_prompt"))
        self.assertEqual(payload["messages"][0]["role"], "system")
        self.assertEqual(payload["messages"][0]["content"], SYSTEM_PROMPT)

    def test_reranker_length_sorted_microbatch_preserves_original_order(self):
        from src.reranker import LitGraphReranker

        rr = LitGraphReranker(enabled=True)
        docs = [
            "a" * 300,
            "b" * 20,
            "c" * 180,
            "d" * 10,
            "e" * 250,
            "f" * 60,
            "g" * 120,
            "h" * 5,
            "i" * 400,
            "j" * 30,
        ]
        score_map = {d: float(idx) * 0.5 for idx, d in enumerate(docs)}
        fake_enc = SimpleNamespace(
            rerank=lambda q, sub_docs, batch_size=None: [score_map[d] for d in sub_docs]
        )
        got = rr._score_one(fake_enc, "query", docs, batch_size=3)
        expected = [score_map[d] for d in docs]
        self.assertEqual(got, expected)

    def test_retriever_returns_stage_ms_breakdown(self):
        from src.retriever import LitGraphRetriever

        fake_backend = SimpleNamespace(
            name="sqlite",
            indexed_paper_ids=lambda: {"a.pdf"},
            paper_catalog=lambda: [],
            retrieve_local=lambda *a, **kw: [
                {"cid": "c1", "paper_id": "a.pdf", "page_no": 1, "text": "alpha beta", "score": 1.0, "signals": ["vec"]}
            ],
            close=lambda: None,
        )
        fake_reranker = SimpleNamespace(
            enabled=True,
            rerank_multi=lambda qs, cands, **kw: cands,
        )
        retr = object.__new__(LitGraphRetriever)
        retr.backend = fake_backend
        retr.embedder = object()
        retr.reranker = fake_reranker

        with mock.patch("src.retriever.embed_texts", return_value=[[0.1] * 384]):
            res = retr.retrieve("alpha beta")
        stage = res.get("stage_ms")
        self.assertIsInstance(stage, dict)
        for key in ("rewrite_ms", "embed_ms", "sqlite_ms", "rerank_ms"):
            self.assertIn(key, stage)
            self.assertGreaterEqual(float(stage[key]), 0.0)

    def test_telemetry_atomic_report_write_and_locked_jsonl(self):
        from src import telemetry

        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp) / "logs"
            logs_dir.mkdir(parents=True, exist_ok=True)
            events_file = logs_dir / "diagnostics.jsonl"
            report_file = logs_dir / "latest_report.md"

            def _worker(tid: int):
                for i in range(15):
                    telemetry.log_event("conc", f"t{tid}_{i}", idx=i)
                telemetry.save_report()

            with (
                mock.patch.object(telemetry, "LOGS_DIR", logs_dir),
                mock.patch.object(telemetry, "EVENTS_FILE", events_file),
                mock.patch.object(telemetry, "REPORT_FILE", report_file),
                mock.patch.object(telemetry, "ensure_dirs", lambda: None),
            ):
                threads = [threading.Thread(target=_worker, args=(t,)) for t in range(4)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join()

            lines = events_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 60)
            for ln in lines:
                parsed = json.loads(ln)
                self.assertEqual(parsed["stage"], "conc")
            self.assertTrue(report_file.exists())
            self.assertFalse(report_file.with_suffix(".md.tmp").exists())

    def test_stage_ms_wiring_and_vram_safe_batch_flags(self):
        from pathlib import Path
        from src.server_manager import _build_llama_cmd

        api_src = Path(__file__).resolve().parents[1].joinpath("api", "server.py").read_text(encoding="utf-8")
        bench_src = Path(__file__).resolve().parents[1].joinpath("bench_rounds_v3.py").read_text(encoding="utf-8")
        self.assertIn('"stage_ms": payload.get("stage_ms")', api_src)
        self.assertIn('"prompt_chars": len(prep.get("context")', api_src)
        self.assertIn('"stage_ms": meta.get("stage_ms")', bench_src)

        cmd = _build_llama_cmd()
        self.assertIn("-np", cmd)
        self.assertEqual(cmd[cmd.index("-np") + 1], "1")
        self.assertEqual(cmd[cmd.index("-b") + 1], "512")
        self.assertEqual(cmd[cmd.index("-ub") + 1], "256")


if __name__ == "__main__":
    unittest.main()
