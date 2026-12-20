"""LitGraph Streamlit Dashboard: offline multi-hop research UI with visual provenance."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pymupdf
from PIL import Image, ImageDraw
import streamlit as st

from src.config import get_settings
from src.indexer import Neo4jIndexer
from src.paths import RAW_PDFS, ensure_dirs
from src.retriever import LitGraphRetriever
from src.server_manager import (
    evict_for_ingestion,
    is_server_online,
    resume_after_ingestion,
    start_llm_server,
)
from src.synthesizer import LitGraphSynthesizer

st.set_page_config(
    page_title="LitGraph: Multi-Hop Research Assistant",
    layout="wide",
)
ensure_dirs()


@st.cache_resource
def init_services():
    return LitGraphRetriever(), LitGraphSynthesizer()


settings = get_settings()
retriever, synthesizer = init_services()


def render_page(pdf_path: str, page_no: int, bbox: list | None) -> tuple[Image.Image, int, int]:
    with pymupdf.open(pdf_path) as doc:
        total_pages = len(doc)
        clamped_page = max(1, min(int(page_no or 1), total_pages))
        page = doc[clamped_page - 1]
        zoom = 2.0
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom))
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

    if bbox and len(bbox) == 4:
        x0, y0, x1, y1 = [float(c) * zoom for c in bbox]
        lx, rx = max(0.0, min(x0, x1)), min(float(img.width - 1), max(x0, x1))
        ty, by = max(0.0, min(y0, y1)), min(float(img.height - 1), max(y0, y1))
        if rx > lx and by > ty:
            draw = ImageDraw.Draw(img)
            draw.rectangle([lx, ty, rx, by], outline="#ef4444", width=4)
    return img, clamped_page, total_pages


def _init_state() -> None:
    defaults = {
        "messages": [],
        "active_pdf": None,
        "active_page": 1,
        "active_bbox": None,
        "active_section": "",
    }
    for k, v in defaults.items():
        if k not in st.session_state:
            st.session_state[k] = v


_init_state()

# Header
st.title("LitGraph: Graph-Based Multi-Hop Research Assistant")
server_online = is_server_online()
profile_label = f"{settings.profile.upper()} · {settings.parser_mode}"
llm_badge = "Online" if server_online else "Offline"
st.caption(
    f"Offline visual PDF → GraphRAG analysis · "
    f"Profile: **{profile_label}** · "
    f"Store: **{retriever.store_name}** · "
    f"LLM: `{llm_badge}` (`{settings.llm_model_name}`)"
)

# Sidebar: Batch Ingestion & Corpus Controls
with st.sidebar:
    st.subheader("Ingest Research PDFs")
    uploaded_files = st.file_uploader(
        "Drop one or more PDFs",
        type=["pdf"],
        accept_multiple_files=True,
    )
    use_ocr = st.checkbox(
        "Force OCR (scanned PDFs, hybrid only)",
        value=False,
        disabled=(settings.parser_mode != "hybrid"),
    )

    if uploaded_files and st.button("Parse & Index Batch", use_container_width=True):
        label = (
            "Executing Autonomous VRAM Swap & Batch Ingestion..."
            if settings.vram_swap
            else "Running Offline Batch Ingestion (CPU Mode)..."
        )
        status_box = st.status(label, expanded=True)

        # Phase 1: Evict LLM only if running on GPU profile
        if evict_for_ingestion():
            status_box.write("Unloaded LLM weights to free GPU VRAM.")
        else:
            status_box.write("CPU profile active — keeping local LLM online during parse.")

        # Phase 2: Save all dropped PDFs and run ONE batched JVM ingestion call
        saved_paths: list[Path] = []
        for uploaded in uploaded_files:
            dest = RAW_PDFS / uploaded.name
            dest.write_bytes(uploaded.getvalue())
            saved_paths.append(dest)

        status_box.write(
            f"Parsing & indexing {len(saved_paths)} PDF(s) via OpenDataLoader ({settings.parser_mode})..."
        )
        cmd = [sys.executable, "-m", "src.ingest", "--pdfs", *[str(p) for p in saved_paths]]
        if use_ocr:
            cmd.append("--ocr")

        proc = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True)
        if proc.returncode != 0:
            status_box.write("Ingestion encountered an error:")
            st.error(proc.stderr or proc.stdout or "Unknown ingestion failure.")
        else:
            for line in (proc.stdout or "").splitlines():
                if line.strip():
                    status_box.write(line.strip())

        # Phase 3: Restore LLM if evicted
        if settings.vram_swap:
            status_box.write("Restoring local LLM into GPU VRAM...")
        if resume_after_ingestion(timeout=45):
            status_box.update(
                label="Batch ingestion complete! Ready to query.",
                state="complete",
                expanded=False,
            )
        else:
            status_box.update(
                label="Ingested, but local LLM server did not come online.",
                state="error",
                expanded=False,
            )

        st.cache_resource.clear()
        st.rerun()

    st.write("---")
    c_sync, c_clear = st.columns(2)
    if c_sync.button("Sync Cache", use_container_width=True):
        with st.spinner("Syncing AST cache into graph store..."):
            idx = Neo4jIndexer()
            try:
                synced = idx.sync_cache(force=True)
            finally:
                idx.close()
        st.cache_resource.clear()
        st.toast(f"Re-indexed {synced} document(s).")
        st.rerun()

    if c_clear.button("Clear Chat", use_container_width=True):
        st.session_state.messages = []
        st.rerun()

    existing = sorted(RAW_PDFS.glob("*.pdf"))
    st.write("---")
    st.subheader(f"Indexed Corpus ({len(existing)})")
    if existing:
        for p in existing:
            st.text(f"• {p.name}")
    else:
        st.caption("No PDFs uploaded yet.")


def _render_provenance(payload: dict, msg_idx: int) -> None:
    records = payload.get("records") or []
    mode = payload.get("mode", "LOCAL")
    with st.expander(f"Citation Provenance ({mode} · {len(records)} hits)", expanded=(msg_idx == len(st.session_state.messages) - 1)):
        if not records:
            st.warning("No indexed chunks matched this query.")
            return
        for r_idx, r in enumerate(records):
            pid = r.get("paper_id") or "unknown.pdf"
            pno = r.get("page_no") or 1
            sec = f" · {r['section'][:42]}" if r.get("section") else ""
            sigs = ", ".join(r.get("signals") or [])
            btn_label = f"📍 {pid} (Page {pno}){sec}"
            if st.button(btn_label, key=f"cite_{msg_idx}_{r_idx}"):
                st.session_state.active_pdf = str(RAW_PDFS / pid)
                st.session_state.active_page = pno
                st.session_state.active_bbox = r.get("bbox")
                st.session_state.active_section = r.get("section") or ""
            if sigs:
                st.caption(f"Signals: `{sigs}` · WRRF: `{r.get('score', 0)}`")
            if r.get("table_markdown"):
                with st.expander(f"Extracted Table — {pid} p.{pno}", expanded=False):
                    st.markdown(r["table_markdown"])


col_chat, col_pdf = st.columns([1.05, 0.95], gap="large")

with col_chat:
    for idx, msg in enumerate(st.session_state.messages):
        with st.chat_message(msg["role"]):
            st.markdown(msg["content"])
            if msg["role"] == "assistant" and msg.get("payload"):
                _render_provenance(msg["payload"], idx)

    query = st.chat_input("Ask a question across your offline research library...")
    if query:
        st.session_state.messages.append({"role": "user", "content": query})
        with st.chat_message("user"):
            st.markdown(query)

        with st.chat_message("assistant"):
            if not is_server_online():
                with st.spinner("Starting local LLM server..."):
                    start_llm_server(timeout=45)

            payload = retriever.retrieve(query)
            box = st.empty()
            output = ""
            for token in synthesizer.stream_response(payload):
                output += token
                box.markdown(output + "▌")
            box.markdown(output)

            # Auto-focus the top visual citation if none is open yet
            top_recs = payload.get("records") or []
            if top_recs and not st.session_state.active_pdf:
                first = top_recs[0]
                cand = RAW_PDFS / (first.get("paper_id") or "")
                if cand.exists():
                    st.session_state.active_pdf = str(cand)
                    st.session_state.active_page = first.get("page_no") or 1
                    st.session_state.active_bbox = first.get("bbox")
                    st.session_state.active_section = first.get("section") or ""

            msg_idx = len(st.session_state.messages)
            st.session_state.messages.append(
                {"role": "assistant", "content": output, "payload": payload}
            )
            _render_provenance(payload, msg_idx)

with col_pdf:
    st.subheader("Visual Source Inspector")
    pdf_path = st.session_state.active_pdf
    if pdf_path and os.path.exists(pdf_path):
        img, cur_page, total_pages = render_page(
            pdf_path, st.session_state.active_page, st.session_state.active_bbox
        )
        sec_note = f" · {st.session_state.active_section}" if st.session_state.active_section else ""
        st.caption(f"**{Path(pdf_path).name}** — Page {cur_page} / {total_pages}{sec_note}")

        nav_prev, nav_next = st.columns(2)
        if nav_prev.button("← Prev Page", disabled=(cur_page <= 1), use_container_width=True):
            st.session_state.active_page = cur_page - 1
            st.session_state.active_bbox = None
            st.rerun()
        if nav_next.button("Next Page →", disabled=(cur_page >= total_pages), use_container_width=True):
            st.session_state.active_page = cur_page + 1
            st.session_state.active_bbox = None
            st.rerun()

        st.image(img, use_container_width=True)
    else:
        st.info(
            "Ask a question or click any citation button on the left to inspect its highlighted source page."
        )
