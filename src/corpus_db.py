"""Per-workspace embedded SQLite tri-index & graph backend (corpus.db)."""

from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import numpy as np

from src.config import get_settings
from src.paths import ensure_dirs
from src.telemetry import log_event, timed_span
from src.workspaces import get_workspace_paths

EMBED_DIM = 384
SCHEMA_VERSION = "1"
CHUNKER_VERSION = "pc-4"  # Valid headings, deduped headings, table caption + full_table_md hydration

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "did", "do",
    "does", "for", "from", "had", "has", "have", "how", "i", "in", "is", "it", "me", "my",
    "of", "on", "or", "tell", "that", "the", "their", "them", "these", "this", "to", "was",
    "we", "what", "when", "where", "which", "who", "why", "will", "with", "would", "you",
}
TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*")
UNICODE_ESC_RE = re.compile(r"\\u([0-9a-fA-F]{4})")

_CORPUS_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO meta VALUES ('schema_version', '1');
INSERT OR IGNORE INTO meta VALUES ('chunker_version', 'pc-4');
INSERT OR IGNORE INTO meta VALUES ('embed_model', '');
INSERT OR IGNORE INTO meta VALUES ('corpus_revision', '0');

CREATE TABLE IF NOT EXISTS documents(
  id INTEGER PRIMARY KEY,
  filename TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  authors_json TEXT NOT NULL DEFAULT '[]',
  year INTEGER,
  doi TEXT DEFAULT '',
  arxiv_id TEXT DEFAULT '',
  parser_mode TEXT DEFAULT 'unknown',
  summary_json TEXT NOT NULL DEFAULT '{}',
  urls_json TEXT NOT NULL DEFAULT '[]',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  indexed_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_sha ON documents(sha256);

CREATE TABLE IF NOT EXISTS doc_tables(
  id INTEGER PRIMARY KEY,
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_no INTEGER NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  section TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL,
  bbox_json TEXT,
  needs_hybrid INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS doc_tables_doc_page ON doc_tables(doc_id, page_no);

CREATE TABLE IF NOT EXISTS units(
  id INTEGER PRIMARY KEY,
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES units(id) ON DELETE CASCADE,
  table_id INTEGER REFERENCES doc_tables(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('parent','child','row_group','figure','links')),
  ordinal INTEGER NOT NULL,
  page_no INTEGER NOT NULL,
  section TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  search_text TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS units_doc ON units(doc_id, ordinal);
CREATE INDEX IF NOT EXISTS units_doc_kind_page ON units(doc_id, kind, page_no);
CREATE INDEX IF NOT EXISTS units_parent ON units(parent_id, ordinal);
CREATE INDEX IF NOT EXISTS units_table ON units(table_id);

CREATE TABLE IF NOT EXISTS unit_boxes(
  unit_id INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  page_no INTEGER NOT NULL,
  x0 REAL, y0 REAL, x1 REAL, y1 REAL,
  PRIMARY KEY(unit_id, seq)
);

CREATE TABLE IF NOT EXISTS vectors(
  unit_id INTEGER PRIMARY KEY REFERENCES units(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  text_sha256 TEXT NOT NULL,
  vec BLOB NOT NULL CHECK(length(vec) = dim * 4)
);
CREATE INDEX IF NOT EXISTS vectors_reuse ON vectors(model, text_sha256);

CREATE VIRTUAL TABLE IF NOT EXISTS units_fts USING fts5(
  search_text, content='units', content_rowid='id', tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS units_ai AFTER INSERT ON units WHEN new.kind <> 'parent' BEGIN
  INSERT INTO units_fts(rowid, search_text) VALUES (new.id, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS units_ad AFTER DELETE ON units WHEN old.kind <> 'parent' BEGIN
  INSERT INTO units_fts(units_fts, rowid, search_text) VALUES ('delete', old.id, old.search_text);
END;
CREATE TRIGGER IF NOT EXISTS units_no_update BEFORE UPDATE OF search_text, kind ON units BEGIN
  SELECT RAISE(ABORT, 'units are immutable: delete and reinsert');
END;

CREATE TABLE IF NOT EXISTS entities(
  id INTEGER PRIMARY KEY,
  norm TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE(norm, kind)
);
CREATE TABLE IF NOT EXISTS entity_aliases(
  alias_norm TEXT NOT NULL,
  entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  PRIMARY KEY(alias_norm, entity_id)
);
CREATE TABLE IF NOT EXISTS mentions(
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  entity_id INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(doc_id, entity_id)
);
CREATE TABLE IF NOT EXISTS refs(
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ref_key TEXT NOT NULL,
  label TEXT NOT NULL,
  surname TEXT,
  year TEXT,
  doi TEXT,
  arxiv_id TEXT,
  PRIMARY KEY(doc_id, ref_key)
);
CREATE INDEX IF NOT EXISTS refs_key ON refs(ref_key);
CREATE TABLE IF NOT EXISTS doc_links(
  source_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  via TEXT NOT NULL,
  link_type TEXT NOT NULL DEFAULT 'cites',
  weight REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY(source_id, target_id)
);
CREATE INDEX IF NOT EXISTS doc_links_target ON doc_links(target_id);
"""

_TRIGRAM_SCHEMA_SQL = """
CREATE VIRTUAL TABLE IF NOT EXISTS units_tri USING fts5(
  search_text, content='units', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS units_tri_ai AFTER INSERT ON units WHEN new.kind <> 'parent' BEGIN
  INSERT INTO units_tri(rowid, search_text) VALUES (new.id, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS units_tri_ad AFTER DELETE ON units WHEN old.kind <> 'parent' BEGIN
  INSERT INTO units_tri(units_tri, rowid, search_text) VALUES ('delete', old.id, old.search_text);
END;
"""


def _tokenize(text: str, *, drop_stopwords: bool = False) -> list[str]:
    cleaned = UNICODE_ESC_RE.sub(lambda m: chr(int(m.group(1), 16)), text or "")
    tokens = TOKEN_RE.findall(cleaned.lower())
    if drop_stopwords:
        filtered = [t for t in tokens if t not in STOPWORDS and len(t) > 1]
        if filtered:
            return filtered
    return tokens


def _wrrf(rank: int, weight: float = 1.0, k: int = 60) -> float:
    return weight / (k + rank)


def _fts_or_query(tokens: list[str], max_terms: int = 32) -> str:
    seen: list[str] = []
    for t in tokens:
        clean = re.sub(r'[^a-z0-9._-]', "", t.lower())
        if clean and clean not in seen:
            seen.append(clean)
        if len(seen) >= max_terms:
            break
    if not seen:
        return ""
    return " OR ".join(f'"{t}"' for t in seen)


def _trigram_or_query(query: str, max_grams: int = 48) -> str:
    """Build an OR-ed 3-char FTS5 trigram query so typos like 'trainnig' match 'training'."""
    words = [w for w in re.findall(r"[a-z0-9]{3,}", (query or "").lower()) if w not in STOPWORDS]
    grams: list[str] = []
    seen: set[str] = set()
    for w in words:
        if len(w) <= 3:
            if w not in seen:
                seen.add(w)
                grams.append(w)
        else:
            for i in range(len(w) - 2):
                g = w[i : i + 3]
                if g not in seen:
                    seen.add(g)
                    grams.append(g)
                    if len(grams) >= max_grams:
                        break
        if len(grams) >= max_grams:
            break
    if not grams:
        return ""
    return " OR ".join(f'"{g}"' for g in grams)


def _open_conn(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def _vec_to_blob(vec: list[float] | np.ndarray) -> tuple[bytes, int]:
    arr = np.asarray(vec, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(arr))
    if norm > 0.0:
        arr = arr / norm
    return arr.tobytes(), int(arr.shape[0])


class SQLiteBackend:
    """Embedded per-workspace SQLite tri-index (exact NumPy cosine + FTS5 Porter + FTS5 Trigram + Graph)."""

    name = "sqlite"

    def __init__(self, workspace_id: str | None = None):
        ensure_dirs()
        self._workspace_id = workspace_id
        self._lock = threading.RLock()
        self.db_path = get_workspace_paths(workspace_id)["corpus_db"]
        self.embed_model: str = get_settings().embed_model
        self._has_trigram: bool = False
        self._cached_revision: str = ""
        self._vec_unit_ids: list[int] = []
        self._vec_doc_names: list[str] = []
        self._vec_norm = np.empty((0, EMBED_DIM), dtype=np.float32)
        self._init_db()

    @contextmanager
    def _connect(self):
        conn = _open_conn(self.db_path)
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._lock:
            self.db_path = get_workspace_paths(self._workspace_id)["corpus_db"]
            with self._connect() as conn:
                conn.executescript(_CORPUS_SCHEMA_SQL)
                # Idempotent column migration for existing corpus.db files
                dl_cols = {
                    str(r["name"])
                    for r in conn.execute("PRAGMA table_info(doc_links)").fetchall()
                }
                if "link_type" not in dl_cols:
                    conn.execute(
                        "ALTER TABLE doc_links ADD COLUMN link_type TEXT NOT NULL DEFAULT 'cites'"
                    )
                if "weight" not in dl_cols:
                    conn.execute(
                        "ALTER TABLE doc_links ADD COLUMN weight REAL NOT NULL DEFAULT 1.0"
                    )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS doc_links_target ON doc_links(target_id)"
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS doc_links_type ON doc_links(link_type)"
                )
                try:
                    conn.executescript(_TRIGRAM_SCHEMA_SQL)
                    self._has_trigram = True
                except sqlite3.OperationalError:
                    self._has_trigram = False
                row = conn.execute("SELECT value FROM meta WHERE key = 'embed_model'").fetchone()
                stored_model = (row["value"] if row else "").strip()
                if stored_model:
                    self.embed_model = stored_model
                else:
                    self.embed_model = get_settings().embed_model
            self._cached_revision = ""
            self._ensure_vec_cache()

    def init_schema(self) -> None:
        self._init_db()

    def reload(self) -> None:
        self._init_db()

    def close(self) -> None:
        return

    def _bump_revision(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'corpus_revision'"
        )

    def _ensure_vec_cache(self) -> None:
        with self._lock:
            with self._connect() as conn:
                row = conn.execute("SELECT value FROM meta WHERE key = 'corpus_revision'").fetchone()
                rev = row["value"] if row else "0"
                if rev == self._cached_revision and self._cached_revision != "":
                    return
                rows = conn.execute(
                    """
                    SELECT v.unit_id, d.filename, v.vec, v.dim
                    FROM vectors v
                    JOIN units u ON u.id = v.unit_id
                    JOIN documents d ON d.id = u.doc_id
                    ORDER BY v.unit_id ASC
                    """
                ).fetchall()
                if not rows:
                    self._vec_unit_ids = []
                    self._vec_doc_names = []
                    self._vec_norm = np.empty((0, EMBED_DIM), dtype=np.float32)
                else:
                    dim = int(rows[0]["dim"])
                    self._vec_unit_ids = [int(r["unit_id"]) for r in rows]
                    self._vec_doc_names = [str(r["filename"]) for r in rows]
                    mat = np.vstack([np.frombuffer(r["vec"], dtype=np.float32) for r in rows])
                    norms = np.linalg.norm(mat, axis=1, keepdims=True)
                    norms[norms == 0.0] = 1.0
                    self._vec_norm = (mat / norms).astype(np.float32, copy=False)
                    if mat.shape[1] != dim:
                        self._vec_norm = self._vec_norm[:, :dim]
                    active_model = get_settings().embed_model
                    if (
                        "ultrabert" in active_model.lower()
                        and dim == 384
                        and "ultrabert" not in (self.embed_model or "").lower()
                    ):
                        log_event(
                            "corpus_db.embed_dim_mismatch",
                            "warn",
                            stored_dim=dim,
                            stored_model=self.embed_model,
                            active_model=active_model,
                            hint="Re-embed this workspace DB with UltraBERT-150M (768-dim) or set LITGRAPH_EMBED_MODEL=BAAI/bge-small-en-v1.5",
                        )
                self._cached_revision = rev

    def indexed_paper_ids(self) -> set[str]:
        with self._connect() as conn:
            rows = conn.execute("SELECT filename FROM documents").fetchall()
            return {str(r["filename"]) for r in rows}

    def indexed_paper_shas(self) -> dict[str, str]:
        with self._connect() as conn:
            rows = conn.execute("SELECT filename, sha256 FROM documents").fetchall()
            return {str(r["filename"]): str(r["sha256"] or "") for r in rows}

    def get_chunker_version(self) -> str:
        with self._connect() as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = 'chunker_version'").fetchone()
            return str(row["value"]) if row else ""

    def set_chunker_version(self, version: str = CHUNKER_VERSION) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES ('chunker_version', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (version,),
                )

    def existing_embeddings_by_hash(self, embed_model: str | None = None) -> dict[str, list[float]]:
        target_model = embed_model or self.embed_model
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT text_sha256, vec FROM vectors WHERE model = ?",
                (target_model,),
            ).fetchall()
            out: dict[str, list[float]] = {}
            for r in rows:
                h = str(r["text_sha256"])
                if h not in out:
                    out[h] = np.frombuffer(r["vec"], dtype=np.float32).tolist()
            return out

    def unique_page1_aliases(self) -> dict[str, list[str]]:
        """Return corpus-unique (page1_df == 1) mixed-case/alphanumeric/acronym Page-1 identifiers."""
        self._ensure_vec_cache()
        rev = self._cached_revision
        cached = getattr(self, "_cached_unique_aliases", None)
        if cached is not None and cached[0] == rev:
            return cached[1]

        alias_tok_re = re.compile(r"\b([A-Za-z][A-Za-z0-9_-]{2,24})\b")
        title_case_re = re.compile(r"^[A-Z][a-z]+$")
        mixed_case_re = re.compile(r"[a-z][A-Z]|[A-Z].*[a-z].*[A-Z]")
        allcaps_re = re.compile(r"^[A-Z][A-Z0-9_-]{2,15}$")
        lower_word_re = re.compile(r"\b[a-z]{2,}\b")
        alpha_word_re = re.compile(r"[A-Za-z]{2,}")

        with self._connect() as conn:
            docs = conn.execute(
                "SELECT id, filename, title, aliases_json FROM documents ORDER BY filename ASC"
            ).fetchall()
            if not docs:
                self._cached_unique_aliases = (rev, {})
                return {}
            p1_rows = conn.execute(
                "SELECT doc_id, text FROM units WHERE page_no = 1 AND kind = 'child'"
            ).fetchall()

        p1_by_doc: dict[int, list[str]] = {}
        for r in p1_rows:
            p1_by_doc.setdefault(int(r["doc_id"]), []).append(str(r["text"] or ""))

        # Collect all lowercase words appearing anywhere in Page-1 texts (case-sensitive).
        # An ALL-CAPS word whose lowercase form exists as ordinary prose is not an acronym.
        workspace_lower_words: set[str] = set()
        doc_blobs: dict[str, list[str]] = {}
        for d in docs:
            doc_id = int(d["id"])
            fn = str(d["filename"])
            blobs = [str(d["title"] or ""), *p1_by_doc.get(doc_id, [])]
            try:
                stored_aliases = json.loads(d["aliases_json"] or "[]")
                if isinstance(stored_aliases, list):
                    blobs.extend(str(a) for a in stored_aliases if a)
            except Exception:
                pass
            doc_blobs[fn] = blobs
            for blob in blobs:
                for lw in lower_word_re.findall(blob):
                    workspace_lower_words.add(lw)

        per_doc_cands: dict[str, dict[str, str]] = {}  # fn -> {lower: original_case}
        df_counter: dict[str, int] = {}
        for fn, blobs in doc_blobs.items():
            cands: dict[str, str] = {}
            for blob in blobs:
                for line in blob.splitlines():
                    alpha_toks = alpha_word_re.findall(line)
                    is_allcaps_line = (
                        bool(alpha_toks)
                        and (sum(1 for t in alpha_toks if t.isupper()) / len(alpha_toks)) >= 0.50
                    )
                    for tok in alias_tok_re.findall(line):
                        clean = tok.rstrip("_-")
                        if len(clean) < 3:
                            continue
                        if title_case_re.match(clean):
                            continue
                        is_mixed = bool(mixed_case_re.search(clean))
                        has_alpha_and_digit = any(c.isalpha() for c in clean) and any(c.isdigit() for c in clean)
                        is_allcaps = bool(allcaps_re.match(clean)) and not is_allcaps_line
                        if not (is_mixed or has_alpha_and_digit or is_allcaps):
                            continue
                        low = clean.lower()
                        if is_allcaps and low in workspace_lower_words:
                            continue
                        cands.setdefault(low, clean)
            per_doc_cands[fn] = cands
            for low in cands:
                df_counter[low] = df_counter.get(low, 0) + 1

        unique_map: dict[str, list[str]] = {
            fn: sorted(orig for low, orig in cands.items() if df_counter.get(low, 0) == 1)
            for fn, cands in per_doc_cands.items()
        }
        self._cached_unique_aliases = (rev, unique_map)
        return unique_map

    def update_document_authors(self, filename: str, authors: list[str]) -> None:
        with self._lock:
            with self._connect() as conn:
                conn.execute(
                    "UPDATE documents SET authors_json = ? WHERE filename = ?",
                    (json.dumps(authors or [], ensure_ascii=False), filename),
                )

    def paper_catalog(self) -> list[dict]:
        from src.authors import sanitize_paper_title

        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT filename, title, authors_json, summary_json, aliases_json, urls_json, doi
                FROM documents
                ORDER BY filename ASC
                """
            ).fetchall()
            out: list[dict] = []
            for r in rows:
                summary = json.loads(r["summary_json"] or "{}")
                try:
                    authors = json.loads(r["authors_json"] or "[]")
                    if not isinstance(authors, list):
                        authors = []
                except Exception:
                    authors = []
                fname = str(r["filename"])
                out.append(
                    {
                        "paper_id": fname,
                        "title": sanitize_paper_title(str(r["title"] or ""), fname),
                        "authors": [str(a) for a in authors if str(a).strip()],
                        "findings": str(summary.get("findings") or ""),
                        "aliases": json.loads(r["aliases_json"] or "[]"),
                        "urls": json.loads(r["urls_json"] or "[]"),
                        "doi": str(r["doi"] or ""),
                    }
                )
            return out

    def clear_all(self) -> None:
        with self._lock:
            with timed_span("sqlite_store.clear_all"):
                with self._connect() as conn:
                    conn.execute("DELETE FROM documents")
                    conn.execute("DELETE FROM entities")
                    conn.execute("UPDATE meta SET value = '' WHERE key = 'embed_model'")
                    self._bump_revision(conn)
                self._cached_revision = ""
                self._ensure_vec_cache()

    def delete_paper(self, paper_id: str) -> None:
        with self._lock:
            with timed_span("sqlite_store.delete_paper", paper_id=paper_id):
                with self._connect() as conn:
                    conn.execute("DELETE FROM documents WHERE filename = ?", (paper_id,))
                    conn.execute(
                        "DELETE FROM entities WHERE id NOT IN (SELECT DISTINCT entity_id FROM mentions)"
                    )
                    self._bump_revision(conn)
                self._cached_revision = ""
                self._ensure_vec_cache()

    def _insert_boxes(self, conn: sqlite3.Connection, unit_id: int, page_no: int, raw_boxes: list | None, fallback_box: list | None) -> None:
        boxes = [b for b in (raw_boxes or []) if isinstance(b, list) and len(b) == 4]
        if not boxes and isinstance(fallback_box, list) and len(fallback_box) == 4:
            boxes = [fallback_box]
        for seq, b in enumerate(boxes):
            conn.execute(
                "INSERT INTO unit_boxes(unit_id, seq, page_no, x0, y0, x1, y1) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (unit_id, seq, page_no, float(b[0]), float(b[1]), float(b[2]), float(b[3])),
            )

    def index_json(self, data: dict, *, save: bool = True) -> None:
        from src.authors import sanitize_paper_title
        from src.kg import ARXIV_ID_RE, detect_internal_paper_citations, extract_citations, extract_concepts

        incoming_model = str(data.get("embed_model") or "").strip() or self.embed_model
        file_name = str(data["file_name"])
        title = sanitize_paper_title(str(data.get("title") or ""), file_name)
        chunks = data.get("text_chunks") or []
        tables = [t for t in (data.get("tables") or []) if (t.get("markdown") or "").strip()]
        figures = [f for f in (data.get("figures") or []) if (f.get("caption") or "").strip()]
        card = data.get("summary_card") or {}
        src_sha = str(data.get("source_sha256") or "")
        m_arx = ARXIV_ID_RE.search(file_name)
        arxiv_id = m_arx.group(1) if m_arx else ""

        concepts = extract_concepts(data)
        citations = extract_citations(data)

        with self._lock:
            with timed_span(
                "sqlite_store.index_write",
                file=file_name,
                chunks=len(chunks),
                tables=len(tables),
                figures=len(figures),
            ):
                with self._connect() as conn:
                    # Guard against mixing different embedding models in one corpus
                    has_vecs = conn.execute("SELECT 1 FROM vectors LIMIT 1").fetchone() is not None
                    cur_model_row = conn.execute("SELECT value FROM meta WHERE key = 'embed_model'").fetchone()
                    cur_model = (cur_model_row["value"] if cur_model_row else "").strip()
                    if has_vecs and cur_model and incoming_model != cur_model:
                        raise ValueError(
                            f"Embedding model mismatch: corpus.db uses '{cur_model}', incoming document uses "
                            f"'{incoming_model}'. Clear corpus or run a full re-index before switching models."
                        )
                    conn.execute("UPDATE meta SET value = ? WHERE key = 'embed_model'", (incoming_model,))
                    self.embed_model = incoming_model

                    # Cascade-delete old version of this document (cleans units, boxes, vectors, FTS, mentions, refs, links)
                    conn.execute("DELETE FROM documents WHERE filename = ?", (file_name,))

                    cur = conn.execute(
                        """
                        INSERT INTO documents(
                          filename, sha256, title, authors_json, year, doi, arxiv_id,
                          parser_mode, summary_json, urls_json, aliases_json, indexed_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            file_name,
                            src_sha,
                            title,
                            json.dumps(data.get("authors") or [], ensure_ascii=False),
                            data.get("year"),
                            str(data.get("doi") or ""),
                            arxiv_id,
                            str(data.get("parser_mode") or "unknown"),
                            json.dumps(card, ensure_ascii=False),
                            json.dumps(data.get("urls") or [], ensure_ascii=False),
                            json.dumps(data.get("aliases") or [], ensure_ascii=False),
                            time.time(),
                        ),
                    )
                    doc_id = int(cur.lastrowid)

                    # 0. Insert parent windows (kind='parent') so child units can reference parent_id
                    parent_chunks = data.get("parent_chunks") or []
                    parent_id_map: dict[int, int] = {}
                    next_ord = 0
                    for p in parent_chunks:
                        p_idx = int(p.get("parent_index", len(parent_id_map)))
                        pno = int(p.get("page_no") or 1)
                        sec = str(p.get("section") or "")
                        ptxt = str(p.get("text") or "")
                        if not ptxt.strip():
                            continue
                        pu_cur = conn.execute(
                            """
                            INSERT INTO units(doc_id, parent_id, table_id, kind, ordinal, page_no, section, text, search_text, token_count)
                            VALUES (?, NULL, NULL, 'parent', ?, ?, ?, ?, ?, ?)
                            """,
                            (doc_id, next_ord, pno, sec, ptxt, ptxt, max(1, len(ptxt) // 4)),
                        )
                        p_uid = int(pu_cur.lastrowid)
                        parent_id_map[p_idx] = p_uid
                        self._insert_boxes(conn, p_uid, pno, p.get("bboxes"), p.get("bbox"))
                        next_ord += 1

                    # 1. Insert text chunks (kind='child') + boxes + vectors
                    for i, c in enumerate(chunks):
                        pno = int(c.get("page_no") or 1)
                        sec = str(c.get("section") or "")
                        txt = str(c.get("text") or "")
                        search_txt = str(c.get("search_text") or (f"{title} | {sec}\n{txt}" if sec else f"{title}\n{txt}"))
                        tok_est = max(1, len(txt) // 4)
                        raw_pidx = c.get("parent_index")
                        db_parent_id = parent_id_map.get(int(raw_pidx)) if raw_pidx is not None else None
                        u_cur = conn.execute(
                            """
                            INSERT INTO units(doc_id, parent_id, table_id, kind, ordinal, page_no, section, text, search_text, token_count)
                            VALUES (?, ?, NULL, 'child', ?, ?, ?, ?, ?, ?)
                            """,
                            (doc_id, db_parent_id, int(c.get("chunk_index", i)), pno, sec, txt, search_txt, tok_est),
                        )
                        uid = int(u_cur.lastrowid)
                        self._insert_boxes(conn, uid, pno, c.get("bboxes"), c.get("bbox"))
                        emb = c.get("embedding")
                        if emb is not None:
                            blob, dim = _vec_to_blob(emb)
                            txt_sha = hashlib.sha256(search_txt.encode("utf-8")).hexdigest()
                            conn.execute(
                                "INSERT INTO vectors(unit_id, model, dim, text_sha256, vec) VALUES (?, ?, ?, ?, ?)",
                                (uid, incoming_model, dim, txt_sha, blob),
                            )

                    # 2. Insert tables + searchable row_group units (sliced when table has row_groups)
                    base_ord = len(chunks)
                    rg_ord = base_ord
                    for j, t in enumerate(tables):
                        pno = int(t.get("page_no") or 1)
                        cap = str(t.get("caption") or "")
                        sec = str(t.get("section") or "")
                        md = str(t.get("markdown") or "")
                        row_idx = str(t.get("row_index_text") or "")
                        t_cur = conn.execute(
                            """
                            INSERT INTO doc_tables(doc_id, page_no, caption, section, markdown, bbox_json, needs_hybrid)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                doc_id,
                                pno,
                                cap,
                                sec,
                                md,
                                json.dumps(t.get("bbox")) if t.get("bbox") else None,
                                1 if t.get("needs_hybrid") else 0,
                            ),
                        )
                        tid = int(t_cur.lastrowid)
                        rgs = t.get("row_groups") or []
                        if rgs:
                            for rg in rgs:
                                rg_md = str(rg.get("markdown") or md)
                                rg_st = str(rg.get("search_text") or " ".join(x for x in (cap, sec, rg_md) if x)).strip()
                                u_cur = conn.execute(
                                    """
                                    INSERT INTO units(doc_id, parent_id, table_id, kind, ordinal, page_no, section, text, search_text, token_count)
                                    VALUES (?, NULL, ?, 'row_group', ?, ?, ?, ?, ?, ?)
                                    """,
                                    (doc_id, tid, rg_ord, pno, sec, rg_md, rg_st, max(1, len(rg_md) // 4)),
                                )
                                rg_uid = int(u_cur.lastrowid)
                                rg_ord += 1
                                self._insert_boxes(conn, rg_uid, pno, None, rg.get("bbox") or t.get("bbox"))
                                rg_emb = rg.get("embedding")
                                if rg_emb is not None:
                                    blob, dim = _vec_to_blob(rg_emb)
                                    txt_sha = hashlib.sha256(rg_st.encode("utf-8")).hexdigest()
                                    conn.execute(
                                        "INSERT INTO vectors(unit_id, model, dim, text_sha256, vec) VALUES (?, ?, ?, ?, ?)",
                                        (rg_uid, incoming_model, dim, txt_sha, blob),
                                    )
                        else:
                            t_search = " ".join(x for x in (cap, sec, row_idx or md) if x).strip()
                            u_cur = conn.execute(
                                """
                                INSERT INTO units(doc_id, parent_id, table_id, kind, ordinal, page_no, section, text, search_text, token_count)
                                VALUES (?, NULL, ?, 'row_group', ?, ?, ?, ?, ?, ?)
                                """,
                                (doc_id, tid, rg_ord, pno, sec, md, t_search, max(1, len(md) // 4)),
                            )
                            rg_ord += 1
                            self._insert_boxes(conn, int(u_cur.lastrowid), pno, None, t.get("bbox"))

                    # 3. Insert figures
                    fig_base_ord = rg_ord
                    for k, f in enumerate(figures):
                        pno = int(f.get("page_no") or 1)
                        cap = str(f.get("caption") or "")
                        sec = str(f.get("section") or "")
                        u_cur = conn.execute(
                            """
                            INSERT INTO units(doc_id, parent_id, table_id, kind, ordinal, page_no, section, text, search_text, token_count)
                            VALUES (?, NULL, NULL, 'figure', ?, ?, ?, ?, ?, ?)
                            """,
                            (doc_id, fig_base_ord + k, pno, sec, cap, f"{sec} {cap}".strip(), max(1, len(cap) // 4)),
                        )
                        self._insert_boxes(conn, int(u_cur.lastrowid), pno, None, f.get("bbox"))

                    # 4. Graph: entities, mentions, refs
                    for c in concepts:
                        conn.execute(
                            "INSERT OR IGNORE INTO entities(norm, kind, name) VALUES (?, ?, ?)",
                            (c["norm"], c["kind"], c["name"]),
                        )
                        eid = int(
                            conn.execute(
                                "SELECT id FROM entities WHERE norm = ? AND kind = ?",
                                (c["norm"], c["kind"]),
                            ).fetchone()["id"]
                        )
                        conn.execute(
                            "INSERT OR REPLACE INTO mentions(doc_id, entity_id, count) VALUES (?, ?, ?)",
                            (doc_id, eid, int(c.get("count", 1))),
                        )
                        for al in c.get("aliases") or []:
                            al_norm = re.sub(r"[^a-z0-9]+", " ", str(al).lower()).strip()
                            if al_norm:
                                conn.execute(
                                    "INSERT OR IGNORE INTO entity_aliases(alias_norm, entity_id) VALUES (?, ?)",
                                    (al_norm, eid),
                                )

                    for r in citations:
                        conn.execute(
                            """
                            INSERT OR REPLACE INTO refs(doc_id, ref_key, label, surname, year, doi, arxiv_id)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                doc_id,
                                r["key"],
                                r["label"],
                                r.get("surname") or "",
                                r.get("year") or "",
                                r.get("doi") or "",
                                r.get("arxiv_id") or "",
                            ),
                        )

                    # 5. Deterministic offline doc_links rebuild (cites, cross_ref, shared_entity)
                    self._rebuild_doc_links_conn(conn)

                    # Clean orphan entities & bump revision
                    conn.execute(
                        "DELETE FROM entities WHERE id NOT IN (SELECT DISTINCT entity_id FROM mentions)"
                    )
                    self._bump_revision(conn)

            self._cached_revision = ""
            if save:
                self._ensure_vec_cache()
            print(
                f"Indexed to SQLite corpus.db: {file_name} "
                f"[{len(chunks)} chunks, {len(tables)} tables, {len(figures)} figures, "
                f"{len(concepts)} concepts, {len(citations)} cites]",
                flush=True,
            )

    def _rebuild_doc_links_conn(
        self,
        conn: sqlite3.Connection,
        *,
        shared_entity_top_k: int = 4,
        shared_entity_min_score: float = 1.4,
    ) -> dict:
        """Deterministically rebuild doc_links inside an open SQLite transaction.

        Populates 3 general, corpus-agnostic edge types (weights in (0, 1]):
          1. cites: Reference matching (refs -> documents via DOI, arXiv ID, filename stem, title overlap).
          2. cross_ref: Explicit body/header/title cross-document mentions (arXiv ID, DOI, doc code, title).
          3. shared_entity: IDF-weighted sparse concept/entity bridges (top-K per doc, ignoring df/N > 0.5).
        """
        t0 = time.perf_counter()
        doc_rows = conn.execute(
            "SELECT id, filename, title, doi, arxiv_id FROM documents ORDER BY id ASC"
        ).fetchall()
        n_docs = len(doc_rows)
        conn.execute("DELETE FROM doc_links")
        if n_docs < 2:
            return {"total": 0, "by_type": {}, "elapsed_ms": round((time.perf_counter() - t0) * 1000, 2)}

        arxiv_re = re.compile(r"\b(\d{4}\.\d{4,5})(?:v\d+)?\b")
        doi_re = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\]\)]+)", re.I)
        doc_code_re = re.compile(r"\b([A-Z]{2,}(?:-[A-Z0-9]{2,}){2,})\b")

        def _norm_title(s: str) -> str:
            return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", (s or "").lower())).strip()

        def _content_toks(s: str) -> list[str]:
            return [
                t for t in re.findall(r"[a-z0-9]{3,}", (s or "").lower())
                if t not in STOPWORDS
            ]

        docs: list[dict[str, Any]] = []
        for r in doc_rows:
            did = int(r["id"])
            fname = str(r["filename"] or "")
            stem = Path(fname).stem
            title = str(r["title"] or "")
            doi = str(r["doi"] or "").strip().lower().rstrip(".,;)")
            arx = str(r["arxiv_id"] or "").strip()
            if not arx:
                m_a = arxiv_re.search(fname)
                if m_a:
                    arx = m_a.group(1)
            norm_t = _norm_title(title)
            toks_t = list(dict.fromkeys(_content_toks(title)))
            docs.append(
                {
                    "id": did,
                    "filename": fname,
                    "stem": stem,
                    "stem_low": stem.lower(),
                    "title": title,
                    "norm_title": norm_t,
                    "title_tokens": toks_t,
                    "doi": doi,
                    "arxiv_id": arx,
                    "doc_codes": set(),
                }
            )

        # Gather document header / page-1 text & full searchable text (no 'links' noise)
        # Also extract distinctive document/report codes (containing >= 1 digit) from title + page-1 headers.
        header_code_owners: dict[str, set[int]] = {}
        doc_text_low: dict[int, str] = {}
        doc_norm_text: dict[int, str] = {}
        for d in docs:
            did = d["id"]
            u_rows = conn.execute(
                """
                SELECT page_no, section, text FROM units
                WHERE doc_id = ? AND kind IN ('child', 'row_group', 'figure')
                ORDER BY ordinal ASC
                """,
                (did,),
            ).fetchall()
            parts: list[str] = [d["title"]]
            page1_parts: list[str] = [d["title"]]
            for ur in u_rows:
                txt = str(ur["text"] or "")
                if txt:
                    parts.append(txt)
                    if int(ur["page_no"] or 0) == 1 and len(page1_parts) < 5:
                        page1_parts.append(txt[:1500])
            full_txt = "\n".join(parts)
            doc_text_low[did] = full_txt.lower()
            doc_norm_text[did] = _norm_title(full_txt)

            # Extract alphanumeric document/report codes from title + first page-1 units only
            p1_blob = "\n".join(page1_parts)
            for code in doc_code_re.findall(p1_blob):
                if any(ch.isdigit() for ch in code):
                    c_up = code.upper()
                    d["doc_codes"].add(c_up)
                    header_code_owners.setdefault(c_up, set()).add(did)

        # Keep only distinctive header codes (appearing in title/page-1 of at most 2 docs)
        distinctive_codes = {
            code: owners
            for code, owners in header_code_owners.items()
            if 1 <= len(owners) <= 2
        }

        # Priority-ranked edge store: (src_id, tgt_id) -> (priority, weight, link_type, via)
        # Priority: cites (3) > cross_ref (2) > shared_entity (1)
        best_edges: dict[tuple[int, int], tuple[int, float, str, str]] = {}

        def _put_edge(src_id: int, tgt_id: int, link_type: str, weight: float, via: str) -> None:
            if src_id == tgt_id:
                return
            w = round(max(0.01, min(1.0, float(weight))), 4)
            prio = 3 if link_type == "cites" else (2 if link_type == "cross_ref" else 1)
            key = (src_id, tgt_id)
            prev = best_edges.get(key)
            if prev is None or (prio, w) > (prev[0], prev[1]):
                best_edges[key] = (prio, w, link_type, via[:120])

        # --- 1. cites (Reference Matching) ---
        refs_by_doc: dict[int, list[dict[str, str]]] = {}
        for rr in conn.execute(
            "SELECT doc_id, ref_key, label, doi, arxiv_id FROM refs"
        ).fetchall():
            refs_by_doc.setdefault(int(rr["doc_id"]), []).append(
                {
                    "ref_key": str(rr["ref_key"] or ""),
                    "label": str(rr["label"] or ""),
                    "doi": str(rr["doi"] or "").strip().lower().rstrip(".,;)"),
                    "arxiv_id": str(rr["arxiv_id"] or "").strip(),
                }
            )

        for src in docs:
            src_id = src["id"]
            src_refs = refs_by_doc.get(src_id) or []
            if not src_refs:
                continue
            ref_dois = {r["doi"] for r in src_refs if r["doi"]}
            ref_arxs = {r["arxiv_id"] for r in src_refs if r["arxiv_id"]}
            ref_labels_low = [r["label"].lower() for r in src_refs if r["label"]]
            ref_labels_norm = [_norm_title(r["label"]) for r in src_refs if r["label"]]

            for tgt in docs:
                tgt_id = tgt["id"]
                if tgt_id == src_id:
                    continue
                if tgt["doi"] and tgt["doi"] in ref_dois:
                    _put_edge(src_id, tgt_id, "cites", 1.0, f"doi:{tgt['doi']}")
                    continue
                if tgt["arxiv_id"] and tgt["arxiv_id"] in ref_arxs:
                    _put_edge(src_id, tgt_id, "cites", 1.0, f"arxiv:{tgt['arxiv_id']}")
                    continue
                # Filename / stem identifier match (avoid short generic stems)
                if len(tgt["stem_low"]) >= 6 and any(
                    re.search(rf"(?<![a-z0-9]){re.escape(tgt['stem_low'])}(?![a-z0-9])", lbl)
                    for lbl in ref_labels_low
                ):
                    _put_edge(src_id, tgt_id, "cites", 0.95, f"id:{tgt['stem']}")
                    continue
                # High-overlap normalized title match (len >= 25 chars & >= 4 non-stopword tokens)
                t_norm = tgt["norm_title"]
                t_toks = tgt["title_tokens"]
                if len(t_norm) >= 25 and len(t_toks) >= 4:
                    t_tok_set = set(t_toks)
                    matched_title = False
                    for l_norm in ref_labels_norm:
                        if not l_norm:
                            continue
                        if t_norm in l_norm:
                            matched_title = True
                            break
                        l_tok_set = set(_content_toks(l_norm))
                        if len(l_tok_set) >= 4:
                            overlap = len(t_tok_set & l_tok_set) / len(t_tok_set)
                            if overlap >= 0.80:
                                matched_title = True
                                break
                    if matched_title:
                        _put_edge(src_id, tgt_id, "cites", 0.90, "title_match")

        # --- 2. cross_ref (Explicit Body/Header Cross-Document Mentions) ---
        for src in docs:
            src_id = src["id"]
            s_low = doc_text_low[src_id]
            s_norm = doc_norm_text[src_id]
            s_arxs = set(arxiv_re.findall(s_low))
            s_dois = {m.rstrip(".,;)") for m in doi_re.findall(s_low)}
            s_title_codes = {
                code.upper() for code in doc_code_re.findall(src["title"]) if any(ch.isdigit() for ch in code)
            }
            s_codes = {
                code.upper()
                for code in doc_code_re.findall(src["title"] + "\n" + s_low.upper())
                if any(ch.isdigit() for ch in code)
            }

            for tgt in docs:
                tgt_id = tgt["id"]
                if tgt_id == src_id:
                    continue
                if tgt["arxiv_id"] and tgt["arxiv_id"] in s_arxs:
                    _put_edge(src_id, tgt_id, "cross_ref", 0.95, f"arxiv:{tgt['arxiv_id']}")
                    continue
                if tgt["doi"] and tgt["doi"] in s_dois:
                    _put_edge(src_id, tgt_id, "cross_ref", 0.95, f"doi:{tgt['doi']}")
                    continue
                # Distinctive alphanumeric document/report code shared between src text and tgt header/title
                matched_code = ""
                for code, owners in distinctive_codes.items():
                    if tgt_id in owners and code in s_codes:
                        # Prefer linking from mentioning doc -> owning doc when owner is unique,
                        # or bidirectionally if both carry the code in title/header.
                        if len(owners) == 1 or code in s_title_codes or code in src["doc_codes"]:
                            matched_code = code
                            break
                if matched_code:
                    _put_edge(src_id, tgt_id, "cross_ref", 0.95, f"code:{matched_code}")
                    continue
                # Distinctive normalized title mentioned in body/header
                t_norm = tgt["norm_title"]
                t_toks = tgt["title_tokens"]
                if len(t_norm) >= 25 and len(t_toks) >= 4 and t_norm in s_norm:
                    _put_edge(src_id, tgt_id, "cross_ref", 0.85, "title_mention")

        # --- 3. shared_entity (IDF-Weighted Sparse Concept Bridges) ---
        m_rows = conn.execute(
            """
            SELECT m.doc_id, m.entity_id, m.count, e.norm, e.kind, e.name
            FROM mentions m
            JOIN entities e ON e.id = m.entity_id
            """
        ).fetchall()

        entity_docs: dict[int, dict[str, Any]] = {}
        for mr in m_rows:
            eid = int(mr["entity_id"])
            did = int(mr["doc_id"])
            norm = str(mr["norm"] or "").strip()
            if len(norm) < 3 or norm in STOPWORDS or norm.isdigit():
                continue
            ent = entity_docs.setdefault(
                eid,
                {
                    "norm": norm,
                    "kind": str(mr["kind"] or "concept"),
                    "name": str(mr["name"] or norm),
                    "docs": {},
                },
            )
            ent["docs"][did] = int(mr["count"] or 1)

        pair_raw: dict[tuple[int, int], float] = {}
        pair_meta: dict[tuple[int, int], list[tuple[float, str]]] = {}
        for ent in entity_docs.values():
            df = len(ent["docs"])
            if df < 2 or (df / n_docs) > 0.5:
                continue
            idf = math.log((n_docs + 1.0) / (df + 1.0))
            is_multiword = " " in ent["norm"]
            kind_boost = 1.25 if ent["kind"] == "entity" else (1.0 if is_multiword else 0.70)
            score_unit = idf * kind_boost
            doc_ids = sorted(ent["docs"].keys())
            for i in range(len(doc_ids)):
                for j in range(i + 1, len(doc_ids)):
                    d1, d2 = doc_ids[i], doc_ids[j]
                    pair_key = (d1, d2)
                    pair_raw[pair_key] = pair_raw.get(pair_key, 0.0) + score_unit
                    pair_meta.setdefault(pair_key, []).append((score_unit, ent["name"]))

        # Filter weak single generic-word overlaps & keep only top-K sparse neighbors per doc
        adj: dict[int, list[tuple[float, int, str]]] = {}
        for (d1, d2), raw in pair_raw.items():
            terms = pair_meta.get((d1, d2)) or []
            if raw < shared_entity_min_score:
                continue
            # Require either >= 2 shared entities OR a strong multiword/acronym entity bridge
            if len(terms) < 2 and raw < 1.85:
                continue
            terms_sorted = sorted(terms, key=lambda x: -x[0])
            top_names = ", ".join(nm for _, nm in terms_sorted[:3])
            norm_w = raw / (raw + 2.5)  # smooth bounded normalization in (0, 1)
            adj.setdefault(d1, []).append((norm_w, d2, f"shared:{top_names}"))
            adj.setdefault(d2, []).append((norm_w, d1, f"shared:{top_names}"))

        for src_id, nbrs in adj.items():
            nbrs.sort(key=lambda x: (-x[0], x[1]))
            for w, tgt_id, via in nbrs[:shared_entity_top_k]:
                _put_edge(src_id, tgt_id, "shared_entity", w, via)

        # Persist all winning edges
        by_type: dict[str, int] = {}
        for (src_id, tgt_id), (_prio, w, ltype, via) in best_edges.items():
            conn.execute(
                """
                INSERT OR REPLACE INTO doc_links(source_id, target_id, via, link_type, weight)
                VALUES (?, ?, ?, ?, ?)
                """,
                (src_id, tgt_id, via, ltype, w),
            )
            by_type[ltype] = by_type.get(ltype, 0) + 1

        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {"total": len(best_edges), "by_type": by_type, "elapsed_ms": elapsed_ms}

    def rebuild_doc_links(
        self,
        *,
        shared_entity_top_k: int = 4,
        shared_entity_min_score: float = 1.4,
    ) -> dict:
        """Standalone, fast, deterministic offline rebuild of doc_links (no re-parsing/re-embedding)."""
        with self._lock:
            with self._connect() as conn:
                stats = self._rebuild_doc_links_conn(
                    conn,
                    shared_entity_top_k=shared_entity_top_k,
                    shared_entity_min_score=shared_entity_min_score,
                )
        log_event("graph.rebuild_doc_links", "ok", **stats)
        return stats

    def expand_doc_links(
        self,
        seed_paper_ids: list[str],
        *,
        query_terms: list[str] | None = None,
        max_docs: int = 4,
        min_weight: float = 0.20,
    ) -> list[dict]:
        """1-hop undirected expansion over doc_links (+ optional rare query-matched entities).

        Safe no-op returning [] when doc_links is empty or no seed documents match.
        """
        if not seed_paper_ids or max_docs <= 0:
            return []
        seed_set = {str(p) for p in seed_paper_ids if p and p != "knowledge-graph"}
        if not seed_set:
            return []

        with self._connect() as conn:
            has_links = conn.execute("SELECT 1 FROM doc_links LIMIT 1").fetchone() is not None
            n_docs_row = conn.execute("SELECT COUNT(*) AS c FROM documents").fetchone()
            n_docs = int(n_docs_row["c"]) if n_docs_row else 0
            if n_docs < 2:
                return []

            placeholders = ",".join("?" for _ in seed_set)
            seed_rows = conn.execute(
                f"SELECT id, filename FROM documents WHERE filename IN ({placeholders})",
                tuple(sorted(seed_set)),
            ).fetchall()
            seed_ids = [int(r["id"]) for r in seed_rows]
            if not seed_ids and not query_terms:
                return []

            cand_scores: dict[str, float] = {}
            cand_meta: dict[str, tuple[float, str, str]] = {}

            def _bump(pid: str, w: float, ltype: str, via: str) -> None:
                if not pid or pid in seed_set:
                    return
                cand_scores[pid] = cand_scores.get(pid, 0.0) + w
                prev = cand_meta.get(pid)
                if prev is None or w > prev[0]:
                    cand_meta[pid] = (w, ltype, via)

            if has_links and seed_ids:
                id_ph = ",".join("?" for _ in seed_ids)
                edge_rows = conn.execute(
                    f"""
                    SELECT ds.filename AS src_name, dt.filename AS tgt_name,
                           l.source_id, l.target_id, l.link_type, l.weight, l.via
                    FROM doc_links l
                    JOIN documents ds ON ds.id = l.source_id
                    JOIN documents dt ON dt.id = l.target_id
                    WHERE l.source_id IN ({id_ph}) OR l.target_id IN ({id_ph})
                    """,
                    tuple(seed_ids + seed_ids),
                ).fetchall()
                seed_id_set = set(seed_ids)
                for er in edge_rows:
                    w = float(er["weight"] or 0.0)
                    if w < min_weight:
                        continue
                    ltype = str(er["link_type"] or "cites")
                    via = str(er["via"] or "")
                    if int(er["source_id"]) in seed_id_set and int(er["target_id"]) not in seed_id_set:
                        _bump(str(er["tgt_name"]), w, ltype, via)
                    elif int(er["target_id"]) in seed_id_set and int(er["source_id"]) not in seed_id_set:
                        _bump(str(er["src_name"]), w, ltype, via)

            # Rare query-matched entity lookup (entities / entity_aliases / mentions, df/N <= 0.5)
            q_terms = {t.lower().strip() for t in (query_terms or []) if len(str(t).strip()) >= 3}
            q_terms -= STOPWORDS
            if q_terms:
                ent_rows = conn.execute(
                    """
                    SELECT e.id AS eid, e.norm, e.kind, e.name, d.filename, ea.alias_norm
                    FROM mentions m
                    JOIN entities e ON e.id = m.entity_id
                    JOIN documents d ON d.id = m.doc_id
                    LEFT JOIN entity_aliases ea ON ea.entity_id = e.id
                    """
                ).fetchall()
                docs_per_eid: dict[int, set[str]] = {}
                matched_eids: dict[int, str] = {}
                for r in ent_rows:
                    eid = int(r["eid"])
                    fn = str(r["filename"])
                    docs_per_eid.setdefault(eid, set()).add(fn)
                    norm = str(r["norm"] or "").lower()
                    alias = str(r["alias_norm"] or "").lower()
                    if (
                        (alias and alias in q_terms)
                        or (norm in q_terms)
                        or (len(norm) >= 4 and " " in norm and all(tok in q_terms for tok in norm.split() if tok not in STOPWORDS))
                    ):
                        matched_eids[eid] = str(r["name"] or norm)
                for eid, ename in matched_eids.items():
                    dset = docs_per_eid.get(eid) or set()
                    df = len(dset)
                    if df < 1 or (df / n_docs) > 0.5:
                        continue
                    idf_w = min(0.85, 0.35 * math.log((n_docs + 1.0) / (df + 1.0)))
                    for fn in dset:
                        _bump(fn, idf_w, "query_entity", f"entity:{ename}")

        ranked = sorted(cand_scores.items(), key=lambda kv: (-kv[1], kv[0]))[:max_docs]
        return [
            {
                "paper_id": pid,
                "weight": round(score, 4),
                "link_type": cand_meta[pid][1],
                "via": cand_meta[pid][2],
            }
            for pid, score in ranked
        ]

    def refresh_internal_links(self, ast_dir: Path | None = None) -> int:
        """Rebuild deterministic doc_links across the workspace."""
        stats = self.rebuild_doc_links()
        return int(stats.get("total") or 0)

    def retrieve_local(
        self,
        query: str,
        q_emb: list[float],
        top_k: int = 6,
        *,
        paper_ids: set[str] | None = None,
        lexical_query: str | None = None,
        hydrate: bool = True,
    ) -> list[dict]:
        self._ensure_vec_cache()
        if not self._vec_unit_ids:
            return []

        t_all = time.perf_counter()
        pool = max(top_k * 4, 15)
        q_vec = np.asarray(q_emb, dtype=np.float32).reshape(-1)
        if self._vec_norm.shape[0] > 0 and q_vec.shape[0] != self._vec_norm.shape[1]:
            raise ValueError(
                f"Query embedding dim ({q_vec.shape[0]}) does not match corpus vector dim ({self._vec_norm.shape[1]}). "
                "Check LITGRAPH_EMBED_MODEL vs the target SQLite corpus DB."
            )
        q_norm = float(np.linalg.norm(q_vec)) or 1.0
        q_unit = q_vec / q_norm
        q_tokens = _tokenize(lexical_query or query, drop_stopwords=True) or _tokenize(lexical_query or query)
        fts_q = _fts_or_query(q_tokens)
        tri_q = _trigram_or_query(lexical_query or query)

        timings: dict[str, Any] = {
            "backend": "sqlite",
            "scoped_papers": sorted(paper_ids) if paper_ids else None,
            "q_tokens": q_tokens[:12],
        }

        # Map unit_id -> {score, signals, extra_tables}
        fused_scores: dict[int, float] = {}
        fused_signals: dict[int, set[str]] = {}
        fused_tables: dict[int, list[str]] = {}
        synth_table_units: dict[int, dict[str, Any]] = {}

        def _add_hit(uid: int, signal: str, rank: int, weight: float, extra_table: str | None = None) -> None:
            fused_scores[uid] = fused_scores.get(uid, 0.0) + _wrrf(rank, weight=weight)
            fused_signals.setdefault(uid, set()).add(signal)
            if extra_table:
                lst = fused_tables.setdefault(uid, [])
                if extra_table not in lst:
                    lst.append(extra_table)

        # 1. Exact NumPy cosine search over BLOB vectors
        t0 = time.perf_counter()
        if paper_ids:
            allowed_idxs = [i for i, fn in enumerate(self._vec_doc_names) if fn in paper_ids]
            if not allowed_idxs:
                return []
            sub_scores = self._vec_norm[allowed_idxs] @ q_unit
            order = np.argsort(sub_scores)[::-1][:pool]
            top_vec_uids = [self._vec_unit_ids[allowed_idxs[int(i)]] for i in order]
            top1_cos = float(sub_scores[order[0]]) if len(order) else 0.0
        else:
            scores_all = self._vec_norm @ q_unit
            order = np.argsort(scores_all)[::-1][:pool]
            top_vec_uids = [self._vec_unit_ids[int(i)] for i in order]
            top1_cos = float(scores_all[order[0]]) if len(order) else 0.0
        timings["vector_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        timings["vec_top1_cos"] = round(top1_cos, 4)
        for rank, uid in enumerate(top_vec_uids, start=1):
            _add_hit(uid, "semantic", rank, weight=1.0)

        pid_list = sorted(paper_ids) if paper_ids else []
        pid_clause = f"AND d.filename IN ({','.join('?' for _ in pid_list)})" if pid_list else ""

        with self._connect() as conn:
            # 2. FTS5 Porter BM25 on child chunks
            if fts_q:
                t0 = time.perf_counter()
                try:
                    ft_rows = conn.execute(
                        f"""
                        SELECT u.id
                        FROM units_fts f
                        JOIN units u ON u.id = f.rowid
                        JOIN documents d ON d.id = u.doc_id
                        WHERE units_fts MATCH ? AND u.kind IN ('child', 'row_group') {pid_clause}
                        ORDER BY bm25(units_fts) ASC
                        LIMIT ?
                        """,
                        (fts_q, *pid_list, pool),
                    ).fetchall()
                    timings["bm25_hits"] = len(ft_rows)
                    for rank, r in enumerate(ft_rows, start=1):
                        _add_hit(int(r["id"]), "keyword", rank, weight=1.15)
                except sqlite3.OperationalError as exc:
                    timings["fts_err"] = str(exc)
                timings["bm25_ms"] = round((time.perf_counter() - t0) * 1000, 1)

                # 3. FTS5 Porter BM25 on table row_group units
                t0 = time.perf_counter()
                try:
                    tbl_rows = conn.execute(
                        f"""
                        SELECT u.id, u.doc_id, u.table_id, u.page_no, u.section, u.text, d.filename, d.title,
                               dt.bbox_json, dt.caption AS table_caption, dt.markdown AS full_table_md
                        FROM units_fts f
                        JOIN units u ON u.id = f.rowid
                        JOIN documents d ON d.id = u.doc_id
                        LEFT JOIN doc_tables dt ON dt.id = u.table_id
                        WHERE units_fts MATCH ? AND u.kind = 'row_group' {pid_clause}
                        ORDER BY bm25(units_fts) ASC
                        LIMIT ?
                        """,
                        (fts_q, *pid_list, max(top_k * 2, 8)),
                    ).fetchall()
                    timings["tbl_hits"] = len(tbl_rows)
                    for rank, r in enumerate(tbl_rows, start=1):
                        tuid = int(r["id"])
                        synth_table_units[tuid] = dict(r)
                        _add_hit(tuid, "table", rank, weight=0.95, extra_table=str(r["text"]))
                except sqlite3.OperationalError as exc:
                    timings["tbl_fts_err"] = str(exc)
                timings["table_ms"] = round((time.perf_counter() - t0) * 1000, 1)

            # 4. FTS5 Trigram OR-match for typo/substring recall
            if self._has_trigram and tri_q:
                t0 = time.perf_counter()
                try:
                    tri_rows = conn.execute(
                        f"""
                        SELECT u.id
                        FROM units_tri t
                        JOIN units u ON u.id = t.rowid
                        JOIN documents d ON d.id = u.doc_id
                        WHERE units_tri MATCH ? AND u.kind IN ('child', 'row_group') {pid_clause}
                        ORDER BY bm25(units_tri) ASC
                        LIMIT ?
                        """,
                        (tri_q, *pid_list, pool),
                    ).fetchall()
                    timings["trigram_hits"] = len(tri_rows)
                    for rank, r in enumerate(tri_rows, start=1):
                        _add_hit(int(r["id"]), "char_ngram", rank, weight=0.85)
                except sqlite3.OperationalError as exc:
                    timings["tri_err"] = str(exc)
                timings["trigram_ms"] = round((time.perf_counter() - t0) * 1000, 1)

            top_uids = [uid for uid, _ in sorted(fused_scores.items(), key=lambda kv: kv[1], reverse=True)[:top_k]]
            if not top_uids:
                return []

            if not hydrate:
                # Lightweight unhydrated return preserving exact cid/score/signals for post-merge hydration
                placeholders = ",".join("?" for _ in top_uids)
                lite_rows = conn.execute(
                    f"""
                    SELECT u.id, u.kind, u.ordinal, u.page_no, u.section, d.filename, d.title
                    FROM units u
                    JOIN documents d ON d.id = u.doc_id
                    WHERE u.id IN ({placeholders})
                    """,
                    tuple(top_uids),
                ).fetchall()
                by_uid = {int(r["id"]): r for r in lite_rows}
                out_lite: list[dict] = []
                for uid in top_uids:
                    if uid in synth_table_units:
                        sr = synth_table_units[uid]
                        out_lite.append({
                            "cid": f"table::{sr['filename']}_u{uid}",
                            "unit_id": uid,
                            "paper_id": str(sr["filename"]),
                            "paper_title": str(sr["title"] or sr["filename"]),
                            "page_no": int(sr["page_no"]),
                            "section": str(sr.get("section") or ""),
                            "text": "",
                            "signals": sorted(fused_signals.get(uid) or set()),
                            "score": round(float(fused_scores[uid]), 6),
                            "_needs_hydrate": True,
                            "_extra_tables": list(fused_tables.get(uid) or []),
                            "_synth_table_unit": dict(sr),
                        })
                        continue
                    r = by_uid.get(uid)
                    if r is None:
                        continue
                    kind_s = str(r["kind"] or "child")
                    cid_s = f"{r['filename']}_rg{uid}" if kind_s == "row_group" else f"{r['filename']}_c{int(r['ordinal'])}"
                    out_lite.append({
                        "cid": cid_s,
                        "unit_id": uid,
                        "paper_id": str(r["filename"]),
                        "paper_title": str(r["title"] or r["filename"]),
                        "page_no": int(r["page_no"]),
                        "section": str(r["section"] or ""),
                        "text": "",
                        "signals": sorted(fused_signals.get(uid) or set()),
                        "score": round(float(fused_scores[uid]), 6),
                        "_needs_hydrate": True,
                        "_extra_tables": list(fused_tables.get(uid) or []),
                    })
                return out_lite

            # 5. Hydrate winners + 1-hop expansion (prev/next ordinal, page tables, page figures, tight boxes)
            t0 = time.perf_counter()
            results = self._hydrate_uids(
                conn, top_uids, fused_scores, fused_signals, fused_tables, synth_table_units
            )
            timings["expand_1hop_ms"] = round((time.perf_counter() - t0) * 1000, 1)

        timings["elapsed_ms"] = round((time.perf_counter() - t_all) * 1000, 1)
        log_event("retrieve.backend", "ok", **timings)
        return results

    def hydrate_units(self, records: list[dict]) -> list[dict]:
        """Batch-hydrate unhydrated candidate stubs once after fan-out/sub-query merge."""
        if not records or not any(r.get("_needs_hydrate") for r in records):
            return records
        uids: list[int] = []
        fused_scores: dict[int, float] = {}
        fused_signals: dict[int, set[str]] = {}
        fused_tables: dict[int, list[str]] = {}
        synth_table_units: dict[int, dict[str, Any]] = {}
        seen_uids: set[int] = set()
        for r in records:
            if not r.get("_needs_hydrate") or r.get("unit_id") is None:
                continue
            uid = int(r["unit_id"])
            if uid in seen_uids:
                continue
            seen_uids.add(uid)
            uids.append(uid)
            fused_scores[uid] = float(r.get("score") or 0.0)
            fused_signals[uid] = set(r.get("signals") or [])
            fused_tables[uid] = list(r.get("_extra_tables") or [])
            if r.get("_synth_table_unit"):
                synth_table_units[uid] = dict(r["_synth_table_unit"])
        if not uids:
            return records
        with self._connect() as conn:
            hydrated_list = self._hydrate_uids(
                conn, uids, fused_scores, fused_signals, fused_tables, synth_table_units
            )
        by_uid = {int(h["unit_id"]): h for h in hydrated_list if h.get("unit_id") is not None}
        out: list[dict] = []
        for r in records:
            if not r.get("_needs_hydrate") or r.get("unit_id") is None:
                out.append(r)
                continue
            h = by_uid.get(int(r["unit_id"]))
            if h is None:
                continue
            merged = dict(h)
            # Preserve retriever-side annotations attached before hydration
            for k in ("_matched_clauses", "_clause_idxs"):
                if k in r:
                    merged[k] = r[k]
            merged["signals"] = sorted(set(h.get("signals") or []) | set(r.get("signals") or []))
            out.append(merged)
        return out

    def _hydrate_uids(
        self,
        conn: sqlite3.Connection,
        top_uids: list[int],
        fused_scores: dict[int, float],
        fused_signals: dict[int, set[str]],
        fused_tables: dict[int, list[str]],
        synth_table_units: dict[int, dict[str, Any]],
    ) -> list[dict]:
        """Run 1-hop hydration (parent, prev/next, page tables, figures, unit_boxes) for given uids."""
        if not top_uids:
            return []
        if True:
            results: list[dict] = []
            for uid in top_uids:
                sigs = set(fused_signals.get(uid) or set())
                tables_list = list(fused_tables.get(uid) or [])
                if uid in synth_table_units:
                    sr = synth_table_units[uid]
                    bbox = json.loads(sr["bbox_json"]) if sr.get("bbox_json") else []
                    cap = str(sr.get("table_caption") or "").strip()
                    md_body = str(sr.get("text") or "")
                    full_md = str(sr.get("full_table_md") or "").strip()
                    t_id_val = f"{sr['filename']}:t{sr['table_id']}" if sr.get("table_id") is not None else ""
                    tbl_text = f"{cap}\n{md_body}".strip() if cap and cap not in md_body else md_body
                    results.append(
                        {
                            "cid": f"table::{sr['filename']}_u{uid}",
                            "unit_id": uid,
                            "chunk_index": None,
                            "text": tbl_text or f"[Table in section '{sr.get('section') or 'General'}']",
                            "parent_text": full_md,
                            "prev_text": "",
                            "next_text": "",
                            "page_no": int(sr["page_no"]),
                            "bbox": bbox,
                            "bboxes": [bbox] if bbox else [],
                            "section": str(sr.get("section") or ""),
                            "paper_id": str(sr["filename"]),
                            "paper_title": str(sr["title"] or sr["filename"]),
                            "table_id": t_id_val,
                            "full_table_md": full_md,
                            "is_row_group": True,
                            "table_markdown": "\n\n".join(tables_list[:2]) if tables_list else (md_body or None),
                            "figure_captions": [],
                            "signals": sorted(sigs),
                            "score": round(float(fused_scores[uid]), 6),
                        }
                    )
                    continue

                u_row = conn.execute(
                    """
                    SELECT u.id, u.doc_id, u.parent_id, u.table_id, u.kind, u.ordinal, u.page_no, u.section, u.text,
                           d.filename, d.title, dt.caption AS table_caption, dt.markdown AS full_table_md
                    FROM units u
                    JOIN documents d ON d.id = u.doc_id
                    LEFT JOIN doc_tables dt ON dt.id = u.table_id
                    WHERE u.id = ?
                    """,
                    (uid,),
                ).fetchone()
                if u_row is None:
                    continue

                if str(u_row["kind"]) == "row_group":
                    box_rows = conn.execute(
                        "SELECT x0, y0, x1, y1 FROM unit_boxes WHERE unit_id = ? ORDER BY seq ASC",
                        (uid,),
                    ).fetchall()
                    bboxes = [[float(b["x0"]), float(b["y0"]), float(b["x1"]), float(b["y1"])] for b in box_rows]
                    union_box = bboxes[0] if bboxes else []
                    cap = str(u_row["table_caption"] or "").strip()
                    md_body = str(u_row["text"] or "")
                    full_md = str(u_row["full_table_md"] or "").strip()
                    t_id_val = f"{u_row['filename']}:t{u_row['table_id']}" if u_row["table_id"] is not None else ""
                    sigs.add("table")
                    results.append(
                        {
                            "cid": f"{u_row['filename']}_rg{uid}",
                            "unit_id": uid,
                            "chunk_index": None,
                            "text": f"{cap}\n{md_body}".strip() if cap and cap not in md_body else md_body,
                            "parent_text": full_md,
                            "prev_text": "",
                            "next_text": "",
                            "page_no": int(u_row["page_no"]),
                            "bbox": union_box,
                            "bboxes": bboxes,
                            "section": str(u_row["section"] or ""),
                            "paper_id": str(u_row["filename"]),
                            "paper_title": str(u_row["title"] or u_row["filename"]),
                            "table_id": t_id_val,
                            "full_table_md": full_md,
                            "is_row_group": True,
                            "table_markdown": md_body,
                            "figure_captions": [],
                            "signals": sorted(sigs),
                            "score": round(float(fused_scores[uid]), 6),
                        }
                    )
                    continue

                doc_id = int(u_row["doc_id"])
                ord_i = int(u_row["ordinal"])
                pno = int(u_row["page_no"])
                parent_text = ""
                if u_row["parent_id"] is not None:
                    pr = conn.execute(
                        "SELECT text FROM units WHERE id = ? LIMIT 1",
                        (int(u_row["parent_id"]),),
                    ).fetchone()
                    if pr is not None:
                        parent_text = str(pr["text"] or "")

                prev_row = conn.execute(
                    "SELECT text FROM units WHERE doc_id = ? AND kind = 'child' AND ordinal = ? LIMIT 1",
                    (doc_id, ord_i - 1),
                ).fetchone()
                next_row = conn.execute(
                    "SELECT text FROM units WHERE doc_id = ? AND kind = 'child' AND ordinal = ? LIMIT 1",
                    (doc_id, ord_i + 1),
                ).fetchone()
                prev_text = str(prev_row["text"]) if prev_row else ""
                next_text = str(next_row["text"]) if next_row else ""
                if not parent_text:
                    parent_text = "\n\n".join(x for x in (prev_text, str(u_row["text"]), next_text) if x)
                else:
                    sigs.add("parent_window")
                if prev_text:
                    sigs.add("graph_prev")
                if next_text:
                    sigs.add("graph_next")

                has_vec_rg = conn.execute(
                    """
                    SELECT 1 FROM units u
                    JOIN vectors v ON v.unit_id = u.id
                    WHERE u.doc_id = ? AND u.page_no = ? AND u.kind = 'row_group'
                    LIMIT 1
                    """,
                    (doc_id, pno),
                ).fetchone() is not None
                if not has_vec_rg:
                    pg_tbls = conn.execute(
                        "SELECT markdown FROM doc_tables WHERE doc_id = ? AND page_no = ? ORDER BY id ASC LIMIT 2",
                        (doc_id, pno),
                    ).fetchall()
                    for tr in pg_tbls:
                        md = str(tr["markdown"])
                        if md and md not in tables_list:
                            tables_list.append(md)
                            sigs.add("graph_table")

                pg_figs = conn.execute(
                    "SELECT text FROM units WHERE doc_id = ? AND kind = 'figure' AND page_no = ? ORDER BY ordinal ASC LIMIT 3",
                    (doc_id, pno),
                ).fetchall()
                figs_list = [str(fr["text"]) for fr in pg_figs if fr["text"]]
                if figs_list:
                    sigs.add("graph_figure")

                box_rows = conn.execute(
                    "SELECT x0, y0, x1, y1 FROM unit_boxes WHERE unit_id = ? ORDER BY seq ASC",
                    (uid,),
                ).fetchall()
                bboxes = [[float(b["x0"]), float(b["y0"]), float(b["x1"]), float(b["y1"])] for b in box_rows]
                if len(bboxes) > 1:
                    union_box = [
                        min(b[0] for b in bboxes),
                        min(b[1] for b in bboxes),
                        max(b[2] for b in bboxes),
                        max(b[3] for b in bboxes),
                    ]
                elif bboxes:
                    union_box = bboxes[0]
                else:
                    union_box = []

                results.append(
                    {
                        "cid": f"{u_row['filename']}_c{ord_i}",
                        "unit_id": uid,
                        "chunk_index": ord_i,
                        "text": str(u_row["text"]),
                        "parent_text": parent_text,
                        "prev_text": prev_text,
                        "next_text": next_text,
                        "page_no": pno,
                        "bbox": union_box,
                        "bboxes": bboxes,
                        "section": str(u_row["section"] or ""),
                        "paper_id": str(u_row["filename"]),
                        "paper_title": str(u_row["title"] or u_row["filename"]),
                        "table_markdown": "\n\n".join(tables_list[:2]) if tables_list else None,
                        "figure_captions": figs_list[:3],
                        "signals": sorted(sigs),
                        "score": round(float(fused_scores[uid]), 6),
                    }
                )
        return results

    def get_page_one_chunks(self, paper_ids: list[str]) -> list[dict]:
        """Return the first child chunk (page_no=1, lowest ordinal) per requested paper as abstract anchors."""
        if not paper_ids:
            return []
        out: list[dict] = []
        with self._connect() as conn:
            for pid in paper_ids:
                row = conn.execute(
                    """
                    SELECT u.id, u.doc_id, u.ordinal, u.page_no, u.section, u.text,
                           d.filename, d.title
                    FROM units u
                    JOIN documents d ON d.id = u.doc_id
                    WHERE d.filename = ? AND u.kind = 'child' AND u.page_no = 1
                    ORDER BY u.ordinal ASC
                    LIMIT 1
                    """,
                    (pid,),
                ).fetchone()
                if row is None:
                    continue
                uid = int(row["id"])
                box_rows = conn.execute(
                    "SELECT x0, y0, x1, y1 FROM unit_boxes WHERE unit_id = ? ORDER BY seq ASC",
                    (uid,),
                ).fetchall()
                bboxes = [[float(b["x0"]), float(b["y0"]), float(b["x1"]), float(b["y1"])] for b in box_rows]
                union_box = (
                    [
                        min(b[0] for b in bboxes),
                        min(b[1] for b in bboxes),
                        max(b[2] for b in bboxes),
                        max(b[3] for b in bboxes),
                    ]
                    if len(bboxes) > 1
                    else (bboxes[0] if bboxes else [])
                )
                out.append(
                    {
                        "cid": f"{row['filename']}_c{row['ordinal']}",
                        "unit_id": uid,
                        "chunk_index": int(row["ordinal"]),
                        "text": str(row["text"]),
                        "parent_text": "",
                        "prev_text": "",
                        "next_text": "",
                        "page_no": 1,
                        "bbox": union_box,
                        "bboxes": bboxes,
                        "section": str(row["section"] or ""),
                        "paper_id": str(row["filename"]),
                        "paper_title": str(row["title"] or row["filename"]),
                        "table_markdown": None,
                        "figure_captions": [],
                        "signals": ["abstract_anchor"],
                        "score": 0.5,
                    }
                )
        return out

    def retrieve_global(self) -> list[dict]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT filename, title, summary_json FROM documents ORDER BY filename ASC"
            ).fetchall()
        out = []
        for r in rows:
            s = json.loads(r["summary_json"] or "{}")
            out.append(
                {
                    "paper_id": str(r["filename"]),
                    "title": str(r["title"] or r["filename"]),
                    "methodology": s.get("methodology") or "",
                    "benchmarks": s.get("benchmarks") or "",
                    "key_findings": s.get("key_findings") or "",
                    "findings": s.get("findings") or "",
                }
            )
        log_event("retrieve.global_sqlite", "ok", papers=len(out))
        return out

    def graph_snapshot(self, *, min_shared: int = 2) -> dict:
        with self._connect() as conn:
            c_rows = conn.execute(
                """
                SELECT e.id AS eid, e.name, e.kind, d.filename
                FROM mentions m
                JOIN entities e ON e.id = m.entity_id
                JOIN documents d ON d.id = m.doc_id
                """
            ).fetchall()
            a_rows = conn.execute("SELECT entity_id, alias_norm FROM entity_aliases").fetchall()
            r_rows = conn.execute(
                """
                SELECT r.ref_key, r.label, d.filename
                FROM refs r
                JOIN documents d ON d.id = r.doc_id
                """
            ).fetchall()
            l_rows = conn.execute(
                """
                SELECT ds.filename AS source, dt.filename AS target, l.via, l.link_type, l.weight
                FROM doc_links l
                JOIN documents ds ON ds.id = l.source_id
                JOIN documents dt ON dt.id = l.target_id
                ORDER BY l.weight DESC, ds.filename ASC, dt.filename ASC
                """
            ).fetchall()

        aliases_by_eid: dict[int, set[str]] = {}
        for ar in a_rows:
            aliases_by_eid.setdefault(int(ar["entity_id"]), set()).add(str(ar["alias_norm"]))

        c_map: dict[tuple[str, str], tuple[str, set[str], set[str]]] = {}
        for r in c_rows:
            key = (str(r["name"]).lower(), str(r["kind"]))
            al_set = aliases_by_eid.get(int(r["eid"]), set())
            entry = c_map.get(key)
            if entry is None:
                c_map[key] = (str(r["name"]), {str(r["filename"])}, set(al_set))
            else:
                entry[1].add(str(r["filename"]))
                entry[2].update(al_set)
        shared_concepts = [
            {"name": name, "kind": kind, "papers": sorted(pids), "aliases": sorted(als)}
            for (_nm, kind), (name, pids, als) in c_map.items()
            if len(pids) >= min_shared
        ]
        shared_concepts.sort(key=lambda x: (-len(x["papers"]), x["kind"], x["name"]))

        r_map: dict[str, tuple[str, set[str]]] = {}
        for r in r_rows:
            rk = str(r["ref_key"])
            entry = r_map.get(rk)
            if entry is None:
                r_map[rk] = (str(r["label"]), {str(r["filename"])})
            else:
                entry[1].add(str(r["filename"]))
        shared_citations = [
            {"key": k, "label": lbl, "papers": sorted(pids)}
            for k, (lbl, pids) in r_map.items()
            if len(pids) >= min_shared
        ]
        shared_citations.sort(key=lambda x: (-len(x["papers"]), x["label"]))

        direct_citations = [
            {
                "source": str(r["source"]),
                "target": str(r["target"]),
                "via": str(r["via"] or ""),
                "link_type": str(r["link_type"] or "cites"),
                "weight": float(r["weight"] or 1.0),
            }
            for r in l_rows
        ]
        outgoing: dict[str, list[dict]] = {}
        incoming: dict[str, list[dict]] = {}
        for edge in direct_citations:
            outgoing.setdefault(edge["source"], []).append(
                {"target": edge["target"], "via": edge["via"], "link_type": edge["link_type"], "weight": edge["weight"]}
            )
            incoming.setdefault(edge["target"], []).append(
                {"source": edge["source"], "via": edge["via"], "link_type": edge["link_type"], "weight": edge["weight"]}
            )
        shared_refs: dict[str, list[str]] = {}
        for ref in shared_citations[:60]:
            lbl = ref["label"] or ref["key"]
            for pid in ref["papers"]:
                shared_refs.setdefault(pid, []).append(lbl)
        return {
            "shared_concepts": shared_concepts[:60],
            "shared_citations": shared_citations[:60],
            "direct_citations": direct_citations,
            "outgoing_citations": outgoing,
            "incoming_citations": incoming,
            "shared_references": shared_refs,
        }

    def query_cross_paper_graph(self, query_terms: list[str], *, paper_ids: set[str] | None = None) -> dict:
        pid_set = set(paper_ids) if paper_ids else None
        terms = [t.lower() for t in query_terms if len(t) >= 2]
        snap = self.graph_snapshot(min_shared=2)
        paper_hits: dict[str, int] = {}

        if terms:
            term_set = set(terms)
            with self._connect() as conn:
                c_rows = conn.execute(
                    """
                    SELECT e.id AS eid, e.norm, e.kind, e.name, d.filename, ea.alias_norm
                    FROM mentions m
                    JOIN entities e ON e.id = m.entity_id
                    JOIN documents d ON d.id = m.doc_id
                    LEFT JOIN entity_aliases ea ON ea.entity_id = e.id
                    """
                ).fetchall()
                r_rows = conn.execute(
                    """
                    SELECT r.ref_key, r.label, r.surname, r.year, d.filename
                    FROM refs r
                    JOIN documents d ON d.id = r.doc_id
                    """
                ).fetchall()

            c_map: dict[tuple[str, str], tuple[str, set[str]]] = {}
            for r in c_rows:
                fn = str(r["filename"])
                if pid_set and fn not in pid_set:
                    continue
                norm = str(r["norm"])
                alias_norm = str(r["alias_norm"] or "")
                matched = any(
                    t == norm
                    or (alias_norm and t == alias_norm)
                    or (len(t) >= 4 and (t in norm or norm in t))
                    for t in terms
                )
                if matched:
                    key = (norm, str(r["kind"]))
                    entry = c_map.get(key)
                    if entry is None:
                        c_map[key] = (str(r["name"]), {fn})
                    else:
                        entry[1].add(fn)
            shared_concepts = sorted(
                [{"name": n, "kind": k, "papers": sorted(ps)} for (_nm, k), (n, ps) in c_map.items()],
                key=lambda x: (-len(x["papers"]), x["name"]),
            )[:25]

            r_map: dict[str, tuple[str, str, str, set[str]]] = {}
            for r in r_rows:
                fn = str(r["filename"])
                if pid_set and fn not in pid_set:
                    continue
                sn = str(r["surname"] or "").lower()
                yr = str(r["year"] or "")
                if sn in term_set or yr in term_set:
                    rk = str(r["ref_key"])
                    entry = r_map.get(rk)
                    if entry is None:
                        r_map[rk] = (str(r["label"]), sn, yr, {fn})
                    else:
                        entry[3].add(fn)
            exact = [
                {"key": k, "label": lb, "papers": sorted(ps)}
                for k, (lb, sn, yr, ps) in r_map.items()
                if sn in term_set and yr in term_set
            ]
            raw = [{"key": k, "label": lb, "papers": sorted(ps)} for k, (lb, _, _, ps) in r_map.items()]
            shared_citations = sorted(exact if exact else raw, key=lambda x: (-len(x["papers"]), x["label"]))[:25]
        else:
            shared_concepts = [
                c for c in snap["shared_concepts"]
                if not pid_set or len(set(c["papers"]) & pid_set) >= 2
            ]
            shared_citations = [
                r for r in snap["shared_citations"]
                if not pid_set or len(set(r["papers"]) & pid_set) >= 2
            ]

        direct_citations = [
            d for d in snap["direct_citations"]
            if not pid_set or (d["source"] in pid_set or d["target"] in pid_set)
        ]
        for c in shared_concepts:
            for pid in c["papers"]:
                paper_hits[pid] = paper_hits.get(pid, 0) + 1
        for r in shared_citations:
            for pid in r["papers"]:
                paper_hits[pid] = paper_hits.get(pid, 0) + 2
        if not terms or (not shared_concepts and not shared_citations):
            for d in direct_citations:
                paper_hits[d["source"]] = paper_hits.get(d["source"], 0) + 2
                paper_hits[d["target"]] = paper_hits.get(d["target"], 0) + 2
        else:
            direct_citations = [
                d for d in direct_citations
                if d["source"] in paper_hits and d["target"] in paper_hits
            ]

        matched_papers = [pid for pid, _ in sorted(paper_hits.items(), key=lambda x: (-x[1], x[0]))]
        return {
            "shared_concepts": shared_concepts,
            "shared_citations": shared_citations,
            "direct_citations": direct_citations,
            "matched_papers": matched_papers,
        }
