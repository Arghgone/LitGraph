"""v4.1 Phase 2 zero-LLM unit tests for word-coordinate booktabs table reconstruction."""

from __future__ import annotations

import unittest

import pymupdf


class TestV41Phase2Tables(unittest.TestCase):
    def test_booktabs_reconstructs_borderless_table_without_splitting_words(self):
        from src.parser import _extract_booktabs_tables_pymupdf

        doc = pymupdf.open()
        page = doc.new_page(width=595, height=842)
        # Prose above
        page.insert_text((50, 80), "This paragraph above the table must never leak into extracted Markdown.", fontsize=10)
        # Toprule, midrule, bottomrule
        page.draw_line((50, 120), (540, 120), width=1.0)
        page.draw_line((50, 145), (540, 145), width=0.6)
        page.draw_line((50, 205), (540, 205), width=1.0)
        # Header
        page.insert_text((60, 138), "Model", fontsize=9.5)
        page.insert_text((240, 138), "Precision", fontsize=9.5)
        page.insert_text((390, 138), "Recall", fontsize=9.5)
        # Body rows
        rows = [
            ("Baseline", "81.4%", "74.2%"),
            ("Hybrid RAG", "91.8%", "88.5%"),
            ("LitGraph v4", "94.1%", "92.0%"),
        ]
        for idx, (m, p, r) in enumerate(rows):
            y = 162 + idx * 18
            page.insert_text((60, y), m, fontsize=9.5)
            page.insert_text((240, y), p, fontsize=9.5)
            page.insert_text((390, y), r, fontsize=9.5)
        # Prose below
        page.insert_text((50, 245), "This paragraph below the table must also stay completely excluded.", fontsize=10)

        out = _extract_booktabs_tables_pymupdf(page, [])
        doc.close()
        self.assertEqual(len(out), 1)
        md = out[0]["markdown"]
        self.assertIn("Model", md)
        self.assertIn("Precision", md)
        self.assertIn("Recall", md)
        self.assertIn("LitGraph v4", md)
        self.assertIn("94.1%", md)
        self.assertNotIn("paragraph above", md)
        self.assertNotIn("paragraph below", md)

    def test_booktabs_ignores_plain_prose_page(self):
        from src.parser import _extract_booktabs_tables_pymupdf

        doc = pymupdf.open()
        page = doc.new_page(width=595, height=842)
        page.insert_textbox(pymupdf.Rect(50, 60, 280, 400), "Plain academic prose in column one. " * 20, fontsize=9.5)
        page.insert_textbox(pymupdf.Rect(305, 60, 540, 400), "Plain academic prose in column two. " * 20, fontsize=9.5)
        out = _extract_booktabs_tables_pymupdf(page, [])
        doc.close()
        self.assertEqual(out, [])

    def test_booktabs_skips_region_already_covered_by_existing_table(self):
        from src.parser import _extract_booktabs_tables_pymupdf

        doc = pymupdf.open()
        page = doc.new_page(width=595, height=842)
        page.draw_line((50, 120), (540, 120), width=1.0)
        page.draw_line((50, 145), (540, 145), width=0.6)
        page.draw_line((50, 195), (540, 195), width=1.0)
        page.insert_text((60, 138), "Metric", fontsize=9.5)
        page.insert_text((300, 138), "Score", fontsize=9.5)
        page.insert_text((60, 162), "F1", fontsize=9.5)
        page.insert_text((300, 162), "0.91", fontsize=9.5)
        page.insert_text((60, 180), "AUC", fontsize=9.5)
        page.insert_text((300, 180), "0.96", fontsize=9.5)
        out = _extract_booktabs_tables_pymupdf(page, [[48.0, 118.0, 542.0, 197.0]])
        doc.close()
        self.assertEqual(out, [])

    def test_booktabs_handles_superscript_and_plusminus_on_same_row(self):
        from src.parser import _extract_booktabs_tables_pymupdf

        doc = pymupdf.open()
        page = doc.new_page(width=595, height=842)
        page.draw_line((50, 120), (540, 120), width=1.0)
        page.draw_line((50, 145), (540, 145), width=0.6)
        page.draw_line((50, 195), (540, 195), width=1.0)
        page.insert_text((60, 138), "Method", fontsize=9.5)
        page.insert_text((250, 138), "Error", fontsize=9.5)
        page.insert_text((410, 138), "Scale", fontsize=9.5)
        page.insert_text((60, 162), "Run A", fontsize=9.5)
        page.insert_text((250, 162), "0.297 ± 0.045", fontsize=9.5)
        page.insert_text((410, 162), "10^-3", fontsize=9.5)
        page.insert_text((60, 180), "Run B", fontsize=9.5)
        page.insert_text((250, 180), "0.184 ± 0.021", fontsize=9.5)
        page.insert_text((410, 180), "10^-4", fontsize=9.5)
        out = _extract_booktabs_tables_pymupdf(page, [])
        doc.close()
        self.assertEqual(len(out), 1)
        md = out[0]["markdown"]
        self.assertIn("0.297", md)
        self.assertIn("0.045", md)
        self.assertIn("10^-3", md)


if __name__ == "__main__":
    unittest.main()
