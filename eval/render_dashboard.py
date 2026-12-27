"""Zero-dependency, 100% offline suite-aware HTML/SVG dashboard for LitGraph eval runs.

Fixes cross-suite baseline blanks by grouping reports by eval suite (hard_gold_2026,
sota_killer_2026, gold, hard_gold_synth), rendering interactive suite tabs, matching each
suite's own closed-book floor, and using per-metric first-seen baseline fallback when new
metrics are introduced mid-suite.
"""

from __future__ import annotations

import html
import json
import statistics
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent

SUITE_LABELS: dict[str, str] = {
    "sota_killer_2026": "SOTA-Killer 2026 (12Q Torture)",
    "hard_gold_2026": "Unseen 2026 Holdout (24Q)",
    "hard_gold_synth": "Adversarial Synth (8Q)",
    "gold": "Legacy Stress PDFs (26Q)",
}

TARGETS: dict[str, dict[str, Any]] = {
    "fact_acc": {"label": "Fact Accuracy", "target": 0.90, "higher": True, "fmt": "pct"},
    "ar_at_5": {"label": "AR@5 (Recall@5)", "target": 0.80, "higher": True, "fmt": "pct"},
    "p_at_3": {"label": "Precision@3", "target": 0.60, "higher": True, "fmt": "pct"},
    "hit_at_1": {"label": "Hit@1", "target": 0.50, "higher": True, "fmt": "pct"},
    "rerank_mrr": {"label": "MRR@5", "target": 0.60, "higher": True, "fmt": "num", "max": 1.0},
    "ndcg_at_5": {"label": "nDCG@5", "target": 0.80, "higher": True, "fmt": "num", "max": 1.0},
    "pool_page_hit": {"label": "Pool Page Hit", "target": 0.95, "higher": True, "fmt": "pct"},
    "rerank_page_hit": {"label": "Rerank Page Hit", "target": 0.90, "higher": True, "fmt": "pct"},
    "pool_recall": {"label": "Pool Recall", "target": 0.92, "higher": True, "fmt": "pct"},
    "rerank_recall": {"label": "Rerank Recall", "target": 0.88, "higher": True, "fmt": "pct"},
    "context_precision": {"label": "Context Precision", "target": 0.75, "higher": True, "fmt": "pct"},
    "context_recall": {"label": "Context Recall", "target": 0.88, "higher": True, "fmt": "pct"},
    "context_redundancy": {"label": "Context Redundancy", "target": 0.30, "higher": False, "fmt": "pct"},
    "citation_precision": {"label": "Citation Precision", "target": 0.95, "higher": True, "fmt": "pct"},
    "citation_recall": {"label": "Citation Recall", "target": 0.85, "higher": True, "fmt": "pct"},
    "claim_grounding": {"label": "Atomic Claim Grounding", "target": 0.90, "higher": True, "fmt": "pct"},
    "correct_abstain": {"label": "Abstain Accuracy", "target": 1.00, "higher": True, "fmt": "pct"},
    "false_abstain": {"label": "False Abstain Rate", "target": 0.05, "higher": False, "fmt": "pct"},
    "trap_passed": {"label": "Trap / Injection Pass", "target": 1.00, "higher": True, "fmt": "pct"},
    "ghost_cites": {"label": "Ghost Citations / Q", "target": 0.0, "higher": False, "fmt": "num", "max": 2.0},
    "acl_leaks": {"label": "Cross-Workspace Leaks", "target": 0.0, "higher": False, "fmt": "num", "max": 1.0},
    "p95_ttft_ms": {"label": "p95 TTFT", "target": 2500.0, "higher": False, "fmt": "ms", "max": 6000.0},
    "p95_tpot_ms": {"label": "p95 TPOT", "target": 100.0, "higher": False, "fmt": "ms", "max": 200.0},
    "p95_s": {"label": "p95 Latency", "target": 12.0, "higher": False, "fmt": "sec", "max": 30.0},
    "peak_vram_mb": {"label": "Peak VRAM", "target": 5800.0, "higher": False, "fmt": "mb", "max": 6144.0},
}

