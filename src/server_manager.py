"""Profile-aware lifecycle controller for local llama-server with telemetry."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import time
import urllib.error
import urllib.request
from functools import lru_cache
from pathlib import Path

from src.config import MODELS_DIR, get_settings
from src.paths import LOGS_DIR, ensure_dirs
from src.telemetry import log_event, timed_span

SERVER_BAT = MODELS_DIR / "start_server.bat"
LLAMA_LOG = LOGS_DIR / "llama_server.log"

_LAST_ROUTER_MODEL_ID: str | None = None


NORMAL_PRIORITY_CLASS = 0x00000020
_PROCESS_SET_INFORMATION = 0x0200
_PROCESS_POWER_THROTTLING = 4
_PROCESS_POWER_THROTTLING_CURRENT_VERSION = 1
_PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1


def disable_ecoqos_and_set_normal_priority(
    pid: int | None = None,
    *,
    handle: int | None = None,
) -> dict[str, object]:
    """Opt out of Windows EcoQoS power throttling and set NORMAL_PRIORITY_CLASS.

    Gracefully returns supported=False on non-Windows platforms or if the Win32
    API is unavailable on older builds.
    """
    if os.name != "nt":
        return {
            "supported": False,
            "platform": os.name,
            "ecoqos_disabled": False,
            "priority_set": False,
        }

    result: dict[str, object] = {
        "supported": True,
        "platform": "nt",
        "ecoqos_disabled": False,
        "priority_set": False,
        "target": f"pid:{pid}" if pid is not None else ("handle" if handle is not None else "self"),
    }
    errors: list[str] = []
    close_handle = False
    h_proc = 0
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        if handle:
            h_proc = int(handle)
        elif pid is not None:
            h_proc = int(kernel32.OpenProcess(_PROCESS_SET_INFORMATION, False, int(pid)))
            close_handle = bool(h_proc)
        else:
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            h_proc = int(kernel32.GetCurrentProcess())

        if not h_proc:
            result["errors"] = [f"no_handle:winerr={ctypes.get_last_error()}"]
            return result

        # 1. Disable EcoQoS (Power Throttling execution speed bit)
        try:
            class PROCESS_POWER_THROTTLING_STATE(ctypes.Structure):
                _fields_ = [
                    ("Version", wintypes.ULONG),
                    ("ControlMask", wintypes.ULONG),
                    ("StateMask", wintypes.ULONG),
                ]

            ppt = PROCESS_POWER_THROTTLING_STATE(
                Version=_PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                ControlMask=_PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                StateMask=0,
            )
            ok_qos = bool(
                kernel32.SetProcessInformation(
                    wintypes.HANDLE(h_proc),
                    _PROCESS_POWER_THROTTLING,
                    ctypes.byref(ppt),
                    ctypes.sizeof(ppt),
                )
            )
            result["ecoqos_disabled"] = ok_qos
            if not ok_qos:
                errors.append(f"SetProcessInformation:winerr={ctypes.get_last_error()}")
        except Exception as exc:
            errors.append(f"SetProcessInformation:{type(exc).__name__}:{exc}")

        # 2. Enforce NORMAL_PRIORITY_CLASS
        try:
            ok_prio = bool(kernel32.SetPriorityClass(wintypes.HANDLE(h_proc), NORMAL_PRIORITY_CLASS))
            result["priority_set"] = ok_prio
            if not ok_prio:
                errors.append(f"SetPriorityClass:winerr={ctypes.get_last_error()}")
        except Exception as exc:
            errors.append(f"SetPriorityClass:{type(exc).__name__}:{exc}")

        if close_handle and h_proc:
            kernel32.CloseHandle(wintypes.HANDLE(h_proc))
    except Exception as exc:
        errors.append(f"ctypes:{type(exc).__name__}:{exc}")

    if errors:
        result["errors"] = errors
    return result


def hidden_subprocess_kwargs() -> dict:
    """Return Windows subprocess kwargs that suppress console windows and enforce NORMAL priority."""
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {
        "creationflags": subprocess.CREATE_NO_WINDOW | NORMAL_PRIORITY_CLASS,
        "startupinfo": si,
    }


_hidden_win_kwargs = hidden_subprocess_kwargs


@lru_cache(maxsize=4)
def _server_help_text(binary: str) -> str:
    try:
        proc = subprocess.run(
            [binary, "--help"],
            capture_output=True,
            text=True,
            timeout=10,
            **hidden_subprocess_kwargs(),
        )
        return (proc.stdout or "") + "\n" + (proc.stderr or "")
    except Exception:
        return ""


@lru_cache(maxsize=8)
def _supports_router_mode_cached(resolved_binary: str) -> bool:
    help_text = _server_help_text(resolved_binary)
    return "--models-dir" in help_text


def supports_router_mode(exe_path: str | Path | None = None) -> bool:
    """Return True if the installed llama-server binary advertises router mode (--models-dir)."""
    try:
        if exe_path is None:
            bin_path = get_settings().llama_server_bin
            if not bin_path:
                return False
            resolved = str(bin_path.resolve())
        else:
            p = Path(exe_path)
            if not p.exists():
                return False
            resolved = str(p.resolve())
        return _supports_router_mode_cached(resolved)
    except Exception:
        return False


def router_mode_enabled(exe_path: str | Path | None = None) -> bool:
    """Return True when router mode is supported and not disabled via LITGRAPH_ROUTER_MODE=0."""
    if os.getenv("LITGRAPH_ROUTER_MODE", "").strip() == "0":
        return False
    s = get_settings()
    if not s.llm_model_path or not MODELS_DIR.exists():
        return False
    return supports_router_mode(exe_path or s.llama_server_bin)


def _http_json(
    method: str,
    url: str,
    payload: dict | None = None,
    *,
    timeout: float = 5.0,
) -> tuple[int, dict | list | None]:
    data = None
    headers: dict[str, str] = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace").strip()
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace").strip()
            return exc.code, (json.loads(raw) if raw else None)
        except Exception:
            return exc.code, None
    except Exception:
        return 0, None


def _list_router_models(host: str | None = None, port: int | None = None) -> list[dict]:
    s = get_settings()
    h = host or s.llm_host
    p = port or s.llm_port
    status, body = _http_json("GET", f"http://{h}:{p}/models", timeout=3.0)
    if status == 200 and isinstance(body, dict) and isinstance(body.get("data"), list):
        return [m for m in body["data"] if isinstance(m, dict)]
    if status == 200 and isinstance(body, list):
        return [m for m in body if isinstance(m, dict)]
    return []


def _extract_model_state(entry: dict) -> str:
    st = entry.get("status")
    if isinstance(st, dict):
        return str(st.get("value") or "").lower()
    if isinstance(st, str):
        return st.lower()
    return ""


def resolve_router_model_id(
    preferred: str | None = None,
    *,
    host: str | None = None,
    port: int | None = None,
    refresh: bool = False,
) -> str:
    """Resolve the exact model ID exposed by llama-server router mode (cached)."""
    global _LAST_ROUTER_MODEL_ID
    s = get_settings()
    fallback = (preferred or s.llm_model_name or "local-model").strip()
    if not router_mode_enabled():
        return fallback
    if _LAST_ROUTER_MODEL_ID and not refresh and preferred is None:
        return _LAST_ROUTER_MODEL_ID

    models = _list_router_models(host=host, port=port)
    if not models:
        return _LAST_ROUTER_MODEL_ID or fallback

    candidates = [str(m.get("id") or "") for m in models if m.get("id")]
    if not candidates:
        return _LAST_ROUTER_MODEL_ID or fallback

    targets = [fallback]
    if s.llm_model_path:
        targets.extend([s.llm_model_path.stem, s.llm_model_path.name])
    targets_low = [t.lower() for t in targets if t]

    for cid in candidates:
        if cid in targets or cid.lower() in targets_low:
            _LAST_ROUTER_MODEL_ID = cid
            return cid
    for cid in candidates:
        clow = cid.lower()
        cstem = Path(cid).stem.lower()
        if any(clow == t or cstem == t or t in clow for t in targets_low):
            _LAST_ROUTER_MODEL_ID = cid
            return cid

    _LAST_ROUTER_MODEL_ID = candidates[0]
    return candidates[0]


def get_active_model_id() -> str:
    """Return the exact model ID to pass to chat/completion requests."""
    if router_mode_enabled():
        return resolve_router_model_id()
    return get_settings().llm_model_name


def get_model_status(
    model_id: str | None = None,
    *,
    host: str | None = None,
    port: int | None = None,
) -> str | None:
    """Return 'loaded' | 'loading' | 'unloaded' | None from GET /models."""
    target = model_id or resolve_router_model_id(host=host, port=port, refresh=True)
    for entry in _list_router_models(host=host, port=port):
        if str(entry.get("id") or "") == target:
            return _extract_model_state(entry) or None
    return None


def _build_llama_cmd() -> list[str] | None:
    s = get_settings()
    if not s.llama_server_bin or not s.llm_model_path:
        return None

    binary = str(s.llama_server_bin.resolve())
    help_text = _server_help_text(binary)
    ngl = s.llm_n_gpu_layers
    threads = s.llm_threads
    if s.hardware_profile == "cpu_8gb":
        threads = min(threads, min(6, max(2, (os.cpu_count() or 4) // 2)))

    use_router = router_mode_enabled(binary)
    cmd = [binary]
    if use_router:
        cmd.extend([
            "--models-dir", str(MODELS_DIR.resolve()),
            "--models-max", "1",
        ])
    else:
        cmd.extend(["-m", str(s.llm_model_path.resolve())])

    cmd.extend([
        "--host", s.llm_host,
        "--port", str(s.llm_port),
        "-c", str(s.llm_ctx_size),
        "-ngl", str(ngl),
        "-t", str(threads),
        "-np", "1",
        "-b", "512",
        "-ub", "256",
    ])

    if ngl > 0 and s.llm_flash_attn:
        if "--flash-attn [on|off|auto]" in help_text or "flash-attn [on" in help_text:
            cmd.extend(["-fa", "on"])
        elif "-fa" in help_text or "--flash-attn" in help_text:
            cmd.append("-fa")
        if "--cache-type-k" in help_text or "-ctk" in help_text:
            cmd.extend(["-ctk", "q8_0", "-ctv", "q8_0"])

    if s.disable_thinking and "--reasoning-budget" in help_text:
        cmd.extend(["--reasoning-budget", "0"])

    if "--cache-reuse" in help_text:
        cmd.extend(["--cache-reuse", "256"])

    return cmd


def is_server_online(host: str | None = None, port: int | None = None) -> bool:
    """Return True when llama-server is listening AND ready to serve requests."""
    s = get_settings()
    h = host or s.llm_host
    p = port or s.llm_port

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        if sock.connect_ex((h, p)) != 0:
            return False

    for path in ("/health", "/v1/models"):
        try:
            with urllib.request.urlopen(f"http://{h}:{p}{path}", timeout=2) as resp:
                if resp.status == 200:
                    return True
        except urllib.error.HTTPError as exc:
            if exc.code == 503:
                return False
        except Exception:
            continue
    return True


def wait_for_server(
    host: str | None = None,
    port: int | None = None,
    timeout: int = 45,
) -> bool:
    """Poll llama-server at 250ms intervals until healthy or timeout expires."""
    start = time.perf_counter()
    polls = 0
    while (time.perf_counter() - start) < timeout:
        polls += 1
        if is_server_online(host, port):
            log_event(
                "llm.wait_ready",
                "ready",
                polls=polls,
                elapsed_ms=round((time.perf_counter() - start) * 1000, 1),
            )
            return True
        time.sleep(0.25)
    log_event("llm.wait_ready", "timeout", polls=polls, timeout_s=timeout, status="error")
    return False


def _wait_for_port_closed(host: str, port: int, *, timeout: float = 2.5) -> bool:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.15)
            if sock.connect_ex((host, port)) != 0:
                return True
        time.sleep(0.15)
    return False


def stop_llm_server() -> None:
    """Terminate llama-server and wait for its port to close + brief VRAM settle."""
    s = get_settings()
    with timed_span("llm.stop", include_hw=True) as meta:
        if os.name == "nt":
            try:
                res = subprocess.run(
                    ["taskkill", "/F", "/IM", "llama-server.exe", "/T"],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    **hidden_subprocess_kwargs(),
                )
                meta["taskkill_rc"] = res.returncode
                meta["taskkill_msg"] = ((res.stdout or "") + " " + (res.stderr or "")).strip()[:200]
            except subprocess.TimeoutExpired:
                meta["taskkill_rc"] = -1
                meta["taskkill_msg"] = "taskkill timed out after 10s"
        else:
            try:
                res = subprocess.run(["pkill", "-f", "llama-server"], capture_output=True, text=True, timeout=10)
                meta["pkill_rc"] = res.returncode
            except subprocess.TimeoutExpired:
                meta["pkill_rc"] = -1
        closed = _wait_for_port_closed(s.llm_host, s.llm_port, timeout=2.5)
        meta["port_closed"] = closed
        time.sleep(0.25)


def load_llm_model(model_id: str | None = None, timeout: int = 45) -> bool:
    """Load the configured model via router mode POST /models/load and wait until loaded."""
    s = get_settings()
    if not router_mode_enabled():
        return start_llm_server(timeout=timeout)
    if not is_server_online():
        return start_llm_server(timeout=timeout)

    target = resolve_router_model_id(model_id, refresh=True)
    current = get_model_status(target)
    if current == "loaded":
        log_event("llm.model_load", "already_loaded", model=target)
        return True

    with timed_span("llm.model_load", include_hw=True, model=target) as meta:
        code, body = _http_json(
            "POST",
            f"http://{s.llm_host}:{s.llm_port}/models/load",
            {"model": target},
            timeout=10.0,
        )
        meta["http_status"] = code
        if code not in (200, 202, 204):
            meta["response"] = str(body)[:200] if body is not None else None
            # Some router builds auto-load on demand or return 400 if already loading
            cur = get_model_status(target)
            if cur == "loaded":
                meta["loaded"] = True
                return True
            if code >= 400:
                meta["loaded"] = False
                return False

        deadline = time.perf_counter() + timeout
        while time.perf_counter() < deadline:
            st = get_model_status(target)
            if st == "loaded":
                meta["loaded"] = True
                return True
            time.sleep(0.25)
        meta["loaded"] = False
        meta["reason"] = "timeout"
        return False


def unload_llm_model(model_id: str | None = None, timeout: float = 15.0) -> bool:
    """Unload the active model via router mode POST /models/unload and wait until unloaded."""
    s = get_settings()
    if not router_mode_enabled():
        if is_server_online():
            stop_llm_server()
            return True
        return False
    if not is_server_online():
        log_event("llm.model_unload", "skipped", reason="server_offline")
        return False

    target = resolve_router_model_id(model_id, refresh=True)
    current = get_model_status(target)
    if current == "unloaded":
        log_event("llm.model_unload", "already_unloaded", model=target)
        return True

    with timed_span("llm.model_unload", include_hw=True, model=target) as meta:
        code, body = _http_json(
            "POST",
            f"http://{s.llm_host}:{s.llm_port}/models/unload",
            {"model": target},
            timeout=10.0,
        )
        meta["http_status"] = code
        if code not in (200, 202, 204):
            meta["response"] = str(body)[:200] if body is not None else None
            if get_model_status(target) == "unloaded":
                time.sleep(0.25)
                meta["unloaded"] = True
                return True
            meta["unloaded"] = False
            return False

        deadline = time.perf_counter() + timeout
        while time.perf_counter() < deadline:
            st = get_model_status(target)
            if st == "unloaded":
                time.sleep(0.25)
                meta["unloaded"] = True
                return True
            time.sleep(0.2)
        meta["unloaded"] = False
        meta["reason"] = "timeout"
        return False


def start_llm_server(timeout: int = 45) -> bool:
    """Boot llama-server silently using the active hardware profile (router mode when supported)."""
    use_router = router_mode_enabled()
    if is_server_online():
        if use_router:
            return load_llm_model(timeout=timeout)
        log_event("llm.start", "already_online")
        return True

    ensure_dirs()
    cmd = _build_llama_cmd()
    win_kw = hidden_subprocess_kwargs()

    with timed_span(
        "llm.start",
        include_hw=True,
        router_mode=use_router,
        cmd=" ".join(cmd) if cmd else str(SERVER_BAT),
    ) as meta:
        if cmd is not None:
            with open(LLAMA_LOG, "ab") as log_f:
                proc = subprocess.Popen(
                    cmd,
                    cwd=str(MODELS_DIR.resolve()),
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    shell=False,
                    **win_kw,
                )
            sched = disable_ecoqos_and_set_normal_priority(handle=int(getattr(proc, "_handle", 0)) or None)
            log_event("llm.scheduling", "ok" if sched.get("ecoqos_disabled") or sched.get("priority_set") else "noop", **sched)
            ok = wait_for_server(timeout=timeout)
            meta["online"] = ok
            if ok and use_router:
                loaded = load_llm_model(timeout=timeout)
                meta["model_loaded"] = loaded
                return loaded
            return ok

        if SERVER_BAT.exists():
            with open(LLAMA_LOG, "ab") as log_f:
                proc = subprocess.Popen(
                    [str(SERVER_BAT.resolve())],
                    cwd=str(SERVER_BAT.parent.resolve()),
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    shell=False,
                    **win_kw,
                )
            sched = disable_ecoqos_and_set_normal_priority(handle=int(getattr(proc, "_handle", 0)) or None)
            log_event("llm.scheduling", "ok" if sched.get("ecoqos_disabled") or sched.get("priority_set") else "noop", **sched)
            ok = wait_for_server(timeout=timeout)
            meta["online"] = ok
            meta["used_bat"] = True
            return ok

        meta["online"] = False
        meta["reason"] = "no_binary_or_bat"
        return False


def evict_for_ingestion(*, force: bool | None = None) -> bool:
    """Unload LLM when VRAM swap is enabled (prefers router /models/unload over taskkill)."""
    should_swap = get_settings().vram_swap if force is None else force
    if not should_swap:
        log_event("llm.evict", "skipped", reason="vram_swap_disabled")
        return False
    if router_mode_enabled():
        if unload_llm_model():
            return True
        # Fall back to stopping the process if unload failed
        if is_server_online():
            stop_llm_server()
            return True
        return False
    stop_llm_server()
    return True


def get_gpu_vram_info() -> dict[str, object]:
    """Probe live NVIDIA VRAM via Win32 nvml.dll (ctypes) with nvidia-smi fallback. Never raises."""
    if os.name == "nt":
        try:
            import ctypes

            class _NvmlMemory(ctypes.Structure):
                _fields_ = [
                    ("total", ctypes.c_ulonglong),
                    ("free", ctypes.c_ulonglong),
                    ("used", ctypes.c_ulonglong),
                ]

            nvml = None
            for dll_name in ("nvml.dll", r"C:\Windows\System32\nvml.dll"):
                try:
                    nvml = ctypes.WinDLL(dll_name)
                    break
                except OSError:
                    continue

            if nvml is not None:
                inited = False
                try:
                    nvml.nvmlInit_v2.restype = ctypes.c_int
                    rc = nvml.nvmlInit_v2()
                    if rc == 0:
                        inited = True
                        handle = ctypes.c_void_p()
                        nvml.nvmlDeviceGetHandleByIndex_v2.argtypes = [ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)]
                        nvml.nvmlDeviceGetHandleByIndex_v2.restype = ctypes.c_int
                        if nvml.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(handle)) == 0:
                            mem = _NvmlMemory()
                            nvml.nvmlDeviceGetMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.POINTER(_NvmlMemory)]
                            nvml.nvmlDeviceGetMemoryInfo.restype = ctypes.c_int
                            if nvml.nvmlDeviceGetMemoryInfo(handle, ctypes.byref(mem)) == 0:
                                return {
                                    "supported": True,
                                    "free_mb": int(mem.free // (1024 * 1024)),
                                    "total_mb": int(mem.total // (1024 * 1024)),
                                    "source": "nvml",
                                }
                finally:
                    if inited:
                        try:
                            nvml.nvmlShutdown()
                        except Exception:
                            pass
        except Exception:
            pass

    import shutil

    smi = shutil.which("nvidia-smi")
    if smi:
        try:
            out = subprocess.check_output(
                [smi, "--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
                **hidden_subprocess_kwargs(),
            ).strip()
            if out:
                first_line = out.splitlines()[0].strip()
                parts = [p.strip() for p in first_line.split(",")]
                if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
                    return {
                        "supported": True,
                        "free_mb": int(parts[0]),
                        "total_mb": int(parts[1]),
                        "source": "nvidia-smi",
                    }
        except Exception:
            pass

    return {
        "supported": False,
        "free_mb": None,
        "total_mb": None,
        "source": "unavailable",
    }


def _free_vram_mb() -> int | None:
    """Return free NVIDIA VRAM in MB if available, else None."""
    val = get_gpu_vram_info().get("free_mb")
    return int(val) if isinstance(val, (int, float)) else None


def choose_ingest_vram_tier(
    mode: str,
    *,
    min_vram_mb: int | None = None,
    llm_online: bool | None = None,
    file_count: int = 1,
) -> dict[str, object]:
    """3-tier VRAM lifecycle decision for uploads (keep_llm_cuda / keep_llm_cpu / evict_for_hybrid / evict_for_cuda_embed)."""
    if min_vram_mb is None:
        raw_env = os.getenv("LITGRAPH_KEEP_LLM_MIN_VRAM_MB", "750").strip()
        try:
            min_vram_mb = max(0, int(raw_env))
        except ValueError:
            min_vram_mb = 750

    vram = get_gpu_vram_info()
    free_mb = vram.get("free_mb")
    total_mb = vram.get("total_mb")
    is_online = is_server_online() if llm_online is None else bool(llm_online)
    mode_norm = (mode or "local").strip().lower()

    tier: str
    evict_llm: bool
    provider_mode: str
    gpu_mem_limit: int | None = None
    reason: str

    if mode_norm == "hybrid":
        tier = "evict_for_hybrid"
        evict_llm = True
        provider_mode = "cpu"
        reason = "hybrid_mode_requires_full_vram"
    elif is_online:
        evict_llm = False
        if isinstance(free_mb, int) and free_mb >= min_vram_mb:
            cap_mb = 512 if free_mb >= 800 else 384
            gpu_mem_limit = cap_mb * 1024 * 1024
            tier = "keep_llm_cuda"
            provider_mode = "cuda"
            reason = f"llm_online_free_{free_mb}mb_gte_{min_vram_mb}mb_bucket_{cap_mb}mb"
        elif file_count >= 4:
            # Large batch: unload LLM (~3s), embed on CUDA (~2s vs ~67s CPU), reload LLM (~13s)
            tier = "evict_for_cuda_embed"
            evict_llm = True
            provider_mode = "cuda"
            reason = f"llm_online_free_{free_mb}mb_lt_{min_vram_mb}mb_batch_{file_count}_promote_cuda"
        else:
            tier = "keep_llm_cpu"
            provider_mode = "cpu"
            reason = (
                "llm_online_vram_unknown"
                if free_mb is None
                else f"llm_online_free_{free_mb}mb_lt_{min_vram_mb}mb"
            )
    else:
        evict_llm = False
        if isinstance(free_mb, int) and free_mb >= min_vram_mb:
            cap_mb = 512 if free_mb >= 800 else 384
            gpu_mem_limit = cap_mb * 1024 * 1024
            tier = "keep_llm_cuda"
            provider_mode = "cuda"
            reason = f"llm_offline_free_{free_mb}mb_gte_{min_vram_mb}mb_bucket_{cap_mb}mb"
        else:
            tier = "keep_llm_cpu"
            provider_mode = "cpu"
            reason = (
                "llm_offline_vram_unknown"
                if free_mb is None
                else f"llm_offline_free_{free_mb}mb_lt_{min_vram_mb}mb"
            )

    decision: dict[str, object] = {
        "tier": tier,
        "mode": mode_norm,
        "llm_online": is_online,
        "evict_llm": evict_llm,
        "provider_mode": provider_mode,
        "gpu_mem_limit": gpu_mem_limit,
        "gpu_mem_limit_mb": round(gpu_mem_limit / (1024 * 1024), 1) if gpu_mem_limit else None,
        "min_vram_mb": min_vram_mb,
        "vram": vram,
        "free_mb": free_mb,
        "total_mb": total_mb,
        "reason": reason,
    }
    log_event("ingest.vram_decision", "ok", **decision)
    return decision


def should_keep_llm_warm_after_upload(*, did_evict: bool, min_free_vram_mb: int = 800) -> bool:
    """Return True when the already-running LLM should remain warm instead of cold-reloading."""
    if did_evict:
        return False
    if not is_server_online():
        return False
    env_val = os.getenv("LITGRAPH_KEEP_LLM_WARM", "").strip().lower()
    if env_val in {"1", "true", "yes", "on"}:
        return True
    if env_val in {"0", "false", "no", "off"}:
        return False
    free_mb = _free_vram_mb()
    if free_mb is not None and free_mb < min_free_vram_mb:
        return False
    return True


def resume_after_ingestion(timeout: int = 45) -> bool:
    """Reload LLM after GPU ingestion; uses router /models/load when online."""
    if is_server_online():
        if router_mode_enabled():
            return load_llm_model(timeout=timeout)
        log_event("llm.resume", "already_online")
        return True
    return start_llm_server(timeout=timeout)


_ACTIVE_HYBRID_ENRICH_FORMULA: bool | None = None
_ACTIVE_HYBRID_OCR: bool | None = None
_SCIENTIFIC_HYBRID_PROC: subprocess.Popen | None = None
_SCIENTIFIC_HYBRID_URL: str | None = None


def _wait_hybrid_http(url: str, *, timeout: float = 90.0) -> bool:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        for path in ("/health", "/"):
            try:
                with urllib.request.urlopen(f"{url.rstrip('/')}{path}", timeout=2) as resp:
                    if 200 <= resp.status < 500:
                        return True
            except Exception:
                continue
        time.sleep(0.5)
    return False


def stop_scientific_hybrid_worker() -> bool:
    """Stop any managed --enrich-formula hybrid worker launched by server_manager."""
    global _SCIENTIFIC_HYBRID_PROC, _SCIENTIFIC_HYBRID_URL, _ACTIVE_HYBRID_ENRICH_FORMULA, _ACTIVE_HYBRID_OCR
    stopped = False
    if _SCIENTIFIC_HYBRID_PROC is not None:
        try:
            _SCIENTIFIC_HYBRID_PROC.terminate()
            _SCIENTIFIC_HYBRID_PROC.wait(timeout=5)
        except Exception:
            try:
                _SCIENTIFIC_HYBRID_PROC.kill()
            except Exception:
                pass
        _SCIENTIFIC_HYBRID_PROC = None
        _SCIENTIFIC_HYBRID_URL = None
        stopped = True
    _ACTIVE_HYBRID_ENRICH_FORMULA = None
    _ACTIVE_HYBRID_OCR = None
    return stopped


def get_active_hybrid_flags() -> dict[str, object]:
    return {
        "enrich_formula": _ACTIVE_HYBRID_ENRICH_FORMULA,
        "ocr": _ACTIVE_HYBRID_OCR,
        "scientific_url": _SCIENTIFIC_HYBRID_URL,
    }


def ensure_hybrid_worker(*, do_ocr: bool = False, enrich_formula: bool = False, port: int = 5002) -> str | None:
    """Start or restart the hybrid worker when switching between standard and --enrich-formula modes."""
    global _ACTIVE_HYBRID_ENRICH_FORMULA, _ACTIVE_HYBRID_OCR, _SCIENTIFIC_HYBRID_PROC, _SCIENTIFIC_HYBRID_URL
    from src.hybrid_manager import is_hybrid_server_online, start_hybrid_server, stop_hybrid_server

    need_restart = (
        (_ACTIVE_HYBRID_ENRICH_FORMULA is not None and _ACTIVE_HYBRID_ENRICH_FORMULA != bool(enrich_formula))
        or (_ACTIVE_HYBRID_OCR is not None and _ACTIVE_HYBRID_OCR != bool(do_ocr))
    )
    if need_restart:
        log_event(
            "hybrid.mode_switch_restart",
            "ok",
            prev_enrich_formula=_ACTIVE_HYBRID_ENRICH_FORMULA,
            new_enrich_formula=bool(enrich_formula),
            prev_ocr=_ACTIVE_HYBRID_OCR,
            new_ocr=bool(do_ocr),
        )
        stop_scientific_hybrid_worker()
        try:
            stop_hybrid_server()
        except Exception:
            pass

    if not enrich_formula:
        url = start_hybrid_server(do_ocr=do_ocr)
        if url:
            _ACTIVE_HYBRID_ENRICH_FORMULA = False
            _ACTIVE_HYBRID_OCR = bool(do_ocr)
        return url

    # Deep scientific mode: launch opendataloader-pdf-hybrid with --enrich-formula
    if _SCIENTIFIC_HYBRID_PROC is not None and _SCIENTIFIC_HYBRID_PROC.poll() is None and _SCIENTIFIC_HYBRID_URL:
        return _SCIENTIFIC_HYBRID_URL

    if is_hybrid_server_online():
        try:
            stop_hybrid_server()
        except Exception:
            pass

    import shutil

    exe = shutil.which("opendataloader-pdf-hybrid")
    if not exe:
        log_event("hybrid.scientific_start", "missing_binary", status="warn")
        return None

    args = [exe, "--port", str(port), "--device", "auto", "--enrich-formula"]
    args.append("--force-ocr" if do_ocr else "--no-ocr")
    url = f"http://127.0.0.1:{port}"
    try:
        ensure_dirs()
        log_path = LOGS_DIR / "hybrid_scientific.log"
        with open(log_path, "ab") as log_f:
            proc = subprocess.Popen(
                args,
                stdout=log_f,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                shell=False,
                **hidden_subprocess_kwargs(),
            )
        disable_ecoqos_and_set_normal_priority(handle=int(getattr(proc, "_handle", 0)) or None)
        if _wait_hybrid_http(url, timeout=90.0):
            _SCIENTIFIC_HYBRID_PROC = proc
            _SCIENTIFIC_HYBRID_URL = url
            _ACTIVE_HYBRID_ENRICH_FORMULA = True
            _ACTIVE_HYBRID_OCR = bool(do_ocr)
            log_event("hybrid.scientific_start", "ok", url=url, args=args)
            return url
        try:
            proc.terminate()
        except Exception:
            pass
        log_event("hybrid.scientific_start", "timeout", url=url, status="error")
        return None
    except Exception as exc:
        log_event("hybrid.scientific_start", "error", error=f"{type(exc).__name__}: {exc}", status="error")
        return None
