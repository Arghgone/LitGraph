"""Step 2.3: 20-Query Dev Typo & Partial-ID Stress Probe (trigram ON vs trigram OFF).

Uses 10 misspelled Dev keywords (1-2 char typos) + 10 partial codes/acronyms/filenames
actually present in Dev PDFs of corpus_local_ocr.db. Compares recall@8 and sqlite latency.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BRUTAL_DIR = (ROOT / "eval" / "brutal_mixed_60").resolve()
DB_PATH = BRUTAL_DIR / "corpus_local_ocr.db"

sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(HERE))

from _sandbox import assert_src_paths_sandboxed, enforce_sandbox

# Exact (kind, query_text, target_substring_in_dev_db)
PROBES: list[tuple[str, str, str]] = [
    # 10 typo queries (1-2 char typos on real Dev terms)
    ("typo", "unemployemnt rate youth europ", "unemployment"),
    ("typo", "labuor markt wge developmnts", "labour market"),
    ("typo", "goldmn sachs revenu invesment", "goldman sachs"),
    ("typo", "antibiotic resistence bakteria", "resistance"),
    ("typo", "vaccinaton immunzation dose", "vaccine"),
    ("typo", "germanwngs crisiss social media", "germanwings"),
    ("typo", "big data trnds analtyics", "big data"),
    ("typo", "computr scince algorthm", "algorithm"),
    ("typo", "energe cinetique potentielle", "énergie"),
    ("typo", "moblity intra eu workrs", "mobility"),
    # 10 partial ID / acronym / filename queries
    ("partial_id", "KEBN24001", "KEBN24001"),
    ("partial_id", "KE0125018", "KE0125018"),
    ("partial_id", "CDISC", "CDISC"),
    ("partial_id", "ts.xpt", "ts.xpt"),
    ("partial_id", "ISO 8601", "8601"),
    ("partial_id", "SENDIG", "SEND"),
    ("partial_id", "EFIS", "EFIS"),
    ("partial_id", "EBITDA", "EBITDA"),
    ("partial_id", "CET1 ratio", "CET1"),
    ("partial_id", "ROTC equity", "ROTC"),
]


def main() -> int:
    enforce_sandbox(BRUTAL_DIR / "_sandbox_data_ocr")
    assert_src_paths_sandboxed(ROOT)

    import src.corpus_db as scdb
    from src.indexer import get_embedder

    _orig_gwp = scdb.get_workspace_paths
    def _patched_gwp(workspace_id=None):
        p = dict(_orig_gwp(workspace_id))
        p["corpus_db"] = DB_PATH
        return p
    scdb.get_workspace_paths = _patched_gwp
    backend = scdb.SQLiteBackend(workspace_id="default")
    backend._ensure_vec_cache()
    emb = get_embedder()

    # Keep only probes whose needle actually exists in Dev documents of corpus_local_ocr.db
    sm = json.loads((HERE / "split_manifest.json").read_text(encoding="utf-8"))
    dev_pdfs = set(sm["splits"]["dev"])

    con = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    active_probes = []
    for kind, q_text, needle in PROBES:
        found = con.execute(
            "SELECT COUNT(*) FROM units u JOIN documents d ON u.doc_id=d.id "
            "WHERE LOWER(u.text) LIKE ? AND d.filename IN (" + ",".join("?" for _ in dev_pdfs) + ")",
            (f"%{needle.lower()}%", *sorted(dev_pdfs)),
        ).fetchone()[0]
        if found > 0:
            active_probes.append((kind, q_text, needle, found))
    con.close()

    print(f"[TypoProbe] {len(active_probes)}/{len(PROBES)} probes verified present in Dev DB.", flush=True)
    q_embs = {q: list(emb.embed([q]))[0].tolist() for _, q, _, _ in active_probes}

    results = {}
    for label, env_val in [("trigram_ON", "1"), ("trigram_OFF", "0")]:
        os.environ["LITGRAPH_ENABLE_TRIGRAM"] = env_val
        hits_by_kind = {"typo": [0, 0], "partial_id": [0, 0]}
        lats = []
        rows = []
        for kind, q_text, needle, _cnt in active_probes:
            t0 = time.perf_counter()
            recs = backend.retrieve_local(q_text, q_embs[q_text], top_k=8)
            ms = (time.perf_counter() - t0) * 1000.0
            lats.append(ms)
            hit = any(needle.lower() in str(r.get("text") or "").lower() or needle.lower() in str(r.get("table_markdown") or "").lower() for r in recs[:8])
            hits_by_kind[kind][1] += 1
            if hit:
                hits_by_kind[kind][0] += 1
            rows.append({"kind": kind, "query": q_text, "needle": needle, "hit@8": hit, "ms": round(ms, 1)})
        lats.sort()
        p50 = lats[len(lats) // 2] if lats else 0.0
        results[label] = {
            "typo_recall@8": f"{hits_by_kind['typo'][0]}/{hits_by_kind['typo'][1]}",
            "partial_id_recall@8": f"{hits_by_kind['partial_id'][0]}/{hits_by_kind['partial_id'][1]}",
            "total_recall@8": f"{hits_by_kind['typo'][0]+hits_by_kind['partial_id'][0]}/{len(active_probes)}",
            "p50_ms": round(p50, 1),
            "mean_ms": round(sum(lats) / max(1, len(lats)), 1),
            "rows": rows,
        }
        print(
            f"[{label:11s}] typo={results[label]['typo_recall@8']} | "
            f"partial_id={results[label]['partial_id_recall@8']} | "
            f"total={results[label]['total_recall@8']} | p50={p50:.1f}ms",
            flush=True,
        )

    out_path = HERE / "probe_trigram_typo.json"
    out_path.write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"Saved: {out_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
