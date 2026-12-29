"""Targeted unit tests for Fix #3 (_select_diverse_topk single-doc protection)."""

from __future__ import annotations

import unittest

from src.retriever import _select_diverse_topk


class TestSelectDiverseTopkFix3(unittest.TestCase):
    def test_single_dominant_pdf_returns_pure_rerank_order_without_distractors(self) -> None:
        pool = [
            {"cid": "gold_1", "paper_id": "gold.pdf", "page_no": 1, "rerank_score": 5.0},
            {"cid": "gold_2", "paper_id": "gold.pdf", "page_no": 2, "rerank_score": 4.5},
            {"cid": "gold_3", "paper_id": "gold.pdf", "page_no": 3, "rerank_score": 4.2},
            {"cid": "gold_4", "paper_id": "gold.pdf", "page_no": 4, "rerank_score": 3.8},
            {"cid": "gold_5", "paper_id": "gold.pdf", "page_no": 5, "rerank_score": 3.5},
            {"cid": "dist_1", "paper_id": "dist_a.pdf", "page_no": 1, "rerank_score": -1.5},
            {"cid": "dist_2", "paper_id": "dist_b.pdf", "page_no": 1, "rerank_score": -2.0},
        ]
        out = _select_diverse_topk(pool, top_k=5)
        self.assertEqual([r["cid"] for r in out], ["gold_1", "gold_2", "gold_3", "gold_4", "gold_5"])

    def test_named_multi_paper_targets_keep_coverage_floor(self) -> None:
        pool = [
            {"cid": "a1", "paper_id": "a.pdf", "page_no": 1, "rerank_score": 5.0},
            {"cid": "a2", "paper_id": "a.pdf", "page_no": 2, "rerank_score": 4.8},
            {"cid": "a3", "paper_id": "a.pdf", "page_no": 3, "rerank_score": 4.5},
            {"cid": "a4", "paper_id": "a.pdf", "page_no": 4, "rerank_score": 4.2},
            {"cid": "b1", "paper_id": "b.pdf", "page_no": 1, "rerank_score": 0.5},
        ]
        out = _select_diverse_topk(pool, top_k=4, target_papers=["a.pdf", "b.pdf"])
        pids = {r["paper_id"] for r in out}
        self.assertEqual(pids, {"a.pdf", "b.pdf"})
        self.assertEqual(out[0]["cid"], "a1")
        self.assertEqual(out[1]["cid"], "b1")


if __name__ == "__main__":
    unittest.main()
