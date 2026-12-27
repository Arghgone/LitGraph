"""Build the Unseen December 2026 Multi-Domain Brutal Gauntlet Corpus + Extract Pack.

Usage:
  python eval/build_gauntlet_dec2026.py
"""
from __future__ import annotations

import re
import time
import urllib.request
from pathlib import Path

import pymupdf

HERE = Path(__file__).resolve().parent
GAUNTLET_DIR = HERE / "gauntlet_dec2026"
EXTRACT_PATH = HERE / "gauntlet_dec2026_extract.txt"

ARXIV_PAPERS: list[tuple[str, str]] = [
    ("2612.09456", "Clinical EHR Sister A: HiSAR EHR World Modeling (13p, 12 tables)"),
    ("2612.09457", "Clinical EHR Sister B: Autoregressive Patient Simulators (11p, 9 tables)"),
    ("2612.32494", "Critical Care ICU: Foundation Models on Medical History (36p, 15 tables)"),
    ("2612.00052", "Flood Mapping: Environment-Aware Event Selection (20p, 11 tables)"),
    ("2612.36566", "Actuarial Flood CAT Models: Distributional Regression (51p, 17 tables)"),
    ("2612.15168", "Cosmology: Model-Independent H0 Standard Sirens & SNe Ia (9p)"),
    ("2612.25353", "Astrophysics: Supernova Feedback & BH Accretion (25p)"),
    ("2612.36325", "Power Systems: Wind + Battery Storage Surrogate (23p, 13 tables)"),
    ("2612.39074", "Materials Science: DFT Si Diffusion in Al Phase-Field (12p)"),
    ("2612.32882", "Economics: Model Misspecification & Annuity Puzzle (33p, 4 tables)"),
    ("2612.26805", "Privacy / Info Theory: Compressed Randomized Response (65p, 7 tables)"),
]


def download_arxiv_pdfs() -> list[Path]:
    GAUNTLET_DIR.mkdir(parents=True, exist_ok=True)
    saved: list[Path] = []
    for aid, label in ARXIV_PAPERS:
        dest = GAUNTLET_DIR / f"{aid}.pdf"
        if dest.exists() and dest.stat().st_size > 20_000 and dest.read_bytes()[:5] == b"%PDF-":
            print(f"  [cached] {dest.name} ({dest.stat().st_size // 1024} KB) — {label}")
            saved.append(dest)
            continue
        url = f"https://arxiv.org/pdf/{aid}.pdf"
        print(f"  [fetch ] {url} — {label} ...", flush=True)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "LitGraph-Eval/2.0 (+local-research)"})
            with urllib.request.urlopen(req, timeout=90) as resp:
                data = resp.read()
            if not data.startswith(b"%PDF-"):
                raise RuntimeError(f"Non-PDF response for {aid}")
            dest.write_bytes(data)
            print(f"  [saved ] {dest.name} ({len(data) // 1024} KB)")
            saved.append(dest)
            time.sleep(0.7)
        except Exception as exc:
            print(f"  [WARN  ] Failed {aid}: {exc}")
    return saved


