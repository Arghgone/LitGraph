"""VRAM-safe warm lifecycle manager for OpenDataLoader HybridServer."""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

from src.config import get_settings
from src.paths import LOGS_DIR, ROOT, ensure_dirs
from src.telemetry import log_event, timed_span

STATE_FILE = LOGS_DIR / "hybrid_server.json"


def _enable_offline_hf_if_cached() -> bool:
    hf_home = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface"))
    hub_dir = hf_home / "hub"
    required = (
        "models--docling-project--docling-layout-heron",
        "models--docling-project--docling-models",
    )
    if all((hub_dir / r / "snapshots").exists() and any((hub_dir / r / "snapshots").iterdir()) for r in required):
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        return True
    return False


def _read_state() -> dict | None:
    if not STATE_FILE.exists():
        return None
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return None


def _write_state(data: dict) -> None:
    ensure_dirs()
    STATE_FILE.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _url_alive(url: str, timeout: float = 1.0) -> bool:
    parsed = urlparse(url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port
    if not port:
        return False
    try:
        with socket.create_connection((host, port), timeout=timeout):
            pass
    except OSError:
        return False
    for path in ("/health", "/"):
        try:
            with urllib.request.urlopen(f"{url.rstrip('/')}{path}", timeout=timeout) as resp:
                if resp.status < 500:
                    return True
        except Exception:
            continue
    return True


def is_hybrid_server_online() -> bool:
    state = _read_state()
    if not state or not state.get("url"):
        return False
    if _url_alive(state["url"]):
        return True
    STATE_FILE.unlink(missing_ok=True)
    return False


def touch_hybrid_server() -> None:
    """Refresh last_used timestamp so the idle timer resets after each batch."""
    state = _read_state()
    if state:
        state["last_used"] = time.time()
        _write_state(state)


def get_warm_hybrid_url(*, do_ocr: bool = False) -> str | None:
    """Return warm HybridServer URL if online and its OCR config matches."""
    state = _read_state()
    if not state or not state.get("url"):
        return None
    if bool(state.get("do_ocr", False)) != bool(do_ocr):
        return None
    if _url_alive(state["url"]):
        touch_hybrid_server()
        return str(state["url"])
    STATE_FILE.unlink(missing_ok=True)
    return None


def _hidden_win_kwargs() -> dict:
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {
        "creationflags": subprocess.CREATE_NO_WINDOW,
        "startupinfo": si,
    }


def stop_hybrid_server() -> bool:
    """Stop any managed warm HybridServer daemon and reclaim GPU VRAM."""
    state = _read_state()
    if not state:
        return False
    pid = state.get("pid")
    stopped = False
    with timed_span("hybrid_warm.stop", include_hw=True, pid=pid) as meta:
        if pid:
            if os.name == "nt":
                try:
                    res = subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(pid)],
                        capture_output=True,
                        text=True,
                        timeout=10,
                        **_hidden_win_kwargs(),
                    )
                    stopped = res.returncode == 0
                except subprocess.TimeoutExpired:
                    stopped = False
                    meta["timeout"] = True
            else:
                try:
                    os.kill(int(pid), 15)
                    stopped = True
                except OSError:
                    stopped = False
        STATE_FILE.unlink(missing_ok=True)
        time.sleep(1.0)
        meta["stopped"] = stopped
    return stopped


