from __future__ import annotations

import argparse
import ast
import io
import json
import os
import random
import re
import time
from collections import defaultdict
from pathlib import Path
from typing import Any
from urllib.parse import quote

# Keep huggingface_hub timeouts bounded before importing it
os.environ.setdefault("HF_HUB_ETAG_TIMEOUT", "15")
os.environ.setdefault("HF_HUB_DOWNLOAD_TIMEOUT", "45")

import pyarrow.parquet as pq
import requests
from huggingface_hub import HfApi, hf_hub_download

SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "LitGraph-BrutalEvalDownloader/2.0"})

VIDORE_REPOS = [
    "vidore/vidore_v3_hr",
    "vidore/vidore_v3_finance_en",
    "vidore/vidore_v3_physics",
    "vidore/vidore_v3_computer_science",
    "vidore/vidore_v3_pharmaceuticals",
    "vidore/vidore_v3_industrial",
    "vidore/vidore_v3_energy",
]


def log(msg: str) -> None:
    print(msg, flush=True)


def safe_name(name: str) -> str:
    stem = Path(name).name
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("_")
    if not stem.lower().endswith(".pdf"):
        stem += ".pdf"
    return stem


def is_valid_pdf_bytes(data: bytes) -> bool:
    return len(data) > 1024 and b"%PDF" in data[:1024]


def download_pdf_url(url: str, dest: Path, timeout: tuple[int, int] = (15, 45)) -> bool:
    if dest.exists() and dest.stat().st_size > 1024:
        with dest.open("rb") as fh:
            if is_valid_pdf_bytes(fh.read(1024)):
                return True
    for attempt in range(1, 4):
        try:
            resp = SESSION.get(url, timeout=timeout, allow_redirects=True)
            if resp.status_code == 200 and is_valid_pdf_bytes(resp.content):
                dest.write_bytes(resp.content)
                return True
            if resp.status_code == 404:
                return False
        except Exception as exc:
            log(f"      retry {attempt}/3 ({type(exc).__name__})")
            time.sleep(1.5 * attempt)
    return False


class HttpRangeFile(io.RawIOBase):
    """Minimal seekable HTTP Range reader so PyArrow fetches only Parquet footers + selected tiny columns."""

    def __init__(self, url: str, size: int, session: requests.Session, timeout: tuple[int, int] = (15, 30)):
        self._orig_url = url
        self._resolved_url = url
        self._size = int(size)
        self._session = session
        self._timeout = timeout
        self._pos = 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            self._pos = offset
        elif whence == io.SEEK_CUR:
            self._pos += offset
        elif whence == io.SEEK_END:
            self._pos = self._size + offset
        else:
            raise ValueError(f"Unsupported whence: {whence}")
        self._pos = max(0, min(self._pos, self._size))
        return self._pos

    def read(self, size: int = -1) -> bytes:
        if self._pos >= self._size or size == 0:
            return b""
        start = self._pos
        end = (self._size - 1) if (size is None or size < 0) else min(self._size - 1, start + size - 1)
        headers = {"Range": f"bytes={start}-{end}"}

        last_err: Exception | None = None
        for attempt in range(1, 5):
            try:
                r = self._session.get(
                    self._resolved_url,
                    headers=headers,
                    timeout=self._timeout,
                    allow_redirects=True,
                )
                if r.status_code in (401, 403) and self._resolved_url != self._orig_url:
                    self._resolved_url = self._orig_url
                    continue
                if r.status_code == 206:
                    self._resolved_url = r.url
                    data = r.content
                    self._pos += len(data)
                    return data
                if r.status_code == 200:
                    self._resolved_url = r.url
                    data = r.content[start : end + 1]
                    self._pos += len(data)
                    return data
                raise RuntimeError(f"HTTP {r.status_code} on Range {start}-{end}")
            except Exception as exc:
                last_err = exc
                self._resolved_url = self._orig_url
                time.sleep(1.5 * attempt)
        raise RuntimeError(f"Range read failed for {self._orig_url}: {last_err}")

    def readinto(self, b: bytearray | memoryview) -> int:
        data = self.read(len(b))
        n = len(data)
        b[:n] = data
        return n


