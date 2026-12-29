"""Validate frozen GraphRAG v2 evaluation datasets against corpus.db.

Checks:
1. Both dataset_dev.json and dataset_holdout.json exist and parse cleanly.
2. Required fields (id, bucket, split, query, required_evidence, notes) exist.
3. Bucket membership and split labels match the file.
4. Zero duplicate IDs or duplicate queries (normalized) across dev and holdout.
5. Every paper_id exists in documents (matched by filename or arxiv_id).
6. Every required_evidence entry matches at least one actual stored unit in `units`
   (or joined `doc_tables.markdown`) on one of its listed `pages` containing at
   least one `must_contain_any` substring (case-insensitive).
7. Minimum paper-count invariants per bucket:
   - cross_paper_bridge: >= 2 distinct paper_ids
   - corpus_synthesis:   >= 3 distinct paper_ids

Fails loudly (exit code 1) if any single item fails verification.
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
import unicodedata
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
DEFAULT_DB = ROOT / "data" / "workspaces" / "now" / "corpus.db"
VALID_BUCKETS = {
    "single_paper_fact",
    "cross_paper_bridge",
    "synonym_drift",
    "corpus_synthesis",
}


def norm_text(s: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s or "").lower()).strip()


def load_doc_index(con: sqlite3.Connection) -> tuple[dict[str, tuple[int, str]], dict[tuple[int, int], str]]:
    """Return (paper_id_lookup -> (doc_id, filename), (doc_id, page_no) -> concatenated unit text)."""
    lookup: dict[str, tuple[int, str]] = {}
    for doc_id, filename, arxiv_id in con.execute("SELECT id, filename, arxiv_id FROM documents"):
        lookup[str(filename)] = (int(doc_id), str(filename))
        stem = Path(str(filename)).stem
        if stem:
            lookup[stem] = (int(doc_id), str(filename))
        if arxiv_id:
            lookup[str(arxiv_id)] = (int(doc_id), str(filename))

    page_texts: dict[tuple[int, int], list[str]] = {}
    rows = con.execute(
        """SELECT u.doc_id, u.page_no, u.text, u.search_text, t.markdown
           FROM units u
           LEFT JOIN doc_tables t ON t.id = u.table_id"""
    )
    for doc_id, page_no, text, search_text, markdown in rows:
        key = (int(doc_id), int(page_no or 0))
        bucket = page_texts.setdefault(key, [])
        for piece in (text, search_text, markdown):
            if piece:
                bucket.append(str(piece))

    joined = {k: norm_text(" \n ".join(v)) for k, v in page_texts.items()}
    return lookup, joined


def validate_file(
    path: Path,
    expected_split: str,
    doc_lookup: dict[str, tuple[int, str]],
    page_texts: dict[tuple[int, int], str],
    seen_ids: set[str],
    seen_queries: dict[str, str],
) -> tuple[list[str], Counter[str]]:
    errors: list[str] = []
    counts: Counter[str] = Counter()

    if not path.exists():
        return [f"Missing dataset file: {path}"], counts

    try:
        items = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        return [f"Failed to parse JSON {path}: {exc}"], counts

    if not isinstance(items, list) or not items:
        return [f"Dataset {path} must be a non-empty JSON list"], counts

    for idx, item in enumerate(items):
        tag = f"{path.name}[{idx}] ({item.get('id', '<no-id>')})"
        if not isinstance(item, dict):
            errors.append(f"{tag}: item is not an object")
            continue

        for field in ("id", "bucket", "split", "query", "required_evidence", "notes"):
            if field not in item:
                errors.append(f"{tag}: missing required field '{field}'")

        item_id = str(item.get("id") or "").strip()
        bucket = str(item.get("bucket") or "").strip()
        split = str(item.get("split") or "").strip()
        query = str(item.get("query") or "").strip()
        req_ev = item.get("required_evidence")

        if not item_id:
            errors.append(f"{tag}: empty id")
        elif item_id in seen_ids:
            errors.append(f"{tag}: duplicate id '{item_id}'")
        else:
            seen_ids.add(item_id)

        if bucket not in VALID_BUCKETS:
            errors.append(f"{tag}: invalid bucket '{bucket}'")
        else:
            counts[bucket] += 1

        if split != expected_split:
            errors.append(f"{tag}: split '{split}' != expected '{expected_split}'")

        nq = norm_text(query)
        if not nq:
            errors.append(f"{tag}: empty query")
        elif nq in seen_queries:
            errors.append(f"{tag}: duplicate query matching '{seen_queries[nq]}'")
        else:
            seen_queries[nq] = item_id

        if not isinstance(req_ev, list) or not req_ev:
            errors.append(f"{tag}: required_evidence must be a non-empty list")
            continue

        distinct_papers: set[str] = set()
        for e_idx, ev in enumerate(req_ev):
            etag = f"{tag}.required_evidence[{e_idx}]"
            if not isinstance(ev, dict):
                errors.append(f"{etag}: must be an object")
                continue
            paper_id = str(ev.get("paper_id") or "").strip()
            pages = ev.get("pages")
            must_any = ev.get("must_contain_any")

            if paper_id not in doc_lookup:
                errors.append(f"{etag}: unknown paper_id '{paper_id}'")
                continue
            doc_id, canon_filename = doc_lookup[paper_id]
            distinct_papers.add(canon_filename)

            if not isinstance(pages, list) or not pages or not all(isinstance(p, int) and p >= 1 for p in pages):
                errors.append(f"{etag}: pages must be a non-empty list of positive ints")
                continue

            if not isinstance(must_any, list) or not must_any or not all(isinstance(s, str) and s.strip() for s in must_any):
                errors.append(f"{etag}: must_contain_any must be a non-empty list of non-empty strings")
                continue

            matched = False
            for pg in pages:
                ptxt = page_texts.get((doc_id, pg), "")
                if not ptxt:
                    continue
                for needle in must_any:
                    if norm_text(needle) in ptxt:
                        matched = True
                        break
                if matched:
                    break

            if not matched:
                errors.append(
                    f"{etag}: NO unit on {canon_filename} pages {pages} matched any of {must_any}"
                )

        if bucket == "cross_paper_bridge" and len(distinct_papers) < 2:
            errors.append(f"{tag}: cross_paper_bridge requires >= 2 distinct papers, got {len(distinct_papers)}")
        if bucket == "corpus_synthesis" and len(distinct_papers) < 3:
            errors.append(f"{tag}: corpus_synthesis requires >= 3 distinct papers, got {len(distinct_papers)}")

    return errors, counts


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate GraphRAG v2 frozen eval datasets.")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB, help="Path to corpus.db")
    parser.add_argument("--dev", type=Path, default=HERE / "dataset_dev.json")
    parser.add_argument("--holdout", type=Path, default=HERE / "dataset_holdout.json")
    args = parser.parse_args()

    if not args.db.exists():
        print(f"ERROR: corpus.db not found at {args.db}", file=sys.stderr)
        return 1

    con = sqlite3.connect(args.db)
    try:
        doc_lookup, page_texts = load_doc_index(con)
    finally:
        con.close()

    seen_ids: set[str] = set()
    seen_queries: dict[str, str] = {}

    dev_errors, dev_counts = validate_file(args.dev, "dev", doc_lookup, page_texts, seen_ids, seen_queries)
    hold_errors, hold_counts = validate_file(args.holdout, "holdout", doc_lookup, page_texts, seen_ids, seen_queries)
    all_errors = dev_errors + hold_errors

    print(f"DB: {args.db}")
    print(f"Dev counts     : total={sum(dev_counts.values())} | {dict(sorted(dev_counts.items()))}")
    print(f"Holdout counts : total={sum(hold_counts.values())} | {dict(sorted(hold_counts.items()))}")

    if all_errors:
        print(f"\nVALIDATION FAILED ({len(all_errors)} errors):", file=sys.stderr)
        for err in all_errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print("\nVALIDATION PASSED: 100% of items verified against corpus.db.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
