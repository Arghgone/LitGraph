"""Stage 0.2: Deterministic Document-Level Split & Frozen Diagnostic Panels.

Produces:
- eval/brutal_harness/split_manifest.json (seed=42, ZERO PDF overlap):
    dev:     20 PDFs (7 ViDoRe, 7 MMLongBench, 6 OpenRAGBench incl. 2 hard negatives)
    val:     20 PDFs (7 ViDoRe, 7 MMLongBench, 6 OpenRAGBench incl. 2 hard negatives)
    lockbox: 20 PDFs (6 ViDoRe, 6 MMLongBench, 8 OpenRAGBench incl. 2 hard negatives)
- eval/brutal_harness/fast_panel_180.json:
    90 Dev + 90 Val queries (30 ViDoRe + 30 MMLongBench [incl. up to 10 unanswerables] + 30 OpenRAGBench per split)
- eval/brutal_harness/e2e_panel_dev30.json:
    30 Dev queries (10 ViDoRe + 10 MMLongBench [5 ans across modalities + 5 unans] + 10 OpenRAGBench)
"""

from __future__ import annotations

import json
import random
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CORPUS_DIR = ROOT / "eval" / "brutal_mixed_60"
OUT_DIR = ROOT / "eval" / "brutal_harness"
SEED = 42


def resolve_query_pdfs(q: dict, stem_to_pdf: dict[str, str], pdf_set: set[str]) -> list[str]:
    pdfs: list[str] = []
    for ev in q.get("required_evidence") or []:
        fn = ev.get("pdf_filename")
        if fn and fn in pdf_set and fn not in pdfs:
            pdfs.append(fn)
    if pdfs:
        return pdfs

    # Resolve unanswerable MMLongBench queries by id prefix: mmlb_<orig_stem>_<idx>
    qid = str(q.get("id") or "")
    if q.get("benchmark") == "mmlongbench_doc" and qid.startswith("mmlb_"):
        body = qid[len("mmlb_"):]
        stem = body.rsplit("_", 1)[0]
        if stem in stem_to_pdf:
            return [stem_to_pdf[stem]]
        # Fallback prefix match
        for st, fn in stem_to_pdf.items():
            if body.startswith(st + "_"):
                return [fn]
    return pdfs


def stratified_sample(items: list[dict], target: int, key_fn, rng: random.Random) -> list[dict]:
    if len(items) <= target:
        return list(items)
    buckets: dict[str, list[dict]] = defaultdict(list)
    for it in items:
        buckets[str(key_fn(it))].append(it)
    for k in buckets:
        rng.shuffle(buckets[k])
    keys = sorted(buckets.keys())
    selected: list[dict] = []
    idx = 0
    while len(selected) < target:
        added = False
        for k in keys:
            if buckets[k] and len(selected) < target:
                selected.append(buckets[k].pop())
                added = True
        if not added:
            break
        idx += 1
    return selected


def modality_bucket(raw: str | list | None) -> str:
    s = str(raw or "").lower()
    if "table" in s and "chart" not in s and "figure" not in s:
        return "table"
    if "chart" in s or "figure" in s or "image" in s:
        return "chart_or_image"
    if "layout" in s:
        return "layout"
    if "text" in s:
        return "text"
    return "other"


