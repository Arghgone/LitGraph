"""Targeted unit tests for selective per-page local auto-OCR and unreadable-page warnings."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import pymupdf

from src.parser import _apply_selective_local_ocr, classify_page_for_local_ocr


class TestSelectiveLocalAutoOCR(unittest.TestCase):
    def _make_pdf(self, tmpdir: str, name: str, builder) -> Path:
        path = Path(tmpdir) / name
        doc = pymupdf.open()
        builder(doc)
        doc.save(str(path))
        doc.close()
        return path

    def test_born_digital_page_skips_ocr(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            def _build(doc: pymupdf.Document) -> None:
                pg = doc.new_page(width=400, height=400)
                pg.insert_text((40, 80), "This is born digital text with well over twenty characters.")
            pdf = self._make_pdf(td, "digital.pdf", _build)
            doc = pymupdf.open(str(pdf))
            try:
                self.assertFalse(classify_page_for_local_ocr(doc[0]))
            finally:
                doc.close()

            called = []
            ast = {"text_chunks": [], "tables": [], "parser_warnings": []}
            res = _apply_selective_local_ocr(ast, pdf, ocr_fn=lambda pg, dpi: called.append(pg.number) or [])
            self.assertEqual(called, [])
            self.assertEqual(res["flagged_pages"], [])
            self.assertEqual(res["ocr_pages"], [])
            self.assertEqual(res["unreadable_pages"], [])
            self.assertEqual(res["ocr_elapsed_s"], 0.0)

    def test_blank_white_page_skips_ocr(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            def _build(doc: pymupdf.Document) -> None:
                pg = doc.new_page(width=400, height=400)
                # Solid white rectangle so get_cdrawings() > 0, yet pixmap is_unicolor == True
                pg.draw_rect(pymupdf.Rect(0, 0, 400, 400), color=(1, 1, 1), fill=(1, 1, 1))
            pdf = self._make_pdf(td, "blank.pdf", _build)
            doc = pymupdf.open(str(pdf))
            try:
                self.assertFalse(classify_page_for_local_ocr(doc[0]))
            finally:
                doc.close()

    def test_nonblank_vector_page_triggers_ocr_and_adds_unit(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            def _build(doc: pymupdf.Document) -> None:
                pg = doc.new_page(width=400, height=400)
                # Non-unicolor vector slide with < 20 native chars
                pg.draw_rect(pymupdf.Rect(30, 30, 370, 200), color=(0.1, 0.2, 0.8), fill=(0.2, 0.4, 0.9))
                pg.draw_circle(pymupdf.Point(200, 300), 40, color=(0.9, 0.1, 0.1), fill=(0.9, 0.2, 0.2))
            pdf = self._make_pdf(td, "vector_slide.pdf", _build)

            fake_det = [
                ([[100, 100], [500, 100], [500, 140], [100, 140]], "Revenue grew 24% year over year", 0.95),
            ]
            ast = {"text_chunks": [], "tables": [], "parser_warnings": []}
            res = _apply_selective_local_ocr(ast, pdf, ocr_fn=lambda pg, dpi: fake_det)
            self.assertEqual(res["flagged_pages"], [1])
            self.assertEqual(res["ocr_pages"], [1])
            self.assertEqual(res["unreadable_pages"], [])
            self.assertEqual(res["ocr_chunks_added"], 1)
            self.assertEqual(len(ast["text_chunks"]), 1)
            ch = ast["text_chunks"][0]
            self.assertEqual(ch["page_no"], 1)
            self.assertIn("Revenue grew 24%", ch["text"])
            self.assertIsInstance(ch["bbox"], list)
            self.assertEqual(len(ch["bbox"]), 4)
            self.assertTrue(ch.get("ocr"))

    def test_unreadable_page_emits_warning_when_ocr_below_threshold(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            def _build(doc: pymupdf.Document) -> None:
                pg = doc.new_page(width=400, height=400)
                pg.draw_rect(pymupdf.Rect(20, 20, 380, 380), color=(0, 0, 0), fill=(0.3, 0.3, 0.3))
            pdf = self._make_pdf(td, "unreadable.pdf", _build)

            fake_det = [
                ([[10, 10], [50, 10], [50, 30], [10, 30]], "tiny", 0.90),
            ]
            ast = {"text_chunks": [], "tables": [], "parser_warnings": []}
            res = _apply_selective_local_ocr(ast, pdf, ocr_fn=lambda pg, dpi: fake_det)
            self.assertEqual(res["flagged_pages"], [1])
            self.assertEqual(res["ocr_pages"], [])
            self.assertEqual(res["unreadable_pages"], [1])
            self.assertTrue(any("1 non-blank page(s)" in w for w in ast["parser_warnings"]))
            self.assertEqual(ast["unreadable_pages"], [1])


if __name__ == "__main__":
    unittest.main()
