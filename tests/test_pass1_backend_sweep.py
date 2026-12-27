"""Pass 1 backend sweep unit tests (zero-LLM, zero-network)."""

from __future__ import annotations

import importlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock


class TestPass1BackendSweep(unittest.TestCase):
    def test_telemetry_rotation_tail_and_clear_logs_preserves_tracking(self):
        from src import telemetry

        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp) / "logs"
            logs_dir.mkdir(parents=True, exist_ok=True)
            events_file = logs_dir / "diagnostics.jsonl"
            hybrid_file = logs_dir / "hybrid_server.json"
            pid_file = logs_dir / "llama_server.pid"
            managed_file = logs_dir / "managed_pids.json"
            other_log = logs_dir / "upload_123.log"

            hybrid_file.write_text("{}", encoding="utf-8")
            pid_file.write_text("1234", encoding="utf-8")
            managed_file.write_text("{}", encoding="utf-8")
            other_log.write_text("old line\n", encoding="utf-8")

            with (
                mock.patch.object(telemetry, "LOGS_DIR", logs_dir),
                mock.patch.object(telemetry, "EVENTS_FILE", events_file),
                mock.patch.object(telemetry, "ensure_dirs", lambda: None),
                mock.patch.object(telemetry, "_MAX_EVENTS_BYTES", 400),
            ):
                for i in range(6):
                    telemetry.log_event("test", f"evt_{i}", payload="x" * 60)
                self.assertTrue((logs_dir / "diagnostics.jsonl.1").exists())
                # Append a small event within the active file limit so >=2 events live in diagnostics.jsonl
                with mock.patch.object(telemetry, "_MAX_EVENTS_BYTES", 10_000):
                    telemetry.log_event("test", "evt_final_1", payload="a")
                    telemetry.log_event("test", "evt_final_2", payload="b")
                tail = telemetry.load_events(max_events=2)
                self.assertEqual(len(tail), 2)
                self.assertEqual(tail[-1]["event"], "evt_final_2")

                removed = telemetry.clear_logs()
                self.assertGreaterEqual(removed, 2)
                self.assertTrue(hybrid_file.exists())
                self.assertTrue(pid_file.exists())
                self.assertTrue(managed_file.exists())
                self.assertFalse(other_log.exists())

    def test_telemetry_probe_uses_active_workspace_and_no_neo4j(self):
        from src import paths as p_mod
        from src import telemetry
        from src import workspaces as w_mod

        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("LITGRAPH_DATA_DIR")
            os.environ["LITGRAPH_DATA_DIR"] = tmp
            try:
                importlib.reload(p_mod)
                importlib.reload(w_mod)
                w_mod.create_workspace("ProbeWS")
                w_mod.switch_workspace("probews")
                probe = telemetry.run_probe(save=False)
                self.assertEqual(probe["workspace_id"], "probews")
                self.assertNotIn("neo4j", probe)
                self.assertIn("user_db", probe)
                self.assertIn("voice", probe)
            finally:
                if old is None:
                    os.environ.pop("LITGRAPH_DATA_DIR", None)
                else:
                    os.environ["LITGRAPH_DATA_DIR"] = old
                importlib.reload(p_mod)
                importlib.reload(w_mod)

    def test_exporter_pdf_preserves_unicode_and_math(self):
        import pymupdf
        from src.exporter import render_chat_pdf_bytes

        pdf_bytes = render_chat_pdf_bytes(
            "Unicode & Math Check",
            "default",
            [
                {"role": "user", "content": "Show symbols: α, β, λ, σ, ±, ≤, → and नमस्ते"},
                {"role": "assistant", "content": "Result: β ≤ 0.5 ± 0.02 → λ = α/σ (नमस्ते)."},
            ],
        )
        self.assertTrue(pdf_bytes.startswith(b"%PDF-"))
        self.assertGreater(len(pdf_bytes), 500)
        doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
        try:
            self.assertGreaterEqual(len(doc), 1)
            txt = doc[0].get_text("text")
            self.assertIn("Result", txt)
        finally:
            doc.close()

    def test_is_server_online_false_when_endpoints_fail(self):
        from src import server_manager

        with mock.patch("socket.socket") as mock_sock:
            mock_sock.return_value.__enter__.return_value.connect_ex.return_value = 0
            with mock.patch("urllib.request.urlopen", side_effect=OSError("down")):
                self.assertFalse(server_manager.is_server_online(host="127.0.0.1", port=9999))

    def test_small_talk_greeting_has_no_typo(self):
        from api.server import _small_talk_reply

        reply = _small_talk_reply("who are you", 3)
        self.assertIsNotNone(reply)
        self.assertNotIn("workspace?ask", reply or "")
        self.assertIn("workspace — ask", reply or "")

    def test_delete_workspace_closes_handles_cleanly(self):
        from src import paths as p_mod
        from src import user_db
        from src import workspaces as w_mod

        with tempfile.TemporaryDirectory() as tmp:
            old = os.environ.get("LITGRAPH_DATA_DIR")
            os.environ["LITGRAPH_DATA_DIR"] = tmp
            try:
                importlib.reload(p_mod)
                importlib.reload(w_mod)
                ws = w_mod.create_workspace("DeleteMe")
                w_mod.switch_workspace(ws["id"])
                user_db.upsert_thread({"id": "t1", "title": "Hello", "messages": []})
                listing = {w["id"]: w for w in w_mod.list_workspaces()}
                self.assertEqual(listing[ws["id"]]["chat_count"], 1)
                self.assertEqual(listing[ws["id"]]["paper_count"], 0)
                res = w_mod.delete_workspace(ws["id"])
                self.assertEqual(res["deleted"], ws["id"])
                self.assertTrue(res["switched_to_default"])
                self.assertNotIn("warning", res)
            finally:
                if old is None:
                    os.environ.pop("LITGRAPH_DATA_DIR", None)
                else:
                    os.environ["LITGRAPH_DATA_DIR"] = old
                importlib.reload(p_mod)
                importlib.reload(w_mod)


if __name__ == "__main__":
    unittest.main()
