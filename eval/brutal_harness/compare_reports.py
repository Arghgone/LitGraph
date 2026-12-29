"""Paired diagnostic comparison: M1 (B2) vs main (B1) with win/loss/tie + bootstrap 95% CI.

Does NOT declare a winner on diagnostic panels. Computes paired bootstrap over 10,000
resamples (seed=42) on (M1 - main) for overall and per-benchmark headline metrics on
Dev and Val separately.
"""

from __future__ import annotations

import argparse
import json
import random
from pathlib import Path
from typing import Any


def paired_stats(a_vals: list[float], b_vals: list[float], *, n_boot: int = 10000, seed: int = 42) -> dict[str, Any]:
    """Compute mean(a), mean(b), delta=mean(a-b), win/loss/tie, and paired bootstrap 95% CI."""
    assert len(a_vals) == len(b_vals)
    n = len(a_vals)
    if n == 0:
        return {"n": 0}
    wins = sum(1 for a, b in zip(a_vals, b_vals) if a > b + 1e-9)
    losses = sum(1 for a, b in zip(a_vals, b_vals) if b > a + 1e-9)
    ties = n - wins - losses
    diffs = [a - b for a, b in zip(a_vals, b_vals)]
    mean_a = sum(a_vals) / n
    mean_b = sum(b_vals) / n
    delta = sum(diffs) / n

    rng = random.Random(seed)
    boot = []
    for _ in range(n_boot):
        s = 0.0
        for _i in range(n):
            s += diffs[rng.randrange(n)]
        boot.append(s / n)
    boot.sort()
    lo = boot[int(0.025 * n_boot)]
    hi = boot[int(0.975 * n_boot)]
    return {
        "n": n,
        "m1": round(mean_a, 4),
        "main": round(mean_b, 4),
        "delta": round(delta, 4),
        "ci95": [round(lo, 4), round(hi, 4)],
        "wins": wins,
        "losses": losses,
        "ties": ties,
    }


def compare(m1_path: Path, main_path: Path, out_path: Path) -> dict[str, Any]:
    r_m1 = json.loads(m1_path.read_text(encoding="utf-8"))
    r_main = json.loads(main_path.read_text(encoding="utf-8"))
    map_m1 = {r["id"]: r for r in r_m1["records"]}
    map_main = {r["id"]: r for r in r_main["records"]}
    common_ids = sorted(set(map_m1) & set(map_main))

    result: dict[str, Any] = {
        "m1_report": str(m1_path),
        "main_report": str(main_path),
        "common_queries": len(common_ids),
        "note": "DIAGNOSTIC COMPARISON ONLY — no winner declared on diagnostic panel.",
        "splits": {},
    }

    for sp in ("dev", "val"):
        ids_sp = [qid for qid in common_ids if map_m1[qid]["split"] == sp]
        if not ids_sp:
            continue
        ans_ids = [qid for qid in ids_sp if not map_m1[qid]["unanswerable"]]
        v_ids = [qid for qid in ans_ids if map_m1[qid]["benchmark"] == "vidore_v3"]
        m_ids = [qid for qid in ans_ids if map_m1[qid]["benchmark"] == "mmlongbench_doc"]
        o_ids = [qid for qid in ans_ids if map_m1[qid]["benchmark"] == "openragbench"]

        def _pair(qids: list[str], key: str) -> dict[str, Any]:
            return paired_stats(
                [float(map_m1[q][key]) for q in qids],
                [float(map_main[q][key]) for q in qids],
            )

        def _pair_overall_r8(qids: list[str]) -> dict[str, Any]:
            def _v(rec: dict) -> float:
                return float(rec["doc_recall@8"] if rec["benchmark"] == "openragbench" else rec["page_recall@8"])
            return paired_stats([_v(map_m1[q]) for q in qids], [_v(map_main[q]) for q in qids])

        result["splits"][sp] = {
            "overall_answerable_r8": _pair_overall_r8(ans_ids),
            "overall_doc_recall@8": _pair(ans_ids, "doc_recall@8"),
            "vidore_v3": {
                "ndcg@10": _pair(v_ids, "ndcg@10"),
                "page_recall@8": _pair(v_ids, "page_recall@8"),
                "doc_recall@8": _pair(v_ids, "doc_recall@8"),
            },
            "mmlongbench_doc_scoped": {
                "page_recall@8": _pair(m_ids, "page_recall@8"),
                "page_recall@5": _pair(m_ids, "page_recall@5"),
            },
            "openragbench": {
                "doc_recall@8": _pair(o_ids, "doc_recall@8"),
                "doc_mrr": _pair(o_ids, "doc_mrr"),
            },
        }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps(result, indent=2), flush=True)
    return result


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--m1", required=True)
    ap.add_argument("--main", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    compare(Path(args.m1), Path(args.main), Path(args.out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
