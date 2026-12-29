# Val Split Aggregate Run Log

> **Strict Eval Hygiene:** Log EVERY Val run (date, commit/change, reason, aggregate metrics only). NEVER record individual Val query IDs, query texts, or gold answers.

| Date | Commit / Change | Run File | Reason | `n` (ans) | Overall `p/d_r@8` | ViDoRe `ndcg@10` / `p@8` | MMLB scoped `p@8` / AUROC | OpenRAG `d@8` |
| --- | --- | --- | --- | ---: | ---: | :---: | :---: | ---: |
| 2026-12-29 | `1034298` (Run 1 baseline, `main` `7db8bc3`) | `b1_main_local_all_dev_val.json` | Run 1 baseline (`main`) | 331 | 0.7795 | 0.4102 / 0.7680 | 0.6739 / 0.6382 | 1.0000 |
| 2026-12-29 | `1034298` (Run 1 baseline, `M1` `62b773b`) | `b2_m1_local_all_dev_val.json` | Run 1 baseline (`M1`) | 331 | 0.7764 | 0.3949 / 0.7640 | 0.6739 / 0.6382 | 1.0000 |
| 2026-12-29 | `5180cc3` + Fix #1 uncommitted (selective EasyOCR GPU) | `b2_m1_local_ocr_all_dev_val.json` | Fix #1 selective local auto-OCR on 18 flagged PDFs | 331 | 0.7976 | 0.3909 / 0.7640 | 0.8261 / 0.6840 | 1.0000 |
| 2026-12-29 | `3358f21` + #2 uncommitted (`LITGRAPH_ENABLE_TRIGRAM=0`) | `b2_m1_local_ocr_notri_all_dev_val.json` | Fix #2 trigram-off ablation | 331 | 0.7855 | 0.3885 / 0.7480 | 0.8261 / 0.6731 | 1.0000 |
| 2026-12-29 | `110c336` + #2 uncommitted (rare-token trigram `0.05%`) | `b2_m1_local_ocr_raretri_all_dev_val.json` | Fix #2 corpus-scaled rare-token trigram (`GATE FAIL` on Val MMLB unscoped) | 331 | 0.7885 | 0.3877 / 0.7520 | 0.8261 / 0.6708 | 1.0000 |
| 2026-12-29 | `ebcb825` + Fix #3 v2 uncommitted (full trigram + hydration deferral) | `b2_m1_local_ocr_fix3_all_dev_val.json` | Fix #3 single-doc protection in `_select_diverse_topk` | 331 | 0.8006 | 0.3967 / 0.7680 | 0.8261 / 0.6840 | 1.0000 |
| 2026-12-29 | `5048500` + Phase 2A uncommitted (`ettin-reranker-150m-v1` O4 CUDA, `mm+720c+kSameAsRequested`) | `p2a_ettin150m_all_dev_val.json` | Phase 2A GPU reranker swap (moment-matched logits `bias=7.6061, scale=1.9006`, adaptive batching) | 331 | 0.8248 | 0.4480 / 0.7960 | 0.8478 / 0.6584 | 1.0000 |
| 2026-12-29 | `8b18f77` + Phase 2B uncommitted (`UltraBERT-Embed-150M` FP16 768-dim + `Ettin-150M`) | `p2b_ultrabert150m_ettin150m_all_dev_val.json` | Phase 2B GPU embedder swap (`corpus_ultrabert150m.db`, `doc_max_length=1024`, official query prompt) | 331 | 0.8308 | 0.4607 / 0.8000 | 0.8696 / 0.6599 | 1.0000 |

## Frozen Phase 1 Baseline
- **Commit / Tag:** **`2359f52`** (`phase1-baseline`)
- **Tests:** `152 / 152 OK` | **DB:** `corpus_local_ocr.db` (60 PDFs, 7,139 pages, full `units_tri` ON)
- **Dev (`n=354` ans):** `page/doc_r@8 = 0.8898`, ViDoRe `ndcg@10 = 0.6062` / `p@8 = 0.9033`, MMLB scoped `p@8 = 0.7547`, OpenRAG `d@8 = 1.0000`, `total_p50 = 547.5 ms`
- **Val (`n=331` ans):** `page/doc_r@8 = 0.8006`, ViDoRe `ndcg@10 = 0.3967` / `p@8 = 0.7680`, MMLB scoped `p@8 = 0.8261`, OpenRAG `d@8 = 1.0000`, `total_p50 = 500.9 ms`

## Final Single-Shot Lockbox (Phase 5)
- **Commit / Tag:** **`dfdfc8c`** -> **`phase5-lockbox-verified`** (unsealed ONCE, aggregate metrics only)
- **Stack:** `Qwen3.5-4B-Q4_K_M` + `UltraBERT-Embed-150M` (768-dim) + `Ettin-150M` + Phase 3 offline GraphRAG (`doc_links` + 1-hop + GLOBAL decomposition + table spillover)
- **Lockbox (`n=394` total, `381` ans, `13` unans):** Overall `doc_recall@8 = 0.9921`, `page/doc_r@8 = 0.9029`, ViDoRe `ndcg@10 = 0.6167` / `p@8 = 0.9142` (`pre_rerank = 0.9478`), MMLB unscoped `d@8 = 0.8929` / `p@8 = 0.7321`, MMLB scoped `p@8 = 0.7500` / `AUROC = 0.7335`, OpenRAG `d@8 = 1.0000` (`mrr = 1.0000`), `total_p50 = 784.35 ms`, `VRAM = 1,155 MB`, `RAM = 1,626.8 MB`