def build_non_academic_torture_pdfs() -> list[Path]:
    """Create a 4-page regulatory/industrial audit with a split table + Page-4 erratum, plus a superseding memo."""
    p_audit = GAUNTLET_DIR / "synth_regulatory_audit_2026.pdf"
    p_memo = GAUNTLET_DIR / "synth_regulatory_erratum_2026.pdf"

    # --- PDF 1: 4-page Regulatory Audit (Page-1 initial figure -> Page 2-3 split table -> Page-4 erratum) ---
    doc = pymupdf.open()

    pg1 = doc.new_page(width=595, height=842)
    pg1.insert_text((44, 54), "REGULATORY COMPLIANCE AUDIT: MARATHWADA GRID SUBSTATION PACK (FY 2026-Q4)", fontsize=12.5, fontname="hebo")
    pg1.insert_text((44, 72), "Filing ID: MSED-AUD-2026-881 | Draft Release: 04 December 2026 | Status: Subject to Annex C Errata", fontsize=9, fontname="helv")
    pg1.insert_textbox(
        pymupdf.Rect(44, 96, 550, 720),
        "1. Executive Summary (Preliminary Tabulation)\n\n"
        "This audit reviews twelve regional battery-buffered transformer substations operated across the "
        "western feeder corridor during the 2026 monsoon-to-winter transition. Based on preliminary SCADA "
        "exports prior to meter recalibration, the fleet-wide Unscheduled Outage Ratio (UOR) was initially "
        "estimated at 4.18%, with peak transformer winding temperature averaging 78.2 C and aggregate "
        "round-trip storage efficiency at 89.4%.\n\n"
        "Readers MUST verify all preliminary headline metrics against Annex C (Post-Calibration Errata, "
        "Page 4) before citing compliance pass/fail figures for regulatory settlement.\n\n"
        "2. Inspection Methodology\n\n"
        "Thermal sensors were polled at 15-second intervals over 90 consecutive calendar days. Substations "
        "exceeding a 3.50% UOR threshold trigger mandatory Tier-2 harmonic inspection within 14 business days.",
        fontsize=10,
        fontname="helv",
    )

    # Page 2: First half of a 12-row substation table
    pg2 = doc.new_page(width=595, height=842)
    pg2.insert_text((44, 52), "3. Substation Telemetry Ledger (Table A-1, Part 1 of 2)", fontsize=11.5, fontname="hebo")
    headers = ["Substation ID", "Feeder Zone", "UOR (%)", "Peak Temp (C)", "RTE (%)", "Tier Action"]
    part1 = [
        ["SUB-01", "North-A", "2.14", "71.4", "91.2", "Pass"],
        ["SUB-02", "North-A", "2.89", "74.0", "90.5", "Pass"],
        ["SUB-03", "North-B", "3.12", "76.8", "89.9", "Monitor"],
        ["SUB-04", "Central-A", "3.45", "77.5", "89.1", "Monitor"],
        ["SUB-05", "Central-B", "1.92", "69.8", "92.0", "Pass"],
        ["SUB-06", "East-A", "3.88", "81.2", "87.4", "Tier-2"],
    ]
    x_cols = [44, 134, 224, 294, 384, 454, 552]
    y_top, row_h = 78, 28
    for r_i, vals in enumerate([headers, *part1]):
        y0 = y_top + r_i * row_h
        for c_i, val in enumerate(vals):
            pg2.draw_rect(pymupdf.Rect(x_cols[c_i], y0, x_cols[c_i + 1], y0 + row_h), width=0.6)
            pg2.insert_text((x_cols[c_i] + 5, y0 + 18), val, fontsize=9, fontname="hebo" if r_i == 0 else "helv")

    # Page 3: Continuation of Table A-1 (Rows 7-12, NO repeated header row!)
    pg3 = doc.new_page(width=595, height=842)
    pg3.insert_text((44, 52), "Table A-1 (Continued — Rows 7 through 12)", fontsize=11.5, fontname="hebo")
    part2 = [
        ["SUB-07", "East-B", "2.65", "73.1", "90.8", "Pass"],
        ["SUB-08", "South-A", "4.91", "85.6", "84.7", "Tier-2"],
        ["SUB-09", "South-B", "2.31", "72.0", "91.5", "Pass"],
        ["SUB-10", "West-A", "5.47", "88.9", "82.3", "Tier-2"],
        ["SUB-11", "West-B", "3.04", "75.2", "89.6", "Monitor"],
        ["SUB-12", "West-C", "2.77", "74.3", "90.1", "Pass"],
    ]
    for r_i, vals in enumerate(part2):
        y0 = y_top + r_i * row_h
        for c_i, val in enumerate(vals):
            pg3.draw_rect(pymupdf.Rect(x_cols[c_i], y0, x_cols[c_i + 1], y0 + row_h), width=0.6)
            pg3.insert_text((x_cols[c_i] + 5, y0 + 18), val, fontsize=9, fontname="helv")

    # Page 4: Annex C Erratum overriding Page 1!
    pg4 = doc.new_page(width=595, height=842)
    pg4.insert_text((44, 54), "Annex C: Mandatory Post-Calibration Errata (Supersedes Page 1 Summary)", fontsize=12, fontname="hebo")
    pg4.insert_textbox(
        pymupdf.Rect(44, 86, 550, 560),
        "CORRECTION NOTICE C-1 (Dated 14 December 2026):\n\n"
        "A firmware timestamp drift on feeder logger #3 double-counted maintenance windows at SUB-08 and SUB-10 "
        "during the preliminary SCADA export. After removing duplicate maintenance events:\n\n"
        "- The corrected fleet-wide Unscheduled Outage Ratio (UOR) is 3.21% (NOT the preliminary 4.18% "
        "printed in Section 1 on Page 1), placing the overall fleet BELOW the 3.50% Tier-2 trigger.\n"
        "- Corrected SUB-10 UOR is 3.94% (revised down from 5.47%), which still requires Tier-2 inspection.\n"
        "- Corrected aggregate round-trip storage efficiency (RTE) is 90.6% (revised up from 89.4%).\n\n"
        "Penalty Schedule: Only substations remaining above 3.50% after recalibration incur the INR 4.25 lakh "
        "per-site compliance surcharge.",
        fontsize=10,
        fontname="helv",
    )
    doc.save(str(p_audit))
    doc.close()
    print(f"  [synth ] {p_audit.name} (4 pages, split table + Page-4 erratum)")

    # --- PDF 2: Independent Dispute Addendum on SUB-06 & Penalty Schedule ---
    doc2 = pymupdf.open()
    m1 = doc2.new_page(width=595, height=842)
    m1.insert_text((44, 54), "EXTERNAL AUDITOR DISPUTE MEMO: MSED-AUD-2026-881 ADDENDUM", fontsize=12.5, fontname="hebo")
    m1.insert_text((44, 72), "Issued: 21 December 2026 | Independent Grid Verification Panel", fontsize=9, fontname="helv")
    m1.insert_textbox(
        pymupdf.Rect(44, 98, 550, 620),
        "1. Disputed Fleet UOR Recalibration\n\n"
        "While Annex C of MSED-AUD-2026-881 lowered the fleet-wide UOR from 4.18% to 3.21%, our independent "
        "verification of raw relay trip logs disputes the exclusion of six harmonic trips at SUB-06. "
        "Restoring those trips yields an audited fleet-wide UOR of 3.64%, which EXCEEDS the 3.50% threshold.\n\n"
        "2. Revised Surcharge Cap\n\n"
        "Under Circular 2026-19, the per-site compliance surcharge was raised from INR 4.25 lakh to "
        "INR 5.80 lakh for any substation recording peak winding temperatures above 85.0 C.",
        fontsize=10,
        fontname="helv",
    )
    doc2.save(str(p_memo))
    doc2.close()
    print(f"  [synth ] {p_memo.name} (1 page, external dispute addendum)")
    return [p_audit, p_memo]