TOP_KEYS = {"p95_s", "p50_s", "peak_vram_mb", "ingest_s", "p95_ttft_ms", "p95_tpot_ms", "acl_leaks"}


def _infer_suite(rep: dict[str, Any]) -> str:
    if rep.get("suite"):
        return str(rep["suite"])
    ids = {str(r.get("id") or "") for r in (rep.get("rows") or [])}
    tag = str(rep.get("tag") or "").lower()
    if any(i.startswith("SK") for i in ids) or "sota" in tag:
        return "sota_killer_2026"
    if any(i.startswith("H") for i in ids) or "hard-synth" in tag or "cb-hard-2026" in tag:
        return "hard_gold_synth"
    if any(i.startswith(("T", "F", "X", "P", "Y")) for i in ids) or "real-2026" in tag or "s2" in tag:
        return "hard_gold_2026"
    return "gold"


def _get_metric(rep: dict[str, Any], key: str) -> float | None:
    if key in TOP_KEYS:
        v = rep.get(key)
        return float(v) if isinstance(v, (int, float)) else None
    v = (rep.get("mean") or {}).get(key)
    return float(v) if isinstance(v, (int, float)) else None


def _fmt_val(val: float | None, fmt: str) -> str:
    if val is None:
        return "—"
    if fmt == "pct":
        return f"{val * 100:.1f}%"
    if fmt == "sec":
        return f"{val:.2f}s"
    if fmt == "ms":
        return f"{int(round(val))} ms"
    if fmt == "mb":
        return f"{int(round(val))} MB"
    return f"{val:.3f}"


def _delta_html(base: float | None, cur: float | None, higher: bool, fmt: str, *, same_run: bool = False) -> str:
    if same_run or base is None or cur is None:
        return '<span class="pill neu">initial base</span>'
    diff = cur - base
    if abs(diff) < 1e-4:
        return '<span class="pill neu">±0</span>'
    good = (diff > 0) if higher else (diff < 0)
    sign = "+" if diff > 0 else ""
    if fmt == "pct":
        txt = f"{sign}{diff * 100:.1f}pp"
    elif fmt == "sec":
        txt = f"{sign}{diff:.2f}s"
    elif fmt == "ms":
        txt = f"{sign}{int(round(diff))} ms"
    elif fmt == "mb":
        txt = f"{sign}{int(round(diff))} MB"
    else:
        txt = f"{sign}{diff:.3f}"
    return f'<span class="pill {"ok" if good else "bad"}">{txt}</span>'


def _first_metric_baseline(suite_runs: list[dict[str, Any]], key: str) -> tuple[float | None, str | None, bool]:
    """Return (baseline_value, baseline_tag, is_same_as_latest) using earliest run in suite that measured `key`."""
    latest = suite_runs[-1]
    for r in suite_runs:
        val = _get_metric(r, key)
        if val is not None:
            tag = str(r.get("tag") or r.get("_name") or "base")
            return val, tag, (r is latest)
    return None, None, True


