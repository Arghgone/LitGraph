"""Unit tests for second-chance small-talk and library detection (src.social)."""
from __future__ import annotations

import unittest
from types import SimpleNamespace

from src.social import social_reply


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
        self.with_options_calls: list[dict] = []

    def with_options(self, **kwargs):
        self.with_options_calls.append(kwargs)
        return self


class TestSocialReply(unittest.TestCase):
    def test_social_returns_reply(self) -> None:
        client = _FakeClient(["SOCIAL", "Doing great, thanks for asking! How can I help with your papers?"])
        out = social_reply(client, "local-model", "How is it going man?")
        self.assertEqual(out, "Doing great, thanks for asking! How can I help with your papers?")
        self.assertEqual(len(client.chat.completions.calls), 2)
        self.assertEqual(client.with_options_calls, [{"max_retries": 0}, {"max_retries": 0}])
        self.assertEqual(client.chat.completions.calls[0]["extra_body"], {"cache_prompt": True})

    def test_social_ignored_when_allow_social_false(self) -> None:
        client = _FakeClient(["SOCIAL", "Should never be sent"])
        out = social_reply(
            client,
            "local-model",
            "Thanks that helps",
            allow_social=False,
            allow_library=True,
        )
        self.assertIsNone(out)
        self.assertEqual(len(client.chat.completions.calls), 1)

    def test_library_lists_every_paper_once_when_allow_social_false(self) -> None:
        catalog = [
            {
                "paper_id": "alpha.pdf",
                "title": "Alpha Paper",
                "authors": ["Alice Smith", "Bob Jones"],
            },
            {
                "paper_id": "beta.pdf",
                "title": "Beta Paper",
                "authors": [],
            },
        ]
        client = _FakeClient(["LIBRARY", "| Title | File | Authors |\n|---|---|---|\n| Alpha Paper | `alpha.pdf` | Alice Smith, Bob Jones |\n| Beta Paper | `beta.pdf` | authors not detected |"])
        out = social_reply(
            client,
            "local-model",
            "Can you list all the papers you have in your corpus along with the authors?",
            catalog=catalog,
            allow_social=False,
            allow_library=True,
        )
        assert out is not None
        self.assertEqual(len(client.chat.completions.calls), 2)
        self.assertEqual(out.count("alpha.pdf"), 1)
        self.assertEqual(out.count("beta.pdf"), 1)
        self.assertIn("Alice Smith, Bob Jones", out)
        self.assertIn("authors not detected", out)

    def test_short_followup_passes_previous_user_message_to_classifier(self) -> None:
        client = _FakeClient(["LIBRARY", "1 paper loaded:\n- **One** (`one.pdf`) — Ada"])
        out = social_reply(
            client,
            "local-model",
            "How about now?",
            catalog=[{"paper_id": "one.pdf", "title": "One", "authors": ["Ada"]}],
            allow_social=False,
            allow_library=True,
            prev_user_message="How many pdfs do you currently have?",
        )
        assert out is not None
        self.assertIn("1 paper loaded", out)
        sent_user = client.chat.completions.calls[0]["messages"][1]["content"]
        self.assertIn("How many pdfs do you currently have?", sent_user)
        self.assertIn("How about now?", sent_user)

    def test_library_empty_workspace_says_no_papers_loaded(self) -> None:
        client = _FakeClient(["LIBRARY"])
        out = social_reply(client, "local-model", "What papers are loaded?", catalog=[])
        assert out is not None
        self.assertIn("No papers are currently loaded", out)

    def test_query_about_paper_authors_baselines_stays_query(self) -> None:
        client = _FakeClient(["QUERY"])
        self.assertIsNone(
            social_reply(
                client,
                "local-model",
                "Who are the authors' baselines in paxos_simple.pdf?",
                catalog=[{"paper_id": "paxos_simple.pdf", "title": "Paxos", "authors": ["Leslie Lamport"]}],
            )
        )
        self.assertEqual(client.chat.completions.calls, [])

        client_no_ext = _FakeClient(["QUERY"])
        self.assertIsNone(
            social_reply(
                client_no_ext,
                "local-model",
                "Who are the authors' baselines in the Paxos paper?",
                catalog=[],
            )
        )
        self.assertEqual(len(client_no_ext.chat.completions.calls), 1)

    def test_query_returns_none(self) -> None:
        client = _FakeClient(["QUERY"])
        self.assertIsNone(social_reply(client, "local-model", "What is the main finding?"))
        self.assertEqual(len(client.chat.completions.calls), 1)

    def test_ambiguous_output_returns_none(self) -> None:
        client = _FakeClient(["MAYBE"])
        self.assertIsNone(social_reply(client, "local-model", "Hmm interesting"))
        self.assertEqual(len(client.chat.completions.calls), 1)

    def test_exception_returns_none(self) -> None:
        client = _FakeClient([RuntimeError("timeout")])
        self.assertIsNone(social_reply(client, "local-model", "How are you doing today?"))
        self.assertEqual(len(client.chat.completions.calls), 1)

    def test_skips_model_for_digits_pdf_filename_and_long_messages(self) -> None:
        long_msg = " ".join(["word"] * 26)
        for msg in (
            "What happened in 2024?",
            "Check sample.pdf please",
            long_msg,
        ):
            client = _FakeClient(["SOCIAL", "should not be called"])
            self.assertIsNone(social_reply(client, "local-model", msg))
            self.assertEqual(client.chat.completions.calls, [])


if __name__ == "__main__":
    unittest.main()
