"""Profile-aware lifecycle controller for local llama-server."""

from __future__ import annotations

import os
import socket
import subprocess
import time
import urllib.error
import urllib.request
from functools import lru_cache
from pathlib import Path

from src.config import MODELS_DIR, get_settings

SERVER_BAT = MODELS_DIR / "start_server.bat"


@lru_cache(maxsize=4)
def _server_help_text(binary: str) -> str:
    try:
        proc = subprocess.run(
            [binary, "--help"],
            capture_output=True,
            text=True,
            timeout=5,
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

    cmd = [
        binary,
        "-m", str(s.llm_model_path.resolve()),
        "--host", s.llm_host,
        "--port", str(s.llm_port),
        "-c", str(s.llm_ctx_size),
        "-ngl", str(s.llm_n_gpu_layers),
        "-t", str(s.llm_threads),
    ]

    if s.llm_flash_attn:
        if "--flash-attn [on|off|auto]" in help_text or "flash-attn [on" in help_text:
            cmd.extend(["-fa", "on"])
        elif "-fa" in help_text or "--flash-attn" in help_text:
            cmd.append("-fa")

    if s.disable_thinking and "--reasoning-budget" in help_text:
        cmd.extend(["--reasoning-budget", "0"])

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

    # Verify model weights finished loading (llama-server returns 503 while loading)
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
    while time.time() - start < timeout:
        if is_server_online(host, port):
            return True
        time.sleep(1)
    return False


def stop_llm_server() -> None:
    """Terminate llama-server and allow GPU/host memory to reclaim."""
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/IM", "llama-server.exe", "/T"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        subprocess.run(
            ["pkill", "-f", "llama-server"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    time.sleep(2)


def start_llm_server(timeout: int = 45) -> bool:
    """Boot llama-server using the active hardware profile (or fallback .bat)."""
    if is_server_online():
        return True

    cmd = _build_llama_cmd()
    creationflags = subprocess.CREATE_NEW_CONSOLE if os.name == "nt" else 0

    if cmd is not None:
        subprocess.Popen(
            cmd,
            cwd=str(MODELS_DIR.resolve()),
            creationflags=creationflags,
        )
        return wait_for_server(timeout=timeout)

    if SERVER_BAT.exists():
        subprocess.Popen(
            [str(SERVER_BAT.resolve())],
            cwd=str(SERVER_BAT.parent.resolve()),
            creationflags=creationflags,
        )
        return wait_for_server(timeout=timeout)

    return False


def evict_for_ingestion() -> bool:
    """Unload LLM only when running on a VRAM-constrained GPU profile."""
    if not get_settings().vram_swap:
        return False
    stop_llm_server()
    return True


def resume_after_ingestion(timeout: int = 45) -> bool:
    """Reload LLM after GPU ingestion; no-op if already online on CPU profile."""
    if is_server_online():
        return True
    return start_llm_server(timeout=timeout)
