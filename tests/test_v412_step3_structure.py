"""Zero-LLM, zero-network unit tests for v4.1.2 Step 3 structure & table expansion fixes."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import pymupdf

from src.corpus_db import SQLiteBackend
from src.parser import (
    _apply_coverage_guard_and_links,
    _build_table_row_groups,
    _is_heading_only_duplicate,
    _is_valid_heading,
)
from src.reranker import _select_with_mmr
from src.synthesizer import LitGraphSynthesizer


class TestV412Step3Structure(unittest.TestCase):
    def test_is_valid_heading_rejects_junk_and_keeps_academic_headings(self) -> None:
        for bad in (
            "",
            "84.4 84.4",
            "286K",
            "+20.1%",
            "700 K",
            "(b)",
            ")︁)",
            "[15.2074,15.2086] microbits.",
            "A" * 121,
        ):
            self.assertFalse(_is_valid_heading(bad), f"expected False for {bad!r}")

        for good in (
            "1. Introduction",
            "3.1 Si diffusion in Al",
            "3.1 Si diffusion in Al from PBE and PBEsol",
            "5.1 Fear on its own",
            "Experimental Setup",
            "ABSTRACT",
            "D Calibration, numerical method, and robustness",
        ):
            self.assertTrue(_is_valid_heading(good), f"expected True for {good!r}")

    def test_coverage_guard_drops_bare_heading_duplicate_but_keeps_short_value_block(self) -> None:
        self.assertTrue(
            _is_heading_only_duplicate(
                "1. Executive Summary (Preliminary Tabulation)",
                set(),
                "",
            )
        )
        self.assertTrue(
            _is_heading_only_duplicate(
                "Annex C: Mandatory Post-Calibration Errata",
                set(),
                "",
            )
        )
        self.assertTrue(
            _is_heading_only_duplicate(
                "Table A-1 (Continued · Rows 7 through 12)",
                set(),
                "table a-1 (continued · rows 7 through 12) header",
            )
        )
        self.assertFalse(
            _is_heading_only_duplicate(
                "Peak temp: 88.9 C",
                set(),
                "unrelated paragraph on page one",
            )
        )

    def test_booktabs_table_inherits_aligned_caption(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            pdf_path = Path(td) / "booktabs_cap.pdf"
            doc = pymupdf.open()
            page = doc.new_page(width=595, height=842)
            page.insert_text((50, 60), "This section evaluates the energy consumption and latency of each method across benchmarks.", fontsize=10)
            page.insert_text((50, 100), "Table 1: Energy comparison", fontsize=11)

            # Draw 3 horizontal booktabs rules (top, mid, bottom)
            page.draw_line((50, 120), (540, 120), width=1.0)
            page.draw_line((50, 145), (540, 145), width=0.6)
            page.draw_line((50, 205), (540, 205), width=1.0)

            page.insert_text((60, 138), "Method", fontsize=9.5)
            page.insert_text((240, 138), "Energy", fontsize=9.5)
            page.insert_text((390, 138), "Latency", fontsize=9.5)
            rows = [
                ("Baseline", "12.4", "45.0"),
                ("Proposed", "8.2", "31.5"),
                ("Oracle", "6.1", "22.0"),
            ]
            for idx, (m, p, r) in enumerate(rows):
                y = 162 + idx * 18
                page.insert_text((60, y), m, fontsize=9.5)
                page.insert_text((240, y), p, fontsize=9.5)
                page.insert_text((390, y), r, fontsize=9.5)
            doc.save(str(pdf_path))
            doc.close()

            ast_data = {
                "parser_mode": "local",
                "text_chunks": [
                    {
                        "chunk_index": 0,
                        "text": "Table 1: Energy comparison",
                        "page_no": 1,
                        "bbox": [50.0, 88.0, 260.0, 104.0],
                        "section": "3. Results",
                    }
                ],
                "tables": [],
                "figures": [],
                "references": [],
            }
            out = _apply_coverage_guard_and_links(ast_data, pdf_path)
            self.assertGreaterEqual(len(out["tables"]), 1)
            tbl = out["tables"][0]
            self.assertIn("Table 1: Energy comparison", tbl.get("caption") or "")
            self.assertEqual(tbl.get("section"), "Table 1: Energy comparison")
            self.assertTrue(tbl.get("row_groups"))
            self.assertIn("Table 1: Energy comparison", tbl["row_groups"][0]["search_text"])

    def test_synthesizer_expands_row_group_to_full_table_and_dedups_second_shard(self) -> None:
        header = "| Model | Score | Latency |\n| --- | --- | --- |"
        rows = [f"| M{i} | {80 + i}.5 | {10 + i}.2 |" for i in range(10)]
        full_md = header + "\n" + "\n".join(rows)
        shard_1 = header + "\n" + "\n".join(rows[:5])
        shard_2 = header + "\n" + "\n".join(rows[5:])
        records = [
            {
                "paper_id": "p1.pdf",
                "paper_title": "Paper One",
                "page_no": 4,
                "section": "Results",
                "table_id": "p1.pdf:t1",
                "is_row_group": True,
                "text": "Table 1: Model benchmark\n" + shard_1,
                "table_markdown": shard_1,
                "full_table_md": full_md,
            },
            {
                "paper_id": "p1.pdf",
                "paper_title": "Paper One",
                "page_no": 4,
                "section": "Results",
                "table_id": "p1.pdf:t1",
                "is_row_group": True,
                "text": "Table 1: Model benchmark\n" + shard_2,
                "table_markdown": shard_2,
                "full_table_md": full_md,
            },
        ]
        syn = LitGraphSynthesizer()
        ctx, _meta = syn._build_context(records, query="Compare M0 and M9", mode="LOCAL")
        self.assertIn("| M0 | 80.5 | 10.2 |", ctx)
        self.assertIn("| M9 | 89.5 | 19.2 |", ctx)
        self.assertEqual(ctx.count("| Model | Score | Latency |"), 1)

    def test_synthesizer_preserves_odl_text_when_table_misses_a_number(self) -> None:
        tbl_md = (
            "| Model | Accuracy | Latency |\n"
            "| --- | --- | --- |\n"
            "| Alpha | 91.2 | 12.4 |\n"
            "| Beta | 89.5 | 15.1 |"
        )
        odl_miss = "Model Alpha Accuracy 91.2 Latency 12.4 Beta 89.5 15.1 extra 99.9"
        odl_redundant = "Model Alpha Accuracy 91.2 Latency 12.4 Beta 89.5 15.1"
        records = [
            {
                "paper_id": "p1.pdf",
                "paper_title": "Paper One",
                "page_no": 2,
                "section": "Results",
                "table_id": "p1.pdf:t1",
                "text": "Table 1: Comparison",
                "table_markdown": tbl_md,
                "full_table_md": tbl_md,
            },
            {
                "paper_id": "p1.pdf",
                "paper_title": "Paper One",
                "page_no": 2,
                "section": "Results",
                "parent_id": 10,
                "text": odl_redundant,
            },
            {
                "paper_id": "p1.pdf",
                "paper_title": "Paper One",
                "page_no": 2,
                "section": "Results",
                "parent_id": 11,
                "text": odl_miss,
            },
        ]
        syn = LitGraphSynthesizer()
        ctx, _meta = syn._build_context(records, query="Alpha Beta accuracy", mode="LOCAL")
        self.assertIn("99.9", ctx)
        self.assertEqual(ctx.count("Model Alpha Accuracy"), 1)
        self.assertEqual(ctx.count("[E"), 2)

    def test_row_group_sqlite_to_synthesizer_roundtrip_expands_full_table(self) -> None:
        header = "| RecallTarget | Precision | Recall | FP | FN |\n| --- | --- | --- | --- | --- |"
        rows = [f"| Tier{i} | {80 + i}.5% | {50 + i}.2% | {100 + i} | {200 + i} |" for i in range(10)]
        full_md = header + "\n" + "\n".join(rows)
        cap = "Extended Data Table 4 | Full ten-tier benchmark results"
        tbl = {
            "page_no": 26,
            "section": cap,
            "caption": cap,
            "markdown": full_md,
            "bbox": [50.0, 70.0, 520.0, 250.0],
        }
        tbl["row_groups"] = _build_table_row_groups(tbl, max_rows=5)
        self.assertEqual(len(tbl["row_groups"]), 2)
        tbl["row_groups"][0]["embedding"] = [1.0, 0.0, 0.0, 0.0]
        tbl["row_groups"][1]["embedding"] = [0.0, 1.0, 0.0, 0.0]

        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "corpus.db"
            fake_paths = {"corpus_db": db_path, "raw_pdfs": Path(td), "docling_cache": Path(td)}
            with patch("src.corpus_db.get_workspace_paths", return_value=fake_paths):
                db = SQLiteBackend()
            try:
                db.index_json(
                    {
                        "file_name": "icu_bench.pdf",
                        "title": "ICU Benchmark Paper",
                        "page_count": 30,
                        "parser_mode": "local",
                        "text_chunks": [],
                        "parent_chunks": [],
                        "tables": [tbl],
                        "figures": [],
                        "concepts": [],
                        "references": [],
                    }
                )
                hits = db.retrieve_local(
                    "Extended Data Table 4 Tier0 precision recall",
                    [1.0, 0.0, 0.0, 0.0],
                    top_k=6,
                    lexical_query="Extended Data Table 4 Tier0 precision recall",
                )
                self.assertGreaterEqual(len(hits), 1)
                rg_hit = hits[0]
                self.assertTrue(rg_hit.get("is_row_group"))
                self.assertTrue(rg_hit.get("table_id"))
                self.assertIn("Tier9", rg_hit.get("full_table_md") or "")
                self.assertIn("Extended Data Table 4", rg_hit.get("text") or "")

                syn = LitGraphSynthesizer()
                ctx, _meta = syn._build_context(hits, query="Compare Tier0 and Tier9", mode="LOCAL")
                self.assertIn("Tier0", ctx)
                self.assertIn("Tier9", ctx)
                self.assertIn("Extended Data Table 4", ctx)
                self.assertEqual(ctx.count("| RecallTarget | Precision | Recall | FP | FN |"), 1)
            finally:
                db.close()

    def test_synthesizer_does_not_skip_second_shard_when_table_not_expanded(self) -> None:
        header = "| ColA | ColB | ColC |\n| --- | --- | --- |"
        rows = [f"| Row{i} | {1000 + i} | {2000 + i} |" for i in range(30)]
        oversized_md = header + "\n" + "\n".join(rows)
        shard_1 = header + "\n" + "\n".join(rows[:5])
        shard_2 = header + "\n" + "\n".join(rows[25:])
        records = [
            {
                "paper_id": "big.pdf",
                "paper_title": "Big Table Paper",
                "page_no": 12,
                "section": "Table 9",
                "table_id": "big.pdf:t9",
                "is_row_group": True,
                "text": "Table 9: Oversized results\n" + shard_1,
                "table_markdown": shard_1,
                "full_table_md": oversized_md,  # > 24 data rows -> not expanded
            },
            {
                "paper_id": "big.pdf",
                "paper_title": "Big Table Paper",
                "page_no": 12,
                "section": "Table 9",
                "table_id": "big.pdf:t9",
                "is_row_group": True,
                "text": "Table 9: Oversized results\n" + shard_2,
                "table_markdown": shard_2,
                "full_table_md": oversized_md,
            },
        ]
        syn = LitGraphSynthesizer()
        ctx, _meta = syn._build_context(records, query="Compare Row0 and Row29", mode="LOCAL")
        self.assertIn("Row0", ctx)
        self.assertIn("Row29", ctx)

    def test_reranker_dedups_expandable_table_shards_preserving_page_prose(self) -> None:
        header = "| Model | Score | Latency |\n| --- | --- | --- |"
        rows_10 = [f"| M{i} | {80 + i}.5 | {10 + i}.2 |" for i in range(10)]
        full_10 = header + "\n" + "\n".join(rows_10)
        shard_1 = {
            "cid": "p14_rg1",
            "paper_id": "p.pdf",
            "page_no": 14,
            "table_id": "p.pdf:t8",
            "is_row_group": True,
            "text": "Table 8 results first half M0 M1 M2 M3 M4",
            "table_markdown": header + "\n" + "\n".join(rows_10[:5]),
            "full_table_md": full_10,
        }
        shard_2 = {
            "cid": "p14_rg2",
            "paper_id": "p.pdf",
            "page_no": 14,
            "table_id": "p.pdf:t8",
            "is_row_group": True,
            "text": "Table 8 results second half M5 M6 M7 M8 M9",
            "table_markdown": header + "\n" + "\n".join(rows_10[5:]),
            "full_table_md": full_10,
        }
        prose = {
            "cid": "p14_prose",
            "paper_id": "p.pdf",
            "page_no": 14,
            "text": "Surrounding analysis explains why latency scales linearly across benchmarks.",
        }
        picked = _select_with_mmr([shard_1, shard_2, prose], top_k=2, max_per_page=2)
        self.assertEqual([r["cid"] for r in picked], ["p14_rg1", "p14_prose"])

        # Oversized table (> 24 data rows) must still allow selecting 2 distinct shards
        rows_30 = [f"| R{i} | {100 + i} | {200 + i} |" for i in range(30)]
        full_30 = header + "\n" + "\n".join(rows_30)
        big_1 = {
            "cid": "big_rg1",
            "paper_id": "big.pdf",
            "page_no": 14,
            "table_id": "big.pdf:t1",
            "is_row_group": True,
            "text": "Big table alpha beta gamma delta",
            "table_markdown": header + "\n" + "\n".join(rows_30[:5]),
            "full_table_md": full_30,
        }
        big_2 = {
            "cid": "big_rg2",
            "paper_id": "big.pdf",
            "page_no": 14,
            "table_id": "big.pdf:t1",
            "is_row_group": True,
            "text": "Big table zeta theta lambda omega",
            "table_markdown": header + "\n" + "\n".join(rows_30[25:]),
            "full_table_md": full_30,
        }
        picked_big = _select_with_mmr([big_1, big_2, prose], top_k=2, max_per_page=2)
        self.assertEqual([r["cid"] for r in picked_big], ["big_rg1", "big_rg2"])


if __name__ == "__main__":
    unittest.main()
