"""Unit tests for configurable Ettin/ModernBERT ONNX reranker helpers."""

from __future__ import annotations

import math
import os
import unittest
from unittest.mock import patch

from src.reranker import (
    _EttinOnnxCrossEncoder,
    _filter_onnx_inputs,
    _map_rerank_scores,
    _resolve_reranker_model_name,
)


class TestEttinRerankerHelpers(unittest.TestCase):
    def test_resolve_model_name_defaults_and_env_override(self) -> None:
        from src.config import get_settings

        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LITGRAPH_RERANKER_MODEL", None)
            self.assertEqual(_resolve_reranker_model_name(None), get_settings().reranker_model)
            os.environ["LITGRAPH_RERANKER_MODEL"] = "ettin-reranker-150m-v1"
            self.assertEqual(_resolve_reranker_model_name(None), "ettin-reranker-150m-v1")
            # Explicit arg wins over env var
            self.assertEqual(_resolve_reranker_model_name("custom-model"), "custom-model")

    def test_filter_onnx_inputs_drops_token_type_ids_for_modernbert(self) -> None:
        feeds = {"input_ids": [[1, 2]], "attention_mask": [[1, 1]], "token_type_ids": [[0, 0]]}
        filtered = _filter_onnx_inputs(feeds, {"input_ids", "attention_mask"})
        self.assertEqual(set(filtered.keys()), {"input_ids", "attention_mask"})
        self.assertNotIn("token_type_ids", filtered)

    def test_map_rerank_scores_moment_matched_logit_and_probability(self) -> None:
        # Moment-matched Ettin formula: (raw - 7.6061) * 1.9006
        logit, conf = _map_rerank_scores(7.6061, is_probability=False, logit_bias=7.6061, logit_scale=1.9006)
        self.assertAlmostEqual(logit, 0.0, places=4)
        self.assertAlmostEqual(conf, 0.5, places=4)

        hi_logit, hi_conf = _map_rerank_scores(10.0, is_probability=False, logit_bias=7.6061, logit_scale=1.9006)
        self.assertAlmostEqual(hi_logit, (10.0 - 7.6061) * 1.9006, places=4)
        self.assertGreater(hi_conf, 0.98)

        # Probability input converts to clamped log-odds logit while preserving [0, 1] confidence
        p_logit, p_conf = _map_rerank_scores(0.9, is_probability=True)
        self.assertAlmostEqual(p_conf, 0.9, places=6)
        self.assertAlmostEqual(p_logit, math.log(0.9 / 0.1), places=4)

        # Non-finite values stay safely bounded
        nan_logit, nan_conf = _map_rerank_scores(float("nan"), is_probability=False)
        self.assertEqual(nan_logit, -20.0)
        self.assertEqual(nan_conf, 0.0)

    def test_adaptive_batch_size_tiers(self) -> None:
        self.assertEqual(_EttinOnnxCrossEncoder._adaptive_batch_size(128), 16)
        self.assertEqual(_EttinOnnxCrossEncoder._adaptive_batch_size(384), 16)
        self.assertEqual(_EttinOnnxCrossEncoder._adaptive_batch_size(385), 8)
        self.assertEqual(_EttinOnnxCrossEncoder._adaptive_batch_size(640), 8)
        self.assertEqual(_EttinOnnxCrossEncoder._adaptive_batch_size(641), 4)
        self.assertEqual(_EttinOnnxCrossEncoder._adaptive_batch_size(1024), 4)

    def test_adaptive_length_sorted_rerank_preserves_order(self) -> None:
        class _FakeEnc:
            def __init__(self, n: int) -> None:
                self.ids = [1] * n
                self.attention_mask = [1] * n

        class _FakeTok:
            def enable_truncation(self, max_length: int) -> None:
                pass

            def no_padding(self) -> None:
                pass

            def encode_batch(self, pairs: list[tuple[str, str]]) -> list[_FakeEnc]:
                # Length encoded directly as len(doc)
                return [_FakeEnc(len(d)) for _, d in pairs]

        inst = object.__new__(_EttinOnnxCrossEncoder)
        inst._tok = _FakeTok()
        inst.max_length = 1024
        seen_batches: list[list[int]] = []

        def _fake_run(encs: list[_FakeEnc]) -> list[float]:
            seen_batches.append([len(e.ids) for e in encs])
            return [float(len(e.ids)) for e in encs]

        inst._run_encoded_batch = _fake_run  # type: ignore[method-assign]
        docs = ["a" * 700, "b" * 100, "c" * 450, "d" * 120, "e" * 800, "f" * 500]
        scores = inst.rerank("q", docs)
        self.assertEqual(scores, [700.0, 100.0, 450.0, 120.0, 800.0, 500.0])
        # Verify batching stayed sorted and never mixed short with >640 tier
        self.assertEqual(seen_batches, [[100, 120, 450, 500], [700, 800]])


if __name__ == "__main__":
    unittest.main()