def main() -> int:
    manifest = json.loads((CORPUS_DIR / "manifest.json").read_text(encoding="utf-8"))
    queries = json.loads((CORPUS_DIR / "queries_unified.json").read_text(encoding="utf-8"))
    docs = manifest["documents"]

    pdf_to_doc = {d["pdf_filename"]: d for d in docs}
    pdf_set = set(pdf_to_doc.keys())
    stem_to_pdf = {}
    for d in docs:
        if d["benchmark"] == "mmlongbench_doc":
            orig = str(d.get("orig_doc_id") or "")
            stem = orig[:-4] if orig.lower().endswith(".pdf") else orig
            stem_to_pdf[stem] = d["pdf_filename"]

    rng = random.Random(SEED)

    # Group docs by benchmark and role
    vidore_docs = [d["pdf_filename"] for d in docs if d["benchmark"] == "vidore_v3"]
    mmlb_docs = [d["pdf_filename"] for d in docs if d["benchmark"] == "mmlongbench_doc"]
    openrag_pos = [d["pdf_filename"] for d in docs if d["benchmark"] == "openragbench" and d.get("role") != "hard_negative"]
    openrag_neg = [d["pdf_filename"] for d in docs if d["benchmark"] == "openragbench" and d.get("role") == "hard_negative"]

    # Stratify ViDoRe by subset so dev/val/lockbox have balanced subsets
    vidore_by_sub: dict[str, list[str]] = defaultdict(list)
    for fn in sorted(vidore_docs):
        vidore_by_sub[str(pdf_to_doc[fn].get("subset") or "unknown")].append(fn)
    vidore_ordered: list[str] = []
    for sub in sorted(vidore_by_sub.keys()):
        rng.shuffle(vidore_by_sub[sub])
    while any(vidore_by_sub.values()):
        for sub in sorted(vidore_by_sub.keys()):
            if vidore_by_sub[sub]:
                vidore_ordered.append(vidore_by_sub[sub].pop())

    # Round-robin assign ViDoRe: 7 dev, 7 val, 6 lockbox
    dev_pdfs: list[str] = []
    val_pdfs: list[str] = []
    lock_pdfs: list[str] = []
    targets_v = [("dev", 7), ("val", 7), ("lockbox", 6)]
    buckets_v = {"dev": dev_pdfs, "val": val_pdfs, "lockbox": lock_pdfs}
    i = 0
    for fn in vidore_ordered:
        for _ in range(3):
            name, cap = targets_v[i % 3]
            i += 1
            if sum(1 for x in buckets_v[name] if pdf_to_doc[x]["benchmark"] == "vidore_v3") < cap:
                buckets_v[name].append(fn)
                break

    mmlb_shuf = sorted(mmlb_docs)
    rng.shuffle(mmlb_shuf)
    dev_pdfs.extend(mmlb_shuf[0:7])
    val_pdfs.extend(mmlb_shuf[7:14])
    lock_pdfs.extend(mmlb_shuf[14:20])

    pos_shuf = sorted(openrag_pos)
    neg_shuf = sorted(openrag_neg)
    rng.shuffle(pos_shuf)
    rng.shuffle(neg_shuf)

    print(f"OpenRAG pos={len(pos_shuf)}, hard_neg={len(neg_shuf)}", flush=True)
    # 2 hard negatives per split; remaining positives: 4 dev, 4 val, 6 lockbox
    dev_pdfs.extend(neg_shuf[0:2] + pos_shuf[0:4])
    val_pdfs.extend(neg_shuf[2:4] + pos_shuf[4:8])
    lock_pdfs.extend(neg_shuf[4:6] + pos_shuf[8:14])

    assert len(dev_pdfs) == 20 and len(val_pdfs) == 20 and len(lock_pdfs) == 20, (
        len(dev_pdfs), len(val_pdfs), len(lock_pdfs)
    )
    assert len(set(dev_pdfs) & set(val_pdfs)) == 0
    assert len(set(dev_pdfs) & set(lock_pdfs)) == 0
    assert len(set(val_pdfs) & set(lock_pdfs)) == 0

    pdf_to_split: dict[str, str] = {}
    for fn in dev_pdfs:
        pdf_to_split[fn] = "dev"
    for fn in val_pdfs:
        pdf_to_split[fn] = "val"
    for fn in lock_pdfs:
        pdf_to_split[fn] = "lockbox"

    # Assign every query to its parent PDF's split; exclude cross-split queries
    query_split: dict[str, str] = {}
    unresolved = []
    excluded_cross_split = []
    split_queries: dict[str, list[dict]] = {"dev": [], "val": [], "lockbox": []}
    for q in queries:
        q_pdfs = resolve_query_pdfs(q, stem_to_pdf, pdf_set)
        if not q_pdfs:
            unresolved.append(q["id"])
            continue
        sp_set = {pdf_to_split[p] for p in q_pdfs}
        if len(sp_set) > 1:
            excluded_cross_split.append({
                "id": q["id"],
                "benchmark": q.get("benchmark"),
                "parent_pdfs": q_pdfs,
                "splits_touched": sorted(sp_set),
            })
            continue
        sp = pdf_to_split[q_pdfs[0]]
        query_split[q["id"]] = sp
        q_copy = dict(q)
        q_copy["parent_pdfs"] = q_pdfs
        q_copy["split"] = sp
        split_queries[sp].append(q_copy)

    print(f"Unresolved queries: {len(unresolved)}", flush=True)
    if unresolved:
        print("  sample unresolved:", unresolved[:10], flush=True)
    print(f"Excluded cross-split queries: {len(excluded_cross_split)}", flush=True)
    for sp in ("dev", "val", "lockbox"):
        c_bm = Counter(q["benchmark"] for q in split_queries[sp])
        c_un = sum(1 for q in split_queries[sp] if q.get("unanswerable"))
        print(f"Split {sp}: {len(split_queries[sp])} queries | by_bm={dict(c_bm)} | unanswerable={c_un}", flush=True)

    # Save split_manifest.json (document + query_id mapping, no lockbox content leaked)
    split_manifest = {
        "seed": SEED,
        "splits": {
            "dev": sorted(dev_pdfs),
            "val": sorted(val_pdfs),
            "lockbox": sorted(lock_pdfs),
        },
        "pdf_to_split": pdf_to_split,
        "query_to_split": query_split,
        "counts": {
            sp: {
                "pdfs": len(split_manifest_pdfs),
                "queries": len(split_queries[sp]),
                "by_benchmark": dict(Counter(q["benchmark"] for q in split_queries[sp])),
                "unanswerable": sum(1 for q in split_queries[sp] if q.get("unanswerable")),
                "hard_negative_pdfs": sum(
                    1 for p in split_manifest_pdfs if pdf_to_doc[p].get("role") == "hard_negative"
                ),
            }
            for sp, split_manifest_pdfs in [("dev", dev_pdfs), ("val", val_pdfs), ("lockbox", lock_pdfs)]
        },
        "unresolved_query_ids": unresolved,
        "excluded_cross_split": excluded_cross_split,
    }
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    (OUT_DIR / "split_manifest.json").write_text(
        json.dumps(split_manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )

    # Build fast_panel_180.json: 90 Dev + 90 Val
    # Per split: 30 ViDoRe + 30 MMLongBench (up to 10 unanswerables) + 30 OpenRAGBench
    panel_rng = random.Random(SEED)
    fast_panel: dict[str, list[dict]] = {"dev": [], "val": []}
    for sp in ("dev", "val"):
        qs = split_queries[sp]
        v_qs = [q for q in qs if q["benchmark"] == "vidore_v3"]
        m_ans = [q for q in qs if q["benchmark"] == "mmlongbench_doc" and not q.get("unanswerable")]
        m_unans = [q for q in qs if q["benchmark"] == "mmlongbench_doc" and q.get("unanswerable")]
        o_qs = [q for q in qs if q["benchmark"] == "openragbench"]

        sel_v = stratified_sample(v_qs, 30, lambda q: f"{q.get('subset')}|{q.get('query_type')}", panel_rng)
        panel_rng.shuffle(m_unans)
        sel_m_un = m_unans[:10]
        sel_m_an = stratified_sample(m_ans, 30 - len(sel_m_un), lambda q: modality_bucket(q.get("source_modality")), panel_rng)
        sel_o = stratified_sample(o_qs, 30, lambda q: modality_bucket(q.get("source_modality")), panel_rng)

        fast_panel[sp] = sel_v + sel_m_an + sel_m_un + sel_o
        print(
            f"fast_panel_180[{sp}]: total={len(fast_panel[sp])} "
            f"(vidore={len(sel_v)}, mmlb_ans={len(sel_m_an)}, mmlb_unans={len(sel_m_un)}, openrag={len(sel_o)})",
            flush=True,
        )

    fast_out = {
        "seed": SEED,
        "description": "Diagnostic 180-query panel (90 dev + 90 val). Strictly NO lockbox.",
        "dev": fast_panel["dev"],
        "val": fast_panel["val"],
        "counts": {
            "dev": len(fast_panel["dev"]),
            "val": len(fast_panel["val"]),
            "total": len(fast_panel["dev"]) + len(fast_panel["val"]),
        },
    }
    (OUT_DIR / "fast_panel_180.json").write_text(
        json.dumps(fast_out, indent=2, ensure_ascii=False), encoding="utf-8"
    )

    # Build e2e_panel_dev30.json: 30 Dev queries
    # 10 ViDoRe + 10 MMLongBench (5 ans across modalities + 5 unans) + 10 OpenRAGBench
    e2e_rng = random.Random(SEED + 100)
    dev_qs = split_queries["dev"]
    e2e_v = stratified_sample(
        [q for q in dev_qs if q["benchmark"] == "vidore_v3"],
        10,
        lambda q: f"{q.get('subset')}|{q.get('query_type')}",
        e2e_rng,
    )
    dev_m_ans = [q for q in dev_qs if q["benchmark"] == "mmlongbench_doc" and not q.get("unanswerable")]
    dev_m_un = [q for q in dev_qs if q["benchmark"] == "mmlongbench_doc" and q.get("unanswerable")]
    e2e_rng.shuffle(dev_m_un)
    e2e_m_un = dev_m_un[:5]
    e2e_m_an = stratified_sample(
        dev_m_ans,
        5,
        lambda q: f"{'cross' if q.get('query_type') == 'multi-page' or len((q.get('required_evidence') or [{}])[0].get('pages') or []) > 1 else modality_bucket(q.get('source_modality'))}",
        e2e_rng,
    )
    e2e_o = stratified_sample(
        [q for q in dev_qs if q["benchmark"] == "openragbench"],
        10,
        lambda q: modality_bucket(q.get("source_modality")),
        e2e_rng,
    )
    e2e_30 = e2e_v + e2e_m_an + e2e_m_un + e2e_o
    print(
        f"e2e_panel_dev30: total={len(e2e_30)} "
        f"(vidore={len(e2e_v)}, mmlb_ans={len(e2e_m_an)}, mmlb_unans={len(e2e_m_un)}, openrag={len(e2e_o)})",
        flush=True,
    )
    e2e_out = {
        "seed": SEED + 100,
        "description": "Lean E2E 30-query Dev panel (B4a). Strictly Dev only.",
        "queries": e2e_30,
        "counts": {
            "total": len(e2e_30),
            "vidore_v3": len(e2e_v),
            "mmlb_ans": len(e2e_m_an),
            "mmlb_unans": len(e2e_m_un),
            "openragbench": len(e2e_o),
        },
    }
    (OUT_DIR / "e2e_panel_dev30.json").write_text(
        json.dumps(e2e_out, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    print("Saved split_manifest.json, fast_panel_180.json, e2e_panel_dev30.json", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
