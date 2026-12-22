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
from src.server_manager import (
    disable_ecoqos_and_set_normal_priority,
    hidden_subprocess_kwargs,
    stop_llm_server,
)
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


def _create_kill_on_close_job() -> int | None:
    """Create a Win32 Job Object configured to kill assigned child trees when closed."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None

        class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
        JobObjectExtendedLimitInformation = 9

        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = kernel32.SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            ctypes.byref(info),
            ctypes.sizeof(info),
        )
        if not ok:
            kernel32.CloseHandle(job)
            return None
        return int(job)
    except Exception:
        return None


def _assign_to_job(job_handle: int | None, proc: subprocess.Popen | None) -> None:
    if not job_handle or proc is None or os.name != "nt":
        return
    try:
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        h_proc = int(getattr(proc, "_handle", 0))
        if h_proc:
            kernel32.AssignProcessToJobObject(job_handle, h_proc)
    except Exception:
        pass


def _close_job(job_handle: int | None) -> None:
    if not job_handle or os.name != "nt":
        return
    try:
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CloseHandle(job_handle)
    except Exception:
        pass


def _kill_proc_tree(proc: subprocess.Popen | None, *, has_job: bool = False) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        try:
            proc.wait(timeout=3)
            return
        except subprocess.TimeoutExpired:
            pass
        if has_job or os.name != "nt":
            proc.kill()
            proc.wait(timeout=5)
        else:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                **hidden_subprocess_kwargs(),
            )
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
    sched_self = disable_ecoqos_and_set_normal_priority()
    log_event("startup.scheduling", "ok" if sched_self.get("ecoqos_disabled") or sched_self.get("priority_set") else "noop", **sched_self)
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
    job_handle = _create_kill_on_close_job()
    win_kw = hidden_subprocess_kwargs()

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
                _assign_to_job(job_handle, neo4j_process)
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
            _assign_to_job(job_handle, server_process)
            disable_ecoqos_and_set_normal_priority(handle=int(getattr(server_process, "_handle", 0)) or None)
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
                    _assign_to_job(job_handle, app_proc)
                    app_proc.wait()
                else:
                    webbrowser.open(app_url)
                    server_process.wait()
        else:
            subprocess.run([py, "-m", "streamlit", "run", "ui/app.py"], cwd=str(ROOT), **win_kw)
    except KeyboardInterrupt:
        pass
    finally:
        has_job = job_handle is not None
        _kill_proc_tree(server_process, has_job=has_job)
        if not has_job:
            stop_hybrid_server()
            stop_llm_server()
        _kill_proc_tree(neo4j_process, has_job=has_job)
        _close_job(job_handle)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
