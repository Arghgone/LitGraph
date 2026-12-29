"""Unit tests for Phase 3B GLOBAL vs MULTI_PAPER routing and slot allocation."""

from __future__ import annotations

import unittest

from src.retriever import (
    _is_enumeration_query,
    _select_diverse_topk,
    _SYNTHESIS_CUE_RE,
)


def _rec(cid: str, pid: str, score: float) -> dict:
    return {
        "cid": cid,
        "paper_id": pid,
        "page_no": 1,
        "text": f"text {cid}",
        "rerank_score": score,
        "score": score,
    }


class TestP3BRoutingAndSelection(unittest.TestCase):
    def test_enumeration_and_synthesis_cue_boundaries(self) -> None:
        self.assertTrue(
            _is_enumeration_query(
                "Summarize the key findings in the battery storage paper, the solar forecasting study, and the grid audit memo."
            )
        )
        self.assertTrue(_SYNTHESIS_CUE_RE.search("Summarize the key discrepancies across the studies"))
        # Single-paper fact questions must NOT trigger enumeration
        self.assertFalse(_is_enumeration_query("What is the accuracy of the proposed model on ImageNet?"))
        self.assertFalse(_is_enumeration_query("In paper_a.pdf, what learning rate and batch size were used?"))

    def test_multi_paper_prunes_weak_unlisted_distractors(self) -> None:
        # Two strong target papers + one weak unlisted 3rd distractor (3.8 logits below global best).
        # Under MULTI_PAPER unlisted_factor=0.30 (threshold 3.0), distractor must NOT steal a floor slot.
        cands = [
            _rec("a1", "a.pdf", 10.0),
            _rec("a2", "a.pdf", 9.0),
            _rec("a3", "a.pdf", 8.0),
            _rec("a4", "a.pdf", 7.0),
            _rec("b1", "b.pdf", 9.5),
            _rec("b2", "b.pdf", 8.5),
            _rec("b3", "b.pdf", 7.5),
            _rec("b4", "b.pdf", 6.5),
            _rec("d1", "distractor.pdf", 6.2),
        ]
        picked = _select_diverse_topk(
            cands,
            top_k=8,
            target_papers=["a.pdf", "b.pdf"],
            min_rel_margin=10.0,
            max_floor_papers=4,
            mode="MULTI_PAPER",
        )
        pids = [r["paper_id"] for r in picked]
        self.assertEqual(len(picked), 8)
        self.assertNotIn("distractor.pdf", pids)
        self.assertEqual(pids.count("a.pdf"), 4)
        self.assertEqual(pids.count("b.pdf"), 4)

    def test_global_covers_5_papers_and_prevents_hoarding(self) -> None:
        cands = [
            _rec("a1", "a.pdf", 10.0),
            _rec("a2", "a.pdf", 9.9),
            _rec("a3", "a.pdf", 9.8),
            _rec("a4", "a.pdf", 9.7),
            _rec("b1", "b.pdf", 9.2),
            _rec("b2", "b.pdf", 8.9),
            _rec("c1", "c.pdf", 8.8),
            _rec("d1", "d.pdf", 8.5),
            _rec("e1", "e.pdf", 8.2),
        ]
        picked = _select_diverse_topk(
            cands,
            top_k=8,
            target_papers=["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"],
            max_floor_papers=5,
            mode="GLOBAL",
        )
        pids = [r["paper_id"] for r in picked]
        self.assertEqual(set(pids), {"a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"})
        self.assertLessEqual(pids.count("a.pdf"), 3)

    def test_global_soft_cap_3_even_with_2_floor_papers(self) -> None:
        cands = [
            _rec("a1", "a.pdf", 10.0),
            _rec("a2", "a.pdf", 9.9),
            _rec("a3", "a.pdf", 9.8),
            _rec("a4", "a.pdf", 9.7),
            _rec("a5", "a.pdf", 9.6),
            _rec("b1", "b.pdf", 9.0),
            _rec("b2", "b.pdf", 8.9),
            _rec("b3", "b.pdf", 8.8),
            _rec("b4", "b.pdf", 8.7),
        ]
        picked = _select_diverse_topk(
            cands,
            top_k=6,
            target_papers=["a.pdf", "b.pdf"],
            max_floor_papers=5,
            mode="GLOBAL",
        )
        pids = [r["paper_id"] for r in picked]
        self.assertEqual(pids.count("a.pdf"), 3)
        self.assertEqual(pids.count("b.pdf"), 3)

    def test_single_dominant_pdf_preserves_fix3_order(self) -> None:
        cands = [
            _rec("a1", "a.pdf", 10.0),
            _rec("a2", "a.pdf", 9.5),
            _rec("a3", "a.pdf", 9.0),
            _rec("a4", "a.pdf", 8.5),
            _rec("a5", "a.pdf", 8.0),
            _rec("b1", "b.pdf", 1.0),  # irrelevant distractor far below margin
        ]
        picked = _select_diverse_topk(cands, top_k=5, mode="MULTI_PAPER")
        self.assertEqual([r["cid"] for r in picked], ["a1", "a2", "a3", "a4", "a5"])


if __name__ == "__main__":
    unittest.main()