def extract_gauntlet_pack(pdfs: list[Path]) -> None:
    """Dump compact verbatim ground-truth excerpts (Page 1 + middle/late tables + appendix nuggets)."""
    lines: list[str] = [
        "# Unseen December 2026 Brutal Gauntlet — Verbatim Ground-Truth Extract Pack",
        f"# Papers: {len(pdfs)}",
        "",
    ]
    tbl_re = re.compile(r"^\s*(?:Table|TABLE|Extended Data Table|Supplementary Table)\s+[A-Za-z0-9.\-]+", re.I)

    for pdf in pdfs:
        with pymupdf.open(str(pdf)) as doc:
            n_pages = len(doc)
            lines.append("=" * 76)
            lines.append(f"PAPER: {pdf.name} ({n_pages} pages)")
            lines.append("=" * 76)
            # Page 1 abstract/intro
            lines.append("--- PAGE 1 ---")
            lines.append((doc[0].get_text() or "").strip()[:2400])

            # Collect table regions across the entire document (sampling early, middle, and late pages!)
            tbl_hits: list[tuple[int, str]] = []
            for pno, page in enumerate(doc, start=1):
                txt = page.get_text() or ""
                plines = [ln.strip() for ln in txt.splitlines() if ln.strip()]
                for idx, ln in enumerate(plines):
                    if tbl_re.match(ln):
                        snip = "\n".join(plines[max(0, idx - 1) : min(len(plines), idx + 20)])
                        tbl_hits.append((pno, snip[:1100]))
                        break

            # Pick up to 4 well-spread tables (first, two middle, last) to cover deep pages too
            if len(tbl_hits) <= 4:
                chosen_tbls = tbl_hits
            else:
                idxs = sorted({0, len(tbl_hits) // 3, (2 * len(tbl_hits)) // 3, len(tbl_hits) - 1})
                chosen_tbls = [tbl_hits[i] for i in idxs]

            for pno, snip in chosen_tbls:
                lines.append(f"\n--- PAGE {pno} (Table region) ---")
                lines.append(snip)

            # Also sample one deep results/conclusion page near 60-85% through long docs
            if n_pages >= 8:
                deep_idx = min(n_pages - 2, max(3, int(n_pages * 0.72)))
                deep_txt = (doc[deep_idx].get_text() or "").strip()[:1400]
                if deep_txt:
                    lines.append(f"\n--- PAGE {deep_idx + 1} (Deep body/appendix sample) ---")
                    lines.append(deep_txt)
            lines.append("")

    EXTRACT_PATH.write_text("\n".join(lines), encoding="utf-8")
    print(f"  [pack  ] Extracted ground-truth pack -> {EXTRACT_PATH} ({EXTRACT_PATH.stat().st_size // 1024} KB)")


def main() -> int:
    print("=== Building Unseen December 2026 Brutal Gauntlet ===")
    arxiv_pdfs = download_arxiv_pdfs()
    synth_pdfs = build_non_academic_torture_pdfs()
    extract_gauntlet_pack(arxiv_pdfs)
    print(f"\nDone! {len(arxiv_pdfs)} Dec-2026 arXiv PDFs + {len(synth_pdfs)} non-academic torture PDFs -> {GAUNTLET_DIR}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