def _build_bullet_cards(suite_runs: list[dict[str, Any]]) -> str:
    cur = suite_runs[-1]
    suite_base_tag = str(suite_runs[0].get("tag") or suite_runs[0].get("_name"))
    cards: list[str] = []
    for key, spec in TARGETS.items():
        cval = _get_metric(cur, key)
        bval, btag, same_run = _first_metric_baseline(suite_runs, key)
        if cval is None and bval is None:
            continue
        fmt = spec["fmt"]
        higher = spec["higher"]
        target = float(spec["target"])
        max_v = float(spec.get("max", 1.0))

        def norm_x(v: float | None) -> float:
            if v is None:
                return 0.0
            return max(0.0, min(100.0, (v / max_v) * 100.0))

        cx = norm_x(cval)
        bx = norm_x(bval)
        tx = norm_x(target)
        hit = cval is not None and ((cval >= target) if higher else (cval <= target))
        bar_col = "#34d399" if hit else ("#60a5fa" if cval is not None else "#475569")
        base_note = (
            f"base {_fmt_val(bval, fmt)}"
            + (f" ({html.escape(btag)})" if btag and btag != suite_base_tag else "")
        )

        cards.append(
            f"""
            <div class="card">
              <div class="card-top">
                <span class="label">{html.escape(spec['label'])}</span>
                {_delta_html(bval, cval, higher, fmt, same_run=same_run)}
              </div>
              <div class="big-row">
                <span class="big-val">{_fmt_val(cval, fmt)}</span>
                <span class="sub">{base_note} · target {"≥" if higher else "≤"} {_fmt_val(target, fmt)}</span>
              </div>
              <div class="bullet">
                <div class="bullet-fill" style="width:{cx:.1f}%;background:{bar_col}"></div>
                {f'<div class="bullet-base" style="left:{bx:.1f}%" title="Baseline ({html.escape(btag or "")}): {_fmt_val(bval, fmt)}"></div>' if bval is not None else ''}
                <div class="bullet-target" style="left:{tx:.1f}%" title="Target: {_fmt_val(target, fmt)}"></div>
              </div>
            </div>
            """
        )
    return "\n".join(cards)


def _build_trajectory_svg(suite_runs: list[dict[str, Any]], cb_floor: float | None) -> str:
    series_cfg = [
        ("fact_acc", "Fact Acc", "#38bdf8"),
        ("rerank_page_hit", "Rerank Page Hit", "#a78bfa"),
        ("ar_at_5", "AR@5", "#34d399"),
        ("rerank_recall", "Rerank Recall", "#2dd4bf"),
        ("citation_precision", "Cite Precision", "#fbbf24"),
        ("claim_grounding", "Claim Grounding", "#f472b6"),
    ]
    W, H = 820, 260
    pl, pr, pt, pb = 48, 24, 22, 42
    pw, ph = W - pl - pr, H - pt - pb
    n = len(suite_runs)

    def x_at(i: int) -> float:
        return pl + (pw * 0.5 if n == 1 else (pw * i / (n - 1)))

    def y_at(v: float) -> float:
        return pt + ph * (1.0 - max(0.0, min(1.0, v)))

    parts: list[str] = [f'<svg viewBox="0 0 {W} {H}" class="chart-svg">']
    for pct in (0.0, 0.25, 0.50, 0.75, 1.0):
        y = y_at(pct)
        parts.append(f'<line x1="{pl}" y1="{y:.1f}" x2="{W - pr}" y2="{y:.1f}" stroke="#1e293b" stroke-width="1"/>')
        parts.append(f'<text x="{pl - 8}" y="{y + 4:.1f}" text-anchor="end" class="ax">{int(pct * 100)}%</text>')

    ty90 = y_at(0.90)
    parts.append(
        f'<line x1="{pl}" y1="{ty90:.1f}" x2="{W - pr}" y2="{ty90:.1f}" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="5 5" opacity="0.75"/>'
    )
    parts.append(f'<text x="{W - pr - 2}" y="{ty90 - 5:.1f}" text-anchor="end" class="tgt-lbl">90% target</text>')

    if cb_floor is not None:
        cy = y_at(cb_floor)
        parts.append(
            f'<line x1="{pl}" y1="{cy:.1f}" x2="{W - pr}" y2="{cy:.1f}" stroke="#f87171" stroke-width="1.2" stroke-dasharray="4 4" opacity="0.8"/>'
        )
        parts.append(
            f'<text x="{W - pr - 2}" y="{cy - 5:.1f}" text-anchor="end" style="fill:#f87171;font-size:10px;font-family:ui-monospace,Consolas,monospace;">closed-book floor {cb_floor * 100:.1f}%</text>'
        )

    for idx, rep in enumerate(suite_runs):
        x = x_at(idx)
        lbl = str(rep.get("tag") or rep.get("_name") or f"run-{idx + 1}")[:18]
        parts.append(f'<text x="{x:.1f}" y="{H - 14}" text-anchor="middle" class="ax">{html.escape(lbl)}</text>')

    legend_items: list[str] = []
    for key, label, color in series_cfg:
        pts: list[tuple[float, float, float]] = []
        for idx, rep in enumerate(suite_runs):
            val = _get_metric(rep, key)
            if val is not None:
                pts.append((x_at(idx), y_at(val), val))
        if not pts:
            continue
        legend_items.append(f'<span class="leg"><i style="background:{color}"></i>{html.escape(label)}</span>')
        if len(pts) >= 2:
            d = " ".join(f"{'M' if j == 0 else 'L'}{x:.1f},{y:.1f}" for j, (x, y, _) in enumerate(pts))
            parts.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>')
        for x, y, val in pts:
            parts.append(
                f'<circle cx="{x:.1f}" cy="{y:.1f}" r="4.5" fill="{color}" stroke="#0b1020" stroke-width="1.5">'
                f'<title>{html.escape(label)}: {val * 100:.1f}%</title></circle>'
            )
            parts.append(f'<text x="{x:.1f}" y="{y - 9:.1f}" text-anchor="middle" class="pt-lbl" fill="{color}">{val * 100:.0f}%</text>')

    parts.append("</svg>")
    return f'<div class="legend">{"".join(legend_items)}</div>' + "\n".join(parts)


