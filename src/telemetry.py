"""Structured JSONL telemetry, HW snapshots, env probe, and Markdown report builder."""

from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.request
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from src.paths import DOCLING_CACHE, LOCAL_GRAPH_DIR, LOGS_DIR, RAW_PDFS, ensure_dirs

EVENTS_FILE = LOGS_DIR / "diagnostics.jsonl"
PROBE_FILE = LOGS_DIR / "latest_probe.json"
REPORT_FILE = LOGS_DIR / "latest_report.md"


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="milliseconds")


def new_run_id(prefix: str = "run") -> str:
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    return f"{prefix}_{stamp}_{uuid.uuid4().hex[:6]}"


def active_run_id() -> str:
    return os.environ.get("LITGRAPH_RUN_ID", "global")


def set_run_id(run_id: str | None) -> None:
    if run_id:
        os.environ["LITGRAPH_RUN_ID"] = run_id
    else:
        os.environ.pop("LITGRAPH_RUN_ID", None)


def _win_ram_snapshot() -> dict[str, Any]:
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", ctypes.wintypes.DWORD),
            ("dwMemoryLoad", ctypes.wintypes.DWORD),
            ("ullTotalPhys", ctypes.c_ulonglong),
            ("ullAvailPhys", ctypes.c_ulonglong),
            ("ullTotalPageFile", ctypes.c_ulonglong),
            ("ullAvailPageFile", ctypes.c_ulonglong),
            ("ullTotalVirtual", ctypes.c_ulonglong),
            ("ullAvailVirtual", ctypes.c_ulonglong),
            ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
        ]

    stat = MEMORYSTATUSEX()
    stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
        total = stat.ullTotalPhys / (1024 ** 2)
        avail = stat.ullAvailPhys / (1024 ** 2)
        return {
            "ram_total_mb": round(total, 1),
            "ram_used_mb": round(total - avail, 1),
            "ram_free_mb": round(avail, 1),
            "ram_pct": int(stat.dwMemoryLoad),
        }
    return {}


def _win_process_rss_mb() -> float | None:
    class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.wintypes.DWORD),
            ("PageFaultCount", ctypes.wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    try:
        k32 = ctypes.windll.kernel32
        psapi = ctypes.windll.psapi
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        psapi.GetProcessMemoryInfo.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(PROCESS_MEMORY_COUNTERS),
            ctypes.wintypes.DWORD,
        ]
        psapi.GetProcessMemoryInfo.restype = ctypes.wintypes.BOOL
        handle = k32.GetCurrentProcess()
        pmc = PROCESS_MEMORY_COUNTERS()
        pmc.cb = ctypes.sizeof(pmc)
        if psapi.GetProcessMemoryInfo(handle, ctypes.byref(pmc), pmc.cb):
            return round(pmc.WorkingSetSize / (1024 ** 2), 1)
    except Exception:
        pass
    return None


def _hidden_win_kwargs() -> dict:
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {
        "creationflags": subprocess.CREATE_NO_WINDOW,
        "startupinfo": si,
    }


def snapshot_hw(*, include_gpu: bool = True) -> dict[str, Any]:
    """Capture a lightweight RAM / process RSS / power state / NVIDIA VRAM snapshot."""
    snap: dict[str, Any] = {}
    try:
        import psutil

        batt = psutil.sensors_battery()
        if batt is not None:
            snap["power_plugged"] = bool(batt.power_plugged)
            snap["battery_pct"] = round(float(batt.percent), 1)
        else:
            snap["power_plugged"] = None
            snap["battery_pct"] = None
    except Exception:
        snap["power_plugged"] = None
        snap["battery_pct"] = None

    if os.name == "nt":
        try:
            snap.update(_win_ram_snapshot())
            rss = _win_process_rss_mb()
            if rss is not None:
                snap["proc_rss_mb"] = rss
        except Exception:
            pass

    if include_gpu:
        smi = shutil.which("nvidia-smi")
        if smi:
            try:
                out = subprocess.check_output(
                    [
                        smi,
                        "--query-gpu=name,memory.used,memory.free,memory.total,utilization.gpu,temperature.gpu",
                        "--format=csv,noheader,nounits",
                    ],
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=2.5,
                    **_hidden_win_kwargs(),
                ).strip()
                if out:
                    parts = [p.strip() for p in out.splitlines()[0].split(",")]
                    if len(parts) >= 6:
                        snap["gpu_name"] = parts[0]
                        snap["vram_used_mb"] = int(parts[1]) if parts[1].isdigit() else parts[1]
                        snap["vram_free_mb"] = int(parts[2]) if parts[2].isdigit() else parts[2]
                        snap["vram_total_mb"] = int(parts[3]) if parts[3].isdigit() else parts[3]
                        snap["gpu_util_pct"] = int(parts[4]) if parts[4].isdigit() else parts[4]
                        snap["gpu_temp_c"] = int(parts[5]) if parts[5].isdigit() else parts[5]
            except Exception as exc:
                snap["gpu_probe_err"] = str(exc)
    return snap


