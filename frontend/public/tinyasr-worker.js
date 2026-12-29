/* eslint-disable */
/**
 * LitGraph Offline TinyASR Web Worker (WebAssembly SIMD, 100% local assets).
 * Matches upstream dkaraush/tinyasr web/ C-API exports, env imports, and JSON event layout:
 * - Single-threaded wasm imports: { env: { now: () => performance.now() / 1000 } }
 * - Exports: memory, tinyasr_alloc, tinyasr_dealloc, tinyasr_load, tinyasr_clock,
 *            tinyasr_session_new, tinyasr_session_push, tinyasr_session_finish, tinyasr_session_free
 * - Event JSON array items:
 *     { type: "commit", words: [{ text, start, join? }, ...] }
 *     { type: "replace", words: [{ text, start, join? }, ...] }
 *     { type: "partial", open: [...], tail: [...] }
 */

const BEAM = 1; // Greedy full-context pass (matches upstream web demo for fast WASM execution)
const ENGINE_NAME = "tinyasr-en-ru-uk";

let ex = null;
let MEM = null;
let modelsPtr = 0;
let sessionPtr = 0;
let relaxedUsed = false;
let initPromise = null;
let activeLang = "en";

let committedWords = [];
let openWords = [];
let tailWords = [];
let lastEmittedText = "";

const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();

function mem() {
  return new Uint8Array(MEM.buffer);
}

function readCStr(ptr) {
  if (!ptr) return null;
  const m = mem();
  let end = ptr;
  while (m[end]) end++;
  return decoder.decode(m.subarray(ptr, end));
}

function allocBytes(bytes) {
  const ptr = ex.tinyasr_alloc(bytes.length);
  mem().set(bytes, ptr);
  return [ptr, bytes.length];
}

function allocCStr(str) {
  return allocBytes(encoder.encode(str + "\0"));
}

function freePair(pair) {
  ex.tinyasr_dealloc(pair[0], pair[1]);
}

function withPcm(samples, fn) {
  const byteLen = samples.length * 4;
  const ptr = ex.tinyasr_alloc(byteLen);
  new Float32Array(MEM.buffer, ptr, samples.length).set(samples);
  try {
    return fn(ptr);
  } finally {
    ex.tinyasr_dealloc(ptr, byteLen);
  }
}

function joinWords(words) {
  let out = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w || !w.text) continue;
    if (w.text === "\n" || w.text === "\n\n") {
      out += w.text;
      continue;
    }
    if (out && !w.join && !out.endsWith("\n") && !out.endsWith(" ")) {
      out += " ";
    }
    out += w.text;
  }
  return out.trim();
}

function applyEvents(events) {
  if (!Array.isArray(events)) return;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!e) continue;
    if (e.type === "commit") {
      if (Array.isArray(e.words)) committedWords.push(...e.words);
      openWords = [];
      tailWords = [];
    } else if (e.type === "replace") {
      committedWords = Array.isArray(e.words) ? e.words.slice() : [];
      openWords = [];
      tailWords = [];
    } else if (e.type === "partial") {
      openWords = Array.isArray(e.open) ? e.open : [];
      tailWords = Array.isArray(e.tail) ? e.tail : [];
    }
  }
}

function buildSnapshot() {
  const committed = joinWords(committedWords);
  const draft = joinWords(openWords.concat(tailWords));
  const text = committed && draft ? committed + " " + draft : committed || draft;
  return { committed, draft, text };
}

function resetTranscriptBuffers() {
  committedWords = [];
  openWords = [];
  tailWords = [];
  lastEmittedText = "";
}

function freeSession() {
  if (sessionPtr && ex) {
    try {
      ex.tinyasr_session_free(sessionPtr);
    } catch (_e) {
      /* ignore */
    }
  }
  sessionPtr = 0;
}

async function fetchAsset(url) {
  const res = await fetch(url, { cache: "force-cache" });
  if (!res.ok) {
    throw new Error("Failed to fetch " + url + " (" + res.status + ")");
  }
  return res.arrayBuffer();
}

async function pickWasmBytes(assetBase) {
  try {
    const relaxed = await fetchAsset(assetBase + "/tinyasr-relaxed.wasm");
    if (WebAssembly.validate(relaxed)) {
      relaxedUsed = true;
      return relaxed;
    }
  } catch (_e) {
    /* fall back to plain SIMD build */
  }
  relaxedUsed = false;
  return fetchAsset(assetBase + "/tinyasr.wasm");
}

