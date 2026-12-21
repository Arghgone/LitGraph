# LitGraph: Graph-Based Multi-Hop Research Assistant

Offline visual PDF → GraphRAG pipeline engineered to run locally on both dedicated NVIDIA GPUs and standard CPU-only laptops—with zero cloud bills, zero API keys, and click-to-verify bounding-box provenance.

**[Launch 1-Click Offline Installer Portal → getlitgraph.vercel.app](https://getlitgraph.vercel.app)**

---

## Quick Start (Windows 1-Click Offline Setup)

Visit **[getlitgraph.vercel.app](https://getlitgraph.vercel.app)** to download the `.bat` bootstrapper, or run directly in PowerShell:

```powershell
# Auto-detects NVIDIA GPU (>= 4 GB VRAM) or falls back to CPU Only
irm https://getlitgraph.vercel.app/install.ps1 | iex
```

Force a specific hardware profile:

```powershell
# GPU Accelerated (OpenDataLoader Hybrid + Qwen2.5-7B)
$env:LITGRAPH_PROFILE="gpu"; irm https://getlitgraph.vercel.app/install.ps1 | iex

# CPU Only (Java XY-Cut++ parser + Qwen3-1.7B, zero GPU required)
$env:LITGRAPH_PROFILE="cpu"; irm https://getlitgraph.vercel.app/install.ps1 | iex
```

The installer checks/installs Git, Python 3.12, and Java 17 (Temurin JRE), sets up `.venv`, downloads a matching `llama-server.exe` build and quantized Qwen GGUF, pre-caches `BAAI/bge-small-en-v1.5`, writes `.env`, and places a **LitGraph** shortcut on the Desktop. After installation finishes, LitGraph runs air-gapped with no internet connection required.

---

## Hardware Profiles

Set `LITGRAPH_PROFILE=auto` (default), `gpu`, or `cpu` in `.env`—every downstream stage adjusts automatically:

| Stage / Setting | GPU Accelerated (`gpu`) | CPU Only (`cpu`) |
| :--- | :--- | :--- |
| **PDF Parser** | OpenDataLoader Hybrid (`XY-Cut++` + `docling-fast` CUDA triage) | OpenDataLoader Local (pure Java `XY-Cut++`, `~400 MB` RAM) |
| **Embeddings** | FastEmbed `BAAI/bge-small-en-v1.5` (CPU ONNX, `0 MB` VRAM) | Identical |
| **Graph & Search** | Neo4j (optional) or built-in local offline tri-index store | Identical |
| **Local LLM** | `Qwen2.5-7B-Instruct` `Q4_K_M` (`-ngl 99 -fa on -c 8192`) | `Qwen3-1.7B` `Q4_K_M` (`-ngl 0 -c 4096`) |
| **VRAM Swap** | Enabled (evicts LLM during batch PDF parse, reloads after) | Disabled (LLM stays online) |
| **Retrieval Budget** | `top_k=6`, `max_context_chars=14000` | `top_k=3`, `max_context_chars=5500` |
| **Model Footprint** | `~5.2 GB` disk | `~1.4 GB` disk |

---

## Architecture Overview

| Stage | Module | What It Does |
| :--- | :--- | :--- |
| **1. Batch Parsing** | `src/parser.py`, `src/ingest.py`, `src/hybrid_manager.py` | Parses an entire PDF batch in a single JVM pass via OpenDataLoader PDF (with optional warm `HybridServer` batch reuse for 2.8x–4.5x faster consecutive uploads), strips hidden prompt-injection layers, extracts Markdown tables/figures/references, and converts `[left, bottom, right, top]` coordinates to PyMuPDF top-left bounding boxes. |
| **2. Tri-Indexing & Cross-Paper KG** | `src/indexer.py`, `src/kg.py`, `src/graph.py` | Computes title/section-enriched 384-dim embeddings on CPU and writes `Paper`, `PaperSummary`, `Chunk`, `Table`, `Figure`, `NEXT_CHUNK`, plus deterministic cross-paper `Concept` (`dataset`/`method`/`metric`/`acronym`), `CitationRef`, and `CITES_PAPER` links into Neo4j (HNSW + Lucene full-text) or a mirrored local JSON + BM25 offline store. |
| **3. Multi-Hop Retrieval** | `src/retriever.py`, `src/decomposer.py`, `src/reranker.py` | Routes queries across `LOCAL`, filename/topic-inferred `MULTI_PAPER`, `GRAPH`, and `GLOBAL` modes. Splits compound queries into independent sub-queries, fuses semantic vectors + keyword + table hits via WRRF, reranks on CPU ONNX via FastEmbed `TextCrossEncoder` (`0 MB` VRAM) with query-focused table sampling and per-page diversity capping, and performs 1-hop graph expansion. |
| **4. Grounded Synthesis** | `src/synthesizer.py`, `src/server_manager.py` | Streams grounded answers from local `llama-server` within the active profile's context budget, linearizes wide (`>= 4`-column) tables into `Row -> Column: Value` tuples with head/tail budgeting, strips optional `<think>` blocks, and enforces inline `[filename.pdf, Page N]` citations. |
| **5. UI & Provenance** | `ui/app.py`, `launcher.py` | Zero-touch orchestrator + Streamlit dashboard with batch sidebar uploads, profile-aware VRAM swapping, warm `HybridServer` toggle, persistent chat history, retrieval signal badges, and a PyMuPDF bounding-box page inspector. |

---

## Verified Benchmarks (9-Paper / 132-Page Corpus)

| Metric | Measured Result |
| :--- | :--- |
| **Batch Ingest (9 PDFs, 132 pages)** | `54.5s` (`local` Java XY-Cut++) · `108.5s` (`hybrid` Docling CUDA) |
| **Warm `HybridServer` Consecutive Uploads** | `3.3s–6.4s` per PDF (`2.8x–4.5x` faster than cold boot) |
| **Warm Retrieval Latency** | `~67 ms` (Neo4j tri-index) · `~20 ms` (Local `.npy` + cached BM25) |
| **Bounding-Box Provenance Coverage** | `100%` across all chunks and tables |
| **Blind Unseen Holdout (filename-free)** | `88.9%` Page Recall@K, `0.806` MRR, clean unanswerable refusal |
| **Local LLM Streaming** | `30–45 tok/s` (`Qwen2.5-7B-Instruct Q4_K_M`, 6 GB VRAM) |

---

## Manual Setup

### Prerequisites
- **Python 3.12**
- **Java 11+** on `PATH` (Eclipse Temurin JRE 17 recommended for OpenDataLoader PDF)
- **Neo4j** *(optional)* — leave `NEO4J_URI` blank in `.env` to use the built-in local offline tri-index store

### Install & Run

```powershell
git clone https://github.com/Arghgone/LitGraph.git
cd LitGraph
python -m venv .venv
.\.venv\Scripts\pip.exe install -r requirements.txt

# Optional: GPU Hybrid AI table & OCR backend (install CUDA PyTorch first)
.\.venv\Scripts\pip.exe install torch torchvision --index-url https://download.pytorch.org/whl/cu121
.\.venv\Scripts\pip.exe install "opendataloader-pdf[hybrid]"
```

1. Place `llama-server.exe` (from [`ggml-org/llama.cpp`](https://github.com/ggml-org/llama.cpp/releases)) and a `.gguf` model inside `models/`.
2. Copy `.env.example` to `.env` and adjust settings if needed (leaving `NEO4J_*` blank enables local offline storage).
3. Launch via `Start_Litgraph.bat` (or `.\.venv\Scripts\python.exe launcher.py`) and open `http://localhost:8501`.

### CLI Usage

```powershell
# Inspect resolved hardware profile and flags
python -m src.config

# Batch-parse and index PDFs (override mode with --mode local|hybrid, add --ocr for scans in hybrid mode)
python -m src.ingest --pdfs path/to/paper1.pdf path/to/paper2.pdf

# Rebuild graph indexes from cached AST JSONs
python -m src.indexer

# Test multi-hop retrieval directly
python -m src.retriever "your question here"
```

---

## Configuration (`.env`)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `LITGRAPH_PROFILE` | `auto` | `auto` (detects NVIDIA GPU `>= 4 GB` VRAM), `gpu`, or `cpu` |
| `PARSER_MODE` | Profile default | `hybrid` (GPU) or `local` (CPU Java `XY-Cut++`) |
| `VRAM_SWAP` | Profile default | Evict `llama-server` during PDF ingestion (`true` on GPU, `false` on CPU) |
| `LLM_MODEL_PATH` | Auto-discovered | Explicit path to a `.gguf` file in `models/` |
| `LLM_GPU_LAYERS` | `99` / `0` | Layers offloaded to GPU (`0` for CPU-only) |
| `LLM_CTX_SIZE` | `8192` / `4096` | Inference context window tokens |
| `LLM_DISABLE_THINKING` | `true` | Passes `--reasoning-budget 0` (when supported) and strips `<think>` blocks |
| `EMBEDDING_MODEL` | `BAAI/bge-small-en-v1.5` | FastEmbed ONNX embedding model |
| `RERANKER_ENABLED` | `true` | Enable CPU ONNX cross-encoder reranking (`0 MB` VRAM) |
| `RERANKER_MODEL` | `Xenova/ms-marco-MiniLM-L-6-v2` | FastEmbed `TextCrossEncoder` model |
| `RERANKER_MAX_PER_PAGE` | `2` | Soft per-page diversity cap during rerank selection |
| `DECOMPOSE_ENABLED` | `true` | Split compound/multi-paper questions into independent sub-queries |
| `HYBRID_WARM_IDLE_S` | `180` | Idle timeout (seconds) before auto-stopping warm `HybridServer` |
| `NEO4J_URI` | *(blank)* | Optional Bolt URI; when blank or unreachable, uses local offline store |
| `NEO4J_BAT` | *(blank)* | Optional path to local `neo4j.bat` if not on `PATH` |

---

## Repository Structure

```text
LitGraph/
├── launcher.py              # Zero-touch hardware-aware orchestrator
├── Start_Litgraph.bat       # Portable Windows launcher
├── requirements.txt         # Lightweight core Python dependencies
├── .env.example             # Configuration template
├── src/
│   ├── config.py            # Hardware detection & profile settings
│   ├── paths.py             # Directory definitions
│   ├── parser.py            # OpenDataLoader batch PDF parser + AST chunker
│   ├── ingest.py            # Batch parse → index entrypoint
│   ├── indexer.py           # CPU ONNX embeddings + cache sync
│   ├── kg.py                # Deterministic concept, citation & CITES_PAPER extraction
│   ├── graph.py             # Neo4j & local offline tri-index + KG backends
│   ├── decomposer.py        # Parenthesis-safe sub-query decomposition
│   ├── reranker.py          # CPU ONNX cross-encoder reranker & page diversity
│   ├── retriever.py         # Tri-mode + GRAPH routing, WRRF fusion & 1-hop expansion
│   ├── hybrid_manager.py    # VRAM-safe warm HybridServer daemon lifecycle
│   ├── server_manager.py    # Profile-aware llama-server lifecycle control
│   └── synthesizer.py       # Wide-table linearization & grounded streaming synthesis
├── ui/
│   └── app.py               # Streamlit dashboard & PyMuPDF provenance viewer
└── web/                     # Next.js 1-click installer portal (Vercel root: web)
    ├── public/install.ps1   # Autonomous Windows offline bootstrapper
    └── app/api/setup-bat/   # Dynamic .bat download route
```

## Deploying the Installer Portal

Import the repository on Vercel with **Root Directory** set to `web` (Next.js preset). No environment variables are required.

---

## Security & Privacy

- All parsing, indexing, embedding, retrieval, and inference run locally on localhost once dependencies and model files are cached.
- OpenDataLoader PDF filters hidden white-on-white text, zero-size fonts, and off-page elements before chunking to mitigate PDF prompt-injection payloads.
