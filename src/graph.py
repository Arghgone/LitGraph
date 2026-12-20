"""Unified tri-index graph store: Neo4j when reachable, otherwise local offline store (optimized)."""

from __future__ import annotations

import json
import os
import re
import time
import traceback
from typing import Any
from urllib.parse import urlparse

import numpy as np
from fastembed import TextEmbedding
from rank_bm25 import BM25Okapi

from src.config import get_settings
from src.paths import LOCAL_GRAPH_DIR, ensure_dirs
from src.telemetry import log_event, tcp_probe, timed_span

EMBED_DIM = 384

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "did", "do",
    "does", "for", "from", "had", "has", "have", "how", "i", "in", "is", "it", "me", "my",
    "of", "on", "or", "tell", "that", "the", "their", "them", "these", "this", "to", "was",
    "we", "what", "when", "where", "which", "who", "why", "will", "with", "would", "you",
}

TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*")
UNICODE_ESC_RE = re.compile(r"\\u([0-9a-fA-F]{4})")


def _embedder() -> TextEmbedding:
    model_name = get_settings().embedding_model
    threads = min(4, max(1, (os.cpu_count() or 4) // 2))
    with timed_span("embed.model_load", model=model_name, threads=threads):
        return TextEmbedding(model_name=model_name, threads=threads)


def embed_texts(embedder: TextEmbedding, texts: list[str], *, batch_size: int = 8) -> list[list[float]]:
    if not texts:
        return []
    t0 = time.perf_counter()
    if len(texts) <= 1:
        vecs = [e.tolist() for e in embedder.embed(texts)]
    else:
        # Length-sorted micro-batches eliminate excessive ONNX padding without changing vector values
        order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
        sorted_texts = [texts[i] for i in order]
        sorted_vecs = [e.tolist() for e in embedder.embed(sorted_texts, batch_size=batch_size)]
        vecs = [[] for _ in range(len(texts))]
        for orig_i, vec in zip(order, sorted_vecs):
            vecs[orig_i] = vec

    log_event(
        "embed.encode",
        "ok",
        count=len(texts),
        batch_size=batch_size,
        elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
    )
    return vecs


def tokenize(text: str, *, drop_stopwords: bool = False) -> list[str]:
    cleaned = UNICODE_ESC_RE.sub(lambda m: chr(int(m.group(1), 16)), text or "")
    tokens = TOKEN_RE.findall(cleaned.lower())
    if drop_stopwords:
        filtered = [t for t in tokens if t not in STOPWORDS and len(t) > 1]
        if filtered:
            return filtered
    return tokens


def build_lucene_query(query: str) -> str:
    terms = tokenize(query, drop_stopwords=True)
    if not terms:
        terms = tokenize(query, drop_stopwords=False)
    seen: list[str] = []
    for t in terms:
        clean = re.sub(r"[^a-z0-9._-]", "", t)
        if clean and clean not in seen:
            seen.append(clean)
    return " ".join(seen[:40])


def wrrf(rank: int, weight: float = 1.0, k: int = 60) -> float:
    return weight / (k + rank)


class GraphBackend:
    name = "base"

    def init_schema(self) -> None:
        raise NotImplementedError

    def indexed_paper_ids(self) -> set[str]:
        raise NotImplementedError

    def index_json(self, data: dict) -> None:
        raise NotImplementedError

    def retrieve_local(
        self,
        query: str,
        q_emb: list[float],
        top_k: int = 6,
        *,
        paper_ids: set[str] | None = None,
        lexical_query: str | None = None,
    ) -> list[dict]:
        raise NotImplementedError

    def retrieve_global(self) -> list[dict]:
        raise NotImplementedError

    def reload(self) -> None:
        return

    def clear_all(self) -> None:
        raise NotImplementedError

    def close(self) -> None:
        return


class Neo4jBackend(GraphBackend):
    name = "neo4j"

    def __init__(self, driver):
        self.driver = driver
        self._ensure_schema()

    def _ensure_schema(self) -> None:
        try:
            self.init_schema(quiet=True)
        except Exception as exc:
            log_event("neo4j.ensure_schema", "error", error=f"{type(exc).__name__}: {exc}", status="error")

    def init_schema(self, *, quiet: bool = False) -> None:
        with timed_span("neo4j.init_schema"):
            with self.driver.session() as s:
                s.run("CREATE CONSTRAINT paper_id IF NOT EXISTS FOR (p:Paper) REQUIRE p.id IS UNIQUE")
                s.run("CREATE CONSTRAINT chunk_id IF NOT EXISTS FOR (c:Chunk) REQUIRE c.id IS UNIQUE")
                s.run("CREATE CONSTRAINT table_id IF NOT EXISTS FOR (t:Table) REQUIRE t.id IS UNIQUE")
                s.run("CREATE CONSTRAINT figure_id IF NOT EXISTS FOR (f:Figure) REQUIRE f.id IS UNIQUE")
                s.run(
                    """
                    CREATE VECTOR INDEX chunk_embeddings IF NOT EXISTS
                    FOR (c:Chunk) ON (c.embedding)
                    OPTIONS {indexConfig: {
                      `vector.dimensions`: 384,
                      `vector.similarity_function`: 'cosine'
                    }}
                    """
                )
                s.run(
                    """
                    CREATE FULLTEXT INDEX chunk_text_search IF NOT EXISTS
                    FOR (c:Chunk) ON EACH [c.text]
                    """
                )
                s.run(
                    """
                    CREATE FULLTEXT INDEX table_text_search IF NOT EXISTS
                    FOR (t:Table) ON EACH [t.markdown, t.section]
                    """
                )
        if not quiet:
            print("Neo4j tri-index schema ready (vector + chunk/table fulltext + graph constraints).", flush=True)

    def clear_all(self) -> None:
        with timed_span("neo4j.clear_all"):
            with self.driver.session() as s:
                s.run(
                    "MATCH (n) WHERE n:Paper OR n:Chunk OR n:Table OR n:Figure OR n:PaperSummary OR n:PaperRef "
                    "DETACH DELETE n"
                )

    def indexed_paper_ids(self) -> set[str]:
        with self.driver.session() as s:
            rows = s.run("MATCH (p:Paper) RETURN p.id AS id")
            return {r["id"] for r in rows if r["id"]}

    def index_json(self, data: dict) -> None:
        file_name = data["file_name"]
        chunks = data.get("text_chunks") or []
        tables = data.get("tables") or []
        figures = data.get("figures") or []
        references = data.get("references") or []
        card = data.get("summary_card") or {}
        title = data.get("title") or file_name

        chunk_rows = [
            {
                "id": f"{file_name}_c{i}",
                "chunk_index": int(c.get("chunk_index", i)),
                "text": c["text"],
                "page_no": int(c.get("page_no") or 1),
                "bbox": c.get("bbox") or [],
                "section": c.get("section") or "",
                "embedding": c["embedding"],
            }
            for i, c in enumerate(chunks)
        ]
        next_pairs = [
            {"a": chunk_rows[i]["id"], "b": chunk_rows[i + 1]["id"]}
            for i in range(len(chunk_rows) - 1)
        ]
        table_rows = [
            {
                "id": f"{file_name}_t{j}",
                "markdown": t.get("markdown") or "",
                "page_no": int(t.get("page_no") or 1),
                "bbox": t.get("bbox") or [],
                "section": t.get("section") or "",
            }
            for j, t in enumerate(tables)
            if (t.get("markdown") or "").strip()
        ]
        figure_rows = [
            {
                "id": f"{file_name}_f{k}",
                "caption": f.get("caption") or "",
                "page_no": int(f.get("page_no") or 1),
                "bbox": f.get("bbox") or [],
                "section": f.get("section") or "",
            }
            for k, f in enumerate(figures)
            if (f.get("caption") or "").strip()
        ]
        ref_rows = [
            {"text": r.get("text") or "", "page_no": int(r.get("page_no") or 1)}
            for r in references[:150]
            if (r.get("text") or "").strip()
        ]

        with timed_span(
            "neo4j.index_write",
            file=file_name,
            chunks=len(chunk_rows),
            tables=len(table_rows),
            figures=len(figure_rows),
            refs=len(ref_rows),
        ):
            with self.driver.session() as s:
                for rel in ("CONTAINS", "HAS_TABLE", "HAS_FIGURE", "HAS_SUMMARY", "CITES"):
                    s.run(f"MATCH (p:Paper {{id: $id}})-[:{rel}]->(n) DETACH DELETE n", id=file_name)

                s.run(
                    """
                    MERGE (p:Paper {id: $id})
                    SET p.title = $title,
                        p.parser_mode = $parser_mode
                    MERGE (sm:PaperSummary {paper_id: $id})
                    SET sm.findings = $findings,
                        sm.methodology = $methodology,
                        sm.benchmarks = $benchmarks,
                        sm.key_findings = $key_findings
                    MERGE (p)-[:HAS_SUMMARY]->(sm)
                    """,
                    id=file_name,
                    title=title,
                    parser_mode=data.get("parser_mode") or "unknown",
                    findings=card.get("findings") or "",
                    methodology=card.get("methodology") or "",
                    benchmarks=card.get("benchmarks") or "",
                    key_findings=card.get("key_findings") or "",
                )

                if chunk_rows:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS c
                        MERGE (ck:Chunk {id: c.id})
                        SET ck.chunk_index = c.chunk_index,
                            ck.text = c.text,
                            ck.page_no = c.page_no,
                            ck.bbox = c.bbox,
                            ck.section = c.section,
                            ck.embedding = c.embedding
                        MERGE (p)-[:CONTAINS]->(ck)
                        """,
                        pid=file_name,
                        rows=chunk_rows,
                    )

                if next_pairs:
                    s.run(
                        """
                        UNWIND $pairs AS pair
                        MATCH (a:Chunk {id: pair.a}), (b:Chunk {id: pair.b})
                        MERGE (a)-[:NEXT_CHUNK]->(b)
                        """,
                        pairs=next_pairs,
                    )

                if table_rows:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS t
                        MERGE (tbl:Table {id: t.id})
                        SET tbl.markdown = t.markdown,
                            tbl.page_no = t.page_no,
                            tbl.bbox = t.bbox,
                            tbl.section = t.section
                        MERGE (p)-[:HAS_TABLE]->(tbl)
                        WITH p, tbl
                        MATCH (p)-[:CONTAINS]->(ck:Chunk)
                        WHERE ck.page_no = tbl.page_no
                        WITH tbl, ck
                        ORDER BY ck.chunk_index ASC
                        WITH tbl, collect(ck)[0..4] AS nearby
                        UNWIND nearby AS c
                        MERGE (c)-[:HAS_TABLE]->(tbl)
                        """,
                        pid=file_name,
                        rows=table_rows,
                    )

                if figure_rows:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS f
                        MERGE (fig:Figure {id: f.id})
                        SET fig.caption = f.caption,
                            fig.page_no = f.page_no,
                            fig.bbox = f.bbox,
                            fig.section = f.section
                        MERGE (p)-[:HAS_FIGURE]->(fig)
                        WITH p, fig
                        MATCH (p)-[:CONTAINS]->(ck:Chunk)
                        WHERE ck.page_no = fig.page_no
                        WITH fig, ck
                        ORDER BY ck.chunk_index ASC
                        WITH fig, collect(ck)[0..3] AS nearby
                        UNWIND nearby AS c
                        MERGE (c)-[:HAS_FIGURE]->(fig)
                        """,
                        pid=file_name,
                        rows=figure_rows,
                    )

                if ref_rows:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS r
                        CREATE (ref:PaperRef {text: r.text, page_no: r.page_no})
                        MERGE (p)-[:CITES]->(ref)
                        """,
                        pid=file_name,
                        rows=ref_rows,
                    )

        print(
            f"Indexed to Neo4j: {file_name} "
            f"[{len(chunk_rows)} chunks, {len(table_rows)} tables, {len(figure_rows)} figures]",
            flush=True,
        )

    def retrieve_local(
        self,
        query: str,
        q_emb: list[float],
        top_k: int = 6,
        *,
        paper_ids: set[str] | None = None,
        lexical_query: str | None = None,
    ) -> list[dict]:
        pool = max(top_k * 4, 15)
        lucene_q = build_lucene_query(lexical_query or query)
        pid_list = sorted(paper_ids) if paper_ids else None
        fused: dict[str, dict[str, Any]] = {}
        timings: dict[str, Any] = {
            "backend": "neo4j",
            "scoped_papers": pid_list,
            "lucene_q": lucene_q,
            "vec_hits": 0,
            "ft_hits": 0,
            "tbl_hits": 0,
        }
        t_all = time.perf_counter()

        def _register(cid: str, rec: dict, signal: str, rank: int, weight: float) -> None:
            entry = fused.get(cid)
            if entry is None:
                entry = {
                    "cid": cid,
                    "chunk_index": rec.get("chunk_index"),
                    "text": rec.get("text") or "",
                    "page_no": rec.get("page_no") or 1,
                    "bbox": rec.get("bbox") or [],
                    "section": rec.get("section") or "",
                    "paper_id": rec.get("paper_id") or "",
                    "paper_title": rec.get("paper_title") or rec.get("paper_id") or "",
                    "tables": [],
                    "figures": [],
                    "prev_text": "",
                    "next_text": "",
                    "signals": set(),
                    "score": 0.0,
                }
                fused[cid] = entry
            entry["score"] += wrrf(rank, weight=weight)
            entry["signals"].add(signal)
            if rec.get("table_markdown") and rec["table_markdown"] not in entry["tables"]:
                entry["tables"].append(rec["table_markdown"])

        with self.driver.session() as s:
            t0 = time.perf_counter()
            if pid_list:
                try:
                    vec_rows = list(
                        s.run(
                            """
                            MATCH (p:Paper)-[:CONTAINS]->(chunk:Chunk)
                            WHERE p.id IN $pids AND chunk.embedding IS NOT NULL
                            WITH p, chunk, vector.similarity.cosine(chunk.embedding, $vec) AS score
                            ORDER BY score DESC
                            LIMIT $k
                            RETURN chunk.id AS cid, chunk.chunk_index AS chunk_index,
                                   chunk.text AS text, chunk.page_no AS page_no,
                                   chunk.bbox AS bbox, chunk.section AS section,
                                   p.id AS paper_id, p.title AS paper_title, score
                            """,
                            pids=pid_list,
                            vec=q_emb,
                            k=pool,
                        )
                    )
                except Exception:
                    vec_rows = list(
                        s.run(
                            """
                            CALL db.index.vector.queryNodes('chunk_embeddings', $wide_k, $vec)
                            YIELD node AS chunk, score
                            MATCH (p:Paper)-[:CONTAINS]->(chunk)
                            WHERE p.id IN $pids
                            RETURN chunk.id AS cid, chunk.chunk_index AS chunk_index,
                                   chunk.text AS text, chunk.page_no AS page_no,
                                   chunk.bbox AS bbox, chunk.section AS section,
                                   p.id AS paper_id, p.title AS paper_title, score
                            LIMIT $k
                            """,
                            wide_k=max(pool * 10, 300),
                            vec=q_emb,
                            pids=pid_list,
                            k=pool,
                        )
                    )
            else:
                vec_rows = list(
                    s.run(
                        """
                        CALL db.index.vector.queryNodes('chunk_embeddings', $k, $vec)
                        YIELD node AS chunk, score
                        MATCH (p:Paper)-[:CONTAINS]->(chunk)
                        RETURN chunk.id AS cid, chunk.chunk_index AS chunk_index,
                               chunk.text AS text, chunk.page_no AS page_no,
                               chunk.bbox AS bbox, chunk.section AS section,
                               p.id AS paper_id, p.title AS paper_title, score
                        """,
                        k=pool,
                        vec=q_emb,
                    )
                )
            timings["vector_ms"] = round((time.perf_counter() - t0) * 1000, 1)
            timings["vec_hits"] = len(vec_rows)
            for rank, row in enumerate(vec_rows, start=1):
                rec = row.data()
                _register(rec["cid"], rec, "semantic", rank, weight=1.0)

            if lucene_q:
                t0 = time.perf_counter()
                try:
                    ft_rows = list(
                        s.run(
                            """
                            CALL db.index.fulltext.queryNodes('chunk_text_search', $q)
                            YIELD node AS chunk, score
                            MATCH (p:Paper)-[:CONTAINS]->(chunk)
                            WHERE ($pids IS NULL OR p.id IN $pids)
                            RETURN chunk.id AS cid, chunk.chunk_index AS chunk_index,
                                   chunk.text AS text, chunk.page_no AS page_no,
                                   chunk.bbox AS bbox, chunk.section AS section,
                                   p.id AS paper_id, p.title AS paper_title, score
                            LIMIT $k
                            """,
                            q=lucene_q,
                            pids=pid_list,
                            k=pool,
                        )
                    )
                    timings["ft_hits"] = len(ft_rows)
                    for rank, row in enumerate(ft_rows, start=1):
                        rec = row.data()
                        _register(rec["cid"], rec, "keyword", rank, weight=1.15)
                except Exception as exc:
                    timings["ft_error"] = f"{type(exc).__name__}: {exc}"
                timings["lucene_ms"] = round((time.perf_counter() - t0) * 1000, 1)

                t0 = time.perf_counter()
                try:
                    tbl_rows = list(
                        s.run(
                            """
                            CALL db.index.fulltext.queryNodes('table_text_search', $q)
                            YIELD node AS tbl, score
                            MATCH (p:Paper)-[:HAS_TABLE]->(tbl)
                            WHERE ($pids IS NULL OR p.id IN $pids)
                            OPTIONAL MATCH (chunk:Chunk)-[:HAS_TABLE]->(tbl)
                            WITH p, tbl, score, collect(chunk)[0] AS chunk
                            RETURN tbl.id AS tid, tbl.markdown AS table_markdown,
                                   tbl.page_no AS tbl_page, tbl.bbox AS tbl_bbox,
                                   tbl.section AS tbl_section,
                                   p.id AS paper_id, p.title AS paper_title,
                                   chunk.id AS cid, chunk.chunk_index AS chunk_index,
                                   chunk.text AS text, chunk.page_no AS page_no,
                                   chunk.bbox AS bbox, chunk.section AS section,
                                   score
                            LIMIT $k
                            """,
                            q=lucene_q,
                            pids=pid_list,
                            k=max(top_k * 2, 8),
                        )
                    )
                    timings["tbl_hits"] = len(tbl_rows)
                    for rank, row in enumerate(tbl_rows, start=1):
                        rec = row.data()
                        if rec.get("cid"):
                            _register(rec["cid"], rec, "table", rank, weight=0.95)
                        else:
                            synth_id = f"table::{rec['tid']}"
                            _register(
                                synth_id,
                                {
                                    "text": f"[Table in section '{rec.get('tbl_section') or 'General'}']",
                                    "page_no": rec.get("tbl_page") or 1,
                                    "bbox": rec.get("tbl_bbox") or [],
                                    "section": rec.get("tbl_section") or "",
                                    "paper_id": rec.get("paper_id") or "",
                                    "paper_title": rec.get("paper_title") or "",
                                    "table_markdown": rec.get("table_markdown"),
                                },
                                "table",
                                rank,
                                weight=0.95,
                            )
                except Exception as exc:
                    timings["tbl_error"] = f"{type(exc).__name__}: {exc}"
                timings["table_ms"] = round((time.perf_counter() - t0) * 1000, 1)

            ranked = sorted(fused.values(), key=lambda r: r["score"], reverse=True)[:top_k]

            chunk_ids = [r["cid"] for r in ranked if not r["cid"].startswith("table::")]
            t0 = time.perf_counter()
            if chunk_ids:
                exp_rows = list(
                    s.run(
                        """
                        UNWIND $cids AS cid
                        MATCH (p:Paper)-[:CONTAINS]->(chunk:Chunk {id: cid})
                        OPTIONAL MATCH (prev:Chunk)-[:NEXT_CHUNK]->(chunk)
                        OPTIONAL MATCH (chunk)-[:NEXT_CHUNK]->(next:Chunk)
                        WITH cid, p, chunk, prev.text AS prev_text, next.text AS next_text
                        OPTIONAL MATCH (chunk)-[:HAS_TABLE]->(t:Table)
                        WITH cid, p, chunk, prev_text, next_text,
                             collect(DISTINCT t.markdown)[0..2] AS tables
                        OPTIONAL MATCH (chunk)-[:HAS_FIGURE]->(f:Figure)
                        RETURN cid, prev_text, next_text, tables,
                               collect(DISTINCT f.caption)[0..3] AS figures
                        """,
                        cids=chunk_ids,
                    )
                )
                exp_map = {row["cid"]: row.data() for row in exp_rows}
                for rec in ranked:
                    exp = exp_map.get(rec["cid"])
                    if not exp:
                        continue
                    if exp.get("prev_text"):
                        rec["prev_text"] = exp["prev_text"]
                        rec["signals"].add("graph_prev")
                    if exp.get("next_text"):
                        rec["next_text"] = exp["next_text"]
                        rec["signals"].add("graph_next")
                    for md in exp.get("tables") or []:
                        if md and md not in rec["tables"]:
                            rec["tables"].append(md)
                            rec["signals"].add("graph_table")
                    for cap in exp.get("figures") or []:
                        if cap and cap not in rec["figures"]:
                            rec["figures"].append(cap)
                            rec["signals"].add("graph_figure")
            timings["expand_1hop_ms"] = round((time.perf_counter() - t0) * 1000, 1)

        timings["elapsed_ms"] = round((time.perf_counter() - t_all) * 1000, 1)
        log_event("retrieve.backend", "ok", **timings)
        return [self._finalize_record(r) for r in ranked]

    @staticmethod
    def _finalize_record(rec: dict) -> dict:
        tables = [t for t in rec.get("tables") or [] if t]
        figures = [f for f in rec.get("figures") or [] if f]
        return {
            "cid": rec["cid"],
            "chunk_index": rec.get("chunk_index"),
            "text": rec["text"],
            "prev_text": rec.get("prev_text") or "",
            "next_text": rec.get("next_text") or "",
            "page_no": rec["page_no"],
            "bbox": rec.get("bbox") or [],
            "section": rec.get("section") or "",
            "paper_id": rec["paper_id"],
            "paper_title": rec.get("paper_title") or rec["paper_id"],
            "table_markdown": "\n\n".join(tables[:2]) if tables else None,
            "figure_captions": figures[:3],
            "signals": sorted(rec.get("signals") or []),
            "score": round(float(rec.get("score") or 0.0), 6),
        }

    def retrieve_global(self) -> list[dict]:
        with timed_span("retrieve.global_neo4j") as meta:
            with self.driver.session() as s:
                rows = s.run(
                    """
                    MATCH (p:Paper)-[:HAS_SUMMARY]->(s:PaperSummary)
                    RETURN p.id AS paper_id, p.title AS title,
                           s.methodology AS methodology,
                           s.benchmarks AS benchmarks,
                           s.key_findings AS key_findings,
                           s.findings AS findings
                    ORDER BY p.id ASC
                    """
                )
                out = [r.data() for r in rows]
                meta["papers"] = len(out)
                return out

    def close(self) -> None:
        self.driver.close()


