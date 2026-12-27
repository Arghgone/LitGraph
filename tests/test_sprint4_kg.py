"""Fast zero-LLM unit tests covering Sprint 4 domain-agnostic KG, Schwartz-Hearst aliases & strict citations."""
from __future__ import annotations

import importlib
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


class TestSprint4KG(unittest.TestCase):
    def test_domain_agnostic_extraction_healthcare_and_finance(self):
        from src.kg import extract_concepts

        hc_doc = {
            "title": "Hospital Patient Flow Using Baskett-Chandy-Muntz-Palacios (BCMP) Networks",
            "text_chunks": [
                {
                    "text": (
                        "We model the Emergency Department (ED) using Baskett-Chandy-Muntz-Palacios (BCMP) queueing networks "
                        "and Cooperative MA2C agents. The Emergency Department (ED) experiences congestion under peak load."
                    )
                },
                {
                    "text": (
                        "Cooperative MA2C reduces cumulative delay across the Emergency Department (ED) compared with independent routing."
                    )
                },
            ],
            "tables": [],
        }
        hc_concepts = extract_concepts(hc_doc)
        hc_aliases = {al for c in hc_concepts for al in (c.get("aliases") or [])}
        self.assertIn("BCMP", hc_aliases)
        self.assertIn("ED", hc_aliases)
        self.assertTrue(any("emergency department" in c["norm"] for c in hc_concepts))

        fin_doc = {
            "title": "Quantum Topological Data Analysis for Financial Stress Detection",
            "text_chunks": [
                {
                    "text": (
                        "Pauli Correlation Encoding (PCE) compresses the combinatorial Laplacian constructed from a "
                        "Vietoris-Rips filtration of market returns. Pauli Correlation Encoding (PCE) runs on four qubits."
                    )
                },
                {
                    "text": (
                        "The Vietoris-Rips filtration and combinatorial Laplacian track structural market stress."
                    )
                },
            ],
            "tables": [],
        }
        fin_concepts = extract_concepts(fin_doc)
        fin_aliases = {al for c in fin_concepts for al in (c.get("aliases") or [])}
        self.assertIn("PCE", fin_aliases)
        self.assertTrue(any("pauli correlation encoding" in c["norm"] for c in fin_concepts))

    def test_schwartz_hearst_rejects_noise(self):
        from src.kg import extract_abbreviations

        abbrevs = extract_abbreviations([
            "Published in the spring (2026) under Phase (III) guidelines (see text)."
        ])
        self.assertEqual(abbrevs, {})

    def test_entity_aliases_end_to_end_sqlite(self):
        import src.paths as p_mod
        import src.workspaces as w_mod
        from src.corpus_db import SQLiteBackend

        with tempfile.TemporaryDirectory(prefix="lg_kg_") as td:
            old = os.environ.get("LITGRAPH_DATA_DIR")
            os.environ["LITGRAPH_DATA_DIR"] = td
            try:
                importlib.reload(p_mod)
                importlib.reload(w_mod)
                db = SQLiteBackend()
                vec = [0.0] * 384
                vec[0] = 1.0
                db.index_json({
                    "file_name": "p1.pdf",
                    "title": "Quantum TDA",
                    "embed_model": db.embed_model,
                    "text_chunks": [
                        {
                            "chunk_index": 0,
                            "page_no": 1,
                            "text": "Pauli Correlation Encoding (PCE) compresses the combinatorial Laplacian.",
                            "embedding": vec,
                        }
                    ],
                    "tables": [],
                    "figures": [],
                    "references": [],
                })
                res = db.query_cross_paper_graph(["pce"])
                self.assertTrue(any("pauli correlation encoding" in c["name"].lower() for c in res["shared_concepts"]))
                self.assertIn("p1.pdf", res["matched_papers"])

                # Cascade delete cleans entities, mentions & entity_aliases
                db.delete_paper("p1.pdf")
                conn = sqlite3.connect(str(db.db_path))
                try:
                    self.assertEqual(conn.execute("SELECT COUNT(*) FROM entities").fetchone()[0], 0)
                    self.assertEqual(conn.execute("SELECT COUNT(*) FROM mentions").fetchone()[0], 0)
                    self.assertEqual(conn.execute("SELECT COUNT(*) FROM entity_aliases").fetchone()[0], 0)
                finally:
                    conn.close()
            finally:
                if old is None:
                    os.environ.pop("LITGRAPH_DATA_DIR", None)
                else:
                    os.environ["LITGRAPH_DATA_DIR"] = old
                importlib.reload(p_mod)
                importlib.reload(w_mod)

    def test_strict_internal_paper_citations(self):
        from src.kg import detect_internal_paper_citations

        catalog = [
            {"paper_id": "2601.12345.pdf", "title": "Deterministic Scheduling Under Edge Thermal Contention", "doi": "10.1145/999999"},
            {"paper_id": "unrelated.pdf", "title": "Protein Folding Dynamics in Cellular Membranes", "doi": "10.1038/000001"},
        ]
        citations = [
            {"key": "arxiv:2601.12345", "label": "Smith (2026) arXiv:2601.12345", "arxiv_id": "2601.12345", "doi": "", "raw": "Smith 2026 arXiv:2601.12345"},
            {"key": "ay:smith:2025", "label": "Smith (2025)", "arxiv_id": "", "doi": "", "raw": "Smith 2025 dynamics note"},
        ]
        edges = detect_internal_paper_citations("source.pdf", {"text_chunks": []}, citations, catalog)
        targets = {e["target_id"] for e in edges}
        self.assertIn("2601.12345.pdf", targets)
        self.assertNotIn("unrelated.pdf", targets)

    def test_kg_has_no_hardcoded_wordlists(self):
        src_text = (ROOT / "src" / "kg.py").read_text(encoding="utf-8")
        for forbidden in ("_STOPWORDS", "_METRIC_SUFFIXES", "_DATASET_SUFFIXES", "_BOILERPLATE_PHRASES"):
            self.assertNotIn(forbidden, src_text)


if __name__ == "__main__":
    unittest.main()
