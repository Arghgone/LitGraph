import socket
import subprocess
import time
from pathlib import Path

SERVER_BAT = Path("models/start_server.bat")
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 1234

def is_server_online(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> bool:
    """Check if the LLM inference server port is actively listening."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        return sock.connect_ex((host, port)) == 0

def wait_for_server(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, timeout: int = 30) -> bool:
    """Poll the LLM port until it responds or times out."""
    start = time.time()
    while time.time() - start < timeout:
        if is_server_online(host, port):
            return True
        time.sleep(1)
    return False

def stop_llm_server() -> None:
    """Evict the LLM from VRAM by terminating the llama-server process tree."""
    subprocess.run(
        ["taskkill", "/F", "/IM", "llama-server.exe", "/T"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL
    )
    # Allow the Windows WDDM driver time to fully reclaim the VRAM pool
    time.sleep(2)

def start_llm_server(timeout: int = 30) -> bool:
    """Load the LLM into VRAM and verify connectivity."""
    if is_server_online():
        return True
    if not SERVER_BAT.exists():
        return False
    subprocess.Popen(
        [str(SERVER_BAT.resolve())],
        cwd=str(SERVER_BAT.parent.resolve()),
        creationflags=subprocess.CREATE_NEW_CONSOLE
    )
    return wait_for_server(timeout=timeout)