"""Unit tests for streaming LIBRARY replies, dynamic STT acronyms, clean follow-ups, and institutional authors."""
from __future__ import annotations

import asyncio
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from api.server import _deterministic_followups
from src.authors import _extract_institutional_authors
from src.social import astream_library_reply
from src.voice_engine import build_stt_initial_prompt


class _FakeStreamResp:
    def __init__(self, status_code: int, lines: list[str]) -> None:
        self.status_code = status_code
        self._lines = lines

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_a):
        return False

    async def aiter_lines(self):
        for ln in self._lines:
            yield ln


class TestPass3Polish(unittest.TestCase):
    def test_astream_library_reply_streams_tokens_and_falls_back(self) -> None:
        catalog = [
            {"paper_id": "alpha.pdf", "title": "Alpha Study", "authors": ["Alice Smith"]},
            {"paper_id": "beta.pdf", "title": "Beta Study", "authors": []},
        ]
        sse_lines = [
            "data: " + json.dumps({"choices": [{"delta": {"content": "| Title |"}}]}),
            "data: " + json.dumps({"choices": [{"delta": {"content": " File |\n"}}]}),
            "data: [DONE]",
        ]

        class _FakeAsyncClient:
            def __init__(self, **_kw):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_a):
                return False

            def stream(self, *_a, **_kw):
                return _FakeStreamResp(200, sse_lines)

        async def _collect():
            out = []
            async for tok in astream_library_reply("http://127.0.0.1:8080/v1", "local", "table", catalog):
                out.append(tok)
            return out

        with patch("httpx.AsyncClient", _FakeAsyncClient):
            tokens = asyncio.run(_collect())
        self.assertEqual(tokens, ["| Title |", " File |\n"])

        # Fallback on HTTP error / exception
        class _FailAsyncClient:
            def __init__(self, **_kw):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_a):
                return False

            def stream(self, *_a, **_kw):
                raise RuntimeError("connection refused")

        with patch("httpx.AsyncClient", _FailAsyncClient):
            fb_tokens = asyncio.run(_collect())
        self.assertEqual(len(fb_tokens), 1)
        self.assertIn("2 papers loaded in this workspace:", fb_tokens[0])
        self.assertIn("`alpha.pdf`", fb_tokens[0])

    def test_build_stt_initial_prompt_prioritizes_active_paper_acronyms(self) -> None:
        catalog = [
            {"paper_id": "other.pdf", "title": "CRISPR Gene Editing Benchmark", "aliases": ["CRISPR"]},
            {"paper_id": "active.pdf", "title": "Density Functional Theory (DFT) on AlSi Alloys", "aliases": ["DFT"]},
        ]
        prompt = build_stt_initial_prompt(catalog=catalog, active_paper_id="active.pdf")
        self.assertIn("PDFs", prompt)
        self.assertIn("DFT", prompt)
        self.assertLess(prompt.index("DFT"), prompt.index("CRISPR"))
        self.assertLessEqual(len(prompt), 180)

    def test_deterministic_followups_uses_clean_titles_and_skips_context(self) -> None:
        catalog = [
            {"paper_id": "2612.26674.pdf", "title": "Model Misspecification and Annuity Demand", "authors": []},
            {"paper_id": "2612.31065.pdf", "title": "Optimal Life Table Calibration", "authors": []},
        ]
        records = [
            {"paper_id": "2612.26674.pdf", "page_no": 3, "section": "<Context>"},
            {"paper_id": "2612.31065.pdf", "page_no": 5, "section": "Abstract"},
        ]
        fus = _deterministic_followups(records, "compare", catalog=catalog)
        joined = " ".join(fus)
        self.assertNotIn("2612.26674", joined)
        self.assertNotIn("2612.31065", joined)
        self.assertNotIn("<Context>", joined)
        self.assertNotIn("'Abstract'", joined)
        self.assertIn("Model Misspecification", joined)

    def test_extract_institutional_authors_regulatory_page1(self) -> None:
        page1_labeled = (
            "Annual Compliance Audit Report\n"
            "Prepared by: European Financial Oversight Authority\n"
            "December 2026\n"
        )
        self.assertEqual(
            _extract_institutional_authors(page1_labeled),
            ["European Financial Oversight Authority"],
        )

        page1_header = (
            "NATIONAL ENERGY REGULATORY COMMISSION\n"
            "Grid Resilience Directive 2026\n"
            "Summary of mandatory reporting deadlines.\n"
        )
        self.assertEqual(
            _extract_institutional_authors(page1_header),
            ["NATIONAL ENERGY REGULATORY COMMISSION"],
        )


if __name__ == "__main__":
    unittest.main()
