import os
import sys
import subprocess
from pathlib import Path
import fitz  # PyMuPDF
from PIL import Image, ImageDraw
import streamlit as st

from src.paths import RAW_PDFS, ensure_dirs
from src.retriever import LitGraphRetriever
from src.synthesizer import LitGraphSynthesizer
from src.server_manager import stop_llm_server, start_llm_server, is_server_online

st.set_page_config(page_title="LitGraph Offline", layout="wide")
ensure_dirs()

@st.cache_resource
def init_services():
    return LitGraphRetriever(), LitGraphSynthesizer()

retriever, synthesizer = init_services()

def render_page(pdf_path: str, page_no: int, bbox: list | None):
    doc = fitz.open(pdf_path)
    page = doc[max(0, int(page_no) - 1)]
    pix = page.get_pixmap(matrix=fitz.Matrix(2.0, 2.0))
    img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    if bbox and len(bbox) == 4:
        draw = ImageDraw.Draw(img)
        x0, y0, x1, y1 = [float(c) * 2.0 for c in bbox]
        draw.rectangle([x0, min(y0, y1), x1, max(y0, y1)], outline="red", width=4)
    return img

st.title("LitGraph: Offline Document Analysis")
server_status = "Online" if is_server_online() else "Offline"
st.caption(
    f"Store: **{retriever.store_name}** · LLM Status: `{server_status}` (`http://127.0.0.1:1234/v1`)"
)

with st.sidebar:
    st.subheader("Ingest Research PDFs")
    uploaded_files = st.file_uploader(
        "Drop research PDFs", 
        type=["pdf"], 
        accept_multiple_files=True
    )
    use_ocr = st.checkbox("OCR (slow, for scanned PDFs)", value=False)

    if uploaded_files and st.button("Parse & Index Batch"):
        status_box = st.status("Executing Autonomous VRAM Swap...", expanded=True)

        # Phase 1: Evict LLM to free all 6 GB VRAM
        status_box.write("⏹️ Unloading LLM weights from GPU memory...")
        stop_llm_server()

        # Phase 2: Ingest PDFs sequentially via isolated subprocesses
        venv_python = sys.executable
        for uploaded in uploaded_files:
            dest = RAW_PDFS / uploaded.name
            dest.write_bytes(uploaded.getvalue())
            status_box.write(f"⚡ Allocating GPU to Docling for: `{uploaded.name}`...")

            cmd = [venv_python, "-m", "src.ingest", "--pdf", str(dest)]
            if use_ocr:
                cmd.append("--ocr")

            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode != 0:
                st.error(f"Error indexing {uploaded.name}:\n{proc.stderr}")
            else:
                status_box.write(f"✅ Finished indexing `{uploaded.name}`.")

        # Phase 3: Reload LLM into the cleared VRAM
        status_box.write("🚀 Restoring LLM server into GPU memory...")
        if start_llm_server():
            status_box.update(label="Batch ingestion complete! LLM is online.", state="complete", expanded=False)
        else:
            status_box.update(label="Ingested, but LLM server failed to boot.", state="error", expanded=False)

        st.cache_resource.clear()
        st.rerun()

    existing = sorted(RAW_PDFS.glob("*.pdf"))
    if existing:
        st.write("---")
        st.write("### Indexed Corpus:")
        for p in existing:
            st.text(f"📄 {p.name}")

for key, default in (
    ("active_pdf", None),
    ("active_page", 1),
    ("active_bbox", None),
    ("payload", None),
    ("answer", ""),
):
    if key not in st.session_state:
        st.session_state[key] = default

col1, col2 = st.columns([1, 1])

with col1:
    query = st.text_input("Ask a research question:")
    if st.button("Search & Synthesize") and query:
        if not is_server_online():
            st.warning("LLM server is offline. Starting it now...")
            start_llm_server()

        payload = retriever.retrieve(query)
        st.session_state.payload = payload
        box = st.empty()
        output = ""
        for token in synthesizer.stream_response(payload):
            output += token
            box.markdown(output + "▌")
        box.markdown(output)
        st.session_state.answer = output
    elif st.session_state.answer:
        st.markdown(st.session_state.answer)

    payload = st.session_state.payload
    if payload:
        st.write("---")
        st.write(f"### Citation Provenance ({payload.get('mode', 'LOCAL')})")
        records = payload.get("records") or []
        if not records:
            st.warning("No indexed chunks matched your query.")
        for idx, r in enumerate(records):
            label = f"📍 {r.get('paper_id')} (Page {r.get('page_no')})"
            if st.button(label, key=f"src_{idx}"):
                st.session_state.active_pdf = str(RAW_PDFS / (r.get("paper_id") or ""))
                st.session_state.active_page = r.get("page_no") or 1
                st.session_state.active_bbox = r.get("bbox")
            if r.get("table_markdown"):
                st.markdown(r["table_markdown"])

with col2:
    pdf_path = st.session_state.active_pdf
    if pdf_path and os.path.exists(pdf_path):
        st.caption(f"{Path(pdf_path).name} — Page {st.session_state.active_page}")
        img = render_page(pdf_path, st.session_state.active_page, st.session_state.active_bbox)
        st.image(img, use_container_width=True)
    else:
        st.info("Click any citation reference on the left to display its visual bounding box.")