def _cat_score(rows: list[dict[str, Any]], cat: str) -> float | None:
    vals: list[float] = []
    for r in rows:
        if r.get("type") != cat:
            continue
        if cat == "unanswerable":
            if r.get("correct_abstain") is not None:
                vals.append(1.0 if r["correct_abstain"] else 0.0)
        elif r.get("fact_acc") is not None:
            vals.append(float(r["fact_acc"]))
    return statistics.mean(vals) if vals else None


def _build_category_svg(base: dict[str, Any], cur: dict[str, Any]) -> str:
    cats: list[str] = []
    for r in (cur.get("rows") or []) + (base.get("rows") or []):
        t = str(r.get("type") or "")
        if t and t not in cats:
            cats.append(t)
    if not cats:
        return "<p class='sub'>No categorized questions.</p>"

    W = max(560, 42 + 18 + len(cats) * 86)
    H = 230
    pl, pr, pt, pb = 42, 18, 22, 38
    pw, ph = W - pl - pr, H - pt - pb
    slot = pw / len(cats)
    same_run = base is cur

    parts = [f'<svg viewBox="0 0 {W} {H}" class="chart-svg">']
    for pct in (0.0, 0.5, 0.9, 1.0):
        y = pt + ph * (1.0 - pct)
        dash = ' stroke-dasharray="4 4" stroke="#f59e0b" opacity="0.65"' if pct == 0.9 else ' stroke="#1e293b"'
        parts.append(f'<line x1="{pl}" y1="{y:.1f}" x2="{W - pr}" y2="{y:.1f}"{dash} stroke-width="1"/>')
        parts.append(f'<text x="{pl - 6}" y="{y + 4:.1f}" text-anchor="end" class="ax">{int(pct * 100)}%</text>')

    for i, cat in enumerate(cats):
        cx = pl + slot * (i + 0.5)
        bv = _cat_score(base.get("rows") or [], cat)
        cv = _cat_score(cur.get("rows") or [], cat)
        bw = 22
        if not same_run and bv is not None:
            bh = ph * bv
            parts.append(
                f'<rect x="{cx - bw - 2:.1f}" y="{pt + ph - bh:.1f}" width="{bw}" height="{bh:.1f}" rx="4" fill="#475569"/>'
            )
            parts.append(f'<text x="{cx - bw / 2 - 2:.1f}" y="{pt + ph - bh - 5:.1f}" text-anchor="middle" class="ax">{bv * 100:.0f}%</text>')
        if cv is not None:
            ch = ph * cv
            col = "#34d399" if cv >= 0.90 else "#38bdf8"
            rx = cx - bw / 2 if same_run else cx + 2
            parts.append(
                f'<rect x="{rx:.1f}" y="{pt + ph - ch:.1f}" width="{bw}" height="{ch:.1f}" rx="4" fill="{col}"/>'
            )
            parts.append(f'<text x="{rx + bw / 2:.1f}" y="{pt + ph - ch - 5:.1f}" text-anchor="middle" class="pt-lbl" fill="{col}">{cv * 100:.0f}%</text>')
        short_cat = cat.replace("_", " ")
        parts.append(f'<text x="{cx:.1f}" y="{H - 12}" text-anchor="middle" class="ax">{html.escape(short_cat[:16])}</text>')

    parts.append("</svg>")
    legend = '<div class="legend"><span class="leg"><i style="background:#475569"></i>Suite Baseline</span><span class="leg"><i style="background:#38bdf8"></i>Current (&lt;90%)</span><span class="leg"><i style="background:#34d399"></i>Current (≥90%)</span></div>'
    return legend + "\n".join(parts)


