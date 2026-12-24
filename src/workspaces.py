"""Multi-workspace registry and dynamic path resolution for LitGraph."""

from __future__ import annotations

import json
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any

from src.paths import DATA_DIR, DOCLING_CACHE, LOCAL_GRAPH_DIR, RAW_PDFS, ensure_dirs

WORKSPACES_ROOT = DATA_DIR / "workspaces"
REGISTRY_PATH = DATA_DIR / "workspaces.json"
DEFAULT_WORKSPACE_ID = "default"
_SLUG_RE = re.compile(r"^[a-z0-9_-]{1,48}$")
_LOCK = threading.RLock()


def _slugify(name: str) -> str:
    s = re.sub(r"[^a-z0-9_-]+", "-", (name or "").strip().lower()).strip("-_")
    if not s:
        s = "workspace"
    return s[:48]


def _default_registry() -> dict[str, Any]:
    return {
        "active": DEFAULT_WORKSPACE_ID,
        "workspaces": {
            DEFAULT_WORKSPACE_ID: {
                "id": DEFAULT_WORKSPACE_ID,
                "name": "Default",
                "description": "Primary corpus workspace",
                "created_at": time.time(),
            }
        },
    }


def _load_registry_unlocked() -> dict[str, Any]:
    ensure_dirs()
    WORKSPACES_ROOT.mkdir(parents=True, exist_ok=True)
    if REGISTRY_PATH.exists():
        try:
            data = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("workspaces"), dict):
                if DEFAULT_WORKSPACE_ID not in data["workspaces"]:
                    data["workspaces"][DEFAULT_WORKSPACE_ID] = _default_registry()["workspaces"][DEFAULT_WORKSPACE_ID]
                if data.get("active") not in data["workspaces"]:
                    data["active"] = DEFAULT_WORKSPACE_ID
                return data
        except Exception:
            pass
    reg = _default_registry()
    _save_registry_unlocked(reg)
    return reg


def _save_registry_unlocked(reg: dict[str, Any]) -> None:
    REGISTRY_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = REGISTRY_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(reg, indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(REGISTRY_PATH)


def _paths_for_id(workspace_id: str) -> dict[str, Path]:
    wid = (workspace_id or DEFAULT_WORKSPACE_ID).strip().lower()
    if wid == DEFAULT_WORKSPACE_ID:
        return {
            "root": DATA_DIR,
            "raw_pdfs": RAW_PDFS,
            "docling_cache": DOCLING_CACHE,
            "local_graph": LOCAL_GRAPH_DIR,
            "chats_file": DATA_DIR / "chats.json",
        }
    ws_root = WORKSPACES_ROOT / wid
    return {
        "root": ws_root,
        "raw_pdfs": ws_root / "raw_pdfs",
        "docling_cache": ws_root / "docling_cache",
        "local_graph": ws_root / "local_graph",
        "chats_file": ws_root / "chats.json",
    }


def get_active_workspace() -> str:
    with _LOCK:
        return str(_load_registry_unlocked().get("active") or DEFAULT_WORKSPACE_ID)


def get_workspace_paths(workspace_id: str | None = None) -> dict[str, Path]:
    with _LOCK:
        reg = _load_registry_unlocked()
        wid = (workspace_id or reg.get("active") or DEFAULT_WORKSPACE_ID).strip().lower()
        if wid not in reg["workspaces"]:
            raise ValueError(f"Unknown workspace: {wid}")
        paths = _paths_for_id(wid)
    for key in ("root", "raw_pdfs", "docling_cache", "local_graph"):
        paths[key].mkdir(parents=True, exist_ok=True)
    return paths


def list_workspaces() -> list[dict[str, Any]]:
    with _LOCK:
        reg = _load_registry_unlocked()
        active = str(reg.get("active") or DEFAULT_WORKSPACE_ID)
        items: list[dict[str, Any]] = []
        for wid, meta in reg["workspaces"].items():
            paths = _paths_for_id(wid)
            paper_count = len(list(paths["raw_pdfs"].glob("*.pdf"))) if paths["raw_pdfs"].exists() else 0
            items.append({
                "id": wid,
                "name": str(meta.get("name") or wid),
                "description": str(meta.get("description") or ""),
                "active": wid == active,
                "is_default": wid == DEFAULT_WORKSPACE_ID,
                "paper_count": paper_count,
                "created_at": meta.get("created_at"),
            })
    items.sort(key=lambda x: (0 if x["is_default"] else 1, x["name"].lower()))
    return items


def create_workspace(name: str, description: str = "") -> dict[str, Any]:
    clean_name = (name or "").strip()
    if not clean_name:
        raise ValueError("Workspace name is required.")
    slug = _slugify(clean_name)
    if not _SLUG_RE.match(slug):
        raise ValueError(f"Invalid workspace slug: {slug}")
    if slug == DEFAULT_WORKSPACE_ID:
        raise ValueError("Workspace id 'default' is reserved.")

    with _LOCK:
        reg = _load_registry_unlocked()
        if slug in reg["workspaces"]:
            raise ValueError(f"Workspace '{slug}' already exists.")
        meta = {
            "id": slug,
            "name": clean_name,
            "description": (description or "").strip(),
            "created_at": time.time(),
        }
        reg["workspaces"][slug] = meta
        _save_registry_unlocked(reg)
        paths = _paths_for_id(slug)

    for key in ("root", "raw_pdfs", "docling_cache", "local_graph"):
        paths[key].mkdir(parents=True, exist_ok=True)
    if not paths["chats_file"].exists():
        paths["chats_file"].write_text("[]", encoding="utf-8")

    return {
        **meta,
        "active": False,
        "is_default": False,
        "paper_count": 0,
    }


def switch_workspace(workspace_id: str) -> dict[str, Any]:
    wid = (workspace_id or "").strip().lower()
    with _LOCK:
        reg = _load_registry_unlocked()
        if wid not in reg["workspaces"]:
            raise ValueError(f"Workspace '{wid}' does not exist.")
        reg["active"] = wid
        _save_registry_unlocked(reg)
        meta = dict(reg["workspaces"][wid])
        paths = _paths_for_id(wid)

    for key in ("root", "raw_pdfs", "docling_cache", "local_graph"):
        paths[key].mkdir(parents=True, exist_ok=True)
    paper_count = len(list(paths["raw_pdfs"].glob("*.pdf"))) if paths["raw_pdfs"].exists() else 0
    return {
        **meta,
        "active": True,
        "is_default": wid == DEFAULT_WORKSPACE_ID,
        "paper_count": paper_count,
    }


def delete_workspace(workspace_id: str) -> dict[str, Any]:
    wid = (workspace_id or "").strip().lower()
    if wid == DEFAULT_WORKSPACE_ID:
        raise ValueError("Cannot delete the 'default' workspace.")
    with _LOCK:
        reg = _load_registry_unlocked()
        if wid not in reg["workspaces"]:
            raise ValueError(f"Workspace '{wid}' does not exist.")
        del reg["workspaces"][wid]
        switched_to_default = False
        if reg.get("active") == wid:
            reg["active"] = DEFAULT_WORKSPACE_ID
            switched_to_default = True
        _save_registry_unlocked(reg)
        active = str(reg["active"])
    ws_dir = WORKSPACES_ROOT / wid
    if ws_dir.exists() and ws_dir.resolve().parent == WORKSPACES_ROOT.resolve():
        shutil.rmtree(ws_dir, ignore_errors=True)
    return {
        "deleted": wid,
        "active": active,
        "switched_to_default": switched_to_default,
    }
