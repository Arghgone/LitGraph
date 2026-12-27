"""Unit tests verifying Sprint 1A SQLite corpus.db + user.db + workspace isolation."""
from __future__ import annotations

import importlib
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


class TestSQLiteStorage(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="lg_s1_test_")
        self._old_data = os.environ.get("LITGRAPH_DATA_DIR")
        os.environ["LITGRAPH_DATA_DIR"] = self._tmp.name
        import src.paths as p_mod
        import src.workspaces as w_mod

        importlib.reload(p_mod)
        importlib.reload(w_mod)

    def tearDown(self):
        if self._old_data is None:
            os.environ.pop("LITGRAPH_DATA_DIR", None)
        else:
            os.environ["LITGRAPH_DATA_DIR"] = self._old_data
        import src.paths as p_mod
        import src.workspaces as w_mod

        importlib.reload(p_mod)
        importlib.reload(w_mod)
        self._tmp.cleanup()

    def test_corpus_index_search_typo_and_cascade_delete(self):
        from src.corpus_db import SQLiteBackend

        db = SQLiteBackend()
        vec = [0.0] * 384
        vec[0] = 1.0
        doc = {
            "file_name": "sample.pdf",
            "title": "Sample Study",
            "source_sha256": "abc123",
            "parser_mode": "local",
            "embed_model": db.embed_model,
            "text_chunks": [
                {
                    "chunk_index": 0,
                    "text": "Transformer training reaches 28.4 BLEU on WMT14.",
                    "search_text": "Sample Study | Results\nTransformer training reaches 28.4 BLEU on WMT14.",
                    "page_no": 7,
                    "bbox": [10.0, 20.0, 200.0, 60.0],
                    "bboxes": [[10.0, 20.0, 200.0, 40.0], [10.0, 42.0, 200.0, 60.0]],
                    "section": "Results",
                    "embedding": vec,
                }
            ],
            "tables": [
                {
                    "markdown": "| Model | BLEU |\n| --- | --- |\n| Big | 28.4 |",
                    "page_no": 7,
                    "bbox": [10.0, 100.0, 300.0, 180.0],
                    "section": "Results",
                    "caption": "Table 2: WMT14 Scores",
                    "row_index_text": "Model: Big; BLEU: 28.4",
                }
            ],
            "figures": [],
            "references": [],
            "summary_card": {"findings": "28.4 BLEU"},
        }
        db.index_json(doc)
        self.assertEqual(db.indexed_paper_shas(), {"sample.pdf": "abc123"})

        # Exact search + typo trigram search ('trainnig') + first-class row_group + bboxes preserved
        hits = db.retrieve_local("trainnig BLEU", vec, top_k=3)
        self.assertGreaterEqual(len(hits), 1)
        child_hits = [h for h in hits if h.get("chunk_index") == 0]
        self.assertEqual(len(child_hits), 1)
        self.assertEqual(len(child_hits[0]["bboxes"]), 2)
        self.assertIn("28.4", child_hits[0]["text"])

        # Embed-model mismatch raises instead of silently corrupting
        doc2 = dict(doc, file_name="other.pdf", embed_model="different/model")
        with self.assertRaises(ValueError):
            db.index_json(doc2)

        # Cascade delete wipes vectors & FTS cleanly
        db.delete_paper("sample.pdf")
        self.assertEqual(db.indexed_paper_ids(), set())
        self.assertEqual(db.retrieve_local("BLEU", vec, top_k=3), [])

    def test_user_db_survives_corpus_wipe(self):
        from src.corpus_db import SQLiteBackend
        from src.user_db import list_findings, list_threads, patch_thread, upsert_finding, upsert_thread

        upsert_thread({
            "id": "th-1",
            "title": "First chat",
            "pinned": True,
            "updatedAt": 1000.0,
            "messages": [{"id": "m1", "role": "user", "content": "Hello", "createdAt": 1000.0}],
        })
        upsert_finding({"id": "f1", "query": "Q?", "answer": "A.", "citations": ["sample.pdf p.7"]})
        self.assertTrue(patch_thread("th-1", title="Renamed chat"))

        # Wiping corpus.db must NOT touch user.db
        SQLiteBackend().clear_all()
        threads = list_threads()
        self.assertEqual(len(threads), 1)
        self.assertEqual(threads[0]["title"], "Renamed chat")
        self.assertTrue(threads[0]["pinned"])
        self.assertEqual(len(list_findings()), 1)

    def test_unicode_workspace_slugs_do_not_collide(self):
        from src.workspaces import create_workspace

        w1 = create_workspace("मराठी शोध")
        w2 = create_workspace("हिन्दी नोट्स")
        self.assertNotEqual(w1["id"], w2["id"])


if __name__ == "__main__":
    unittest.main()
