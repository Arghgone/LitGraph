# LitGraph Run 1 Complete Diagnostic Audit (Brutal Mixed-60)

> **Strict Eval Hygiene:** `val` = aggregate metrics ONLY (zero individual `val` query IDs, texts, or gold answers). `lockbox` = ZERO data (394 queries sealed). All granular per-query tables are **`dev` ONLY**.

## 1. Run 1 Executive Metadata & Stage 0 Verification

- **Branch / HEAD:** `feat/graphrag-v2` @ `62b773b` | **`main` base:** `7db8bc3`
- **Unit tests:** `146 / 146 OK` (`unittest discover -s tests`) | **Production diff:** `.gitignore | 1 +
 1 file changed, 1 insertion(+)` (ZERO edits to `src/`, `api/`, `frontend/`)
- **Sandbox isolation:** `LITGRAPH_DATA_DIR` asserted strictly inside `eval/brutal_mixed_60/` (`D:\Litgraph\eval\brutal_mixed_60\_sandbox_data`)
- **`main` `LITGRAPH_DATA_DIR` check:** PASS (`src/paths.py` & `src/workspaces.py` both honor env override)
- **Stage 0.3 Smoke Test (2 PDFs, 5 queries):** PASS (`M1`: `5/5`, `p50=623.4ms`; `main`: `5/5`, `p50=596.8ms`)
- **Excluded cross-split queries:** `45` (excluded from all 3 splits to prevent leakage)

### 1A. Page-Offset Audit (`page_offset_audit.json` + Single-Page Verification)

| Benchmark / Subset | PDFs in Group | Sampled PDFs | Hits `p-1` | Hits `p` | Hits `p+1` | Audit Verdict | Applied Normalization |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `mmlongbench_doc` | 20 | 5 | 7 | 14 | 9 | `LIKELY_0_INDEXED` | `max(1, p)` |
| `vidore_v3_computer_science` | 2 | 2 | 27 | 41 | 25 | `1_INDEXED_OK` | `p+1` (`p==1` -> `{1,2}`) |
| `vidore_v3_finance_en` | 5 | 5 | 25 | 42 | 19 | `LIKELY_0_INDEXED` | `p+1` (`p==1` -> `{1,2}`) |
| `vidore_v3_hr` | 5 | 5 | 42 | 50 | 41 | `LIKELY_0_INDEXED` | `p+1` (`p==1` -> `{1,2}`) |
| `vidore_v3_pharmaceuticals` | 3 | 3 | 15 | 25 | 22 | `LIKELY_0_INDEXED` | `p+1` (`p==1` -> `{1,2}`) |
| `vidore_v3_physics` | 5 | 5 | 4 | 9 | 5 | `LIKELY_0_INDEXED` | `p+1` (`p==1` -> `{1,2}`) |

- **Lone `page==0` query:** `mmlb_f86d073b0d735ac873a65d906ba82758_2` (`mmlb__f86d073b0d735ac873a65d906ba82758.pdf`, 20p, clamped via `max(1, p)`).
- **ViDoRe root cause:** `eval/download_brutal_mixed.py:235` wrote 0-indexed `page_number_in_doc` directly without `+1` (and coerced `0 -> 1` via Python `or`). Confirmed by length boundaries (`goldman_sachs_2024`: max gold `613` / len `614`; `jpmorgan_chase_2024`: max gold `436` / len `437`).

### 1B. Frozen Document Split (`split_manifest.json`, `seed=42`, Zero PDF Overlap)

| Split | PDFs | Hard-Neg PDFs | Total Queries | ViDoRe | MMLB (unans) | OpenRAG | Status |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `dev` | 20 | 2 | 369 | 269 | 68 (15) | 32 | OPEN (granular) |
| `val` | 20 | 2 | 345 | 250 | 60 (14) | 35 | AGGREGATE ONLY |
| `lockbox` | 20 | 2 | 394 | 268 | 69 (13) | 57 | SEALED |

## 2. Stage 1 Full 60-PDF Local Ingest (`ingest_local_report.json`)

**Totals:** `ok=60` / `timeout=0` / `error=0` | Pages=`7139` | Units=`44598` | Tables=`1615` | `>512tok=4072 (9.13%)` | Mean empty=`0.1310` | Wall=`2123.4s` | Peak RAM=`1764.7MB` | Peak VRAM=`692.0MB` | DB=`251.66MB`

| # | Filename | Bench | Split | Status | Pages | Empty% | Units | Tables | >512% | Parse(s) | Embed(s) | SQL(s) | Total(s) | RAM(MB) | VRAM(MB) |
| ---: | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | `vidore__hr__annual_report_on_intra-eu_labour_mobility-KE0125029ENN.pdf` | vidore_v3 | `val` | `ok` | 202 | 0.5 | 1272 | 87 | 3.9 | 29.4 | 1.5 | 2.2 | 33.2 | 1062.6 | 521.0 |
| 2 | `vidore__hr__employment_and_social_developments_in_europe_2024-KEBD24002ENN.pdf` | vidore_v3 | `lockbox` | `ok` | 111 | 1.8 | 741 | 20 | 12.2 | 30.4 | 2.0 | 5.0 | 37.4 | 1020.2 | 475.0 |
| 3 | `vidore__hr__future-oriented_occupations_in_the_eu-KE0125043ENN.pdf` | vidore_v3 | `lockbox` | `ok` | 51 | 2.0 | 265 | 9 | 10.2 | 10.2 | 1.3 | 1.7 | 13.2 | 986.2 | 420.0 |
| 4 | `vidore__hr__labour_market_and_wage_developments_in_europe-KEBN24001ENN.pdf` | vidore_v3 | `dev` | `ok` | 140 | 2.1 | 895 | 45 | 10.8 | 24.8 | 1.6 | 3.0 | 29.4 | 1044.4 | 471.0 |
| 5 | `vidore__hr__joint_employment_report_2025-KE0125018ENN.pdf` | vidore_v3 | `dev` | `ok` | 174 | 2.9 | 1400 | 30 | 13.2 | 43.6 | 2.7 | 8.2 | 54.5 | 1126.2 | 440.0 |
| 6 | `vidore__finance_en__bank_of_america_2024.pdf` | vidore_v3 | `val` | `ok` | 305 | 0.0 | 2942 | 70 | 8.6 | 98.7 | 4.2 | 19.6 | 122.5 | 1240.9 | 579.0 |
| 7 | `vidore__finance_en__citigroup_2024.pdf` | vidore_v3 | `lockbox` | `ok` | 963 | 0.5 | 6425 | 403 | 11.0 | 227.3 | 6.7 | 49.5 | 283.6 | 1458.7 | 483.0 |
| 8 | `vidore__finance_en__goldman_sachs_2024.pdf` | vidore_v3 | `dev` | `ok` | 614 | 1.5 | 4525 | 95 | 13.4 | 167.3 | 5.5 | 32.7 | 205.6 | 1509.5 | 483.0 |
| 9 | `vidore__finance_en__jpmorgan_chase_2024.pdf` | vidore_v3 | `lockbox` | `ok` | 437 | 0.2 | 3546 | 282 | 11.9 | 137.9 | 5.1 | 17.1 | 160.3 | 1494.1 | 483.0 |
| 10 | `vidore__finance_en__morgan_stanley_2024.pdf` | vidore_v3 | `val` | `ok` | 268 | 0.0 | 2671 | 146 | 8.7 | 94.4 | 4.6 | 11.6 | 110.8 | 1394.9 | 450.0 |
| 11 | `vidore__physics__L_energie_Ch-3-Caracteriser-les-energies-1.pdf` | vidore_v3 | `val` | `ok` | 76 | 0.0 | 335 | 7 | 0.0 | 11.4 | 2.9 | 1.2 | 15.7 | 1276.2 | 449.0 |
| 12 | `vidore__physics__Cours_avance_Ch-5-Systemes-quantiques.pdf` | vidore_v3 | `val` | `ok` | 56 | 5.4 | 165 | 7 | 0.0 | 7.3 | 2.8 | 1.1 | 11.6 | 1212.0 | 449.0 |
| 13 | `vidore__physics__Les_2_infinis_Ch-2c-Quantique-les-systemes.pdf` | vidore_v3 | `dev` | `ok` | 72 | 0.0 | 320 | 2 | 0.0 | 9.5 | 2.8 | 1.3 | 13.9 | 1221.5 | 449.0 |
| 14 | `vidore__physics__Les_2_infinis_Ch-2a-Quantique-les-objets.pdf` | vidore_v3 | `val` | `ok` | 67 | 0.0 | 287 | 11 | 0.0 | 10.1 | 3.1 | 1.0 | 14.5 | 1266.7 | 449.0 |
| 15 | `vidore__physics__Autrement_Ch-7-Ordre-entropie-et-morphogenese.pdf` | vidore_v3 | `val` | `ok` | 45 | 2.2 | 134 | 2 | 0.0 | 6.7 | 2.9 | 0.9 | 10.8 | 1241.5 | 449.0 |
| 16 | `vidore__computer_science__Introduction_to_Computer_Science.pdf` | vidore_v3 | `dev` | `ok` | 945 | 0.9 | 6220 | 65 | 5.7 | 108.0 | 6.4 | 74.7 | 189.3 | 1764.7 | 451.0 |
| 17 | `vidore__computer_science__Introduction_to_Python_Programming.pdf` | vidore_v3 | `lockbox` | `ok` | 415 | 3.4 | 2000 | 100 | 0.7 | 33.1 | 4.3 | 7.0 | 44.7 | 1452.2 | 449.0 |
| 18 | `vidore__pharmaceuticals__medicine_vaccine_book.pdf` | vidore_v3 | `dev` | `ok` | 373 | 0.8 | 1804 | 20 | 16.4 | 32.9 | 5.1 | 19.7 | 57.9 | 1563.6 | 449.0 |
| 19 | `vidore__pharmaceuticals__drug_resistance_book.pdf` | vidore_v3 | `lockbox` | `ok` | 452 | 3.1 | 2270 | 17 | 11.2 | 39.4 | 5.3 | 18.1 | 63.2 | 1598.5 | 449.0 |
| 20 | `vidore__pharmaceuticals__CDER_SEND_Webinar_June_2020.pdf` | vidore_v3 | `dev` | `ok` | 64 | 6.2 | 155 | 4 | 0.7 | 5.1 | 3.4 | 1.3 | 10.2 | 1388.5 | 448.0 |
| 21 | `mmlb__bdf54dxa.pdf` | mmlongbench_doc | `lockbox` | `ok` | 54 | 98.2 | 2 | 0 | 0.0 | 15.4 | 3.6 | 0.6 | 20.0 | 1394.8 | 448.0 |
| 22 | `mmlb__2310.07609v1.pdf` | mmlongbench_doc | `val` | `ok` | 10 | 0.0 | 82 | 1 | 3.7 | 5.7 | 3.8 | 1.1 | 10.9 | 1420.0 | 448.0 |
| 23 | `mmlb__finalmediafindingspdf-141228031149-conversion-gate02_95.pdf` | mmlongbench_doc | `dev` | `ok` | 44 | 100.0 | 0 | 0 | 0.0 | 1.6 | 3.3 | 0.8 | 6.1 | 956.3 | 432.0 |
| 24 | `mmlb__f8d3a162ab9507e021d83dd109118b60.pdf` | mmlongbench_doc | `lockbox` | `ok` | 17 | 0.0 | 103 | 1 | 9.7 | 6.2 | 3.8 | 1.3 | 11.7 | 1422.0 | 448.0 |
| 25 | `mmlb__2023.acl-long.386.pdf` | mmlongbench_doc | `lockbox` | `ok` | 24 | 0.0 | 193 | 5 | 7.2 | 7.9 | 4.0 | 1.7 | 13.9 | 1413.3 | 449.0 |
| 26 | `mmlb__mi_phone.pdf` | mmlongbench_doc | `val` | `ok` | 37 | 0.0 | 177 | 4 | 0.0 | 8.2 | 3.8 | 1.2 | 13.7 | 1578.7 | 448.0 |
| 27 | `mmlb__ddoseattle-150627210357-lva1-app6891_95.pdf` | mmlongbench_doc | `val` | `ok` | 63 | 100.0 | 0 | 0 | 0.0 | 2.6 | 3.3 | 0.8 | 7.2 | 979.5 | 433.0 |
| 28 | `mmlb__efis-140411041451-phpapp01_95.pdf` | mmlongbench_doc | `dev` | `ok` | 32 | 100.0 | 0 | 0 | 0.0 | 1.5 | 3.4 | 0.9 | 6.1 | 966.9 | 432.0 |
| 29 | `mmlb__2310.05634v2.pdf` | mmlongbench_doc | `dev` | `ok` | 24 | 0.0 | 186 | 6 | 4.3 | 6.3 | 3.9 | 1.7 | 12.3 | 1432.4 | 449.0 |
| 30 | `mmlb__bigdatatrends-120723191058-phpapp02_95.pdf` | mmlongbench_doc | `dev` | `ok` | 53 | 100.0 | 0 | 0 | 0.0 | 2.1 | 3.5 | 0.8 | 6.8 | 995.9 | 432.0 |
| 31 | `mmlb__8dfc21ec151fb9d3578fc32d5c4e5df9.pdf` | mmlongbench_doc | `val` | `ok` | 18 | 5.6 | 142 | 8 | 9.2 | 11.3 | 3.9 | 1.3 | 16.8 | 1458.2 | 449.0 |
| 32 | `mmlb__efd88e41c5f2606c57929cac6c1c0605.pdf` | mmlongbench_doc | `dev` | `ok` | 20 | 5.0 | 122 | 1 | 10.7 | 5.9 | 4.0 | 1.5 | 11.8 | 1449.8 | 448.0 |
| 33 | `mmlb__2405.09818v1.pdf` | mmlongbench_doc | `val` | `ok` | 27 | 3.7 | 157 | 10 | 9.6 | 8.7 | 4.0 | 1.8 | 14.9 | 1461.5 | 449.0 |
| 34 | `mmlb__nova_y70.pdf` | mmlongbench_doc | `val` | `ok` | 45 | 2.2 | 236 | 4 | 0.4 | 7.5 | 3.9 | 1.4 | 13.2 | 1393.9 | 448.0 |
| 35 | `mmlb__tacl_a_00660.pdf` | mmlongbench_doc | `val` | `ok` | 23 | 0.0 | 157 | 1 | 5.7 | 7.3 | 4.0 | 1.6 | 13.3 | 1398.1 | 448.0 |
| 36 | `mmlb__AMAZON_2017_10K.pdf` | mmlongbench_doc | `lockbox` | `ok` | 85 | 0.0 | 574 | 7 | 11.5 | 22.0 | 4.3 | 4.2 | 30.9 | 1445.6 | 556.0 |
| 37 | `mmlb__2311.16502v3.pdf` | mmlongbench_doc | `lockbox` | `ok` | 117 | 1.7 | 711 | 35 | 5.2 | 24.9 | 3.6 | 2.2 | 31.1 | 1457.1 | 590.0 |
| 38 | `mmlb__f86d073b0d735ac873a65d906ba82758.pdf` | mmlongbench_doc | `dev` | `ok` | 20 | 0.0 | 200 | 25 | 4.5 | 4.2 | 2.5 | 1.1 | 8.0 | 1419.3 | 485.0 |
| 39 | `mmlb__measuringsuccessonfacebooktwitterlinkedin-160317142140_95.pdf` | mmlongbench_doc | `lockbox` | `ok` | 25 | 100.0 | 0 | 0 | 0.0 | 1.4 | 2.3 | 0.7 | 4.7 | 988.9 | 469.0 |
| 40 | `mmlb__germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95.pdf` | mmlongbench_doc | `dev` | `ok` | 23 | 100.0 | 0 | 0 | 0.0 | 1.0 | 2.4 | 0.5 | 4.2 | 997.9 | 469.0 |
| 41 | `openrag__2411.00816v2.pdf` | openragbench | `lockbox` | `ok` | 40 | 5.0 | 252 | 16 | 12.7 | 8.2 | 2.9 | 1.1 | 12.4 | 1457.0 | 541.0 |
| 42 | `openrag__2406.07366v2.pdf` | openragbench | `lockbox` | `ok` | 28 | 0.0 | 158 | 1 | 15.2 | 5.2 | 2.7 | 1.0 | 9.2 | 1458.0 | 537.0 |
| 43 | `openrag__2412.18252v2.pdf` | openragbench | `dev` | `ok` | 18 | 0.0 | 96 | 4 | 6.2 | 3.1 | 2.5 | 0.8 | 6.7 | 1532.0 | 537.0 |
| 44 | `openrag__2406.04928v3.pdf` | openragbench | `val` | `ok` | 10 | 0.0 | 100 | 2 | 9.0 | 6.5 | 5.4 | 1.6 | 13.7 | 1750.4 | 692.0 |
| 45 | `openrag__2405.20769v2.pdf` | openragbench | `dev` | `ok` | 18 | 11.1 | 99 | 0 | 14.1 | 3.3 | 2.8 | 0.8 | 7.1 | 1470.4 | 523.0 |
| 46 | `openrag__2410.14317v2.pdf` | openragbench | `val` | `ok` | 45 | 0.0 | 201 | 0 | 4.5 | 2.7 | 2.8 | 0.9 | 6.6 | 1539.9 | 523.0 |
| 47 | `openrag__2403.18677v2.pdf` | openragbench | `val` | `ok` | 8 | 0.0 | 74 | 1 | 10.8 | 2.8 | 2.8 | 0.7 | 6.4 | 1523.5 | 516.0 |
| 48 | `openrag__2411.10728v3.pdf` | openragbench | `val` | `ok` | 55 | 0.0 | 360 | 9 | 6.7 | 4.3 | 3.0 | 1.3 | 8.9 | 1615.8 | 516.0 |
| 49 | `openrag__2405.17070v2.pdf` | openragbench | `lockbox` | `ok` | 46 | 0.0 | 280 | 14 | 7.5 | 32.0 | 3.0 | 1.1 | 36.4 | 1630.9 | 516.0 |
| 50 | `openrag__2407.16566v5.pdf` | openragbench | `lockbox` | `ok` | 12 | 0.0 | 117 | 4 | 9.4 | 3.4 | 3.0 | 0.7 | 7.3 | 1473.2 | 516.0 |
| 51 | `openrag__2411.17165v2.pdf` | openragbench | `dev` | `ok` | 17 | 0.0 | 78 | 2 | 3.9 | 2.0 | 3.1 | 0.5 | 5.8 | 1483.4 | 516.0 |
| 52 | `openrag__2410.07168v2.pdf` | openragbench | `dev` | `ok` | 27 | 0.0 | 187 | 17 | 6.4 | 11.7 | 3.0 | 0.8 | 15.7 | 1665.8 | 516.0 |
| 53 | `openrag__2411.13384v2.pdf` | openragbench | `lockbox` | `ok` | 29 | 0.0 | 155 | 5 | 5.2 | 6.0 | 3.1 | 0.9 | 10.4 | 1466.1 | 516.0 |
| 54 | `openrag__2408.16004v3.pdf` | openragbench | `lockbox` | `ok` | 40 | 0.0 | 219 | 3 | 11.0 | 4.4 | 3.0 | 1.3 | 8.9 | 1444.6 | 516.0 |
| 55 | `openrag__2410.21951v2.pdf` | openragbench | `lockbox` | `ok` | 5 | 20.0 | 59 | 2 | 6.8 | 2.6 | 3.1 | 0.7 | 6.7 | 1436.8 | 516.0 |
| 56 | `openrag__2410.07222v1.pdf` | openragbench | `lockbox` | `ok` | 45 | 0.0 | 230 | 0 | 14.8 | 3.6 | 3.2 | 1.3 | 8.3 | 1457.5 | 516.0 |
| 57 | `openrag__2412.07042v1.pdf` | openragbench | `val` | `ok` | 27 | 0.0 | 124 | 2 | 11.3 | 3.0 | 3.4 | 0.9 | 7.6 | 1479.7 | 516.0 |
| 58 | `openrag__2405.01558v3.pdf` | openragbench | `dev` | `ok` | 11 | 0.0 | 103 | 2 | 10.7 | 9.3 | 3.3 | 0.9 | 13.7 | 1444.3 | 516.0 |
| 59 | `openrag__2405.06851v2.pdf` | openragbench | `dev` | `ok` | 17 | 0.0 | 122 | 1 | 7.4 | 5.8 | 3.7 | 0.8 | 10.5 | 1449.8 | 516.0 |
| 60 | `openrag__2410.16987v2.pdf` | openragbench | `val` | `ok` | 50 | 0.0 | 170 | 0 | 7.1 | 3.6 | 3.4 | 1.0 | 8.3 | 1471.9 | 516.0 |

