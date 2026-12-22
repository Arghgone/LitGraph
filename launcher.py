"""Silent single-window, local-first, lazy-LLM orchestrator for LitGraph v3.0."""

from __future__ import annotations

import argparse
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import webbrowser
from pathlib import Path

from src.config import get_settings
from src.hybrid_manager import stop_hybrid_server
from src.paths import DOCLING_CACHE, RAW_PDFS, ROOT, ensure_dirs
from src.server_manager import stop_llm_server
from src.telemetry import log_event, new_run_id, set_run_id, timed_span


def _venv_python() -> str:
    if os.name == "nt":
        candidate = ROOT / ".venv" / "Scripts" / "python.exe"
    else:
        candidate = ROOT / ".venv" / "bin" / "python"
    return str(candidate.resolve()) if candidate.exists() else sys.executable


def _port_open(port: int, host: str = "127.0.0.1") -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        return sock.connect_ex((host, port)) == 0


def _wait_for_port(port: int, host: str = "127.0.0.1", timeout: int = 25) -> bool:
    start = time.time()
    while time.time() - start < timeout:
        if _port_open(port, host):
            return True
        time.sleep(0.5)
    return False


def _wait_for_health(url: str, timeout: int = 30) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.35)
    return False


def _find_app_browser() -> Path | None:
    """Locate Edge or Chrome so we can launch a single borderless desktop window."""
    candidates: list[str] = []
    if os.name == "nt":
        for env_var in ("PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"):
            base = os.environ.get(env_var)
            if base:
                candidates.append(str(Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"))
                candidates.append(str(Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe"))
    for name in ("msedge", "google-chrome", "chromium", "chrome"):
        found = shutil.which(name)
        if found:
            candidates.append(found)
    for c in candidates:
        p = Path(c)
        if p.exists():
            return p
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


def _kill_proc_tree(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        try:
            proc.wait(timeout=3)
            return
        except subprocess.TimeoutExpired:
            pass
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                **_hidden_win_kwargs(),
            )
        else:
            proc.kill()
            proc.wait(timeout=5)
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="LitGraph v3.0 offline launcher")
    parser.add_argument(
        "--ui",
        choices=["auto", "next", "streamlit"],
        default="auto",
        help="UI mode: auto (FastAPI + Next.js static export if built, else Streamlit), next, or streamlit.",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Start the backend without opening a desktop/browser window.",
    )
    args = parser.parse_args()

    ensure_dirs()
    run_id = new_run_id("startup")
    set_run_id(run_id)
    settings = get_settings()
    py = _venv_python()
    t_boot = time.perf_counter()

    log_event(
        "startup.begin",
        "ok",
        include_hw=True,
        profile=settings.profile,
        parser_mode=settings.parser_mode,
        use_neo4j=settings.use_neo4j,
        llm_idle_timeout_s=settings.llm_idle_timeout_s,
    )

    neo4j_process: subprocess.Popen | None = None
    server_process: subprocess.Popen | None = None
    win_kw = _hidden_win_kwargs()

    try:
        # 1. Optional Neo4j (only when explicitly enabled via USE_NEO4J=true)
        if settings.use_neo4j and settings.neo4j_bin and not _port_open(7687):
            with timed_span("startup.neo4j_boot"):
                neo4j_process = subprocess.Popen(
                    [str(settings.neo4j_bin), "console"],
                    cwd=str(ROOT),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    **win_kw,
                )
                _wait_for_port(7687, timeout=25)

        # 2. Ingest any uncached PDFs dropped directly into data/raw_pdfs/
        existing_pdfs = sorted(RAW_PDFS.glob("*.pdf"))
        new_pdfs = [p for p in existing_pdfs if not (DOCLING_CACHE / f"{p.stem}.json").exists()]
        if new_pdfs:
            with timed_span("startup.batch_ingest", count=len(new_pdfs)):
                subprocess.run(
                    [py, "-m", "src.ingest", "--pdfs", *[str(p) for p in new_pdfs], "--run-id", run_id],
                    cwd=str(ROOT),
                    **win_kw,
                )

        # 3. Choose UI mode (Next.js static export served by FastAPI is default)
        frontend_index = ROOT / "frontend" / "out" / "index.html"
        use_next = args.ui == "next" or (args.ui == "auto" and frontend_index.exists())

        if use_next:
            app_url = "http://127.0.0.1:8000"
            server_process = subprocess.Popen(
                [py, "-m", "uvicorn", "api.server:app", "--host", "127.0.0.1", "--port", "8000"],
                cwd=str(ROOT),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                **win_kw,
            )
            _wait_for_health(f"{app_url}/api/health", timeout=30)

            log_event(
                "startup.ready",
                "ok",
                ui="next",
                url=app_url,
                elapsed_ms=round((time.perf_counter() - t_boot) * 1000, 1),
            )

            if args.no_browser:
                server_process.wait()
            else:
                browser = _find_app_browser()
                if browser is not None:
                    local_app_data = os.environ.get("LOCALAPPDATA") or str(Path.home() / ".litgraph")
                    profile_dir = Path(local_app_data) / "LitGraph" / "app_profile"
                    profile_dir.mkdir(parents=True, exist_ok=True)
                    app_proc = subprocess.Popen(
                        [
                            str(browser),
                            f"--app={app_url}",
                            "--window-size=1320,840",
                            f"--user-data-dir={profile_dir}",
                            "--no-first-run",
                            "--no-default-browser-check",
                        ],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        **win_kw,
                    )
                    app_proc.wait()
                else:
                    webbrowser.open(app_url)
                    server_process.wait()
        else:
            subprocess.run([py, "-m", "streamlit", "run", "ui/app.py"], cwd=str(ROOT), **win_kw)
    except KeyboardInterrupt:
        pass
    finally:
        _kill_proc_tree(server_process)
        stop_hybrid_server()
        stop_llm_server()
        _kill_proc_tree(neo4j_process)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
