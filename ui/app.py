"""LitGraph Streamlit Dashboard with live parser/VRAM toggles and exhaustive diagnostics."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from collections import deque
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import pymupdf
from PIL import Image, ImageDraw
import streamlit as st

from src.config import get_settings
from src.hybrid_manager import (
    is_hybrid_server_online,
    start_hybrid_server,
    stop_hybrid_server,
)
from src.indexer import Neo4jIndexer
from src.paths import DOCLING_CACHE, RAW_PDFS, ensure_dirs
from src.retriever import LitGraphRetriever
from src.server_manager import (
    evict_for_ingestion,
    is_server_online,
    resume_after_ingestion,
    start_llm_server,
)
from src.synthesizer import LitGraphSynthesizer
from src.telemetry import (
    EVENTS_FILE,
    REPORT_FILE,
    append_raw_log,
    build_markdown_report,
    clear_logs,
    log_event,
    new_run_id,
    run_probe,
    save_report,
    set_run_id,
    timed_span,
)

st.set_page_config(
    page_title="LitGraph: Multi-Hop Research Assistant",
    layout="wide",
)
ensure_dirs()


@st.cache_resource
def init_services():
    t0 = time.perf_counter()
    ret = LitGraphRetriever()
    syn = LitGraphSynthesizer()
    log_event(
        "ui.init_services",
        "ok",
        backend=ret.store_name,
        elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
    )
    return ret, syn


settings = get_settings()
retriever, synthesizer = init_services()


def render_page(pdf_path: str, page_no: int, bbox: list | None) -> tuple[Image.Image, int, int, dict]:
    with pymupdf.open(pdf_path) as doc:
        total_pages = len(doc)
        clamped_page = max(1, min(int(page_no or 1), total_pages))
        page = doc[clamped_page - 1]
        zoom = 2.0
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom))
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

    bbox_info = {"present": bool(bbox and len(bbox) == 4), "drawn": False, "raw": bbox}
    if bbox and len(bbox) == 4:
        x0, y0, x1, y1 = [float(c) * zoom for c in bbox]
        lx, rx = max(0.0, min(x0, x1)), min(float(img.width - 1), max(x0, x1))
        ty, by = max(0.0, min(y0, y1)), min(float(img.height - 1), max(y0, y1))
        bbox_info["px"] = [round(lx), round(ty), round(rx), round(by)]
        bbox_info["img_size"] = [img.width, img.height]
        if rx > lx and by > ty:
            draw = ImageDraw.Draw(img)
            draw.rectangle([lx, ty, rx, by], outline="#ef4444", width=4)
            bbox_info["drawn"] = True
    return img, clamped_page, total_pages, bbox_info


def _init_state() -> None:
    defaults = {
        "messages": [],
        "active_pdf": None,
        "active_page": 1,
        "active_bbox": None,
        "active_section": "",
        "last_upload_summary": "",
        "last_upload_log": "",
        "last_query_summary": "",
    }
    for k, v in defaults.items():
        if k not in st.session_state:
            st.session_state[k] = v


_init_state()

# Header
st.title("LitGraph: Graph-Based Multi-Hop Research Assistant")
server_online = is_server_online()
profile_label = f"{settings.profile.upper()} · default:{settings.parser_mode}"
llm_badge = "Online" if server_online else "Offline"
st.caption(
    f"Offline visual PDF → GraphRAG analysis · "
    f"Profile: **{profile_label}** · "
    f"Store: **{retriever.store_name}** · "
    f"LLM: `{llm_badge}` (`{settings.llm_model_name}`)"
)

# Compact timing strip
if st.session_state.last_upload_summary or st.session_state.last_query_summary:
    st.info(
        " | ".join(x for x in [st.session_state.last_upload_summary, st.session_state.last_query_summary] if x)
    )

# Sidebar: Ingestion Controls & Live Mode Toggles
with st.sidebar:
    st.subheader("Ingest & Pipeline Controls")
    uploaded_files = st.file_uploader(
        "Drop one or more PDFs",
        type=["pdf"],
        accept_multiple_files=True,
    )

    mode_choice = st.selectbox(
        "Parser Mode",
        options=["auto", "local", "hybrid"],
        index=["auto", "local", "hybrid"].index(settings.parser_mode if settings.parser_mode in {"local", "hybrid"} else "auto"),
        help="local = pure Java XY-Cut++ (fast, low RAM, no GPU). hybrid = Java triage + docling-fast AI tables.",
    )
    resolved_mode = settings.parser_mode if mode_choice == "auto" else mode_choice

    hybrid_mode = "auto"
    if resolved_mode == "hybrid":
        hybrid_mode = st.selectbox(
            "Hybrid Strategy",
            options=["auto", "full"],
            index=0,
            help="auto = triage per page; full = send every page to docling-fast backend.",
        )

    use_ocr = st.checkbox(
        "Force OCR (scanned PDFs, hybrid only)",
        value=False,
        disabled=(resolved_mode != "hybrid"),
    )
    vram_swap_toggle = st.toggle(
        "Evict LLM during parse (VRAM swap)",
        value=(settings.vram_swap and resolved_mode == "hybrid"),
        help="Turn OFF for fast 'local' Java parses so Qwen stays loaded in VRAM.",
    )
    keep_hybrid_warm = False
    if resolved_mode == "hybrid":
        keep_hybrid_warm = st.toggle(
            "Keep HybridServer warm (multi-upload batch)",
            value=False,
            help="Avoids the ~14s Docling boot between consecutive uploads. Auto-stops before LLM chat.",
        )
    if is_hybrid_server_online():
        if st.button("Finish Batch & Reload LLM", use_container_width=True):
            with st.spinner("Stopping warm HybridServer and restoring LLM..."):
                stop_hybrid_server()
                resume_after_ingestion(timeout=45)
            st.toast("HybridServer stopped; LLM restored.")
            st.rerun()
    verbose_logs = st.toggle(
        "Verbose OpenDataLoader/Docling logs",
        value=True,
        help="Sets quiet=False and streams every stdout/stderr line with elapsed timestamps.",
    )

    with st.expander("Retrieval & LLM Tuning", expanded=False):
        top_k_val = st.slider("Top-K chunks", min_value=1, max_value=12, value=settings.top_k)
        ctx_budget_val = st.slider(
            "Max context chars",
            min_value=2000,
            max_value=24000,
            value=min(settings.max_context_chars, 24000),
            step=500,
        )
        strip_think_val = st.toggle("Strip <think> blocks", value=settings.disable_thinking)
        rerank_val = st.toggle("Cross-encoder reranker (CPU ONNX)", value=settings.reranker_enabled)
        decompose_val = st.toggle("Sub-query decomposition", value=settings.decompose_enabled)
        temp_val = st.slider("Temperature", min_value=0.0, max_value=0.7, value=0.15, step=0.05)

    if uploaded_files and st.button("Parse & Index Batch", use_container_width=True, type="primary"):
        run_id = new_run_id("upload")
        set_run_id(run_id)
        t_batch = time.perf_counter()

        label = (
            f"Ingesting {len(uploaded_files)} PDF(s) [{resolved_mode} | swap={'ON' if vram_swap_toggle else 'OFF'}]..."
        )
        status_box = st.status(label, expanded=True)
        log_placeholder = status_box.empty()
        recent_lines: deque[str] = deque(maxlen=40)

        def _emit(msg: str) -> None:
            elapsed = time.perf_counter() - t_batch
            stamped = f"[+{elapsed:6.2f}s] {msg}"
            recent_lines.append(stamped)
            append_raw_log(run_id, stamped)
            log_placeholder.code("\n".join(recent_lines), language="text")

        file_meta = [
            {"name": u.name, "size_mb": round(len(u.getvalue()) / (1024 ** 2), 2)}
            for u in uploaded_files
        ]
        log_event(
            "ui.upload_start",
            "ok",
            run_id=run_id,
            include_hw=True,
            files=file_meta,
            parser_mode=resolved_mode,
            hybrid_mode=hybrid_mode,
            ocr=use_ocr,
            vram_swap=vram_swap_toggle,
            verbose=verbose_logs,
        )
        _emit(f"Run ID: {run_id} | mode={resolved_mode} | hybrid_mode={hybrid_mode} | swap={vram_swap_toggle}")

        # 1. Optional VRAM eviction
        did_evict = False
        if vram_swap_toggle:
            _emit("Evicting llama-server from VRAM...")
            did_evict = evict_for_ingestion(force=True)
            _emit("llama-server stopped." if did_evict else "VRAM eviction skipped.")
        else:
            evict_for_ingestion(force=False)
            _emit("Skipping VRAM eviction (LLM stays loaded).")

        # 2. Save dropped PDFs
        saved_paths: list[Path] = []
        for uploaded in uploaded_files:
            dest = RAW_PDFS / uploaded.name
            dest.write_bytes(uploaded.getvalue())
            saved_paths.append(dest)
            _emit(f"Saved upload: {uploaded.name} ({round(len(uploaded.getvalue()) / (1024 ** 2), 2)} MB)")

        # 2b. Optional warm HybridServer boot (0s boot on subsequent uploads)
        warm_active = False
        if resolved_mode == "hybrid" and keep_hybrid_warm:
            _emit("Ensuring warm HybridServer is running...")
            warm_url = start_hybrid_server(do_ocr=use_ocr)
            warm_active = bool(warm_url)
            _emit(f"Warm HybridServer ready at {warm_url}." if warm_url else "WARNING: warm boot failed; falling back to per-batch server.")

        # 3. Stream subprocess stdout/stderr live
        cmd = [
            sys.executable,
            "-u",
            "-m",
            "src.ingest",
            "--pdfs",
            *[str(p) for p in saved_paths],
            "--mode",
            resolved_mode,
            "--hybrid-mode",
            hybrid_mode,
            "--run-id",
            run_id,
        ]
        if use_ocr:
            cmd.append("--ocr")
        if not verbose_logs:
            cmd.append("--quiet")

        child_env = os.environ.copy()
        child_env["PYTHONUNBUFFERED"] = "1"
        child_env["PYTHONIOENCODING"] = "utf-8"
        child_env["LITGRAPH_RUN_ID"] = run_id

        _emit(f"Spawning: {' '.join(cmd[2:])}")
        with timed_span("ui.ingest_subprocess", run_id=run_id, include_hw=True) as sub_meta:
            proc = subprocess.Popen(
                cmd,
                cwd=str(ROOT),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=child_env,
                bufsize=1,
            )
            assert proc.stdout is not None
            for line in proc.stdout:
                clean = line.rstrip("\r\n")
                if clean:
                    _emit(clean)
            proc.wait()
            sub_meta["returncode"] = proc.returncode

        if proc.returncode != 0:
            _emit(f"ERROR: ingestion exited with code {proc.returncode}")

        # 4. Reload LLM only if evicted or offline (skip while keeping HybridServer warm for batching)
        if warm_active:
            _emit("Warm HybridServer kept alive for next upload (click 'Finish Batch & Reload LLM' when done).")
        elif did_evict or not is_server_online():
            _emit("Restoring local LLM into memory/VRAM...")
            ok = resume_after_ingestion(timeout=45)
            _emit("LLM server online." if ok else "WARNING: LLM server did not come online.")
        else:
            _emit("LLM server stayed online (no reload needed).")

        # 5. Refresh store without reloading FastEmbed & record total
        with timed_span("ui.reload_store", run_id=run_id):
            retriever.reload_store()

        total_s = round(time.perf_counter() - t_batch, 2)
        log_event(
            "ui.upload_complete",
            "ok" if proc.returncode == 0 else "error",
            run_id=run_id,
            include_hw=True,
            elapsed_ms=round(total_s * 1000, 1),
            returncode=proc.returncode,
            parser_mode=resolved_mode,
        )
        _emit(f"=== Upload batch finished in {total_s:.2f}s (rc={proc.returncode}) ===")
        save_report()

        st.session_state.last_upload_summary = (
            f"Last Upload: {total_s:.2f}s ({resolved_mode}, swap={'ON' if did_evict else 'OFF'}, rc={proc.returncode})"
        )
        st.session_state.last_upload_log = "\n".join(recent_lines)
        status_box.update(
            label=f"Batch finished in {total_s:.2f}s (rc={proc.returncode})",
            state="complete" if proc.returncode == 0 else "error",
            expanded=False,
        )
        st.rerun()

    st.write("---")
    st.subheader("Diagnostics & Maintenance")
    d1, d2 = st.columns(2)
    if d1.button("Run Env Probe", use_container_width=True):
        with st.spinner("Probing Java, OpenDataLoader, Neo4j, LLM, VRAM & corpus..."):
            run_probe(save=True)
        st.toast("Probe saved to data/logs/latest_report.md")
        st.rerun()

    if d2.button("Reload Store", use_container_width=True):
        t_r = time.perf_counter()
        retriever.reload_store()
        st.toast(f"Store reloaded ({round((time.perf_counter() - t_r) * 1000, 1)} ms)")
        st.rerun()

    c_sync, c_clear = st.columns(2)
    if c_sync.button("Sync Cache", use_container_width=True):
        rid = new_run_id("sync")
        set_run_id(rid)
        with st.spinner("Syncing AST cache into graph store..."):
            idx = Neo4jIndexer()
            try:
                synced = idx.sync_cache(force=True)
            finally:
                idx.close()
        save_report()
        retriever.reload_store()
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

    with st.expander("Danger Zone: Clear Corpus", expanded=False):
        confirm_wipe = st.checkbox("Confirm delete all PDFs, caches & graph entries", value=False)
        if st.button("Clear Entire Corpus", disabled=not confirm_wipe, use_container_width=True):
            rid = new_run_id("clear_corpus")
            set_run_id(rid)
            for folder in (RAW_PDFS, DOCLING_CACHE):
                for fp in folder.glob("*"):
                    if fp.is_file():
                        fp.unlink(missing_ok=True)
            retriever.backend.clear_all()
            retriever.reload_store()
            st.session_state.active_pdf = None
            st.session_state.active_page = 1
            st.session_state.active_bbox = None
            st.session_state.active_section = ""
            st.session_state.messages = []
            log_event("ui.clear_corpus", "ok", run_id=rid, backend=retriever.store_name)
            st.toast("Corpus, cache, and graph store cleared.")
            st.rerun()


def _render_provenance(payload: dict, msg_idx: int) -> None:
    records = payload.get("records") or []
    mode = payload.get("mode", "LOCAL")
    with st.expander(
        f"Citation Provenance ({mode} · {len(records)} hits)",
        expanded=(msg_idx == len(st.session_state.messages) - 1),
    ):
        if not records:
            st.warning("No indexed chunks matched this query.")
            return
        if len(payload.get("sub_queries") or []) > 1:
            st.caption("Sub-queries: " + " · ".join(f"`{sq}`" for sq in payload["sub_queries"]))
        for r_idx, r in enumerate(records):
            pid = r.get("paper_id") or "unknown.pdf"
            pno = r.get("page_no") or 1
            sec = f" · {r['section'][:42]}" if r.get("section") else ""
            sigs = ", ".join(r.get("signals") or [])
            has_bbox = isinstance(r.get("bbox"), list) and len(r["bbox"]) == 4
            bbox_tag = " [bbox]" if has_bbox else " [no-bbox]"
            btn_label = f"📍 {pid} (Page {pno}){sec}{bbox_tag}"
            if st.button(btn_label, key=f"cite_{msg_idx}_{r_idx}"):
                st.session_state.active_pdf = str(RAW_PDFS / pid)
                st.session_state.active_page = pno
                st.session_state.active_bbox = r.get("bbox")
                st.session_state.active_section = r.get("section") or ""
                log_event(
                    "ui.citation_click",
                    "ok",
                    paper=pid,
                    page=pno,
                    has_bbox=has_bbox,
                    bbox=r.get("bbox"),
                )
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
        run_id = new_run_id("query")
        set_run_id(run_id)
        t_q = time.perf_counter()

        st.session_state.messages.append({"role": "user", "content": query})
        with st.chat_message("user"):
            st.markdown(query)

        with st.chat_message("assistant"):
            if is_hybrid_server_online() and settings.vram_swap:
                with st.spinner("Stopping warm HybridServer to free VRAM..."):
                    stop_hybrid_server()
            if not is_server_online():
                with st.spinner("Starting local LLM server..."):
                    start_llm_server(timeout=45)

            t_ret = time.perf_counter()
            payload = retriever.retrieve(query, top_k=top_k_val, rerank=rerank_val, decompose=decompose_val)
            ret_ms = round((time.perf_counter() - t_ret) * 1000, 1)

            box = st.empty()
            output = ""
            for token in synthesizer.stream_response(
                payload,
                max_context_chars=ctx_budget_val,
                disable_thinking=strip_think_val,
                temperature=temp_val,
            ):
                output += token
                box.markdown(output + "▌")
            box.markdown(output)

            q_total_s = round(time.perf_counter() - t_q, 2)
            log_event(
                "ui.query_complete",
                "ok",
                run_id=run_id,
                include_hw=True,
                retrieval_ms=ret_ms,
                elapsed_ms=round(q_total_s * 1000, 1),
                store=retriever.store_name,
                mode=payload.get("mode"),
                hits=len(payload.get("records") or []),
            )
            save_report()
            st.session_state.last_query_summary = (
                f"Last Query: {q_total_s:.2f}s (retrieve {ret_ms}ms, {payload.get('mode')}, {retriever.store_name})"
            )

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
        img, cur_page, total_pages, bbox_info = render_page(
            pdf_path, st.session_state.active_page, st.session_state.active_bbox
        )
        sec_note = f" · {st.session_state.active_section}" if st.session_state.active_section else ""
        bbox_note = (
            f" · Box `{bbox_info.get('px')}`"
            if bbox_info["drawn"]
            else (" · ⚠️ No valid bbox on this hit" if bbox_info["present"] else " · No bbox")
        )
        st.caption(f"**{Path(pdf_path).name}** — Page {cur_page} / {total_pages}{sec_note}{bbox_note}")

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

# Exhaustive Diagnostics & Report Drawer
st.write("---")
with st.expander("Diagnostics, Timings & Exhaustive Report (`data/logs/`)", expanded=False):
    report_md = build_markdown_report(limit_runs=6, include_probe=True, include_raw_tail=100)
    raw_jsonl = EVENTS_FILE.read_text(encoding="utf-8", errors="replace") if EVENTS_FILE.exists() else ""

    b1, b2, b3 = st.columns(3)
    b1.download_button(
        "Download Report (.md)",
        data=report_md.encode("utf-8"),
        file_name="litgraph_diagnostic_report.md",
        mime="text/markdown",
        use_container_width=True,
    )
    b2.download_button(
        "Download Raw Events (.jsonl)",
        data=raw_jsonl.encode("utf-8"),
        file_name="diagnostics.jsonl",
        mime="application/x-ndjson",
        use_container_width=True,
    )
    if b3.button("Clear All Logs", use_container_width=True):
        removed = clear_logs()
        st.session_state.last_upload_log = ""
        st.session_state.last_upload_summary = ""
        st.session_state.last_query_summary = ""
        st.toast(f"Cleared {removed} log file(s).")
        st.rerun()

    if st.session_state.last_upload_log:
        st.markdown("**Last Upload Streamed Console Log**")
        st.code(st.session_state.last_upload_log, language="text")

    st.markdown("**Full Paste-Ready Report (`data/logs/latest_report.md`)**")
    st.code(report_md, language="markdown")
