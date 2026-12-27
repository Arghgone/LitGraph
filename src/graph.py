"""Unified tri-index graph store: Neo4j when reachable, otherwise local offline store (optimized)."""

from __future__ import annotations

import hashlib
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

from src.config import FASTEMBED_CACHE_DIR, get_settings
from src.paths import LOCAL_GRAPH_DIR, ensure_dirs
from src.telemetry import log_event, tcp_probe, timed_span
from src.workspaces import get_workspace_paths

EMBED_DIM = 384

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can", "did", "do",
    "does", "for", "from", "had", "has", "have", "how", "i", "in", "is", "it", "me", "my",
    "of", "on", "or", "tell", "that", "the", "their", "them", "these", "this", "to", "was",
    "we", "what", "when", "where", "which", "who", "why", "will", "with", "would", "you",
}

TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*")
UNICODE_ESC_RE = re.compile(r"\\u([0-9a-fA-F]{4})")


def _char_ngrams(text: str, *, n_min: int = 3, n_max: int = 5, max_grams: int = 600) -> set[str]:
    """Extract normalized character n-grams (3..5) for typo- and substring-tolerant sparse search."""
    cleaned = re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()
    if not cleaned:
        return set()
    grams: set[str] = set()
    for word in cleaned.split():
        if len(word) < n_min:
            continue
        padded = f"<{word}>"
        wlen = len(padded)
        for n in range(n_min, n_max + 1):
            if wlen < n:
                break
            for i in range(wlen - n + 1):
                grams.add(padded[i : i + n])
                if len(grams) >= max_grams:
                    return grams
    return grams


