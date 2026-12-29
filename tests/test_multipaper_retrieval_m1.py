"""Zero-LLM unit tests for M1 multi-paper routing, paper-balanced fan-out, and diversity selection."""

from __future__ import annotations

import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from src.retriever import (
    LitGraphRetriever,
    _select_diverse_topk,
    _split_query_clauses,
    infer_papers_by_topic,
)


class TestMultiPaperRetrievalM1(unittest.TestCase):
    def test_split_query_clauses_extracts_distinct_subjects(self) -> None:
        q = (
            "Synthesize how models handle uncertainty across the flood catastrophe vulnerability study, "
            "the power adequacy surrogate, and the ICU foundation model."
        )
        clauses = _split_query_clauses(q)
        self.assertGreaterEqual(len(clauses), 3)
        joined = " | ".join(clauses).lower()
        self.assertIn("flood catastrophe", joined)
        self.assertIn("power adequacy", joined)
        self.assertIn("icu foundation", joined)

    def test_infer_papers_by_topic_uses_authors_and_aliases(self) -> None:
        catalog = [
            {
                "paper_id": "2612.09456.pdf",
                "title": "HiSAR: Hierarchical Patient State-Action Representations",
                "authors": ["Guanglin Zhou", "Sebastiano Barbieri"],
                "findings": "ICU world modeling on MIMIC-IV",
                "aliases": ["HiSAR"],
            },
            {
                "paper_id": "2612.09457.pdf",
                "title": "Simulating the Patient, Not Just the Population",
                "authors": ["Guanglin Zhou", "Sebastiano Barbieri"],
                "findings": "Autoregressive patient simulator CLiPS",
                "aliases": ["CLiPS"],
            },
            {
                "paper_id": "2612.00052.pdf",
                "title": "Which Floods Should We Label?",
                "authors": ["Shammo Biswas"],
                "findings": "Sen1Floods11 event selection",
                "aliases": [],
            },
        ]
        hits = infer_papers_by_topic(
            "Compare the two papers by Guanglin Zhou and Sebastiano Barbieri",
            catalog,
        )
        hit_ids = [pid for pid, _ in hits]
        self.assertIn("2612.09456.pdf", hit_ids)
        self.assertIn("2612.09457.pdf", hit_ids)
        self.assertNotIn("2612.00052.pdf", hit_ids)

    def test_balanced_pool_prevents_single_paper_starvation(self) -> None:
        all_chunks = (
            [
                {"cid": f"A_{i}", "paper_id": "a.pdf", "page_no": i + 1, "text": f"flood alpha {i}", "score": 0.99 - i * 0.01, "signals": ["vec"]}
                for i in range(20)
            ]
            + [
                {"cid": f"B_{i}", "paper_id": "b.pdf", "page_no": i + 1, "text": f"grid beta {i}", "score": 0.45 - i * 0.01, "signals": ["bm25"]}
                for i in range(6)
            ]
            + [
                {"cid": f"C_{i}", "paper_id": "c.pdf", "page_no": i + 1, "text": f"erratum gamma {i}", "score": 0.30 - i * 0.01, "signals": ["bm25"]}
                for i in range(4)
            ]
        )
        backend = SimpleNamespace(
            paper_catalog=lambda: [
                {"paper_id": "a.pdf", "title": "Flood Catastrophe Model", "authors": [], "findings": "", "aliases": []},
                {"paper_id": "b.pdf", "title": "Grid Power Adequacy Surrogate", "authors": [], "findings": "", "aliases": []},
                {"paper_id": "c.pdf", "title": "External Auditor Dispute Memo", "authors": [], "findings": "", "aliases": []},
            ],
            retrieve_local=lambda q, emb, top_k=24, paper_ids=None, lexical_query=None: (
                [c for c in all_chunks if c["paper_id"] in paper_ids][:top_k]
                if paper_ids
                else all_chunks[:top_k]
            ),
        )
        retr = object.__new__(LitGraphRetriever)
        retr.backend = backend
        retr.embedder = object()

        with patch("src.retriever.embed_texts", return_value=[[0.1] * 4] * 4):
            pool = retr._build_balanced_pool(
                "Compare flood catastrophe model, grid power adequacy surrogate, and external auditor dispute memo",
                [0.1] * 4,
                ["a.pdf", "b.pdf", "c.pdf"],
                per_paper_quota=5,
                pool_cap=30,
                broad_k=60,
            )
        counts = {}
        for r in pool:
            counts[r["paper_id"]] = counts.get(r["paper_id"], 0) + 1
        self.assertGreaterEqual(counts.get("a.pdf", 0), 5)
        self.assertGreaterEqual(counts.get("b.pdf", 0), 5)
        self.assertGreaterEqual(counts.get("c.pdf", 0), 4)

    def test_select_diverse_topk_guarantees_coverage_and_soft_cap(self) -> None:
        reranked = (
            [
                {"cid": f"A_{i}", "paper_id": "a.pdf", "page_no": i + 1, "text": f"A{i}", "rerank_score": 5.0 - i * 0.1}
                for i in range(8)
            ]
            + [
                {"cid": f"B_{i}", "paper_id": "b.pdf", "page_no": i + 1, "text": f"B{i}", "rerank_score": 2.0 - i * 0.1}
                for i in range(4)
            ]
            + [
                {"cid": f"C_{i}", "paper_id": "c.pdf", "page_no": i + 1, "text": f"C{i}", "rerank_score": 1.0 - i * 0.1}
                for i in range(4)
            ]
        )
        chosen = _select_diverse_topk(reranked, top_k=8, target_papers=["a.pdf", "b.pdf", "c.pdf"])
        self.assertEqual(len(chosen), 8)
        top3_papers = {r["paper_id"] for r in chosen[:3]}
        self.assertEqual(top3_papers, {"a.pdf", "b.pdf", "c.pdf"})
        a_count = sum(1 for r in chosen if r["paper_id"] == "a.pdf")
        self.assertLessEqual(a_count, 3)

    def test_routing_separates_local_multipaper_and_global(self) -> None:
        catalog = [
            {"paper_id": "a.pdf", "title": "Flood Catastrophe Vulnerability Model", "authors": ["Alice"], "findings": "NFIP claims", "aliases": []},
            {"paper_id": "b.pdf", "title": "Power System Adequacy Surrogate", "authors": ["Bob"], "findings": "BESS LOLH", "aliases": []},
            {"paper_id": "c.pdf", "title": "ICU Foundation Model on Medical History", "authors": ["Carol"], "findings": "eICU-CRD", "aliases": []},
        ]
        backend = MagicMock()
        backend.indexed_paper_ids.return_value = {"a.pdf", "b.pdf", "c.pdf"}
        backend.unique_page1_aliases.return_value = {}
        backend.paper_catalog.return_value = catalog
        backend.retrieve_global.return_value = []
        backend.query_cross_paper_graph.return_value = {}
        def _mock_retrieve(q, emb, top_k=24, paper_ids=None, lexical_query=None):
            if "nfip" in (q or "").lower() and not paper_ids:
                return [{"cid": "a.pdf_0", "paper_id": "a.pdf", "page_no": 1, "text": "NFIP ratio", "score": 0.9}]
            return [
                {"cid": f"{pid}_0", "paper_id": pid, "page_no": 1, "text": f"chunk {pid}", "score": 0.8}
                for pid in (sorted(paper_ids) if paper_ids else ["a.pdf", "b.pdf", "c.pdf"])
            ]

        backend.retrieve_local.side_effect = _mock_retrieve
        reranker = MagicMock()
        reranker.enabled = True
        reranker.rerank_multi.side_effect = lambda _q, recs, top_k=8, **kw: recs[:top_k]

        ret = LitGraphRetriever(backend=backend, reranker=reranker)
        with patch("src.retriever.embed_texts", return_value=[[1.0, 0.0]] * 6), patch(
            "src.retriever._rewrite_query_with_history",
            side_effect=lambda q, _h, **kw: {"standalone_query": q, "continue_prior_docs": False, "intent": ""},
        ):
            # Single-paper fact stays LOCAL
            r_local = ret.retrieve("What is the NFIP damage ratio?", top_k=6, rerank=True, decompose=False)
            self.assertEqual(r_local["mode"], "LOCAL")

            # 2-paper comparison routes to MULTI_PAPER
            r_multi = ret.retrieve(
                "Compare the flood catastrophe vulnerability model and the power system adequacy surrogate.",
                top_k=6,
                rerank=True,
                decompose=False,
            )
            self.assertEqual(r_multi["mode"], "MULTI_PAPER")

            # 3-paper synthesis routes to GLOBAL
            r_global = ret.retrieve(
                "Synthesize how models handle uncertainty across the flood catastrophe vulnerability model, the power system adequacy surrogate, and the ICU foundation model.",
                top_k=6,
                rerank=True,
                decompose=False,
            )
            self.assertEqual(r_global["mode"], "GLOBAL")


if __name__ == "__main__":
    unittest.main()
