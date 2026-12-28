"""Unit tests for automatic workspace reconciliation and zero-context refusal guard."""
from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from api import server
from src.corpus_db import SQLiteBackend


class _FakeRequest:
    async def is_disconnected(self) -> bool:
        return False


class TestCorpusReconcileAndGuard(unittest.TestCase):
    def test_reconcile_cached_docs_indexes_missing_and_is_noop_when_synced(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            raw_dir = root / "raw_pdfs"
            cache_dir = root / "docling_cache"
            raw_dir.mkdir()
            cache_dir.mkdir()
            db_path = root / "corpus.db"

            (raw_dir / "sample.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
            ast = {
                "file_name": "sample.pdf",
                "title": "Sample Study",
                "parser_mode": "local",
                "text_chunks": [
                    {
                        "chunk_index": 0,
                        "page_no": 1,
                        "section": "Abstract",
                        "text": "Sample paper text for reconciliation test.",
                        "bbox": [40, 40, 500, 120],
                    }
                ],
                "tables": [],
                "figures": [],
            }
            (cache_dir / "sample.json").write_text(json.dumps(ast), encoding="utf-8")

            ws_paths = {"raw_pdfs": raw_dir, "docling_cache": cache_dir, "corpus_db": db_path}
            with patch("src.corpus_db.get_workspace_paths", return_value=ws_paths):
                db = SQLiteBackend()
            self.assertEqual(db.paper_catalog(), [])

            fake_retriever = SimpleNamespace(backend=db, embedder=object(), reload_store=db.reload)

            def _fake_index_files(self, paths):
                for jp in paths:
                    data = json.loads(Path(jp).read_text(encoding="utf-8"))
                    self.backend.index_json(data)
                return len(paths)

            with (
                patch.object(server, "get_workspace_paths", return_value=ws_paths),
                patch("src.corpus_db.get_workspace_paths", return_value=ws_paths),
                patch.object(server.Neo4jIndexer, "index_files", _fake_index_files),
            ):
                count_1 = server._reconcile_cached_docs_into_db(fake_retriever)
                self.assertEqual(count_1, 1)
                self.assertEqual([d["paper_id"] for d in db.paper_catalog()], ["sample.pdf"])

                # Second call must be a fast no-op
                count_2 = server._reconcile_cached_docs_into_db(fake_retriever)
                self.assertEqual(count_2, 0)
            db.close()

    def test_zero_record_chat_stream_abstains_without_calling_llm(self) -> None:
        fake_backend = MagicMock()
        fake_backend.indexed_paper_ids.return_value = {"p1.pdf"}
        fake_backend.paper_catalog.return_value = [{"paper_id": "p1.pdf", "title": "Paper One", "authors": []}]

        fake_retriever = MagicMock()
        fake_retriever.store_name = "sqlite"
        fake_retriever.backend = fake_backend
        fake_retriever.retrieve.return_value = {
            "mode": "LOCAL",
            "standalone_query": "unmatched question about unicorn flux",
            "low_confidence": True,
            "mentioned": [],
            "inferred": [],
            "sub_queries": [],
            "records": [],
            "telemetry": {"rerank_survivors": {"survivors": [], "top1_logit": None}},
        }

        fake_synth = MagicMock()
        fake_synth.prepare_prompt_context.return_value = {"context": "", "evidence_map": {}}
        fake_synth.astream_response = MagicMock()

        async def _run() -> list[str]:
            resp = await server.chat_stream(
                server.ChatRequest(query="unmatched question about unicorn flux"),
                _FakeRequest(),
            )
            chunks: list[str] = []
            async for ch in resp.body_iterator:
                chunks.append(ch.decode("utf-8") if isinstance(ch, bytes) else str(ch))
            return chunks

        with (
            patch.object(server.state, "retriever", fake_retriever),
            patch.object(server.state, "synthesizer", fake_synth),
            patch.object(server, "is_server_online", return_value=True),
            patch.object(server, "is_hybrid_server_online", return_value=False),
            patch.object(server, "classify_social_or_library", return_value=None),
        ):
            stream_out = "".join(asyncio.run(_run()))

        self.assertIn("event: abstain", stream_out)
        self.assertIn("No grounded evidence was found", stream_out)
        self.assertIn("event: done", stream_out)
        fake_synth.astream_response.assert_not_called()


if __name__ == "__main__":
    unittest.main()