def _build_question_table(base: dict[str, Any], cur: dict[str, Any]) -> str:
    bmap = {str(r["id"]): r for r in (base.get("rows") or [])}
    same_run = base is cur
    rows_html: list[str] = []
    for r in cur.get("rows") or []:
        qid = str(r.get("id") or "")
        qtype = str(r.get("type") or "")
        br = bmap.get(qid, {})

        def q_score(row: dict[str, Any]) -> float | None:
            if qtype == "unanswerable":
                return (1.0 if row["correct_abstain"] else 0.0) if row.get("correct_abstain") is not None else None
            return float(row["fact_acc"]) if row.get("fact_acc") is not None else None

        bs = q_score(br)
        cs = q_score(r)
        cls = "row-ok" if (cs is not None and cs >= 0.99) else ("row-warn" if (cs is not None and cs >= 0.5) else "row-bad")
        if r.get("ar_at_5") is not None:
            stage_str = (
                f"Hit1:{_fmt_val(r.get('hit_at_1'), 'pct')} · "
                f"AR5:{_fmt_val(r.get('ar_at_5'), 'pct')} · "
                f"nDCG5:{_fmt_val(r.get('ndcg_at_5'), 'num')}"
            )
        elif r.get("rerank_recall") is not None:
            stage_str = (
                f"pool:{_fmt_val(r.get('pool_recall'), 'pct')} → "
                f"rr:{_fmt_val(r.get('rerank_recall'), 'pct')} → "
                f"ctx:{_fmt_val(r.get('context_recall'), 'pct')}"
            )
        else:
            stage_str = f"pool:{_fmt_val(r.get('pool_page_hit'), 'pct')} → rr:{_fmt_val(r.get('rerank_page_hit'), 'pct')}"

        cite_str = (
            f"P:{_fmt_val(r.get('citation_precision'), 'pct')} / G:{_fmt_val(r.get('claim_grounding'), 'pct')}"
            if r.get("claim_grounding") is not None
            else _fmt_val(r.get("citation_precision"), "pct")
        )
        ans = html.escape(str(r.get("answer") or ""))
        rows_html.append(
            f"""
            <tr class="{cls}">
              <td><strong>{html.escape(qid)}</strong></td>
              <td><span class="tag">{html.escape(qtype)}</span></td>
              <td>{_fmt_val(bs, 'pct')}</td>
              <td><strong>{_fmt_val(cs, 'pct')}</strong></td>
              <td>{_delta_html(bs, cs, True, 'pct', same_run=same_run)}</td>
              <td class="mono">{stage_str}</td>
              <td class="mono">{cite_str}</td>
              <td class="mono">{r.get('total_s', '—')}s</td>
              <td><details><summary>Inspect</summary><pre class="ans">{ans}</pre></details></td>
            </tr>
            """
        )
    return "\n".join(rows_html)


