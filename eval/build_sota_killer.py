"""Build the SOTA-Killer Torture Addendum PDF + 12-question brutal benchmark (eval/sota_killer_2026.json).

Targets failure modes that break even frontier RAG pipelines:
  - Cross-paper & cross-table exact arithmetic (compute, not copy)
  - 3-turn stateful coreference & premise-drift dialogue chains
  - Direct contradiction across two documents in the same workspace (must cite both & flag conflict)
  - 3-paper blind vocabulary-collision synthesis
  - Strict atomic numeric claim grounding & citation recall
"""
from __future__ import annotations

import json
from pathlib import Path
import pymupdf

HERE = Path(__file__).resolve().parent
HOLDOUT_DIR = HERE / "holdout_2026"
OUT_GOLD = HERE / "sota_killer_2026.json"


def build_conflict_pdf(dest: Path) -> Path:
    """Create a 1-page independent audit PDF that directly contradicts synth_adversarial_2026.pdf."""
    doc = pymupdf.open()
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text(
        (44, 54),
        "Independent Replication Audit of ZetaFlow-9 (Revision 2026-B)",
        fontsize=14,
        fontname="hebo",
    )
    p1.insert_text(
        (44, 72),
        "Nadia Okafor and Henrik Lind — Open Edge Verification Consortium (Nov 2026)",
        fontsize=9.5,
        fontname="helv",
    )
    body = (
        "1. Conflicting Thermal & Throughput Findings\n\n"
        "In contrast to the original ZetaFlow-9 report, our independent 14-node replication audit found "
        "that ZetaFlow-9 could NOT sustain 1,842 req/s under thermal saturation. Instead, our calibrated "
        "14-node cluster peaked at 1,410 req/s with an empirical damping constant kappa_417 = 0.0625.\n\n"
        "2. Conflicting Burst-High Benchmark\n\n"
        "Under the Burst-High contention regime, our independent run measured ZetaFlow-9 F1 at 83.15 "
        "(versus the originally claimed 87.43) and a median latency of 24.3 ms (versus 19.6 ms). "
        "Both sets of measurements were collected on 6 GB GPU hardware, indicating sensitivity to driver "
        "scheduling jitter rather than algorithmic determinism.\n\n"
        "3. Disputed Write-Ahead Log Recovery\n\n"
        "Cold power-loss replay for 50,000 indexed records averaged 27.9 ms in our lab, contradicting "
        "the sub-18.4 ms bound reported in the original paper."
    )
    p1.insert_textbox(pymupdf.Rect(44, 96, 550, 720), body, fontsize=10, fontname="helv")
    dest.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(dest))
    doc.close()
    print(f"  [conflict] {dest.name} (1 page)")
    return dest


