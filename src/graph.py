"""Unified tri-index graph store: Neo4j when reachable, otherwise local offline store."""

from __future__ import annotations

import json
import re
from typing import Any

import numpy as np
from fastembed import TextEmbedding
from rank_bm25 import BM25Okapi

from src.config import get_settings
from src.paths import LOCAL_GRAPH_DIR, ensure_dirs

EMBED_DIM = 384

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "did", "do", "does",
    "for", "from", "how", "i", "in", "is", "it", "me", "my", "of", "on", "or",
    "tell", "that", "the", "their", "them", "these", "this", "to", "was", "we",
    "what", "when", "where", "which", "who", "why", "will", "with", "would", "you",
}

TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_.][a-z0-9]+)*")


def _embedder() -> TextEmbedding:
    return TextEmbedding(model_name=get_settings().embedding_model)


def embed_texts(embedder: TextEmbedding, texts: list[str]) -> list[list[float]]:
    if not texts:
        return []
    return [e.tolist() for e in embedder.embed(texts)]


def tokenize(text: str, *, drop_stopwords: bool = False) -> list[str]:
    tokens = TOKEN_RE.findall((text or "").lower())
    if drop_stopwords:
        filtered = [t for t in tokens if t not in STOPWORDS and len(t) > 1]
        if filtered:
            return filtered
    return tokens


