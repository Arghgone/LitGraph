"""Hardware-aware offline configuration for LitGraph."""

from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv

from src.paths import ROOT

load_dotenv(ROOT / ".env")

MODELS_DIR = ROOT / "models"
FASTEMBED_CACHE_DIR = MODELS_DIR / "fastembed_cache"
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")


def get_active_workspace_paths() -> dict[str, Path]:
    """Dynamic getter returning active workspace directories (never stale import-time constants)."""
    from src.workspaces import get_workspace_paths

    return get_workspace_paths()

HARDWARE_PROFILES: dict[str, dict[str, object]] = {
    "cpu_8gb": {
        "ngl": 0,
        "ctx_size": 4096,
        "rerank_enabled": False,
        "parser_mode": "local",
        "embed_batch_size": 8,
        "embed_model": "sentence-transformers/all-MiniLM-L6-v2",
        "recommended_model_hint": "1.5B-3B Q4_K_M GGUF",
        "table_budget_ratio": 0.30,
    },
    "gpu_6gb": {
        "ngl": 99,
        "ctx_size": 8192,
        "rerank_enabled": True,
        "parser_mode": "local",
        "embed_batch_size": 16,
        "embed_model": "dmis-lab/UltraBERT-Embed-150M",
        "reranker_model": "ettin-reranker-150m-v1",
        "recommended_model_hint": "4B Q4_K_M GGUF (Qwen3.5-4B)",
        "table_budget_ratio": 0.35,
    },
    "quality_hybrid": {
        "ngl": 99,
        "ctx_size": 8192,
        "rerank_enabled": True,
        "parser_mode": "hybrid",
        "embed_batch_size": 16,
        "embed_model": "dmis-lab/UltraBERT-Embed-150M",
        "reranker_model": "ettin-reranker-150m-v1",
        "recommended_model_hint": "4B Q4_K_M GGUF (Qwen3.5-4B)",
        "table_budget_ratio": 0.40,
    },
}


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


