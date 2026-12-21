"""Zero-touch hardware-aware orchestrator for LitGraph (instrumented)."""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time

from src.config import get_settings
from src.hybrid_manager import stop_hybrid_server
from src.paths import DOCLING_CACHE, RAW_PDFS, ROOT, ensure_dirs
from src.server_manager import start_llm_server, stop_llm_server
from src.telemetry import log_event, new_run_id, set_run_id, timed_span


def _venv_python() -> str:
    if os.name == "nt":
        candidate = ROOT / ".venv" / "Scripts" / "python.exe"
    else:
        candidate = ROOT / ".venv" / "bin" / "python"
    return str(candidate.resolve()) if candidate.exists() else sys.executable


def _wait_for_port(port: int, host: str = "127.0.0.1", timeout: int = 25) -> bool:
    start = time.time()
    while time.time() - start < timeout:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(1)
            if sock.connect_ex((host, port)) == 0:
                return True
        time.sleep(1)
    return False


def _port_open(port: int, host: str = "127.0.0.1") -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        return sock.connect_ex((host, port)) == 0


def main() -> int:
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
        vram_swap=settings.vram_swap,
        neo4j_uri=settings.neo4j_uri or "(unset)",
        neo4j_bin=str(settings.neo4j_bin) if settings.neo4j_bin else None,
    )

    print("=== LitGraph Autonomous Offline Pipeline ===")
    print(f"Run ID : {run_id}")
    print(
        f"Profile: {settings.profile.upper()} "
        f"(GPU={settings.has_gpu}, VRAM={settings.vram_mb} MB) | "
        f"Parser: {settings.parser_mode} | VRAM Swap: {settings.vram_swap}"
    )

    # 1. Graph Store / Optional Neo4j Boot
    neo4j_process = None
    print("\n[1/4] Checking Graph Store...")
    with timed_span("startup.neo4j_check") as n_meta:
        if not settings.neo4j_uri:
            print("--> NEO4J_URI unset. Using built-in local offline tri-index store.")
            n_meta["result"] = "unset_local"
        elif _port_open(7687):
            print("--> Neo4j is already online on port 7687.")
            n_meta["result"] = "already_online"
        elif settings.neo4j_bin and settings.neo4j_bin.exists():
            print(f"--> Starting Neo4j ({settings.neo4j_bin})...")
            creationflags = subprocess.CREATE_NEW_CONSOLE if os.name == "nt" else 0
            neo4j_process = subprocess.Popen(
                [str(settings.neo4j_bin), "console"],
                creationflags=creationflags,
            )
            if _wait_for_port(7687, timeout=25):
                print("--> Neo4j is online on port 7687.")
                n_meta["result"] = "started"
            else:
                print("--> Neo4j start timed out. Falling back to local offline store.")
                n_meta["result"] = "timeout_fallback_local"
        else:
            print("--> Local Neo4j binary not found (set NEO4J_BAT in .env or add to PATH). Falling back to local store.")
            n_meta["result"] = "binary_not_found_fallback_local"

    # 2. Batched Ingestion & Graph Synchronization
    print("\n[2/4] Verifying Document Ingestion & Graph Sync...")
    new_pdfs = sorted(
        p for p in RAW_PDFS.glob("*.pdf") if not (DOCLING_CACHE / f"{p.stem}.json").exists()
    )
    if new_pdfs:
        names = ", ".join(p.name for p in new_pdfs)
        print(f"--> Batch-parsing {len(new_pdfs)} new PDF(s) in one JVM pass: {names}")
        with timed_span("startup.batch_ingest", count=len(new_pdfs), files=names) as i_meta:
            proc = subprocess.run(
                [py, "-m", "src.ingest", "--pdfs", *[str(p) for p in new_pdfs], "--run-id", run_id],
                cwd=str(ROOT),
            )
            i_meta["returncode"] = proc.returncode
            if proc.returncode != 0:
                print("--> Warning: Batch ingestion returned non-zero status; continuing startup.")
    else:
        print("--> All PDFs in data/raw_pdfs are already parsed in cache.")

    with timed_span("startup.sync_cache") as sc_meta:
        sync_code = (
            "from src.indexer import Neo4jIndexer; "
            "idx = Neo4jIndexer(); "
            "n = idx.sync_cache(force=False); "
            "idx.close(); "
            "print(f'--> Synced {n} unindexed paper(s) into {idx.backend.name} store.')"
        )
        proc = subprocess.run([py, "-c", sync_code], cwd=str(ROOT))
        sc_meta["returncode"] = proc.returncode

    # 3. Boot Local LLM Inference Server
    print("\n[3/4] Booting Offline LLM Inference Server...")
    if settings.llm_model_path:
        print(
            f"--> Model: {settings.llm_model_path.name} "
            f"(ngl={settings.llm_n_gpu_layers}, ctx={settings.llm_ctx_size})"
        )
    if start_llm_server(timeout=45):
        print(f"--> LLM server ready at {settings.llm_base_url}")
    else:
        print("--> Warning: LLM server did not come online. Verify llama-server and a .gguf model exist in models/.")

    log_event(
        "startup.ready",
        "ok",
        include_hw=True,
        elapsed_ms=round((time.perf_counter() - t_boot) * 1000, 1),
    )

    # 4. Launch Streamlit Dashboard
    print("\n[4/4] Launching LitGraph Dashboard (http://localhost:8501)...")
    try:
        subprocess.run([py, "-m", "streamlit", "run", "ui/app.py"], cwd=str(ROOT))
    except KeyboardInterrupt:
        pass
    finally:
        print("\nShutting down LitGraph background services...")
        stop_hybrid_server()
        stop_llm_server()
        if neo4j_process is not None:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(neo4j_process.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                neo4j_process.terminate()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
