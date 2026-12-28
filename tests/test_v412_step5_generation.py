"""Zero-LLM unit tests for v4.1.2 Step 5 repetition guard, citation dedup, and premise handling."""

from __future__ import annotations

import asyncio
import json
import unittest
from unittest.mock import patch

from src.synthesizer import (
    SYSTEM_PROMPT,
    LitGraphSynthesizer,
    _PremiseCheckStripper,
    collapse_duplicate_citations,
    detect_and_trim_repetition,
    guard_token_stream,
)


class _FakeAsyncStreamResp:
    def __init__(self, payload_holder: dict) -> None:
        self.status_code = 200
        self._payload_holder = payload_holder

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def aiter_lines(self):
        yield f"data: {json.dumps({'choices': [{'delta': {'content': 'OK'}}]})}"
        yield "data: [DONE]"


class _FakeAsyncClient:
    def __init__(self, payload_holder: dict) -> None:
        self._holder = payload_holder

    def stream(self, _method: str, _url: str, json=None, headers=None):
        self._holder["payload"] = json
        return _FakeAsyncStreamResp(self._holder)


class TestV412Step5Generation(unittest.TestCase):
    def test_repetition_guard_detects_and_trims_citation_loop(self) -> None:
        pieces = ["The model achieved 91.2% accuracy. "] + ["[E1] [E4] "] * 20
        consumed = 0

        def _gen():
            nonlocal consumed
            for p in pieces:
                consumed += 1
                yield p

        out, triggered = guard_token_stream(_gen())
        self.assertTrue(triggered)
        self.assertLess(consumed, len(pieces))
        self.assertEqual(out.count("[E1] [E4] "), 1)
        self.assertTrue(out.startswith("The model achieved 91.2% accuracy."))

    def test_repetition_guard_allows_normal_markdown_tables(self) -> None:
        tbl = (
            "| ColA | ColB | ColC | ColD | ColE | ColF |\n"
            "| --- | --- | --- | --- | --- | --- |\n"
            "| --- | --- | --- | --- | --- | --- |\n"
            "| Row1 | 10.1 | 20.2 | 30.3 | 40.4 | 50.5 |\n"
            "| Row2 | 11.1 | 21.2 | 31.3 | 41.4 | 51.5 |\n"
        )
        out, triggered = detect_and_trim_repetition(tbl)
        self.assertFalse(triggered)
        self.assertEqual(out, tbl)

    def test_collapse_duplicate_citations(self) -> None:
        self.assertEqual(
            collapse_duplicate_citations("Metric is 4.2 [a.pdf, Page 7] [a.pdf, Page 7]."),
            "Metric is 4.2 [a.pdf, Page 7].",
        )
        self.assertEqual(
            collapse_duplicate_citations(
                "Both hold [a.pdf, Page 7] [a.pdf, Page 10] [a.pdf, Page 7] [a.pdf, Page 10]."
            ),
            "Both hold [a.pdf, Page 7] [a.pdf, Page 10].",
        )
        separate = "Claim one [a.pdf, Page 7]. Claim two [a.pdf, Page 7]."
        self.assertEqual(collapse_duplicate_citations(separate), separate)

    def test_payload_omits_repeat_penalty_and_keeps_static_system_prompt(self) -> None:
        syn = LitGraphSynthesizer()
        recs = [{"paper_id": "p1.pdf", "page_no": 1, "text": "Model X achieved 82.0%."}]

        async def _capture(q: str) -> dict:
            holder: dict = {}
            client = _FakeAsyncClient(holder)
            with patch("src.synthesizer.get_active_model_id", return_value="local"):
                async for _ in syn.astream_response(q, recs, client=client):
                    pass
            return holder["payload"]

        p_norm = asyncio.run(_capture("What accuracy did Model X achieve?"))
        p_prem = asyncio.run(_capture("Why did Model X achieve 99.0%? Did it set beta to 0.5?"))
        self.assertNotIn("repeat_penalty", p_norm)
        self.assertNotIn("repeat_last_n", p_norm)
        self.assertEqual(p_norm["messages"][0]["content"], SYSTEM_PROMPT)
        self.assertEqual(p_prem["messages"][0]["content"], SYSTEM_PROMPT)
        self.assertIn("NEVER restate the false premise as fact", p_prem["messages"][-1]["content"])
        self.assertNotIn("NEVER restate the false premise as fact", p_norm["messages"][-1]["content"])

    def test_premise_prefix_stripper_removes_bare_verified_header(self) -> None:
        for chunks in (
            ["VER", "IFIED", "\n\n", "The model ", "achieved 91%."],
            ["[VERIFIED]\n", "The model achieved 91%."],
            ["CONTRADICTED: ", "The model achieved 91%."],
            ["SUPPORTED\n\n", "The model achieved 91%."],
            ["REFUTED\n", "The model achieved 91%."],
        ):
            s = _PremiseCheckStripper()
            out = "".join(s.feed(c) for c in chunks) + s.flush()
            self.assertEqual(out, "The model achieved 91%.")

        # Normal prose must pass through untouched
        s_norm = _PremiseCheckStripper()
        norm_out = "".join(s_norm.feed(c) for c in ["The ", "model achieved 91%."]) + s_norm.flush()
        self.assertEqual(norm_out, "The model achieved 91%.")


if __name__ == "__main__":
    unittest.main()