def detect_nvidia_gpu() -> tuple[bool, int]:
    """Return (has_gpu, total_vram_mb) without importing PyTorch."""
    smi = shutil.which("nvidia-smi")
    if smi:
        try:
            out = subprocess.check_output(
                [smi, "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
                **_hidden_win_kwargs(),
            ).strip()
            if out:
                vram_mb = max(int(line.strip()) for line in out.splitlines() if line.strip().isdigit())
                return True, vram_mb
        except Exception:
            pass
    return False, 0


def detect_hardware_profile() -> tuple[str, bool, int, float]:
    """Return (profile_name, has_gpu, vram_mb, total_ram_gb) respecting LITGRAPH_PROFILE."""
    has_gpu, vram_mb = detect_nvidia_gpu()
    total_ram_gb = 0.0
    try:
        import psutil

        total_ram_gb = round(psutil.virtual_memory().total / (1024 ** 3), 2)
    except Exception:
        total_ram_gb = 0.0

    requested = os.getenv("LITGRAPH_PROFILE", "auto").strip().lower()
    if requested in HARDWARE_PROFILES:
        return requested, has_gpu, vram_mb, total_ram_gb
    if requested == "cpu":
        return "cpu_8gb", has_gpu, vram_mb, total_ram_gb
    if requested == "gpu":
        return "gpu_6gb", has_gpu, vram_mb, total_ram_gb

    if not has_gpu or vram_mb < 4000 or (0.0 < total_ram_gb <= 10.0):
        return "cpu_8gb", has_gpu, vram_mb, total_ram_gb
    return "gpu_6gb", has_gpu, vram_mb, total_ram_gb


def _parse_bool(val: str | None, default: bool) -> bool:
    if val is None or val.strip() == "":
        return default
    return val.strip().lower() in {"1", "true", "yes", "on"}


def _parse_int(val: str | None, default: int) -> int:
    if val is None or val.strip() == "":
        return default
    try:
        return int(val.strip())
    except ValueError:
        return default


def _discover_gguf(profile: str) -> Path | None:
    """Pick an explicit GGUF from .env, pinned filename, or VRAM-safe auto-selection from models/."""
    explicit = os.getenv("LLM_MODEL_PATH", "").strip()
    if explicit:
        p = Path(explicit)
        if not p.is_absolute():
            p = (ROOT / p).resolve()
        return p if p.exists() else None

    if not MODELS_DIR.exists():
        return None

    pinned_name = os.getenv("LITGRAPH_LLM_MODEL_FILE", "Qwen3.5-4B-Q4_K_M.gguf").strip()
    if pinned_name:
        pinned_path = MODELS_DIR / pinned_name
        if pinned_path.exists():
            return pinned_path

    ggufs = sorted(MODELS_DIR.glob("*.gguf"), key=lambda p: p.stat().st_size)
    if not ggufs:
        return None
    if profile == "gpu":
        qwen_matches = [p for p in ggufs if "qwen3.5-4b" in p.name.lower()]
        if not qwen_matches:
            qwen_matches = [p for p in ggufs if "qwen2.5-7b" in p.name.lower()]
        if qwen_matches:
            return qwen_matches[0]
        vram_safe = [p for p in ggufs if p.stat().st_size <= int(5.5 * (1024 ** 3))]
        return vram_safe[-1] if vram_safe else ggufs[0]
    ram_safe = [p for p in ggufs if p.stat().st_size <= int(4.8 * (1024 ** 3))]
    return ram_safe[0] if ram_safe else ggufs[0]


def _discover_llama_server() -> Path | None:
    explicit = os.getenv("LLAMA_SERVER_BIN", "").strip()
    if explicit:
        p = Path(explicit)
        if not p.is_absolute():
            p = (ROOT / p).resolve()
        if p.exists():
            return p

    exe_name = "llama-server.exe" if os.name == "nt" else "llama-server"
    local_bin = MODELS_DIR / exe_name
    if local_bin.exists():
        return local_bin

    found = shutil.which(exe_name) or shutil.which("llama-server")
    return Path(found) if found else None


@dataclass(frozen=True)
class Settings:
    profile: str                 # "gpu" | "cpu"
    has_gpu: bool
    vram_mb: int

    # Parser
    parser_mode: str             # "hybrid" | "local"
    vram_swap: bool              # True on GPU profile, False on CPU profile
    hybrid_warm_idle_s: int

    # Local LLM (llama-server)
    llama_server_bin: Path | None
    llm_model_path: Path | None
    llm_model_filename: str
    llm_host: str
    llm_port: int
    llm_base_url: str
    llm_model_name: str
    llm_n_gpu_layers: int
    llm_ctx_size: int
    llm_threads: int
    llm_flash_attn: bool
    disable_thinking: bool
    llm_idle_timeout_s: int

    # Embeddings & Retrieval
    embedding_model: str
    top_k: int
    max_context_chars: int

    # Cross-encoder reranker (CPU ONNX via FastEmbed)
    reranker_enabled: bool
    reranker_model: str
    reranker_candidate_pool: int

    # Sub-query decomposition & reranker page diversity
    decompose_enabled: bool
    decompose_use_llm: bool
    reranker_max_per_page: int

    # Hardware profile metadata
    hardware_profile: str = "gpu_6gb"
    total_ram_gb: float = 0.0
    embed_batch_size: int = 16
    recommended_model_hint: str = "7B Q4_K_M GGUF"
    table_budget_ratio: float = 0.35
    embed_model: str = "dmis-lab/UltraBERT-Embed-150M"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    hw_profile, has_gpu, vram_mb, total_ram_gb = detect_hardware_profile()
    preset = HARDWARE_PROFILES[hw_profile]
    is_gpu = int(preset["ngl"]) > 0
    profile = "gpu" if is_gpu else "cpu"

    cpu_count = os.cpu_count() or 4
    if hw_profile == "cpu_8gb":
        default_threads = min(6, max(2, cpu_count // 2))
    else:
        default_threads = max(2, cpu_count - 2)

    host = os.getenv("LLM_HOST", "127.0.0.1").strip()
    port = _parse_int(os.getenv("LLM_PORT"), 1234)
    base_url = os.getenv("LM_STUDIO_BASE_URL", f"http://{host}:{port}/v1").strip()

    model_path = _discover_gguf(profile)
    default_model_name = model_path.stem if model_path else "local-model"

    default_parser_mode = str(preset["parser_mode"])
    parser_mode = os.getenv("PARSER_MODE", default_parser_mode).strip().lower()
    if parser_mode not in {"hybrid", "local"}:
        parser_mode = default_parser_mode

    FASTEMBED_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    embed_model = (
        os.getenv("LITGRAPH_EMBED_MODEL", "").strip()
        or os.getenv("EMBED_MODEL", "").strip()
        or os.getenv("EMBEDDING_MODEL", "").strip()
        or str(preset["embed_model"])
    )

    default_reranker = str(preset.get("reranker_model") or "Xenova/ms-marco-MiniLM-L-6-v2")
    reranker_model = (
        os.getenv("LITGRAPH_RERANKER_MODEL", "").strip()
        or os.getenv("RERANKER_MODEL", "").strip()
        or default_reranker
    )

    return Settings(
        profile=profile,
        has_gpu=has_gpu,
        vram_mb=vram_mb,
        parser_mode=parser_mode,
        vram_swap=_parse_bool(os.getenv("VRAM_SWAP"), default=is_gpu),
        hybrid_warm_idle_s=max(30, _parse_int(os.getenv("HYBRID_WARM_IDLE_S"), 180)),
        llama_server_bin=_discover_llama_server(),
        llm_model_path=model_path,
        llm_model_filename=os.getenv("LITGRAPH_LLM_MODEL_FILE", "Qwen3.5-4B-Q4_K_M.gguf").strip(),
        llm_host=host,
        llm_port=port,
        llm_base_url=base_url,
        llm_model_name=os.getenv("PRIMARY_MODEL", default_model_name).strip(),
        llm_n_gpu_layers=_parse_int(os.getenv("LLM_GPU_LAYERS"), int(preset["ngl"])),
        llm_ctx_size=_parse_int(os.getenv("LLM_CTX_SIZE"), int(preset["ctx_size"])),
        llm_threads=_parse_int(os.getenv("LLM_THREADS"), default_threads),
        llm_flash_attn=_parse_bool(os.getenv("LLM_FLASH_ATTN"), default=is_gpu),
        disable_thinking=_parse_bool(os.getenv("LLM_DISABLE_THINKING"), default=True),
        llm_idle_timeout_s=max(0, _parse_int(os.getenv("LLM_IDLE_TIMEOUT_S"), 300)),
        embedding_model=embed_model,
        top_k=_parse_int(os.getenv("RETRIEVAL_TOP_K"), 6 if is_gpu else 3),
        max_context_chars=_parse_int(os.getenv("MAX_CONTEXT_CHARS"), 14000 if is_gpu else 5500),
        reranker_enabled=_parse_bool(os.getenv("RERANKER_ENABLED"), default=bool(preset["rerank_enabled"])),
        reranker_model=reranker_model,
        reranker_candidate_pool=_parse_int(os.getenv("RERANKER_CANDIDATE_POOL"), 10),
        decompose_enabled=_parse_bool(os.getenv("DECOMPOSE_ENABLED"), default=True),
        decompose_use_llm=_parse_bool(os.getenv("DECOMPOSE_USE_LLM"), default=False),
        reranker_max_per_page=max(1, _parse_int(os.getenv("RERANKER_MAX_PER_PAGE"), 2)),
        hardware_profile=hw_profile,
        total_ram_gb=total_ram_gb,
        embed_batch_size=_parse_int(os.getenv("EMBED_BATCH_SIZE"), int(preset["embed_batch_size"])),
        recommended_model_hint=str(preset["recommended_model_hint"]),
        table_budget_ratio=float(preset["table_budget_ratio"]),
        embed_model=embed_model,
    )


if __name__ == "__main__":
    s = get_settings()
    print("=== LitGraph Resolved Configuration ===")
    print(f"Profile         : {s.hardware_profile} ({s.profile.upper()}, GPU={s.has_gpu}, VRAM={s.vram_mb} MB, RAM={s.total_ram_gb} GB)")
    print(f"Model Hint      : {s.recommended_model_hint}")
    print(f"Parser Mode     : {s.parser_mode} | VRAM Swap: {s.vram_swap}")
    print(f"llama-server    : {s.llama_server_bin}")
    print(f"GGUF Model      : {s.llm_model_path}")
    print(f"LLM Flags       : ngl={s.llm_n_gpu_layers}, ctx={s.llm_ctx_size}, threads={s.llm_threads}, fa={s.llm_flash_attn}")
    print(f"Retrieval Budget: top_k={s.top_k}, max_context_chars={s.max_context_chars}, embed_bs={s.embed_batch_size}, tbl_ratio={s.table_budget_ratio}")