## 3. Stage 2 & 3.5 Retrieval Summary (`B1 main` vs `B2 M1`, Diagnostic Only)

### 3A. `fast_panel_180` (90 Dev + 90 Val)

| Split | Metric | `n` | `M1` | `main` | Δ (`M1-main`) | 95% Bootstrap CI | W/L/T |
| --- | --- | ---: | ---: | ---: | ---: | :---: | :---: |
| `dev` | Overall `page/doc_r@8` | 80 | 0.8250 | 0.8250 | +0.0000 | `[-0.0375, +0.0375]` | 1/1/78 |
| `dev` | Overall `doc_r@8` | 80 | 0.8625 | 0.8625 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/80 |
| `dev` | ViDoRe `ndcg@10` | 30 | 0.5916 | 0.6091 | -0.0175 | `[-0.0699, +0.0398]` | 1/5/24 |
| `dev` | ViDoRe `page_r@8` | 30 | 0.9333 | 0.9333 | +0.0000 | `[-0.1000, +0.1000]` | 1/1/28 |
| `dev` | ViDoRe `doc_r@8` | 30 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/30 |
| `dev` | MMLB doc-scoped `page_r@8` | 20 | 0.4000 | 0.4000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/20 |
| `dev` | MMLB doc-scoped `page_r@5` | 20 | 0.4000 | 0.4000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/20 |
| `dev` | OpenRAG `doc_r@8` | 30 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/30 |
| `dev` | OpenRAG `doc_mrr` | 30 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/30 |
| `val` | Overall `page/doc_r@8` | 80 | 0.8750 | 0.8875 | -0.0125 | `[-0.0375, +0.0000]` | 0/1/79 |
| `val` | Overall `doc_r@8` | 80 | 0.9625 | 0.9625 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/80 |
| `val` | ViDoRe `ndcg@10` | 30 | 0.4036 | 0.4325 | -0.0289 | `[-0.0616, -0.0032]` | 1/5/24 |
| `val` | ViDoRe `page_r@8` | 30 | 0.8333 | 0.8667 | -0.0333 | `[-0.1000, +0.0000]` | 0/1/29 |
| `val` | ViDoRe `doc_r@8` | 30 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/30 |
| `val` | MMLB doc-scoped `page_r@8` | 20 | 0.7500 | 0.7500 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/20 |
| `val` | MMLB doc-scoped `page_r@5` | 20 | 0.6500 | 0.6500 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/20 |
| `val` | OpenRAG `doc_r@8` | 30 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/30 |
| `val` | OpenRAG `doc_mrr` | 30 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/30 |

| Split | System | ViDoRe EN `ndcg@10`/`p@8` | ViDoRe FR `ndcg@10`/`p@8` | MMLB unscop `d@8`/`p@8` | MMLB AUROC | MMLB low-conf (ans/unans) | OpenRAG `hn@8` | `embed`/`sqlite`/`rerank`/`tot` p50 (ms) | `tot` p95 (ms) |
| --- | --- | :---: | :---: | :---: | ---: | :---: | ---: | :---: | ---: |
| `dev` | `M1` | 0.5916/0.9333 | n=0 | 0.4000/0.3500 | 0.4775 | 0.60/0.70 | 0.1333 | 13.3/692.1/676.5/1374.5 | 2932.7 |
| `dev` | `main` | 0.6091/0.9333 | n=0 | 0.4000/0.3500 | 0.4775 | 0.60/0.70 | 0.1000 | 11.8/661.7/640.3/1328.5 | 2523.0 |
| `val` | `M1` | 0.4036/0.8333 | n=0 | 0.6500/0.6000 | 0.6025 | 0.35/0.60 | 0.1333 | 13.9/653.6/762.6/1429.8 | 4122.6 |
| `val` | `main` | 0.4325/0.8667 | n=0 | 0.6500/0.6000 | 0.6025 | 0.35/0.60 | 0.1333 | 13.4/594.4/732.4/1379.7 | 2482.1 |

**MMLongBench doc-scoped by modality (`M1`, `fast_panel_180`):**
- `dev`: `Chart/Figure`(n=5): p@8=0.0000, pre=0.2000 | `Pure-text`(n=1): p@8=1.0000, pre=1.0000 | `Table`(n=5): p@8=0.4000, pre=0.4000 | `cross_page`(n=7): p@8=0.5714, pre=0.7143 | `single_page`(n=2): p@8=0.5000, pre=0.5000
- `val`: `Chart/Figure`(n=3): p@8=0.0000, pre=0.0000 | `Pure-text`(n=2): p@8=1.0000, pre=1.0000 | `Table`(n=2): p@8=1.0000, pre=1.0000 | `cross_page`(n=12): p@8=0.8333, pre=0.9167 | `single_page`(n=1): p@8=1.0000, pre=1.0000
- **Dev triage @8 (`parse | retrieve | rank`):** `M1` = `9 | 1 | 4` (ViDoRe `0|0|2`, MMLB `9|1|2`) | `main` = `9 | 2 | 3`

### 3B. `all_dev_val` (369 Dev + 345 Val)

| Split | Metric | `n` | `M1` | `main` | Δ (`M1-main`) | 95% Bootstrap CI | W/L/T |
| --- | --- | ---: | ---: | ---: | ---: | :---: | :---: |
| `dev` | Overall `page/doc_r@8` | 354 | 0.8079 | 0.8136 | -0.0056 | `[-0.0226, +0.0085]` | 3/5/346 |
| `dev` | Overall `doc_r@8` | 354 | 0.8785 | 0.8785 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/354 |
| `dev` | ViDoRe `ndcg@10` | 269 | 0.5850 | 0.6205 | -0.0355 | `[-0.0498, -0.0216]` | 3/42/224 |
| `dev` | ViDoRe `page_r@8` | 269 | 0.8959 | 0.9033 | -0.0074 | `[-0.0297, +0.0112]` | 3/5/261 |
| `dev` | ViDoRe `doc_r@8` | 269 | 0.9777 | 0.9777 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/269 |
| `dev` | MMLB doc-scoped `page_r@8` | 53 | 0.2453 | 0.2453 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/53 |
| `dev` | MMLB doc-scoped `page_r@5` | 53 | 0.2453 | 0.2453 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/53 |
| `dev` | OpenRAG `doc_r@8` | 32 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/32 |
| `dev` | OpenRAG `doc_mrr` | 32 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/32 |
| `val` | Overall `page/doc_r@8` | 331 | 0.7764 | 0.7795 | -0.0030 | `[-0.0181, +0.0121]` | 3/4/324 |
| `val` | Overall `doc_r@8` | 331 | 0.9215 | 0.9215 | +0.0000 | `[-0.0091, +0.0091]` | 1/1/329 |
| `val` | ViDoRe `ndcg@10` | 250 | 0.3949 | 0.4102 | -0.0153 | `[-0.0259, -0.0057]` | 6/27/217 |
| `val` | ViDoRe `page_r@8` | 250 | 0.7640 | 0.7680 | -0.0040 | `[-0.0240, +0.0160]` | 3/4/243 |
| `val` | ViDoRe `doc_r@8` | 250 | 0.9320 | 0.9320 | +0.0000 | `[-0.0120, +0.0120]` | 1/1/248 |
| `val` | MMLB doc-scoped `page_r@8` | 46 | 0.6739 | 0.6739 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/46 |
| `val` | MMLB doc-scoped `page_r@5` | 46 | 0.5435 | 0.5435 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/46 |
| `val` | OpenRAG `doc_r@8` | 35 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/35 |
| `val` | OpenRAG `doc_mrr` | 35 | 1.0000 | 1.0000 | +0.0000 | `[+0.0000, +0.0000]` | 0/0/35 |

| Split | System | ViDoRe EN `ndcg@10`/`p@8` | ViDoRe FR `ndcg@10`/`p@8` | MMLB unscop `d@8`/`p@8` | MMLB AUROC | MMLB low-conf (ans/unans) | OpenRAG `hn@8` | `embed`/`sqlite`/`rerank`/`tot` p50 (ms) | `tot` p95 (ms) |
| --- | --- | :---: | :---: | :---: | ---: | :---: | ---: | :---: | ---: |
| `dev` | `M1` | 0.5916/0.8969 | 0.3353/0.8571 | 0.2642/0.2264 | 0.4956 | 0.68/0.73 | 0.1250 | 12.6/737.9/601.5/1345.3 | 5024.9 |
| `dev` | `main` | 0.6285/0.9084 | 0.3195/0.7143 | 0.2642/0.2264 | 0.4956 | 0.68/0.73 | 0.0938 | 11.4/738.9/595.5/1352.8 | 3253.7 |
| `val` | `M1` | 0.4550/0.8360 | 0.2090/0.5410 | 0.6739/0.5652 | 0.6382 | 0.33/0.57 | 0.1143 | 14.9/746.4/704.7/1472.4 | 4144.1 |
| `val` | `main` | 0.4699/0.8466 | 0.2254/0.5246 | 0.6739/0.5652 | 0.6382 | 0.33/0.57 | 0.1143 | 12.0/674.4/671.0/1400.3 | 2659.8 |

**MMLongBench doc-scoped by modality (`M1`, `all_dev_val`):**
- `dev`: `Chart/Figure`(n=15): p@8=0.0000, pre=0.0667 | `Pure-text`(n=1): p@8=1.0000, pre=1.0000 | `Table`(n=11): p@8=0.3636, pre=0.4545 | `cross_page`(n=24): p@8=0.2917, pre=0.3333 | `single_page`(n=2): p@8=0.5000, pre=0.5000
- `val`: `Chart/Figure`(n=16): p@8=0.5625, pre=0.6250 | `Pure-text`(n=3): p@8=1.0000, pre=1.0000 | `Table`(n=3): p@8=1.0000, pre=1.0000 | `cross_page`(n=23): p@8=0.6522, pre=0.8261 | `single_page`(n=1): p@8=1.0000, pre=1.0000
- **Dev triage @8 (`parse | retrieve | rank`):** `M1` = `35 | 18 | 15` (ViDoRe `0|16|12`, MMLB `35|2|3`) | `main` = `35 | 18 | 13`

## 4. Stage 3.1 `P1` MiniLM Contention Probe (`probe_minilm_contention.json`)

**Model:** `Xenova/ms-marco-MiniLM-L-6-v2` | **Pair token lengths (`n=220`):** `min=78`, `p50=164.0`, `p95=201.0`, `max=279`, `mean=162.96`

| `llama-server` State | `default` (ms/pair \| q ms) | `2` thr | `4` thr | `6` thr |
| --- | :---: | :---: | :---: | :---: |
| `stopped` | 19.07 \| 419.5 | 34.26 \| 753.7 | 18.61 \| 409.5 | 18.31 \| 402.8 |
| `idle` | 18.19 \| 400.3 | 26.85 \| 590.7 | 20.00 \| 440.0 | 17.59 \| 387.0 |
| `right_after` | 18.13 \| 398.9 | 26.55 \| 584.1 | 34.86 \| 767.0 | 24.02 \| 528.4 |
| `during_gen` | 22.14 \| 487.1 | 53.16 \| 1169.6 | 30.46 \| 670.0 | 24.10 \| 530.1 |

## 5. Stage 3.2 `B4a` Full Dev30 E2E Table (`b4a_e2e_fast_dev30.json`)

**Summary:** `hit@8=0.8800` | `ttft_ms` mean/p95=`1872.1/2583.51` | `tok/s=25.19` | `total_s` mean/p95=`9.04/17.8` | `token_f1=0.1904` | `numeric_em=0.3750` (`n=8`) | `ghost_cites=0` | `clean_decline(5)=1.0000` | `false_refusal(25)=0.1600` | Peak RAM/VRAM=`6852.5/5264.0MB`