class LocalBackend(GraphBackend):
    name = "local"

    def __init__(self):
        ensure_dirs()
        self.path = LOCAL_GRAPH_DIR / "store.json"
        self.emb_path = LOCAL_GRAPH_DIR / "embeddings.npy"
        self.data: dict[str, Any] = {"papers": {}, "chunks": [], "tables": [], "figures": []}
        self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)
        self._emb_norm = np.empty((0, EMBED_DIM), dtype=np.float32)
        self._by_pos: dict[tuple[str, int], dict] = {}
        self._tables_by_page: dict[tuple[str, int], list[str]] = {}
        self._figs_by_page: dict[tuple[str, int], list[str]] = {}
        self._chunks_by_page: dict[tuple[str, int], list[dict]] = {}
        self._doc_tokens: list[list[str]] = []
        self._bm25: BM25Okapi | None = None
        self._tbl_tokens: list[list[str]] = []
        self._tbl_bm25: BM25Okapi | None = None
        self.reload()

    def reload(self) -> None:
        self.data = {"papers": {}, "chunks": [], "tables": [], "figures": []}
        self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)

        if self.path.exists():
            with timed_span("local_store.load") as meta:
                loaded = json.loads(self.path.read_text(encoding="utf-8"))
                self.data.update(loaded)
                self.data.setdefault("figures", [])
                chunks = self.data["chunks"]

                if self.emb_path.exists():
                    arr = np.load(self.emb_path).astype(np.float32, copy=False)
                    if arr.ndim == 2 and arr.shape[0] == len(chunks):
                        self._emb_raw = arr
                if self._emb_raw.shape[0] != len(chunks):
                    inline = [c.pop("embedding", None) for c in chunks]
                    if chunks and all(v is not None for v in inline):
                        self._emb_raw = np.asarray(inline, dtype=np.float32)
                    else:
                        self._emb_raw = np.zeros((len(chunks), EMBED_DIM), dtype=np.float32)
                else:
                    for c in chunks:
                        c.pop("embedding", None)

                meta["size_mb"] = round(self.path.stat().st_size / (1024 ** 2), 2)
                meta["emb_mb"] = round(self.emb_path.stat().st_size / (1024 ** 2), 2) if self.emb_path.exists() else 0.0
                meta["papers"] = len(self.data["papers"])
                meta["chunks"] = len(chunks)

        self._rebuild_search_caches()

    def _rebuild_search_caches(self) -> None:
        chunks = self.data["chunks"]
        tables = self.data["tables"]
        figures = self.data["figures"]

        if len(chunks) > 0 and self._emb_raw.shape[0] == len(chunks):
            norms = np.linalg.norm(self._emb_raw, axis=1, keepdims=True)
            norms[norms == 0.0] = 1.0
            self._emb_norm = self._emb_raw / norms
        else:
            self._emb_norm = np.empty((0, EMBED_DIM), dtype=np.float32)

        self._by_pos = {(c["paper_id"], int(c.get("chunk_index", -1))): c for c in chunks}
        self._tables_by_page = {}
        for t in tables:
            self._tables_by_page.setdefault((t["paper_id"], int(t["page_no"])), []).append(t["markdown"])
        self._figs_by_page = {}
        for f in figures:
            self._figs_by_page.setdefault((f["paper_id"], int(f["page_no"])), []).append(f["caption"])
        self._chunks_by_page = {}
        for c in chunks:
            self._chunks_by_page.setdefault((c["paper_id"], int(c["page_no"])), []).append(c)

        self._doc_tokens = [tokenize(f"{c.get('section', '')} {c['text']}") for c in chunks]
        self._bm25 = BM25Okapi(self._doc_tokens) if self._doc_tokens else None

        self._tbl_tokens = [tokenize(f"{t.get('section', '')} {t['markdown']}") for t in tables]
        self._tbl_bm25 = BM25Okapi(self._tbl_tokens) if self._tbl_tokens else None

    def _save(self) -> None:
        with timed_span("local_store.save") as meta:
            np.save(self.emb_path, self._emb_raw.astype(np.float32, copy=False))
            self.path.write_text(json.dumps(self.data, ensure_ascii=False), encoding="utf-8")
            meta["json_mb"] = round(self.path.stat().st_size / (1024 ** 2), 2)
            meta["npy_mb"] = round(self.emb_path.stat().st_size / (1024 ** 2), 2)
            meta["chunks"] = len(self.data["chunks"])

    def clear_all(self) -> None:
        with timed_span("local_store.clear_all"):
            self.data = {"papers": {}, "chunks": [], "tables": [], "figures": []}
            self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)
            self.path.unlink(missing_ok=True)
            self.emb_path.unlink(missing_ok=True)
            self._rebuild_search_caches()

    def init_schema(self) -> None:
        ensure_dirs()
        print("Local offline tri-index store ready (Neo4j not active).", flush=True)

    def indexed_paper_ids(self) -> set[str]:
        return set(self.data["papers"].keys())

    def index_json(self, data: dict) -> None:
        file_name = data["file_name"]
        keep_idxs = [i for i, c in enumerate(self.data["chunks"]) if c.get("paper_id") != file_name]
        self.data["chunks"] = [self.data["chunks"][i] for i in keep_idxs]
        if keep_idxs and self._emb_raw.shape[0] > 0:
            kept_embs = self._emb_raw[keep_idxs]
        else:
            kept_embs = np.empty((0, EMBED_DIM), dtype=np.float32)

        self.data["tables"] = [t for t in self.data["tables"] if t.get("paper_id") != file_name]
        self.data["figures"] = [f for f in self.data["figures"] if f.get("paper_id") != file_name]

        card = data.get("summary_card") or {}
        self.data["papers"][file_name] = {
            "id": file_name,
            "title": data.get("title") or file_name,
            "parser_mode": data.get("parser_mode") or "unknown",
            **card,
        }

        new_embs: list[list[float]] = []
        for i, c in enumerate(data.get("text_chunks") or []):
            self.data["chunks"].append(
                {
                    "id": f"{file_name}_c{i}",
                    "chunk_index": int(c.get("chunk_index", i)),
                    "paper_id": file_name,
                    "text": c["text"],
                    "page_no": int(c.get("page_no") or 1),
                    "bbox": c.get("bbox") or [],
                    "section": c.get("section") or "",
                }
            )
            new_embs.append(c["embedding"])

        if new_embs:
            new_arr = np.asarray(new_embs, dtype=np.float32)
            self._emb_raw = np.vstack([kept_embs, new_arr]) if kept_embs.shape[0] > 0 else new_arr
        else:
            self._emb_raw = kept_embs

        for j, t in enumerate(data.get("tables") or []):
            if (t.get("markdown") or "").strip():
                self.data["tables"].append(
                    {
                        "id": f"{file_name}_t{j}",
                        "paper_id": file_name,
                        "markdown": t["markdown"],
                        "page_no": int(t.get("page_no") or 1),
                        "bbox": t.get("bbox") or [],
                        "section": t.get("section") or "",
                    }
                )
        for k, f in enumerate(data.get("figures") or []):
            if (f.get("caption") or "").strip():
                self.data["figures"].append(
                    {
                        "id": f"{file_name}_f{k}",
                        "paper_id": file_name,
                        "caption": f["caption"],
                        "page_no": int(f.get("page_no") or 1),
                        "bbox": f.get("bbox") or [],
                        "section": f.get("section") or "",
                    }
                )
        self._save()
        self._rebuild_search_caches()
        print(
            f"Indexed to local store: {file_name} "
            f"[{len(data.get('text_chunks') or [])} chunks, "
            f"{len(data.get('tables') or [])} tables, "
            f"{len(data.get('figures') or [])} figures]",
            flush=True,
        )

    def retrieve_local(
        self,
        query: str,
        q_emb: list[float],
        top_k: int = 6,
        *,
        paper_ids: set[str] | None = None,
        lexical_query: str | None = None,
    ) -> list[dict]:
        chunks = self.data["chunks"]
        if not chunks:
            return []

        t_all = time.perf_counter()
        pool = max(top_k * 4, 15)
        q_vec = np.asarray(q_emb, dtype=np.float32)
        q_norm_val = float(np.linalg.norm(q_vec)) or 1.0
        q_unit = q_vec / q_norm_val
        q_tokens = tokenize(lexical_query or query, drop_stopwords=True) or tokenize(lexical_query or query)

        if paper_ids:
            allowed_idxs = [i for i, c in enumerate(chunks) if c["paper_id"] in paper_ids]
            if not allowed_idxs:
                return []
            allowed_set = set(allowed_idxs)
        else:
            allowed_idxs = None
            allowed_set = None

        timings: dict[str, Any] = {
            "backend": "local",
            "scoped_papers": sorted(paper_ids) if paper_ids else None,
            "q_tokens": q_tokens[:12],
            "chunks_total": len(allowed_idxs) if allowed_idxs is not None else len(chunks),
            "tables_total": len(self.data["tables"]),
        }

        fused: dict[str, dict[str, Any]] = {}

        def _register(c: dict, signal: str, rank: int, weight: float, extra_table: str | None = None) -> None:
            cid = c["id"]
            entry = fused.get(cid)
            if entry is None:
                paper = self.data["papers"].get(c["paper_id"]) or {}
                entry = {
                    "cid": cid,
                    "chunk_index": c.get("chunk_index"),
                    "text": c["text"],
                    "page_no": c["page_no"],
                    "bbox": c.get("bbox") or [],
                    "section": c.get("section") or "",
                    "paper_id": c["paper_id"],
                    "paper_title": paper.get("title") or c["paper_id"],
                    "tables": [],
                    "figures": [],
                    "prev_text": "",
                    "next_text": "",
                    "signals": set(),
                    "score": 0.0,
                }
                fused[cid] = entry
            entry["score"] += wrrf(rank, weight=weight)
            entry["signals"].add(signal)
            if extra_table and extra_table not in entry["tables"]:
                entry["tables"].append(extra_table)

        # 1. Vectorized cosine similarity (scoped if paper_ids set)
        t0 = time.perf_counter()
        if allowed_idxs is not None:
            sub_scores = self._emb_norm[allowed_idxs] @ q_unit
            order = np.argsort(sub_scores)[::-1][:pool]
            top_vec_idxs = [allowed_idxs[int(i)] for i in order]
            top1_cos = float(sub_scores[order[0]]) if len(order) else 0.0
        else:
            cos_scores = self._emb_norm @ q_unit
            order = np.argsort(cos_scores)[::-1][:pool]
            top_vec_idxs = [int(i) for i in order]
            top1_cos = float(cos_scores[order[0]]) if len(order) else 0.0
        timings["vector_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        timings["vec_top1_cos"] = round(top1_cos, 4)
        for rank, idx in enumerate(top_vec_idxs, start=1):
            _register(chunks[idx], "semantic", rank, weight=1.0)

        # 2. Cached BM25 lexical search on chunks (scoped if paper_ids set)
        if q_tokens and self._bm25 is not None:
            t0 = time.perf_counter()
            scores = self._bm25.get_scores(q_tokens)
            positive_idxs = [
                int(i)
                for i in np.argsort(scores)[::-1]
                if scores[i] > 0.0 and (allowed_set is None or int(i) in allowed_set)
            ]
            if not positive_idxs:
                q_set = set(q_tokens)
                cand = allowed_idxs if allowed_idxs is not None else range(len(self._doc_tokens))
                overlaps = [(idx, len(q_set.intersection(self._doc_tokens[idx]))) for idx in cand]
                positive_idxs = [idx for idx, cnt in sorted(overlaps, key=lambda x: x[1], reverse=True) if cnt > 0]
            timings["bm25_ms"] = round((time.perf_counter() - t0) * 1000, 1)
            timings["bm25_hits"] = len(positive_idxs)

            for rank, idx in enumerate(positive_idxs[:pool], start=1):
                _register(chunks[idx], "keyword", rank, weight=1.15)

            # 3. Cached BM25 lexical search on tables (scoped if paper_ids set)
            tables = self.data["tables"]
            if tables and self._tbl_bm25 is not None:
                t0 = time.perf_counter()
                tbl_scores = self._tbl_bm25.get_scores(q_tokens)
                pos_tbl = [
                    int(i)
                    for i in np.argsort(tbl_scores)[::-1]
                    if tbl_scores[i] > 0.0 and (paper_ids is None or tables[int(i)]["paper_id"] in paper_ids)
                ]
                if not pos_tbl:
                    q_set = set(q_tokens)
                    overlaps = [
                        (i, len(q_set.intersection(self._tbl_tokens[i])))
                        for i in range(len(tables))
                        if paper_ids is None or tables[i]["paper_id"] in paper_ids
                    ]
                    pos_tbl = [i for i, cnt in sorted(overlaps, key=lambda x: x[1], reverse=True) if cnt > 0]
                timings["table_ms"] = round((time.perf_counter() - t0) * 1000, 1)
                timings["tbl_hits"] = len(pos_tbl)

                for rank, tidx in enumerate(pos_tbl[: max(top_k * 2, 8)], start=1):
                    tbl = tables[tidx]
                    page_chunks = self._chunks_by_page.get((tbl["paper_id"], int(tbl["page_no"]))) or []
                    if page_chunks:
                        _register(page_chunks[0], "table", rank, weight=0.95, extra_table=tbl["markdown"])
                    else:
                        synth = {
                            "id": f"table::{tbl['id']}",
                            "chunk_index": None,
                            "paper_id": tbl["paper_id"],
                            "text": f"[Table in section '{tbl.get('section') or 'General'}']",
                            "page_no": tbl["page_no"],
                            "bbox": tbl.get("bbox") or [],
                            "section": tbl.get("section") or "",
                        }
                        _register(synth, "table", rank, weight=0.95, extra_table=tbl["markdown"])

        ranked = sorted(fused.values(), key=lambda r: r["score"], reverse=True)[:top_k]

        # 4. 1-hop graph expansion
        t0 = time.perf_counter()
        for rec in ranked:
            pid = rec["paper_id"]
            cidx = rec.get("chunk_index")
            if isinstance(cidx, int):
                prev_c = self._by_pos.get((pid, cidx - 1))
                next_c = self._by_pos.get((pid, cidx + 1))
                if prev_c:
                    rec["prev_text"] = prev_c["text"]
                    rec["signals"].add("graph_prev")
                if next_c:
                    rec["next_text"] = next_c["text"]
                    rec["signals"].add("graph_next")

            page_key = (pid, int(rec["page_no"]))
            for md in self._tables_by_page.get(page_key, [])[:2]:
                if md not in rec["tables"]:
                    rec["tables"].append(md)
                    rec["signals"].add("graph_table")
            for cap in self._figs_by_page.get(page_key, [])[:3]:
                if cap not in rec["figures"]:
                    rec["figures"].append(cap)
                    rec["signals"].add("graph_figure")
        timings["expand_1hop_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        timings["elapsed_ms"] = round((time.perf_counter() - t_all) * 1000, 1)
        log_event("retrieve.backend", "ok", **timings)

        return [Neo4jBackend._finalize_record(r) for r in ranked]

    def retrieve_global(self) -> list[dict]:
        out = []
        for pid in sorted(self.data["papers"].keys()):
            p = self.data["papers"][pid]
            out.append(
                {
                    "paper_id": pid,
                    "title": p.get("title"),
                    "methodology": p.get("methodology"),
                    "benchmarks": p.get("benchmarks"),
                    "key_findings": p.get("key_findings"),
                    "findings": p.get("findings"),
                }
            )
        log_event("retrieve.global_local", "ok", papers=len(out))
        return out


def connect_backend() -> GraphBackend:
    s = get_settings()
    if not (s.neo4j_uri and s.neo4j_user and s.neo4j_password):
        log_event("backend.connect", "local", reason="neo4j_env_unset")
        return LocalBackend()

    parsed = urlparse(s.neo4j_uri)
    host = parsed.hostname or "127.0.0.1"
    if host == "localhost":
        host = "127.0.0.1"
    port = parsed.port or 7687
    probe = tcp_probe(host, port, timeout=0.25)

    if not probe["open"]:
        log_event(
            "backend.connect",
            "neo4j_unreachable_fallback_local",
            uri=s.neo4j_uri,
            tcp_probe=probe,
            status="warn",
        )
        print(f"Neo4j port unreachable ({probe.get('error')}); using local offline store.", flush=True)
        return LocalBackend()

    t0 = time.perf_counter()
    try:
        from neo4j import GraphDatabase

        driver = GraphDatabase.driver(
            s.neo4j_uri,
            auth=(s.neo4j_user, s.neo4j_password),
            connection_timeout=3.0,
            connection_acquisition_timeout=5.0,
        )
        driver.verify_connectivity()
        log_event(
            "backend.connect",
            "neo4j_connected",
            uri=s.neo4j_uri,
            tcp_ms=probe["ms"],
            auth_ms=round((time.perf_counter() - t0) * 1000, 1),
        )
        return Neo4jBackend(driver)
    except Exception as exc:
        log_event(
            "backend.connect",
            "neo4j_driver_error_fallback_local",
            uri=s.neo4j_uri,
            auth_ms=round((time.perf_counter() - t0) * 1000, 1),
            error=f"{type(exc).__name__}: {exc}",
            traceback=traceback.format_exc()[-1200:],
            status="error",
        )
        print(f"Neo4j unavailable ({exc}); using local offline store.", flush=True)
    return LocalBackend()
