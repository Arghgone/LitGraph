"""Unit tests for Phase 3A offline doc_links builder and 1-hop graph expansion."""

from __future__ import annotations

import shutil
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from src.corpus_db import SQLiteBackend
from src.retriever import LitGraphRetriever


def _make_temp_backend(tmp_dir: Path) -> SQLiteBackend:
    db_path = tmp_dir / "corpus.db"
    b = SQLiteBackend.__new__(SQLiteBackend)
    b._workspace_id = "__test_doc_links__"
    b.db_path = db_path
    b._lock = threading.RLock()
    b._vec_matrix = None
    b._vec_unit_ids = None
    b._cached_revision = ""
    b._cached_model = ""
    b._has_trigram = False
    b.embed_model = "BAAI/bge-small-en-v1.5"
    return b


def _insert_doc(
    conn: sqlite3.Connection,
    filename: str,
    title: str,
    *,
    doi: str = "",
    arxiv_id: str = "",
    body_text: str = "",
) -> int:
    cur = conn.execute(
        """
        INSERT INTO documents(filename, sha256, title, doi, arxiv_id, indexed_at)
        VALUES (?, '', ?, ?, ?, 1.0)
        """,
        (filename, title, doi, arxiv_id),
    )
    did = int(cur.lastrowid)
    if body_text:
        conn.execute(
            """
            INSERT INTO units(doc_id, kind, ordinal, page_no, section, text, search_text, token_count)
            VALUES (?, 'child', 0, 1, 'Introduction', ?, ?, 10)
            """,
            (did, body_text, body_text),
        )
    return did


def _insert_ref(
    conn: sqlite3.Connection,
    doc_id: int,
    ref_key: str,
    label: str,
    *,
    doi: str = "",
    arxiv_id: str = "",
) -> None:
    conn.execute(
        """
        INSERT INTO refs(doc_id, ref_key, label, surname, year, doi, arxiv_id)
        VALUES (?, ?, ?, '', '2026', ?, ?)
        """,
        (doc_id, ref_key, label, doi, arxiv_id),
    )


def _insert_mention(
    conn: sqlite3.Connection,
    doc_id: int,
    norm: str,
    name: str,
    kind: str = "entity",
    count: int = 2,
    alias: str = "",
) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO entities(norm, kind, name) VALUES (?, ?, ?)",
        (norm, kind, name),
    )
    eid = int(
        conn.execute(
            "SELECT id FROM entities WHERE norm = ? AND kind = ?",
            (norm, kind),
        ).fetchone()["id"]
    )
    conn.execute(
        "INSERT OR REPLACE INTO mentions(doc_id, entity_id, count) VALUES (?, ?, ?)",
        (doc_id, eid, count),
    )
    if alias:
        conn.execute(
            "INSERT OR IGNORE INTO entity_aliases(alias_norm, entity_id) VALUES (?, ?)",
            (alias.lower(), eid),
        )