| # | Query ID | Bench | Unans | Hit@8 | F1 | NumEM | Declined | Ghost | TTFT(ms) | tok/s | Total(s) | Gold (trunc) | Query (trunc) |
| ---: | --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | --- |
| 1 | `vidore_vidore_v3_computer_science_127` | vidore_v3 | False | 1 | 0.2923 | — | False | 0 | 2834.1 | 23.4 | 9.5 | Yes, server virtualization enables the creation of VMs, with each behaving like a physi... | Does server virtualization enable the creation of VMs, with each behaving like a physical compute... |
| 2 | `vidore_vidore_v3_computer_science_106` | vidore_v3 | False | 1 | 0.2475 | — | False | 0 | 1753.6 | 28.3 | 8.8 | Relational data is stored in a tabular format with rows and columns, using a flat, sche... | What is the difference between XML and relational data in terms of data modeling? |
| 3 | `vidore_vidore_v3_computer_science_107` | vidore_v3 | False | 1 | 0.2896 | 0.0000 | False | 0 | 1380.1 | 37.1 | 10.6 | The key differences in data warehouses and data lakes are: 1. Data - A data warehouse i... | What are the key differences in data warehouses and data lakes? |
| 4 | `vidore_vidore_v3_computer_science_137` | vidore_v3 | False | 1 | 0.4176 | — | False | 0 | 1437.5 | 30.1 | 5.7 | Advantages of a virtual data warehouse include being built as a set of SQL views on und... | Advantages and disadvantages of a virtual data warehouse |
| 5 | `vidore_vidore_v3_computer_science_6` | vidore_v3 | False | 1 | 0.2264 | — | False | 0 | 1634.2 | 30.3 | 8.2 | A compiler translates the entire program into machine code before execution, making it... | Extract the main difference between compilers and interpreters regarding execution speed and memo... |
| 6 | `vidore_vidore_v3_computer_science_1186` | vidore_v3 | False | 1 | 0.2465 | 1.0000 | False | 0 | 1668.2 | 39.0 | 13.1 | Cognitive computing is a technology that tries to simulate a human's way of solving pro... | What is the brief description of cognitive computing, and how is it correlated with Neuromorphic... |
| 7 | `vidore_vidore_v3_computer_science_29` | vidore_v3 | False | 1 | 0.2703 | — | False | 0 | 1653.8 | 37.4 | 10.2 | Schema-on-write defines the data structure before loading, ensuring data integrity and... | Explain the fundamental differences between schema-on-write and schema-on-read approaches in data... |
| 8 | `vidore_vidore_v3_computer_science_18` | vidore_v3 | False | 1 | 0.1724 | — | False | 0 | 2067.3 | 29.3 | 16.9 | Secure coding practices to prevent buffer overflow vulnerabilities in C programs includ... | Identify secure coding practices that can prevent buffer overflow vulnerabilities in C programs |
| 9 | `vidore_vidore_v3_computer_science_1197` | vidore_v3 | False | 1 | 0.4424 | 1.0000 | False | 0 | 2242.2 | 24.1 | 14.4 | To build a Todo application using React Native, the required versions of technologies a... | List all the required prerequisite versions of technologies and tools used to build a Todo applic... |
| 10 | `vidore_vidore_v3_computer_science_75` | vidore_v3 | False | 0 | 0.2792 | 0.0000 | False | 0 | 1693.7 | 33.8 | 12.1 | The different types of operating system architectures include: 1. Monolithic Architectu... | List the different types of operating system architectures and describe their structural characte... |
| 11 | `mmlb_bigdatatrends-120723191058-phpapp02_95_0` | mmlongbench_doc | False | 0 | 0.0000 | — | True | 0 | 1492.2 | 17.7 | 5.0 | ['Home', 'Features', 'Get Started'] | What three tabs can be seen on Garmin Connect's interface in the image? |
| 12 | `mmlb_2310.05634v2_2` | mmlongbench_doc | False | 1 | 0.0000 | 0.0000 | False | 0 | 2433.2 | 17.1 | 8.7 | 3 | How many tables include "F1" as a metric? |
| 13 | `mmlb_f86d073b0d735ac873a65d906ba82758_2` | mmlongbench_doc | False | 1 | 0.0000 | — | True | 0 | 1579.8 | 18.2 | 4.4 | Blue | WHAT IS ITC LIMITED LOGO COLOR? |
| 14 | `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_0` | mmlongbench_doc | False | 0 | 0.0000 | 0.0000 | True | 0 | 2288.1 | 19.3 | 5.5 | 44 | How many districts were sampled during Wave III? |
| 15 | `mmlb_efd88e41c5f2606c57929cac6c1c0605_0` | mmlongbench_doc | False | 1 | 0.0000 | — | False | 0 | 1273.0 | 16.9 | 4.2 | Allison Crimmins | Which individual lead this program? |
| 16 | `mmlb_f86d073b0d735ac873a65d906ba82758_5` | mmlongbench_doc | True | 0 | — | — | True | 0 | 2163.1 | 17.4 | 9.5 | Not answerable | What percentage of the shareholder was held by foreign companies and institutional investors as o... |
| 17 | `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_7` | mmlongbench_doc | True | 0 | — | — | True | 0 | 1998.3 | 22.9 | 6.6 | Not answerable | How many percentage respondents in this survey access to internet more than two times per month? |
| 18 | `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_3` | mmlongbench_doc | True | 0 | — | — | True | 0 | 2110.5 | 13.0 | 4.7 | Not answerable | How many Tweets are attributed to Boeing? |
| 19 | `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_4` | mmlongbench_doc | True | 0 | — | — | True | 0 | 1791.2 | 17.8 | 4.9 | Not answerable | What is the color of Beijing in the map of Page 12? |
| 20 | `mmlb_efis-140411041451-phpapp01_95_9` | mmlongbench_doc | True | 0 | — | — | True | 0 | 1723.5 | 27.5 | 6.4 | Not answerable | How many outputs does the example EFI have? |
| 21 | `openrag_7fbd729a-5e45-41ce-8c30-7c0b527a32c8` | openragbench | False | 1 | 0.1229 | — | False | 0 | 1982.0 | 31.6 | 15.9 | A dominating pair of distributions helps provide an upper bound on the privacy curve, a... | What is the significance of using a dominating pair of distributions in privacy accounting? |
| 22 | `openrag_ab55b783-48a0-41a8-a6f6-681f793eed98` | openragbench | False | 1 | 0.2429 | — | False | 0 | 2706.5 | 18.8 | 10.3 | Yes, there is an improvement in coding-rate when using duration-informed tokens compare... | Is there an improvement in coding-rate when using duration-informed tokens compared to previous m... |
| 23 | `openrag_45852ce7-70a8-4690-9c53-dfc80728d6f3` | openragbench | False | 1 | 0.2593 | 1.0000 | False | 0 | 1740.9 | 15.8 | 7.4 | The matrix \(\mathbf{F} = [1,1]\) represents this relationship. | What matrix represents the relationship between observable GDP and unobservable state variables i... |
| 24 | `openrag_916782c6-e000-4e10-abbf-c13008f47cea` | openragbench | False | 1 | 0.2439 | — | False | 0 | 2231.9 | 20.2 | 6.2 | Yes, syllabic structures are visible even without a denoising objective due to self-seg... | Are syllabic structures visible without a denoising objective? |
| 25 | `openrag_9534f383-8f93-4f82-9b61-2534c7630d17` | openragbench | False | 1 | 0.3562 | — | False | 0 | 1583.6 | 18.3 | 4.8 | The system uses batteries with a management system designed for low-noise power supply,... | How does the system manage power supply to ensure low noise in its operations? |
| 26 | `openrag_7d7befe2-9e09-43e0-a5fd-002e9994732b` | openragbench | False | 1 | 0.1499 | — | False | 0 | 2108.4 | 29.1 | 19.3 | Different amplifier structures have varying strengths; TIA offers high precision due to... | How do different amplifier structures compare in terms of precision and application suitability? |
| 27 | `openrag_1d585069-a446-47fa-a74d-0387316ea330` | openragbench | False | 1 | 0.0600 | — | False | 0 | 1944.9 | 35.6 | 18.6 | Syllabic embeddings could be improved in areas such as speaker identity detection, slot... | In what areas do syllabic embeddings show potential for improvement based on current research fin... |
| 28 | `openrag_c3c208e8-2e35-4a0c-b2bc-d3041a7df3ab` | openragbench | False | 1 | 0.0282 | — | False | 0 | 1591.7 | 23.4 | 6.4 | Yes. | Is ensuring smoothness one of the goals when using the Hodrick-Prescott filter? |
| 29 | `openrag_f21d1f36-54f0-4bc3-8b82-61518dd75110` | openragbench | False | 1 | 0.1258 | 0.0000 | True | 0 | 1535.1 | 30.5 | 6.1 | Current NSD decreases with increasing resistance values; for instance, it is $4.07 \mat... | How do different resistance values affect current noise spectral density (NSD) in SCMS? |
| 30 | `openrag_c83d5b4d-4547-4b4c-a5e9-a86a008c8254` | openragbench | False | 1 | 0.2874 | — | False | 0 | 1521.8 | 31.8 | 6.8 | The Sylber framework aims to transform speech waveforms into syllabic embeddings that a... | What is the purpose of the Sylber framework in speech processing? |

## 6. Granular Dev Failure & Regression Tables (DEV ONLY)

### 6A. All 68 Dev Misses @8 (`M1`)

