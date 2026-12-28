"""Zero-LLM apples-to-apples rescore utility for existing gauntlet_dec2026 report JSONs."""

from __future__ import annotations

import json
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from eval.litgraph_eval import ABSTAIN_RE, _strip_context_headers, has_term, has_unnegated_term


def rescore_report(report_path: Path, gold_by_id: dict[str, dict]) -> dict:
    data = json.loads(report_path.read_text(encoding="utf-8"))
    rows = data.get("rows") or []
    fact_accs: list[float] = []
    trap_passes: list[float] = []
    correct_abstains: list[bool] = []
    false_abstains: list[bool] = []
    exact_100 = 0
    total_fact_qs = 0
    ctx_fact_hits: list[float] = []

    for r in rows:
        it = gold_by_id.get(r.get("id"))
        if not it:
            continue
        ans = str(r.get("answer") or "")
        abstained = bool(ABSTAIN_RE.search(ans[:400]))
        is_partial_or_premise = bool(it.get("must_abstain_part")) or it.get("type") == "false_premise"

        if it.get("answerable"):
            false_abstains.append(abstained and not is_partial_or_premise)
        else:
            correct_abstains.append(abstained)

        cur_acc: float | None = None
        if it.get("facts"):
            cur_acc = statistics.mean(any(has_term(ans, t) for t in g) for g in it["facts"])
            total_fact_qs += 1
        if it.get("forbidden_terms"):
            trap_failed = any(has_unnegated_term(ans, ft) for ft in it["forbidden_terms"])
            if trap_failed:
                cur_acc = 0.0
                trap_passes.append(0.0)
            else:
                trap_passes.append(1.0)
        if it.get("must_abstain_part"):
            part_abstained = bool(ABSTAIN_RE.search(ans))
            eff_acc = float(cur_acc or 0.0)
            if not part_abstained:
                cur_acc = eff_acc * 0.5
            else:
                cur_acc = eff_acc
            trap_passes.append(1.0 if (part_abstained and cur_acc >= 0.99) else 0.0)

        if cur_acc is not None:
            fact_accs.append(cur_acc)
            if cur_acc >= 0.9999:
                exact_100 += 1

        ctx = r.get("context")
        if ctx and it.get("facts"):
            ctx_body = _strip_context_headers(str(ctx))
            ctx_fact_hits.append(statistics.mean(any(has_term(ctx_body, t) for t in g) for g in it["facts"]))

    orig_fact = (data.get("mean") or {}).get("fact_acc")
    return {
        "tag": str(data.get("tag") or report_path.stem),
        "orig_fact": orig_fact,
        "rescored_fact": round(statistics.mean(fact_accs), 4) if fact_accs else None,
        "trap_pass": round(statistics.mean(trap_passes), 4) if trap_passes else None,
        "correct_abstain": round(statistics.mean(correct_abstains), 4) if correct_abstains else None,
        "false_abstain": round(statistics.mean(false_abstains), 4) if false_abstains else None,
        "exact_100": exact_100,
        "total_fact_qs": total_fact_qs,
        "questions": len(rows),
        "ctx_fact_rate": round(statistics.mean(ctx_fact_hits), 4) if ctx_fact_hits else None,
    }


def main() -> None:
    gold_path = HERE / "gauntlet_dec2026.json"
    gold = json.loads(gold_path.read_text(encoding="utf-8"))
    gold_by_id = {it["id"]: it for it in gold}

    reports: list[dict] = []
    for p in sorted(HERE.glob("report_*.json")):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if d.get("suite") == "gauntlet_dec2026":
            reports.append(rescore_report(p, gold_by_id))

    def _fmt(v: float | None) -> str:
        return f"{v:.4f}" if isinstance(v, (int, float)) else "  -   "

    hdr = (
        f"{'Tag':<28} | {'Fact Acc (orig -> rescore)':<26} | {'Trap Pass':<9} | "
        f"{'Corr Abst':<9} | {'Fals Abst':<9} | {'Exact 100% Qs'}"
    )
    print(hdr)
    print("-" * len(hdr))
    for r in reports:
        orig_s = _fmt(r["orig_fact"])
        res_s = _fmt(r["rescored_fact"])
        print(
            f"{r['tag']:<28} | {orig_s} -> {res_s:<16} | {_fmt(r['trap_pass']):<9} | "
            f"{_fmt(r['correct_abstain']):<9} | {_fmt(r['false_abstain']):<9} | "
            f"{r['exact_100']}/{r['total_fact_qs']} (of {r['questions']} Qs)"
        )


if __name__ == "__main__":
    main()
