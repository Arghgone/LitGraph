"""Unified graph store: Neo4j when reachable, otherwise a local JSON+BM25 store."""

from __future__ import annotations

import json
import math
import os
from pathlib import Path

import numpy as np
from dotenv import load_dotenv
from fastembed import TextEmbedding
from rank_bm25 import BM25Okapi

from src.paths import LOCAL_GRAPH_DIR, ensure_dirs

load_dotenv()

EMBED_DIM = 384
EMBED_MODEL = os.getenv("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5")


def _embedder() -> TextEmbedding:
    return TextEmbedding(model_name=EMBED_MODEL)


def embed_texts(embedder: TextEmbedding, texts: list[str]) -> list[list[float]]:
    if not texts:
        return []
    return [e.tolist() for e in embedder.embed(texts)]


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom == 0:
        return 0.0
    return float(np.dot(a, b) / denom)


def rrf(rank: int, k: int = 60) -> float:
    return 1.0 / (k + rank)


class GraphBackend:
    name = "base"

    def init_schema(self) -> None:
        raise NotImplementedError

    def index_json(self, data: dict) -> None:
        raise NotImplementedError

    def retrieve_local(self, query: str, q_emb: list[float], top_k: int = 4) -> list[dict]:
        raise NotImplementedError

    def retrieve_global(self) -> list[dict]:
        raise NotImplementedError

    def close(self) -> None:
        return


