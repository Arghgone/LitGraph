"""Per-workspace SQLite user store (user.db): threads, messages, resilient citations & findings."""

from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from src.workspaces import get_workspace_paths

_USER_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO meta VALUES ('schema_version', '1');

CREATE TABLE IF NOT EXISTS threads(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at REAL NOT NULL,
  UNIQUE(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS messages_thread_seq ON messages(thread_id, seq);

CREATE TABLE IF NOT EXISTS citations(
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  marker TEXT NOT NULL,
  doc_sha256 TEXT,
  filename TEXT NOT NULL,
  page_no INTEGER NOT NULL,
  quote TEXT NOT NULL DEFAULT '',
  boxes_json TEXT NOT NULL DEFAULT '[]',
  verified INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(message_id, marker)
);

CREATE TABLE IF NOT EXISTS findings(
  id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
  query TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  citations_json TEXT NOT NULL DEFAULT '[]',
  doc_sha256 TEXT,
  filename TEXT,
  page_no INTEGER,
  quote TEXT,
  boxes_json TEXT NOT NULL DEFAULT '[]',
  created_at REAL NOT NULL
);
"""


@contextmanager
def _connect(workspace_id: str | None = None):
    db_path: Path = get_workspace_paths(workspace_id)["user_db"]
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=10.0, check_same_thread=False)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=5000")
        conn.executescript(_USER_SCHEMA_SQL)
        with conn:
            yield conn
    finally:
        conn.close()


def list_threads(workspace_id: str | None = None) -> list[dict[str, Any]]:
    with _connect(workspace_id) as conn:
        t_rows = conn.execute(
            "SELECT id, title, pinned, created_at, updated_at FROM threads ORDER BY pinned DESC, updated_at DESC"
        ).fetchall()
        out: list[dict[str, Any]] = []
        for tr in t_rows:
            tid = str(tr["id"])
            m_rows = conn.execute(
                "SELECT id, role, content, meta_json, created_at FROM messages WHERE thread_id = ? ORDER BY seq ASC",
                (tid,),
            ).fetchall()
            messages: list[dict[str, Any]] = []
            for mr in m_rows:
                meta = json.loads(mr["meta_json"] or "{}")
                msg: dict[str, Any] = {
                    "id": str(mr["id"]),
                    "role": str(mr["role"]),
                    "content": str(mr["content"]),
                    "createdAt": float(mr["created_at"]),
                    **meta,
                }
                messages.append(msg)
            out.append(
                {
                    "id": tid,
                    "title": str(tr["title"]),
                    "pinned": bool(tr["pinned"]),
                    "createdAt": float(tr["created_at"]),
                    "updatedAt": float(tr["updated_at"]),
                    "messages": messages,
                }
            )
        return out


def upsert_thread(thread: dict[str, Any], workspace_id: str | None = None) -> dict[str, Any]:
    tid = str(thread.get("id") or "").strip()
    if not tid:
        raise ValueError("thread.id is required")
    title = str(thread.get("title") or "New conversation").strip()[:120]
    now = time.time() * 1000.0
    updated_at = float(thread.get("updatedAt") or now)
    created_at = float(thread.get("createdAt") or updated_at)
    pinned = 1 if thread.get("pinned") else 0
    messages = thread.get("messages") or []

    with _connect(workspace_id) as conn:
        existing = conn.execute("SELECT created_at, pinned FROM threads WHERE id = ?", (tid,)).fetchone()
        if existing:
            created_at = float(existing["created_at"])
            if "pinned" not in thread:
                pinned = int(existing["pinned"])

        conn.execute(
            """
            INSERT INTO threads(id, title, pinned, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title = excluded.title,
              pinned = excluded.pinned,
              updated_at = excluded.updated_at
            """,
            (tid, title, pinned, created_at, updated_at),
        )
        conn.execute("DELETE FROM messages WHERE thread_id = ?", (tid,))
        for seq, m in enumerate(messages):
            mid = str(m.get("id") or f"{tid}-m{seq}")
            role = "user" if m.get("role") == "user" else "assistant"
            content = str(m.get("content") or "")
            m_created = float(m.get("createdAt") or updated_at)
            meta = {
                k: v
                for k, v in m.items()
                if k not in {"id", "role", "content", "createdAt", "isStreaming", "dockedFromComposer"}
            }
            conn.execute(
                """
                INSERT INTO messages(id, thread_id, seq, role, content, meta_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (mid, tid, seq, role, content, json.dumps(meta, ensure_ascii=False, default=str), m_created),
            )
            for idx_r, rec in enumerate(m.get("records") or []):
                fname = str(rec.get("paper_id") or "")
                if not fname:
                    continue
                marker = str(rec.get("marker") or f"R{idx_r + 1}")
                boxes = rec.get("bboxes") or ([rec["bbox"]] if rec.get("bbox") else [])
                conn.execute(
                    """
                    INSERT OR REPLACE INTO citations(message_id, marker, doc_sha256, filename, page_no, quote, boxes_json, verified)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
                    """,
                    (
                        mid,
                        marker,
                        rec.get("doc_sha256"),
                        fname,
                        int(rec.get("page_no") or 1),
                        str(rec.get("text") or "")[:300],
                        json.dumps(boxes),
                    ),
                )
    return {"id": tid, "title": title, "pinned": bool(pinned), "updatedAt": updated_at}


def patch_thread(
    thread_id: str,
    *,
    title: str | None = None,
    pinned: bool | None = None,
    workspace_id: str | None = None,
) -> bool:
    with _connect(workspace_id) as conn:
        row = conn.execute("SELECT title, pinned FROM threads WHERE id = ?", (thread_id,)).fetchone()
        if not row:
            return False
        new_title = title.strip()[:120] if (title is not None and title.strip()) else str(row["title"])
        new_pinned = (1 if pinned else 0) if pinned is not None else int(row["pinned"])
        conn.execute(
            "UPDATE threads SET title = ?, pinned = ? WHERE id = ?",
            (new_title, new_pinned, thread_id),
        )
        return True


def delete_thread(thread_id: str, workspace_id: str | None = None) -> bool:
    with _connect(workspace_id) as conn:
        cur = conn.execute("DELETE FROM threads WHERE id = ?", (thread_id,))
        return cur.rowcount > 0


def list_findings(workspace_id: str | None = None) -> list[dict[str, Any]]:
    with _connect(workspace_id) as conn:
        rows = conn.execute(
            """
            SELECT id, thread_id, query, answer, note, citations_json,
                   doc_sha256, filename, page_no, quote, boxes_json, created_at
            FROM findings
            ORDER BY created_at DESC
            """
        ).fetchall()
        return [
            {
                "id": str(r["id"]),
                "threadId": r["thread_id"],
                "query": str(r["query"] or ""),
                "answer": str(r["answer"] or r["note"] or ""),
                "note": str(r["note"] or ""),
                "citations": json.loads(r["citations_json"] or "[]"),
                "doc_sha256": r["doc_sha256"],
                "filename": r["filename"],
                "page_no": r["page_no"],
                "quote": r["quote"],
                "boxes": json.loads(r["boxes_json"] or "[]"),
                "savedAt": float(r["created_at"]),
            }
            for r in rows
        ]


def upsert_finding(finding: dict[str, Any], workspace_id: str | None = None) -> dict[str, Any]:
    fid = str(finding.get("id") or "").strip()
    if not fid:
        raise ValueError("finding.id is required")
    saved_at = float(finding.get("savedAt") or finding.get("created_at") or (time.time() * 1000.0))
    answer = str(finding.get("answer") or finding.get("note") or "")
    note = str(finding.get("note") or answer[:240])
    with _connect(workspace_id) as conn:
        conn.execute(
            """
            INSERT INTO findings(
              id, thread_id, query, answer, note, citations_json,
              doc_sha256, filename, page_no, quote, boxes_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              query = excluded.query,
              answer = excluded.answer,
              note = excluded.note,
              citations_json = excluded.citations_json
            """,
            (
                fid,
                finding.get("threadId"),
                str(finding.get("query") or ""),
                answer,
                note,
                json.dumps(finding.get("citations") or [], ensure_ascii=False),
                finding.get("doc_sha256"),
                finding.get("filename"),
                finding.get("page_no"),
                finding.get("quote"),
                json.dumps(finding.get("boxes") or []),
                saved_at,
            ),
        )
    return {"id": fid, "savedAt": saved_at}


def delete_finding(finding_id: str, workspace_id: str | None = None) -> bool:
    with _connect(workspace_id) as conn:
        cur = conn.execute("DELETE FROM findings WHERE id = ?", (finding_id,))
        return cur.rowcount > 0
