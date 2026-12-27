import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = Path(os.getenv("LITGRAPH_DATA_DIR") or (ROOT / "data")).resolve()
RAW_PDFS = DATA_DIR / "raw_pdfs"
DOCLING_CACHE = DATA_DIR / "docling_cache"
LOCAL_GRAPH_DIR = DATA_DIR / "local_graph"
LOGS_DIR = DATA_DIR / "logs"
UI_DIR = ROOT / "ui"


def ensure_dirs() -> None:
    RAW_PDFS.mkdir(parents=True, exist_ok=True)
    DOCLING_CACHE.mkdir(parents=True, exist_ok=True)
    LOCAL_GRAPH_DIR.mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)