def log_event(
    stage: str,
    event: str,
    *,
    run_id: str | None = None,
    source: str | None = None,
    include_hw: bool = False,
    **fields: Any,
) -> dict[str, Any]:
    """Append a single structured JSON event to data/logs/diagnostics.jsonl."""
    ensure_dirs()
    record: dict[str, Any] = {
        "ts": _now_iso(),
        "epoch_ms": int(time.time() * 1000),
        "pid": os.getpid(),
        "run_id": run_id or active_run_id(),
        "source": source or Path(sys.argv[0]).name if sys.argv else "python",
        "stage": stage,
        "event": event,
    }
    for k, v in fields.items():
        if isinstance(v, Path):
            record[k] = str(v)
        else:
            record[k] = v
    if include_hw:
        record["hw"] = snapshot_hw(include_gpu=True)

    try:
        with EVENTS_FILE.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
            fh.flush()
    except Exception:
        pass
    return record


def append_raw_log(run_id: str, line: str) -> None:
    """Append a raw stdout/stderr line for a given run_id."""
    ensure_dirs()
    log_path = LOGS_DIR / f"{run_id}.log"
    try:
        with log_path.open("a", encoding="utf-8", errors="replace") as fh:
            fh.write(line.rstrip("\r\n") + "\n")
            fh.flush()
    except Exception:
        pass


@contextmanager
def timed_span(
    stage: str,
    *,
    run_id: str | None = None,
    include_hw: bool = False,
    **meta: Any,
):
    """Measure elapsed ms and emit start/end (or error) events."""
    rid = run_id or active_run_id()
    t0 = time.perf_counter()
    hw_before = snapshot_hw(include_gpu=True) if include_hw else None
    result_meta: dict[str, Any] = {}
    log_event(stage, "start", run_id=rid, **meta, **({"hw_before": hw_before} if hw_before else {}))
    try:
        yield result_meta
    except Exception as exc:
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
        payload: dict[str, Any] = {
            **meta,
            **result_meta,
            "elapsed_ms": elapsed_ms,
            "status": "error",
            "error_type": type(exc).__name__,
            "error": str(exc),
            "traceback": traceback.format_exc()[-2000:],
        }
        if include_hw:
            payload["hw_after"] = snapshot_hw(include_gpu=True)
        log_event(stage, "end", run_id=rid, **payload)
        raise
    else:
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 1)
        payload = {
            **meta,
            **result_meta,
            "elapsed_ms": elapsed_ms,
            "status": "ok",
        }
        if include_hw:
            payload["hw_after"] = snapshot_hw(include_gpu=True)
        log_event(stage, "end", run_id=rid, **payload)


def tcp_probe(host: str, port: int, timeout: float = 1.0) -> dict[str, Any]:
    t0 = time.perf_counter()
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return {"host": host, "port": port, "open": True, "ms": round((time.perf_counter() - t0) * 1000, 1)}
    except Exception as exc:
        return {
            "host": host,
            "port": port,
            "open": False,
            "ms": round((time.perf_counter() - t0) * 1000, 1),
            "error": f"{type(exc).__name__}: {exc}",
        }


