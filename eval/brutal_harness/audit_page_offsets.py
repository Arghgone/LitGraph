"""Stage 0.1: Gold Page-Numbering Audit for brutal_mixed_60.

Checks:
1. The exact query(ies) with page == 0.
2. For each vidore_v3 subset present and for mmlongbench_doc, samples 5 gold
   pages from different PDFs and compares PDF page text (fitz at 0-based
   indices page-1, page, page+1) against query + gold_answer keywords.
3. Saves structured verdict to eval/brutal_harness/page_offset_audit.json.
"""

from __future__ import annotations

import json
import random
import re
import sys
from collections import defaultdict
from pathlib import Path

import fitz

ROOT = Path(__file__).resolve().parents[2]
CORPUS_DIR = ROOT / "eval" / "brutal_mixed_60"
PDFS_DIR = CORPUS_DIR / "pdfs"
OUT_PATH = ROOT / "eval" / "brutal_harness" / "page_offset_audit.json"

STOPWORDS = {
    "the", "and", "for", "that", "this", "with", "from", "what", "when", "where",
    "which", "were", "have", "has", "had", "are", "was", "not", "but", "into",
    "about", "more", "most", "than", "then", "also", "been", "being", "their",
    "there", "they", "them", "these", "those", "such", "does", "did", "how",
    "many", "much", "who", "whom", "whose", "will", "would", "could", "should",
    "can", "may", "might", "between", "during", "after", "before", "over",
    "under", "per", "percent", "percentage", "page", "report", "document",
    "according", "show", "shown", "table", "figure", "chart", "number", "total",
    "les", "des", "une", "dans", "pour", "par", "sur", "est", "sont", "avec",
    "plus", "qui", "que", "aux", "ces", "cette", "pas", "nous", "vous", "elle",
}


def extract_keywords(text: str) -> set[str]:
    if not text:
        return set()
    tokens = re.findall(r"[A-Za-zÀ-ÖØ-öø-ÿ0-9]+(?:[.,][0-9]+)?", text.lower())
    out = set()
    for t in tokens:
        t_clean = t.strip(".,")
        if len(t_clean) >= 4 and t_clean not in STOPWORDS:
            out.add(t_clean)
        elif re.search(r"\d", t_clean) and len(t_clean) >= 2:
            out.add(t_clean)
    return out


def score_page(doc: fitz.Document, idx0: int, keywords: set[str]) -> tuple[int, int, list[str]]:
    if idx0 < 0 or idx0 >= len(doc):
        return -1, 0, []
    txt = (doc[idx0].get_text("text") or "").lower()
    if not txt.strip():
        return 0, 0, []
    hits = sorted([kw for kw in keywords if kw in txt])
    return len(hits), len(txt), hits[:8]