def start_hybrid_server(*, do_ocr: bool = False, idle_s: int | None = None, timeout: int = 90) -> str | None:
    """Ensure a warm HybridServer daemon matching do_ocr is online and return its URL."""
    existing = get_warm_hybrid_url(do_ocr=do_ocr)
    if existing:
        log_event("hybrid_warm.reuse", "ok", url=existing, do_ocr=do_ocr)
        return existing

    if _read_state():
        stop_hybrid_server()

    idle_timeout = idle_s if idle_s is not None else get_settings().hybrid_warm_idle_s
    cmd = [
        sys.executable,
        "-m",
        "src.hybrid_manager",
        "--serve",
        "--idle-s",
        str(idle_timeout),
    ]
    if do_ocr:
        cmd.append("--ocr")

    ensure_dirs()
    log_path = LOGS_DIR / "hybrid_server.log"
    win_kw = _hidden_win_kwargs()
    with timed_span("hybrid_warm.boot", include_hw=True, do_ocr=do_ocr, idle_s=idle_timeout) as meta:
        with open(log_path, "ab") as log_f:
            proc = subprocess.Popen(
                cmd,
                cwd=str(ROOT),
                stdout=log_f,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                **win_kw,
            )
        t0 = time.time()
        while time.time() - t0 < timeout:
            if proc.poll() is not None:
                meta["error"] = f"daemon_exited_rc_{proc.returncode}"
                return None
            state = _read_state()
            if state and state.get("url") and _url_alive(state["url"]):
                meta["url"] = state["url"]
                meta["pid"] = state.get("pid", proc.pid)
                return str(state["url"])
            time.sleep(0.5)

        meta["error"] = "timeout"
        stop_hybrid_server()
        return None


def _serve_daemon(*, do_ocr: bool, idle_s: int) -> int:
    ensure_dirs()
    offline_cached = _enable_offline_hf_if_cached()
    import opendataloader_pdf

    if not hasattr(opendataloader_pdf, "HybridServer"):
        return 2

    server_args = ["--device", "auto", "--force-ocr" if do_ocr else "--no-ocr"]
    server_obj = opendataloader_pdf.HybridServer(args=server_args)
    try:
        server = server_obj.__enter__()
        url = str(getattr(server, "url", ""))
        now = time.time()
        _write_state(
            {
                "pid": os.getpid(),
                "url": url,
                "do_ocr": do_ocr,
                "offline_hf": offline_cached,
                "started_at": now,
                "last_used": now,
                "idle_s": idle_s,
            }
        )
        log_event("hybrid_warm.daemon_ready", "ok", url=url, do_ocr=do_ocr, idle_s=idle_s)

        while True:
            time.sleep(2.0)
            state = _read_state()
            if not state or state.get("pid") != os.getpid():
                break
            last_used = float(state.get("last_used") or now)
            if time.time() - last_used >= idle_s:
                log_event("hybrid_warm.idle_shutdown", "ok", idle_s=idle_s)
                break
        return 0
    finally:
        try:
            server_obj.__exit__(None, None, None)
        except Exception:
            pass
        state = _read_state()
        if state and state.get("pid") == os.getpid():
            STATE_FILE.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="LitGraph Warm HybridServer Manager")
    parser.add_argument("--serve", action="store_true", help="Run as managed HybridServer daemon")
    parser.add_argument("--start", action="store_true", help="Start warm HybridServer in background")
    parser.add_argument("--stop", action="store_true", help="Stop warm HybridServer")
    parser.add_argument("--status", action="store_true", help="Show warm HybridServer status")
    parser.add_argument("--ocr", action="store_true", help="Enable forced OCR")
    parser.add_argument("--idle-s", type=int, default=None, help="Idle shutdown timeout in seconds")
    args = parser.parse_args()

    if args.serve:
        idle = args.idle_s if args.idle_s is not None else get_settings().hybrid_warm_idle_s
        return _serve_daemon(do_ocr=args.ocr, idle_s=idle)
    if args.start:
        url = start_hybrid_server(do_ocr=args.ocr, idle_s=args.idle_s)
        print(f"Warm HybridServer URL: {url}" if url else "Failed to start HybridServer.")
        return 0 if url else 1
    if args.stop:
        ok = stop_hybrid_server()
        print("Stopped warm HybridServer." if ok else "No warm HybridServer running.")
        return 0
    if args.status:
        state = _read_state()
        online = is_hybrid_server_online()
        print(json.dumps({"online": online, "state": state}, indent=2))
        return 0
    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
