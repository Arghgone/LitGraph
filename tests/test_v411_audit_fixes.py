"""Zero-LLM, zero-network unit tests for v4.1.1-diag audit fixes."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from eval.litgraph_eval import (
    ABSTAIN_RE,
    _run_acl_leak_test,
    _strip_context_headers,
    attribution_metrics,
    has_quote,
    has_term,
)
from src.config import get_settings
from src.reranker import LitGraphReranker
from src.synthesizer import _has_embedded_premise, validate_citations


class TestV411AuditFixes(unittest.TestCase):
    def test_has_term_matches_numbers_with_units_and_rejects_partial_digits(self) -> None:
        self.assertTrue(has_term("The model has 29.97M parameters.", "29.97"))
        self.assertTrue(has_term("Total count reached 601.2M tokens.", "601.2"))
        self.assertTrue(has_term("Peak wavelength was 89nm.", "89"))
        self.assertFalse(has_term("Measured value was 29.975 in Table 1.", "29.97"))
        self.assertFalse(has_term("Nothing here.", ""))

    def test_validate_citations_flags_unretrieved_multipage_and_table_suffix(self) -> None:
        records = [{"paper_id": "real.pdf", "page_no": 2, "text": "Grounded evidence text."}]
        ans = (
            "Supported claim [real.pdf, Page 2]. "
            "Ghost range [zz.pdf, Pages 3-4]. "
            "Ghost table [zz.pdf, Page 9, Table 2]."
        )
        cleaned, warnings = validate_citations(ans, records, evidence_map={})
        self.assertEqual(len(warnings), 2)
        self.assertIn("[real.pdf, Page 2]", cleaned)
        self.assertIn("[unverified: zz.pdf, p.3-4]", cleaned)
        self.assertIn("[unverified: zz.pdf, p.9]", cleaned)
        self.assertNotIn("[zz.pdf, Pages 3-4]", cleaned)
        self.assertNotIn("[zz.pdf, Page 9, Table 2]", cleaned)

    def test_embedded_premise_triggers_on_factual_claim_and_skips_user_didnt(self) -> None:
        self.assertTrue(_has_embedded_premise("Did Adam set beta2 to 0.98?"))
        self.assertTrue(_has_embedded_premise("Why did the model use 0.98?"))
        self.assertTrue(_has_embedded_premise("Didn't the authors report 28.4 BLEU?"))
        self.assertFalse(_has_embedded_premise("I didn't understand table 3"))

    def test_acl_leak_check_fails_closed_on_exception(self) -> None:
        fake_client = MagicMock()
        fake_client.__enter__.return_value = fake_client
        fake_client.__exit__.return_value = False
        fake_client.post.side_effect = RuntimeError("connection refused")
        with tempfile.TemporaryDirectory() as td:
            with patch("httpx.Client", return_value=fake_client):
                res = _run_acl_leak_test("http://127.0.0.1:9999", Path(td))
        self.assertIsNone(res["acl_leaks"])
        self.assertFalse(res["acl_check_passed"])
        self.assertIn("connection refused", str(res["acl_error"]))

    def test_refusal_on_answerable_does_not_inflate_grounding_or_cite_recall(self) -> None:
        self.assertTrue(ABSTAIN_RE.search("The score was not directly inferred from the context."))
        self.assertTrue(ABSTAIN_RE.search("It describes the method without mentioning the value."))
        self.assertTrue(ABSTAIN_RE.search("The paper does not mention this setting."))
        self.assertTrue(ABSTAIN_RE.search("There is no information about that parameter."))

        recs = [{"paper_id": "real.pdf", "page_no": 1, "text": "The score is 42.5."}]
        ans = "The provided context does not mention this value."
        m_explicit = attribution_metrics(ans, recs, True, abstained=True)
        self.assertEqual(m_explicit["citation_recall"], 0.0)
        self.assertEqual(m_explicit["claim_grounding"], 0.0)

        m_auto = attribution_metrics(ans, recs, True)
        self.assertEqual(m_auto["citation_recall"], 0.0)
        self.assertEqual(m_auto["claim_grounding"], 0.0)

        m_unans = attribution_metrics(ans, recs, False, abstained=True)
        self.assertIsNone(m_unans["citation_recall"])
        self.assertIsNone(m_unans["claim_grounding"])

    def test_has_term_handles_sigma_and_unit_spacing(self) -> None:
        self.assertTrue(has_term("Uncertainty band is 0.8σ.", "0.8"))
        self.assertTrue(has_term("Temperature reached 25°C.", "25"))
        self.assertTrue(has_term("d = 89nm", "89 nm"))
        self.assertTrue(has_term("d = 89 nm", "89nm"))
        self.assertTrue(has_quote("spacing d = 89 nm measured", "89nm"))
        self.assertFalse(has_term("Value was 29.975.", "29.97"))

    def test_strip_context_headers_prevents_page_number_false_match(self) -> None:
        ctx = (
            "[E1] (paper: paper12.pdf | title: Sample | page: 12 | section: Results)\n"
            "The observed accuracy was 91.4%.\n\n"
            "--- [E2 | Document Summary 1/2 | Source: paper12.pdf, Page 12] ---\n"
            "Summary without page number."
        )
        body = _strip_context_headers(ctx)
        self.assertFalse(has_term(body, "12"))
        self.assertTrue(has_term(body, "91.4"))

    def test_reranker_max_per_page_honors_env_override(self) -> None:
        try:
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("RERANKER_MAX_PER_PAGE", None)
                get_settings.cache_clear()
                rr_default = LitGraphReranker(enabled=False)
                self.assertEqual(rr_default.default_max_per_page, 2)

            with patch.dict(os.environ, {"RERANKER_MAX_PER_PAGE": "6"}, clear=False):
                get_settings.cache_clear()
                rr_override = LitGraphReranker(enabled=False)
                self.assertEqual(rr_override.default_max_per_page, 6)
        finally:
            get_settings.cache_clear()


if __name__ == "__main__":
    unittest.main()