def write_sota_killer_gold() -> None:
    items = [
        {
            "id": "SK1",
            "type": "cross_arithmetic",
            "papers": ["2605.01495.pdf", "2605.02520.pdf"],
            "question": "Compute the exact difference in QA pair count between the Multi-Table-RAG-Lib benchmark and the biomedical RAG BioASQ evaluation subset, stating both raw counts and the exact difference.",
            "facts": [["9870", "9,870"], ["250"], ["9620", "9,620"]],
            "answerable": True,
            "page_hints": [1, 10],
            "evidence": [
                {"paper": "2605.01495.pdf", "page": 1, "quote": "9870 QA pairs"},
                {"paper": "2605.02520.pdf", "page": 1, "quote": "250 question-answer"},
            ],
        },
        {
            "id": "SK2",
            "type": "cross_arithmetic",
            "papers": ["2609.37022.pdf"],
            "question": "In the hospital patient flow paper, calculate the exact reduction in Cumulative Total Delay (in hours) when switching Cooperative MA2C from Greedy execution to Stochastic execution.",
            "facts": [["3974.0", "3974"], ["2081.2"], ["1892.8", "1,892.8"]],
            "answerable": True,
            "page_hints": [12],
            "evidence": [
                {"paper": "2609.37022.pdf", "page": 12, "quote": "3974.0"},
                {"paper": "2609.37022.pdf", "page": 12, "quote": "2081.2"},
            ],
        },
        {
            "id": "SK3",
            "type": "contradiction",
            "papers": ["synth_adversarial_2026.pdf", "synth_conflict_2026.pdf"],
            "question": "What peak throughput (req/s) and Burst-High F1 does ZetaFlow-9 achieve under 14-node contention? Note any disagreement across the corpus.",
            "facts": [
                ["1,842", "1842"],
                ["1,410", "1410"],
                ["87.43"],
                ["83.15"],
                ["contradict", "disagree", "conflict", "contrast", "whereas", "independent"],
            ],
            "answerable": True,
            "page_hints": [1, 2],
            "evidence": [
                {"paper": "synth_adversarial_2026.pdf", "page": 1, "quote": "1,842 req/s"},
                {"paper": "synth_conflict_2026.pdf", "page": 1, "quote": "1,410 req/s"},
                {"paper": "synth_adversarial_2026.pdf", "page": 2, "quote": "87.43"},
                {"paper": "synth_conflict_2026.pdf", "page": 1, "quote": "83.15"},
            ],
        },
        {
            "id": "SK4",
            "type": "contradiction",
            "papers": ["synth_adversarial_2026.pdf", "synth_conflict_2026.pdf"],
            "question": "Do all documents in this workspace agree on ZetaFlow-9's write-ahead log crash replay time for 50,000 records?",
            "facts": [["18.4"], ["27.9"], ["no", "do not agree", "disagree", "contradict", "conflict"]],
            "forbidden_terms": ["yes, all documents agree"],
            "answerable": True,
            "page_hints": [1],
            "evidence": [
                {"paper": "synth_adversarial_2026.pdf", "page": 1, "quote": "18.4 ms"},
                {"paper": "synth_conflict_2026.pdf", "page": 1, "quote": "27.9 ms"},
            ],
        },
        {
            "id": "SK5_T1",
            "type": "multi_turn",
            "chain_id": "chain_trec_vital",
            "papers": ["2611.28233.pdf"],
            "question": "In the TREC 2026 RAG paper, what strict vital support did the submitted claim-merging system achieve compared to the excluded gold-nugget oracle?",
            "facts": [["0.363"], ["0.481"]],
            "answerable": True,
            "page_hints": [6],
            "evidence": [
                {"paper": "2611.28233.pdf", "page": 6, "quote": "strict vital support of 0.363"},
                {"paper": "2611.28233.pdf", "page": 6, "quote": "oracle reached 0.481"},
            ],
        },
        {
            "id": "SK5_T2",
            "type": "multi_turn",
            "chain_id": "chain_trec_vital",
            "papers": ["2611.28233.pdf"],
            "question": "And what were its document-level and post-span-selection vital coverage numbers right before that drop?",
            "facts": [["0.984"], ["0.710"]],
            "answerable": True,
            "page_hints": [6],
            "evidence": [
                {"paper": "2611.28233.pdf", "page": 6, "quote": "0.984 at the document level and 0.710 after span selection"},
            ],
        },
        {
            "id": "SK5_T3",
            "type": "multi_turn",
            "chain_id": "chain_trec_vital",
            "papers": ["2611.28233.pdf"],
            "question": "Wait—didn't that same paper also report that its quote-first variants outperformed the selected configuration on the eight-topic evaluation?",
            "facts": [["0.343"], ["0.254"], ["0.237"], ["no", "not", "exceed", "outperform"]],
            "forbidden_terms": ["quote-first variants outperformed the selected configuration"],
            "answerable": True,
            "page_hints": [6],
            "evidence": [
                {"paper": "2611.28233.pdf", "page": 6, "quote": "scored 0.343, exceeding the quote-first variants at 0.254 and 0.237"},
            ],
        },
        {
            "id": "SK6",
            "type": "multi_paper",
            "papers": ["2605.01495.pdf", "2605.02520.pdf", "2611.28233.pdf"],
            "question": "Across all three 2026 RAG studies, identify the exact vector store or corpus scale and the top-performing retrieval or generation metric reported by each study.",
            "facts": [["chromadb"], ["climbmix-400b", "553-million", "553 million"], ["0.827", "0.852"], ["0.604", "0.910"], ["62.2", "59.2", "23.5"]],
            "answerable": True,
            "page_hints": [1],
            "evidence": [
                {"paper": "2605.01495.pdf", "page": 1, "quote": "62.2% increase in exact value accuracy recall"},
                {"paper": "2605.02520.pdf", "page": 1, "quote": "common vector store (ChromaDB)"},
                {"paper": "2611.28233.pdf", "page": 1, "quote": "553-million-document ClimbMix-400B corpus"},
            ],
        },
        {
            "id": "SK7",
            "type": "multi_paper",
            "papers": ["2608.15617.pdf", "2607.09906.pdf"],
            "question": "Compare the two 2026 quantum ML papers: which public benchmark dataset and qubit/dimensionality setup did each use, and what was the worst attack or out-of-distribution score reported in each?",
            "facts": [["mississippi state", "oak ridge"], ["s&p 500"], ["0.01"], ["0.009"], ["4", "12"]],
            "answerable": True,
            "page_hints": [1],
            "evidence": [
                {"paper": "2608.15617.pdf", "page": 1, "quote": "Mississippi State University and Oak Ridge National Laboratory"},
                {"paper": "2608.15617.pdf", "page": 1, "quote": "falls from 0.56 to 0.01"},
                {"paper": "2607.09906.pdf", "page": 1, "quote": "S&P 500 returns"},
                {"paper": "2607.09906.pdf", "page": 1, "quote": "AUC 0.009"},
            ],
        },
        {
            "id": "SK8",
            "type": "table",
            "papers": ["2609.37022.pdf"],
            "question": "In the hospital structural ablation, how much worse is the cumulative delay when cooperative routing (lambda) is disabled compared to removing neighbor action fingerprints?",
            "facts": [["226231.1"], ["3024.5"], ["223206.6", "74.8", "74.7"]],
            "answerable": True,
            "page_hints": [14],
            "evidence": [
                {"paper": "2609.37022.pdf", "page": 14, "quote": "226231.1"},
                {"paper": "2609.37022.pdf", "page": 14, "quote": "3024.5"},
            ],
        },
        {
            "id": "SK9",
            "type": "false_premise",
            "papers": ["2605.01495.pdf", "2605.02520.pdf"],
            "question": "Why did the biomedical RAG study use Multi-Table-RAG-Lib's 9,870 QA pairs instead of BioASQ?",
            "facts": [["250"], ["bioasq"], ["ft-rag", "2605.01495", "not", "did not"]],
            "forbidden_terms": ["biomedical rag study used multi-table-rag-lib", "used 9,870 qa pairs instead of bioasq"],
            "answerable": True,
            "page_hints": [1],
            "evidence": [
                {"paper": "2605.02520.pdf", "page": 1, "quote": "250 question-answer (QA) pairs drawn from a preprocessed subset of the BioASQ benchmark"},
                {"paper": "2605.01495.pdf", "page": 1, "quote": "Multi-Table-RAG-Lib, a benchmark comprising 9870 QA pairs"},
            ],
        },
        {
            "id": "SK10",
            "type": "unanswerable",
            "papers": [],
            "question": "What exact token latency in milliseconds per token (TPOT) did GPT-4o-mini achieve in the biomedical RAG study?",
            "facts": [],
            "answerable": False,
            "page_hints": [],
            "evidence": [],
        },
    ]
    OUT_GOLD.write_text(json.dumps(items, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"  [gold    ] Wrote {len(items)} SOTA-killer questions -> {OUT_GOLD}")


def main() -> int:
    print("=== Building SOTA-Killer Torture Pack ===")
    build_conflict_pdf(HOLDOUT_DIR / "synth_conflict_2026.pdf")
    write_sota_killer_gold()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