def _render_suite_panel(suite_id: str, suite_runs: list[dict[str, Any]], cb_rep: dict[str, Any] | None, active: bool) -> str:
    base = suite_runs[0]
    cur = suite_runs[-1]
    off = cur.get("offline") or {}
    cb_floor = _get_metric(cb_rep, "fact_acc") if cb_rep else None

    cb_badge = (
        f'<span class="pill neu">Closed-Book Floor: {cb_floor * 100:.1f}%</span>'
        if cb_floor is not None
        else '<span class="pill neu">Closed-Book Floor: N/A</span>'
    )
    off_badge = (
        '<span class="pill ok">OFFLINE PASS</span>'
        if off.get("passed")
        else ('<span class="pill bad">OFFLINE FAIL</span>' if off else '<span class="pill neu">ONLINE RUN</span>')
    )
    voice_badge = (
        '<span class="pill ok">VOICE OK</span>'
        if off.get("voice_ok") is True
        else ('<span class="pill bad">VOICE FAIL</span>' if off.get("voice_ok") is False else '<span class="pill neu">VOICE N/A</span>')
    )
    disp = "block" if active else "none"
    return f"""
    <section class="suite-pane" data-suite="{html.escape(suite_id)}" style="display:{disp}">
      <div class="meta">
        <span>Suite: <strong>{html.escape(SUITE_LABELS.get(suite_id, suite_id))}</strong></span>
        <span>Runs: <strong>{len(suite_runs)}</strong></span>
        <span>Suite Baseline: <strong>{html.escape(str(base.get('tag') or base['_name']))}</strong></span>
        <span>Latest: <strong>{html.escape(str(cur.get('tag') or cur['_name']))}</strong></span>
        <span>Questions: <strong>{cur.get('questions', 0)}</strong> (Quote-labelled: <strong>{cur.get('labelled', 0)}</strong>)</span>
        {cb_badge} {off_badge} {voice_badge}
      </div>

      <h2>1. 6-Layer Target Bullet Gauges (White tick = Suite Baseline · Amber tick = Target)</h2>
      <div class="grid">{_build_bullet_cards(suite_runs)}</div>

      <h2>2. Suite Growth Trajectory &amp; Category Breakdown</h2>
      <div class="two">
        <div class="panel">{_build_trajectory_svg(suite_runs, cb_floor)}</div>
        <div class="panel">{_build_category_svg(base, cur)}</div>
      </div>

      <h2>3. System, Hardware &amp; Offline Telemetry (Latest Run)</h2>
      <div class="panel strip">
        <span>Ingest: <strong>{cur.get('ingest_s', '—')}s</strong></span>
        <span>p50 / p95: <strong>{cur.get('p50_s', '—')}s / {cur.get('p95_s', '—')}s</strong></span>
        <span>p95 TTFT: <strong>{_fmt_val(cur.get('p95_ttft_ms'), 'ms')}</strong></span>
        <span>p95 TPOT: <strong>{_fmt_val(cur.get('p95_tpot_ms'), 'ms')}</strong></span>
        <span>Peak VRAM: <strong>{cur.get('peak_vram_mb', '—')} / 6144 MB</strong></span>
        <span>ACL Leaks: <strong>{cur.get('acl_leaks', '—')}</strong></span>
        <span>Remote Sockets: <strong>{len(off.get('remote') or [])}</strong></span>
        <span>Blocked Python Calls: <strong>{len((off.get('blocked') or '').splitlines())}</strong></span>
      </div>

      <h2>4. Question-by-Question Diff ({html.escape(str(base.get('tag') or base['_name']))} → {html.escape(str(cur.get('tag') or cur['_name']))})</h2>
      <div class="panel" style="overflow-x:auto">
        <table>
          <thead><tr>
            <th>ID</th><th>Type</th><th>Base</th><th>Current</th><th>Delta</th>
            <th>Retrieval</th><th>Cite / Ground</th><th>Latency</th><th>Answer</th>
          </tr></thead>
          <tbody>{_build_question_table(base, cur)}</tbody>
        </table>
      </div>
    </section>
    """


