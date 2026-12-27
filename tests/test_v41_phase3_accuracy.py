"""v4.1 Phase 3 zero-LLM, zero-network IR & grounding unit tests."""

from __future__ import annotations

import asyncio
import unittest
from types import SimpleNamespace
from unittest import mock


class TestV41Phase3Accuracy(unittest.TestCase):
    def test_federated_pool_preserves_full_query_top16_and_multi_paper_slots(self):
        from src.retriever import LitGraphRetriever

        # 20 hits from Paper A outrank 4 hits from Paper B
        hits_a = [
            {"cid": f"A_{i}", "paper_id": "paper_a.pdf", "page_no": 1, "text": f"alpha {i}", "score": 1.0 - i * 0.01, "signals": ["vec"]}
            for i in range(20)
        ]
        hits_b = [
            {"cid": f"B_{i}", "paper_id": "paper_b.pdf", "page_no": 1, "text": f"beta {i}", "score": 0.4 - i * 0.01, "signals": ["vec"]}
            for i in range(4)
        ]
        fake_backend = SimpleNamespace(
            retrieve_local=lambda q, emb, top_k=24, paper_ids=None, lexical_query=None: (
                [h for h in hits_a + hits_b if h["paper_id"] in paper_ids][:top_k]
                if paper_ids
                else (hits_a + hits_b)[:top_k]
            )
        )
        retr = object.__new__(LitGraphRetriever)
        retr.backend = fake_backend
        retr.embedder = object()

        with mock.patch("src.retriever.embed_texts", return_value=[[0.1] * 384]):
            pool = retr._federated_clause_candidates(
                "compare paper_a and paper_b",
                [0.1] * 384,
                ["compare paper_a and paper_b", "beta details"],
                mentioned=["paper_a.pdf", "paper_b.pdf"],
                cand_k=24,
            )
        self.assertLessEqual(len(pool), 22)
        pids_a = [r for r in pool if r["paper_id"] == "paper_a.pdf"]
        pids_b = [r for r in pool if r["paper_id"] == "paper_b.pdf"]
        self.assertGreaterEqual(len(pids_a), 3)
        self.assertGreaterEqual(len(pids_b), 3)

    def test_build_context_deduplicates_shared_parent_padding(self):
        from src.synthesizer import LitGraphSynthesizer

        syn = LitGraphSynthesizer()
        parent_txt = (
            "LEADING_PAD_MARKER " + ("x" * 100) + " "
            + "CHILD_ONE_EXACT_TEXT "
            + "MIDDLE_SIBLING_MARKER " + ("y" * 100) + " "
            + "CHILD_TWO_EXACT_TEXT "
            + "TRAILING_PAD_MARKER " + ("z" * 100)
        )
        recs = [
            {
                "paper_id": "doc.pdf",
                "page_no": 2,
                "section": "Results",
                "parent_id": 42,
                "text": "CHILD_ONE_EXACT_TEXT",
                "parent_text": parent_txt,
                "score": 0.9,
            },
            {
                "paper_id": "doc.pdf",
                "page_no": 2,
                "section": "Results",
                "parent_id": 42,
                "text": "CHILD_TWO_EXACT_TEXT",
                "parent_text": parent_txt,
                "score": 0.8,
            },
        ]
        ctx, _meta = syn._build_context(recs, query="results", mode="LOCAL")
        self.assertIn("CHILD_ONE_EXACT_TEXT", ctx)
        self.assertIn("CHILD_TWO_EXACT_TEXT", ctx)
        # Sibling parent padding appears at most once (only on first child of parent 42)
        self.assertLessEqual(ctx.count("LEADING_PAD_MARKER"), 1)
        self.assertLessEqual(ctx.count("TRAILING_PAD_MARKER"), 1)

    def test_has_embedded_premise_and_stripper_handles_chunked_stream(self):
        from src.synthesizer import _PremiseCheckStripper, _has_embedded_premise

        self.assertTrue(_has_embedded_premise("Why did the model shift by 20 K?"))
        self.assertTrue(_has_embedded_premise("Explain why baseline outperformed hybrid."))
        self.assertFalse(_has_embedded_premise("List the three primary datasets evaluated."))

        raw = "<premise_check>FALSE PREMISE: paper reports 2 K, not 20 K.</premise_check>\nThe paper actually reports 2 K [E1]."
        stripper = _PremiseCheckStripper()
        out_parts = [stripper.feed(raw[i : i + 3]) for i in range(0, len(raw), 3)]
        out_parts.append(stripper.flush())
        joined = "".join(out_parts)
        self.assertNotIn("<premise_check>", joined)
        self.assertNotIn("FALSE PREMISE", joined)
        self.assertIn("The paper actually reports 2 K [E1].", joined)

        normal_stripper = _PremiseCheckStripper()
        self.assertEqual(normal_stripper.feed("Plain answer.") + normal_stripper.flush(), "Plain answer.")

    def test_system_prompt_remains_static_for_premise_queries(self):
        from src.synthesizer import LitGraphSynthesizer, SYSTEM_PROMPT

        syn = LitGraphSynthesizer()
        captured: list[dict] = []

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
                captured.append(json or {})
                return _FakeResp()

        async def _run(q: str):
            recs = [{"paper_id": "a.pdf", "page_no": 1, "text": "fact", "score": 1.0}]
            async for _ in syn.astream_response(q, recs):
                pass

        with (
            mock.patch("src.synthesizer.httpx.AsyncClient", _FakeClient),
            mock.patch("src.synthesizer.get_active_model_id", return_value="local-model"),
        ):
            asyncio.run(_run("Summarize the method."))
            asyncio.run(_run("Why did the model drop by 20 K?"))

        self.assertEqual(len(captured), 2)
        self.assertEqual(captured[0]["messages"][0]["content"], SYSTEM_PROMPT)
        self.assertEqual(captured[1]["messages"][0]["content"], SYSTEM_PROMPT)
        self.assertNotIn("<premise_check>", captured[0]["messages"][-1]["content"])
        self.assertIn("<premise_check>", captured[1]["messages"][-1]["content"])


if __name__ == "__main__":
    unittest.main()
