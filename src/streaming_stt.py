from __future__ import annotations

import glob
import importlib.util
import os
import re
import threading
from pathlib import Path
from typing import Iterable

import numpy as np

STREAMING_STT_ENGINE = "zipformer-en-2023-06-26"
MIN_SAMPLE_RATE = 8000
MAX_SAMPLE_RATE = 96000
MAX_WS_AUDIO_CHUNK_BYTES = 256 * 1024  # 256 KB per binary message

DEFAULT_MAX_GAIN = 6.0
DEFAULT_TARGET_PEAK = 0.70
DEFAULT_MIN_NOISE_RMS = 0.002

_LOCK = threading.Lock()
_RECOGNIZER = None
_LOAD_ERROR: str | None = None
_PRELOAD_STARTED = False

_REPO_ROOT = Path(__file__).resolve().parents[1]
_CANDIDATE_DIRS = [
    _REPO_ROOT / "models" / "sherpa-onnx-streaming-zipformer-en-2023-06-26",
    Path(r"D:\streaming_stt_test\model\sherpa-onnx-streaming-zipformer-en-2023-06-26"),
]

_BASE_CASING_MAP = {
    "i": "I",
    "i'm": "I'm",
    "i've": "I've",
    "i'd": "I'd",
    "i'll": "I'll",
    "pdf": "PDF",
    "pdfs": "PDFs",
    "llm": "LLM",
    "llms": "LLMs",
    "rag": "RAG",
    "ai": "AI",
    "ml": "ML",
    "nlp": "NLP",
    "ocr": "OCR",
    "api": "API",
    "sql": "SQL",
    "sqlite": "SQLite",
    "arxiv": "arXiv",
    "litgraph": "LitGraph",
    "dft": "DFT",
    "bft": "BFT",
    "gpu": "GPU",
    "cpu": "CPU",
    "ram": "RAM",
    "vram": "VRAM",
}

COMMON_ACRONYM_STOPWORDS = frozenset(
    {
        "the", "of", "and", "for", "with", "from", "that", "this", "into", "over", "under",
        "using", "used", "use", "via", "vs", "per", "all", "any", "new", "our", "its",
        "their", "his", "her", "you", "your", "can", "may", "will", "not", "nor", "but",
        "yet", "how", "why", "who", "what", "when", "where", "which", "have", "has", "had",
        "are", "was", "were", "been", "being", "does", "did", "done", "more", "most", "some",
        "such", "only", "also", "very", "than", "then", "both", "each", "many", "much",
        "in", "on", "at", "to", "by", "as", "is", "or", "an", "no", "so", "if", "up",
        "we", "he", "it", "us", "do", "go", "my", "me", "am", "be", "of",
        "pdf", "pdfs", "arxiv", "fig", "table", "page", "part", "vol", "sec", "section",
        "paper", "papers", "study", "model", "models", "data", "based", "title", "abstract",
        "intro", "ieee", "acm", "doi", "pre", "post", "sub", "non", "one", "two", "three",
    }
)


def is_mostly_uppercase_title(title: str) -> bool:
    """Return True if a title is predominantly ALL-CAPS so headings don't pollute acronym lists."""
    alpha = [ch for ch in (title or "") if ch.isalpha()]
    if len(alpha) < 6:
        return False
    upper = sum(1 for ch in alpha if ch.isupper())
    return (upper / len(alpha)) >= 0.65


def extract_acronyms_from_titles(titles: Iterable[str]) -> list[str]:
    """Extract safe domain acronyms from paper titles, skipping ALL-CAPS titles and stopwords."""
    seen: set[str] = set()
    acronyms: list[str] = []
    for raw_title in titles:
        title = str(raw_title or "").strip()
        if not title or is_mostly_uppercase_title(title):
            continue
        for tok in re.findall(r"\b[A-Z]{2,7}\b", title):
            k = tok.lower()
            if k in seen or k in COMMON_ACRONYM_STOPWORDS:
                continue
            seen.add(k)
            acronyms.append(tok)
    return acronyms


def resolve_sherpa_model_dir() -> Path | None:
    env_dir = os.environ.get("LITGRAPH_SHERPA_MODEL_DIR", "").strip()
    candidates = ([Path(env_dir)] if env_dir else []) + _CANDIDATE_DIRS
    for d in candidates:
        if d.is_dir() and (d / "tokens.txt").is_file() and glob.glob(str(d / "encoder*.onnx")):
            return d
    return None