| Query ID | Bench | Subset | Mod | Triage | Mode | PreHit | Conf | SQL(ms) | RR(ms) | Gold PDF:Pages | Top-3 Retrieved | Query (trunc) |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_0` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0003 | 378.4 | 572.0 | m:bigdatatrends-12072319:[5] | m:nova_y70.pdf:p8, v:computer_science__Introduc:p210, o:2410.1... | What three tabs can be seen on Garmin Connect's interface in the image? |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_1` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0070 | 1288.3 | 514.6 | m:bigdatatrends-12072319:[8] | v:computer_science__Introduc:p418, v:computer_science__Introdu... | What are the two companies that offer both of business intelligence in its app and structured DB... |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_2` | mmlongbench_doc | Tutorial/Workshop | single_page | `parse` | `MULTI_PAPER` | 0 | 0.0002 | 545.3 | 576.8 | m:bigdatatrends-12072319:[20] | v:computer_science__Introduc:p210, m:mi_phone.pdf:p12, v:compu... | Which sense is said to have the same bandwidth as a USB key? |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_3` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0017 | 1070.7 | 868.3 | m:bigdatatrends-12072319:[10] | v:finance_en__morgan_stanley:p29, v:computer_science__Introduc... | How many all vendors have big data revenues over $250M? |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_4` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `LOCAL` | 0 | 0.6676 | 1336.8 | 508.9 | m:bigdatatrends-12072319:[27, 28, 29, 30] | v:computer_science__Introduc:p419, v:computer_science__Introdu... | How many businesses are shown as the examples of transformation by big data? |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_5` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0104 | 756.0 | 690.6 | m:bigdatatrends-12072319:[20] | v:computer_science__Introduc:p403, v:computer_science__Introdu... | List the different senses in the ascending order of their bandwidth according to Page 20 |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_6` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0006 | 572.3 | 628.3 | m:bigdatatrends-12072319:[17, 28] | v:computer_science__Introduc:p440, v:computer_science__Introdu... | How many tables are there in the whole slides? |
| `mmlb_bigdatatrends-120723191058-phpapp02_95_8` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0015 | 780.0 | 729.4 | m:bigdatatrends-12072319:[14, 15, 16, 17] | v:computer_science__Introduc:p98, v:computer_science__Introduc... | List the index of all the slides that include the evidences to support the second point in the su... |
| `mmlb_efis-140411041451-phpapp01_95_0` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0001 | 488.7 | 407.8 | m:efis-140411041451-phpa:[15] | v:computer_science__Introduc:p797, v:computer_science__Introdu... | Which seven sensors are connected to the ECU? |
| `mmlb_efis-140411041451-phpapp01_95_1` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0000 | 408.0 | 463.6 | m:efis-140411041451-phpa:[7, 8] | v:finance_en__goldman_sachs_:p117, v:finance_en__goldman_sachs... | In which system the throttle valve is placed beneath the fuel injector? |
| `mmlb_efis-140411041451-phpapp01_95_3` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0275 | 512.8 | 413.1 | m:efis-140411041451-phpa:[16, 22, 23, 24] | v:computer_science__Introduc:p91, v:computer_science__Introduc... | How many figures are presented in the section of sensors? |
| `mmlb_efis-140411041451-phpapp01_95_4` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `LOCAL` | 0 | 0.0001 | 631.6 | 480.2 | m:efis-140411041451-phpa:[] | v:computer_science__Introduc:p562, v:computer_science__Introdu... | Which subsystem of fuel injection system is not elaborated? |
| `mmlb_efis-140411041451-phpapp01_95_5` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0007 | 627.5 | 558.4 | m:efis-140411041451-phpa:[12, 13] | v:computer_science__Introduc:p898, v:computer_science__Introdu... | How many figures illustrated the structure of fuel injectors? |
| `mmlb_efis-140411041451-phpapp01_95_6` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0046 | 475.9 | 505.5 | m:efis-140411041451-phpa:[25, 27] | o:2412.18252v2.pdf:p8, o:2412.18252v2.pdf:p10, o:2405.17070v2.... | What temperature sensors are illustrated with figures in the slides? |
| `mmlb_efis-140411041451-phpapp01_95_7` | mmlongbench_doc | Tutorial/Workshop | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0002 | 317.2 | 389.0 | m:efis-140411041451-phpa:[14, 32] | o:2405.17070v2.pdf:p2, m:f8d3a162ab9507e021d83dd109:p1, m:AMAZ... | What are connected with fuel supply? |
| `mmlb_efis-140411041451-phpapp01_95_8` | mmlongbench_doc | Tutorial/Workshop | Chart/Figure | `parse` | `LOCAL` | 0 | 0.0903 | 250.8 | 625.9 | m:efis-140411041451-phpa:[15] | v:computer_science__Introduc:p69, v:computer_science__Introduc... | How many outputs does the example ECU have? |
| `mmlb_f86d073b0d735ac873a65d906ba82758_3` | mmlongbench_doc | Financial report | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0157 | 859.5 | 587.1 | m:f86d073b0d735ac873a65d:[] | m:efd88e41c5f2606c57929cac6c:p13, v:finance_en__citigroup_2024... | Which year this document was most likely published? |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_0` | mmlongbench_doc | Research report / Introduction | Table | `parse` | `MULTI_PAPER` | 0 | 0.0000 | 356.3 | 396.8 | m:finalmediafindingspdf-:[9] | v:finance_en__citigroup_2024:p899, o:2411.00816v2.pdf:p9, v:hr... | How many districts were sampled during Wave III? |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_2` | mmlongbench_doc | Research report / Introduction | Table | `parse` | `MULTI_PAPER` | 0 | 0.0001 | 461.6 | 524.2 | m:finalmediafindingspdf-:[9] | m:AMAZON_2017_10K.pdf:p4, v:hr__annual_report_on_intra:p101, v... | How many fieldwork personnel in all for Wave I and Wave II? |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_3` | mmlongbench_doc | Research report / Introduction | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0010 | 297.7 | 511.0 | m:finalmediafindingspdf-:[12] | m:2311.16502v3.pdf:p58, v:pharmaceuticals__medicine_:p65, v:co... | What is the color of Kailali in the map of Page 12? |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_5` | mmlongbench_doc | Research report / Introduction | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0019 | 424.2 | 513.9 | m:finalmediafindingspdf-:[30] | v:hr__labour_market_and_wage:p88, v:hr__labour_market_and_wage... | Among 4021 respondents, what is the percentage of them having a smart phone? |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_6` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.6680 | 518.2 | 424.8 | m:finalmediafindingspdf-:[40, 41] | v:hr__joint_employment_repor:p16, v:hr__joint_employment_repor... | How many percentage respondents in this survey access to internet few times a week or more? |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_8` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0406 | 316.8 | 681.9 | m:finalmediafindingspdf-:[36, 37, 38, 39] | v:hr__employment_and_social_:p102, v:computer_science__Introdu... | Enumerate the media sources surveyed in this report. |
| `mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_9` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0003 | 303.9 | 560.2 | m:finalmediafindingspdf-:[9, 11, 16] | v:hr__labour_market_and_wage:p91, v:hr__labour_market_and_wage... | How many female respondents in wave III never listen to the radio in recent half year? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_0` | mmlongbench_doc | Research report / Introduction | Table | `parse` | `MULTI_PAPER` | 0 | 0.0010 | 681.1 | 732.8 | m:germanwingsdigitalcris:[16] | v:computer_science__Introduc:p419, v:finance_en__citigroup_202... | How many more Tweets are attributed to Germanwings than Lufthansa? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_10` | mmlongbench_doc | Research report / Introduction | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0003 | 611.8 | 753.2 | m:germanwingsdigitalcris:[18] | v:hr__annual_report_on_intra:p15, v:hr__annual_report_on_intra... | How many blogs mentioned Germanwings? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_12` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0000 | 651.2 | 621.1 | m:germanwingsdigitalcris:[11, 13] | v:pharmaceuticals__medicine_:p183, v:hr__annual_report_on_intr... | How many instances of Lufthansa's official website are presented? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_13` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0012 | 1146.6 | 1057.1 | m:germanwingsdigitalcris:[1, 2] | v:finance_en__morgan_stanley:p4, v:pharmaceuticals__CDER_SEND:... | What are the incident and report dates? Save your answer as a list, with each data formatted as '... |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_14` | mmlongbench_doc | Research report / Introduction | Table | `parse` | `MULTI_PAPER` | 0 | 0.0002 | 438.7 | 702.1 | m:germanwingsdigitalcris:[16] | v:pharmaceuticals__medicine_:p335, v:finance_en__bank_of_ameri... | How many percent of Germanwings focused tweets are in English? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_2` | mmlongbench_doc | Research report / Introduction | Table | `parse` | `MULTI_PAPER` | 0 | 0.0002 | 639.9 | 753.4 | m:germanwingsdigitalcris:[16] | m:AMAZON_2017_10K.pdf:p70, v:finance_en__citigroup_2024:p77, v... | How many Tweets are attributed to Germanwings, Lufthansa, and Airbus in total? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_4` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0001 | 572.3 | 760.0 | m:germanwingsdigitalcris:[7, 8] | v:pharmaceuticals__medicine_:p65, v:computer_science__Introduc... | What colors are the Lufthansa logo within the first 90 minutes and afterward until 120 minutes? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_5` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0002 | 888.7 | 532.5 | m:germanwingsdigitalcris:[7, 11, 14] | v:hr__annual_report_on_intra:p28, v:hr__annual_report_on_intra... | How many figures are related to Airbus? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_6` | mmlongbench_doc | Research report / Introduction | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0001 | 641.8 | 914.2 | m:germanwingsdigitalcris:[19] | v:hr__annual_report_on_intra:p156, o:2405.17070v2.pdf:p32, v:h... | When did the number of tweets referencing Germanwings exceed 200,000? Your report time should be... |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_8` | mmlongbench_doc | Research report / Introduction | cross_page | `parse` | `MULTI_PAPER` | 0 | 0.0000 | 696.9 | 879.7 | m:germanwingsdigitalcris:[6, 8] | v:computer_science__Introduc:p63, v:computer_science__Introduc... | Is the Germanwings Facebook account logo consistent before and after the first 120 minutes? |
| `mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_9` | mmlongbench_doc | Research report / Introduction | Chart/Figure | `parse` | `MULTI_PAPER` | 0 | 0.0000 | 886.8 | 570.3 | m:germanwingsdigitalcris:[14] | v:finance_en__jpmorgan_chase:p351, v:finance_en__bank_of_ameri... | In how many hours Airbus incorporated a pop-up notification acknowledging the incident? |
| `mmlb_2310.05634v2_1` | mmlongbench_doc | Academic paper | Chart/Figure | `rank` | `MULTI_PAPER` | 1 | 0.0003 | 515.6 | 574.1 | m:2310.05634v2.pdf:[8] | o:2403.18677v2.pdf:p2, v:computer_science__Introduc:p196, m:23... | In figure 5, what is the color of the line that has no intersection with any other line? |
| `mmlb_efd88e41c5f2606c57929cac6c1c0605_2` | mmlongbench_doc | Research report / Introduction | Table | `rank` | `MULTI_PAPER` | 1 | 0.9508 | 432.8 | 648.4 | m:efd88e41c5f2606c57929c:[7] | m:efd88e41c5f2606c57929cac6c:p12, m:efd88e41c5f2606c57929cac6c... | How many chapters are in this report? |
| `mmlb_efd88e41c5f2606c57929cac6c1c0605_5` | mmlongbench_doc | Research report / Introduction | cross_page | `rank` | `MULTI_PAPER` | 1 | 0.0155 | 931.1 | 642.3 | m:efd88e41c5f2606c57929c:[1, 3, 9, 11] | m:2405.09818v1.pdf:p13, v:computer_science__Introduc:p26, m:24... | How many pages include figures which have humans? |
| `vidore_vidore_v3_computer_science_126` | vidore_v3 | vidore_v3_computer_science | Pure-text | `rank` | `MULTI_PAPER` | 1 | 0.9934 | 2287.1 | 796.8 | v:computer_science__Intr:[105, 106, 109, 129] | v:computer_science__Introduc:p108, m:2023.acl-long.386.pdf:p3,... | How do binary search trees and binary heaps differ in structure and application, and how do graph... |
| `vidore_vidore_v3_computer_science_177` | vidore_v3 | vidore_v3_computer_science | Table | `rank` | `MULTI_PAPER` | 1 | 0.0165 | 1613.9 | 779.1 | v:computer_science__Intr:[856, 860, 861, 894] | v:computer_science__Introduc:p865, o:2405.06851v2.pdf:p9, v:fi... | Key Exchange vs Key Derivation of cryptographic systems |
| `vidore_vidore_v3_computer_science_185` | vidore_v3 | vidore_v3_computer_science | Pure-text | `rank` | `MULTI_PAPER` | 1 | 0.6412 | 569.3 | 455.1 | v:computer_science__Intr:[40, 44] | o:2411.17165v2.pdf:p2, o:2411.17165v2.pdf:p11, o:2411.17165v2.... | Did computational models play a role in accelerating vaccine development during the COVID-19 pand... |
| `vidore_vidore_v3_computer_science_22` | vidore_v3 | vidore_v3_computer_science | Pure-text | `rank` | `MULTI_PAPER` | 1 | 0.9408 | 4068.7 | 1120.8 | v:computer_science__Intr:[386, 406, 436] | v:computer_science__Introduc:p409, o:2407.16566v5.pdf:p9, o:24... | How do relational databases and NoSQL databases differ in their approaches to data normalization... |
| `vidore_vidore_v3_computer_science_75` | vidore_v3 | vidore_v3_computer_science | Pure-text | `rank` | `LOCAL` | 1 | 0.3072 | 1444.6 | 503.7 | v:computer_science__Intr:[65, 261, 267, 268] | v:computer_science__Introduc:p307, v:computer_science__Introdu... | List the different types of operating system architectures and describe their structural characte... |
| `vidore_vidore_v3_finance_en_225` | vidore_v3 | vidore_v3_finance_en | Pure-text | `rank` | `GLOBAL` | 1 | 0.7680 | 3808.8 | 1025.3 | v:finance_en__goldman_sa:[210] | v:finance_en__goldman_sachs_:p4, v:finance_en__bank_of_americ:... | List all the firm indemnities and guarantees service providers at Goldman Sachs Group Inc. in 2024. |
| `vidore_vidore_v3_finance_en_62` | vidore_v3 | vidore_v3_finance_en | Table | `rank` | `MULTI_PAPER` | 1 | 0.9468 | 3560.1 | 1135.8 | v:finance_en__goldman_sa:[225] | v:finance_en__goldman_sachs_:p67, v:finance_en__morgan_stanley... | Compare the return on equity (ROE) performance of Goldman Sachs' Global Banking & Markets segment... |
| `vidore_vidore_v3_pharmaceuticals_129` | vidore_v3 | vidore_v3_pharmaceuticals | compare-contrast,extractive | `rank` | `MULTI_PAPER` | 1 | 0.8540 | 1198.0 | 666.6 | v:pharmaceuticals__CDER_:[53] | v:pharmaceuticals__CDER_SEND:p44, v:finance_en__bank_of_americ... | Contrast the mandatory submission timelines for cardiovascular safety pharmacology studies and de... |
| `vidore_vidore_v3_pharmaceuticals_15` | vidore_v3 | vidore_v3_pharmaceuticals | Chart/Figure | `rank` | `MULTI_PAPER` | 1 | 0.8767 | 470.4 | 663.5 | v:pharmaceuticals__CDER_:[8, 36] | v:pharmaceuticals__CDER_SEND:p6, v:pharmaceuticals__CDER_SEND:... | patterns in SEND usage growth for investigational new drug applications from 2017 to 2019 |
| `vidore_vidore_v3_pharmaceuticals_72` | vidore_v3 | vidore_v3_pharmaceuticals | Pure-text | `rank` | `MULTI_PAPER` | 1 | 0.9936 | 1500.8 | 726.1 | v:pharmaceuticals__medic:[191, 317, 324, 336] | v:pharmaceuticals__medicine_:p196, o:2412.07042v1.pdf:p7, o:24... | How do patent linkage and data exclusivity differ in their impact on generic drug approval and ac... |
| `vidore_vidore_v3_pharmaceuticals_82` | vidore_v3 | vidore_v3_pharmaceuticals | Pure-text | `rank` | `LOCAL` | 1 | 0.9808 | 416.5 | 355.9 | v:pharmaceuticals__CDER_:[16, 21, 22, 28] | v:pharmaceuticals__CDER_SEND:p4, v:pharmaceuticals__CDER_SEND:... | List the common data quality issues in nonclinical submissions using CDISC-SEND standards that af... |
| `vidore_vidore_v3_physics_360` | vidore_v3 | vidore_v3_physics | Table | `rank` | `MULTI_PAPER` | 1 | 0.0002 | 747.7 | 1226.2 | v:physics__Les_2_infinis:[43] | v:physics__Cours_avance_Ch-5:p44, o:2407.16566v5.pdf:p9, o:241... | decoherence time dust vs molecular aggregate ratio |
| `mmlb_2310.05634v2_0` | mmlongbench_doc | Academic paper | Chart/Figure | `retrieve` | `MULTI_PAPER` | 0 | 0.0096 | 651.3 | 533.0 | m:2310.05634v2.pdf:[1] | m:2311.16502v3.pdf:p92, v:computer_science__Introduc:p105, m:2... | In figure 1, which relation arrows do not point to specific leaf nodes? |
| `mmlb_efd88e41c5f2606c57929cac6c1c0605_3` | mmlongbench_doc | Research report / Introduction | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.6250 | 539.8 | 730.3 | m:efd88e41c5f2606c57929c:[6] | v:computer_science__Introduc:p248, v:computer_science__Introdu... | What are the last 4 chapters listed in the table of contents? |
| `vidore_vidore_v3_computer_science_101` | vidore_v3 | vidore_v3_computer_science | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.8305 | 2347.1 | 696.3 | v:computer_science__Intr:[315, 319] | v:computer_science__Introduc:p212, v:computer_science__Introdu... | comparison of high-level programming languages evolution phases from 1950s to present |
| `vidore_vidore_v3_computer_science_186` | vidore_v3 | vidore_v3_computer_science | Image | `retrieve` | `MULTI_PAPER` | 0 | 0.9930 | 510.3 | 630.6 | v:computer_science__Intr:[500] | v:computer_science__Introduc:p499, v:computer_science__Introdu... | Which menu in the NetBeans IDE contains the option to rename a method? |
| `vidore_vidore_v3_computer_science_77` | vidore_v3 | vidore_v3_computer_science | Pure-text | `retrieve` | `MULTI_PAPER` | 0 | 0.8307 | 4706.5 | 1114.6 | v:computer_science__Intr:[208, 209] | v:computer_science__Introduc:p265, v:finance_en__bank_of_ameri... | Which component in a computer system is responsible for managing data flow between the central pr... |
| `vidore_vidore_v3_finance_en_160` | vidore_v3 | vidore_v3_finance_en | Pure-text | `retrieve` | `LOCAL` | 0 | 0.0006 | 436.3 | 615.8 | v:finance_en__goldman_sa:[69] | v:finance_en__goldman_sachs_:p185, v:finance_en__goldman_sachs... | Model validation frequency at Goldman Sachs |
| `vidore_vidore_v3_finance_en_197` | vidore_v3 | vidore_v3_finance_en | Pure-text | `retrieve` | `LOCAL` | 0 | 0.0445 | 810.8 | 553.9 | v:finance_en__goldman_sa:[69] | v:finance_en__goldman_sachs_:p511, v:finance_en__goldman_sachs... | What strategies are used in Goldman Sachs’ price verification process? |
| `vidore_vidore_v3_finance_en_222` | vidore_v3 | vidore_v3_finance_en | Pure-text | `retrieve` | `MULTI_PAPER` | 0 | 0.9720 | 685.2 | 655.1 | v:finance_en__goldman_sa:[86] | v:finance_en__goldman_sachs_:p206, v:finance_en__morgan_stanle... | How much tax credit benefit did Goldman Sachs report in 2024 from amortized tax credit investments? |
| `vidore_vidore_v3_finance_en_231` | vidore_v3 | vidore_v3_finance_en | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.9875 | 669.2 | 830.2 | v:finance_en__goldman_sa:[178, 179] | v:finance_en__goldman_sachs_:p185, v:finance_en__goldman_sachs... | Provide Goldman Sachs' total government obligations in amortized costs as of December 2024. |
| `vidore_vidore_v3_finance_en_5` | vidore_v3 | vidore_v3_finance_en | Table | `retrieve` | `LOCAL` | 0 | 0.8487 | 591.4 | 712.6 | v:finance_en__goldman_sa:[159, 161] | v:finance_en__goldman_sachs_:p169, v:finance_en__goldman_sachs... | What are the specific types of Level 3 derivatives reported by Goldman Sachs in 2024? |
| `vidore_vidore_v3_hr_197` | vidore_v3 | vidore_v3_hr | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.9871 | 446.6 | 654.7 | v:hr__labour_market_and_:[132] | v:hr__joint_employment_repor:p75, v:hr__employment_and_social_... | What was Romania’s employment rate for people aged 15 to 24 in 2020? |
| `vidore_vidore_v3_hr_203` | vidore_v3 | vidore_v3_hr | Chart/Figure | `retrieve` | `MULTI_PAPER` | 0 | 0.9989 | 3203.3 | 1247.3 | v:hr__labour_market_and_:[107] | v:hr__labour_market_and_wage:p87, v:hr__joint_employment_repor... | Find the percentage of people between the ages of 25 and 54 who reported having a higher level of... |
| `vidore_vidore_v3_hr_205` | vidore_v3 | vidore_v3_hr | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.9978 | 608.9 | 712.4 | v:hr__labour_market_and_:[25, 110, 112, 114] | v:hr__joint_employment_repor:p81, v:hr__employment_and_social_... | State the EU nations with a labor market participation rate exceeding 70%. |
| `vidore_vidore_v3_hr_262` | vidore_v3 | vidore_v3_hr | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.9993 | 2402.4 | 943.0 | v:hr__labour_market_and_:[126] | v:hr__joint_employment_repor:p59, v:hr__employment_and_social_... | Employment rate of young people in 2019 vs 2020 in Hungary. |
| `vidore_vidore_v3_hr_291` | vidore_v3 | vidore_v3_hr | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.9363 | 2779.0 | 1223.3 | v:hr__labour_market_and_:[19, 116, 117] | v:hr__employment_and_social_:p24, v:hr__annual_report_on_intra... | How do the employment rates after the pandemic in Greece and Ireland differ from each other, acco... |
| `vidore_vidore_v3_hr_296` | vidore_v3 | vidore_v3_hr | Table | `retrieve` | `MULTI_PAPER` | 0 | 0.9912 | 494.4 | 772.8 | v:hr__labour_market_and_:[121, 131, 132] | v:hr__joint_employment_repor:p59, v:hr__joint_employment_repor... | Does youth unemployment remain above 20% in Italy, Portugal, and Romania? |
| `vidore_vidore_v3_hr_64` | vidore_v3 | vidore_v3_hr | Chart/Figure | `retrieve` | `MULTI_PAPER` | 0 | 0.9957 | 504.1 | 559.7 | v:hr__labour_market_and_:[20, 117, 131] | v:hr__joint_employment_repor:p137, v:hr__joint_employment_repo... | employment rate change Greece Portugal 2019-2023 |
| `vidore_vidore_v3_pharmaceuticals_221` | vidore_v3 | vidore_v3_pharmaceuticals | Pure-text | `retrieve` | `MULTI_PAPER` | 0 | 0.9792 | 1009.3 | 734.7 | v:pharmaceuticals__CDER_:[16] | v:pharmaceuticals__CDER_SEND:p20, v:pharmaceuticals__CDER_SEND... | Should the ISO 8601 formatting be applied to all date and time variables when specified by the SE... |

### 6B. All 42 Dev ViDoRe `M1` Losses vs `main` (`ndcg@10`)

