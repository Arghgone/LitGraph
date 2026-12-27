"""Fast zero-LLM unit tests reproducing & verifying Step 0 hotfixes."""
from __future__ import annotations

import importlib
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


class TestStep0Hotfixes(unittest.TestCase):
    def test_extract_mentioned_papers_strict_boundaries(self):
        from src.retriever import extract_mentioned_papers

        papers = {"a.pdf", "data.pdf", "bert.pdf"}
        self.assertEqual(extract_mentioned_papers("Compare results in data.pdf", papers), ["data.pdf"])
        self.assertEqual(extract_mentioned_papers("Check a.pdf and data.pdf", papers), ["a.pdf", "data.pdf"])

    def test_multi_paper_with_one_named_paper_does_not_divide_by_zero(self):
        from src.retriever import LitGraphRetriever

        backend = MagicMock()
        backend.name = "local"
        backend.indexed_paper_ids.return_value = {"bert.pdf", "adam.pdf"}
        backend.paper_catalog.return_value = [
            {"paper_id": "bert.pdf", "title": "BERT", "findings": ""},
            {"paper_id": "adam.pdf", "title": "Adam", "findings": ""},
        ]
        backend.retrieve_local.return_value = [
            {"cid": "c1", "paper_id": "bert.pdf", "page_no": 1, "text": "BERT pretraining", "score": 0.9, "signals": ["semantic"]}
        ]
        import numpy as np

        embedder = MagicMock()
        embedder.embed.return_value = [np.array([0.1] * 384, dtype=np.float32)]
        ret = LitGraphRetriever(backend=backend, embedder=embedder)

        with patch(
            "src.retriever._rewrite_query_with_history",
            return_value={"standalone_query": "how does it compare with bert.pdf?", "continue_prior_docs": False, "intent": "multi"},
        ):
            payload = ret.retrieve("how does it compare with bert.pdf?", top_k=4, rerank=False)
        self.assertEqual(payload["mode"], "LOCAL")
        self.assertEqual(len(payload["records"]), 1)

    def test_rerank_multi_top_k_2_never_exceeds_top_k_or_duplicates(self):
        from src.reranker import LitGraphReranker

        rr = LitGraphReranker(enabled=True)
        fake_enc = MagicMock()
        fake_enc.rerank.return_value = [2.0, 1.9, 1.8, 1.7]
        rr._encoder = fake_enc

        identical = [
            {"cid": f"c{i}", "paper_id": "p.pdf", "page_no": 1, "text": "Exact same paragraph repeated verbatim here.", "score": 0.5}
            for i in range(4)
        ]
        out = rr.rerank_multi(["test query"], identical, top_k=2)
        self.assertLessEqual(len(out), 2)
        self.assertEqual(len(out), 1)

    def test_corrupt_workspaces_json_backs_up_and_recovers_folders(self):
        import src.paths as paths_mod
        import src.workspaces as ws_mod

        with tempfile.TemporaryDirectory(prefix="lg_ws_test_") as td:
            root = Path(td)
            ws_dir = root / "workspaces" / "quantum-notes"
            ws_dir.mkdir(parents=True)
            reg_path = root / "workspaces.json"
            reg_path.write_text("{corrupt json!!!", encoding="utf-8")

            with (
                patch.object(ws_mod, "WORKSPACES_ROOT", root / "workspaces"),
                patch.object(ws_mod, "REGISTRY_PATH", reg_path),
                patch.object(paths_mod, "DATA_DIR", root),
            ):
                reg = ws_mod._load_registry_unlocked()
                self.assertIn("default", reg["workspaces"])
                self.assertIn("quantum-notes", reg["workspaces"])
                backups = list(root.glob("workspaces.json.corrupt.*"))
                self.assertTrue(len(backups) >= 1)

    def test_paths_honors_litgraph_data_dir(self):
        with tempfile.TemporaryDirectory(prefix="lg_path_test_") as td:
            old = os.environ.get("LITGRAPH_DATA_DIR")
            try:
                os.environ["LITGRAPH_DATA_DIR"] = td
                import src.paths as paths_mod

                importlib.reload(paths_mod)
                self.assertEqual(paths_mod.DATA_DIR, Path(td).resolve())
                self.assertTrue(paths_mod.RAW_PDFS.is_relative_to(Path(td).resolve()))
            finally:
                if old is None:
                    os.environ.pop("LITGRAPH_DATA_DIR", None)
                else:
                    os.environ["LITGRAPH_DATA_DIR"] = old
                import src.paths as paths_mod

                importlib.reload(paths_mod)


if __name__ == "__main__":
    unittest.main()
