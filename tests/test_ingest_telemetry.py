"""Unit tests for Archers Theatre v2 ingest stage & page telemetry helpers."""

from __future__ import annotations

import unittest
from pathlib import Path
from unittest.mock import patch

from api.server import _fast_pdf_page_count, _map_ingest_stage, state


class TestIngestTelemetryHelpers(unittest.TestCase):
    def test_map_ingest_stage_values(self) -> None:
        self.assertEqual(_map_ingest_stage("preflight"), "warmup")
        self.assertEqual(_map_ingest_stage("llm_restore"), "warmup")
        self.assertEqual(_map_ingest_stage("odl_parse"), "parse_ocr")
        self.assertEqual(_map_ingest_stage("ast_build"), "parse_ocr")
        self.assertEqual(_map_ingest_stage("parsed"), "parse_ocr")
        self.assertEqual(_map_ingest_stage("embed_index"), "embed")
        self.assertEqual(_map_ingest_stage("delta_skip"), "embed")
        self.assertEqual(_map_ingest_stage("graph_links"), "graph_links")
        self.assertEqual(_map_ingest_stage("complete"), "ready")
        self.assertEqual(_map_ingest_stage(""), "ready")

    def test_state_has_default_ingest_progress(self) -> None:
        self.assertIsInstance(state.ingest_progress, dict)
        for key in ("active", "current_stage", "total_pages", "completed_pages", "worker_count", "pages_by_file"):
            self.assertIn(key, state.ingest_progress)

    def test_fast_pdf_page_count_fallback_on_missing(self) -> None:
        self.assertEqual(_fast_pdf_page_count(Path("nonexistent_file_for_test.pdf")), 1)

    def test_fast_pdf_page_count_reads_doc_len(self) -> None:
        class _FakeDoc:
            def __len__(self) -> int:
                return 42

            def __enter__(self) -> "_FakeDoc":
                return self

            def __exit__(self, *args) -> None:
                return None

        with patch("pymupdf.open", return_value=_FakeDoc()):
            self.assertEqual(_fast_pdf_page_count(Path("dummy.pdf")), 42)

    def test_encode_ram_aware_emits_progress_cb(self) -> None:
        from src.indexer import _encode_ram_aware

        events: list[dict] = []

        with patch("src.indexer.embed_texts", side_effect=lambda emb, chunk, batch_size: [[0.1, 0.2] for _ in chunk]):
            out = _encode_ram_aware(
                embedder=object(),
                texts=["alpha", "beta", "gamma", "delta"],
                base_batch_size=2,
                use_cuda=False,
                progress_cb=events.append,
            )

        self.assertEqual(len(out), 4)
        self.assertTrue(len(events) >= 1)
        self.assertEqual(events[-1]["stage"], "embed")
        self.assertEqual(events[-1]["embedded_units"], 4)
        self.assertEqual(events[-1]["total_units"], 4)

    def test_evict_for_hybrid_selects_cuda_when_vram_sufficient(self) -> None:
        from src.server_manager import choose_ingest_vram_tier

        with patch("src.server_manager.get_gpu_vram_info", return_value={"free_mb": 4096, "total_mb": 6144}):
            decision = choose_ingest_vram_tier("hybrid", llm_online=True, file_count=4)
        self.assertEqual(decision["tier"], "evict_for_hybrid")
        self.assertTrue(decision["evict_llm"])
        self.assertEqual(decision["provider_mode"], "cuda")

    def test_evict_for_hybrid_falls_back_to_cpu_when_vram_below_512mb(self) -> None:
        from src.server_manager import choose_ingest_vram_tier

        with patch("src.server_manager.get_gpu_vram_info", return_value={"free_mb": 300, "total_mb": 6144}):
            decision = choose_ingest_vram_tier("hybrid", llm_online=True, file_count=4)
        self.assertEqual(decision["tier"], "evict_for_hybrid")
        self.assertEqual(decision["provider_mode"], "cpu")

    def test_warm_llm_cuda_tier_uses_1200mb_arena(self) -> None:
        from src.server_manager import choose_ingest_vram_tier

        with patch("src.server_manager.get_gpu_vram_info", return_value={"free_mb": 2400, "total_mb": 6144}):
            decision = choose_ingest_vram_tier("local", llm_online=True, file_count=12)
        self.assertEqual(decision["tier"], "keep_llm_cuda")
        self.assertFalse(decision["evict_llm"])
        self.assertEqual(decision["provider_mode"], "cuda")
        # min(1600, int(2400 * 0.65)) == 1560 MB
        self.assertEqual(decision["gpu_mem_limit_mb"], 1560.0)

    def test_evict_for_hybrid_scales_cap_when_free_vram_high(self) -> None:
        from src.server_manager import choose_ingest_vram_tier

        with patch("src.server_manager.get_gpu_vram_info", return_value={"free_mb": 5000, "total_mb": 6144}):
            decision = choose_ingest_vram_tier("hybrid", llm_online=False, file_count=12)
        self.assertEqual(decision["tier"], "evict_for_hybrid")
        self.assertEqual(decision["provider_mode"], "cuda")
        self.assertEqual(decision["gpu_mem_limit_mb"], 2600.0)

    def test_encode_ram_aware_preserves_order_and_respects_token_budget(self) -> None:
        from src.indexer import _encode_ram_aware

        seen_batches: list[int] = []

        def _fake_embed(emb, chunk, batch_size):
            seen_batches.append(len(chunk))
            return [[float(len(t))] for t in chunk]

        texts = ["x" * 1500, "a" * 30, "b" * 30, "c" * 30, "d" * 30, "y" * 1400]
        with patch("src.indexer.embed_texts", side_effect=_fake_embed):
            vecs = _encode_ram_aware(
                embedder=object(),
                texts=texts,
                base_batch_size=8,
                use_cuda=True,
                cuda_batch_cap=16,
                cuda_token_budget=1000,
            )
        # Original input order preserved despite length-sorting
        self.assertEqual([v[0] for v in vecs], [float(len(t)) for t in texts])
        # First batch packs short chunks together; long chunks capped to small batches
        self.assertGreaterEqual(seen_batches[0], 4)
        self.assertLessEqual(seen_batches[-1], 2)

    def test_encode_with_fallback_halves_cuda_batch_before_cpu(self) -> None:
        from src.indexer import CorpusIndexer

        idx = CorpusIndexer.__new__(CorpusIndexer)
        idx.embed_model = "dmis-lab/UltraBERT-Embed-150M"
        idx._max_embed_chars = 1500
        idx._use_cuda = True
        idx.embedder = object()
        idx._gpu_mem_limit = 1600 * 1024 * 1024
        idx._provider_mode = "cuda"
        idx._last_oom_retries = 0

        caps_tried: list[int | None] = []

        def _fake_encode(emb, texts, bs, **kw):
            cap = kw.get("cuda_batch_cap")
            caps_tried.append(cap)
            if cap is not None and cap > 4:
                raise RuntimeError("BFC arena OOM")
            return [[0.5] for _ in texts]

        with patch("src.indexer._encode_ram_aware", side_effect=_fake_encode):
            out = idx._encode_with_fallback(["hello", "world"], base_batch_size=8)

        self.assertEqual(len(out), 2)
        self.assertTrue(idx._use_cuda)  # stayed on CUDA, NEVER fell back to CPU!
        self.assertEqual(caps_tried, [16, 8, 4])
        self.assertEqual(idx._last_oom_retries, 2)

    def test_release_embedder_drops_cuda_and_preserves_cpu_query_embedder(self) -> None:
        from src.indexer import _EMBEDDER_CACHE, release_embedder

        class _FakeEmb:
            def __init__(self, key, use_cuda: bool) -> None:
                self._litgraph_provider_key = key
                self._litgraph_use_cuda = use_cuda
                self._sess = object()
                self.closed = False

            def close(self) -> None:
                self.closed = True
                self._sess = None

        cpu_key = ("test-model", "cpu", None)
        gpu_key = ("test-model", "cuda", 1600 * 1024 * 1024)
        cpu_emb = _FakeEmb(cpu_key, False)
        gpu_emb = _FakeEmb(gpu_key, True)
        _EMBEDDER_CACHE[cpu_key] = (cpu_emb, False)
        _EMBEDDER_CACHE[gpu_key] = (gpu_emb, True)
        try:
            released = release_embedder(gpu_emb)
            self.assertEqual(released, 1)
            self.assertTrue(gpu_emb.closed)
            self.assertIsNone(gpu_emb._sess)
            self.assertNotIn(gpu_key, _EMBEDDER_CACHE)
            self.assertIn(cpu_key, _EMBEDDER_CACHE)
            self.assertFalse(cpu_emb.closed)
        finally:
            _EMBEDDER_CACHE.pop(cpu_key, None)
            _EMBEDDER_CACHE.pop(gpu_key, None)

    def test_warm_llm_falls_back_to_cpu_only_below_650mb(self) -> None:
        from src.server_manager import choose_ingest_vram_tier

        with patch("src.server_manager.get_gpu_vram_info", return_value={"free_mb": 500, "total_mb": 6144}):
            decision = choose_ingest_vram_tier("local", llm_online=True, file_count=2)
        self.assertEqual(decision["tier"], "keep_llm_cpu")
        self.assertEqual(decision["provider_mode"], "cpu")


if __name__ == "__main__":
    unittest.main()