def _embedder(model_name: str | None = None) -> TextEmbedding:
    """Load query-time TextEmbedding strictly on CPU using persistent FastEmbed cache."""
    resolved = model_name or get_settings().embed_model
    FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    threads = min(4, max(2, (os.cpu_count() or 4) // 2))
    with timed_span("embed.model_load", model=resolved, threads=threads, cuda=False):
        try:
            return TextEmbedding(
                model_name=resolved,
                cache_dir=str(FASTEMBED_CACHE_DIR),
                threads=threads,
                providers=["CPUExecutionProvider"],
            )
        except Exception:
            return TextEmbedding(
                model_name=resolved,
                cache_dir=str(FASTEMBED_CACHE_DIR),
                threads=threads,
            )


def embed_texts(embedder: TextEmbedding, texts: list[str], *, batch_size: int = 16) -> list[list[float]]:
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

    def existing_embeddings_by_hash(self) -> dict[str, list[float]]:
        """Return cached chunk text SHA-1 -> embedding vector when available."""
        return {}

    def paper_catalog(self) -> list[dict]:
        raise NotImplementedError

    def index_json(self, data: dict, *, save: bool = True) -> None:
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

    def graph_snapshot(self, *, min_shared: int = 2) -> dict:
        raise NotImplementedError

    def query_cross_paper_graph(self, query_terms: list[str], *, paper_ids: set[str] | None = None) -> dict:
        raise NotImplementedError

    def reload(self) -> None:
        return

    def clear_all(self) -> None:
        raise NotImplementedError

    def delete_paper(self, paper_id: str) -> None:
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
                s.run("CREATE CONSTRAINT concept_uid IF NOT EXISTS FOR (c:Concept) REQUIRE c.uid IS UNIQUE")
                s.run("CREATE CONSTRAINT citation_key IF NOT EXISTS FOR (r:CitationRef) REQUIRE r.key IS UNIQUE")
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
                    "MATCH (n) WHERE n:Paper OR n:Chunk OR n:Table OR n:Figure OR n:PaperSummary OR n:PaperRef OR n:Concept OR n:CitationRef "
                    "DETACH DELETE n"
                )

    def delete_paper(self, paper_id: str) -> None:
        with timed_span("neo4j.delete_paper", paper_id=paper_id):
            with self.driver.session() as s:
                for rel in ("CONTAINS", "HAS_TABLE", "HAS_FIGURE", "HAS_SUMMARY", "CITES"):
                    s.run(f"MATCH (p:Paper {{id: $id}})-[:{rel}]->(n) DETACH DELETE n", id=paper_id)
                s.run("MATCH (p:Paper {id: $id}) DETACH DELETE p", id=paper_id)
                s.run("MATCH (n) WHERE (n:Concept OR n:CitationRef) AND NOT ()-->(n) DELETE n")

    def indexed_paper_ids(self) -> set[str]:
        with self.driver.session() as s:
            rows = s.run("MATCH (p:Paper) RETURN p.id AS id")
            return {r["id"] for r in rows if r["id"]}

    def paper_catalog(self) -> list[dict]:
        with self.driver.session() as s:
            rows = s.run(
                """
                MATCH (p:Paper)
                OPTIONAL MATCH (p)-[:HAS_SUMMARY]->(sm:PaperSummary)
                RETURN p.id AS paper_id,
                       coalesce(p.title, p.id) AS title,
                       coalesce(sm.findings, '') AS findings
                ORDER BY p.id ASC
                """
            )
            return [r.data() for r in rows]

    def index_json(self, data: dict, *, save: bool = True) -> None:
        incoming_model = str(data.get("embed_model") or "").strip()
        if incoming_model:
            if self.data.get("chunks") and self.embed_model and incoming_model != self.embed_model:
                self.data["chunks"] = []
                self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)
            self.embed_model = incoming_model
            self.data["embed_model"] = self.embed_model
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

        from src.kg import detect_internal_paper_citations, extract_citations, extract_concepts

        concepts = extract_concepts(data)
        citations = extract_citations(data)
        catalog = self.paper_catalog()
        internal_links = detect_internal_paper_citations(file_name, data, citations, catalog)

        concept_rows = [
            {"uid": f"{c['kind']}::{c['norm']}", "name": c["name"], "norm": c["norm"], "kind": c["kind"], "count": c["count"]}
            for c in concepts
        ]
        citation_rows = [
            {
                "key": r["key"],
                "label": r["label"],
                "surname": r["surname"],
                "year": r["year"],
                "arxiv_id": r.get("arxiv_id") or "",
            }
            for r in citations
        ]

        with timed_span(
            "neo4j.index_write",
            file=file_name,
            chunks=len(chunk_rows),
            tables=len(table_rows),
            figures=len(figure_rows),
            refs=len(ref_rows),
            concepts=len(concept_rows),
            citations=len(citation_rows),
            internal_links=len(internal_links),
        ):
            with self.driver.session() as s:
                for rel in ("CONTAINS", "HAS_TABLE", "HAS_FIGURE", "HAS_SUMMARY", "CITES"):
                    s.run(f"MATCH (p:Paper {{id: $id}})-[:{rel}]->(n) DETACH DELETE n", id=file_name)
                s.run("MATCH (p:Paper {id: $id})-[r:USES_CONCEPT|CITES_REF|CITES_PAPER]->() DELETE r", id=file_name)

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

                if concept_rows:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS c
                        MERGE (co:Concept {uid: c.uid})
                        SET co.name = c.name,
                            co.norm = c.norm,
                            co.kind = c.kind
                        MERGE (p)-[rel:USES_CONCEPT]->(co)
                        SET rel.count = c.count
                        """,
                        pid=file_name,
                        rows=concept_rows,
                    )

                if citation_rows:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS r
                        MERGE (cr:CitationRef {key: r.key})
                        SET cr.label = r.label,
                            cr.surname = r.surname,
                            cr.year = r.year,
                            cr.arxiv_id = CASE WHEN r.arxiv_id <> '' THEN r.arxiv_id ELSE coalesce(cr.arxiv_id, '') END
                        MERGE (p)-[:CITES_REF]->(cr)
                        """,
                        pid=file_name,
                        rows=citation_rows,
                    )

                if internal_links:
                    s.run(
                        """
                        MATCH (p:Paper {id: $pid})
                        UNWIND $rows AS lnk
                        MATCH (t:Paper {id: lnk.target_id})
                        MERGE (p)-[rel:CITES_PAPER]->(t)
                        SET rel.via = lnk.via
                        """,
                        pid=file_name,
                        rows=internal_links,
                    )

                s.run("MATCH (n) WHERE (n:Concept OR n:CitationRef) AND NOT ()-->(n) DELETE n")

        print(
            f"Indexed to Neo4j: {file_name} "
            f"[{len(chunk_rows)} chunks, {len(table_rows)} tables, {len(figure_rows)} figures, "
            f"{len(concept_rows)} concepts, {len(citation_rows)} cites]",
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

    def graph_snapshot(self, *, min_shared: int = 2) -> dict:
        with self.driver.session() as s:
            c_rows = list(
                s.run(
                    """
                    MATCH (p:Paper)-[:USES_CONCEPT]->(c:Concept)
                    WITH c, collect(DISTINCT p.id) AS papers
                    WHERE size(papers) >= $min_shared
                    RETURN c.name AS name, c.kind AS kind, papers
                    ORDER BY size(papers) DESC, c.kind ASC, c.name ASC
                    LIMIT 60
                    """,
                    min_shared=min_shared,
                )
            )
            r_rows = list(
                s.run(
                    """
                    MATCH (p:Paper)-[:CITES_REF]->(r:CitationRef)
                    WITH r, collect(DISTINCT p.id) AS papers
                    WHERE size(papers) >= $min_shared
                    RETURN r.key AS key, r.label AS label, papers
                    ORDER BY size(papers) DESC, r.label ASC
                    LIMIT 60
                    """,
                    min_shared=min_shared,
                )
            )
            d_rows = list(
                s.run(
                    """
                    MATCH (p:Paper)-[rel:CITES_PAPER]->(t:Paper)
                    RETURN p.id AS source, t.id AS target, coalesce(rel.via, '') AS via
                    ORDER BY p.id ASC, t.id ASC
                    """
                )
            )
        direct_citations = [r.data() for r in d_rows]
        shared_citations = [r.data() for r in r_rows]
        outgoing_citations: dict[str, list[dict]] = {}
        incoming_citations: dict[str, list[dict]] = {}
        for edge in direct_citations:
            src_p, dst_p = edge.get("source"), edge.get("target")
            if src_p and dst_p:
                outgoing_citations.setdefault(src_p, []).append({"target": dst_p, "via": edge.get("via", "")})
                incoming_citations.setdefault(dst_p, []).append({"source": src_p, "via": edge.get("via", "")})
        shared_references: dict[str, list[str]] = {}
        for ref in shared_citations:
            lbl = ref.get("label") or ref.get("key") or ""
            for pid in ref.get("papers") or []:
                if lbl:
                    shared_references.setdefault(pid, []).append(lbl)
        return {
            "shared_concepts": [r.data() for r in c_rows],
            "shared_citations": shared_citations,
            "direct_citations": direct_citations,
            "outgoing_citations": outgoing_citations,
            "incoming_citations": incoming_citations,
            "shared_references": shared_references,
        }

    def query_cross_paper_graph(self, query_terms: list[str], *, paper_ids: set[str] | None = None) -> dict:
        pid_list = sorted(paper_ids) if paper_ids else None
        terms = [t.lower() for t in query_terms if len(t) >= 2]
        snap = self.graph_snapshot(min_shared=2)
        paper_hits: dict[str, int] = {}

        if terms:
            with self.driver.session() as s:
                mc = list(
                    s.run(
                        """
                        MATCH (p:Paper)-[:USES_CONCEPT]->(c:Concept)
                        WHERE ($pids IS NULL OR p.id IN $pids)
                          AND ANY(t IN $terms WHERE c.norm CONTAINS t OR t CONTAINS c.norm)
                        WITH c, collect(DISTINCT p.id) AS papers
                        RETURN c.name AS name, c.kind AS kind, papers
                        ORDER BY size(papers) DESC, c.name ASC
                        LIMIT 25
                        """,
                        pids=pid_list,
                        terms=terms,
                    )
                )
                mr = list(
                    s.run(
                        """
                        MATCH (p:Paper)-[:CITES_REF]->(r:CitationRef)
                        WHERE ($pids IS NULL OR p.id IN $pids)
                          AND ANY(t IN $terms WHERE r.surname = t OR r.year = t)
                        WITH r, collect(DISTINCT p.id) AS papers
                        RETURN r.key AS key, r.label AS label, r.surname AS surname, r.year AS year, papers
                        ORDER BY size(papers) DESC, r.label ASC
                        LIMIT 25
                        """,
                        pids=pid_list,
                        terms=terms,
                    )
                )
            shared_concepts = [x.data() for x in mc]
            # Prefer exact (surname AND year) citation matches when query specifies both
            raw_cites = [x.data() for x in mr]
            term_set = set(terms)
            exact_cites = [c for c in raw_cites if c.get("surname") in term_set and c.get("year") in term_set]
            shared_citations = [
                {"key": c["key"], "label": c["label"], "papers": c["papers"]}
                for c in (exact_cites if exact_cites else raw_cites)
            ]
        else:
            shared_concepts = [
                c for c in snap["shared_concepts"]
                if not pid_list or len(set(c["papers"]) & set(pid_list)) >= 2
            ]
            shared_citations = [
                r for r in snap["shared_citations"]
                if not pid_list or len(set(r["papers"]) & set(pid_list)) >= 2
            ]

        direct_citations = [
            d for d in snap["direct_citations"]
            if not pid_list or (d["source"] in pid_list or d["target"] in pid_list)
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

    def close(self) -> None:
        self.driver.close()


class LocalBackend(GraphBackend):
    name = "local"

    def __init__(self, workspace_id: str | None = None):
        ensure_dirs()
        self._workspace_id = workspace_id
        lg_dir = get_workspace_paths(workspace_id)["local_graph"]
        self.path = lg_dir / "store.json"
        self.emb_path = lg_dir / "embeddings.npy"
        self.embed_model: str = get_settings().embed_model
        self.data: dict[str, Any] = {"papers": {}, "chunks": [], "tables": [], "figures": [], "embed_model": self.embed_model}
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
        lg_dir = get_workspace_paths(self._workspace_id)["local_graph"]
        self.path = lg_dir / "store.json"
        self.emb_path = lg_dir / "embeddings.npy"
        self.data = {"papers": {}, "chunks": [], "tables": [], "figures": []}
        self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)

        if self.path.exists():
            with timed_span("local_store.load") as meta:
                loaded = json.loads(self.path.read_text(encoding="utf-8"))
                self.data.update(loaded)
                self.data.setdefault("figures", [])
                self.data.setdefault("paper_concepts", {})
                self.data.setdefault("paper_citations", {})
                self.data.setdefault("paper_links", [])
                chunks = self.data["chunks"]
                stored_model = str(loaded.get("embed_model") or "").strip()
                if chunks and stored_model:
                    self.embed_model = stored_model
                else:
                    self.embed_model = get_settings().embed_model
                self.data["embed_model"] = self.embed_model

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

        self._tbl_tokens = [
            tokenize(f"{t.get('section', '')} {t.get('row_index_text') or t['markdown']}")
            for t in tables
        ]
        self._tbl_bm25 = BM25Okapi(self._tbl_tokens) if self._tbl_tokens else None

        # Corpus-derived character 3-5 gram sparse inverted index over chunks + table rows + paper URLs
        self._char_ngram_index: dict[str, list[int]] = {}
        self._char_ngram_lens: list[int] = [0] * len(chunks)
        if chunks:
            tbl_text_by_page: dict[tuple[str, int], list[str]] = {}
            for t in tables:
                key = (t["paper_id"], int(t["page_no"]))
                tbl_text_by_page.setdefault(key, []).append(t.get("row_index_text") or t.get("markdown") or "")
            urls_by_paper: dict[str, str] = {}
            for pid, pmeta in (self.data.get("papers") or {}).items():
                u_list = [
                    str(u.get("url") if isinstance(u, dict) else u)
                    for u in (pmeta.get("urls") or [])
                ]
                if u_list:
                    urls_by_paper[pid] = " ".join(u_list)

            max_df = max(4, int(len(chunks) * 0.60))
            for idx, c in enumerate(chunks):
                pid = c["paper_id"]
                pno = int(c["page_no"])
                tbl_extra = " ".join(tbl_text_by_page.get((pid, pno), []))
                url_extra = urls_by_paper.get(pid, "")
                blob = f"{c.get('section', '')} {c['text']} {tbl_extra} {url_extra}"
                grams = _char_ngrams(blob)
                self._char_ngram_lens[idx] = max(1, len(grams))
                for g in grams:
                    lst = self._char_ngram_index.get(g)
                    if lst is None:
                        self._char_ngram_index[g] = [idx]
                    elif len(lst) <= max_df:
                        lst.append(idx)
            # Prune overly ubiquitous n-grams to keep lookup fast & compact
            self._char_ngram_index = {
                g: lst for g, lst in self._char_ngram_index.items() if len(lst) <= max_df
            }

    def _save(self) -> None:
        with timed_span("local_store.save") as meta:
            emb_tmp = self.emb_path.with_name(self.emb_path.name + ".tmp")
            json_tmp = self.path.with_name(self.path.name + ".tmp")

            arr = self._emb_raw.astype(np.float32, copy=False)
            with emb_tmp.open("wb") as fh:
                np.save(fh, arr)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(emb_tmp, self.emb_path)

            self.data["embed_model"] = self.embed_model
            payload = json.dumps(self.data, ensure_ascii=False)
            with json_tmp.open("w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(json_tmp, self.path)

            meta["json_mb"] = round(self.path.stat().st_size / (1024 ** 2), 2)
            meta["npy_mb"] = round(self.emb_path.stat().st_size / (1024 ** 2), 2)
            meta["chunks"] = len(self.data["chunks"])

    def clear_all(self) -> None:
        with timed_span("local_store.clear_all"):
            self.data = {
                "papers": {}, "chunks": [], "tables": [], "figures": [],
                "paper_concepts": {}, "paper_citations": {}, "paper_links": [],
            }
            self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)
            self.path.unlink(missing_ok=True)
            self.emb_path.unlink(missing_ok=True)
            self._rebuild_search_caches()

    def delete_paper(self, paper_id: str) -> None:
        with timed_span("local_store.delete_paper", paper_id=paper_id):
            self.data["papers"].pop(paper_id, None)
            keep_idxs = [i for i, c in enumerate(self.data["chunks"]) if c.get("paper_id") != paper_id]
            self.data["chunks"] = [self.data["chunks"][i] for i in keep_idxs]
            if keep_idxs and self._emb_raw.shape[0] > 0:
                self._emb_raw = self._emb_raw[keep_idxs]
            else:
                self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)
            self.data["tables"] = [t for t in self.data["tables"] if t.get("paper_id") != paper_id]
            self.data["figures"] = [f for f in self.data["figures"] if f.get("paper_id") != paper_id]
            (self.data.get("paper_concepts") or {}).pop(paper_id, None)
            (self.data.get("paper_citations") or {}).pop(paper_id, None)
            self.data["paper_links"] = [
                lnk for lnk in (self.data.get("paper_links") or [])
                if lnk.get("source") != paper_id and lnk.get("target") != paper_id
            ]
            self._save()
            self._rebuild_search_caches()

    def init_schema(self) -> None:
        ensure_dirs()
        print("Local offline tri-index store ready (Neo4j not active).", flush=True)

    def indexed_paper_ids(self) -> set[str]:
        return set(self.data["papers"].keys())

    def existing_embeddings_by_hash(self, embed_model: str | None = None) -> dict[str, list[float]]:
        chunks = self.data.get("chunks") or []
        if not chunks or self._emb_raw.shape[0] != len(chunks):
            return {}
        if embed_model and self.embed_model and embed_model != self.embed_model:
            return {}
        out: dict[str, list[float]] = {}
        for idx, c in enumerate(chunks):
            txt = c.get("text") or ""
            if not txt:
                continue
            h = hashlib.sha1(txt.encode("utf-8")).hexdigest()
            if h not in out:
                out[h] = self._emb_raw[idx].tolist()
        return out

    def paper_catalog(self) -> list[dict]:
        return [
            {
                "paper_id": pid,
                "title": p.get("title") or pid,
                "findings": p.get("findings") or "",
                "aliases": list(p.get("aliases") or []),
                "urls": list(p.get("urls") or []),
                "doi": p.get("doi") or "",
            }
            for pid, p in sorted(self.data["papers"].items())
        ]

    def index_json(self, data: dict, *, save: bool = True) -> None:
        incoming_model = str(data.get("embed_model") or "").strip()
        if incoming_model:
            if self.data.get("chunks") and self.embed_model and incoming_model != self.embed_model:
                self.data["chunks"] = []
                self._emb_raw = np.empty((0, EMBED_DIM), dtype=np.float32)
            self.embed_model = incoming_model
            self.data["embed_model"] = self.embed_model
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
            "aliases": list(data.get("aliases") or []),
            "urls": list(data.get("urls") or []),
            "doi": data.get("doi") or "",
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
                    "bboxes": c.get("bboxes") or [],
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
                        "caption": t.get("caption", ""),
                        "needs_hybrid": bool(t.get("needs_hybrid", False)),
                        "row_index_text": t.get("row_index_text", ""),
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
        from src.kg import detect_internal_paper_citations, extract_citations, extract_concepts

        concepts = extract_concepts(data)
        citations = extract_citations(data)
        self.data.setdefault("paper_concepts", {})[file_name] = concepts
        self.data.setdefault("paper_citations", {})[file_name] = citations
        catalog = self.paper_catalog()
        links = [lnk for lnk in self.data.get("paper_links") or [] if lnk.get("source") != file_name]
        for e in detect_internal_paper_citations(file_name, data, citations, catalog):
            links.append({"source": file_name, "target": e["target_id"], "via": e["via"]})
        self.data["paper_links"] = links

        if save:
            self._save()
            self._rebuild_search_caches()
        print(
            f"Indexed to local store: {file_name} "
            f"[{len(data.get('text_chunks') or [])} chunks, "
            f"{len(data.get('tables') or [])} tables, "
            f"{len(data.get('figures') or [])} figures, "
            f"{len(concepts)} concepts, {len(citations)} cites]",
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
                    "bboxes": c.get("bboxes") or [],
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

        # 3b. Corpus-derived character 3-5 gram sparse search fused into RRF
        if self._char_ngram_index:
            t0 = time.perf_counter()
            q_grams = _char_ngrams(lexical_query or query, max_grams=240)
            if q_grams:
                n_docs = max(1, len(chunks))
                gram_scores: dict[int, float] = {}
                for g in q_grams:
                    posting = self._char_ngram_index.get(g)
                    if not posting:
                        continue
                    idf = float(np.log((n_docs + 1.0) / (len(posting) + 1.0)) + 1.0)
                    for idx in posting:
                        if allowed_set is None or idx in allowed_set:
                            gram_scores[idx] = gram_scores.get(idx, 0.0) + idf
                if gram_scores:
                    ranked_g = sorted(
                        gram_scores.items(),
                        key=lambda kv: kv[1] / (self._char_ngram_lens[kv[0]] ** 0.25),
                        reverse=True,
                    )[:pool]
                    for rank, (idx, _) in enumerate(ranked_g, start=1):
                        _register(chunks[idx], "char_ngram", rank, weight=0.85)
                    timings["char_ngram_hits"] = len(ranked_g)
            timings["char_ngram_ms"] = round((time.perf_counter() - t0) * 1000, 1)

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

    def graph_snapshot(self, *, min_shared: int = 2) -> dict:
        c_map: dict[tuple[str, str], tuple[str, set[str]]] = {}
        for pid, clist in (self.data.get("paper_concepts") or {}).items():
            for c in clist:
                key = (c["norm"], c["kind"])
                entry = c_map.get(key)
                if entry is None:
                    c_map[key] = (c["name"], {pid})
                else:
                    entry[1].add(pid)
        shared_concepts = [
            {"name": name, "kind": kind, "papers": sorted(pids)}
            for (norm, kind), (name, pids) in c_map.items()
            if len(pids) >= min_shared
        ]
        shared_concepts.sort(key=lambda x: (-len(x["papers"]), x["kind"], x["name"]))

        r_map: dict[str, tuple[str, set[str]]] = {}
        for pid, rlist in (self.data.get("paper_citations") or {}).items():
            for r in rlist:
                key = r["key"]
                entry = r_map.get(key)
                if entry is None:
                    r_map[key] = (r["label"], {pid})
                else:
                    entry[1].add(pid)
        shared_citations = [
            {"key": key, "label": label, "papers": sorted(pids)}
            for key, (label, pids) in r_map.items()
            if len(pids) >= min_shared
        ]
        shared_citations.sort(key=lambda x: (-len(x["papers"]), x["label"]))

        direct_citations = list(self.data.get("paper_links") or [])
        outgoing_citations: dict[str, list[dict]] = {}
        incoming_citations: dict[str, list[dict]] = {}
        for edge in direct_citations:
            src_p, dst_p = edge.get("source"), edge.get("target")
            if src_p and dst_p:
                outgoing_citations.setdefault(src_p, []).append({"target": dst_p, "via": edge.get("via", "")})
                incoming_citations.setdefault(dst_p, []).append({"source": src_p, "via": edge.get("via", "")})
        shared_references: dict[str, list[str]] = {}
        for ref in shared_citations[:60]:
            lbl = ref.get("label") or ref.get("key") or ""
            for pid in ref.get("papers") or []:
                if lbl:
                    shared_references.setdefault(pid, []).append(lbl)
        return {
            "shared_concepts": shared_concepts[:60],
            "shared_citations": shared_citations[:60],
            "direct_citations": direct_citations,
            "outgoing_citations": outgoing_citations,
            "incoming_citations": incoming_citations,
            "shared_references": shared_references,
        }

    def query_cross_paper_graph(self, query_terms: list[str], *, paper_ids: set[str] | None = None) -> dict:
        pid_set = set(paper_ids) if paper_ids else None
        terms = [t.lower() for t in query_terms if len(t) >= 2]
        snap = self.graph_snapshot(min_shared=2)
        paper_hits: dict[str, int] = {}

        if terms:
            term_set = set(terms)
            c_map: dict[tuple[str, str], tuple[str, set[str]]] = {}
            for pid, clist in (self.data.get("paper_concepts") or {}).items():
                if pid_set and pid not in pid_set:
                    continue
                for c in clist:
                    if any(t in c["norm"] or c["norm"] in t for t in terms):
                        key = (c["norm"], c["kind"])
                        entry = c_map.get(key)
                        if entry is None:
                            c_map[key] = (c["name"], {pid})
                        else:
                            entry[1].add(pid)
            shared_concepts = sorted(
                [{"name": n, "kind": k, "papers": sorted(p)} for (nm, k), (n, p) in c_map.items()],
                key=lambda x: (-len(x["papers"]), x["name"]),
            )[:25]

            r_map: dict[str, tuple[str, str, str, set[str]]] = {}
            for pid, rlist in (self.data.get("paper_citations") or {}).items():
                if pid_set and pid not in pid_set:
                    continue
                for r in rlist:
                    if r["surname"] in term_set or r["year"] in term_set:
                        key = r["key"]
                        entry = r_map.get(key)
                        if entry is None:
                            r_map[key] = (r["label"], r["surname"], r["year"], {pid})
                        else:
                            entry[3].add(pid)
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


def connect_backend() -> GraphBackend:
    s = get_settings()
    if not s.use_neo4j:
        log_event("backend.connect", "local_default", reason="use_neo4j_false")
        return LocalBackend()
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