def build_lucene_query(query: str) -> str:
    """Sanitize a user query into safe lowercase Lucene terms (no operator crashes)."""
    terms = tokenize(query, drop_stopwords=True)
    if not terms:
        terms = tokenize(query, drop_stopwords=False)
    # Deduplicate preserving order; cap length for fast Lucene execution
    seen: list[str] = []
    for t in terms:
        clean = re.sub(r"[^a-z0-9._-]", "", t)
        if clean and clean not in seen:
            seen.append(clean)
    return " ".join(seen[:16])


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom == 0.0:
        return 0.0
    return float(np.dot(a, b) / denom)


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

    def retrieve_local(self, query: str, q_emb: list[float], top_k: int = 6) -> list[dict]:
        raise NotImplementedError

    def retrieve_global(self) -> list[dict]:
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
        except Exception:
            pass

    def init_schema(self, *, quiet: bool = False) -> None:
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
            print("Neo4j tri-index schema ready (vector + chunk/table fulltext + graph constraints).")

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

        with self.driver.session() as s:
            # Separate cleanup queries avoid Cartesian products on large papers
            for rel in ("CONTAINS", "HAS_TABLE", "HAS_FIGURE", "HAS_SUMMARY", "CITES"):
                s.run(
                    f"MATCH (p:Paper {{id: $id}})-[:{rel}]->(n) DETACH DELETE n",
                    id=file_name,
                )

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
            f"[{len(chunk_rows)} chunks, {len(table_rows)} tables, {len(figure_rows)} figures]"
        )

    def retrieve_local(self, query: str, q_emb: list[float], top_k: int = 6) -> list[dict]:
        pool = max(top_k * 4, 15)
        lucene_q = build_lucene_query(query)
        fused: dict[str, dict[str, Any]] = {}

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
            # 1. Semantic HNSW vector search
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
            for rank, row in enumerate(vec_rows, start=1):
                rec = row.data()
                _register(rec["cid"], rec, "semantic", rank, weight=1.0)

            # 2. Exact lexical Lucene search on chunks
            if lucene_q:
                try:
                    ft_rows = list(
                        s.run(
                            """
                            CALL db.index.fulltext.queryNodes('chunk_text_search', $q)
                            YIELD node AS chunk, score
                            MATCH (p:Paper)-[:CONTAINS]->(chunk)
                            RETURN chunk.id AS cid, chunk.chunk_index AS chunk_index,
                                   chunk.text AS text, chunk.page_no AS page_no,
                                   chunk.bbox AS bbox, chunk.section AS section,
                                   p.id AS paper_id, p.title AS paper_title, score
                            LIMIT $k
                            """,
                            q=lucene_q,
                            k=pool,
                        )
                    )
                    for rank, row in enumerate(ft_rows, start=1):
                        rec = row.data()
                        _register(rec["cid"], rec, "keyword", rank, weight=1.15)
                except Exception:
                    pass

                # 3. Direct lexical search on extracted Markdown tables
                try:
                    tbl_rows = list(
                        s.run(
                            """
                            CALL db.index.fulltext.queryNodes('table_text_search', $q)
                            YIELD node AS tbl, score
                            MATCH (p:Paper)-[:HAS_TABLE]->(tbl)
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
                            k=max(top_k * 2, 8),
                        )
                    )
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
                except Exception:
                    pass

            ranked = sorted(fused.values(), key=lambda r: r["score"], reverse=True)[:top_k]

            # 4. 1-hop graph expansion for winning chunks (adjacent narrative + tables + figures)
            chunk_ids = [r["cid"] for r in ranked if not r["cid"].startswith("table::")]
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
            return [r.data() for r in rows]

    def close(self) -> None:
        self.driver.close()


class LocalBackend(GraphBackend):
    name = "local"

    def __init__(self):
        ensure_dirs()
        self.path = LOCAL_GRAPH_DIR / "store.json"
        self.data: dict[str, Any] = {"papers": {}, "chunks": [], "tables": [], "figures": []}
        if self.path.exists():
            loaded = json.loads(self.path.read_text(encoding="utf-8"))
            self.data.update(loaded)
            self.data.setdefault("figures", [])

    def _save(self) -> None:
        self.path.write_text(json.dumps(self.data, ensure_ascii=False), encoding="utf-8")

    def init_schema(self) -> None:
        ensure_dirs()
        print("Local offline tri-index store ready (Neo4j not active).")

    def indexed_paper_ids(self) -> set[str]:
        return set(self.data["papers"].keys())

    def index_json(self, data: dict) -> None:
        file_name = data["file_name"]
        self.data["chunks"] = [c for c in self.data["chunks"] if c.get("paper_id") != file_name]
        self.data["tables"] = [t for t in self.data["tables"] if t.get("paper_id") != file_name]
        self.data["figures"] = [f for f in self.data["figures"] if f.get("paper_id") != file_name]

        card = data.get("summary_card") or {}
        self.data["papers"][file_name] = {
            "id": file_name,
            "title": data.get("title") or file_name,
            "parser_mode": data.get("parser_mode") or "unknown",
            **card,
        }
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
                    "embedding": c["embedding"],
                }
            )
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
        print(
            f"Indexed to local store: {file_name} "
            f"[{len(data.get('text_chunks') or [])} chunks, "
            f"{len(data.get('tables') or [])} tables, "
            f"{len(data.get('figures') or [])} figures]"
        )

    def retrieve_local(self, query: str, q_emb: list[float], top_k: int = 6) -> list[dict]:
        chunks = self.data["chunks"]
        if not chunks:
            return []

        pool = max(top_k * 4, 15)
        q_vec = np.array(q_emb, dtype=np.float32)
        q_tokens = tokenize(query, drop_stopwords=True) or tokenize(query)

        # Lookup tables for O(1) 1-hop graph expansion
        by_pos = {(c["paper_id"], int(c.get("chunk_index", -1))): c for c in chunks}
        tables_by_page: dict[tuple[str, int], list[str]] = {}
        for t in self.data["tables"]:
            tables_by_page.setdefault((t["paper_id"], int(t["page_no"])), []).append(t["markdown"])
        figs_by_page: dict[tuple[str, int], list[str]] = {}
        for f in self.data["figures"]:
            figs_by_page.setdefault((f["paper_id"], int(f["page_no"])), []).append(f["caption"])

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

        # 1. Semantic cosine ranking
        vec_scored = sorted(
            chunks,
            key=lambda c: cosine(q_vec, np.array(c["embedding"], dtype=np.float32)),
            reverse=True,
        )
        for rank, c in enumerate(vec_scored[:pool], start=1):
            _register(c, "semantic", rank, weight=1.0)

        # 2. Exact lexical BM25 on chunks (only positive matches contribute!)
        if q_tokens:
            doc_tokens = [tokenize(f"{c.get('section', '')} {c['text']}") for c in chunks]
            bm25 = BM25Okapi(doc_tokens)
            scores = bm25.get_scores(q_tokens)
            positive_idxs = [int(i) for i in np.argsort(scores)[::-1] if scores[i] > 0.0]

            # Tiny-corpus IDF fallback: if BM25 yields all zeros, rank by direct term hits
            if not positive_idxs:
                q_set = set(q_tokens)
                overlaps = [
                    (idx, len(q_set.intersection(toks)))
                    for idx, toks in enumerate(doc_tokens)
                ]
                positive_idxs = [idx for idx, cnt in sorted(overlaps, key=lambda x: x[1], reverse=True) if cnt > 0]

            for rank, idx in enumerate(positive_idxs[:pool], start=1):
                _register(chunks[idx], "keyword", rank, weight=1.15)

            # 3. Direct lexical BM25 on extracted Markdown tables
            tables = self.data["tables"]
            if tables:
                tbl_tokens = [tokenize(f"{t.get('section', '')} {t['markdown']}") for t in tables]
                tbl_bm25 = BM25Okapi(tbl_tokens)
                tbl_scores = tbl_bm25.get_scores(q_tokens)
                pos_tbl = [int(i) for i in np.argsort(tbl_scores)[::-1] if tbl_scores[i] > 0.0]
                if not pos_tbl:
                    q_set = set(q_tokens)
                    overlaps = [(i, len(q_set.intersection(toks))) for i, toks in enumerate(tbl_tokens)]
                    pos_tbl = [i for i, cnt in sorted(overlaps, key=lambda x: x[1], reverse=True) if cnt > 0]

                chunks_by_page: dict[tuple[str, int], list[dict]] = {}
                for c in chunks:
                    chunks_by_page.setdefault((c["paper_id"], int(c["page_no"])), []).append(c)

                for rank, tidx in enumerate(pos_tbl[: max(top_k * 2, 8)], start=1):
                    tbl = tables[tidx]
                    page_chunks = chunks_by_page.get((tbl["paper_id"], int(tbl["page_no"]))) or []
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

        # 4. 1-hop graph expansion (adjacent chunks + same-page tables/figures)
        for rec in ranked:
            pid = rec["paper_id"]
            cidx = rec.get("chunk_index")
            if isinstance(cidx, int):
                prev_c = by_pos.get((pid, cidx - 1))
                next_c = by_pos.get((pid, cidx + 1))
                if prev_c:
                    rec["prev_text"] = prev_c["text"]
                    rec["signals"].add("graph_prev")
                if next_c:
                    rec["next_text"] = next_c["text"]
                    rec["signals"].add("graph_next")

            page_key = (pid, int(rec["page_no"]))
            for md in tables_by_page.get(page_key, [])[:2]:
                if md not in rec["tables"]:
                    rec["tables"].append(md)
                    rec["signals"].add("graph_table")
            for cap in figs_by_page.get(page_key, [])[:3]:
                if cap not in rec["figures"]:
                    rec["figures"].append(cap)
                    rec["signals"].add("graph_figure")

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
        return out


def connect_backend() -> GraphBackend:
    s = get_settings()
    if s.neo4j_uri and s.neo4j_user and s.neo4j_password:
        try:
            from neo4j import GraphDatabase

            driver = GraphDatabase.driver(s.neo4j_uri, auth=(s.neo4j_user, s.neo4j_password))
            driver.verify_connectivity()
            return Neo4jBackend(driver)
        except Exception as exc:
            print(f"Neo4j unavailable ({exc}); using local offline store.")
    return LocalBackend()
