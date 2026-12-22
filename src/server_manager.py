"""Profile-aware lifecycle controller for local llama-server with telemetry."""

from __future__ import annotations

import os
import socket
import subprocess
import time
import urllib.error
import urllib.request
from functools import lru_cache

from src.config import MODELS_DIR, get_settings
from src.paths import LOGS_DIR, ensure_dirs
from src.telemetry import log_event, timed_span

SERVER_BAT = MODELS_DIR / "start_server.bat"
LLAMA_LOG = LOGS_DIR / "llama_server.log"


def hidden_subprocess_kwargs() -> dict:
    """Return Windows subprocess kwargs that suppress console window creation."""
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {
        "creationflags": subprocess.CREATE_NO_WINDOW,
        "startupinfo": si,
    }


_hidden_win_kwargs = hidden_subprocess_kwargs


@lru_cache(maxsize=4)
def _server_help_text(binary: str) -> str:
    try:
        proc = subprocess.run(
            [binary, "--help"],
            capture_output=True,
            text=True,
            timeout=10,
            **hidden_subprocess_kwargs(),
        )
        return (proc.stdout or "") + "\n" + (proc.stderr or "")
    except Exception:
        return ""


def _build_llama_cmd() -> list[str] | None:
    s = get_settings()
    if not s.llama_server_bin or not s.llm_model_path:
        return None

    binary = str(s.llama_server_bin.resolve())
    help_text = _server_help_text(binary)
    ngl = s.llm_n_gpu_layers
    threads = s.llm_threads
    if s.hardware_profile == "cpu_8gb":
        threads = min(threads, min(6, max(2, (os.cpu_count() or 4) // 2)))

    cmd = [
        binary,
        "-m", str(s.llm_model_path.resolve()),
        "--host", s.llm_host,
        "--port", str(s.llm_port),
        "-c", str(s.llm_ctx_size),
        "-ngl", str(ngl),
        "-t", str(threads),
        "-np", "1",
        "-b", "512",
        "-ub", "256",
    ]

    if ngl > 0 and s.llm_flash_attn:
        if "--flash-attn [on|off|auto]" in help_text or "flash-attn [on" in help_text:
            cmd.extend(["-fa", "on"])
        elif "-fa" in help_text or "--flash-attn" in help_text:
            cmd.append("-fa")
        if "--cache-type-k" in help_text or "-ctk" in help_text:
            cmd.extend(["-ctk", "q8_0", "-ctv", "q8_0"])

    if s.disable_thinking and "--reasoning-budget" in help_text:
        cmd.extend(["--reasoning-budget", "0"])

    if "--cache-reuse" in help_text:
        cmd.extend(["--cache-reuse", "256"])

    return cmd


def is_server_online(host: str | None = None, port: int | None = None) -> bool:
    """Return True when llama-server is listening AND ready to serve requests."""
    s = get_settings()
    h = host or s.llm_host
    p = port or s.llm_port

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        if sock.connect_ex((h, p)) != 0:
            return False

    for path in ("/health", "/v1/models"):
        try:
            with urllib.request.urlopen(f"http://{h}:{p}{path}", timeout=2) as resp:
                if resp.status == 200:
                    return True
        except urllib.error.HTTPError as exc:
            if exc.code == 503:
                return False
        except Exception:
            continue
    return True


def wait_for_server(
    host: str | None = None,
    port: int | None = None,
    timeout: int = 45,
) -> bool:
    """Poll llama-server until healthy or timeout expires."""
    start = time.time()
    polls = 0
    while time.time() - start < timeout:
        polls += 1
        if is_server_online(host, port):
            log_event("llm.wait_ready", "ready", polls=polls, elapsed_ms=round((time.time() - start) * 1000, 1))
            return True
        time.sleep(1)
    log_event("llm.wait_ready", "timeout", polls=polls, timeout_s=timeout, status="error")
    return False


def stop_llm_server() -> None:
    """Terminate llama-server and allow GPU/host memory to reclaim."""
    with timed_span("llm.stop", include_hw=True) as meta:
        if os.name == "nt":
            try:
                res = subprocess.run(
                    ["taskkill", "/F", "/IM", "llama-server.exe", "/T"],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    **hidden_subprocess_kwargs(),
                )
                meta["taskkill_rc"] = res.returncode
                meta["taskkill_msg"] = ((res.stdout or "") + " " + (res.stderr or "")).strip()[:200]
            except subprocess.TimeoutExpired:
                meta["taskkill_rc"] = -1
                meta["taskkill_msg"] = "taskkill timed out after 10s"
        else:
            try:
                res = subprocess.run(["pkill", "-f", "llama-server"], capture_output=True, text=True, timeout=10)
                meta["pkill_rc"] = res.returncode
            except subprocess.TimeoutExpired:
                meta["pkill_rc"] = -1
        time.sleep(2)


def start_llm_server(timeout: int = 45) -> bool:
    """Boot llama-server silently using the active hardware profile (or fallback .bat)."""
    if is_server_online():
        log_event("llm.start", "already_online")
        return True

    ensure_dirs()
    cmd = _build_llama_cmd()
    win_kw = hidden_subprocess_kwargs()

    with timed_span("llm.start", include_hw=True, cmd=" ".join(cmd) if cmd else str(SERVER_BAT)) as meta:
        if cmd is not None:
            with open(LLAMA_LOG, "ab") as log_f:
                subprocess.Popen(
                    cmd,
                    cwd=str(MODELS_DIR.resolve()),
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    shell=False,
                    **win_kw,
                )
            ok = wait_for_server(timeout=timeout)
            meta["online"] = ok
            return ok

        if SERVER_BAT.exists():
            with open(LLAMA_LOG, "ab") as log_f:
                subprocess.Popen(
                    [str(SERVER_BAT.resolve())],
                    cwd=str(SERVER_BAT.parent.resolve()),
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    shell=False,
                    **win_kw,
                )
            ok = wait_for_server(timeout=timeout)
            meta["online"] = ok
            meta["used_bat"] = True
            return ok

        meta["online"] = False
        meta["reason"] = "no_binary_or_bat"
        return False


def evict_for_ingestion(*, force: bool | None = None) -> bool:
    """Unload LLM when VRAM swap is enabled (or explicitly forced)."""
    should_swap = get_settings().vram_swap if force is None else force
    if not should_swap:
        log_event("llm.evict", "skipped", reason="vram_swap_disabled")
        return False
    stop_llm_server()
    return True


def resume_after_ingestion(timeout: int = 45) -> bool:
    """Reload LLM after GPU ingestion; no-op if already online."""
    if is_server_online():
        log_event("llm.resume", "already_online")
        return True
    return start_llm_server(timeout=timeout)
