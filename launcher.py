"""Silent single-window, local-first, lazy-LLM orchestrator for LitGraph v3.0."""

from __future__ import annotations

import argparse
import json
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
from src.paths import LOGS_DIR, ROOT, ensure_dirs
from src.workspaces import get_workspace_paths
from src.server_manager import (
    disable_ecoqos_and_set_normal_priority,
    hidden_subprocess_kwargs,
    stop_llm_server,
    stop_scientific_hybrid_worker,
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


def _clear_stale_window_placement(profile_dir: Path) -> None:
    """Remove cached non-fullscreen window bounds so --start-fullscreen always wins."""
    prefs_path = profile_dir / "Default" / "Preferences"
    if not prefs_path.exists():
        return
    try:
        data = json.loads(prefs_path.read_text(encoding="utf-8"))
        changed = False
        browser_cfg = data.get("browser")
        if isinstance(browser_cfg, dict) and "window_placement" in browser_cfg:
            browser_cfg.pop("window_placement", None)
            changed = True
        if "window_placement" in data:
            data.pop("window_placement", None)
            changed = True
        if changed:
            prefs_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def _focus_litgraph_window(pid: int, timeout: float = 12.0) -> None:
    """On Windows, locate the newly spawned LitGraph window and bring it to foreground."""
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        SW_SHOW = 5
        deadline = time.time() + timeout

        while time.time() < deadline:
            matched: list[int] = []

            def _enum_cb(hwnd: int, _lparam: int) -> bool:
                if not user32.IsWindowVisible(hwnd):
                    return True
                win_pid = wintypes.DWORD(0)
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
                length = user32.GetWindowTextLengthW(hwnd)
                title = ""
                if length > 0:
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    title = buf.value
                if win_pid.value == pid or "LitGraph" in title:
                    matched.append(int(hwnd))
                    return False
                return True

            user32.EnumWindows(WNDENUMPROC(_enum_cb), 0)
            if matched:
                hwnd = matched[0]
                user32.ShowWindow(hwnd, SW_SHOW)
                user32.BringWindowToTop(hwnd)
                user32.SetForegroundWindow(hwnd)
                return
            time.sleep(0.15)
    except Exception:
        pass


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


_SINGLE_INSTANCE_MUTEX = "Local\\LitGraphSingleInstanceMutex"


def _acquire_single_instance_mutex() -> tuple[int | None, bool]:
    """Acquire a named Win32 mutex to prevent duplicate LitGraph launcher instances."""
    if sys.platform != "win32":
        return None, True
    try:
        import ctypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = k32.CreateMutexW(None, False, _SINGLE_INSTANCE_MUTEX)
        if not handle:
            return None, True
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            k32.CloseHandle(handle)
            return None, False
        return int(handle), True
    except Exception:
        return None, True


def _write_launcher_error(message: str) -> Path:
    err_path = LOGS_DIR / "launcher_error.log"
    try:
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with err_path.open("a", encoding="utf-8", errors="replace") as fh:
            fh.write(f"[{stamp}] {message.rstrip()}\n")
    except Exception:
        pass
    return err_path


def _show_error_dialog(title: str, message: str) -> None:
    if sys.platform != "win32" or os.getenv("LITGRAPH_HEADLESS") == "1":
        return
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, message, title, 0x10)  # MB_ICONERROR
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="LitGraph v3.0 offline launcher")
    parser.add_argument(
        "--ui",
        choices=["auto", "next"],
        default="auto",
        help="UI mode: FastAPI + Next.js static export.",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Start the backend without opening a desktop/browser window.",
    )
    args = parser.parse_args()

    ensure_dirs()
    mutex_handle, is_primary = _acquire_single_instance_mutex()
    if not is_primary:
        log_event("startup.duplicate_instance", "noop", mutex=_SINGLE_INSTANCE_MUTEX)
        return 0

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
        llm_idle_timeout_s=settings.llm_idle_timeout_s,
    )

    server_process: subprocess.Popen | None = None
    job_handle = _create_kill_on_close_job()
    win_kw = hidden_subprocess_kwargs()

    try:
        # 1. Ingest any uncached PDFs dropped directly into active workspace raw_pdfs/
        ws_paths = get_workspace_paths()
        existing_pdfs = sorted(ws_paths["raw_pdfs"].glob("*.pdf"))
        new_pdfs = [p for p in existing_pdfs if not (ws_paths["docling_cache"] / f"{p.stem}.json").exists()]
        if new_pdfs:
            with timed_span("startup.batch_ingest", count=len(new_pdfs)):
                subprocess.run(
                    [py, "-m", "src.ingest", "--pdfs", *[str(p) for p in new_pdfs], "--run-id", run_id],
                    cwd=str(ROOT),
                    **win_kw,
                )

        # 2. Launch FastAPI serving the Next.js static export
        frontend_index = ROOT / "frontend" / "out" / "index.html"
        if not frontend_index.exists():
            log_event(
                "startup.frontend_missing",
                "warn",
                path=str(frontend_index),
                message="frontend/out/index.html is missing; run `npm run build` in frontend/ to build the UI.",
            )
            print(
                f"[LitGraph] Warning: {frontend_index} not found. Run `npm run build` inside frontend/ first.",
                flush=True,
            )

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
        healthy = _wait_for_health(f"{app_url}/api/health", timeout=30)
        if not healthy:
            reason = f"FastAPI backend failed health check at {app_url}/api/health within 30s."
            err_log = _write_launcher_error(reason)
            log_event("startup.health_failed", "error", url=app_url, error_log=str(err_log))
            _show_error_dialog("LitGraph Startup Failed", f"{reason}\n\nDetails: {err_log}")
            return 1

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
                _clear_stale_window_placement(profile_dir)
                app_proc = subprocess.Popen(
                    [
                        str(browser),
                        f"--app={app_url}",
                        "--start-fullscreen",
                        "--start-maximized",
                        f"--user-data-dir={profile_dir}",
                        "--no-first-run",
                        "--no-default-browser-check",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                _assign_to_job(job_handle, app_proc)
                _focus_litgraph_window(app_proc.pid)
                app_proc.wait()
            else:
                webbrowser.open(app_url)
                server_process.wait()
    except KeyboardInterrupt:
        pass
    finally:
        has_job = job_handle is not None
        _kill_proc_tree(server_process, has_job=has_job)
        if not has_job:
            stop_hybrid_server()
            stop_scientific_hybrid_worker()
            stop_llm_server()
        _close_job(job_handle)
        if mutex_handle and sys.platform == "win32":
            try:
                import ctypes

                ctypes.WinDLL("kernel32", use_last_error=True).CloseHandle(mutex_handle)
            except Exception:
                pass
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        import traceback

        tb = traceback.format_exc()
        err_log = _write_launcher_error(tb)
        _show_error_dialog("LitGraph Unexpected Error", f"LitGraph encountered an error.\n\nDetails: {err_log}")
        raise SystemExit(1)
