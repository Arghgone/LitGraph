# LitGraph v2

Offline visual PDF → graph RAG on a 6 GB laptop: Docling parse, FastEmbed on CPU, Neo4j (or a local fallback store), Qwen 2.5 7B via llama-server, Streamlit provenance viewer.

## Run (basic)

1. Put a PDF in `data/raw_pdfs` or upload it in the UI.
2. Optional LLM: double-click `models/start_server.bat` (needs the GGUF already in `models/`).
3. Start the app:

```powershell
cd D:\Litgraph
.\.venv\Scripts\Activate.ps1
$env:PYTHONPATH = (Get-Location)
python -m streamlit run ui\app.py
```

Or `scripts\start_app.bat`.

4. Open http://localhost:8501 — upload a PDF, wait for parse/index, then ask a question.

## CLI ingest

```powershell
python -m src.ingest --pdf "C:\path\to\paper.pdf"
```

Add `--ocr` only for scanned PDFs (slow, GPU). Native-text PDFs should stay OCR-off so VRAM stays free for the LLM.

## Graph backend

- If Neo4j is listening on `bolt://localhost:7687` with the credentials in `.env`, the indexer uses native vector + full-text indexes.
- If Neo4j is down, LitGraph writes a local JSON graph under `data/local_graph` so the app still runs. Start Neo4j later (Docker Compose is in `docker-compose.yml`) and re-ingest.

## Pipeline

`parser.py` → `data/docling_cache/*.json` → `indexer.py` → graph → `retriever.py` (local hybrid / global summary cards) → `synthesizer.py` → `ui/app.py`