def run_probe(*, save: bool = True) -> dict[str, Any]:
    """Run a non-destructive diagnostic probe across runtimes, DB, LLM, and corpus."""
    from src.config import get_settings

    ensure_dirs()
    s = get_settings()
    t0 = time.perf_counter()
    probe: dict[str, Any] = {
        "ts": _now_iso(),
        "platform": platform.platform(),
        "python": sys.version.split()[0],
        "python_exe": sys.executable,
        "hw": snapshot_hw(include_gpu=True),
        "config": {
            "profile": s.profile,
            "has_gpu": s.has_gpu,
            "vram_mb": s.vram_mb,
            "parser_mode": s.parser_mode,
            "vram_swap": s.vram_swap,
            "llama_server_bin": str(s.llama_server_bin) if s.llama_server_bin else None,
            "llama_server_exists": bool(s.llama_server_bin and s.llama_server_bin.exists()),
            "llm_model_path": str(s.llm_model_path) if s.llm_model_path else None,
            "llm_model_size_mb": round(s.llm_model_path.stat().st_size / (1024 ** 2), 1)
            if (s.llm_model_path and s.llm_model_path.exists())
            else None,
            "llm_base_url": s.llm_base_url,
            "llm_n_gpu_layers": s.llm_n_gpu_layers,
            "llm_ctx_size": s.llm_ctx_size,
            "llm_threads": s.llm_threads,
            "llm_flash_attn": s.llm_flash_attn,
            "disable_thinking": s.disable_thinking,
            "embedding_model": s.embedding_model,
            "top_k": s.top_k,
            "max_context_chars": s.max_context_chars,
            "neo4j_uri": s.neo4j_uri or "(unset)",
            "neo4j_user_set": bool(s.neo4j_user),
            "neo4j_password_set": bool(s.neo4j_password),
            "neo4j_bin": str(s.neo4j_bin) if s.neo4j_bin else None,
            "neo4j_bin_on_path": shutil.which("neo4j.bat") or shutil.which("neo4j"),
        },
        "runtimes": {},
        "neo4j": {},
        "llm_server": {},
        "corpus": {},
    }

    # Java check
    java_bin = shutil.which("java")
    if java_bin:
        try:
            jv = subprocess.run([java_bin, "-version"], capture_output=True, text=True, timeout=5, **_hidden_win_kwargs())
            ver_line = ((jv.stderr or "") + "\n" + (jv.stdout or "")).strip().splitlines()[0]
            probe["runtimes"]["java"] = {"path": java_bin, "version": ver_line}
        except Exception as exc:
            probe["runtimes"]["java"] = {"path": java_bin, "error": str(exc)}
    else:
        probe["runtimes"]["java"] = {"path": None, "error": "java not on PATH"}

    # Package versions
    for pkg in ("opendataloader_pdf", "pymupdf", "fastembed", "neo4j", "streamlit", "torch", "docling"):
        try:
            t_imp = time.perf_counter()
            mod = __import__(pkg)
            info: dict[str, Any] = {
                "version": getattr(mod, "__version__", "installed"),
                "import_ms": round((time.perf_counter() - t_imp) * 1000, 1),
            }
            if pkg == "opendataloader_pdf":
                info["has_hybrid_server"] = hasattr(mod, "HybridServer")
            if pkg == "torch":
                info["cuda_available"] = bool(mod.cuda.is_available())
                if mod.cuda.is_available():
                    info["cuda_version"] = mod.version.cuda
            probe["runtimes"][pkg] = info
        except Exception as exc:
            probe["runtimes"][pkg] = {"error": f"{type(exc).__name__}: {exc}"}

    # Neo4j check
    if not (s.neo4j_uri and s.neo4j_user and s.neo4j_password):
        probe["neo4j"] = {"configured": False, "reason": "NEO4J_URI/USER/PASSWORD incomplete"}
    else:
        parsed = urlparse(s.neo4j_uri)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 7687
        tcp_primary = tcp_probe(host, port, timeout=1.0)
        tcp_ipv4 = tcp_probe("127.0.0.1", port, timeout=0.5) if (not tcp_primary["open"] and host == "localhost") else None
        probe["neo4j"] = {
            "configured": True,
            "uri": s.neo4j_uri,
            "tcp_primary": tcp_primary,
            "tcp_ipv4_fallback": tcp_ipv4,
        }
        if tcp_primary["open"] or (tcp_ipv4 and tcp_ipv4["open"]):
            t_auth = time.perf_counter()
            try:
                from neo4j import GraphDatabase

                driver = GraphDatabase.driver(
                    s.neo4j_uri,
                    auth=(s.neo4j_user, s.neo4j_password),
                    connection_timeout=3.0,
                    connection_acquisition_timeout=5.0,
                )
                driver.verify_connectivity()
                with driver.session() as sess:
                    papers = [r["id"] for r in sess.run("MATCH (p:Paper) RETURN p.id AS id")]
                    c_cnt = sess.run("MATCH (c:Chunk) RETURN count(c) AS n").single()["n"]
                    t_cnt = sess.run("MATCH (t:Table) RETURN count(t) AS n").single()["n"]
                driver.close()
                probe["neo4j"]["auth_ok"] = True
                probe["neo4j"]["auth_ms"] = round((time.perf_counter() - t_auth) * 1000, 1)
                probe["neo4j"]["papers"] = sorted(papers)
                probe["neo4j"]["chunk_count"] = c_cnt
                probe["neo4j"]["table_count"] = t_cnt
            except Exception as exc:
                probe["neo4j"]["auth_ok"] = False
                probe["neo4j"]["auth_ms"] = round((time.perf_counter() - t_auth) * 1000, 1)
                probe["neo4j"]["error"] = f"{type(exc).__name__}: {exc}"

    # LLM server check
    tcp_llm = tcp_probe(s.llm_host, s.llm_port, timeout=1.0)
    probe["llm_server"]["tcp"] = tcp_llm
    if tcp_llm["open"]:
        for path in ("/health", "/v1/models"):
            t_req = time.perf_counter()
            try:
                with urllib.request.urlopen(f"http://{s.llm_host}:{s.llm_port}{path}", timeout=3) as resp:
                    body = resp.read().decode("utf-8", errors="replace")[:400]
                    probe["llm_server"][path] = {
                        "status": resp.status,
                        "ms": round((time.perf_counter() - t_req) * 1000, 1),
                        "body": body,
                    }
            except urllib.error.HTTPError as exc:
                probe["llm_server"][path] = {
                    "status": exc.code,
                    "ms": round((time.perf_counter() - t_req) * 1000, 1),
                    "error": str(exc),
                }
            except Exception as exc:
                probe["llm_server"][path] = {
                    "ms": round((time.perf_counter() - t_req) * 1000, 1),
                    "error": f"{type(exc).__name__}: {exc}",
                }

    # Corpus & BBox Audit
    raw_pdfs = sorted(RAW_PDFS.glob("*.pdf"))
    caches = sorted(DOCLING_CACHE.glob("*.json"))
    cache_audit: list[dict[str, Any]] = []
    for cf in caches:
        try:
            d = json.loads(cf.read_text(encoding="utf-8"))
            chunks = d.get("text_chunks") or []
            tables = d.get("tables") or []
            figs = d.get("figures") or []
            c_bbox = sum(1 for c in chunks if isinstance(c.get("bbox"), list) and len(c["bbox"]) == 4)
            t_bbox = sum(1 for t in tables if isinstance(t.get("bbox"), list) and len(t["bbox"]) == 4)
            cache_audit.append(
                {
                    "file": d.get("file_name", cf.name),
                    "parser_mode": d.get("parser_mode", "legacy/unknown"),
                    "chunks": len(chunks),
                    "chunks_with_bbox": c_bbox,
                    "tables": len(tables),
                    "tables_with_bbox": t_bbox,
                    "figures": len(figs),
                    "sample_bbox": next((c["bbox"] for c in chunks if c.get("bbox")), None),
                }
            )
        except Exception as exc:
            cache_audit.append({"file": cf.name, "error": str(exc)})

    local_store_path = LOCAL_GRAPH_DIR / "store.json"
    local_info: dict[str, Any] = {"exists": local_store_path.exists()}
    if local_store_path.exists():
        local_info["size_mb"] = round(local_store_path.stat().st_size / (1024 ** 2), 2)
        try:
            ld = json.loads(local_store_path.read_text(encoding="utf-8"))
            local_info["papers"] = sorted((ld.get("papers") or {}).keys())
            local_info["chunks"] = len(ld.get("chunks") or [])
            local_info["tables"] = len(ld.get("tables") or [])
            local_info["figures"] = len(ld.get("figures") or [])
        except Exception as exc:
            local_info["error"] = str(exc)

    probe["corpus"] = {
        "raw_pdfs": [{"name": p.name, "size_mb": round(p.stat().st_size / (1024 ** 2), 2)} for p in raw_pdfs],
        "cache_audit": cache_audit,
        "local_store": local_info,
    }
    probe["probe_elapsed_ms"] = round((time.perf_counter() - t0) * 1000, 1)

    if save:
        PROBE_FILE.write_text(json.dumps(probe, indent=2, ensure_ascii=False), encoding="utf-8")
        log_event("probe", "complete", run_id=new_run_id("probe"), probe_elapsed_ms=probe["probe_elapsed_ms"])
        REPORT_FILE.write_text(build_markdown_report(), encoding="utf-8")
    return probe


