"""Multi-workspace registry and dynamic path resolution for LitGraph."""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import sqlite3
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
    raw = (name or "").strip()
    s = re.sub(r"[^a-z0-9_-]+", "-", raw.lower()).strip("-_")
    if not s:
        s = f"ws-{hashlib.sha1(raw.encode('utf-8')).hexdigest()[:8]}" if raw else "workspace"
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
            backup = REGISTRY_PATH.with_name(f"workspaces.json.corrupt.{int(time.time())}")
            try:
                shutil.copy2(REGISTRY_PATH, backup)
            except Exception:
                pass

    reg = _default_registry()
    # Recover any existing workspace folders on disk so corruption never hides real workspaces
    if WORKSPACES_ROOT.exists():
        for child in sorted(WORKSPACES_ROOT.iterdir()):
            if child.is_dir():
                slug = child.name.strip().lower()
                if slug != DEFAULT_WORKSPACE_ID and _SLUG_RE.match(slug) and slug not in reg["workspaces"]:
                    reg["workspaces"][slug] = {
                        "id": slug,
                        "name": slug.replace("-", " ").replace("_", " ").title(),
                        "description": "Recovered workspace",
                        "created_at": child.stat().st_mtime,
                    }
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
            "corpus_db": DATA_DIR / "corpus.db",
            "user_db": DATA_DIR / "user.db",
        }
    ws_root = WORKSPACES_ROOT / wid
    return {
        "root": ws_root,
        "raw_pdfs": ws_root / "raw_pdfs",
        "docling_cache": ws_root / "docling_cache",
        "local_graph": ws_root / "local_graph",
        "corpus_db": ws_root / "corpus.db",
        "user_db": ws_root / "user.db",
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


def _count_papers(paths: dict[str, Path]) -> int:
    cdb = paths.get("corpus_db")
    if cdb is not None and cdb.exists():
        try:
            conn = sqlite3.connect(str(cdb), timeout=2.0)
            try:
                row = conn.execute("SELECT COUNT(*) FROM documents").fetchone()
                return int(row[0]) if row else 0
            finally:
                conn.close()
        except Exception:
            pass
    return len(list(paths["raw_pdfs"].glob("*.pdf"))) if paths["raw_pdfs"].exists() else 0


def _count_chats(paths: dict[str, Path]) -> int:
    udb = paths.get("user_db")
    if udb is not None and udb.exists():
        try:
            conn = sqlite3.connect(str(udb), timeout=2.0)
            try:
                row = conn.execute("SELECT COUNT(*) FROM threads").fetchone()
                return int(row[0]) if row else 0
            finally:
                conn.close()
        except Exception:
            pass
    return 0


def list_workspaces() -> list[dict[str, Any]]:
    with _LOCK:
        reg = _load_registry_unlocked()
        active = str(reg.get("active") or DEFAULT_WORKSPACE_ID)
        items: list[dict[str, Any]] = []
        for wid, meta in reg["workspaces"].items():
            paths = _paths_for_id(wid)
            paper_count = _count_papers(paths)
            chat_count = _count_chats(paths)
            items.append({
                "id": wid,
                "name": str(meta.get("name") or wid),
                "description": str(meta.get("description") or ""),
                "active": wid == active,
                "is_default": wid == DEFAULT_WORKSPACE_ID,
                "paper_count": paper_count,
                "chat_count": chat_count,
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
    paper_count = _count_papers(paths)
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
    ws_dir = WORKSPACES_ROOT / wid
    with _LOCK:
        reg = _load_registry_unlocked()
        if wid not in reg["workspaces"]:
            raise ValueError(f"Workspace '{wid}' does not exist.")
        warning: str | None = None
        if ws_dir.exists() and ws_dir.resolve().parent == WORKSPACES_ROOT.resolve():
            import gc

            gc.collect()
            last_err: Exception | None = None
            for attempt in range(3):
                try:
                    shutil.rmtree(ws_dir)
                    last_err = None
                    break
                except (PermissionError, OSError) as exc:
                    last_err = exc
                    if attempt < 2:
                        time.sleep(0.15)
            if last_err is not None:
                warning = f"Workspace unregistered, but locked files could not be removed: {last_err}"
        del reg["workspaces"][wid]
        switched_to_default = False
        if reg.get("active") == wid:
            reg["active"] = DEFAULT_WORKSPACE_ID
            switched_to_default = True
        _save_registry_unlocked(reg)
        active = str(reg["active"])
    out: dict[str, Any] = {
        "deleted": wid,
        "active": active,
        "switched_to_default": switched_to_default,
    }
    if warning:
        out["warning"] = warning
    return out