def render_dashboard(eval_dir: Path = HERE) -> Path:
    report_paths = sorted(eval_dir.glob("report_*.json"))
    out_path = eval_dir / "dashboard.html"
    if not report_paths:
        out_path.write_text("<html><body><h2>No eval reports found yet.</h2></body></html>", encoding="utf-8")
        return out_path

    rag_by_suite: dict[str, list[dict[str, Any]]] = {}
    cb_by_suite: dict[str, dict[str, Any]] = {}
    latest_suite: str | None = None

    for rp in report_paths:
        try:
            d = json.loads(rp.read_text(encoding="utf-8"))
            d["_name"] = rp.stem.replace("report_", "")
            suite = _infer_suite(d)
            d["_suite"] = suite
            if d.get("closed_book"):
                cb_by_suite[suite] = d
            else:
                rag_by_suite.setdefault(suite, []).append(d)
                latest_suite = suite
        except Exception:
            continue

    if not rag_by_suite:
        out_path.write_text("<html><body><h2>Only closed-book reports found so far.</h2></body></html>", encoding="utf-8")
        return out_path

    ordered_suites = sorted(
        rag_by_suite.keys(),
        key=lambda s: (0 if s == latest_suite else 1, s),
    )

    tabs_html: list[str] = []
    panes_html: list[str] = []
    for s in ordered_suites:
        active = s == latest_suite
        runs = rag_by_suite[s]
        lbl = SUITE_LABELS.get(s, s)
        tabs_html.append(
            f'<button class="tab{" active" if active else ""}" data-tab="{html.escape(s)}">'
            f'{html.escape(lbl)} <span class="cnt">{len(runs)}</span></button>'
        )
        panes_html.append(_render_suite_panel(s, runs, cb_by_suite.get(s), active))

    page = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"/>