| Query ID | GoldDocs | `M1` Mode | `div_topk` | `main` ndcg | `M1` ndcg | Δ | `M1` top8 docs | Query (trunc) |
| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- |
| `vidore_vidore_v3_pharmaceuticals_2056` | 1 | `MULTI_PAPER` | yes(5->4) | 1.0000 | 0.5275 | -0.4725 | 4 | Analyze the connection between Janus nonclinical and Kickstart services, and state the number of appli... |
| `vidore_vidore_v3_computer_science_177` | 1 | `MULTI_PAPER` | yes(6->5) | 0.4522 | 0.0000 | -0.4522 | 4 | Key Exchange vs Key Derivation of cryptographic systems |
| `vidore_vidore_v3_finance_en_62` | 1 | `MULTI_PAPER` | yes(6->5) | 0.4307 | 0.0000 | -0.4307 | 5 | Compare the return on equity (ROE) performance of Goldman Sachs' Global Banking & Markets segment with... |
| `vidore_vidore_v3_pharmaceuticals_79` | 1 | `GLOBAL` | yes(6->5) | 0.7958 | 0.3812 | -0.4146 | 5 | Are all juvenile animal toxicity studies submitted to the FDA required to comply with SEND standards? |
| `vidore_vidore_v3_computer_science_149` | 1 | `MULTI_PAPER` | yes(4->4) | 0.9439 | 0.5414 | -0.4025 | 4 | Compare the centralized client-server structure of Web 2.0 with the decentralized, peer-to-peer framew... |
| `vidore_vidore_v3_pharmaceuticals_60` | 1 | `MULTI_PAPER` | yes(4->4) | 0.4706 | 0.0851 | -0.3855 | 4 | international exhaustion vs. national exhaustion in pharmaceutical affordability |
| `vidore_vidore_v3_computer_science_106` | 1 | `MULTI_PAPER` | yes(5->5) | 0.7323 | 0.3508 | -0.3815 | 4 | What is the difference between XML and relational data in terms of data modeling? |
| `vidore_vidore_v3_computer_science_79` | 1 | `MULTI_PAPER` | yes(4->4) | 0.9709 | 0.5912 | -0.3797 | 4 | What are the key differences between low-level and high-level programming languages regarding hardware... |
| `vidore_vidore_v3_computer_science_92` | 1 | `MULTI_PAPER` | yes(5->4) | 0.6053 | 0.2372 | -0.3681 | 4 | Compare the technical characteristics of SRAM and DRAM in terms of data access speed, manufacturing co... |
| `vidore_vidore_v3_computer_science_1197` | 1 | `GLOBAL` | yes(7->5) | 0.7767 | 0.4097 | -0.3670 | 4 | List all the required prerequisite versions of technologies and tools used to build a Todo application... |
| `vidore_vidore_v3_computer_science_1188` | 1 | `MULTI_PAPER` | yes(5->5) | 0.6370 | 0.2749 | -0.3621 | 4 | Explain the primary benefit of a breadth-first search over a depth-first search, and analyze the worst... |
| `vidore_vidore_v3_computer_science_8` | 1 | `MULTI_PAPER` | yes(5->4) | 0.4538 | 0.0979 | -0.3559 | 4 | How do binary search trees and binary heaps differ in their structure, ordering properties, and use ca... |
| `vidore_vidore_v3_computer_science_17` | 1 | `MULTI_PAPER` | yes(5->4) | 0.8712 | 0.5294 | -0.3418 | 4 | How do solid-state drives and hard disk drives differ in terms of mechanical components and data acces... |
| `vidore_vidore_v3_computer_science_22` | 1 | `MULTI_PAPER` | yes(5->4) | 0.3380 | 0.0000 | -0.3380 | 4 | How do relational databases and NoSQL databases differ in their approaches to data normalization and s... |
| `vidore_vidore_v3_computer_science_183` | 1 | `MULTI_PAPER` | yes(4->4) | 0.7403 | 0.4197 | -0.3206 | 4 | How does software engineering differ from theoretical computer science? |
| `vidore_vidore_v3_computer_science_1` | 1 | `MULTI_PAPER` | yes(5->4) | 1.0000 | 0.6805 | -0.3195 | 4 | What are the key differences between the Waterfall and V-model software development life cycle approac... |
| `vidore_vidore_v3_computer_science_126` | 1 | `MULTI_PAPER` | yes(5->4) | 0.3195 | 0.0000 | -0.3195 | 4 | How do binary search trees and binary heaps differ in structure and application, and how do graphs com... |
| `vidore_vidore_v3_pharmaceuticals_129` | 1 | `MULTI_PAPER` | yes(4->4) | 0.3155 | 0.0000 | -0.3155 | 4 | Contrast the mandatory submission timelines for cardiovascular safety pharmacology studies and develop... |
| `vidore_vidore_v3_computer_science_29` | 1 | `MULTI_PAPER` | yes(5->4) | 0.7654 | 0.4693 | -0.2961 | 4 | Explain the fundamental differences between schema-on-write and schema-on-read approaches in data mana... |
| `vidore_vidore_v3_hr_55` | 1 | `MULTI_PAPER` | yes(6->4) | 0.8319 | 0.5414 | -0.2905 | 4 | comparison of employment rates among older workers across EU member states |
| `vidore_vidore_v3_pharmaceuticals_72` | 1 | `MULTI_PAPER` | yes(4->4) | 0.2904 | 0.0000 | -0.2904 | 4 | How do patent linkage and data exclusivity differ in their impact on generic drug approval and access... |
| `vidore_vidore_v3_computer_science_6` | 1 | `MULTI_PAPER` | yes(5->4) | 0.7094 | 0.4409 | -0.2685 | 4 | Extract the main difference between compilers and interpreters regarding execution speed and memory us... |
| `vidore_vidore_v3_computer_science_5` | 1 | `MULTI_PAPER` | yes(5->4) | 0.8772 | 0.6131 | -0.2641 | 4 | Compare the data storage methodologies of traditional data warehouses and modern data lakes, focusing... |
| `vidore_vidore_v3_computer_science_140` | 1 | `MULTI_PAPER` | yes(6->4) | 0.7227 | 0.4704 | -0.2523 | 4 | How do "extensibility" and "flexibility" differ in a software system? |
| `vidore_vidore_v3_computer_science_2` | 1 | `MULTI_PAPER` | yes(5->4) | 0.6309 | 0.3869 | -0.2440 | 4 | two factor authentication vs single factor security mechanisms |
| `vidore_vidore_v3_computer_science_23` | 1 | `MULTI_PAPER` | yes(5->4) | 0.7277 | 0.4884 | -0.2393 | 2 | Compare relational and nonrelational databases in terms of their data modeling approaches. |
| `vidore_vidore_v3_hr_40` | 1 | `MULTI_PAPER` | yes(5->4) | 0.6714 | 0.4693 | -0.2021 | 4 | How does Luxembourg's employee compensation compare to wage growth trends in Eastern European countrie... |
| `vidore_vidore_v3_computer_science_28` | 1 | `MULTI_PAPER` | yes(5->4) | 0.6714 | 0.4693 | -0.2021 | 3 | Explain the differences between lexical analysis and semantic analysis in compiler design, including s... |
| `vidore_vidore_v3_pharmaceuticals_118` | 1 | `MULTI_PAPER` | yes(5->4) | 0.7751 | 0.5842 | -0.1909 | 3 | Describe the main similarities and differences between the Oviedo Convention and the WHO governance fr... |
| `vidore_vidore_v3_computer_science_93` | 1 | `GLOBAL` | yes(6->4) | 0.2904 | 0.1208 | -0.1696 | 4 | List all types of NoSQL databases mentioned and describe their primary use cases. Include details abou... |
| `vidore_vidore_v3_hr_187` | 1 | `MULTI_PAPER` | yes(8->5) | 0.5585 | 0.3904 | -0.1681 | 4 | 2022 EU Corporate profits vs. labor share |
| `vidore_vidore_v3_computer_science_30` | 1 | `MULTI_PAPER` | yes(5->4) | 1.0000 | 0.8503 | -0.1497 | 4 | Compare the primary functions of the Query Processor and Storage Manager components in Database Manage... |
| `vidore_vidore_v3_computer_science_196` | 1 | `MULTI_PAPER` | yes(5->4) | 0.5294 | 0.3904 | -0.1390 | 4 | How do heuristics differ from process patterns? |
| `vidore_vidore_v3_physics_568` | 1 | `MULTI_PAPER` | yes(5->4) | 0.4153 | 0.2985 | -0.1168 | 4 | Explain how the Pauli exclusion principle and quantum interactions between particles contribute to the... |
| `vidore_vidore_v3_pharmaceuticals_135` | 1 | `MULTI_PAPER` | yes(6->6) | 0.2961 | 0.1815 | -0.1146 | 5 | Contrast proper and improper file naming conventions in SEND study submissions as outlined by FDA requ... |
| `vidore_vidore_v3_pharmaceuticals_144` | 1 | `MULTI_PAPER` | yes(5->4) | 0.5000 | 0.3869 | -0.1131 | 4 | Contrast the submission criteria for a complete ts.xpt file and a minimal ts.xpt file in FDA electroni... |
| `vidore_vidore_v3_finance_en_259` | 1 | `MULTI_PAPER` | yes(8->6) | 0.3508 | 0.2529 | -0.0979 | 5 | Analyze the difference between the roles of the fund's investment manager and independent auditors in... |
| `vidore_vidore_v3_computer_science_72` | 1 | `MULTI_PAPER` | yes(5->3) | 1.0000 | 0.9197 | -0.0803 | 2 | How do relational databases and NoSQL systems differ in their approach to maintaining data consistency... |
| `vidore_vidore_v3_computer_science_135` | 1 | `GLOBAL` | yes(2->2) | 0.8772 | 0.8066 | -0.0706 | 2 | What are all of the kinds of object files that relate to the executable and linkable module format? |
| `vidore_vidore_v3_computer_science_3` | 1 | `MULTI_PAPER` | yes(4->4) | 0.7039 | 0.6508 | -0.0531 | 4 | What are the key distinctions between high-level design and detail-level design in software engineerin... |
| `vidore_vidore_v3_hr_138` | 1 | `MULTI_PAPER` | yes(6->4) | 0.4123 | 0.3812 | -0.0311 | 4 | digital competencies employment training differences between older and younger workers EU |
| `vidore_vidore_v3_physics_366` | 1 | `MULTI_PAPER` | yes(5->5) | 0.0948 | 0.0851 | -0.0097 | 4 | Analyze the differences between the forces ensuring the cohesion of molecules and those responsible fo... |

### 6C. Full 369-Row Compact Dev Telemetry Appendix (CSV, DEV ONLY)