class Neo4jBackend(GraphBackend):
    name = "neo4j"

    def __init__(self, driver):
        self.driver = driver

    def init_schema(self) -> None:
        with self.driver.session() as s:
            s.run(
                "CREATE CONSTRAINT paper_id IF NOT EXISTS FOR (p:Paper) REQUIRE p.id IS UNIQUE"
            )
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
        print("Neo4j vector + full-text schema ready.")

    def index_json(self, data: dict) -> None:
        file_name = data["file_name"]
        chunks = data["text_chunks"]
        tables = data.get("tables") or []
        card = data.get("summary_card") or {}
        title = data.get("title") or file_name

        with self.driver.session() as s:
            s.run(
                """
                MATCH (p:Paper {id: $id})
                OPTIONAL MATCH (p)-[:CONTAINS]->(c)
                OPTIONAL MATCH (p)-[:HAS_TABLE]->(t)
                OPTIONAL MATCH (p)-[:HAS_SUMMARY]->(sm)
                OPTIONAL MATCH (p)-[:CITES]->(r)
                DETACH DELETE c, t, sm, r
                """,
                id=file_name,
            )
            s.run(
                """
                MERGE (p:Paper {id: $id})
                SET p.title = $title
                MERGE (sm:PaperSummary {paper_id: $id})
                SET sm.findings = $findings,
                    sm.methodology = $methodology,
                    sm.benchmarks = $benchmarks,
                    sm.key_findings = $key_findings
                MERGE (p)-[:HAS_SUMMARY]->(sm)
                """,
                id=file_name,
                title=title,
                findings=card.get("findings") or "",
                methodology=card.get("methodology") or "",
                benchmarks=card.get("benchmarks") or "",
                key_findings=card.get("key_findings") or "",
            )

            for i, c in enumerate(chunks):
                s.run(
                    """
                    MATCH (p:Paper {id: $pid})
                    MERGE (ck:Chunk {id: $cid})
                    SET ck.text = $text,
                        ck.page_no = $page,
                        ck.bbox = $bbox,
                        ck.section = $section,
                        ck.embedding = $emb
                    MERGE (p)-[:CONTAINS]->(ck)
                    """,
                    pid=file_name,
                    cid=f"{file_name}_c{i}",
                    text=c["text"],
                    page=c["page_no"],
                    bbox=c.get("bbox") or [],
                    section=c.get("section") or "",
                    emb=c["embedding"],
                )

            for j, t in enumerate(tables):
                tid = f"{file_name}_t{j}"
                s.run(
                    """
                    MATCH (p:Paper {id: $pid})
                    MERGE (tbl:Table {id: $tid})
                    SET tbl.markdown = $md,
                        tbl.page_no = $page,
                        tbl.bbox = $bbox
                    MERGE (p)-[:HAS_TABLE]->(tbl)
                    WITH tbl
                    MATCH (p:Paper {id: $pid})-[:CONTAINS]->(ck:Chunk)
                    WHERE ck.page_no = $page
                    WITH tbl, ck LIMIT 3
                    MERGE (ck)-[:HAS_TABLE]->(tbl)
                    """,
                    pid=file_name,
                    tid=tid,
                    md=t.get("markdown") or "",
                    page=t.get("page_no") or 1,
                    bbox=t.get("bbox") or [],
                )
        print(f"Indexed to graph: {file_name}")

    def retrieve_local(self, query: str, q_emb: list[float], top_k: int = 4) -> list[dict]:
        pool = max(top_k * 4, 10)
        fused: dict[str, dict] = {}
        with self.driver.session() as s:
            vec_rows = list(
                s.run(
                    """
                    CALL db.index.vector.queryNodes('chunk_embeddings', $k, $vec)
                    YIELD node AS chunk, score
                    MATCH (p:Paper)-[:CONTAINS]->(chunk)
                    OPTIONAL MATCH (chunk)-[:HAS_TABLE]->(tbl:Table)
                    RETURN chunk.id AS cid, chunk.text AS text, chunk.page_no AS page_no,
                           chunk.bbox AS bbox, p.id AS paper_id, tbl.markdown AS table_markdown,
                           score
                    """,
                    k=pool,
                    vec=q_emb,
                )
            )
            ft_rows = []
            try:
                ft_rows = list(
                    s.run(
                        """
                        CALL db.index.fulltext.queryNodes('chunk_text_search', $q)
                        YIELD node AS chunk, score
                        MATCH (p:Paper)-[:CONTAINS]->(chunk)
                        OPTIONAL MATCH (chunk)-[:HAS_TABLE]->(tbl:Table)
                        RETURN chunk.id AS cid, chunk.text AS text, chunk.page_no AS page_no,
                               chunk.bbox AS bbox, p.id AS paper_id, tbl.markdown AS table_markdown,
                               score
                        LIMIT $k
                        """,
                        q=query.replace('"', " ").strip() or query,
                        k=pool,
                    )
                )
            except Exception:
                ft_rows = []

        for rank, row in enumerate(vec_rows, start=1):
            rec = row.data()
            cid = rec.pop("cid")
            fused.setdefault(
                cid,
                {**rec, "score": 0.0, "table_markdown": rec.get("table_markdown")},
            )
            fused[cid]["score"] += rrf(rank)
            if rec.get("table_markdown"):
                fused[cid]["table_markdown"] = rec["table_markdown"]

        for rank, row in enumerate(ft_rows, start=1):
            rec = row.data()
            cid = rec.pop("cid")
            fused.setdefault(
                cid,
                {**rec, "score": 0.0, "table_markdown": rec.get("table_markdown")},
            )
            fused[cid]["score"] += rrf(rank)
            if rec.get("table_markdown"):
                fused[cid]["table_markdown"] = rec["table_markdown"]

        ranked = sorted(fused.values(), key=lambda r: r["score"], reverse=True)
        return ranked[:top_k]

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
        self.data = {"papers": {}, "chunks": [], "tables": []}
        if self.path.exists():
            self.data = json.loads(self.path.read_text(encoding="utf-8"))

    def _save(self) -> None:
        self.path.write_text(json.dumps(self.data), encoding="utf-8")

    def init_schema(self) -> None:
        ensure_dirs()
        print("Local graph store ready (Neo4j not reachable).")

    def index_json(self, data: dict) -> None:
        file_name = data["file_name"]
        self.data["chunks"] = [c for c in self.data["chunks"] if c.get("paper_id") != file_name]
        self.data["tables"] = [t for t in self.data["tables"] if t.get("paper_id") != file_name]
        card = data.get("summary_card") or {}
        self.data["papers"][file_name] = {
            "id": file_name,
            "title": data.get("title") or file_name,
            **card,
        }
        for i, c in enumerate(data["text_chunks"]):
            self.data["chunks"].append(
                {
                    "id": f"{file_name}_c{i}",
                    "paper_id": file_name,
                    "text": c["text"],
                    "page_no": c["page_no"],
                    "bbox": c.get("bbox") or [],
                    "section": c.get("section") or "",
                    "embedding": c["embedding"],
                }
            )
        for j, t in enumerate(data.get("tables") or []):
            self.data["tables"].append(
                {
                    "id": f"{file_name}_t{j}",
                    "paper_id": file_name,
                    "markdown": t.get("markdown") or "",
                    "page_no": t.get("page_no") or 1,
                    "bbox": t.get("bbox") or [],
                }
            )
        self._save()
        print(f"Indexed to local graph: {file_name}")

    def retrieve_local(self, query: str, q_emb: list[float], top_k: int = 4) -> list[dict]:
        chunks = self.data["chunks"]
        if not chunks:
            return []
        q = np.array(q_emb, dtype=np.float32)
        vec_ranked = sorted(
            chunks,
            key=lambda c: cosine(q, np.array(c["embedding"], dtype=np.float32)),
            reverse=True,
        )
        tokens = [c["text"].lower().split() for c in chunks]
        bm25 = BM25Okapi(tokens) if tokens else None
        ft_order = []
        if bm25 is not None:
            scores = bm25.get_scores(query.lower().split())
            ft_order = [chunks[i] for i in np.argsort(scores)[::-1]]

        fused: dict[str, dict] = {}
        for rank, c in enumerate(vec_ranked, start=1):
            fused[c["id"]] = {**self._record(c), "score": rrf(rank)}
        for rank, c in enumerate(ft_order, start=1):
            fused.setdefault(c["id"], {**self._record(c), "score": 0.0})
            fused[c["id"]]["score"] += rrf(rank)
        return sorted(fused.values(), key=lambda r: r["score"], reverse=True)[:top_k]

    def _record(self, c: dict) -> dict:
        table_md = None
        for t in self.data["tables"]:
            if t["paper_id"] == c["paper_id"] and t["page_no"] == c["page_no"]:
                table_md = t["markdown"]
                break
        return {
            "text": c["text"],
            "page_no": c["page_no"],
            "bbox": c.get("bbox") or [],
            "paper_id": c["paper_id"],
            "table_markdown": table_md,
        }

    def retrieve_global(self) -> list[dict]:
        out = []
        for pid, p in self.data["papers"].items():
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
    uri = os.getenv("NEO4J_URI")
    user = os.getenv("NEO4J_USER")
    password = os.getenv("NEO4J_PASSWORD")
    if uri and user and password:
        try:
            from neo4j import GraphDatabase

            driver = GraphDatabase.driver(uri, auth=(user, password))
            driver.verify_connectivity()
            return Neo4jBackend(driver)
        except Exception as exc:
            print(f"Neo4j unavailable ({exc}); using local graph store.")
    return LocalBackend()







def __init__(self, uri: str, auth: tuple[str, str]):
        self.driver = GraphDatabase.driver(uri, auth=auth)
        self._ensure_schema()

def _ensure_schema(self) -> None:
    """Automatically create vector and fulltext schema if missing."""
    try:
        with self.driver.session() as s:
            # 384 dimensions for BAAI/bge-small-en-v1.5
            s.run("""
                CREATE VECTOR INDEX chunk_embeddings IF NOT EXISTS
                FOR (c:Chunk) ON (c.embedding)
                OPTIONS { indexConfig: {
                    `vector.dimensions`: 384,
                    `vector.similarity_function`: 'cosine'
                }}
            """)
            s.run("""
                CREATE FULLTEXT INDEX chunk_text_search IF NOT EXISTS
                FOR (c:Chunk) ON EACH [c.text]
            """)
    except Exception as e:
        # Fallback for offline/unreachable conditions handled gracefully
        pass