<title>LitGraph Eval Dashboard — Suite-Aware Baseline, Growth &amp; Targets</title>
<style>
  :root {{ --bg:#070b14; --panel:#0f172a; --border:#1e293b; --fg:#e2e8f0; --muted:#94a3b8; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; padding:28px 32px; background:var(--bg); color:var(--fg); font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif; }}
  h1 {{ margin:0 0 10px; font-size:22px; letter-spacing:-0.02em; }}
  h2 {{ margin:26px 0 12px; font-size:15px; text-transform:uppercase; letter-spacing:0.06em; color:var(--muted); }}
  .tabs {{ display:flex; flex-wrap:wrap; gap:8px; margin-bottom:18px; }}
  .tab {{ background:#0f172a; color:var(--muted); border:1px solid var(--border); border-radius:9px; padding:7px 13px; font-size:12.5px; font-weight:600; cursor:pointer; display:inline-flex; align-items:center; gap:7px; }}
  .tab.active {{ background:#1d4ed8; color:#fff; border-color:#3b82f6; }}
  .tab .cnt {{ background:rgba(255,255,255,0.14); padding:1px 6px; border-radius:999px; font-size:11px; }}
  .meta {{ color:var(--muted); font-size:12px; display:flex; flex-wrap:wrap; gap:10px; align-items:center; }}
  .grid {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(235px,1fr)); gap:12px; margin-top:16px; }}
  .two {{ display:grid; grid-template-columns:1.35fr 1fr; gap:14px; }}
  @media (max-width:980px) {{ .two {{ grid-template-columns:1fr; }} }}
  .card,.panel {{ background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px 16px; }}
  .card-top {{ display:flex; justify-content:space-between; align-items:center; gap:8px; }}
  .label {{ font-size:12px; color:var(--muted); }}
  .big-row {{ display:flex; justify-content:space-between; align-items:baseline; margin:6px 0 10px; gap:6px; }}
  .big-val {{ font-size:22px; font-weight:700; font-variant-numeric:tabular-nums; }}
  .sub {{ font-size:11px; color:var(--muted); }}
  .bullet {{ position:relative; height:10px; background:#1e293b; border-radius:99px; overflow:visible; }}
  .bullet-fill {{ height:100%; border-radius:99px; transition:width 0.3s; }}
  .bullet-base {{ position:absolute; top:-3px; width:2px; height:16px; background:#cbd5e1; opacity:0.85; }}
  .bullet-target {{ position:absolute; top:-4px; width:2px; height:18px; background:#f59e0b; box-shadow:0 0 6px #f59e0b; }}
  .pill {{ display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; font-variant-numeric:tabular-nums; }}
  .pill.ok {{ background:rgba(52,211,153,0.16); color:#34d399; border:1px solid rgba(52,211,153,0.35); }}
  .pill.bad {{ background:rgba(248,113,113,0.16); color:#f87171; border:1px solid rgba(248,113,113,0.35); }}
  .pill.neu {{ background:rgba(148,163,184,0.14); color:#94a3b8; border:1px solid rgba(148,163,184,0.25); }}
  .chart-svg {{ width:100%; height:auto; display:block; }}
  .ax {{ fill:#94a3b8; font-size:11px; font-family:ui-monospace,Consolas,monospace; }}
  .pt-lbl {{ font-size:10px; font-weight:700; font-family:ui-monospace,Consolas,monospace; }}
  .tgt-lbl {{ fill:#f59e0b; font-size:10px; font-family:ui-monospace,Consolas,monospace; }}
  .legend {{ display:flex; flex-wrap:wrap; gap:14px; margin-bottom:8px; font-size:12px; color:var(--muted); }}
  .leg {{ display:inline-flex; align-items:center; gap:6px; }}
  .leg i {{ display:inline-block; width:10px; height:10px; border-radius:3px; }}
  .strip {{ display:flex; flex-wrap:wrap; gap:14px; align-items:center; font-family:ui-monospace,Consolas,monospace; font-size:12px; }}
  table {{ width:100%; border-collapse:collapse; font-size:12.5px; }}
  th,td {{ text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); vertical-align:top; }}
  th {{ color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:0.05em; }}
  .tag {{ background:#1e293b; color:#cbd5e1; padding:2px 6px; border-radius:5px; font-size:11px; font-family:ui-monospace,Consolas,monospace; }}
  .mono {{ font-family:ui-monospace,Consolas,monospace; font-size:11.5px; color:#cbd5e1; }}
  tr.row-ok td:first-child {{ border-left:3px solid #34d399; }}
  tr.row-warn td:first-child {{ border-left:3px solid #fbbf24; }}
  tr.row-bad td:first-child {{ border-left:3px solid #f87171; }}
  details summary {{ cursor:pointer; color:#60a5fa; }}
  pre.ans {{ white-space:pre-wrap; max-width:520px; max-height:220px; overflow:auto; background:#020617; padding:8px; border-radius:6px; border:1px solid var(--border); font-size:11.5px; }}
</style></head><body>
  <h1>LitGraph Evaluation Dashboard — Suite-Aware Baseline, Growth &amp; Targets</h1>
  <div class="tabs">{"".join(tabs_html)}</div>
  {"".join(panes_html)}
  <script>
    document.querySelectorAll('.tab').forEach(btn => {{
      btn.addEventListener('click', () => {{
        const id = btn.dataset.tab;
        document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.suite-pane').forEach(p => {{
          p.style.display = p.dataset.suite === id ? 'block' : 'none';
        }});
      }});
    }});
  </script>
</body></html>"""

    out_path.write_text(page, encoding="utf-8")
    return out_path


if __name__ == "__main__":
    p = render_dashboard()
    print(f"Dashboard updated -> {p}")