def _pick_onnx(model_dir: Path, prefix: str, prefer_int8: bool = True) -> str:
    all_files = sorted(glob.glob(str(model_dir / f"{prefix}*.onnx")))
    if not all_files:
        raise FileNotFoundError(f"Missing {prefix}*.onnx in {model_dir}")
    int8_files = [p for p in all_files if "int8" in os.path.basename(p).lower()]
    fp32_files = [p for p in all_files if "int8" not in os.path.basename(p).lower()]
    if prefer_int8 and int8_files:
        return int8_files[0]
    if not prefer_int8 and fp32_files:
        return fp32_files[0]
    return all_files[0]


def is_streaming_stt_available() -> bool:
    if _RECOGNIZER is not None:
        return True
    if resolve_sherpa_model_dir() is None:
        return False
    return importlib.util.find_spec("sherpa_onnx") is not None


def get_streaming_stt_error() -> str | None:
    return _LOAD_ERROR


def get_streaming_recognizer():
    global _RECOGNIZER, _LOAD_ERROR
    if _RECOGNIZER is not None:
        return _RECOGNIZER
    with _LOCK:
        if _RECOGNIZER is not None:
            return _RECOGNIZER
        model_dir = resolve_sherpa_model_dir()
        if model_dir is None:
            _LOAD_ERROR = "Sherpa Zipformer model directory not found"
            return None
        try:
            import sherpa_onnx  # type: ignore

            threads = min(4, max(2, os.cpu_count() or 2))
            _RECOGNIZER = sherpa_onnx.OnlineRecognizer.from_transducer(
                tokens=str(model_dir / "tokens.txt"),
                encoder=_pick_onnx(model_dir, "encoder", prefer_int8=True),
                decoder=_pick_onnx(model_dir, "decoder", prefer_int8=False),
                joiner=_pick_onnx(model_dir, "joiner", prefer_int8=True),
                num_threads=threads,
                sample_rate=16000,
                feature_dim=80,
                decoding_method="greedy_search",
                enable_endpoint_detection=True,
                rule1_min_trailing_silence=2.4,
                rule2_min_trailing_silence=1.2,
                rule3_min_utterance_length=20.0,
                provider="cpu",
            )
            _LOAD_ERROR = None
            return _RECOGNIZER
        except Exception as exc:
            _LOAD_ERROR = str(exc)
            return None


def preload_streaming_stt_async() -> threading.Thread | None:
    """Warm Sherpa Zipformer in a daemon thread so the first mic click has zero load latency."""
    global _PRELOAD_STARTED
    if _RECOGNIZER is not None or _PRELOAD_STARTED:
        return None
    _PRELOAD_STARTED = True
    t = threading.Thread(
        target=get_streaming_recognizer,
        daemon=True,
        name="litgraph-sherpa-preload",
    )
    t.start()
    return t


def format_zipformer_text(
    segments: list[str],
    live: str = "",
    extra_acronyms: Iterable[str] = (),
) -> str:
    """Convert Zipformer ALL-CAPS LibriSpeech output into clean natural casing while preserving domain acronyms."""
    casing = dict(_BASE_CASING_MAP)
    for tok in extra_acronyms:
        clean = tok.strip()
        k = clean.lower()
        if 2 <= len(clean) <= 10 and k not in COMMON_ACRONYM_STOPWORDS:
            casing[k] = clean

    def _clean_clause(raw: str) -> str:
        text = re.sub(r"\s+", " ", (raw or "").strip())
        if not text:
            return ""
        words = text.lower().split(" ")
        out = []
        for idx, w in enumerate(words):
            core = re.sub(r"^[^a-z0-9']+|[^a-z0-9']+$", "", w)
            mapped = casing.get(core)
            if mapped:
                w = w.replace(core, mapped, 1) if core else mapped
            if idx == 0 and w and w[0].islower():
                w = w[0].upper() + w[1:]
            out.append(w)
        return " ".join(out)

    parts = [_clean_clause(s) for s in segments if (s or "").strip()]
    live_clean = _clean_clause(live)
    if live_clean:
        parts.append(live_clean)
    return " ".join(p for p in parts if p).strip()


