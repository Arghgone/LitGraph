"""Unit tests for PDF author extraction and one-time backfill (src.authors)."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pymupdf

from src.authors import backfill_authors, extract_authors_from_pdf, verify_authors_on_page1
from src.corpus_db import SQLiteBackend


class _FakeCompletions:
    def __init__(self, reply: str) -> None:
        self._reply = reply
        self.calls = 0

    def create(self, **kwargs):
        self.calls += 1
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=self._reply))])


class _FakeClient:
    def __init__(self, reply: str) -> None:
        self.chat = SimpleNamespace(completions=_FakeCompletions(reply))

    def with_options(self, **kwargs):
        return self


class TestAuthorsExtraction(unittest.TestCase):
    def test_verify_authors_rejects_name_not_on_page1_and_accepts_verbatim(self) -> None:
        p1 = "Attention Is All You Need\nAshish  Vaswani*   Noam Shazeer†   University Lab"
        kept = verify_authors_on_page1(
            ["Ashish Vaswani*", "Noam Shazeer", "Ghost Author"],
            p1,
        )
        self.assertEqual(kept, ["Ashish Vaswani", "Noam Shazeer"])

    def test_metadata_authors_split_on_semicolon_without_llm(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            pdf = Path(td) / "meta.pdf"
            doc = pymupdf.open()
            doc.new_page()
            doc.set_metadata({"author": "Alice Smith; Bob Jones; Anonymous"})
            doc.save(str(pdf))
            doc.close()

            client = _FakeClient('["Should Not Call"]')
            out = extract_authors_from_pdf(pdf, client=client, model="local")
            self.assertEqual(out, ["Alice Smith", "Bob Jones"])
            self.assertEqual(client.chat.completions.calls, 0)

    def test_llm_fallback_rejects_hallucinated_name_not_on_page1(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            pdf = Path(td) / "nometa.pdf"
            doc = pymupdf.open()
            pg = doc.new_page()
            pg.insert_text((50, 72), "Sample Paper\nJane Doe* and John Roe†", fontsize=12)
            doc.set_metadata({"author": ""})
            doc.save(str(pdf))
            doc.close()

            client = _FakeClient('["Jane Doe", "Fake Person", "John Roe"]')
            out = extract_authors_from_pdf(pdf, client=client, model="local")
            self.assertEqual(out, ["Jane Doe", "John Roe"])
            self.assertEqual(client.chat.completions.calls, 1)

    def test_backfill_updates_only_authors_json(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            raw_dir = Path(td)
            pdf = raw_dir / "paper.pdf"
            doc = pymupdf.open()
            doc.new_page()
            doc.set_metadata({"author": "Ada Lovelace; Alan Turing"})
            doc.save(str(pdf))
            doc.close()

            fp = {"corpus_db": raw_dir / "corpus.db", "raw_pdfs": raw_dir, "docling_cache": raw_dir}
            with patch("src.corpus_db.get_workspace_paths", return_value=fp):
                db = SQLiteBackend()
            try:
                db.index_json(
                    {
                        "file_name": "paper.pdf",
                        "title": "Computing Machinery",
                        "text_chunks": [{"chunk_index": 0, "page_no": 1, "text": "Hello world.", "bbox": [0, 0, 100, 20]}],
                        "tables": [],
                        "figures": [],
                    }
                )
                self.assertEqual(db.paper_catalog()[0]["authors"], [])
                updated = backfill_authors(db, raw_dir)
                self.assertEqual(updated, 1)
                self.assertEqual(db.paper_catalog()[0]["authors"], ["Ada Lovelace", "Alan Turing"])
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