def load_events(*, max_events: int = 2000) -> list[dict[str, Any]]:
    if not EVENTS_FILE.exists():
        return []
    lines = EVENTS_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
    out: list[dict[str, Any]] = []
    for line in lines[-max_events:]:
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except Exception:
            continue
    return out


def _fmt_hw(hw: dict[str, Any] | None) -> str:
    if not hw:
        return ""
    bits = []
    if hw.get("power_plugged") is True:
        pct = hw.get("battery_pct")
        bits.append(f"AC ({pct}%)" if pct is not None else "AC")
    elif hw.get("power_plugged") is False:
        pct = hw.get("battery_pct")
        bits.append(f"Battery ({pct}%)" if pct is not None else "Battery")
    if "vram_used_mb" in hw and "vram_total_mb" in hw:
        bits.append(f"VRAM {hw['vram_used_mb']}/{hw['vram_total_mb']}MB")
    if "ram_used_mb" in hw and "ram_total_mb" in hw:
        bits.append(f"RAM {hw['ram_used_mb']}/{hw['ram_total_mb']}MB ({hw.get('ram_pct', '?')}%)")
    if "proc_rss_mb" in hw:
        bits.append(f"RSS {hw['proc_rss_mb']}MB")
    if "gpu_temp_c" in hw:
        bits.append(f"{hw['gpu_temp_c']}C")
    return " · ".join(bits)


