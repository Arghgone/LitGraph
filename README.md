# LitGraph v4.0 — 100% Offline Visual Graph-RAG Research Workbench

LitGraph is a local-first, air-gapped desktop research workbench for multi-PDF analysis with exact sentence-level citations, visual PDF bounding-box highlights, and a zero-dependency embedded SQLite architecture.

## Key Architecture (v4.0)
- **Zero Neo4j / Zero Docker:** Per-workspace embedded SQLite databases under `data/` (or `data/workspaces/<id>/`):
  - `corpus.db` — immutable parent/child text chunks, embedded Markdown table `row_group` units, `units_fts` (FTS5 BM25), dense 384-d vectors (`BAAI/bge-small-en-v1.5`), and knowledge graph tables (`entities`, `entity_aliases`).
  - `user.db` — durable threads, messages, citations, and pinned findings (isolated from corpus wipes).
- **Hybrid RAG Pipeline:**
  - OpenDataLoader PDF layout parsing (local XY-Cut++ or optional Hybrid OCR / formula mode with `fallback_warnings` tracking) + PyMuPDF fallback.
  - Grammatical multi-clause decomposition, soft-mention federated retrieval, sparse CPU ONNX cross-encoder reranking (`Xenova/ms-marco-MiniLM-L-6-v2`), and score-driven multi-document allocation.
  - Prompt-synchronized `[E#]` evidence headers rewritten deterministically to `[paper.pdf, Page N]`, with cancellable async `httpx` SSE streaming.
- **Domain-Agnostic Knowledge Graph:**
  - 100% offline **YAKE** keyphrase extraction + **Schwartz-Hearst** abbreviation alignment (`entity_aliases`) with zero hardcoded domain wordlists.
- **100% Air-Gapped Voice Pipeline:**
  - `faster-whisper` STT with committed-prefix `<= 8s` live windowing, 99.5th-percentile gain normalization, bundled offline Silero VAD outer-edge speech gating, dual-signal segment filtering, and cooperative cancellation.
  - `kokoro-onnx` CPU TTS with sentence-chunked streaming and offline readiness gating (`GET /api/voice/status`).
  - Place optional local voice models under `data/models/voice/` (`stt/` for Whisper snapshots, `kokoro-v1.0.*.onnx` + `voices-v1.0.bin` for Kokoro).
- **Frontend (`frontend/`):** Next.js 15 static export (`frontend/out`), native responsive flex `<aside>` sidebar, pre-paint dark/light theme persistence, interactive PDF Inspector with 2-page spread & Compare mode, Force Graph Explorer with alias tooltips, and `user.db`-backed chats/findings.

## Quick Start (Windows PowerShell)
```powershell
# 1. Install dependencies
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt

# 2. Configure environment (optional — smart defaults apply)
Copy-Item .env.example .env

# 3. Build frontend static export
cd frontend
npm install
npm run build
cd ..

# 4. Launch LitGraph desktop app
.\.venv\Scripts\python.exe launcher.py
```

## Verification & Evaluation
```powershell
# Zero-LLM unit test suite (60 tests)
.\.venv\Scripts\python.exe -m unittest discover -s tests -p "test_*.py" -v

# Offline eval harness (uses isolated temp LITGRAPH_DATA_DIR)
.\.venv\Scripts\python.exe eval\litgraph_eval.py run eval\holdout_2026 --gold eval\hard_gold_2026.json --tag v4-check --offline
```

## Configuration Notes
- Pin your local GGUF model via `LITGRAPH_LLM_MODEL_FILE` (e.g. `Qwen2.5-7B-Instruct-Q4_K_M.gguf`) inside `models/`.
- Override data directory via `LITGRAPH_DATA_DIR` for isolated test/eval runs.
- Keep `LITGRAPH_VOICE_DEVICE=cpu` on 6 GB VRAM GPUs (CUDA is enabled only if `free_mb >= 1500`).
