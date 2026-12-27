"""Fast zero-LLM unit tests covering Sprint 3 runtime, lifecycle, async streaming & parser robustness."""
from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


class TestSprint3Runtime(unittest.TestCase):
    def test_sort_blocks_column_aware_no_interleaving(self):
        from src.parser import _sort_blocks_column_aware

        # 595pt page: full-width title, 3 left col blocks, 3 right col blocks, full-width footnote
        blocks = [
            (44, 40, 550, 70, "TITLE", 0, 0),
            (310, 100, 550, 180, "R1", 1, 0),
            (44, 100, 280, 180, "L1", 2, 0),
            (310, 200, 550, 280, "R2", 3, 0),
            (44, 200, 280, 280, "L2", 4, 0),
            (44, 300, 280, 380, "L3", 5, 0),
            (310, 300, 550, 380, "R3", 6, 0),
            (44, 760, 550, 810, "FOOTNOTE", 7, 0),
        ]
        ordered = _sort_blocks_column_aware(blocks, page_width=595.0)
        labels = [b[4] for b in ordered]
        self.assertEqual(labels, ["TITLE", "L1", "L2", "L3", "R1", "R2", "R3", "FOOTNOTE"])

    def test_caption_horizontally_aligned_rejects_opposite_column(self):
        from src.parser import _caption_horizontally_aligned

        table_left = [40.0, 200.0, 270.0, 350.0]
        opp_col = [320.0, 160.0, 540.0, 190.0]
        above_left = [40.0, 160.0, 260.0, 190.0]
        self.assertFalse(_caption_horizontally_aligned(opp_col, table_left, page_width=595.0))
        self.assertTrue(_caption_horizontally_aligned(above_left, table_left, page_width=595.0))

    def test_discover_gguf_honors_pinned_filename(self):
        from src.server_manager import _discover_gguf

        with tempfile.TemporaryDirectory(prefix="lg_gguf_") as td:
            mdir = Path(td)
            pinned = mdir / "pinned-7b.gguf"
            bigger = mdir / "huge-14b.gguf"
            pinned.write_bytes(b"0" * 1024)
            bigger.write_bytes(b"0" * 8192)
            with patch.dict(os.environ, {"LITGRAPH_LLM_MODEL_FILE": "pinned-7b.gguf"}):
                picked = _discover_gguf(models_dir=mdir, profile="gpu")
            self.assertEqual(picked, pinned)

    def test_astream_response_cancels_mid_stream(self):
        from src.synthesizer import LitGraphSynthesizer

        class _FakeSSEStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                for tok in ("Hello", " ", "world", " ", "ignored"):
                    yield f'data: {{"choices":[{{"delta":{{"content":"{tok}"}}}}]}}\n\n'.encode("utf-8")
                    await asyncio.sleep(0.01)
                yield b"data: [DONE]\n\n"

        def _handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, stream=_FakeSSEStream(), headers={"content-type": "text/event-stream"})

        async def _run():
            syn = LitGraphSynthesizer()
            cancel_ev = asyncio.Event()
            out: list[str] = []
            async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as ac:
                async for piece in syn.astream_response(
                    "test?",
                    [{"paper_id": "a.pdf", "page_no": 1, "text": "ctx"}],
                    cancel_event=cancel_ev,
                    client=ac,
                ):
                    out.append(piece)
                    if len(out) == 2:
                        cancel_ev.set()
            return out

        tokens = asyncio.run(_run())
        self.assertEqual(tokens, ["Hello", " "])

    def test_terminate_pid_tree_kills_dummy_process(self):
        from src.server_manager import _terminate_pid_tree

        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        t0 = time.perf_counter()
        _terminate_pid_tree(proc.pid, timeout=2.0)
        rc = proc.wait(timeout=2.0)
        elapsed = time.perf_counter() - t0
        self.assertIsNotNone(rc)
        self.assertLess(elapsed, 2.5)


if __name__ == "__main__":
    unittest.main()
