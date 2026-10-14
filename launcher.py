import subprocess
import time
import socket
from pathlib import Path

from src.server_manager import start_llm_server, stop_llm_server

print("=== LitGraph Autonomous Pipeline ===")

VENV_PYTHON = str(Path(".venv/Scripts/python.exe").resolve())
RAW_PDFS = Path("data/raw_pdfs")
CACHE_DIR = Path("data/docling_cache")
RAW_PDFS.mkdir(parents=True, exist_ok=True)
CACHE_DIR.mkdir(parents=True, exist_ok=True)

def wait_for_port(port: int, host: str = "127.0.0.1", timeout: int = 30) -> bool:
    start = time.time()
    while time.time() - start < timeout:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(1)
            if sock.connect_ex((host, port)) == 0:
                return True
        time.sleep(1)
    return False

# 1. Start Neo4j Database
neo4j_bat = Path(r"D:\neo4j\bin\neo4j.bat")
neo4j_process = None

if neo4j_bat.exists():
    print("\n[1/4] Starting Neo4j...")
    neo4j_process = subprocess.Popen(
        [str(neo4j_bat), "console"],
        creationflags=subprocess.CREATE_NEW_CONSOLE
    )
    if wait_for_port(7687, timeout=25):
        print("--> Neo4j is online and listening on port 7687.")
    else:
        print("--> Neo4j start timed out. Will fallback to local storage.")
else:
    print("\n[1/4] Neo4j binary not found. Using local graph storage.")

# 2. Ingestion & Graph Synchronization
print("\n[2/4] Verifying Document Ingestion & Graph Index...")
new_pdfs = [p for p in RAW_PDFS.glob("*.pdf") if not (CACHE_DIR / f"{p.stem}.json").exists()]
if new_pdfs:
    for pdf in new_pdfs:
        print(f"--> Allocating GPU VRAM to Docling: {pdf.name}")
        subprocess.run([VENV_PYTHON, "-m", "src.ingest", "--pdf", str(pdf)])
    print("--> Ingestion complete. GPU VRAM flushed.")
else:
    print("--> All PDFs are already parsed into cache.")

sync_code = """
from src.indexer import Neo4jIndexer
from pathlib import Path

indexer = Neo4jIndexer()
indexer.init_schema()
for json_file in Path('data/docling_cache').glob('*.json'):
    indexer.index_json(str(json_file))
"""
subprocess.run([VENV_PYTHON, "-c", sync_code], stdout=subprocess.DEVNULL)
print("--> Graph database schema and document nodes synchronized.")

# 3. Boot LLM Inference Server
print("\n[3/4] Booting LLM Inference Server...")
if start_llm_server(timeout=25):
    print("--> LLM server ready at http://127.0.0.1:1234")
else:
    print("--> Warning: LLM server did not report ready within timeout.")

# 4. Launch Streamlit UI
print("\n[4/4] Launching LitGraph Dashboard...")
try:
    subprocess.run([VENV_PYTHON, "-m", "streamlit", "run", "ui/app.py"])
except KeyboardInterrupt:
    pass
finally:
    print("\nFlushing VRAM and shutting down backend services...")
    stop_llm_server()
    if neo4j_process:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(neo4j_process.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)