class TestDocLinksBuilder(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="litgraph_test_dl_"))
        self.paths_patch = patch(
            "src.corpus_db.get_workspace_paths",
            return_value={
                "corpus_db": self.tmp_dir / "corpus.db",
                "docling_cache": self.tmp_dir,
            },
        )
        self.paths_patch.start()
        self.backend = _make_temp_backend(self.tmp_dir)
        self.backend.init_schema()

    def tearDown(self) -> None:
        self.backend.close()
        self.paths_patch.stop()
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _edges(self) -> dict[tuple[str, str], tuple[str, float, str]]:
        with self.backend._connect() as conn:
            rows = conn.execute(
                """
                SELECT ds.filename AS src, dt.filename AS tgt, l.link_type, l.weight, l.via
                FROM doc_links l
                JOIN documents ds ON ds.id = l.source_id
                JOIN documents dt ON dt.id = l.target_id
                """
            ).fetchall()
        return {
            (str(r["src"]), str(r["tgt"])): (str(r["link_type"]), float(r["weight"]), str(r["via"]))
            for r in rows
        }

    def test_cites_arxiv_doi_and_title(self) -> None:
        with self.backend._connect() as conn:
            d_a = _insert_doc(
                conn,
                "2501.11111.pdf",
                "Sparse Attention Mechanisms for Long Sequence Forecasting",
                arxiv_id="2501.11111",
            )
            d_b = _insert_doc(
                conn,
                "paper_doi.pdf",
                "Thermodynamic Bounds on Reversible Computation Systems",
                doi="10.1000/xyz.1234",
            )
            d_c = _insert_doc(
                conn,
                "paper_title.pdf",
                "Hierarchical Bayesian Calibration for Satellite Rainfall Products",
            )
            d_src = _insert_doc(conn, "survey_2026.pdf", "Comprehensive Survey of Modern Modeling")
            _insert_ref(conn, d_src, "arxiv:2501.11111", "Author (2025) arXiv:2501.11111", arxiv_id="2501.11111")
            _insert_ref(conn, d_src, "doi:10.1000/xyz.1234", "Doe (2024)", doi="10.1000/xyz.1234")
            _insert_ref(
                conn,
                d_src,
                "title:rain",
                "Smith (2025) Hierarchical Bayesian Calibration for Satellite Rainfall Products",
            )
            # Ensure no self-link even if a doc mentions itself in refs
            _insert_ref(conn, d_a, "self", "arXiv:2501.11111", arxiv_id="2501.11111")

        stats = self.backend.rebuild_doc_links()
        edges = self._edges()
        self.assertEqual(stats["by_type"].get("cites"), 3)
        self.assertEqual(edges[("survey_2026.pdf", "2501.11111.pdf")][0], "cites")
        self.assertEqual(edges[("survey_2026.pdf", "paper_doi.pdf")][0], "cites")
        self.assertEqual(edges[("survey_2026.pdf", "paper_title.pdf")][0], "cites")
        self.assertNotIn(("2501.11111.pdf", "2501.11111.pdf"), edges)

    def test_cross_ref_without_references_section(self) -> None:
        with self.backend._connect() as conn:
            _insert_doc(
                conn,
                "base_report.pdf",
                "Technical Safety Inspection Summary",
                body_text="Document Ref: ABC-REP-2026-404. Baseline measurements recorded.",
            )
            _insert_doc(
                conn,
                "followup_memo.pdf",
                "External Review Addendum: ABC-REP-2026-404",
                body_text="This addendum updates Section 3 of the prior inspection report.",
            )
            _insert_doc(
                conn,
                "2502.22222.pdf",
                "Compact Neural Operators for Fluid Flow",
                arxiv_id="2502.22222",
                body_text="We study compact neural operators.",
            )
            _insert_doc(
                conn,
                "commentary.pdf",
                "Notes on Fluid Operator Benchmarks",
                body_text="Our reproduction follows 2502.22222 directly without formal bibliography.",
            )

        stats = self.backend.rebuild_doc_links()
        edges = self._edges()
        self.assertGreaterEqual(stats["by_type"].get("cross_ref", 0), 3)
        self.assertEqual(edges[("commentary.pdf", "2502.22222.pdf")][0], "cross_ref")
        self.assertEqual(edges[("base_report.pdf", "followup_memo.pdf")][0], "cross_ref")
        self.assertEqual(edges[("followup_memo.pdf", "base_report.pdf")][0], "cross_ref")

    def test_shared_entity_idf_filter_and_topk_cap(self) -> None:
        with self.backend._connect() as conn:
            ids = [
                _insert_doc(conn, f"doc_{i}.pdf", f"Independent Research Study Number {i}")
                for i in range(8)
            ]
            # Overly generic entity in 6/8 docs (df/N = 0.75 > 0.5) -> MUST be ignored
            for did in ids[:6]:
                _insert_mention(conn, did, "generic term", "Generic Term", kind="concept")

            # Rare shared entities connecting doc_0 <-> doc_1..doc_5 (6 neighbors) -> capped to top_k=2
            for j in range(1, 7):
                _insert_mention(conn, ids[0], "cardiac arrhythmia", "Cardiac Arrhythmia", kind="entity")
                _insert_mention(conn, ids[j], "cardiac arrhythmia", "Cardiac Arrhythmia", kind="entity")
                _insert_mention(conn, ids[0], f"subtopic_{j}", f"Subtopic {j}", kind="entity")
                _insert_mention(conn, ids[j], f"subtopic_{j}", f"Subtopic {j}", kind="entity")

            # Make doc_1 and doc_2 strictly strongest neighbors of doc_0
            for j in (1, 2):
                _insert_mention(conn, ids[0], "ventricular pacing", "Ventricular Pacing", kind="entity")
                _insert_mention(conn, ids[j], "ventricular pacing", "Ventricular Pacing", kind="entity")

        self.backend.rebuild_doc_links(shared_entity_top_k=2)
        edges = self._edges()
        # No generic term edge between doc_7 and others
        doc0_out = [tgt for (src, tgt) in edges if src == "doc_0.pdf"]
        self.assertEqual(len(doc0_out), 2)
        self.assertEqual(set(doc0_out), {"doc_1.pdf", "doc_2.pdf"})
        for (src, tgt), (ltype, w, _via) in edges.items():
            self.assertNotEqual(src, tgt)
            self.assertEqual(ltype, "shared_entity")
            self.assertGreater(w, 0.0)
            self.assertLessEqual(w, 1.0)

    def test_expand_doc_links_empty_graceful_noop(self) -> None:
        with self.backend._connect() as conn:
            _insert_doc(conn, "only_a.pdf", "First Document Without Any Edges")
            _insert_doc(conn, "only_b.pdf", "Second Document Without Any Edges")
        # doc_links is completely empty
        res = self.backend.expand_doc_links(["only_a.pdf"], query_terms=["document"], max_docs=4)
        self.assertEqual(res, [])