```csv
id,benchmark,subset,unans,m1_mode,m1_r8,main_r8,m1_ndcg10,main_ndcg10,top1_conf,triage,embed_ms,sqlite_ms,rerank_ms,total_ms
mmlb_2310.05634v2_0,mmlongbench_doc,Academic paper,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0096,retrieve,8.3,651.3,533.0,1209.3
mmlb_2310.05634v2_1,mmlongbench_doc,Academic paper,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0003,rank,8.7,515.6,574.1,1112.1
mmlb_2310.05634v2_2,mmlongbench_doc,Academic paper,0,,1,1,0.6131,0.6131,0.5974,,10.3,494.3,639.4,1158.6
mmlb_2310.05634v2_3,mmlongbench_doc,Academic paper,0,,1,1,0.6309,0.6309,0.9582,,8.4,344.7,665.0,1032.3
mmlb_2310.05634v2_4,mmlongbench_doc,Academic paper,0,,1,1,0.3869,0.3869,0.8689,,8.4,759.9,416.2,1199.8
mmlb_2310.05634v2_5,mmlongbench_doc,Academic paper,0,,1,1,0.6131,0.6131,0.9904,,10.3,585.4,485.7,1089.7
mmlb_2310.05634v2_6,mmlongbench_doc,Academic paper,1,,0,0,0.0000,0.0000,0.9279,,13.4,591.8,447.9,1060.6
mmlb_bigdatatrends-120723191058-phpapp02_95_0,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0003,parse,8.3,378.4,572.0,974.9
mmlb_bigdatatrends-120723191058-phpapp02_95_1,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0070,parse,25.1,1288.3,514.6,1844.6
mmlb_bigdatatrends-120723191058-phpapp02_95_2,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0002,parse,9.3,545.3,576.8,1147.4
mmlb_bigdatatrends-120723191058-phpapp02_95_3,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0017,parse,8.7,1070.7,868.3,1971.7
mmlb_bigdatatrends-120723191058-phpapp02_95_4,mmlongbench_doc,Tutorial/Workshop,0,LOCAL,0,0,0.0000,0.0000,0.6676,parse,14.7,1336.8,508.9,1871.9
mmlb_bigdatatrends-120723191058-phpapp02_95_5,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0104,parse,12.0,756.0,690.6,1484.9
mmlb_bigdatatrends-120723191058-phpapp02_95_6,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0006,parse,10.2,572.3,628.3,1239.3
mmlb_bigdatatrends-120723191058-phpapp02_95_7,mmlongbench_doc,Tutorial/Workshop,1,,0,0,0.0000,0.0000,0.0148,,10.5,402.7,863.9,1326.7
mmlb_bigdatatrends-120723191058-phpapp02_95_8,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0015,parse,17.5,780.0,729.4,1596.6
mmlb_efd88e41c5f2606c57929cac6c1c0605_0,mmlongbench_doc,Research report / Introduction,0,,1,1,0.6309,0.6309,0.2774,,9.5,819.5,434.5,1285.0
mmlb_efd88e41c5f2606c57929cac6c1c0605_1,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0007,,10.7,920.9,668.2,1627.6
mmlb_efd88e41c5f2606c57929cac6c1c0605_2,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.3333,0.3333,0.9508,rank,12.5,432.8,648.4,1121.6
mmlb_efd88e41c5f2606c57929cac6c1c0605_3,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.6250,retrieve,13.0,539.8,730.3,1311.9
mmlb_efd88e41c5f2606c57929cac6c1c0605_4,mmlongbench_doc,Research report / Introduction,0,,1,1,1.0000,1.0000,0.9639,,15.5,751.7,449.2,1247.1
mmlb_efd88e41c5f2606c57929cac6c1c0605_5,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0155,rank,13.7,931.1,642.3,1618.6
mmlb_efd88e41c5f2606c57929cac6c1c0605_6,mmlongbench_doc,Research report / Introduction,0,,1,1,0.6131,0.6131,0.7143,,21.2,891.4,676.2,1616.4
mmlb_efis-140411041451-phpapp01_95_0,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0001,parse,7.3,488.7,407.8,916.8
mmlb_efis-140411041451-phpapp01_95_1,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0000,parse,9.7,408.0,463.6,918.8
mmlb_efis-140411041451-phpapp01_95_2,mmlongbench_doc,Tutorial/Workshop,1,,0,0,0.0000,0.0000,0.0000,,7.4,514.2,400.8,938.6
mmlb_efis-140411041451-phpapp01_95_3,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0275,parse,8.2,512.8,413.1,948.9
mmlb_efis-140411041451-phpapp01_95_4,mmlongbench_doc,Tutorial/Workshop,0,LOCAL,0,0,0.0000,0.0000,0.0001,parse,7.7,631.6,480.2,1127.1
mmlb_efis-140411041451-phpapp01_95_5,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0007,parse,8.3,627.5,558.4,1211.4
mmlb_efis-140411041451-phpapp01_95_6,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0046,parse,8.0,475.9,505.5,1003.4
mmlb_efis-140411041451-phpapp01_95_7,mmlongbench_doc,Tutorial/Workshop,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0002,parse,9.0,317.2,389.0,727.9
mmlb_efis-140411041451-phpapp01_95_8,mmlongbench_doc,Tutorial/Workshop,0,LOCAL,0,0,0.0000,0.0000,0.0903,parse,7.5,250.8,625.9,891.4
mmlb_efis-140411041451-phpapp01_95_9,mmlongbench_doc,Tutorial/Workshop,1,,0,0,0.0000,0.0000,0.0866,,9.2,280.9,562.0,866.8
mmlb_f86d073b0d735ac873a65d906ba82758_0,mmlongbench_doc,Financial report,0,,1,1,1.0000,1.0000,0.6244,,13.8,677.3,710.9,1475.8
mmlb_f86d073b0d735ac873a65d906ba82758_1,mmlongbench_doc,Financial report,1,,0,0,0.0000,0.0000,0.6759,,14.2,727.1,724.8,1528.8
mmlb_f86d073b0d735ac873a65d906ba82758_2,mmlongbench_doc,Financial report,0,,1,1,1.0000,1.0000,0.3289,,14.4,561.5,591.5,1234.9
mmlb_f86d073b0d735ac873a65d906ba82758_3,mmlongbench_doc,Financial report,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0157,parse,17.0,859.5,587.1,1488.6
mmlb_f86d073b0d735ac873a65d906ba82758_4,mmlongbench_doc,Financial report,0,,1,1,1.0000,1.0000,0.9999,,36.4,1836.1,926.3,2820.8
mmlb_f86d073b0d735ac873a65d906ba82758_5,mmlongbench_doc,Financial report,1,,0,0,0.0000,0.0000,0.9976,,42.5,1999.2,957.6,3025.4
mmlb_f86d073b0d735ac873a65d906ba82758_6,mmlongbench_doc,Financial report,0,,1,1,0.9197,0.9197,0.3942,,20.0,1265.8,712.4,2024.4
mmlb_f86d073b0d735ac873a65d906ba82758_7,mmlongbench_doc,Financial report,0,,1,1,1.0000,1.0000,0.9975,,17.2,684.1,740.0,1464.6
mmlb_f86d073b0d735ac873a65d906ba82758_8,mmlongbench_doc,Financial report,0,,1,1,1.0000,1.0000,0.8374,,41.8,1677.3,901.5,2644.5
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_0,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0000,parse,7.8,356.3,396.8,775.6
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_1,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0001,,9.6,331.3,584.4,940.5
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_2,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0001,parse,10.2,461.6,524.2,1011.6
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_3,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0010,parse,11.7,297.7,511.0,837.4
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_4,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0004,,11.2,350.3,601.5,979.2
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_5,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0019,parse,8.4,424.2,513.9,960.7
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_6,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.6680,parse,8.5,518.2,424.8,968.6
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_7,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.2738,,9.5,502.4,493.8,1026.2
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_8,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0406,parse,12.7,316.8,681.9,1027.1
mmlb_finalmediafindingspdf-141228031149-conversion-gate02_95_9,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0003,parse,8.7,303.9,560.2,888.7
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_0,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0010,parse,12.4,681.1,732.8,1452.7
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_1,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0042,,12.4,744.5,738.4,1524.4
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_10,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0003,parse,12.7,611.8,753.2,1401.0
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_11,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0001,,11.1,617.0,871.3,1529.0
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_12,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0000,parse,12.3,651.2,621.1,1310.1
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_13,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0012,parse,34.7,1146.6,1057.1,2259.9
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_14,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0002,parse,13.1,438.7,702.1,1175.3
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_15,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0003,,12.0,419.1,678.6,1140.8
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_2,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0002,parse,12.9,639.9,753.4,1432.3
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_3,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0060,,10.8,555.8,646.5,1239.4
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_4,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0001,parse,17.8,572.3,760.0,1374.6
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_5,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0002,parse,29.1,888.7,532.5,1478.7
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_6,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0001,parse,17.6,641.8,914.2,1603.4
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_7,mmlongbench_doc,Research report / Introduction,1,,0,0,0.0000,0.0000,0.0025,,12.2,537.9,735.4,1311.0
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_8,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0000,parse,14.7,696.9,879.7,1614.2
mmlb_germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95_9,mmlongbench_doc,Research report / Introduction,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0000,parse,12.5,886.8,570.3,1491.4
openrag_0df49653-f6e0-4426-ad85-20d615dd22ed,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.7786,,11.4,713.2,590.9,1335.8
openrag_17e1ef95-5525-47d8-a6f9-f7aa0edd3890,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9997,,11.4,915.2,967.8,1905.4
openrag_1b321e47-463a-4bf3-9068-85094bab7ac9,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.3175,,19.4,386.9,823.7,1241.7
openrag_1d585069-a446-47fa-a74d-0387316ea330,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.7422,,11.8,311.9,510.4,842.5
openrag_21e88b71-6415-4e1a-ab48-d265c64a8bcc,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9966,,11.1,418.5,907.5,1345.3
openrag_278bbe85-14b2-439f-9312-002c4303d573,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9996,,31.6,1636.9,1198.5,3069.0
openrag_2ee6a216-280b-4656-bb84-30d396f88479,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9955,,8.5,314.5,511.0,842.2
openrag_3b25cdbb-73b5-45a3-b051-d7c667bf5c8e,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9845,,13.1,550.6,629.3,1204.8
openrag_45852ce7-70a8-4690-9c53-dfc80728d6f3,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9944,,25.5,988.7,672.4,1756.7
openrag_469f4043-a27d-4803-bac9-6f91d38f279e,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.8953,,12.3,466.0,615.4,1102.0
openrag_51f03838-d49f-4045-935f-daec6b647315,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9996,,7.6,194.8,513.3,723.9
openrag_5cf7fc05-cd3d-4a78-9577-e94e87e66bb0,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.8610,,15.0,387.4,820.0,1262.5
openrag_5f503bf6-5115-4b72-8178-7ef350873d03,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9981,,19.9,1455.8,880.9,2435.1
openrag_73cb4852-25f8-4c14-bad1-28aaf8c9a5a3,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9515,,8.7,453.7,575.1,1053.4
openrag_79309a10-de24-4c93-b417-2ddd8c210597,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9929,,16.8,304.9,550.0,881.1
openrag_7d7befe2-9e09-43e0-a5fd-002e9994732b,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.2427,,28.8,2892.6,1007.0,4059.2
openrag_7fbd729a-5e45-41ce-8c30-7c0b527a32c8,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9962,,10.6,435.8,766.7,1223.2
openrag_916782c6-e000-4e10-abbf-c13008f47cea,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9986,,12.9,373.1,768.7,1165.0
openrag_91f34869-c7d8-4c32-bf6f-963de8dd93da,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9983,,11.7,537.7,698.3,1256.8
openrag_9534f383-8f93-4f82-9b61-2534c7630d17,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.3466,,8.9,479.7,371.8,899.5
openrag_95fd2cd1-0ef8-4df6-8ab8-4d87a23dcc91,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9996,,9.9,337.7,441.5,796.1
openrag_a5c84b9f-58c8-45ec-b2a8-1d9c5cab4876,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9690,,17.0,400.5,580.3,1011.5
openrag_ab55b783-48a0-41a8-a6f6-681f793eed98,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.6647,,9.7,426.6,698.1,1150.5
openrag_c3c208e8-2e35-4a0c-b2bc-d3041a7df3ab,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9986,,8.3,590.5,549.0,1161.2
openrag_c4158866-ec2b-4948-b5e0-d577f237cc2f,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.8696,,11.2,503.2,783.6,1324.4
openrag_c83d5b4d-4547-4b4c-a5e9-a86a008c8254,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9969,,9.4,201.2,601.8,820.9
openrag_cc184120-0607-4726-b3c1-a840a2d98dd3,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9840,,46.4,842.8,1269.6,2232.7
openrag_ce57a98b-665c-49a1-9bd7-c61914b9da43,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9377,,22.8,2829.0,948.4,3936.9
openrag_cf30b8e4-3302-44e4-be82-f74bac919358,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9458,,12.9,1235.9,520.6,1793.7
openrag_e34c08b7-40b7-4814-b6d7-cad4c5b0cca6,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9962,,26.5,1116.8,913.8,2159.9
openrag_f21d1f36-54f0-4bc3-8b82-61518dd75110,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.8098,,13.9,477.0,708.0,1209.5
openrag_fef2aa60-1684-4f4e-8758-89b857b5d088,openragbench,arxiv,0,,1,1,0.0000,0.0000,0.9963,,9.0,365.1,628.8,1018.7
vidore_vidore_v3_computer_science_1,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.6805,1.0000,0.9970,,28.3,4572.2,913.1,5744.0
vidore_vidore_v3_computer_science_10,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6131,0.6131,0.6625,,16.5,1169.3,660.2,1868.7
vidore_vidore_v3_computer_science_101,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,0,0.0000,0.0000,0.8305,retrieve,19.9,2347.1,696.3,3164.8
vidore_vidore_v3_computer_science_104,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9469,0.9469,0.9781,,8.9,897.5,413.3,1327.5
vidore_vidore_v3_computer_science_105,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9325,0.9325,0.9907,,9.7,544.1,492.9,1060.8
vidore_vidore_v3_computer_science_106,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.3508,0.7323,0.9989,,16.8,2104.3,622.6,2841.4
vidore_vidore_v3_computer_science_107,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7870,0.7870,0.9968,,7.6,647.5,421.1,1082.8
vidore_vidore_v3_computer_science_109,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3301,0.3301,0.0774,,10.2,808.7,357.5,1190.9
vidore_vidore_v3_computer_science_110,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8319,0.8319,0.7852,,9.2,666.5,470.0,1160.6
vidore_vidore_v3_computer_science_113,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3270,0.3270,0.1238,,10.1,683.7,458.3,1160.5
vidore_vidore_v3_computer_science_114,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5638,0.5638,0.9634,,8.7,578.3,360.3,962.8
vidore_vidore_v3_computer_science_115,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7767,0.7767,0.9998,,8.8,770.2,565.0,1351.4
vidore_vidore_v3_computer_science_117,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6992,0.6992,0.9720,,10.5,740.1,349.4,1107.2
vidore_vidore_v3_computer_science_1186,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6548,0.6548,0.8792,,30.7,1174.7,523.3,1735.5
vidore_vidore_v3_computer_science_1187,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6992,0.6992,0.9903,,25.6,1321.7,539.3,1894.1
vidore_vidore_v3_computer_science_1188,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.2749,0.6370,0.9349,,31.3,1848.9,936.6,2916.3
vidore_vidore_v3_computer_science_1189,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9448,,34.9,1286.9,632.2,1971.6
vidore_vidore_v3_computer_science_1192,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7273,0.7273,0.9962,,29.1,1540.3,570.8,2148.7
vidore_vidore_v3_computer_science_1193,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9943,,20.2,1084.5,444.8,1556.9
vidore_vidore_v3_computer_science_1196,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5944,0.5944,0.9691,,32.7,1419.8,739.8,2200.6
vidore_vidore_v3_computer_science_1197,vidore_v3,vidore_v3_computer_science,0,GLOBAL,1,1,0.4097,0.7767,0.9753,,23.5,2496.8,848.8,3495.9
vidore_vidore_v3_computer_science_1198,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7877,0.7877,0.9957,,8.9,917.7,352.0,1287.2
vidore_vidore_v3_computer_science_1199,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5714,0.5714,0.9494,,29.2,1581.0,752.4,2370.7
vidore_vidore_v3_computer_science_120,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9901,,8.4,736.8,387.1,1140.3
vidore_vidore_v3_computer_science_121,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9675,0.9675,0.9985,,8.4,578.3,456.1,1058.5
vidore_vidore_v3_computer_science_123,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5587,0.5587,0.9231,,7.6,777.0,323.9,1115.6
vidore_vidore_v3_computer_science_124,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6372,0.6372,0.9974,,7.9,715.4,443.9,1174.3
vidore_vidore_v3_computer_science_125,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9943,,8.7,331.8,558.8,913.6
vidore_vidore_v3_computer_science_126,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,1,0.0000,0.3195,0.9934,rank,33.9,2287.1,796.8,3275.2
vidore_vidore_v3_computer_science_127,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8379,0.8379,0.9958,,10.7,845.7,448.5,1311.5
vidore_vidore_v3_computer_science_13,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8304,0.8304,0.9971,,12.0,1429.9,441.3,1895.1
vidore_vidore_v3_computer_science_130,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7087,0.7087,0.8361,,7.9,657.6,520.5,1201.1
vidore_vidore_v3_computer_science_131,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9999,,16.2,703.2,400.5,1127.5
vidore_vidore_v3_computer_science_132,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6309,0.6309,0.9309,,11.1,489.9,444.8,955.1
vidore_vidore_v3_computer_science_133,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3086,0.3086,0.9980,,11.6,821.8,431.1,1275.2
vidore_vidore_v3_computer_science_135,vidore_v3,vidore_v3_computer_science,0,GLOBAL,1,1,0.8066,0.8772,0.9998,,8.4,1637.9,758.7,2503.6
vidore_vidore_v3_computer_science_136,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4483,0.4483,0.9977,,9.3,790.6,543.1,1349.5
vidore_vidore_v3_computer_science_137,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7870,0.7870,0.9967,,8.2,682.8,357.6,1056.2
vidore_vidore_v3_computer_science_138,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3904,0.3904,0.8060,,9.2,593.0,494.4,1104.9
vidore_vidore_v3_computer_science_139,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9943,,19.6,2138.5,821.0,3053.3
vidore_vidore_v3_computer_science_14,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6934,0.6934,0.3762,,16.6,1141.4,645.4,1814.0
vidore_vidore_v3_computer_science_140,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.4704,0.7227,0.8537,,17.3,2438.8,831.9,3399.7
vidore_vidore_v3_computer_science_141,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6309,0.6309,0.6323,,9.8,554.7,362.0,943.5
vidore_vidore_v3_computer_science_142,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9997,,8.4,804.2,427.4,1247.0
vidore_vidore_v3_computer_science_143,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6369,0.6369,1.0000,,29.3,936.9,475.1,1449.6
vidore_vidore_v3_computer_science_144,vidore_v3,vidore_v3_computer_science,0,,1,1,0.1391,0.1391,0.1900,,9.2,600.5,390.9,1027.2
vidore_vidore_v3_computer_science_145,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6131,0.6131,0.9903,,17.0,767.3,470.2,1271.7
vidore_vidore_v3_computer_science_146,vidore_v3,vidore_v3_computer_science,0,,1,1,0.1461,0.1461,0.9946,,16.0,1128.4,505.9,1658.9
vidore_vidore_v3_computer_science_147,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9987,,19.6,1990.4,803.2,2950.1
vidore_vidore_v3_computer_science_149,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.5414,0.9439,0.9912,,46.6,1966.3,729.2,2884.2
vidore_vidore_v3_computer_science_150,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6982,0.6982,0.8660,,9.5,810.3,368.9,1195.9
vidore_vidore_v3_computer_science_151,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.8998,,7.3,525.5,350.9,900.8
vidore_vidore_v3_computer_science_153,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9675,0.9675,0.9998,,8.1,865.0,473.0,1356.6
vidore_vidore_v3_computer_science_154,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3333,0.3333,0.9745,,9.9,640.0,369.5,1028.0
vidore_vidore_v3_computer_science_156,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9197,0.9197,0.9358,,9.1,562.3,398.7,988.0
vidore_vidore_v3_computer_science_157,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7039,0.7039,0.5360,,8.4,782.1,389.8,1194.5
vidore_vidore_v3_computer_science_159,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9084,0.9084,0.7640,,8.3,788.5,396.3,1200.8
vidore_vidore_v3_computer_science_160,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7157,0.7157,0.9657,,7.9,823.3,401.1,1238.7
vidore_vidore_v3_computer_science_162,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6309,0.6309,0.0034,,8.8,609.7,528.7,1162.9
vidore_vidore_v3_computer_science_163,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8829,0.8829,0.9980,,7.2,591.1,427.5,1050.4
vidore_vidore_v3_computer_science_165,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9986,,30.4,1619.6,782.1,2553.7
vidore_vidore_v3_computer_science_168,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6367,0.6367,0.9976,,8.3,780.0,329.6,1123.7
vidore_vidore_v3_computer_science_17,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.5294,0.8712,0.9714,,28.4,4088.5,1137.9,5504.4
vidore_vidore_v3_computer_science_170,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9879,,11.8,549.1,536.3,1110.6
vidore_vidore_v3_computer_science_172,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.8309,,7.7,634.2,359.2,1007.1
vidore_vidore_v3_computer_science_174,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9931,0.9931,0.9902,,9.1,679.2,445.9,1141.6
vidore_vidore_v3_computer_science_177,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,1,0.0000,0.4522,0.0165,rank,21.8,1613.9,779.1,2539.6
vidore_vidore_v3_computer_science_178,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8772,0.8772,0.0174,,7.6,476.4,418.7,916.8
vidore_vidore_v3_computer_science_179,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5801,0.5801,0.7807,,8.3,737.9,480.1,1234.0
vidore_vidore_v3_computer_science_18,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3333,0.3333,0.9580,,18.2,1340.2,593.3,1965.5
vidore_vidore_v3_computer_science_180,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9060,0.9060,0.9935,,10.1,664.0,391.0,1075.1
vidore_vidore_v3_computer_science_182,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9866,,7.1,706.0,404.6,1124.7
vidore_vidore_v3_computer_science_183,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.4197,0.7403,0.9995,,19.2,2095.7,665.6,2860.5
vidore_vidore_v3_computer_science_184,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9998,,9.2,563.1,467.7,1054.8
vidore_vidore_v3_computer_science_185,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,0,0.0000,0.0000,0.6412,rank,8.7,569.3,455.1,1046.4
vidore_vidore_v3_computer_science_186,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9930,retrieve,8.4,510.3,630.6,1164.4
vidore_vidore_v3_computer_science_187,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8580,0.8580,0.9987,,8.1,734.9,433.4,1183.8
vidore_vidore_v3_computer_science_188,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4690,0.4690,0.9681,,8.6,838.5,405.6,1259.5
vidore_vidore_v3_computer_science_19,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5716,0.5716,0.1423,,14.1,1135.8,575.3,1736.4
vidore_vidore_v3_computer_science_190,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.1652,,11.3,450.3,581.4,1058.8
vidore_vidore_v3_computer_science_194,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4776,0.4776,0.1059,,9.4,501.8,462.0,988.8
vidore_vidore_v3_computer_science_196,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.3904,0.5294,0.9845,,18.7,1668.4,564.9,2328.4
vidore_vidore_v3_computer_science_2,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.3869,0.6309,0.9984,,25.9,2855.7,1263.7,4325.6
vidore_vidore_v3_computer_science_21,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3327,0.3327,0.1399,,11.4,1513.6,474.5,2009.7
vidore_vidore_v3_computer_science_22,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,1,0.0000,0.3380,0.9408,rank,25.1,4068.7,1120.8,5376.3
vidore_vidore_v3_computer_science_23,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.4884,0.7277,0.9879,,24.9,4209.6,851.1,5213.2
vidore_vidore_v3_computer_science_28,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.4693,0.6714,0.8678,,43.2,3885.3,1071.5,5184.2
vidore_vidore_v3_computer_science_29,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.4693,0.7654,0.3702,,32.9,4134.5,1154.0,5551.5
vidore_vidore_v3_computer_science_3,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.6508,0.7039,0.9949,,41.5,4677.9,1006.0,5930.4
vidore_vidore_v3_computer_science_30,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.8503,1.0000,0.7960,,81.4,4272.1,1453.0,6089.0
vidore_vidore_v3_computer_science_32,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9934,,11.0,720.2,533.4,1348.5
vidore_vidore_v3_computer_science_34,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9783,0.9783,0.9882,,12.9,1406.2,431.3,1863.2
vidore_vidore_v3_computer_science_37,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.8682,,24.7,2774.9,959.8,3880.4
vidore_vidore_v3_computer_science_38,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5585,0.5585,0.9517,,14.2,1266.8,742.5,2040.2
vidore_vidore_v3_computer_science_4,vidore_v3,vidore_v3_computer_science,0,,1,1,0.2749,0.2749,0.8301,,42.9,2932.8,620.4,3610.4
vidore_vidore_v3_computer_science_45,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5000,0.5000,0.9538,,13.1,1598.9,659.5,2282.9
vidore_vidore_v3_computer_science_46,vidore_v3,vidore_v3_computer_science,0,,1,0,0.3869,0.0000,0.4946,,165.3,4360.4,1303.5,6058.8
vidore_vidore_v3_computer_science_47,vidore_v3,vidore_v3_computer_science,0,,1,1,0.8772,0.8772,0.9402,,11.7,1213.5,698.2,1956.9
vidore_vidore_v3_computer_science_5,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.6131,0.8772,0.9591,,29.5,3967.2,1195.6,5425.5
vidore_vidore_v3_computer_science_50,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7538,0.7538,0.9454,,13.9,1892.1,577.2,2500.3
vidore_vidore_v3_computer_science_51,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3341,0.3341,0.9939,,54.2,3035.3,706.5,3809.6
vidore_vidore_v3_computer_science_55,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5735,0.5735,0.9454,,13.4,1621.4,496.3,2148.4
vidore_vidore_v3_computer_science_56,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9829,0.9829,0.9680,,13.1,1372.5,562.7,1963.7
vidore_vidore_v3_computer_science_58,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6131,0.6131,0.9890,,28.9,2593.8,902.2,3732.6
vidore_vidore_v3_computer_science_59,vidore_v3,vidore_v3_computer_science,0,,1,1,0.2350,0.2350,0.3611,,10.5,1555.8,505.1,2083.5
vidore_vidore_v3_computer_science_6,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.4409,0.7094,0.8820,,26.8,3940.0,788.2,4990.2
vidore_vidore_v3_computer_science_61,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5730,0.5730,0.4882,,47.8,3384.5,650.8,4101.0
vidore_vidore_v3_computer_science_64,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9364,,26.5,4800.0,1000.4,6057.3
vidore_vidore_v3_computer_science_65,vidore_v3,vidore_v3_computer_science,0,,1,1,0.2684,0.2684,0.9431,,55.0,3064.5,608.6,3740.7
vidore_vidore_v3_computer_science_66,vidore_v3,vidore_v3_computer_science,0,,1,1,0.6096,0.6096,0.9931,,12.1,1442.3,519.8,1988.0
vidore_vidore_v3_computer_science_7,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4690,0.4690,0.9083,,45.0,2962.8,639.7,3659.9
vidore_vidore_v3_computer_science_72,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.9197,1.0000,0.5455,,35.8,5128.4,1135.7,6455.0
vidore_vidore_v3_computer_science_73,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5307,0.5307,0.9437,,12.4,1077.0,524.6,1693.0
vidore_vidore_v3_computer_science_74,vidore_v3,vidore_v3_computer_science,0,,1,1,0.3911,0.3911,0.9812,,13.0,1230.9,532.3,1788.5
vidore_vidore_v3_computer_science_75,vidore_v3,vidore_v3_computer_science,0,LOCAL,0,0,0.0636,0.0636,0.3072,rank,11.2,1444.6,503.7,1970.5
vidore_vidore_v3_computer_science_77,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,0,0,0.0000,0.0000,0.8307,retrieve,30.7,4706.5,1114.6,6018.5
vidore_vidore_v3_computer_science_78,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9537,,33.3,3956.9,1040.2,5302.6
vidore_vidore_v3_computer_science_79,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.5912,0.9709,0.9951,,30.1,4744.8,920.8,5928.9
vidore_vidore_v3_computer_science_8,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.0979,0.4538,0.9843,,57.9,4391.8,1087.4,5816.3
vidore_vidore_v3_computer_science_80,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4884,0.4884,0.9548,,36.0,2561.6,712.2,3324.5
vidore_vidore_v3_computer_science_81,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.9501,,12.2,1094.3,502.3,1629.0
vidore_vidore_v3_computer_science_82,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5706,0.5706,0.9855,,25.3,1868.8,536.1,2480.3
vidore_vidore_v3_computer_science_85,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5274,0.5274,0.0290,,14.3,1202.3,678.6,1922.0
vidore_vidore_v3_computer_science_88,vidore_v3,vidore_v3_computer_science,0,,1,1,1.0000,1.0000,0.7504,,26.3,4458.0,1222.6,5867.4
vidore_vidore_v3_computer_science_89,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4415,0.4415,0.6404,,11.9,1538.3,473.8,2042.4
vidore_vidore_v3_computer_science_90,vidore_v3,vidore_v3_computer_science,0,,1,1,0.5751,0.5751,0.7470,,16.3,1484.2,607.0,2118.5
vidore_vidore_v3_computer_science_92,vidore_v3,vidore_v3_computer_science,0,MULTI_PAPER,1,1,0.2372,0.6053,0.9221,,24.9,3241.5,1221.8,4710.9
vidore_vidore_v3_computer_science_93,vidore_v3,vidore_v3_computer_science,0,GLOBAL,1,1,0.1208,0.2904,0.7036,,36.5,4763.4,1270.4,6264.5
vidore_vidore_v3_computer_science_94,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9060,0.9060,0.3532,,11.7,1348.2,518.9,1890.6
vidore_vidore_v3_computer_science_95,vidore_v3,vidore_v3_computer_science,0,,1,1,0.7223,0.7223,0.9877,,53.3,2800.9,864.7,3733.1
vidore_vidore_v3_computer_science_97,vidore_v3,vidore_v3_computer_science,0,,1,1,0.9060,0.9060,0.9513,,11.2,1418.8,487.3,1931.0
vidore_vidore_v3_computer_science_98,vidore_v3,vidore_v3_computer_science,0,,1,1,0.4846,0.4846,0.6630,,14.8,902.5,465.1,1401.3
vidore_vidore_v3_finance_en_110,vidore_v3,vidore_v3_finance_en,0,,1,1,1.0000,1.0000,0.9873,,19.3,605.4,672.1,1313.5
vidore_vidore_v3_finance_en_125,vidore_v3,vidore_v3_finance_en,0,,1,1,0.2985,0.2985,0.9975,,11.7,1212.5,616.5,1870.6
vidore_vidore_v3_finance_en_133,vidore_v3,vidore_v3_finance_en,0,,1,1,1.0000,1.0000,0.9855,,15.6,717.3,656.6,1420.1
vidore_vidore_v3_finance_en_14,vidore_v3,vidore_v3_finance_en,0,,1,1,0.3904,0.3904,0.9249,,15.2,753.0,711.5,1495.5
vidore_vidore_v3_finance_en_148,vidore_v3,vidore_v3_finance_en,0,,1,1,0.8066,0.8066,0.9960,,15.9,1287.4,552.3,1869.4
vidore_vidore_v3_finance_en_157,vidore_v3,vidore_v3_finance_en,0,,1,1,0.4743,0.4743,0.9999,,10.6,814.6,598.9,1444.7
vidore_vidore_v3_finance_en_160,vidore_v3,vidore_v3_finance_en,0,LOCAL,0,0,0.0000,0.0000,0.0006,retrieve,11.0,436.3,615.8,1074.9
vidore_vidore_v3_finance_en_162,vidore_v3,vidore_v3_finance_en,0,,1,1,0.3026,0.3026,0.9971,,13.7,752.8,757.7,1537.6
vidore_vidore_v3_finance_en_1756,vidore_v3,vidore_v3_finance_en,0,,1,1,0.6367,0.6367,0.9790,,53.5,2424.0,872.9,3378.9
vidore_vidore_v3_finance_en_184,vidore_v3,vidore_v3_finance_en,0,,1,1,0.5681,0.5681,0.9978,,12.4,671.8,604.9,1311.9
vidore_vidore_v3_finance_en_188,vidore_v3,vidore_v3_finance_en,0,,1,1,0.6131,0.6131,0.9989,,14.7,501.9,624.2,1156.1
vidore_vidore_v3_finance_en_196,vidore_v3,vidore_v3_finance_en,0,,1,1,0.6131,0.6131,0.9994,,12.1,352.0,920.2,1308.2
vidore_vidore_v3_finance_en_197,vidore_v3,vidore_v3_finance_en,0,LOCAL,0,0,0.0000,0.0000,0.0445,retrieve,11.0,810.8,553.9,1390.7
vidore_vidore_v3_finance_en_200,vidore_v3,vidore_v3_finance_en,0,,1,0,0.6131,0.0000,0.9901,,66.5,2616.6,860.4,3703.7
vidore_vidore_v3_finance_en_207,vidore_v3,vidore_v3_finance_en,0,,1,1,1.0000,1.0000,0.9771,,11.0,909.0,784.3,1730.8
vidore_vidore_v3_finance_en_222,vidore_v3,vidore_v3_finance_en,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9720,retrieve,12.2,685.2,655.1,1409.8
vidore_vidore_v3_finance_en_225,vidore_v3,vidore_v3_finance_en,0,GLOBAL,0,0,0.0000,0.0000,0.7680,rank,44.5,3808.8,1025.3,5048.0
vidore_vidore_v3_finance_en_227,vidore_v3,vidore_v3_finance_en,0,,1,1,0.5390,0.5390,0.9995,,12.6,1006.0,509.2,1550.5
vidore_vidore_v3_finance_en_231,vidore_v3,vidore_v3_finance_en,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9875,retrieve,13.3,669.2,830.2,1545.5
vidore_vidore_v3_finance_en_239,vidore_v3,vidore_v3_finance_en,0,,1,1,0.3253,0.3253,0.8412,,26.1,1190.9,561.0,1834.3
vidore_vidore_v3_finance_en_248,vidore_v3,vidore_v3_finance_en,0,,1,1,1.0000,1.0000,0.5844,,12.0,527.0,647.7,1198.0
vidore_vidore_v3_finance_en_250,vidore_v3,vidore_v3_finance_en,0,,1,1,0.6233,0.6233,0.9991,,12.5,413.3,685.1,1123.8
vidore_vidore_v3_finance_en_259,vidore_v3,vidore_v3_finance_en,0,MULTI_PAPER,1,1,0.2529,0.3508,0.9326,,32.8,3234.4,1096.3,4523.7
vidore_vidore_v3_finance_en_261,vidore_v3,vidore_v3_finance_en,0,,1,1,0.6714,0.6714,0.7291,,23.1,3204.1,946.0,4356.2
vidore_vidore_v3_finance_en_271,vidore_v3,vidore_v3_finance_en,0,,1,1,1.0000,1.0000,0.8113,,10.8,557.4,614.0,1192.8
vidore_vidore_v3_finance_en_272,vidore_v3,vidore_v3_finance_en,0,,1,1,1.0000,1.0000,0.9993,,10.7,597.2,727.8,1360.9
vidore_vidore_v3_finance_en_282,vidore_v3,vidore_v3_finance_en,0,,1,1,0.5135,0.5135,0.9946,,12.8,743.6,596.9,1377.2
vidore_vidore_v3_finance_en_288,vidore_v3,vidore_v3_finance_en,0,,1,1,0.2201,0.2201,0.9999,,13.1,1222.3,325.8,1589.2
vidore_vidore_v3_finance_en_49,vidore_v3,vidore_v3_finance_en,0,,1,1,0.6309,0.6309,0.9991,,13.2,785.4,598.4,1425.7
vidore_vidore_v3_finance_en_5,vidore_v3,vidore_v3_finance_en,0,LOCAL,0,0,0.0000,0.0000,0.8487,retrieve,12.7,591.4,712.6,1329.2
vidore_vidore_v3_finance_en_62,vidore_v3,vidore_v3_finance_en,0,MULTI_PAPER,0,1,0.0000,0.4307,0.9468,rank,36.0,3560.1,1135.8,4915.1
vidore_vidore_v3_finance_en_65,vidore_v3,vidore_v3_finance_en,0,,1,1,0.2184,0.2184,0.9930,,14.3,599.9,619.9,1258.4
vidore_vidore_v3_finance_en_75,vidore_v3,vidore_v3_finance_en,0,,1,1,0.3869,0.3869,0.8824,,11.7,1002.6,639.9,1684.0
vidore_vidore_v3_hr_114,vidore_v3,vidore_v3_hr,0,,1,1,0.3869,0.3869,0.9943,,13.9,497.8,610.0,1145.2
vidore_vidore_v3_hr_120,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9974,,16.9,667.0,581.4,1287.7
vidore_vidore_v3_hr_132,vidore_v3,vidore_v3_hr,0,,1,1,0.3869,0.3869,0.9842,,11.3,641.7,634.7,1309.9
vidore_vidore_v3_hr_136,vidore_v3,vidore_v3_hr,0,,1,1,0.5803,0.5803,0.9992,,15.5,634.2,643.6,1315.8
vidore_vidore_v3_hr_138,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,1,1,0.3812,0.4123,0.9988,,26.9,2236.4,803.5,3238.8
vidore_vidore_v3_hr_141,vidore_v3,vidore_v3_hr,0,,1,1,0.6508,0.6508,0.9737,,11.7,590.9,680.5,1340.8
vidore_vidore_v3_hr_168,vidore_v3,vidore_v3_hr,0,,1,1,0.3109,0.3109,0.9976,,18.7,687.8,583.0,1321.6
vidore_vidore_v3_hr_1812,vidore_v3,vidore_v3_hr,0,,1,1,0.6309,0.6309,0.9979,,11.3,383.4,589.4,1009.5
vidore_vidore_v3_hr_187,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,1,1,0.3904,0.5585,0.9626,,41.4,1903.4,1069.4,3196.1
vidore_vidore_v3_hr_193,vidore_v3,vidore_v3_hr,0,,1,1,0.6509,0.6509,0.1049,,15.0,614.7,477.3,1129.5
vidore_vidore_v3_hr_196,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9972,,12.8,417.5,625.6,1077.6
vidore_vidore_v3_hr_197,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9871,retrieve,15.2,446.6,654.7,1144.9
vidore_vidore_v3_hr_201,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9999,,9.2,399.4,819.6,1251.5
vidore_vidore_v3_hr_202,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9963,,23.1,1768.9,882.4,2816.1
vidore_vidore_v3_hr_203,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9989,retrieve,43.9,3203.3,1247.3,4695.1
vidore_vidore_v3_hr_205,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9978,retrieve,11.0,608.9,712.4,1365.0
vidore_vidore_v3_hr_209,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9637,,13.6,572.3,584.3,1198.1
vidore_vidore_v3_hr_211,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9589,,13.1,455.7,865.6,1385.3
vidore_vidore_v3_hr_212,vidore_v3,vidore_v3_hr,0,,1,1,0.3869,0.3869,0.9997,,10.7,448.2,472.8,952.1
vidore_vidore_v3_hr_216,vidore_v3,vidore_v3_hr,0,,1,1,0.3066,0.3066,0.9981,,26.6,911.9,793.8,1770.3
vidore_vidore_v3_hr_223,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9934,,8.1,376.9,479.6,879.1
vidore_vidore_v3_hr_233,vidore_v3,vidore_v3_hr,0,,1,1,0.4731,0.4731,0.9978,,10.2,466.7,497.9,990.6
vidore_vidore_v3_hr_241,vidore_v3,vidore_v3_hr,0,,1,1,0.3812,0.3812,0.9993,,20.2,504.2,431.3,992.5
vidore_vidore_v3_hr_254,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9982,,10.3,398.0,562.8,988.7
vidore_vidore_v3_hr_262,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9993,retrieve,43.9,2402.4,943.0,3591.6
vidore_vidore_v3_hr_267,vidore_v3,vidore_v3_hr,0,,1,1,0.6131,0.6131,0.9953,,10.8,358.2,514.6,905.1
vidore_vidore_v3_hr_268,vidore_v3,vidore_v3_hr,0,,1,1,0.5205,0.5205,0.9998,,17.1,497.7,617.7,1152.3
vidore_vidore_v3_hr_276,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9997,,12.5,433.4,583.7,1060.0
vidore_vidore_v3_hr_282,vidore_v3,vidore_v3_hr,0,,1,1,0.4937,0.4937,0.9998,,10.3,373.8,609.9,1015.5
vidore_vidore_v3_hr_283,vidore_v3,vidore_v3_hr,0,,1,1,0.6157,0.6157,0.9978,,24.8,704.1,719.7,1464.0
vidore_vidore_v3_hr_291,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9363,retrieve,66.3,2779.0,1223.3,4324.0
vidore_vidore_v3_hr_292,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9991,,26.0,2841.9,1118.7,4163.5
vidore_vidore_v3_hr_293,vidore_v3,vidore_v3_hr,0,,1,1,0.3562,0.3562,0.9820,,11.1,427.0,604.2,1069.2
vidore_vidore_v3_hr_296,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9912,retrieve,11.2,494.4,772.8,1304.1
vidore_vidore_v3_hr_31,vidore_v3,vidore_v3_hr,0,,1,1,0.3872,0.3872,0.9992,,11.7,439.8,468.1,936.3
vidore_vidore_v3_hr_33,vidore_v3,vidore_v3_hr,0,,1,1,0.7193,0.7193,0.9998,,8.8,456.0,516.0,997.7
vidore_vidore_v3_hr_40,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,1,1,0.4693,0.6714,0.9968,,17.7,1314.1,794.7,2204.1
vidore_vidore_v3_hr_48,vidore_v3,vidore_v3_hr,0,,1,1,0.2895,0.2895,0.9990,,28.7,902.0,541.1,1486.8
vidore_vidore_v3_hr_49,vidore_v3,vidore_v3_hr,0,,1,1,0.3836,0.3836,0.9411,,33.0,977.8,881.0,1915.6
vidore_vidore_v3_hr_5,vidore_v3,vidore_v3_hr,0,,1,1,0.7877,0.7877,0.9885,,9.1,357.2,489.1,868.5
vidore_vidore_v3_hr_51,vidore_v3,vidore_v3_hr,0,,1,1,0.4989,0.4989,0.8725,,45.2,1668.6,946.9,2679.3
vidore_vidore_v3_hr_55,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,1,1,0.5414,0.8319,0.9994,,28.1,2266.0,937.5,3401.8
vidore_vidore_v3_hr_6,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.6584,,11.6,436.2,423.7,886.1
vidore_vidore_v3_hr_64,vidore_v3,vidore_v3_hr,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9957,retrieve,13.5,504.1,559.7,1103.4
vidore_vidore_v3_hr_77,vidore_v3,vidore_v3_hr,0,,1,1,1.0000,1.0000,0.9671,,34.0,2725.6,961.7,3956.7
vidore_vidore_v3_hr_81,vidore_v3,vidore_v3_hr,0,,1,1,0.3291,0.3291,0.9992,,15.5,393.3,517.4,952.6
vidore_vidore_v3_hr_82,vidore_v3,vidore_v3_hr,0,,1,1,0.1744,0.1744,0.9948,,52.2,1781.7,905.7,2769.3
vidore_vidore_v3_hr_84,vidore_v3,vidore_v3_hr,0,,1,1,0.6367,0.6367,0.9991,,41.8,1527.0,696.6,2291.7
vidore_vidore_v3_hr_95,vidore_v3,vidore_v3_hr,0,,1,1,0.4693,0.4693,0.9998,,31.0,2341.3,879.6,3449.8
vidore_vidore_v3_pharmaceuticals_107,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.5000,0.5000,0.8579,,10.1,404.8,416.4,846.2
vidore_vidore_v3_pharmaceuticals_108,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.4693,0.4693,0.9996,,7.0,363.4,349.8,726.4
vidore_vidore_v3_pharmaceuticals_118,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,1,1,0.5842,0.7751,0.6336,,23.6,1718.6,575.0,2445.2
vidore_vidore_v3_pharmaceuticals_121,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.2100,0.2100,0.9587,,29.6,1124.5,509.0,1671.2
vidore_vidore_v3_pharmaceuticals_129,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,0,0,0.0000,0.3155,0.8540,rank,19.2,1198.0,666.6,1978.8
vidore_vidore_v3_pharmaceuticals_135,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,1,1,0.1815,0.2961,0.5331,,24.6,1141.9,507.9,1751.2
vidore_vidore_v3_pharmaceuticals_136,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.7315,0.7315,0.9953,,9.5,525.1,488.7,1030.2
vidore_vidore_v3_pharmaceuticals_143,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.5728,0.5728,0.5146,,30.6,1042.0,476.4,1556.0
vidore_vidore_v3_pharmaceuticals_144,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,1,1,0.3869,0.5000,0.5403,,25.7,1634.4,783.4,2536.9
vidore_vidore_v3_pharmaceuticals_15,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,0,0,0.0000,0.0000,0.8767,rank,8.2,470.4,663.5,1159.6
vidore_vidore_v3_pharmaceuticals_172,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9955,,9.4,399.3,384.9,800.5
vidore_vidore_v3_pharmaceuticals_18,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.6131,0.6131,0.9891,,28.2,809.5,522.8,1379.2
vidore_vidore_v3_pharmaceuticals_183,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.6346,,17.7,1647.6,631.3,2371.4
vidore_vidore_v3_pharmaceuticals_190,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.2811,0.2811,0.1811,,9.3,474.2,401.1,891.3
vidore_vidore_v3_pharmaceuticals_2056,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,1,1,0.5275,1.0000,0.9933,,29.4,1548.1,898.2,2588.8
vidore_vidore_v3_pharmaceuticals_2059,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9958,,12.6,324.9,430.7,774.6
vidore_vidore_v3_pharmaceuticals_210,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9896,,8.2,329.4,557.0,901.6
vidore_vidore_v3_pharmaceuticals_213,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.7039,0.7039,0.9633,,30.3,1057.1,490.6,1596.7
vidore_vidore_v3_pharmaceuticals_221,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,0,0,0.0000,0.0000,0.9792,retrieve,28.3,1009.3,734.7,1787.8
vidore_vidore_v3_pharmaceuticals_223,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.0960,,9.2,388.3,498.6,928.5
vidore_vidore_v3_pharmaceuticals_237,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9956,,10.0,465.2,705.9,1215.4
vidore_vidore_v3_pharmaceuticals_242,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.5000,0.5000,0.8808,,10.0,466.1,405.5,890.9
vidore_vidore_v3_pharmaceuticals_251,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.6131,0.6131,0.9996,,7.6,440.5,426.6,881.1
vidore_vidore_v3_pharmaceuticals_253,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.4307,0.4307,0.9929,,8.1,209.1,657.0,890.0
vidore_vidore_v3_pharmaceuticals_277,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.7129,,9.7,422.9,530.6,970.4
vidore_vidore_v3_pharmaceuticals_278,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9817,,8.2,393.4,549.9,967.3
vidore_vidore_v3_pharmaceuticals_279,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9924,,10.1,406.7,384.6,810.8
vidore_vidore_v3_pharmaceuticals_283,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.7751,0.7751,0.9932,,8.4,412.0,356.3,791.6
vidore_vidore_v3_pharmaceuticals_290,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.7273,0.7273,0.9915,,7.7,356.1,372.1,742.8
vidore_vidore_v3_pharmaceuticals_318,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9980,,8.1,432.8,590.8,1038.2
vidore_vidore_v3_pharmaceuticals_328,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9416,,10.5,497.8,422.7,945.5
vidore_vidore_v3_pharmaceuticals_329,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9776,,9.0,338.6,340.9,701.6
vidore_vidore_v3_pharmaceuticals_331,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9999,,9.8,504.5,300.3,821.0
vidore_vidore_v3_pharmaceuticals_333,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.7039,0.7039,0.9969,,10.9,604.7,441.8,1064.2
vidore_vidore_v3_pharmaceuticals_38,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.6992,0.6992,0.7884,,9.7,521.5,571.9,1109.8
vidore_vidore_v3_pharmaceuticals_4,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.8007,0.8007,0.9981,,10.2,506.4,326.4,850.2
vidore_vidore_v3_pharmaceuticals_43,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.5000,0.5000,0.9430,,9.8,408.8,444.5,870.4
vidore_vidore_v3_pharmaceuticals_5,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.4197,0.4197,0.9862,,7.6,413.7,327.6,755.5
vidore_vidore_v3_pharmaceuticals_50,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.8688,0.8688,0.9977,,10.0,376.8,330.8,725.9
vidore_vidore_v3_pharmaceuticals_60,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,1,1,0.0851,0.4706,0.9922,,17.7,1270.4,799.9,2183.4
vidore_vidore_v3_pharmaceuticals_66,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9711,,26.5,1281.0,674.3,2082.3
vidore_vidore_v3_pharmaceuticals_72,vidore_v3,vidore_v3_pharmaceuticals,0,MULTI_PAPER,0,1,0.0000,0.2904,0.9936,rank,20.6,1500.8,726.1,2364.2
vidore_vidore_v3_pharmaceuticals_76,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.5646,0.5646,0.6180,,11.3,434.0,429.9,883.7
vidore_vidore_v3_pharmaceuticals_79,vidore_v3,vidore_v3_pharmaceuticals,0,GLOBAL,1,1,0.3812,0.7958,0.9987,,16.5,1538.8,615.5,2248.8
vidore_vidore_v3_pharmaceuticals_82,vidore_v3,vidore_v3_pharmaceuticals,0,LOCAL,0,0,0.0827,0.0827,0.9808,rank,9.8,416.5,355.9,790.3
vidore_vidore_v3_pharmaceuticals_93,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9863,,31.2,846.5,643.3,1530.4
vidore_vidore_v3_pharmaceuticals_97,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,1.0000,1.0000,0.9627,,18.8,1513.6,598.5,2211.8
vidore_vidore_v3_pharmaceuticals_99,vidore_v3,vidore_v3_pharmaceuticals,0,,1,1,0.7877,0.7877,0.9995,,8.7,534.4,576.0,1127.6
vidore_vidore_v3_physics_324,vidore_v3,vidore_v3_physics,0,,1,1,1.0000,1.0000,0.1756,,38.9,1886.5,841.0,3039.1
vidore_vidore_v3_physics_360,vidore_v3,vidore_v3_physics,0,MULTI_PAPER,0,0,0.0000,0.0000,0.0002,rank,21.1,747.7,1226.2,2104.8
vidore_vidore_v3_physics_366,vidore_v3,vidore_v3_physics,0,MULTI_PAPER,1,1,0.0851,0.0948,0.2694,,30.5,1321.1,998.6,2484.9
vidore_vidore_v3_physics_369,vidore_v3,vidore_v3_physics,0,,1,1,0.2529,0.2529,0.1465,,8.1,422.4,558.4,1039.9
vidore_vidore_v3_physics_405,vidore_v3,vidore_v3_physics,0,,1,0,0.2372,0.0000,0.1354,,30.3,2403.4,975.9,3609.7
vidore_vidore_v3_physics_480,vidore_v3,vidore_v3_physics,0,,1,1,0.4734,0.4734,0.3417,,12.8,548.6,702.1,1322.4
vidore_vidore_v3_physics_568,vidore_v3,vidore_v3_physics,0,MULTI_PAPER,1,1,0.2985,0.4153,0.1102,,21.6,2255.8,868.1,3341.1
```