def build_markdown_report(
    *,
    limit_runs: int = 6,
    include_probe: bool = True,
    include_raw_tail: int = 120,
) -> str:
    """Render an exhaustive paste-ready Markdown diagnostic report."""
    lines: list[str] = [
        "# LitGraph Diagnostic Report",
        f"Generated: `{_now_iso()}`",
        "",
    ]

    if include_probe and PROBE_FILE.exists():
        try:
            p = json.loads(PROBE_FILE.read_text(encoding="utf-8"))
            cfg = p.get("config", {})
            lines.extend([
                "## Environment & Probe Snapshot",
                f"- **Probe Time:** `{p.get('ts')}` (`{p.get('probe_elapsed_ms')} ms`)",
                f"- **OS / Python:** `{p.get('platform')}` | Python `{p.get('python')}`",
                f"- **Hardware:** `{_fmt_hw(p.get('hw'))}` ({(p.get('hw') or {}).get('gpu_name', 'no GPU')})",
                f"- **Profile:** `{cfg.get('profile')}` | Parser: `{cfg.get('parser_mode')}` | VRAM Swap: `{cfg.get('vram_swap')}` | Top-K: `{cfg.get('top_k')}` | Max Context: `{cfg.get('max_context_chars')}`",
                f"- **LLM Model:** `{cfg.get('llm_model_path')}` (`{cfg.get('llm_model_size_mb')} MB`) | URL: `{cfg.get('llm_base_url')}` | ngl=`{cfg.get('llm_n_gpu_layers')}` ctx=`{cfg.get('llm_ctx_size')}` fa=`{cfg.get('llm_flash_attn')}`",
                f"- **Java:** `{json.dumps(p.get('runtimes', {}).get('java'))}`",
                f"- **OpenDataLoader:** `{json.dumps(p.get('runtimes', {}).get('opendataloader_pdf'))}`",
                f"- **PyTorch:** `{json.dumps(p.get('runtimes', {}).get('torch'))}`",
                f"- **Neo4j:** `{json.dumps(p.get('neo4j'))}`",
                f"- **LLM Server:** `{json.dumps(p.get('llm_server'))}`",
                "",
                "### Corpus & BBox Audit",
                "| File | Mode | Chunks (with bbox) | Tables (with bbox) | Figs | Sample BBox |",
                "| :--- | :--- | :---: | :---: | :---: | :--- |",
            ])
            for c in (p.get("corpus", {}).get("cache_audit") or []):
                if "error" in c:
                    lines.append(f"| `{c['file']}` | ERROR | {c['error']} | - | - | - |")
                else:
                    lines.append(
                        f"| `{c['file']}` | `{c['parser_mode']}` | {c['chunks']} ({c['chunks_with_bbox']}) | "
                        f"{c['tables']} ({c['tables_with_bbox']}) | {c['figures']} | `{c['sample_bbox']}` |"
                    )
            ls = p.get("corpus", {}).get("local_store", {})
            lines.append(
                f"\nLocal Store: exists=`{ls.get('exists')}`, size=`{ls.get('size_mb')} MB`, "
                f"papers=`{ls.get('papers')}`, chunks=`{ls.get('chunks')}`, tables=`{ls.get('tables')}`, figs=`{ls.get('figures')}`"
            )
            lines.append("")
        except Exception as exc:
            lines.append(f"_Could not load probe JSON: {exc}_\n")

    events = load_events(max_events=2500)
    if not events:
        lines.append("_No diagnostic events recorded yet._")
        return "\n".join(lines)

    # Group by run_id preserving chronological appearance (newest last -> reverse for report)
    grouped: dict[str, list[dict[str, Any]]] = {}
    order: list[str] = []
    for ev in events:
        rid = ev.get("run_id", "global")
        if rid not in grouped:
            grouped[rid] = []
            order.append(rid)
        grouped[rid].append(ev)

    recent_ids = list(reversed(order[-limit_runs:]))
    lines.append(f"## Recent Runs ({len(recent_ids)} of {len(order)})")

    latest_upload_rid: str | None = None
    for rid in recent_ids:
        if rid.startswith("upload_") and latest_upload_rid is None:
            latest_upload_rid = rid
        evs = grouped[rid]
        t_start = evs[0].get("epoch_ms", 0)
        t_end = evs[-1].get("epoch_ms", 0)
        span_s = round((t_end - t_start) / 1000, 2)
        lines.append(f"\n### `{rid}` (~{span_s}s span, {len(evs)} events)")
        lines.append("| +s | Stage | Event | Elapsed (ms) | Status | Key Details |")
        lines.append("| ---: | :--- | :--- | ---: | :--- | :--- |")
        for ev in evs:
            if ev.get("event") == "start":
                continue
            rel = round((ev.get("epoch_ms", t_start) - t_start) / 1000, 2)
            el = ev.get("elapsed_ms", "")
            status = ev.get("status", "")
            skip = {"ts", "epoch_ms", "pid", "run_id", "source", "stage", "event", "elapsed_ms", "status", "traceback"}
            details = {k: v for k, v in ev.items() if k not in skip}
            if "hw_after" in details:
                details["hw_after"] = _fmt_hw(details["hw_after"])
            if "hw" in details:
                details["hw"] = _fmt_hw(details["hw"])
            det_str = json.dumps(details, ensure_ascii=False, default=str)
            if len(det_str) > 260:
                det_str = det_str[:260] + "..."
            det_str = det_str.replace("|", "\\|").replace("\n", " ")
            lines.append(f"| {rel:.2f} | `{ev.get('stage')}` | `{ev.get('event')}` | {el} | `{status}` | `{det_str}` |")

        # Append any tracebacks in full
        for ev in evs:
            if ev.get("traceback"):
                lines.append(f"\n**Traceback ({ev.get('stage')}):**\n```text\n{ev['traceback']}\n```")

    # Embed raw subprocess log tail for the most recent upload
    if latest_upload_rid:
        log_path = LOGS_DIR / f"{latest_upload_rid}.log"
        if log_path.exists():
            raw_lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
            tail = raw_lines[-include_raw_tail:]
            lines.extend([
                "",
                f"## Raw Upload Log Tail (`{log_path.name}`, showing last {len(tail)}/{len(raw_lines)} lines)",
                "```text",
                *tail,
                "```",
            ])

    return "\n".join(lines)


def save_report() -> Path:
    ensure_dirs()
    REPORT_FILE.write_text(build_markdown_report(), encoding="utf-8")
    return REPORT_FILE


def clear_logs() -> int:
    ensure_dirs()
    removed = 0
    for p in LOGS_DIR.glob("*"):
        if p.is_file():
            p.unlink(missing_ok=True)
            removed += 1
    return removed


def main() -> int:
    parser = argparse.ArgumentParser(description="LitGraph Diagnostics & Telemetry CLI")
    parser.add_argument("--probe", action="store_true", help="Run full environment/DB/LLM/corpus probe")
    parser.add_argument("--report", action="store_true", help="Print & save latest Markdown report")
    parser.add_argument("--clear", action="store_true", help="Delete all files in data/logs/")
    args = parser.parse_args()

    if args.clear:
        n = clear_logs()
        print(f"Cleared {n} log file(s) from {LOGS_DIR}.")
        return 0
    if args.probe:
        run_probe(save=True)
    if args.report or args.probe:
        path = save_report()
        print(path.read_text(encoding="utf-8"))
        return 0

    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
