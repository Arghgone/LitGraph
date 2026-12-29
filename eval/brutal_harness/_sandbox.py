"""Strict sandbox isolation & telemetry helpers for brutal_mixed_60 harness."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
DEFAULT_SANDBOX_DATA = (BRUTAL_DIR / "_sandbox_data").resolve()
REAL_DATA_DIR = (ROOT / "data").resolve()


def enforce_sandbox(data_dir: Path | None = None) -> Path:
    """Set LITGRAPH_DATA_DIR and offline flags BEFORE importing any src.* module.

    Aborts immediately if any resolved data/workspace/cache path escapes eval/brutal_mixed_60/.
    """
    target = (data_dir or DEFAULT_SANDBOX_DATA).resolve()
    target.mkdir(parents=True, exist_ok=True)
    os.environ["LITGRAPH_DATA_DIR"] = str(target)
    os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    # Ensure we never touch real data dir
    if _is_within(target, REAL_DATA_DIR):
        raise RuntimeError(f"SANDBOX VIOLATION: target {target} is inside real data dir {REAL_DATA_DIR}")
    if not _is_within(target, BRUTAL_DIR):
        raise RuntimeError(f"SANDBOX VIOLATION: target {target} is outside {BRUTAL_DIR}")
    return target


def assert_src_paths_sandboxed(repo_root: Path | None = None) -> dict[str, str]:
    """Import src.paths & src.workspaces after enforce_sandbox() and verify all paths."""
    if repo_root is not None:
        r = str(repo_root.resolve())
        if r not in sys.path:
            sys.path.insert(0, r)
    import src.paths as sp
    import src.workspaces as sw

    checked = {
        "DATA_DIR": Path(sp.DATA_DIR).resolve(),
        "RAW_PDFS": Path(sp.RAW_PDFS).resolve(),
        "DOCLING_CACHE": Path(sp.DOCLING_CACHE).resolve(),
        "LOCAL_GRAPH_DIR": Path(sp.LOCAL_GRAPH_DIR).resolve(),
        "LOGS_DIR": Path(sp.LOGS_DIR).resolve(),
        "WORKSPACES_ROOT": Path(sw.WORKSPACES_ROOT).resolve(),
        "REGISTRY_PATH": Path(sw.REGISTRY_PATH).resolve(),
    }
    for name, p in checked.items():
        if _is_within(p, REAL_DATA_DIR):
            raise RuntimeError(f"SANDBOX VIOLATION: {name}={p} resolves inside real {REAL_DATA_DIR}")
        if not _is_within(p, BRUTAL_DIR):
            raise RuntimeError(f"SANDBOX VIOLATION: {name}={p} resolves outside {BRUTAL_DIR}")
    return {k: str(v) for k, v in checked.items()}


def _is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def get_ram_mb() -> float:
    try:
        import psutil
        proc = psutil.Process(os.getpid())
        rss = proc.memory_info().rss
        for ch in proc.children(recursive=True):
            try:
                rss += ch.memory_info().rss
            except Exception:
                pass
        return round(rss / (1024 * 1024), 1)
    except Exception:
        return 0.0


def get_vram_used_mb() -> float:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=3,
        ).strip()
        if out:
            return round(max(float(x.strip()) for x in out.splitlines() if x.strip()), 1)
    except Exception:
        pass
    return 0.0
