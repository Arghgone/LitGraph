"""Unit tests for Pass 2: LLM-formatted LIBRARY replies, title sanitizer, and circular follow-up filtering."""
from __future__ import annotations

import unittest
from types import SimpleNamespace

from api.server import _filter_circular_followups
from src.authors import sanitize_paper_title
from src.social import social_reply_detailed


class _FakeCompletions:
    def __init__(self, responses: list[object]) -> None:
        self._responses = list(responses)
        self.calls: list[dict] = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        nxt = self._responses.pop(0)
        if isinstance(nxt, BaseException):
            raise nxt
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=nxt))])


class _FakeClient:
    def __init__(self, responses: list[object]) -> None:
        self.chat = SimpleNamespace(completions=_FakeCompletions(responses))

    def with_options(self, **_kwargs):
        return self


class TestPass2Quality(unittest.TestCase):
    def test_library_reply_uses_llm_format_and_falls_back_on_error(self) -> None:
        catalog = [
            {"paper_id": "alpha.pdf", "title": "Alpha Study", "authors": ["Alice Smith"]},
            {"paper_id": "beta.pdf", "title": "Beta Study", "authors": []},
        ]
        # 1. LLM formats exact catalog cleanly (e.g. Markdown table)
        formatted = "| Paper | File |\n|---|---|\n| Alpha Study | `alpha.pdf` |\n| Beta Study | `beta.pdf` |"
        client = _FakeClient(["LIBRARY", formatted])
        reply, kind, items = social_reply_detailed(
            client,
            "local-model",
            "Those are not the actual PDF names, list the real filenames in a table",
            catalog=catalog,
            allow_social=False,
            allow_library=True,
            prev_user_message="List all papers with their authors",
            prev_assistant_message="2 papers loaded in this workspace...",
        )
        self.assertEqual(kind, "LIBRARY")
        self.assertEqual(reply, formatted)
        self.assertEqual(len(items), 2)
        # Classifier received prior context even though current message has 13 words (> 6)
        classify_user = client.chat.completions.calls[0]["messages"][1]["content"]
        self.assertIn("List all papers with their authors", classify_user)
        # Formatter received authoritative catalog
        format_user = client.chat.completions.calls[1]["messages"][1]["content"]
        self.assertIn("total_count: 2", format_user)
        self.assertIn("alpha.pdf", format_user)

        # 2. Falls back cleanly to deterministic format_library_reply() on LLM failure
        failing_client = _FakeClient(["LIBRARY", RuntimeError("llm timeout")])
        fb_reply, fb_kind, _ = social_reply_detailed(
            failing_client,
            "local-model",
            "List all papers",
            catalog=catalog,
            allow_social=False,
            allow_library=True,
        )
        self.assertEqual(fb_kind, "LIBRARY")
        assert fb_reply is not None
        self.assertIn("2 papers loaded in this workspace:", fb_reply)
        self.assertIn("`alpha.pdf`", fb_reply)
        self.assertIn("authors not detected", fb_reply)

    def test_sanitize_paper_title_cleans_debris_and_keeps_valid_titles(self) -> None:
        self.assertEqual(
            sanitize_paper_title("Annuity Demand Under\nModel Misspecification (", "2612.31065.pdf"),
            "Annuity Demand Under Model Misspecification",
        )
        self.assertEqual(
            sanitize_paper_title("arXiv:2612.31065v2 [econ.GN] 10 Dec 2026 Optimal Life Tables*", "2612.31065.pdf"),
            "Optimal Life Tables",
        )
        self.assertEqual(
            sanitize_paper_title("Si Diffusion in Al (PBE and PBEsol)", "si_al.pdf"),
            "Si Diffusion in Al (PBE and PBEsol)",
        )
        self.assertEqual(
            sanitize_paper_title("   (  ", "my_clean_paper.pdf"),
            "my clean paper",
        )

    def test_filter_circular_followups_drops_paraphrases(self) -> None:
        cur = "How does model misspecification affect annuity demand?"
        prior = ["What are the main welfare metrics used?"]
        candidates = [
            "How does model misspecification affect demand?",
            "How does fear of misspecification affect annuity demand?",
            "What calibration parameters govern the robustness penalty?",
            "What are the main welfare metrics used in the model?",
            "How do mortality shocks interact with bequest motives?",
        ]
        kept = _filter_circular_followups(candidates, cur, prior)
        self.assertEqual(
            kept,
            [
                "What calibration parameters govern the robustness penalty?",
                "How do mortality shocks interact with bequest motives?",
            ],
        )


if __name__ == "__main__":
    unittest.main()
