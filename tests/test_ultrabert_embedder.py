"""Unit tests for configurable UltraBERT-150M ONNX embedder and dynamic dim guard."""

from __future__ import annotations

import os
import unittest
from unittest.mock import patch

import numpy as np

from src.graph import embed_texts
from src.indexer import (
    ULTRABERT_QUERY_PROMPT,
    UltraBertOnnxEmbedder,
    _resolve_embed_model_name,
)


class TestUltraBertEmbedder(unittest.TestCase):
    def test_resolve_embed_model_defaults_and_env_override(self) -> None:
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LITGRAPH_EMBED_MODEL", None)
            default_name = _resolve_embed_model_name(None)
            self.assertTrue(len(default_name) > 0)
            os.environ["LITGRAPH_EMBED_MODEL"] = "ultrabert-150m"
            self.assertEqual(_resolve_embed_model_name(None), "ultrabert-150m")
            self.assertEqual(_resolve_embed_model_name("explicit-model"), "explicit-model")

    def test_query_prompt_vs_raw_doc_and_cls_l2_norm(self) -> None:
        class _FakeEnc:
            def __init__(self, text: str) -> None:
                self.ids = [1] * max(1, min(len(text), 300))
                self.attention_mask = [1] * len(self.ids)

        class _FakeTok:
            def __init__(self) -> None:
                self.last_batch: list[str] = []

            def enable_truncation(self, max_length: int) -> None:
                pass

            def no_padding(self) -> None:
                pass

            def encode_batch(self, texts: list[str]) -> list[_FakeEnc]:
                self.last_batch = list(texts)
                return [_FakeEnc(t) for t in texts]

        class _FakeSess:
            def run(self, _out, feeds):
                bs, seq = feeds["input_ids"].shape
                arr = np.zeros((bs, seq, 768), dtype=np.float32)
                arr[:, 0, 0] = 3.0
                arr[:, 0, 1] = 4.0  # norm=5 -> L2 normalized [0.6, 0.8, 0, ...]
                return [arr]

        inst = object.__new__(UltraBertOnnxEmbedder)
        inst._tok = _FakeTok()
        inst._sess = _FakeSess()
        inst._input_names = {"input_ids", "attention_mask"}
        inst._pad_id = 0
        inst.doc_max_length = 1024
        inst.query_max_length = 512
        inst.dim = 768

        dvecs = embed_texts(inst, ["hello doc"], is_query=False)
        self.assertEqual(inst._tok.last_batch, ["hello doc"])
        self.assertEqual(len(dvecs[0]), 768)
        self.assertAlmostEqual(float(np.linalg.norm(dvecs[0])), 1.0, places=5)
        self.assertAlmostEqual(dvecs[0][0], 0.6, places=5)
        self.assertAlmostEqual(dvecs[0][1], 0.8, places=5)

        qvecs = embed_texts(inst, ["what is iou?"], is_query=True)
        self.assertEqual(inst._tok.last_batch, [f"{ULTRABERT_QUERY_PROMPT}what is iou?"])
        self.assertAlmostEqual(float(np.linalg.norm(qvecs[0])), 1.0, places=5)

    def test_adaptive_batch_size_tiers(self) -> None:
        self.assertEqual(UltraBertOnnxEmbedder.adaptive_batch_size(128), 32)
        self.assertEqual(UltraBertOnnxEmbedder.adaptive_batch_size(256), 32)
        self.assertEqual(UltraBertOnnxEmbedder.adaptive_batch_size(512), 16)
        self.assertEqual(UltraBertOnnxEmbedder.adaptive_batch_size(1024), 8)
        self.assertEqual(UltraBertOnnxEmbedder.adaptive_batch_size(1536), 4)

    def test_sqlite_backend_rejects_mismatched_query_dim(self) -> None:
        from src.corpus_db import SQLiteBackend

        b = object.__new__(SQLiteBackend)
        b._vec_unit_ids = [1]
        b._vec_norm = np.ones((1, 768), dtype=np.float32)
        b._cached_revision = 1
        b._vec_lock = __import__("threading").RLock()
        b._ensure_vec_cache = lambda: None  # type: ignore[method-assign]
        with self.assertRaises(ValueError):
            b.retrieve_local("test query", [0.1] * 384, top_k=5)


if __name__ == "__main__":
    unittest.main()
