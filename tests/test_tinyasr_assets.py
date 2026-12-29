from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from src.voice_engine import TINYASR_ENGINE, is_tinyasr_available, tinyasr_assets_dir


class TestTinyAsrAssets(unittest.TestCase):
    def test_is_tinyasr_available_true_with_staged_files_and_false_when_empty(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LITGRAPH_TINYASR_MODEL_DIR", None)
            d = tinyasr_assets_dir()
            self.assertEqual(d.resolve(), (Path(__file__).resolve().parents[1] / "models" / "tinyasr").resolve())
            self.assertTrue(is_tinyasr_available())

        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LITGRAPH_TINYASR_MODEL_DIR": tmp}, clear=False):
                self.assertFalse(is_tinyasr_available())

    def test_tinyasr_asset_route_allowlist_and_status(self) -> None:
        import api.server as server

        with TestClient(server.app) as client:
            status_resp = client.get("/api/voice/status")
            self.assertEqual(status_resp.status_code, 200)
            payload = status_resp.json()
            self.assertIn("tinyasr_available", payload)
            self.assertTrue(payload["tinyasr_available"])
            self.assertEqual(payload.get("tinyasr_engine"), TINYASR_ENGINE)

            wasm_resp = client.get("/api/voice/tinyasr/tinyasr.wasm")
            self.assertEqual(wasm_resp.status_code, 200)
            self.assertTrue(wasm_resp.headers.get("content-type", "").startswith("application/wasm"))
            self.assertGreater(len(wasm_resp.content), 100000)

            for bad in ("..%2F..%2Fserver.py", "..%5C..%5Capi%5Cserver.py", "unknown.bin", "secrets.txt"):
                r = client.get(f"/api/voice/tinyasr/{bad}")
                self.assertEqual(r.status_code, 404, f"Expected 404 for {bad}, got {r.status_code}")


if __name__ == "__main__":
    unittest.main()