## 7. Read-Only 3-Part Root-Cause X-Ray

### 7A. `sqlite ~740 ms` Sub-Stage Profile (15 Dev Queries)

- **Cold `_ensure_vec_cache()` load (`src/corpus_db.py:301`):** `225.8 ms` (one-time per backend instance; cached thereafter).
- **Exact `src/corpus_db.py` lines:** `retrieve_local` (`:834`), `_ensure_vec_cache` (`:843`), NumPy cosine dot (`:875–891`), FTS5 `units_fts` BM25 (`:907–914`), table `row_group` FTS (`:930–938`), FTS5 trigram `units_tri` (`:956–964`), 1-hop hydration (`:977+`).

| Sub-Stage | p50 (ms) | p95 (ms) | Mean (ms) | Max (ms) |
| --- | ---: | ---: | ---: | ---: |
| `vector_load_ms` | 2.1 | 4.7 | 2.6 | 8.8 |
| `vector_dot_ms` | 2.9 | 3.4 | 2.5 | 3.7 |
| `bm25_ms` | 32.7 | 44.7 | 30.9 | 44.9 |
| `table_ms` | 27.5 | 39.0 | 26.3 | 41.0 |
| `trigram_ms` | 160.4 | 211.1 | 147.2 | 212.2 |
| `expand_1hop_ms` | 6.4 | 88.8 | 32.2 | 95.7 |
| `retrieve_local_total_ms` | 246.0 | 331.6 | 237.6 | 333.8 |
- **`retrieve_local` calls per query (decompose=True):** min=`1`, p50=`2.0`, max=`6`

