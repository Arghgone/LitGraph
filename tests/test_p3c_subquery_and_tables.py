"""Unit tests for Phase 3C table preview budget and GLOBAL/MULTI_PAPER sub-query reranking."""

from __future__ import annotations

import unittest

from src.reranker import LitGraphReranker, _build_candidate_doc
from src.retriever import LitGraphRetriever, _is_enumeration_query


class _FakeEncoder:
    doc_max_chars = 720

    def __init__(self, scores_by_query: dict[str, dict[str, float]]):
        self.scores_by_query = scores_by_query
        self.seen_queries: list[str] = []

    def rerank(self, query: str, docs: list[str]) -> list[float]:
        self.seen_queries.append(query)
        mapping = self.scores_by_query.get(query, {})
        out: list[float] = []
        for doc in docs:
            sc = 0.0
            for key, val in mapping.items():
                if key in doc:
                    sc = val
                    break
            out.append(sc)
        return out


class TestP3CTableBudgetAndSubqueries(unittest.TestCase):
    def test_table_preview_spillover_preserves_both_text_and_table(self) -> None:
        rec = {
            "paper_title": "Energy Adequacy Benchmark Study",
            "section": "Results",
            "page_no": 4,
            "text": "Introductory prose explaining experimental conditions. " * 20,
            "table_markdown": "| Metric | Baseline | Proposed |\n| --- | --- | --- |\n| RMSE | 0.42 | 0.19 |\n| MAE | 0.31 | 0.14 |",
        }
        doc = _build_candidate_doc(rec, query="RMSE Proposed", max_chars=720, use_table_spillover=True)
        self.assertLessEqual(len(doc), 720)
        self.assertIn("Table:", doc)
        self.assertIn("| RMSE | 0.42 | 0.19 |", doc)
        self.assertIn("| MAE | 0.31 | 0.14 |", doc)
        # Verify prose is not overly chopped down (gets >= 360 chars under 60/40 spillover)
        prose_part = doc.split("Table:", 1)[0]
        self.assertGreaterEqual(len(prose_part), 400)

    def test_table_spillover_rolls_unused_text_into_table(self) -> None:
        rec = {
            "paper_title": "Short Text With Large Table",
            "section": "Results",
            "page_no": 3,
            "text": "Summary metrics below.",
            "table_markdown": "| Row | Val |\n| --- | --- |\n" + "\n".join(f"| R{i} | {i*1.5:.1f} |" for i in range(25)),
        }
        doc = _build_candidate_doc(rec, query="R12", max_chars=720, use_table_spillover=True)
        self.assertLessEqual(len(doc), 720)
        self.assertIn("Table:", doc)
        self.assertIn("| R12 | 18.0 |", doc)
        # Unused text budget should roll into table (far beyond the 250-char base cap)
        table_part = doc.split("Table:", 1)[1]
        self.assertGreater(len(table_part), 350)
        self.assertIn("| R24 | 36.0 |", table_part)

    def test_table_only_chunk_gets_full_budget(self) -> None:
        rec = {
            "paper_title": "Compact Table Study",
            "section": "Metrics",
            "page_no": 2,
            "text": "",
            "table_markdown": "| Row | Val |\n| --- | --- |\n" + "\n".join(f"| R{i} | {i*1.5:.1f} |" for i in range(15)),
        }
        doc = _build_candidate_doc(rec, query="R10", max_chars=720, use_table_spillover=True)
        self.assertLessEqual(len(doc), 720)
        self.assertIn("Table:", doc)
        self.assertIn("| R10 | 15.0 |", doc)

    def test_local_mode_keeps_phase2b_truncation_unchanged(self) -> None:
        rec = {
            "paper_title": "Single Doc Prose And Table",
            "section": "Results",
            "page_no": 5,
            "text": "Detailed prose sentence describing experimental protocol. " * 20,
            "table_markdown": "| Metric | Value |\n| --- | --- |\n| Score | 0.99 |\n| Delta | 0.05 |",
        }
        doc_local = _build_candidate_doc(rec, query="Score", max_chars=720, use_table_spillover=False)
        self.assertLessEqual(len(doc_local), 720)
        # Under Phase 2B exact budget, text gets full 560 chars before table
        prose_part = doc_local.split("Table:", 1)[0]
        self.assertGreaterEqual(len(prose_part), 600)

    def test_single_doc_enumeration_without_synthesis_verb_stays_false(self) -> None:
        self.assertFalse(
            _is_enumeration_query(
                "For the regional worker group in 2018, 2020, and 2023, what was the reported rate?"
            )
        )

    def test_subquery_70_30_blend_prevents_hijack_while_boosting_aspect(self) -> None:
        # Under 0.70 * full + 0.30 * max:
        # - c_aspect: 0.70 * 1.0 + 0.30 * 4.0 = 1.90
        # - c_generic: 0.70 * 1.5 + 0.30 * 1.5 = 1.50
        # - c_hijack: 0.70 * (-1.0) + 0.30 * 4.0 = 0.50 (cannot hijack!)
        enc = _FakeEncoder(
            {
                "full composite query": {"TAG_ASPECT": 1.0, "TAG_GENERIC": 1.5, "TAG_HIJACK": -1.0},
                "aspect one": {"TAG_ASPECT": 4.0, "TAG_GENERIC": 1.5, "TAG_HIJACK": 4.0},
            }
        )
        rr = LitGraphReranker(model_name="Xenova/ms-marco-MiniLM-L-6-v2", enabled=True)
        rr._encoder = enc
        rr._is_probability = False
        rr._logit_bias = 0.0
        rr._logit_scale = 1.0

        cands = [
            {
                "cid": "c_generic",
                "paper_id": "p1.pdf",
                "page_no": 1,
                "text": "TAG_GENERIC general discussion",
                "score": 0.5,
                "_clause_idxs": {0},
            },
            {
                "cid": "c_aspect",
                "paper_id": "p1.pdf",
                "page_no": 2,
                "text": "TAG_ASPECT exact metric result",
                "score": 0.4,
                "_clause_idxs": {0, 1},
            },
            {
                "cid": "c_hijack",
                "paper_id": "p1.pdf",
                "page_no": 3,
                "text": "TAG_HIJACK off-topic clause hit",
                "score": 0.3,
                "_clause_idxs": {0, 1},
            },
        ]
        out = rr.rerank_multi(["full composite query", "aspect one"], cands, top_k=3, score_driven=True)
        self.assertEqual([r["cid"] for r in out], ["c_aspect", "c_generic", "c_hijack"])

    def test_rerank_multi_scores_up_to_four_subqueries(self) -> None:
        enc = _FakeEncoder({"q0": {}, "q1": {}, "q2": {}, "q3": {}, "q4": {}})
        rr = LitGraphReranker(model_name="Xenova/ms-marco-MiniLM-L-6-v2", enabled=True)
        rr._encoder = enc
        rr._is_probability = False
        rr._logit_bias = 0.0
        rr._logit_scale = 1.0

        cands = [{"cid": f"c{i}", "paper_id": "p1.pdf", "page_no": 1, "text": f"doc {i}", "score": 0.5, "_clause_idxs": {0, 1, 2, 3}} for i in range(2)]
        rr.rerank_multi(["q0", "q1", "q2", "q3", "q4"], cands, top_k=2, score_driven=True)
        self.assertEqual(enc.seen_queries, ["q0", "q1", "q2", "q3"])


if __name__ == "__main__":
    unittest.main()