def main() -> int:
    queries = json.loads((CORPUS_DIR / "queries_unified.json").read_text(encoding="utf-8"))
    manifest = json.loads((CORPUS_DIR / "manifest.json").read_text(encoding="utf-8"))

    # 1. Find all queries with page <= 0
    non_pos = []
    for q in queries:
        for ev in q.get("required_evidence") or []:
            pages = ev.get("pages") or []
            bad = [p for p in pages if isinstance(p, (int, float)) and p <= 0]
            if bad:
                non_pos.append({
                    "id": q["id"],
                    "benchmark": q["benchmark"],
                    "subset": q.get("subset"),
                    "pdf_filename": ev.get("pdf_filename"),
                    "pages": pages,
                    "bad_pages": bad,
                    "query": q.get("query"),
                    "gold_answer": str(q.get("gold_answer") or "")[:300],
                })

    print(f"=== Queries with page <= 0: {len(non_pos)} ===", flush=True)
    for item in non_pos:
        print(json.dumps(item, ensure_ascii=False, indent=2), flush=True)

    # Check text at 0-based index 0 and 1 for the lone page==0 query if any
    zero_checks = []
    for item in non_pos:
        pdf_path = PDFS_DIR / str(item["pdf_filename"])
        if pdf_path.exists():
            doc = fitz.open(str(pdf_path))
            kws = extract_keywords(f"{item['query']} {item['gold_answer']}")
            s0 = score_page(doc, 0, kws)
            s1 = score_page(doc, 1, kws)
            zero_checks.append({
                "id": item["id"],
                "pdf": item["pdf_filename"],
                "num_pages": len(doc),
                "idx0_hits": s0[0], "idx0_chars": s0[1], "idx0_sample": s0[2],
                "idx1_hits": s1[0], "idx1_chars": s1[1], "idx1_sample": s1[2],
            })
            doc.close()

    # 2. Group answerable page-level evidence by group key
    groups: dict[str, dict[str, list[dict]]] = defaultdict(lambda: defaultdict(list))
    for q in queries:
        bm = q.get("benchmark")
        if bm not in {"vidore_v3", "mmlongbench_doc"}:
            continue
        if q.get("unanswerable"):
            continue
        subset = q.get("subset") or bm
        key = subset if bm == "vidore_v3" else "mmlongbench_doc"
        for ev in q.get("required_evidence") or []:
            pdf_fn = ev.get("pdf_filename")
            pages = [int(p) for p in (ev.get("pages") or []) if isinstance(p, (int, float)) and int(p) >= 1]
            if pdf_fn and pages:
                groups[key][pdf_fn].append({"q": q, "page": pages[0], "all_pages": pages})

    rng = random.Random(42)
    audit_results: dict[str, dict] = {}
    any_systematic_shift = False

    print("\n=== Offset Audit (page-1 vs page vs page+1 as 0-based fitz index) ===", flush=True)
    for key in sorted(groups.keys()):
        pdf_map = groups[key]
        pdfs = sorted(pdf_map.keys())
        rng.shuffle(pdfs)
        selected = pdfs[:5]

        samples = []
        best_counts = {"page-1 (1-idx)": 0, "page (0-idx)": 0, "page+1 (-1-idx)": 0, "tie/empty": 0}
        total_hits = {"page-1": 0, "page": 0, "page+1": 0}

        for pdf_fn in selected:
            cand_list = pdf_map[pdf_fn]
            rng.shuffle(cand_list)
            # Prefer a query with decent answer/query keywords
            chosen = cand_list[0]
            for c in cand_list[:10]:
                if len(extract_keywords(f"{c['q'].get('query','')} {c['q'].get('gold_answer','')}")) >= 4:
                    chosen = c
                    break
            q = chosen["q"]
            gold_p = chosen["page"]
            kws = extract_keywords(f"{q.get('query','')} {q.get('gold_answer','')}")
            pdf_path = PDFS_DIR / pdf_fn
            doc = fitz.open(str(pdf_path))
            s_m1 = score_page(doc, gold_p - 1, kws)
            s_0 = score_page(doc, gold_p, kws)
            s_p1 = score_page(doc, gold_p + 1, kws)
            num_pages = len(doc)
            doc.close()

            total_hits["page-1"] += max(0, s_m1[0])
            total_hits["page"] += max(0, s_0[0])
            total_hits["page+1"] += max(0, s_p1[0])

            scores = {"page-1 (1-idx)": s_m1[0], "page (0-idx)": s_0[0], "page+1 (-1-idx)": s_p1[0]}
            max_s = max(scores.values())
            winners = [k for k, v in scores.items() if v == max_s]
            if max_s <= 0 or len(winners) > 1:
                winner = "tie/empty"
            else:
                winner = winners[0]
            best_counts[winner] += 1

            samples.append({
                "id": q["id"],
                "pdf": pdf_fn,
                "num_pages": num_pages,
                "gold_page": gold_p,
                "kw_count": len(kws),
                "hits_page_minus_1": s_m1[0],
                "hits_page": s_0[0],
                "hits_page_plus_1": s_p1[0],
                "winner": winner,
                "sample_hits_m1": s_m1[2],
                "sample_hits_0": s_0[2],
            })

        # Determine verdict
        if best_counts["page (0-idx)"] > best_counts["page-1 (1-idx)"] and total_hits["page"] > total_hits["page-1"]:
            verdict = "LIKELY_0_INDEXED"
            any_systematic_shift = True
        elif best_counts["page+1 (-1-idx)"] > best_counts["page-1 (1-idx)"] and total_hits["page+1"] > total_hits["page-1"]:
            verdict = "LIKELY_SHIFTED_MINUS_1"
            any_systematic_shift = True
        else:
            verdict = "1_INDEXED_OK"

        audit_results[key] = {
            "num_pdfs_in_group": len(pdf_map),
            "sampled_pdfs": len(samples),
            "best_counts": best_counts,
            "total_hits": total_hits,
            "verdict": verdict,
            "samples": samples,
        }
        print(
            f"[{key}] pdfs={len(pdf_map)} sampled={len(samples)} "
            f"total_hits(p-1={total_hits['page-1']}, p={total_hits['page']}, p+1={total_hits['page+1']}) "
            f"winners={best_counts} -> {verdict}",
            flush=True,
        )

    out = {
        "non_positive_pages": non_pos,
        "zero_checks": zero_checks,
        "groups": audit_results,
        "any_systematic_shift": any_systematic_shift,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved audit to {OUT_PATH}", flush=True)
    return 2 if any_systematic_shift else 0


if __name__ == "__main__":
    raise SystemExit(main())