async function initEngine(apiBase, lang) {
  if (ex && modelsPtr) {
    return { engine: ENGINE_NAME, relaxed: relaxedUsed };
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const base = String(apiBase || "").replace(/\/$/, "");
    const assetBase = base + "/api/voice/tinyasr";

    const [wasmBytes, modelBuf, vadBuf] = await Promise.all([
      pickWasmBytes(assetBase),
      fetchAsset(assetBase + "/en-ru-uk.tzf"),
      fetchAsset(assetBase + "/silero_vad.onnx"),
    ]);

    const mod = await WebAssembly.compile(wasmBytes);
    const instance = await WebAssembly.instantiate(mod, {
      env: {
        now: () => performance.now() / 1000,
      },
    });
    ex = instance.exports;
    MEM = ex.memory;

    const modelPair = allocBytes(new Uint8Array(modelBuf));
    const vadPair = allocBytes(new Uint8Array(vadBuf));
    const errPtr = ex.tinyasr_alloc(256);
    mem()[errPtr] = 0;

    const ptr = ex.tinyasr_load(
      modelPair[0],
      modelPair[1],
      vadPair[0],
      vadPair[1],
      errPtr,
      256
    );
    freePair(modelPair);
    freePair(vadPair);
    const errMsg = readCStr(errPtr);
    ex.tinyasr_dealloc(errPtr, 256);

    if (!ptr) {
      ex = null;
      MEM = null;
      throw new Error(errMsg || "tinyasr_load failed");
    }
    modelsPtr = ptr;
    activeLang = lang || "en";
    return { engine: ENGINE_NAME, relaxed: relaxedUsed };
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

function startSession(lang) {
  if (!ex || !modelsPtr) {
    throw new Error("TinyASR engine is not initialized");
  }
  freeSession();
  resetTranscriptBuffers();
  activeLang = lang || activeLang || "en";

  const langPair = allocCStr(activeLang);
  const errPtr = ex.tinyasr_alloc(512);
  mem()[errPtr] = 0;
  const ptr = ex.tinyasr_session_new(
    modelsPtr,
    langPair[0],
    ex.tinyasr_clock(),
    BEAM,
    0,
    errPtr,
    512
  );
  const errMsg = readCStr(errPtr);
  freePair(langPair);
  ex.tinyasr_dealloc(errPtr, 512);

  if (!ptr) {
    throw new Error(errMsg || "tinyasr_session_new failed");
  }
  sessionPtr = ptr;
}

self.onmessage = async (ev) => {
  const m = ev.data || {};
  try {
    if (m.type === "init") {
      const info = await initEngine(m.apiBase, m.lang || "en");
      self.postMessage({ type: "ready", engine: info.engine, relaxed: info.relaxed });
    } else if (m.type === "start") {
      startSession(m.lang || "en");
      self.postMessage({ type: "started" });
    } else if (m.type === "push") {
      if (!sessionPtr || !m.pcm) return;
      const samples = m.pcm instanceof Float32Array ? m.pcm : new Float32Array(m.pcm);
      if (samples.length === 0) return;
      const jsonPtr = withPcm(samples, (p) => ex.tinyasr_session_push(sessionPtr, p, samples.length));
      const rawJson = readCStr(jsonPtr);
      if (rawJson) {
        applyEvents(JSON.parse(rawJson));
        const snap = buildSnapshot();
        if (snap.text !== lastEmittedText) {
          lastEmittedText = snap.text;
          self.postMessage({
            type: "partial",
            text: snap.text,
            committed: snap.committed,
            draft: snap.draft,
          });
        }
      }
    } else if (m.type === "finish") {
      if (!sessionPtr) {
        self.postMessage({ type: "final", text: "" });
        return;
      }
      const jsonPtr = ex.tinyasr_session_finish(sessionPtr);
      const rawJson = readCStr(jsonPtr);
      if (rawJson) {
        applyEvents(JSON.parse(rawJson));
      }
      const snap = buildSnapshot();
      freeSession();
      resetTranscriptBuffers();
      self.postMessage({ type: "final", text: snap.text });
    } else if (m.type === "cancel") {
      freeSession();
      resetTranscriptBuffers();
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      detail: String((err && err.message) || err),
    });
  }
};
