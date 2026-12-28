"""Zero-LLM unit tests for v4.1.2 Step 4 unique Page-1 aliases and GLOBAL routing guards."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from src.corpus_db import SQLiteBackend
from src.reranker import _select_multi_paper_balanced
from src.retriever import LitGraphRetriever, extract_mentioned_papers, route_query


class TestV412Step4Routing(unittest.TestCase):
    def test_unique_page1_alias_resolves_single_owner_and_ignores_shared_terms(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_paths = {"corpus_db": Path(td) / "corpus.db", "raw_pdfs": Path(td), "docling_cache": Path(td)}
            with patch("src.corpus_db.get_workspace_paths", return_value=fake_paths):
                db = SQLiteBackend()
            try:
                db.index_json(
                    {
                        "file_name": "paper_a.pdf",
                        "title": "Clinical Monitoring Study",
                        "page_count": 10,
                        "parser_mode": "local",
                        "text_chunks": [
                            {
                                "chunk_index": 0,
                                "page_no": 1,
                                "section": "Abstract",
                                "text": "We introduce CLiPS evaluated on MIMIC-IV cohorts.",
                                "bbox": [40, 40, 500, 120],
                            }
                        ],
                        "tables": [],
                        "figures": [],
                    }
                )
                db.index_json(
                    {
                        "file_name": "paper_b.pdf",
                        "title": "Patient Representation Study",
                        "page_count": 10,
                        "parser_mode": "local",
                        "text_chunks": [
                            {
                                "chunk_index": 0,
                                "page_no": 1,
                                "section": "Abstract",
                                "text": "We introduce HiSAR evaluated on MIMIC-IV cohorts.",
                                "bbox": [40, 40, 500, 120],
                            }
                        ],
                        "tables": [],
                        "figures": [],
                    }
                )
                aliases = db.unique_page1_aliases()
                self.assertIn("CLiPS", aliases["paper_a.pdf"])
                self.assertIn("HiSAR", aliases["paper_b.pdf"])
                self.assertNotIn("MIMIC-IV", aliases["paper_a.pdf"])
                self.assertNotIn("MIMIC-IV", aliases["paper_b.pdf"])

                papers = {"paper_a.pdf", "paper_b.pdf"}
                self.assertEqual(
                    set(extract_mentioned_papers("Compare HiSAR and CLiPS on MIMIC-IV", papers, aliases=aliases)),
                    {"paper_a.pdf", "paper_b.pdf"},
                )
                self.assertEqual(
                    extract_mentioned_papers("MIMIC-IV cohorts", papers, aliases=aliases),
                    [],
                )
            finally:
                db.close()

    def test_named_multi_paper_query_never_routes_to_global(self) -> None:
        self.assertNotEqual(
            route_query("Summarize across all three papers Alpha, Beta, and Gamma", paper_count=5, mentioned_count=3),
            "GLOBAL",
        )

        backend = MagicMock()
        backend.indexed_paper_ids.return_value = {"a.pdf", "b.pdf", "c.pdf", "d.pdf"}
        backend.unique_page1_aliases.return_value = {
            "a.pdf": ["Alpha"],
            "b.pdf": ["Beta"],
            "c.pdf": ["Gamma"],
            "d.pdf": ["Delta"],
        }
        backend.retrieve_local.return_value = [
            {"cid": "a_0", "paper_id": "a.pdf", "page_no": 1, "text": "Alpha findings", "score": 0.9},
            {"cid": "b_0", "paper_id": "b.pdf", "page_no": 1, "text": "Beta findings", "score": 0.8},
            {"cid": "c_0", "paper_id": "c.pdf", "page_no": 1, "text": "Gamma findings", "score": 0.7},
        ]
        reranker = MagicMock()
        reranker.enabled = True
        reranker.rerank_multi.side_effect = lambda _q, recs, top_k=6, **kw: recs[:top_k]

        ret = LitGraphRetriever(backend=backend, reranker=reranker)
        with patch("src.retriever.embed_texts", return_value=[[1.0, 0.0]] * 4), patch(
            "src.retriever._rewrite_query_with_history",
            side_effect=lambda q, _h, **kw: {"standalone_query": q, "continue_prior_docs": False, "intent": "global"},
        ):
            out = ret.retrieve("Across all papers summarize Alpha, Beta, and Gamma.", top_k=6, rerank=True, decompose=False)
        self.assertIn(out["mode"], {"LOCAL", "MULTI_PAPER"})
        self.assertNotEqual(out["mode"], "GLOBAL")
        self.assertEqual(set(out["mentioned"]), {"a.pdf", "b.pdf", "c.pdf"})
        backend.retrieve_global.assert_not_called()

    def test_named_multi_paper_reserves_balanced_slots_per_paper(self) -> None:
        pool = [
            {"cid": f"a_{i}", "paper_id": "a.pdf", "page_no": i + 1, "text": f"Paper A chunk {i} alpha", "rerank_score": 5.0 - i * 0.1}
            for i in range(6)
        ] + [
            {"cid": f"b_{i}", "paper_id": "b.pdf", "page_no": i + 1, "text": f"Paper B chunk {i} beta", "rerank_score": 0.5 - i * 0.1}
            for i in range(4)
        ]
        chosen = _select_multi_paper_balanced(pool, ["a.pdf", "b.pdf"], top_k=6, min_per_paper=2, max_per_page=2)
        b_cnt = sum(1 for r in chosen if r["paper_id"] == "b.pdf")
        a_cnt = sum(1 for r in chosen if r["paper_id"] == "a.pdf")
        self.assertGreaterEqual(b_cnt, 2)
        self.assertGreaterEqual(a_cnt, 2)

        # With top_k=8 and 2 named papers (A, B), min_per_paper=2 leaves 4 open slots for a high-scoring paper C
        pool_abc = (
            [{"cid": f"a_{i}", "paper_id": "a.pdf", "page_no": i + 1, "text": f"Paper A {i} alpha", "rerank_score": 4.0 - i * 0.1} for i in range(6)]
            + [{"cid": f"b_{i}", "paper_id": "b.pdf", "page_no": i + 1, "text": f"Paper B {i} beta", "rerank_score": 3.0 - i * 0.1} for i in range(6)]
            + [{"cid": "c_0", "paper_id": "c.pdf", "page_no": 1, "text": "Paper C critical erratum", "rerank_score": 9.0}]
        )
        pool_abc.sort(key=lambda r: r["rerank_score"], reverse=True)
        chosen_abc = _select_multi_paper_balanced(pool_abc, ["a.pdf", "b.pdf"], top_k=8, min_per_paper=min(2, max(1, 8 // 2)), max_per_page=2)
        self.assertIn("c.pdf", [r["paper_id"] for r in chosen_abc])
        self.assertGreaterEqual(sum(1 for r in chosen_abc if r["paper_id"] == "a.pdf"), 2)
        self.assertGreaterEqual(sum(1 for r in chosen_abc if r["paper_id"] == "b.pdf"), 2)

    def test_global_mode_preserves_real_chunks_over_summaries(self) -> None:
        backend = MagicMock()
        all_ids = {f"p{i:02d}.pdf" for i in range(12)}
        backend.indexed_paper_ids.return_value = all_ids
        backend.unique_page1_aliases.return_value = {}
        backend.retrieve_global.return_value = [
            {
                "paper_id": f"p{i:02d}.pdf",
                "title": f"Paper {i}",
                "findings": f"Key finding number {i} in this study.",
                "methodology": "Standard pipeline",
                "benchmarks": "Bench X",
            }
            for i in range(12)
        ]
        backend.retrieve_local.return_value = [
            {"cid": f"real_{i}", "paper_id": f"p{i % 6:02d}.pdf", "page_no": i + 1, "text": f"Real chunk {i}", "score": 1.0 - i * 0.05}
            for i in range(10)
        ]
        reranker = MagicMock()
        reranker.enabled = True
        reranker.rerank_multi.side_effect = lambda _q, recs, top_k=8, **kw: recs[:top_k]

        ret = LitGraphRetriever(backend=backend, reranker=reranker)
        with patch("src.retriever.embed_texts", return_value=[[1.0, 0.0]]):
            out = ret.retrieve("Give an overview of all papers in this corpus.", top_k=6, rerank=True, decompose=False)
        self.assertEqual(out["mode"], "GLOBAL")
        real_chunks = [r for r in out["records"] if r.get("mode") != "GLOBAL"]
        summaries = [r for r in out["records"] if r.get("mode") == "GLOBAL"]
        self.assertGreaterEqual(len(real_chunks), 6)
        self.assertLessEqual(len(summaries), 4)

    def test_alias_matcher_rejects_title_case_and_allcaps_heading_words(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            fake_paths = {"corpus_db": Path(td) / "corpus.db", "raw_pdfs": Path(td), "docling_cache": Path(td)}
            with patch("src.corpus_db.get_workspace_paths", return_value=fake_paths):
                db = SQLiteBackend()
            try:
                db.index_json(
                    {
                        "file_name": "paper_a.pdf",
                        "title": "Compare Exact Report",
                        "page_count": 5,
                        "parser_mode": "local",
                        "text_chunks": [
                            {
                                "chunk_index": 0,
                                "page_no": 1,
                                "section": "Abstract",
                                "text": "TABLE 1 EXACT REPORT\nWe evaluate CLiPS using NFIP records on flood loss.",
                                "bbox": [40, 40, 500, 120],
                            }
                        ],
                        "tables": [],
                        "figures": [],
                    }
                )
                db.index_json(
                    {
                        "file_name": "paper_b.pdf",
                        "title": "Baseline Study",
                        "page_count": 5,
                        "parser_mode": "local",
                        "text_chunks": [
                            {
                                "chunk_index": 0,
                                "page_no": 1,
                                "section": "Abstract",
                                "text": "This study provides an exact report of the baseline.",
                                "bbox": [40, 40, 500, 120],
                            }
                        ],
                        "tables": [],
                        "figures": [],
                    }
                )
                aliases = db.unique_page1_aliases()
                papers = {"paper_a.pdf", "paper_b.pdf"}
                self.assertEqual(
                    extract_mentioned_papers("Give the exact report and table comparison", papers, aliases=aliases),
                    [],
                )
                self.assertEqual(
                    extract_mentioned_papers("Compare CLiPS and NFIP", papers, aliases=aliases),
                    ["paper_a.pdf"],
                )
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