def read_hf_parquet_tiny_columns(
    repo: str,
    files_with_sizes: list[tuple[str, int]],
    preferred_cols: list[str] | None = None,
    label: str = "",
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    total = len(files_with_sizes)
    for idx, (rel_path, fsize) in enumerate(files_with_sizes, 1):
        url = f"https://huggingface.co/datasets/{repo}/resolve/main/{quote(rel_path, safe='/')}"
        if fsize <= 8 * 1024 * 1024:
            # Small metadata parquet (<8 MB): download directly via hf_hub_download (cached locally)
            local_p = hf_hub_download(repo_id=repo, filename=rel_path, repo_type="dataset")
            pf = pq.ParquetFile(local_p)
            schema_names = pf.schema_arrow.names
            cols = (
                [c for c in preferred_cols if c in schema_names]
                if preferred_cols
                else [c for c in schema_names if c not in {"image", "images", "png", "bytes", "markdown"}]
            )
            rows.extend(pf.read(columns=cols).to_pylist())
        else:
            # Large image-bearing shard: HTTP Range-read ONLY footer + tiny requested columns (~50 KB)
            log(f"    [{label}] range-reading shard {idx}/{total} ({fsize / (1024*1024):.1f} MB remote, metadata only)...")
            rf = HttpRangeFile(url, fsize, SESSION)
            pf = pq.ParquetFile(rf)
            schema_names = pf.schema_arrow.names
            cols = (
                [c for c in preferred_cols if c in schema_names]
                if preferred_cols
                else [c for c in schema_names if c not in {"image", "images", "png", "bytes", "markdown"}]
            )
            rows.extend(pf.read(columns=cols).to_pylist())
    return rows


# ---------------------------------------------------------------------------
# 1. ViDoRe v3 (20 PDFs across English subsets + qrels/bboxes/answers)
# ---------------------------------------------------------------------------
def fetch_vidore_v3(out_pdfs: Path, target_n: int, rng: random.Random) -> tuple[list[dict], list[dict]]:
    log(f"\n[1/3] Fetching up to {target_n} PDFs from ViDoRe v3...")
    api = HfApi()
    downloaded_docs: list[dict] = []
    queries_out: list[dict] = []

    for repo in VIDORE_REPOS:
        if len(downloaded_docs) >= target_n:
            break
        short_repo = repo.split("/")[-1]
        log(f"  -> Listing files in {repo}...")
        try:
            tree = list(api.list_repo_tree(repo, repo_type="dataset", recursive=True))
        except Exception as exc:
            log(f"  ! Skipping {repo} (tree error: {exc})")
            continue

        all_files = [(f.path, int(getattr(f, "size", 0) or 0)) for f in tree if hasattr(f, "path") and getattr(f, "size", None) is not None]
        pdf_files = sorted((p, s) for p, s in all_files if p.startswith("pdfs/") and p.lower().endswith(".pdf"))
        if not pdf_files:
            log(f"  ! No pdfs/ found in {repo}")
            continue

        q_files = sorted((p, s) for p, s in all_files if p.startswith("queries/") and p.endswith(".parquet"))
        qrel_files = sorted((p, s) for p, s in all_files if p.startswith("qrels/") and p.endswith(".parquet"))
        meta_files = sorted((p, s) for p, s in all_files if p.startswith("documents_metadata/") and p.endswith(".parquet"))
        corpus_files = sorted((p, s) for p, s in all_files if p.startswith("corpus/") and p.endswith(".parquet"))

        log(f"  -> {repo}: {len(pdf_files)} PDFs, {len(corpus_files)} corpus shards")
        try:
            q_rows = read_hf_parquet_tiny_columns(repo, q_files, label="queries")
            qrel_rows = read_hf_parquet_tiny_columns(repo, qrel_files, label="qrels")
            meta_rows = read_hf_parquet_tiny_columns(repo, meta_files, label="meta")
            corpus_rows = read_hf_parquet_tiny_columns(
                repo,
                corpus_files,
                preferred_cols=["corpus_id", "doc_id", "page_number_in_doc", "page_number"],
                label="corpus",
            )
        except Exception as exc:
            log(f"  ! Failed metadata load for {repo}: {exc}")
            continue

        doc_to_file: dict[str, str] = {}
        for m in meta_rows:
            did = str(m.get("doc_id", "")).strip()
            fn = str(m.get("file_name") or m.get("filename") or m.get("pdf_name") or "").strip()
            if did and fn:
                doc_to_file[did] = Path(fn).name

        cid_to_doc_page: dict[Any, tuple[str, int]] = {}
        raw_pg_vals: list[int] = []
        for c in corpus_rows:
            raw_pg = c.get("page_number_in_doc")
            if raw_pg is None:
                raw_pg = c.get("page_number")
            if raw_pg is not None:
                raw_pg_vals.append(int(raw_pg))
        # ViDoRe v3 stores 0-indexed page_number_in_doc (0..N-1); convert to 1-indexed PDF pages.
        is_zero_indexed = bool(raw_pg_vals) and min(raw_pg_vals) == 0
        for c in corpus_rows:
            cid = c.get("corpus_id")
            did = str(c.get("doc_id", "")).strip()
            raw_pg = c.get("page_number_in_doc")
            if raw_pg is None:
                raw_pg = c.get("page_number")
            if cid is not None and did and raw_pg is not None:
                pg_1idx = int(raw_pg) + (1 if is_zero_indexed else 0)
                cid_to_doc_page[cid] = (did, max(1, pg_1idx))

        pdf_by_name = {Path(p).name.lower(): p for p, _ in pdf_files}
        pdf_by_stem = {Path(p).stem.lower(): p for p, _ in pdf_files}

        valid_qids: dict[Any, dict] = {}
        for q in q_rows:
            lang = str(q.get("language", "english") or "english").lower()
            if lang not in {"en", "eng", "english", ""}:
                continue
            valid_qids[q["query_id"]] = q

        doc_q_counts: dict[str, set] = defaultdict(set)
        qrel_by_qid: dict[Any, list[dict]] = defaultdict(list)
        for qr in qrel_rows:
            qid = qr.get("query_id")
            if qid not in valid_qids:
                continue
            if int(qr.get("score", 1) or 0) <= 0:
                continue
            qrel_by_qid[qid].append(qr)
            info = cid_to_doc_page.get(qr.get("corpus_id"))
            if info:
                doc_q_counts[info[0]].add(qid)

        per_repo_cap = min(5, target_n - len(downloaded_docs))
        candidates = sorted(doc_q_counts.items(), key=lambda kv: len(kv[1]), reverse=True)
        picked_doc_ids: dict[str, str] = {}

        for did, _qids in candidates:
            if len(picked_doc_ids) >= per_repo_cap:
                break
            fname = doc_to_file.get(did, f"{did}.pdf")
            hf_rel = (
                pdf_by_name.get(fname.lower())
                or pdf_by_stem.get(Path(fname).stem.lower())
                or pdf_by_stem.get(did.lower())
            )
            if not hf_rel:
                continue
            out_name = f"vidore__{short_repo.replace('vidore_v3_', '')}__{safe_name(hf_rel)}"
            dest = out_pdfs / out_name
            if not (dest.exists() and dest.stat().st_size > 1024):
                url = f"https://huggingface.co/datasets/{repo}/resolve/main/{quote(hf_rel, safe='/')}"
                if not download_pdf_url(url, dest, timeout=(15, 90)):
                    log(f"    ! Failed PDF download: {hf_rel}")
                    continue

            picked_doc_ids[did] = out_name
            downloaded_docs.append({
                "benchmark": "vidore_v3",
                "subset": short_repo,
                "orig_doc_id": did,
                "pdf_filename": out_name,
                "role": "positive",
            })
            log(f"    + {out_name} ({len(downloaded_docs)}/{target_n})")

        for qid, q in valid_qids.items():
            qrs = qrel_by_qid.get(qid, [])
            if not qrs:
                continue
            ev_by_doc: dict[str, dict[str, Any]] = {}
            all_covered = True
            for qr in qrs:
                info = cid_to_doc_page.get(qr.get("corpus_id"))
                if not info:
                    continue
                did, pg = info
                if did not in picked_doc_ids:
                    all_covered = False
                    break
                entry = ev_by_doc.setdefault(
                    picked_doc_ids[did],
                    {"pdf_filename": picked_doc_ids[did], "pages": set(), "bounding_boxes": []},
                )
                entry["pages"].add(pg)
                if qr.get("bounding_boxes"):
                    entry["bounding_boxes"].append({"page": pg, "boxes": qr["bounding_boxes"]})
            if not all_covered or not ev_by_doc:
                continue
            qtypes = q.get("query_types") or q.get("query_type") or q.get("query_format") or "unknown"
            if isinstance(qtypes, list):
                qtypes = ",".join(str(t) for t in qtypes)
            queries_out.append({
                "id": f"vidore_{short_repo}_{qid}",
                "benchmark": "vidore_v3",
                "subset": short_repo,
                "query": q.get("query", ""),
                "query_type": str(qtypes),
                "query_format": str(q.get("query_format") or ""),
                "source_modality": str(q.get("content_type") or "visual_pdf"),
                "unanswerable": False,
                "gold_answer": q.get("answer") or "",
                "required_evidence": [
                    {
                        "pdf_filename": v["pdf_filename"],
                        "pages": sorted(v["pages"]),
                        "bounding_boxes": v["bounding_boxes"],
                    }
                    for v in ev_by_doc.values()
                ],
            })

    log(f"  => ViDoRe v3 ready: {len(downloaded_docs)} PDFs, {len(queries_out)} queries.")
    return downloaded_docs, queries_out


# ---------------------------------------------------------------------------
# 2. MMLongBench-Doc (20 PDFs + V2 corrected annotations incl. unanswerables)
# ---------------------------------------------------------------------------
def _parse_list(val: Any) -> list[Any]:
    if isinstance(val, list):
        return val
    if isinstance(val, str) and val.strip():
        try:
            parsed = ast.literal_eval(val)
            return parsed if isinstance(parsed, list) else []
        except Exception:
            return []
    return []


def fetch_mmlongbench(out_pdfs: Path, target_n: int, rng: random.Random) -> tuple[list[dict], list[dict]]:
    log(f"\n[2/3] Fetching {target_n} PDFs from MMLongBench-Doc (V2 corrected labels)...")
    samples_urls = [
        "https://raw.githubusercontent.com/VectifyAI/MMLongBench-Doc-V2/main/data/samples.json",
        "https://raw.githubusercontent.com/mayubo2333/MMLongBench-Doc/main/data/samples.json",
    ]
    samples = None
    label_source = ""
    for url in samples_urls:
        try:
            r = SESSION.get(url, timeout=(15, 45))
            if r.status_code == 200:
                samples = r.json()
                label_source = url
                break
        except Exception as exc:
            log(f"  ! Failed {url}: {exc}")
    if not samples:
        raise RuntimeError("Could not download MMLongBench-Doc samples.json from GitHub.")
    log(f"  -> Loaded {len(samples)} annotations from {label_source}")

    by_doc: dict[str, list[dict]] = defaultdict(list)
    for row in samples:
        by_doc[row["doc_id"]].append(row)

    def doc_richness(items: list[dict]) -> tuple[int, int, int, int]:
        has_unans = any(str(x.get("answer", "")).strip().lower() == "not answerable" for x in items)
        has_cross = any(len(_parse_list(x.get("evidence_pages"))) > 1 for x in items)
        has_table = any("table" in str(x.get("evidence_sources", "")).lower() for x in items)
        has_text = any("text" in str(x.get("evidence_sources", "")).lower() for x in items)
        return (int(has_unans) + int(has_cross) + int(has_table) + int(has_text), len(items), int(has_unans), int(has_table))

    ranked_docs = sorted(by_doc.items(), key=lambda kv: doc_richness(kv[1]), reverse=True)
    top_pool = ranked_docs[:60]
    rng.shuffle(top_pool)
    ordered_pool = top_pool + ranked_docs[60:]

    downloaded_docs: list[dict] = []
    queries_out: list[dict] = []

    for orig_doc, items in ordered_pool:
        if len(downloaded_docs) >= target_n:
            break
        out_name = f"mmlb__{safe_name(orig_doc)}"
        dest = out_pdfs / out_name
        enc = quote(orig_doc)

        ok = (
            download_pdf_url(f"https://media.githubusercontent.com/media/mayubo2333/MMLongBench-Doc/main/data/documents/{enc}", dest)
            or download_pdf_url(f"https://raw.githubusercontent.com/mayubo2333/MMLongBench-Doc/main/data/documents/{enc}", dest)
        )
        if not ok:
            try:
                cached = hf_hub_download(
                    repo_id="yubo2333/MMLongBench-Doc",
                    filename=f"documents/{orig_doc}",
                    repo_type="dataset",
                    revision="refs/pr/4",
                )
                data = Path(cached).read_bytes()
                if is_valid_pdf_bytes(data):
                    dest.write_bytes(data)
                    ok = True
            except Exception:
                ok = False

        if not ok:
            log(f"    ! Could not fetch {orig_doc}, trying next...")
            continue

        downloaded_docs.append({
            "benchmark": "mmlongbench_doc",
            "subset": str(items[0].get("doc_type", "unknown")),
            "orig_doc_id": orig_doc,
            "pdf_filename": out_name,
            "role": "positive",
        })
        log(f"    + {out_name} ({len(downloaded_docs)}/{target_n}, {len(items)} Qs)")

        for idx, row in enumerate(items):
            pages = _parse_list(row.get("evidence_pages"))
            sources = _parse_list(row.get("evidence_sources"))
            ans = str(row.get("answer", "")).strip()
            unans = ans.lower() == "not answerable" or (len(pages) == 0 and str(row.get("answer_format")) == "None")
            queries_out.append({
                "id": f"mmlb_{Path(orig_doc).stem}_{idx}",
                "benchmark": "mmlongbench_doc",
                "subset": str(row.get("doc_type", "unknown")),
                "query": row["question"],
                "query_type": "unanswerable" if unans else ("cross_page" if len(pages) > 1 else "single_page"),
                "source_modality": ",".join(str(s) for s in sources) if sources else "none",
                "unanswerable": unans,
                "gold_answer": ans,
                "answer_format": row.get("answer_format", ""),
                "required_evidence": [] if unans else [{"pdf_filename": out_name, "pages": [int(p) for p in pages]}],
            })

    log(f"  => MMLongBench-Doc ready: {len(downloaded_docs)} PDFs, {len(queries_out)} queries.")
    return downloaded_docs, queries_out


# ---------------------------------------------------------------------------
# 3. OpenRAGBench (14 positive arXiv PDFs + 6 hard-negative distractor PDFs)
# ---------------------------------------------------------------------------
def fetch_openragbench(out_pdfs: Path, target_n: int, rng: random.Random) -> tuple[list[dict], list[dict]]:
    log(f"\n[3/3] Fetching {target_n} arXiv PDFs from OpenRAGBench (positives + hard negatives)...")
    repo = "vectara/open_ragbench"
    api = HfApi()
    repo_files = list(api.list_repo_files(repo, repo_type="dataset"))

    def find_file(filename: str) -> str | None:
        matches = [f for f in repo_files if Path(f).name.lower() == filename.lower()]
        if not matches:
            return None
        matches.sort(
            key=lambda p: (
                0 if ("pdf" in p.lower() and "arxiv" in p.lower()) else (1 if "arxiv" in p.lower() else 2),
                len(p),
            )
        )
        return matches[0]

    q_path = find_file("queries.json")
    qrel_path = find_file("qrels.json")
    ans_path = find_file("answers.json")
    urls_path = find_file("pdf_urls.json")

    if not (q_path and qrel_path and ans_path):
        sample = [f for f in repo_files if not f.lower().endswith((".png", ".jpg"))][:40]
        raise RuntimeError(
            f"Unexpected layout in {repo} (q={q_path}, qrel={qrel_path}, ans={ans_path}, urls={urls_path}).\n"
            f"Sample repo files:\n" + "\n".join(f"  - {s}" for s in sample)
        )

    log(f"  -> Detected paths: queries={q_path}, qrels={qrel_path}, answers={ans_path}, urls={urls_path}")
    queries = json.loads(Path(hf_hub_download(repo, q_path, repo_type="dataset")).read_text(encoding="utf-8"))
    qrels = json.loads(Path(hf_hub_download(repo, qrel_path, repo_type="dataset")).read_text(encoding="utf-8"))
    answers = json.loads(Path(hf_hub_download(repo, ans_path, repo_type="dataset")).read_text(encoding="utf-8"))
    pdf_urls: dict[str, str] = (
        json.loads(Path(hf_hub_download(repo, urls_path, repo_type="dataset")).read_text(encoding="utf-8"))
        if urls_path
        else {}
    )

    # Also discover any corpus IDs / bundled PDFs directly in the repo if pdf_urls.json is absent
    base_dir = str(Path(q_path).parent).replace("\\", "/")
    bundled_pdfs: dict[str, str] = {}
    all_known_ids: set[str] = set(pdf_urls.keys())
    for rf in repo_files:
        if base_dir and base_dir != "." and not rf.startswith(base_dir + "/"):
            continue
        p = Path(rf)
        if p.suffix.lower() == ".pdf":
            bundled_pdfs[p.stem] = rf
            all_known_ids.add(p.stem)
        elif "/corpus/" in f"/{rf}" and p.suffix.lower() == ".json":
            all_known_ids.add(p.stem)

    qids_by_doc: dict[str, list[str]] = defaultdict(list)
    rel_section_by_qid: dict[str, Any] = {}
    for qid, rel in qrels.items():
        items = rel if isinstance(rel, list) else [rel]
        for r in items:
            if not isinstance(r, dict):
                continue
            did = str(r.get("doc_id", "")).strip()
            if did:
                qids_by_doc[did].append(qid)
                rel_section_by_qid[qid] = r.get("section_id")
                all_known_ids.add(did)

    pos_docs = list(qids_by_doc.keys())
    neg_docs = [did for did in all_known_ids if did not in qids_by_doc]

    def table_priority(did: str) -> tuple[int, int]:
        qs = [queries.get(qid, {}) for qid in qids_by_doc[did]]
        table_cnt = sum(1 for q in qs if isinstance(q, dict) and "table" in str(q.get("source", "")).lower())
        return (table_cnt, len(qs))

    pos_docs.sort(key=table_priority, reverse=True)
    pos_pool = pos_docs[:60]
    rng.shuffle(pos_pool)
    pos_ordered = pos_pool + pos_docs[60:]
    rng.shuffle(neg_docs)

    n_pos = max(1, int(round(target_n * 0.7)))
    n_neg = target_n - n_pos

    downloaded_docs: list[dict] = []
    queries_out: list[dict] = []

    def try_fetch_arxiv(did: str) -> str | None:
        out_name = f"openrag__{safe_name(did)}"
        dest = out_pdfs / out_name
        if dest.exists() and dest.stat().st_size > 1024:
            return out_name
        if did in bundled_pdfs:
            try:
                cached = hf_hub_download(repo, bundled_pdfs[did], repo_type="dataset")
                data = Path(cached).read_bytes()
                if is_valid_pdf_bytes(data):
                    dest.write_bytes(data)
                    return out_name
            except Exception:
                pass
        candidates = []
        if did in pdf_urls:
            candidates.append(pdf_urls[did])
        candidates.append(f"https://arxiv.org/pdf/{did}.pdf")
        for u in candidates:
            if download_pdf_url(u, dest, timeout=(15, 60)):
                time.sleep(0.6)
                return out_name
        return None

    got_pos = 0
    for did in pos_ordered:
        if got_pos >= n_pos:
            break
        out_name = try_fetch_arxiv(did)
        if not out_name:
            continue
        got_pos += 1
        downloaded_docs.append({
            "benchmark": "openragbench",
            "subset": "arxiv_positive",
            "orig_doc_id": did,
            "pdf_filename": out_name,
            "role": "positive",
        })
        log(f"    + [POS] {out_name} ({len(downloaded_docs)}/{target_n})")

        for qid in qids_by_doc[did]:
            q = queries.get(qid, {})
            q_text = q.get("query", "") if isinstance(q, dict) else str(q)
            q_type = str(q.get("type", "unknown")) if isinstance(q, dict) else "unknown"
            q_src = str(q.get("source", "text")) if isinstance(q, dict) else "text"
            queries_out.append({
                "id": f"openrag_{qid}",
                "benchmark": "openragbench",
                "subset": "arxiv",
                "query": q_text,
                "query_type": q_type,
                "source_modality": q_src,
                "unanswerable": False,
                "gold_answer": answers.get(qid, ""),
                "required_evidence": [
                    {
                        "pdf_filename": out_name,
                        "section_id": rel_section_by_qid.get(qid),
                    }
                ],
            })

    got_neg = 0
    for did in neg_docs:
        if got_neg >= n_neg:
            break
        out_name = try_fetch_arxiv(did)
        if not out_name:
            continue
        got_neg += 1
        downloaded_docs.append({
            "benchmark": "openragbench",
            "subset": "arxiv_hard_negative",
            "orig_doc_id": did,
            "pdf_filename": out_name,
            "role": "hard_negative",
        })
        log(f"    + [NEG] {out_name} ({len(downloaded_docs)}/{target_n})")

    log(f"  => OpenRAGBench ready: {len(downloaded_docs)} PDFs ({got_pos} pos + {got_neg} neg), {len(queries_out)} queries.")
    return downloaded_docs, queries_out

def main() -> None:
    parser = argparse.ArgumentParser(description="Build 60-PDF mixed brutal benchmark corpus for LitGraph.")
    parser.add_argument("--out-dir", type=Path, default=Path("eval/brutal_mixed_60"))
    parser.add_argument("--per-bench", type=int, default=20)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument(
        "--only",
        type=str,
        default="vidore,mmlongbench,openragbench",
        help="Comma-separated subset: vidore,mmlongbench,openragbench",
    )
    args = parser.parse_args()

    selected = {s.strip().lower() for s in args.only.split(",") if s.strip()}
    rng = random.Random(args.seed)
    out_pdfs = args.out_dir / "pdfs"
    out_pdfs.mkdir(parents=True, exist_ok=True)

    all_docs: list[dict] = []
    all_queries: list[dict] = []

    runners = [
        ("vidore", fetch_vidore_v3),
        ("mmlongbench", fetch_mmlongbench),
        ("openragbench", fetch_openragbench),
    ]
    for key, fn in runners:
        if key in selected:
            docs, qs = fn(out_pdfs, args.per_bench, rng)
            all_docs.extend(docs)
            all_queries.extend(qs)

    total_pages = 0
    try:
        import fitz
        for d in all_docs:
            with fitz.open(out_pdfs / d["pdf_filename"]) as pdf:
                d["page_count"] = len(pdf)
                total_pages += len(pdf)
    except Exception:
        pass

    manifest = {
        "seed": args.seed,
        "total_pdfs": len(all_docs),
        "total_pages": total_pages,
        "total_queries": len(all_queries),
        "counts_by_benchmark": {
            b: {
                "pdfs": sum(1 for d in all_docs if d["benchmark"] == b),
                "queries": sum(1 for q in all_queries if q["benchmark"] == b),
                "unanswerable_queries": sum(1 for q in all_queries if q["benchmark"] == b and q["unanswerable"]),
            }
            for b in ("vidore_v3", "mmlongbench_doc", "openragbench")
        },
        "documents": all_docs,
    }

    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    (args.out_dir / "queries_unified.json").write_text(json.dumps(all_queries, indent=2), encoding="utf-8")

    log("\n=== MIXED BRUTAL CORPUS COMPLETE ===")
    log(json.dumps(manifest["counts_by_benchmark"], indent=2))
    log(f"Total PDFs: {manifest['total_pdfs']} | Total Pages: {total_pages} | Total Queries: {manifest['total_queries']}")
    log(f"Saved to: {args.out_dir.resolve()}")


if __name__ == "__main__":
    main()