class StreamingSTTSession:
    """Stateful per-WebSocket streaming decoding session for Sherpa Zipformer."""

    def __init__(
        self,
        recognizer=None,
        extra_acronyms: Iterable[str] = (),
        sample_rate: int = 16000,
        max_gain: float = DEFAULT_MAX_GAIN,
        target_peak: float = DEFAULT_TARGET_PEAK,
        min_noise_rms: float = DEFAULT_MIN_NOISE_RMS,
    ) -> None:
        sr = int(sample_rate)
        if not (MIN_SAMPLE_RATE <= sr <= MAX_SAMPLE_RATE):
            raise ValueError(f"sample_rate must be between {MIN_SAMPLE_RATE} and {MAX_SAMPLE_RATE}, got {sr}")
        self.recognizer = recognizer if recognizer is not None else get_streaming_recognizer()
        if self.recognizer is None:
            raise RuntimeError(get_streaming_stt_error() or "Streaming STT recognizer unavailable")
        self.sample_rate = sr
        self.max_gain = max(1.0, float(max_gain))
        self.target_peak = float(target_peak)
        self.min_noise_rms = float(min_noise_rms)
        self._gain = 1.0
        self._saw_speech = False
        self.last_gain = 1.0
        self.stream = self.recognizer.create_stream()
        self.committed_segments: list[str] = []
        self.extra_acronyms: list[str] = [
            str(tok).strip()
            for tok in extra_acronyms
            if str(tok).strip() and str(tok).strip().lower() not in COMMON_ACRONYM_STOPWORDS
        ]
        self.last_emitted: str = ""
        self._finished = False

    def _apply_bounded_gain(self, samples: np.ndarray) -> np.ndarray:
        """Boost quiet speech chunks smoothly up to max_gain without amplifying silence/hiss."""
        if samples.size == 0:
            return samples
        rms = float(np.sqrt(np.mean(samples * samples, dtype=np.float32)))
        if rms < self.min_noise_rms:
            # Do not amplify noise floor / dead silence
            self.last_gain = self._gain
            return samples
        ref_peak = float(np.percentile(np.abs(samples), 99.5))
        if ref_peak <= 1e-5:
            self.last_gain = self._gain
            return samples
        desired = min(self.max_gain, max(1.0, self.target_peak / ref_peak))
        if not self._saw_speech:
            self._saw_speech = True
            self._gain = desired
        elif desired > self._gain:
            # Fast attack for quiet syllables
            self._gain = 0.75 * desired + 0.25 * self._gain
        else:
            # Gentle release to avoid pumping
            self._gain = 0.25 * desired + 0.75 * self._gain
        self._gain = max(1.0, min(self.max_gain, self._gain))
        self.last_gain = self._gain
        if self._gain <= 1.001:
            return samples
        return np.clip(samples * self._gain, -1.0, 1.0).astype(np.float32)

    def accept_pcm16(self, raw_bytes: bytes) -> tuple[str | None, bool]:
        if self._finished or not raw_bytes:
            return None, False
        usable_len = len(raw_bytes) - (len(raw_bytes) % 2)
        if usable_len <= 0:
            return None, False
        samples = np.frombuffer(raw_bytes[:usable_len], dtype="<i2").astype(np.float32) / 32768.0
        if samples.size == 0:
            return None, False

        samples = self._apply_bounded_gain(samples)
        # Pass native AudioContext rate so sherpa-onnx performs proper anti-aliased resampling
        self.stream.accept_waveform(self.sample_rate, samples)
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)

        live = (self.recognizer.get_result(self.stream) or "").strip()
        endpoint_hit = bool(self.recognizer.is_endpoint(self.stream))
        if endpoint_hit:
            if live:
                self.committed_segments.append(live)
            self.recognizer.reset(self.stream)
            live = ""

        formatted = format_zipformer_text(
            self.committed_segments,
            live=live,
            extra_acronyms=self.extra_acronyms,
        )
        if formatted != self.last_emitted:
            self.last_emitted = formatted
            return formatted, endpoint_hit
        return None, endpoint_hit

    def finish(self) -> str:
        if self._finished:
            return self.last_emitted
        self._finished = True
        tail_silence = np.zeros(int(self.sample_rate * 0.45), dtype=np.float32)
        self.stream.accept_waveform(self.sample_rate, tail_silence)
        self.stream.input_finished()
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)

        live = (self.recognizer.get_result(self.stream) or "").strip()
        if live:
            self.committed_segments.append(live)
        formatted = format_zipformer_text(
            self.committed_segments,
            live="",
            extra_acronyms=self.extra_acronyms,
        )
        self.last_emitted = formatted
        return formatted
