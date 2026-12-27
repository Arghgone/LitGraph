"""Fast zero-LLM unit tests covering Sprint 2 & Sprint 2B RAG brain upgrades."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


class TestSprint2Rag(unittest.TestCase):
    def test_discover_multi_targets_blind_comparative(self):
        from src.retriever import LitGraphRetriever

        backend = MagicMock()
        backend.name = "sqlite"
        backend.paper_catalog.return_value = []
        backend.retrieve_local.return_value = [
            {"paper_id": "a.pdf", "page_no": 1, "text": "alpha", "score": 0.9},
            {"paper_id": "b.pdf", "page_no": 1, "text": "beta", "score": 0.8},
            {"paper_id": "a.pdf", "page_no": 2, "text": "alpha 2", "score": 0.7},
            {"paper_id": "c.pdf", "page_no": 1, "text": "gamma", "score": 0.6},
        ]
        ret = LitGraphRetriever(backend=backend, embedder=MagicMock())
        targets = ret._discover_multi_targets(
            "Compare the two 2026 studies on robustness",
            [0.1] * 384,
            mentioned=[],
            inferred_ids=[],
        )
        self.assertGreaterEqual(len(targets), 2)
        self.assertIn("a.pdf", targets)
        self.assertIn("b.pdf", targets)

    def test_select_multi_paper_balanced_guarantees_min_per_paper(self):
        from src.reranker import _select_multi_paper_balanced

        pool = [
            {"paper_id": "a.pdf", "page_no": 1, "text": "unique alpha one fact", "confidence": 0.99},
            {"paper_id": "a.pdf", "page_no": 2, "text": "unique alpha two metric", "confidence": 0.98},
            {"paper_id": "a.pdf", "page_no": 3, "text": "unique alpha three score", "confidence": 0.97},
            {"paper_id": "a.pdf", "page_no": 4, "text": "unique alpha four result", "confidence": 0.96},
            {"paper_id": "b.pdf", "page_no": 1, "text": "unique beta first finding", "confidence": 0.50},
            {"paper_id": "b.pdf", "page_no": 2, "text": "unique beta second table", "confidence": 0.45},
            {"paper_id": "b.pdf", "page_no": 2, "text": "unique beta second table", "confidence": 0.44},  # dup
        ]
        chosen = _select_multi_paper_balanced(
            pool,
            targets=["a.pdf", "b.pdf"],
            top_k=5,
            min_per_paper=2,
            max_per_page=2,
        )
        self.assertEqual(len(chosen), 5)
        b_count = sum(1 for r in chosen if r["paper_id"] == "b.pdf")
        a_count = sum(1 for r in chosen if r["paper_id"] == "a.pdf")
        self.assertGreaterEqual(b_count, 2)
        self.assertGreaterEqual(a_count, 2)

    def test_rewrite_evidence_ids_and_unknown_flag(self):
        from src.synthesizer import validate_citations

        recs = [
            {"paper_id": "p1.pdf", "page_no": 3, "text": "first"},
            {"paper_id": "p2.pdf", "page_no": 7, "text": "second"},
        ]
        out, warns = validate_citations("Facts from [E1, E2] and bad [E99].", recs)
        self.assertIn("[p1.pdf, Page 3]", out)
        self.assertIn("[p2.pdf, Page 7]", out)
        self.assertTrue(any("E99" in str(w) for w in warns))

    def test_merge_orphan_short_chunks(self):
        from src.parser import _merge_orphan_short_chunks

        chunks = [
            {
                "chunk_index": 0,
                "page_no": 1,
                "text": "3. Disputed Write-Ahead Log Recovery",
                "bbox": [44.0, 100.0, 300.0, 120.0],
            },
            {
                "chunk_index": 1,
                "page_no": 1,
                "text": "Cold power-loss replay for 50,000 indexed records averaged 27.9 ms in our lab, contradicting the sub-18.4 ms bound reported originally.",
                "bbox": [44.0, 128.0, 520.0, 180.0],
            },
        ]
        merged = _merge_orphan_short_chunks(chunks)
        self.assertEqual(len(merged), 1)
        self.assertIn("Disputed Write-Ahead Log Recovery", merged[0]["text"])
        self.assertIn("27.9 ms", merged[0]["text"])
        self.assertEqual(len(merged[0]["bboxes"]), 2)

    def test_rewrite_evidence_ids_dirty_brackets(self):
        from src.synthesizer import rewrite_evidence_ids

        ev_map = {
            "E1": {"paper_id": "a.pdf", "page_no": 6},
            "E2": {"paper_id": "b.pdf", "page_no": 14},
            "E8": {"paper_id": "synth_conflict_2026.pdf", "page_no": 1},
        }
        txt = "See [E1, Page 6], [E1, Table V], [E8 | synth_conflict_2026.pdf], and [E1, E2]."
        out, warns = rewrite_evidence_ids(txt, ev_map)
        self.assertEqual(warns, [])
        self.assertIn("[a.pdf, Page 6]", out)
        self.assertIn("[b.pdf, Page 14]", out)
        self.assertIn("[synth_conflict_2026.pdf, Page 1]", out)
        self.assertNotIn("Table V", out)

    def test_build_evidence_map_excludes_knowledge_graph(self):
        from src.synthesizer import build_evidence_map

        recs = [
            {"paper_id": "knowledge-graph", "page_no": 1, "text": "graph summary"},
            {"paper_id": "real.pdf", "page_no": 4, "text": "actual evidence"},
        ]
        ev_map = build_evidence_map(recs)
        self.assertEqual(list(ev_map.keys()), ["E1"])
        self.assertEqual(ev_map["E1"]["paper_id"], "real.pdf")

    def test_build_context_evidence_map_single_source_of_truth(self):
        import re
        from src.synthesizer import LitGraphSynthesizer

        syn = LitGraphSynthesizer()
        records = [
            {"paper_id": "knowledge-graph", "page_no": 1, "text": "graph edge note", "score": 1.0},
            {"paper_id": "B.pdf", "page_no": 2, "text": "paper B fact one", "rerank_score": 2.0, "score": 0.9},
            {"paper_id": "A.pdf", "page_no": 5, "text": "paper A fact one", "rerank_score": 3.0, "score": 0.8},
            {"paper_id": "B.pdf", "page_no": 4, "text": "paper B fact two", "rerank_score": 1.5, "score": 0.7},
            {"paper_id": "A.pdf", "page_no": 1, "text": "paper A fact two", "rerank_score": 1.0, "score": 0.6},
        ]
        ctx, meta = syn._build_context(records, query="compare", mode="MULTI_PAPER")
        ev_map = meta["evidence_map"]
        # Every [E#] header written in prompt must match meta["evidence_map"]["E#"]["paper_id"] identically
        headers = re.findall(r"\[(E\d+)\]\s*\(paper:\s*([^|\)]+)\|[^)]*?page:\s*(\d+)", ctx)
        self.assertGreaterEqual(len(headers), 4)
        for eid, pid, pno in headers:
            self.assertIn(eid, ev_map)
            self.assertEqual(ev_map[eid]["paper_id"], pid.strip())
            self.assertEqual(ev_map[eid]["page_no"], int(pno))

    def test_select_score_driven_single_vs_multi_doc(self):
        from src.reranker import _select_score_driven

        single_pool = [
            {"paper_id": "A.pdf", "page_no": 1, "text": "dominant alpha one", "rerank_score": 4.0},
            {"paper_id": "A.pdf", "page_no": 2, "text": "dominant alpha two", "rerank_score": 3.5},
            {"paper_id": "B.pdf", "page_no": 1, "text": "irrelevant beta", "rerank_score": -2.0},
        ]
        res_single = _select_score_driven(single_pool, top_k=2, max_per_page=2)
        self.assertEqual([r["paper_id"] for r in res_single], ["A.pdf", "A.pdf"])

        multi_pool = [
            {"paper_id": "A.pdf", "page_no": 1, "text": "competitive alpha", "rerank_score": 2.5},
            {"paper_id": "B.pdf", "page_no": 1, "text": "competitive beta", "rerank_score": 2.1},
            {"paper_id": "A.pdf", "page_no": 2, "text": "second alpha", "rerank_score": 2.4},
        ]
        res_multi = _select_score_driven(multi_pool, top_k=3, max_per_page=2)
        self.assertEqual({r["paper_id"] for r in res_multi}, {"A.pdf", "B.pdf"})
        self.assertEqual(res_multi[0]["rerank_score"], 2.5)

    def test_build_chunk_body_never_truncates_child(self):
        from src.synthesizer import _build_chunk_body

        prefix = "P" * 400 + " "
        child = "A" * 900 + " TAIL_MARKER_27.9ms_" + ("B" * 41)
        parent = prefix + child + " " + ("S" * 400)
        self.assertEqual(len(child), 961)
        out = _build_chunk_body({"text": child, "parent_text": parent}, pad_chars=220)
        self.assertIn(child, out)
        self.assertIn("TAIL_MARKER_27.9ms_", out)

    def test_markdown_table_to_kv(self):
        from src.synthesizer import _markdown_table_to_kv

        md = (
            "Table 1: Scores\n"
            "| Model | P@1 | R@10 | F1 |\n"
            "| --- | --- | --- | --- |\n"
            "| Base | 40.0 | 65.0 | 50.0 |\n"
            "| Ours | 55.2 | 82.1 | 66.0 |"
        )
        kv = _markdown_table_to_kv(md)
        self.assertIn("Table 1: Scores", kv)
        self.assertIn("- Model: Base | P@1 = 40.0 | R@10 = 65.0 | F1 = 50.0", kv)
        self.assertIn("- Model: Ours | P@1 = 55.2 | R@10 = 82.1 | F1 = 66.0", kv)

    def test_cap_per_doc_pool_prevents_monopoly(self):
        from src.reranker import _cap_per_doc_pool

        recs = [
            {"paper_id": "A.pdf", "cid": f"a{i}", "score": 1.0 - i * 0.01}
            for i in range(18)
        ] + [
            {"paper_id": "B.pdf", "cid": f"b{i}", "score": 0.5 - i * 0.01}
            for i in range(6)
        ]
        pool = _cap_per_doc_pool(recs, max_cands=20)
        self.assertEqual(len(pool), 20)
        # Single doc in top10 -> adaptive effective_cap=10, then fills remaining slots so B enters pool
        b_cnt = sum(1 for r in pool if r["paper_id"] == "B.pdf")
        self.assertGreaterEqual(b_cnt, 6)

    def test_global_mode_returns_real_chunks(self):
        import numpy as np
        from src.retriever import LitGraphRetriever

        backend = MagicMock()
        backend.name = "sqlite"
        backend.indexed_paper_ids.return_value = {"a.pdf", "b.pdf"}
        backend.retrieve_global.return_value = [
            {"paper_id": "a.pdf", "title": "Paper A", "findings": "Summary A"},
            {"paper_id": "b.pdf", "title": "Paper B", "findings": "Summary B"},
        ]
        backend.retrieve_local.return_value = [
            {"cid": "a.pdf_c0", "paper_id": "a.pdf", "page_no": 1, "text": "Real chunk A", "score": 0.9, "signals": ["semantic"]},
        ]
        embedder = MagicMock()
        embedder.embed.return_value = [np.array([0.1] * 384, dtype=np.float32)]
        ret = LitGraphRetriever(backend=backend, embedder=embedder)
        res = ret.retrieve("Summarize all papers in the corpus", top_k=4, rerank=False)
        self.assertEqual(res["mode"], "GLOBAL")
        self.assertTrue(any(r.get("cid") == "a.pdf_c0" for r in res["records"]))
        self.assertTrue(any(r.get("is_summary") and r.get("paper_id") == "b.pdf" for r in res["records"]))

    def test_has_unnegated_term_trailing_negation(self):
        from eval.litgraph_eval import has_unnegated_term

        phrase = "quantum models were consistently more accurate"
        self.assertFalse(has_unnegated_term(f"The statement that {phrase} is not supported.", phrase))
        self.assertTrue(has_unnegated_term(f"We confirmed that {phrase} on every grid.", phrase))

    def test_decompose_query_splits_comparative_and_multi_aspect(self):
        from src.decomposer import decompose_query

        q1 = "Compare HiSAR versus CLiPS: state total params"
        s1 = decompose_query(q1, enabled=True, use_llm=False)
        self.assertGreaterEqual(len(s1), 2)
        self.assertEqual(s1[0], q1)

        q2 = "In study X, what is the baseline accuracy, and what percentage had missing values?"
        s2 = decompose_query(q2, enabled=True, use_llm=False)
        self.assertGreaterEqual(len(s2), 2)
        self.assertEqual(s2[0], q2)

    def test_retriever_soft_mention_never_excludes_other_papers(self):
        import numpy as np
        from src.retriever import LitGraphRetriever

        backend = MagicMock()
        backend.name = "sqlite"
        backend.indexed_paper_ids.return_value = {"a.pdf", "b.pdf"}

        def _fake_local(query, q_emb, top_k=6, *, paper_ids=None, lexical_query=None):
            if paper_ids == {"a.pdf"}:
                return [{"cid": "a_c0", "paper_id": "a.pdf", "page_no": 1, "text": "Paper A result", "score": 0.9}]
            return [
                {"cid": "a_c0", "paper_id": "a.pdf", "page_no": 1, "text": "Paper A result", "score": 0.9},
                {"cid": "b_c0", "paper_id": "b.pdf", "page_no": 2, "text": "Paper B comparison", "score": 0.85},
            ]

        backend.retrieve_local.side_effect = _fake_local
        embedder = MagicMock()
        embedder.embed.return_value = [np.array([0.1] * 384, dtype=np.float32)]
        ret = LitGraphRetriever(backend=backend, embedder=embedder)
        cands = ret._federated_clause_candidates(
            "Compare a.pdf against others", [0.1] * 384, ["Compare a.pdf against others"], cand_k=24, mentioned=["a.pdf"]
        )
        pids = {c["paper_id"] for c in cands}
        self.assertIn("a.pdf", pids)
        self.assertIn("b.pdf", pids)

    def test_select_score_driven_preserves_subclause_aspect(self):
        from src.reranker import _select_score_driven

        pool = [
            {"paper_id": "A.pdf", "page_no": 1, "text": "clause one alpha", "rerank_score": 8.0, "_q_scores": [8.0, 8.5, -4.0]},
            {"paper_id": "A.pdf", "page_no": 2, "text": "clause one beta", "rerank_score": 7.8, "_q_scores": [7.8, 8.2, -3.5]},
            {"paper_id": "A.pdf", "page_no": 3, "text": "clause one gamma", "rerank_score": 7.6, "_q_scores": [7.6, 8.0, -3.8]},
            {"paper_id": "A.pdf", "page_no": 4, "text": "clause one delta", "rerank_score": 7.4, "_q_scores": [7.4, 7.9, -3.9]},
            {"paper_id": "B.pdf", "page_no": 36, "text": "clause two target answer", "rerank_score": 2.9, "_q_scores": [1.5, -3.0, 7.0]},
        ]
        chosen = _select_score_driven(pool, top_k=3, max_per_page=2, num_subclauses=2)
        self.assertTrue(any(r["page_no"] == 36 for r in chosen))

    def test_rerank_multi_sparse_pair_count(self):
        from src.reranker import LitGraphReranker

        rr = LitGraphReranker(enabled=True)
        total_pairs = 0

        class _CountingEncoder:
            def rerank(self, query, docs, batch_size=16):
                nonlocal total_pairs
                total_pairs += len(docs)
                return [float(i) for i in range(len(docs))]

        rr._encoder = _CountingEncoder()
        recs = [
            {
                "cid": f"c{i}",
                "paper_id": f"p{i % 3}.pdf",
                "page_no": i + 1,
                "text": f"Distinct evidence paragraph number {i} with unique tokens w{i}x.",
                "score": 1.0 - i * 0.02,
                "_clause_idxs": {0, 1} if i < 4 else ({0, 2} if i < 8 else {0}),
            }
            for i in range(18)
        ]
        rr.rerank_multi(["full query", "clause one", "clause two"], recs, top_k=6, score_driven=True)
        self.assertLess(total_pairs, 3 * 18)
        self.assertLessEqual(total_pairs, 30)

    def test_rewrite_evidence_ids_expands_range(self):
        from src.synthesizer import rewrite_evidence_ids

        emap = {
            "E1": {"paper_id": "a.pdf", "page_no": 1},
            "E2": {"paper_id": "a.pdf", "page_no": 2},
            "E3": {"paper_id": "b.pdf", "page_no": 5},
        }
        out, warns = rewrite_evidence_ids("Supported by [E1-E3].", emap)
        self.assertEqual(warns, [])
        self.assertIn("[a.pdf, Page 1]", out)
        self.assertIn("[a.pdf, Page 2]", out)
        self.assertIn("[b.pdf, Page 5]", out)

    def test_build_context_embeds_paper_title_in_header(self):
        from src.synthesizer import LitGraphSynthesizer

        syn = LitGraphSynthesizer()
        ctx, _meta = syn._build_context(
            [{"paper_id": "2612.09457.pdf", "paper_title": "Simulating the Patient, Not Just the Population", "page_no": 11, "section": "Table S3", "text": "body text"}],
            query="patient",
            mode="LOCAL",
        )
        self.assertIn("title: Simulating the Patient, Not Just the Population", ctx)

    def test_sqlite_workspace_switch_zero_leak(self):
        import importlib
        import os
        import tempfile
        import src.paths as p_mod
        import src.workspaces as w_mod
        from src.corpus_db import SQLiteBackend

        with tempfile.TemporaryDirectory(prefix="lg_acl_") as td:
            old = os.environ.get("LITGRAPH_DATA_DIR")
            os.environ["LITGRAPH_DATA_DIR"] = td
            try:
                importlib.reload(p_mod)
                importlib.reload(w_mod)
                db = SQLiteBackend()
                ws = w_mod.create_workspace("secret-ws")
                w_mod.switch_workspace(ws["id"])
                db.reload()
                vec = [0.0] * 384
                vec[0] = 1.0
                db.index_json({
                    "file_name": "secret.pdf",
                    "title": "Secret",
                    "embed_model": db.embed_model,
                    "text_chunks": [{"chunk_index": 0, "page_no": 1, "text": "CANARY-ORBIT-77419", "embedding": vec}],
                    "tables": [],
                    "figures": [],
                    "references": [],
                })
                self.assertEqual(db.indexed_paper_ids(), {"secret.pdf"})
                w_mod.switch_workspace("default")
                db.reload()
                self.assertEqual(db.indexed_paper_ids(), set())
                self.assertEqual(db.retrieve_local("CANARY-ORBIT-77419", vec, top_k=5), [])
            finally:
                if old is None:
                    os.environ.pop("LITGRAPH_DATA_DIR", None)
                else:
                    os.environ["LITGRAPH_DATA_DIR"] = old
                importlib.reload(p_mod)
                importlib.reload(w_mod)

    def test_has_strong_lexical_hit_word_boundaries(self):
        from api.server import _has_strong_lexical_hit

        recs = [{"paper_id": "doc.pdf", "section": "Methods", "text": "The parameter count is 110M."}]
        self.assertFalse(_has_strong_lexical_hit("ram", recs))
        self.assertTrue(_has_strong_lexical_hit("parameter", recs))

    def test_has_unnegated_term_handles_refutations(self):
        from eval.litgraph_eval import has_unnegated_term

        phrase = "quantum models were consistently more accurate"
        self.assertFalse(has_unnegated_term(f"The study did not conclude that {phrase}.", phrase))
        self.assertTrue(has_unnegated_term(f"The study concluded that {phrase}.", phrase))


if __name__ == "__main__":
    unittest.main()