class _StubEmbedder:
    def embed_queries(self, texts, batch_size=16):
        import numpy as np
        return [np.zeros(4, dtype=np.float32) for _ in texts]

    def embed(self, texts, batch_size=16):
        import numpy as np
        return [np.zeros(4, dtype=np.float32) for _ in texts]


class _StubReranker:
    def rerank_multi(self, sub_queries, candidates, top_k=8, **kwargs):
        return list(candidates[:top_k])


class _StubBackend:
    name = "stub"

    def __init__(self):
        self.expand_calls = []

    def indexed_paper_ids(self):
        return {"a.pdf", "b.pdf", "c.pdf"}

    def paper_catalog(self):
        return [
            {"paper_id": "a.pdf", "title": "Alpha Study on Battery Storage", "authors": [], "findings": "battery storage"},
            {"paper_id": "b.pdf", "title": "Beta Study on Solar Grid", "authors": [], "findings": "solar grid"},
            {"paper_id": "c.pdf", "title": "Gamma Addendum on Battery Storage", "authors": [], "findings": "addendum"},
        ]

    def retrieve_global(self):
        return []

    def query_cross_paper_graph(self, query_terms, paper_ids=None):
        return {"shared_concepts": [], "shared_citations": [], "direct_citations": [], "matched_papers": []}

    def expand_doc_links(self, seed_paper_ids, *, query_terms=None, max_docs=4, min_weight=0.20):
        self.expand_calls.append((list(seed_paper_ids), max_docs))
        if "c.pdf" in seed_paper_ids:
            return []
        return [{"paper_id": "c.pdf", "weight": 0.95, "link_type": "cross_ref", "via": "code:TEST-1"}]

    def retrieve_local(self, query, q_emb, top_k=6, *, paper_ids=None, lexical_query=None, hydrate=True):
        pids = sorted(paper_ids) if paper_ids else ["a.pdf", "b.pdf"]
        out = []
        for i, pid in enumerate(pids):
            out.append(
                {
                    "cid": f"{pid}_u{i}",
                    "paper_id": pid,
                    "paper_title": pid,
                    "page_no": 1,
                    "text": f"Evidence from {pid}",
                    "section": "Body",
                    "bbox": [],
                    "signals": ["dense"],
                    "score": 0.8 - i * 0.05,
                }
            )
        return out[:top_k]

    def close(self):
        return


class TestRetrieverGraphExpansion(unittest.TestCase):
    def test_local_query_never_calls_expand_doc_links(self) -> None:
        backend = _StubBackend()
        orig_rl = backend.retrieve_local
        backend.retrieve_local = lambda query, q_emb, top_k=6, *, paper_ids=None, lexical_query=None, hydrate=True: (
            orig_rl(query, q_emb, top_k=top_k, paper_ids=paper_ids or {"a.pdf"}, lexical_query=lexical_query, hydrate=hydrate)
        )
        retriever = LitGraphRetriever(backend=backend, reranker=_StubReranker(), embedder=_StubEmbedder())
        payload = retriever.retrieve("In a.pdf what is the battery capacity?", rerank=True, decompose=False)
        self.assertEqual(payload["mode"], "LOCAL")
        self.assertEqual(backend.expand_calls, [])

    def test_multi_paper_and_global_call_expand_doc_links(self) -> None:
        backend = _StubBackend()
        retriever = LitGraphRetriever(backend=backend, reranker=_StubReranker(), embedder=_StubEmbedder())

        mp = retriever.retrieve("Compare a.pdf and b.pdf on energy storage", rerank=True, decompose=False)
        self.assertEqual(mp["mode"], "MULTI_PAPER")
        self.assertTrue(len(backend.expand_calls) >= 1)
        self.assertTrue(any(r.get("paper_id") == "c.pdf" for r in mp["records"]))

        backend.expand_calls.clear()
        gl = retriever.retrieve("Summarize across all papers in the corpus", rerank=True, decompose=False)
        self.assertEqual(gl["mode"], "GLOBAL")
        self.assertTrue(len(backend.expand_calls) >= 1)
        self.assertTrue(any(r.get("paper_id") == "c.pdf" for r in gl["records"]))


if __name__ == "__main__":
    unittest.main()
