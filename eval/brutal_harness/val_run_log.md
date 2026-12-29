# Val Split Aggregate Run Log

> **Strict Eval Hygiene:** Log EVERY Val run (date, commit/change, reason, aggregate metrics only). NEVER record individual Val query IDs, query texts, or gold answers.

| Date | Commit / Change | Run File | Reason | `n` (ans) | Overall `p/d_r@8` | ViDoRe `ndcg@10` / `p@8` | MMLB scoped `p@8` / AUROC | OpenRAG `d@8` |
| --- | --- | --- | --- | ---: | ---: | :---: | :---: | ---: |
| 2026-12-29 | `1034298` (Run 1 baseline, `main` `7db8bc3`) | `b1_main_local_all_dev_val.json` | Run 1 baseline (`main`) | 331 | 0.7795 | 0.4102 / 0.7680 | 0.6739 / 0.6382 | 1.0000 |
| 2026-12-29 | `1034298` (Run 1 baseline, `M1` `62b773b`) | `b2_m1_local_all_dev_val.json` | Run 1 baseline (`M1`) | 331 | 0.7764 | 0.3949 / 0.7640 | 0.6739 / 0.6382 | 1.0000 |
| 2026-12-29 | `5180cc3` + Fix #1 uncommitted (selective EasyOCR GPU) | `b2_m1_local_ocr_all_dev_val.json` | Fix #1 selective local auto-OCR on 18 flagged PDFs | 331 | 0.7976 | 0.3909 / 0.7640 | 0.8261 / 0.6840 | 1.0000 |
| 2026-12-29 | `3358f21` + #2 uncommitted (`LITGRAPH_ENABLE_TRIGRAM=0`) | `b2_m1_local_ocr_notri_all_dev_val.json` | Fix #2 trigram-off ablation | 331 | 0.7855 | 0.3885 / 0.7480 | 0.8261 / 0.6731 | 1.0000 |