### 7B. Exact Trigger Patterns Behind M1's 42 Dev ViDoRe Losses

- **M1 mode distribution across the 42 losses:** `{'MULTI_PAPER': 38, 'GLOBAL': 4}`
- **`_select_diverse_topk` invoked (`src/retriever.py:83, 1071, 1078, 1151, 1158`):** `True = 42`, `False = 0`
- **Single-gold-doc queries among the 42 losses:** `42 / 42`
- **Mechanism:** In `src/retriever.py`, M1 expands multi-paper routing and calls `_select_diverse_topk` (`max_floor_papers=4`, `min_rel_margin=10.0`), reserving Pass-1 slots for up to 4 competing documents before depth-filling extra pages from the primary gold PDF — pushing secondary gold pages lower in top-10.

### 7C. Auto-OCR Audit on Empty Dev MMLongBench PDFs (`empty_page_rate > 0.25`)

- **Installed OCR/Hybrid packages in `.venv`:** `{'opendataloader-pdf': True, 'docling': True, 'easyocr': True, 'rapidocr_onnxruntime': False, 'pytesseract': False}`
- **Why auto-OCR didn't fire (`src/parser.py`):** Run 1 ran with `mode='local'` and `do_ocr=False` (`src/parser.py:2605, 2805`). Local mode uses PyMuPDF text extraction only; `--force-ocr` / `--no-ocr` (`src/parser.py:2280`) and `ensure_hybrid_worker(do_ocr=...)` (`src/parser.py:2250`) only run in `hybrid` mode.

| Dev PDF | Bench | Pages | Empty% | Units | `fitz` Images | `fitz` Text Chars | Avg Chars/Page |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `mmlb__finalmediafindingspdf-141228031149-conversion-gate02_95.pdf` | mmlongbench_doc | 44 | 100.0 | 0 | 44 | 0 | 0.0 |
| `mmlb__efis-140411041451-phpapp01_95.pdf` | mmlongbench_doc | 32 | 100.0 | 0 | 32 | 0 | 0.0 |
| `mmlb__bigdatatrends-120723191058-phpapp02_95.pdf` | mmlongbench_doc | 53 | 100.0 | 0 | 53 | 0 | 0.0 |
| `mmlb__germanwingsdigitalcrisisanalysis-150403064828-conversion-gate01_95.pdf` | mmlongbench_doc | 23 | 100.0 | 0 | 23 | 0 | 0.0 |

