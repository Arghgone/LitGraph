"use client";

import { getApiBase, transcribeAudioOffline } from "@/lib/api";

/**
 * 100% offline real-time microphone streamer.
 * - Captures raw mono PCM (echoCancellation/noiseSuppression disabled so Edge never gates voice)
 * - Uses AudioWorklet with an automatic 350ms ScriptProcessorNode fallback watchdog
 * - Terminates into a MediaStreamAudioDestinationNode (never a gain=0 sink Chromium can optimize out)
 * - Emits live mic RMS via callback (intended for a ref, never React setState) and serialized
 *   rolling-buffer 16 kHz WAV snapshots every ~650ms for live faster-whisper word crystallization.
 */
export interface OfflineRecorderHandle {
  stop: () => Promise<{ wav: Blob; durationSec: number; peak: number; committedPrefix: string }>;
  cancel: () => void;
}

export interface OfflineRecorderOptions {
  deviceId?: string;
  onLevel?: (rms01: number) => void;
  onPartialAudio?: (
    wav: Blob,
    signal: AbortSignal,
    meta: { committedPrefix: string; windowDurationSec: number; isWindowFull: boolean }
  ) => Promise<string | void>;
  onError?: (message: string) => void;
  partialIntervalMs?: number;
  maxDurationSec?: number;
  onMaxDuration?: () => void;
}

const WORKLET_CODE = `
class LitgraphPcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const ch = input[0];
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor("litgraph-pcm-processor", LitgraphPcmProcessor);
`;

function downsampleRangeTo16k(
  chunks: Float32Array[],
  inputRate: number,
  startSample: number,
  endSample?: number
): Float32Array {
  let totalLen = 0;
  for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].length;
  if (totalLen === 0) return new Float32Array(0);

  const clampedStart = Math.max(0, Math.min(totalLen, startSample));
  const clampedEnd = endSample !== undefined ? Math.max(clampedStart, Math.min(totalLen, endSample)) : totalLen;
  const sliceLen = clampedEnd - clampedStart;
  if (sliceLen <= 0) return new Float32Array(0);

  const merged = new Float32Array(sliceLen);
  let seen = 0;
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const cEnd = seen + c.length;
    if (cEnd <= clampedStart) {
      seen = cEnd;
      continue;
    }
    if (seen >= clampedEnd) break;
    const startIdx = Math.max(0, clampedStart - seen);
    const endIdx = Math.min(c.length, clampedEnd - seen);
    if (endIdx > startIdx) {
      merged.set(c.subarray(startIdx, endIdx), offset);
      offset += endIdx - startIdx;
    }
    seen = cEnd;
  }

  const targetRate = 16000;
  if (inputRate === targetRate) return merged;

  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(sliceLen / ratio));
  const out = new Float32Array(outLen);
  if (Math.abs(ratio - Math.round(ratio)) < 1e-6) {
    // Exact integer decimation (e.g. 48kHz -> 16kHz): box-average each ratio-wide block
    const step = Math.round(ratio);
    for (let i = 0; i < outLen; i++) {
      const start = i * step;
      const end = Math.min(sliceLen, start + step);
      let sum = 0;
      for (let j = start; j < end; j++) sum += merged[j];
      out[i] = sum / Math.max(1, end - start);
    }
  } else {
    // Non-integer ratio (e.g. 44.1kHz -> 16kHz): exact fractional area averaging (anti-aliased)
    for (let i = 0; i < outLen; i++) {
      const fStart = i * ratio;
      const fEnd = Math.min(sliceLen, (i + 1) * ratio);
      const iStart = Math.floor(fStart);
      const iEnd = Math.min(sliceLen - 1, Math.floor(fEnd));
      let sum = 0;
      let weight = 0;
      for (let j = iStart; j <= iEnd; j++) {
        const w = Math.min(fEnd, j + 1) - Math.max(fStart, j);
        if (w > 0) {
          sum += merged[j] * w;
          weight += w;
        }
      }
      out[i] = weight > 0 ? sum / weight : 0;
    }
  }
  return out;
}

function encodeWav16k(samples: Float32Array, sampleRate = 16000): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export async function startOfflineMicRecorder(
  optionsOrOnLevel?: OfflineRecorderOptions | ((rms01: number) => void),
): Promise<OfflineRecorderHandle> {
  const opts: OfflineRecorderOptions =
    typeof optionsOrOnLevel === "function" ? { onLevel: optionsOrOnLevel } : (optionsOrOnLevel ?? {});

  const audioConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    ...(opts.deviceId && opts.deviceId !== "default" ? { deviceId: { ideal: opts.deviceId } } : {}),
  };

  const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  const inputRate = ctx.sampleRate || 48000;
  const source = ctx.createMediaStreamSource(stream);
  // Silent MediaStreamDestination keeps the WebAudio pull-graph alive without speaker bleed
  const dummySink = ctx.createMediaStreamDestination();

  const pcmChunks: Float32Array[] = [];
  const maxDurationSec = opts.maxDurationSec ?? 60;
  const maxSamples = Math.floor(inputRate * maxDurationSec);
  const tailWindowSamples = Math.floor(inputRate * 15.0);
  const commitThresholdSamples = Math.floor(inputRate * 14.5);
  const overlapSamples = Math.floor(inputRate * 0.4);
  let totalSamples = 0;
  let windowStartSample = 0;
  let committedPrefix = "";
  let latestTailText = "";
  let lastTranscribedSamples = 0;
  let maxPeakOverall = 0;
  let peakSinceLastPoll = 0;
  let silentSinceMs = 0;
  let lastFrameTimeMs = performance.now();
  let smoothedLevel = 0;
  let stopped = false;
  let maxHitFired = false;
  let partialBusy = false;
  let activePartialAbort: AbortController | null = null;

  const pushFrame = (samples: Float32Array) => {
    if (stopped || samples.length === 0) return;
    let sum = 0;
    let framePeak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > framePeak) framePeak = a;
      sum += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sum / samples.length);
    if (framePeak > maxPeakOverall) maxPeakOverall = framePeak;
    if (framePeak > peakSinceLastPoll) peakSinceLastPoll = framePeak;

    const nowMs = performance.now();
    const dtMs = Math.min(200, Math.max(0, nowMs - lastFrameTimeMs));
    lastFrameTimeMs = nowMs;
    if (rms < 0.004) silentSinceMs += dtMs;
    else silentSinceMs = 0;

    // Responsive visual gain so normal laptop speech visibly animates the mound
    const visual = Math.min(1, Math.pow(rms * 14.0, 0.85));
    smoothedLevel = smoothedLevel * 0.6 + visual * 0.4;
    opts.onLevel?.(smoothedLevel);

    if (totalSamples < maxSamples) {
      pcmChunks.push(samples);
      totalSamples += samples.length;
    } else if (!maxHitFired) {
      maxHitFired = true;
      opts.onMaxDuration?.();
    }
  };

  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let workletBlobUrl: string | null = null;
  let watchdogTimer: number | null = null;

  const attachScriptFallback = () => {
    if (stopped || scriptNode) return;
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
    } catch {}
    scriptNode = ctx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      pushFrame(copy);
    };
    source.connect(scriptNode);
    scriptNode.connect(dummySink);
  };

  let usedWorklet = false;
  if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
    try {
      workletBlobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(workletBlobUrl);
      workletNode = new AudioWorkletNode(ctx, "litgraph-pcm-processor");
      workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data) pushFrame(ev.data);
      };
      source.connect(workletNode);
      workletNode.connect(dummySink);
      usedWorklet = true;
      // If Worklet produces zero frames within 350ms, fall back automatically to ScriptProcessor
      watchdogTimer = window.setTimeout(() => {
        if (!stopped && totalSamples === 0) attachScriptFallback();
      }, 350);
    } catch {
      usedWorklet = false;
    }
  }

  if (!usedWorklet) {
    attachScriptFallback();
  }

  let pollTimer: number | null = null;
  if (opts.onPartialAudio) {
    const intervalMs = Math.max(600, opts.partialIntervalMs ?? 1200);
    const tickPartial = async () => {
      if (stopped) return;
      const windowSamples = totalSamples - windowStartSample;
      const newSamples = totalSamples - lastTranscribedSamples;
      const shouldCommitPause = latestTailText.trim().length > 0 && windowSamples >= inputRate * 2.0 && silentSinceMs >= 700;
      const isWindowFull = windowSamples >= commitThresholdSamples;
      if (shouldCommitPause || (isWindowFull && latestTailText.trim().length > 0)) {
        committedPrefix = committedPrefix ? `${committedPrefix} ${latestTailText.trim()}`.trim() : latestTailText.trim();
        latestTailText = "";
        windowStartSample = Math.max(windowStartSample, totalSamples - overlapSamples);
        lastTranscribedSamples = windowStartSample;
      }

      if (!partialBusy && windowSamples >= inputRate * 0.45 && newSamples >= inputRate * 0.30 && peakSinceLastPoll > 0.002) {
        partialBusy = true;
        const snapshotSamples = totalSamples;
        const reqStart = Math.max(windowStartSample, snapshotSamples - tailWindowSamples);
        peakSinceLastPoll = 0;
        const ctrl = new AbortController();
        activePartialAbort = ctrl;
        try {
          const wav = encodeWav16k(downsampleRangeTo16k(pcmChunks, inputRate, reqStart, snapshotSamples), 16000);
          const tailRes = await opts.onPartialAudio!(wav, ctrl.signal, {
            committedPrefix,
            windowDurationSec: (snapshotSamples - reqStart) / inputRate,
            isWindowFull,
          });
          if (typeof tailRes === "string") {
            latestTailText = tailRes.trim();
          }
          lastTranscribedSamples = snapshotSamples;
        } catch (err) {
          if (!ctrl.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error("[LitGraph STT partial]", msg);
            opts.onError?.(msg);
          }
        } finally {
          if (activePartialAbort === ctrl) activePartialAbort = null;
          partialBusy = false;
        }
      }
      if (!stopped) {
        pollTimer = window.setTimeout(tickPartial, intervalMs);
      }
    };
    pollTimer = window.setTimeout(tickPartial, intervalMs);
  }

  const cleanup = () => {
    stopped = true;
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (activePartialAbort) {
      activePartialAbort.abort();
      activePartialAbort = null;
    }
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      }
      if (scriptNode) {
        scriptNode.onaudioprocess = null;
        scriptNode.disconnect();
      }
      source.disconnect();
      dummySink.disconnect();
    } catch {}
    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = null;
    }
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };

  return {
    stop: async () => {
      // Export the entire recorded utterance (0..totalSamples) for one clean final pass
      const capturedEnd = Math.min(totalSamples, maxSamples);
      const peak = maxPeakOverall;
      const prefix = committedPrefix.trim();
      cleanup();
      const finalSamples = downsampleRangeTo16k(pcmChunks, inputRate, 0, capturedEnd);
      const durationSec = finalSamples.length / 16000;
      return { wav: encodeWav16k(finalSamples, 16000), durationSec, peak, committedPrefix: prefix };
    },
    cancel: () => {
      cleanup();
    },
  };
}

export interface WebSocketStreamingRecorderHandle {
  stop: () => Promise<{ text: string; zipformerText: string; polished: boolean; durationSec: number; peak: number }>;
  cancel: () => void;
}

export interface WebSocketStreamingRecorderOptions {
  activePaperId?: string | null;
  deviceId?: string;
  finalPolishModel?: string | null;
  onPolishing?: (zipformerFinal: string) => void;
  onLevel?: (rms01: number) => void;
  onPartial?: (text: string, endpoint: boolean) => void;
  onError?: (message: string) => void;
  connectTimeoutMs?: number;
  maxDurationSec?: number;
  onMaxDuration?: () => void;
}

function buildVoiceStreamWsUrl(sampleRate: number, activePaperId?: string | null): string {
  let base = getApiBase();
  if (!base && typeof window !== "undefined") {
    base = window.location.origin;
  }
  const wsBase = base
    .replace(/^http:/i, "ws:")
    .replace(/^https:/i, "wss:")
    .replace(/\/$/, "");
  const params = new URLSearchParams();
  params.set("sample_rate", String(Math.round(sampleRate)));
  if (activePaperId) params.set("active_paper_id", activePaperId);
  return `${wsBase}/ws/voice/stream?${params.toString()}`;
}

/**
 * True low-latency WebSocket streaming microphone recorder backed by Sherpa Zipformer.
 * - Starts mic capture IMMEDIATELY and buffers native-rate Int16 PCM until the server sends
 *   {"type": "ready"}, so the very first spoken words are never lost.
 * - Sends Int16 PCM at the AudioContext's native sample rate (passed in the WS query string)
 *   so sherpa-onnx performs proper anti-aliased resampling.
 * - Guarantees mic tracks and AudioContext are stopped before rejecting on connect failure,
 *   so falling back to Whisper never leaves a second mic stream open.
 * - Drives live mic RMS callbacks via onLevel for the waveform / glyph-mound animation.
 */
export async function startWebSocketStreamingRecorder(
  opts: WebSocketStreamingRecorderOptions = {}
): Promise<WebSocketStreamingRecorderHandle> {
  const audioConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    ...(opts.deviceId && opts.deviceId !== "default" ? { deviceId: { ideal: opts.deviceId } } : {}),
  };

  // 1. Start mic capture immediately so first words are captured while WS connects
  const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  const inputRate = Math.round(ctx.sampleRate || 48000);
  const frameSamples = Math.max(160, Math.round(inputRate * 0.1)); // ~100ms at native rate
  const maxDurationSec = opts.maxDurationSec ?? 60;
  const maxSamples = Math.floor(inputRate * maxDurationSec);
  const MAX_PRE_READY_CHUNKS = 50; // <= ~5s buffered while waiting for "ready"

  const source = ctx.createMediaStreamSource(stream);
  const dummySink = ctx.createMediaStreamDestination();

  const pendingPcm16: number[] = [];
  const preReadyQueue: ArrayBuffer[] = [];
  const finalPolishModel = opts.finalPolishModel?.trim() || null;
  const polishChunks16k: Float32Array[] = [];
  const MAX_POLISH_SAMPLES_16K = 16000 * 60;
  let polishSamples16k = 0;
  let polishCarry: Float32Array<ArrayBufferLike> = new Float32Array(0);
  let polishResamplePos = 0;
  const polishRatio = inputRate / 16000;
  let cancelled = false;
  let polishAbortCtrl: AbortController | null = null;
  let totalSamples = 0;
  let maxPeakOverall = 0;
  let smoothedLevel = 0;
  let stopped = false;
  let maxHitFired = false;
  let wsReady = false;
  let lastPartial = "";
  let finalResolve: ((text: string) => void) | null = null;

  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let workletBlobUrl: string | null = null;
  let watchdogTimer: number | null = null;
  let sawAnyFrame = false;
  let socket: WebSocket | null = null;

  const cleanupAudio = () => {
    stopped = true;
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
      if (scriptNode) {
        scriptNode.onaudioprocess = null;
        scriptNode.disconnect();
        scriptNode = null;
      }
      source.disconnect();
      dummySink.disconnect();
    } catch {}
    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = null;
    }
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };

  const closeSocket = () => {
    if (!socket) return;
    try {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    } catch {}
  };

  const emitChunk = (buf: ArrayBuffer) => {
    if (wsReady && socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(buf);
      } catch {
        /* socket closing */
      }
    } else if (!wsReady) {
      if (preReadyQueue.length >= MAX_PRE_READY_CHUNKS) {
        preReadyQueue.shift();
      }
      preReadyQueue.push(buf);
    }
  };

  const flushPendingSamples = (sampleCount: number) => {
    if (sampleCount <= 0) return;
    const out = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      out[i] = pendingPcm16[i];
    }
    pendingPcm16.splice(0, sampleCount);
    emitChunk(out.buffer);
  };

  const pushFrame = (samples: Float32Array) => {
    if (stopped || samples.length === 0) return;
    let sum = 0;
    let framePeak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > framePeak) framePeak = a;
      sum += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sum / samples.length);
    if (framePeak > maxPeakOverall) maxPeakOverall = framePeak;

    const visual = Math.min(1, Math.pow(rms * 14.0, 0.85));
    smoothedLevel = smoothedLevel * 0.6 + visual * 0.4;
    opts.onLevel?.(smoothedLevel);

    if (totalSamples >= maxSamples) {
      if (!maxHitFired) {
        maxHitFired = true;
        opts.onMaxDuration?.();
      }
      return;
    }

    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      pendingPcm16.push(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff));
      totalSamples += 1;
    }

    if (finalPolishModel && polishSamples16k < MAX_POLISH_SAMPLES_16K) {
      if (Math.abs(polishRatio - 1.0) < 1e-6) {
        const take = Math.min(samples.length, MAX_POLISH_SAMPLES_16K - polishSamples16k);
        if (take > 0) {
          const copy = new Float32Array(take);
          copy.set(samples.subarray(0, take));
          polishChunks16k.push(copy);
          polishSamples16k += take;
        }
      } else {
        let merged: Float32Array<ArrayBufferLike>;
        if (polishCarry.length > 0) {
          merged = new Float32Array(polishCarry.length + samples.length);
          merged.set(polishCarry, 0);
          merged.set(samples, polishCarry.length);
        } else {
          merged = samples;
        }
        const outTemp: number[] = [];
        while (polishResamplePos + polishRatio <= merged.length && polishSamples16k + outTemp.length < MAX_POLISH_SAMPLES_16K) {
          const fStart = polishResamplePos;
          const fEnd = polishResamplePos + polishRatio;
          const iStart = Math.floor(fStart);
          const iEnd = Math.min(merged.length - 1, Math.floor(fEnd));
          let acc = 0;
          let weight = 0;
          for (let j = iStart; j <= iEnd; j++) {
            const w = Math.min(fEnd, j + 1) - Math.max(fStart, j);
            if (w > 0) {
              acc += merged[j] * w;
              weight += w;
            }
          }
          outTemp.push(weight > 0 ? acc / weight : 0);
          polishResamplePos = fEnd;
        }
        if (outTemp.length > 0) {
          polishChunks16k.push(new Float32Array(outTemp));
          polishSamples16k += outTemp.length;
        }
        const consumed = Math.floor(polishResamplePos);
        if (consumed > 0 && consumed <= merged.length) {
          polishCarry = merged.slice(consumed);
          polishResamplePos -= consumed;
        } else {
          polishCarry = merged;
        }
      }
    }

    while (pendingPcm16.length >= frameSamples) {
      flushPendingSamples(frameSamples);
    }
  };

  const attachScriptFallback = () => {
    if (stopped || scriptNode) return;
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
    } catch {}
    scriptNode = ctx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = (ev) => {
      sawAnyFrame = true;
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      pushFrame(copy);
    };
    source.connect(scriptNode);
    scriptNode.connect(dummySink);
  };

  let usedWorklet = false;
  if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
    try {
      workletBlobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(workletBlobUrl);
      workletNode = new AudioWorkletNode(ctx, "litgraph-pcm-processor");
      workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data) {
          sawAnyFrame = true;
          pushFrame(ev.data);
        }
      };
      source.connect(workletNode);
      workletNode.connect(dummySink);
      usedWorklet = true;
      watchdogTimer = window.setTimeout(() => {
        if (!stopped && !sawAnyFrame) attachScriptFallback();
      }, 350);
    } catch {
      usedWorklet = false;
    }
  }

  if (!usedWorklet) {
    attachScriptFallback();
  }

  // 2. Connect WebSocket with native AudioContext sample rate & flush buffered pre-ready PCM on "ready"
  const wsUrl = buildVoiceStreamWsUrl(inputRate, opts.activePaperId);
  const connectTimeoutMs = opts.connectTimeoutMs ?? 1500;
  let readySettled = false;

  const ws = await new Promise<WebSocket>((resolve, reject) => {
    try {
      socket = new WebSocket(wsUrl);
    } catch (err) {
      cleanupAudio();
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    socket.binaryType = "arraybuffer";

    const fail = (reason: string) => {
      if (!readySettled) {
        readySettled = true;
        window.clearTimeout(timer);
        cleanupAudio();
        closeSocket();
        reject(new Error(reason));
      }
    };

    const timer = window.setTimeout(() => {
      fail("WebSocket STT connect timeout");
    }, connectTimeoutMs);

    socket.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      let msg: { type?: string; text?: string; endpoint?: boolean; detail?: string };
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "ready") {
        if (!readySettled) {
          readySettled = true;
          window.clearTimeout(timer);
          wsReady = true;
          while (preReadyQueue.length > 0 && socket && socket.readyState === WebSocket.OPEN) {
            const chunk = preReadyQueue.shift()!;
            try {
              socket.send(chunk);
            } catch {
              break;
            }
          }
          resolve(socket!);
        }
        return;
      }
      if (msg.type === "error") {
        const detail = msg.detail || "Streaming STT unavailable";
        if (!readySettled) {
          fail(detail);
        } else {
          opts.onError?.(detail);
        }
        return;
      }
      if (msg.type === "partial" && typeof msg.text === "string") {
        lastPartial = msg.text;
        opts.onPartial?.(msg.text, Boolean(msg.endpoint));
        return;
      }
      if (msg.type === "final" && typeof msg.text === "string") {
        lastPartial = msg.text;
        if (finalResolve) {
          const r = finalResolve;
          finalResolve = null;
          r(msg.text);
        }
      }
    };

    socket.onerror = () => {
      fail("WebSocket STT connection failed");
    };

    socket.onclose = () => {
      if (!readySettled) {
        fail("WebSocket STT closed before ready");
      } else if (finalResolve) {
        const r = finalResolve;
        finalResolve = null;
        r(lastPartial);
      }
    };
  });

  return {
    stop: async () => {
      const peak = maxPeakOverall;
      const durationSec = totalSamples / inputRate;
      cleanupAudio();

      if (pendingPcm16.length > 0 && ws.readyState === WebSocket.OPEN) {
        flushPendingSamples(pendingPcm16.length);
      }

      let finalText = lastPartial;
      if (ws.readyState === WebSocket.OPEN) {
        finalText = await new Promise<string>((resolve) => {
          const timer = window.setTimeout(() => {
            if (finalResolve) {
              finalResolve = null;
              resolve(lastPartial);
            }
          }, 1500);
          finalResolve = (txt: string) => {
            window.clearTimeout(timer);
            resolve(txt);
          };
          try {
            ws.send(JSON.stringify({ type: "stop" }));
          } catch {
            window.clearTimeout(timer);
            finalResolve = null;
            resolve(lastPartial);
          }
        });
      }
      closeSocket();
      const zipformerFinal = finalText.trim();
      if (cancelled || !finalPolishModel || polishSamples16k < Math.floor(16000 * 0.35)) {
        polishChunks16k.length = 0;
        return { text: zipformerFinal, zipformerText: zipformerFinal, polished: false, durationSec, peak };
      }

      // Hybrid polish pass: keep Zipformer final visible while Whisper refines punctuation & domain terms
      opts.onPolishing?.(zipformerFinal);
      const merged16k = new Float32Array(polishSamples16k);
      let writeOff = 0;
      for (let i = 0; i < polishChunks16k.length; i++) {
        const c = polishChunks16k[i];
        merged16k.set(c, writeOff);
        writeOff += c.length;
      }
      polishChunks16k.length = 0;
      const wavBlob = encodeWav16k(merged16k, 16000);

      const ctrl = new AbortController();
      polishAbortCtrl = ctrl;
      try {
        const res = await transcribeAudioOffline(wavBlob, {
          partial: false,
          model: finalPolishModel,
          activePaperId: opts.activePaperId ?? undefined,
          signal: ctrl.signal,
        });
        if (!cancelled && !ctrl.signal.aborted && !res?.skipped && res?.text?.trim()) {
          const polishedText = res.text.trim();
          return { text: polishedText, zipformerText: zipformerFinal, polished: true, durationSec, peak };
        }
      } catch (err) {
        if (!cancelled && !ctrl.signal.aborted) {
          console.warn("[LitGraph STT polish] Falling back to Zipformer final:", err);
        }
      } finally {
        if (polishAbortCtrl === ctrl) polishAbortCtrl = null;
      }
      return { text: zipformerFinal, zipformerText: zipformerFinal, polished: false, durationSec, peak };
    },
    cancel: () => {
      cancelled = true;
      polishAbortCtrl?.abort();
      polishAbortCtrl = null;
      cleanupAudio();
      preReadyQueue.length = 0;
      polishChunks16k.length = 0;
      if (finalResolve) {
        const r = finalResolve;
        finalResolve = null;
        r("");
      }
      closeSocket();
    },
  };
}

/**
 * Persistent singleton Web Worker client for Telegram's offline TinyASR (WASM SIMD).
 */
export interface TinyAsrRecorderHandle {
  stop: () => Promise<{ text: string; durationSec: number; peak: number }>;
  cancel: () => void;
}

export interface TinyAsrRecorderOptions {
  apiBase?: string;
  deviceId?: string;
  acronyms?: string[];
  onLevel?: (rms01: number) => void;
  onPartial?: (text: string) => void;
  onError?: (message: string) => void;
  maxDurationSec?: number;
  onMaxDuration?: () => void;
}

const TINYASR_BASE_ACRONYMS: Record<string, string> = {
  pdf: "PDF",
  pdfs: "PDFs",
  llm: "LLM",
  llms: "LLMs",
  rag: "RAG",
  ai: "AI",
  ml: "ML",
  nlp: "NLP",
  ocr: "OCR",
  api: "API",
  sql: "SQL",
  sqlite: "SQLite",
  arxiv: "arXiv",
  litgraph: "LitGraph",
  dft: "DFT",
  bft: "BFT",
  gpu: "GPU",
  cpu: "CPU",
  ram: "RAM",
  vram: "VRAM",
};

const TINYASR_ACRONYM_STOPWORDS = new Set([
  "the", "of", "and", "for", "with", "from", "that", "this", "into", "over", "under",
  "using", "in", "on", "at", "to", "by", "as", "is", "are", "was", "were", "be", "an",
  "or", "no", "not", "via", "vs", "per", "all", "new", "our", "its", "can", "may", "how",
  "why", "who", "what", "when",
]);

function normalizeKnownAcronyms(text: string, extraAcronyms?: string[]): string {
  if (!text) return "";
  const map: Record<string, string> = { ...TINYASR_BASE_ACRONYMS };
  if (extraAcronyms) {
    for (const raw of extraAcronyms) {
      const clean = raw.trim();
      const k = clean.toLowerCase();
      if (clean.length >= 2 && clean.length <= 10 && !TINYASR_ACRONYM_STOPWORDS.has(k)) {
        map[k] = clean;
      }
    }
  }
  return text.replace(/\b([A-Za-z][A-Za-z0-9'-]*)\b/g, (tok) => {
    const mapped = map[tok.toLowerCase()];
    return mapped ?? tok;
  });
}

class TinyAsrWorkerClient {
  private worker: Worker | null = null;
  private readyPromise: Promise<void> | null = null;
  private initialized = false;
  private activeOnPartial: ((text: string) => void) | null = null;
  private activeOnError: ((msg: string) => void) | null = null;
  private finalResolve: ((text: string) => void) | null = null;
  private startResolve: (() => void) | null = null;
  private startReject: ((err: Error) => void) | null = null;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (typeof Worker === "undefined") {
      throw new Error("Web Workers unavailable in this browser");
    }
    const w = new Worker("/tinyasr-worker.js");
    w.onmessage = (ev: MessageEvent<{ type?: string; text?: string; detail?: string }>) => {
      const m = ev.data || {};
      if (m.type === "started") {
        const r = this.startResolve;
        this.startResolve = null;
        this.startReject = null;
        r?.();
        return;
      }
      if (m.type === "partial" && typeof m.text === "string") {
        this.activeOnPartial?.(m.text);
        return;
      }
      if (m.type === "final" && typeof m.text === "string") {
        const r = this.finalResolve;
        this.finalResolve = null;
        r?.(m.text);
        return;
      }
      if (m.type === "error") {
        const detail = m.detail || "TinyASR worker error";
        if (this.startReject) {
          const rej = this.startReject;
          this.startResolve = null;
          this.startReject = null;
          rej(new Error(detail));
        } else {
          this.activeOnError?.(detail);
        }
      }
    };
    w.onerror = (ev) => {
      const msg = ev.message || "TinyASR worker failed to load";
      if (this.startReject) {
        const rej = this.startReject;
        this.startResolve = null;
        this.startReject = null;
        rej(new Error(msg));
      } else {
        this.activeOnError?.(msg);
      }
    };
    this.worker = w;
    return w;
  }

  async ensureReady(apiBase?: string): Promise<void> {
    if (this.initialized && this.worker) return;
    if (this.readyPromise) return this.readyPromise;
    const base = apiBase ?? getApiBase();
    const w = this.ensureWorker();
    this.readyPromise = new Promise<void>((resolve, reject) => {
      const onInitMsg = (ev: MessageEvent<{ type?: string; detail?: string }>) => {
        const m = ev.data || {};
        if (m.type === "ready") {
          w.removeEventListener("message", onInitMsg);
          this.initialized = true;
          resolve();
        } else if (m.type === "error") {
          w.removeEventListener("message", onInitMsg);
          this.readyPromise = null;
          reject(new Error(m.detail || "TinyASR init failed"));
        }
      };
      w.addEventListener("message", onInitMsg);
      w.postMessage({ type: "init", apiBase: base, lang: "en" });
    });
    return this.readyPromise;
  }

  async startSession(
    onPartial: (text: string) => void,
    onError: (msg: string) => void
  ): Promise<void> {
    const w = this.ensureWorker();
    this.activeOnPartial = onPartial;
    this.activeOnError = onError;
    await new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
      w.postMessage({ type: "start", lang: "en" });
    });
  }

  pushPcm(pcm: Float32Array): void {
    if (!this.worker || pcm.length === 0) return;
    this.worker.postMessage({ type: "push", pcm }, [pcm.buffer]);
  }

  async finish(lastPartial: string, timeoutMs = 2500): Promise<string> {
    if (!this.worker) return lastPartial;
    return new Promise<string>((resolve) => {
      const timer = window.setTimeout(() => {
        if (this.finalResolve) {
          this.finalResolve = null;
          this.activeOnPartial = null;
          this.activeOnError = null;
          resolve(lastPartial);
        }
      }, timeoutMs);
      this.finalResolve = (txt: string) => {
        window.clearTimeout(timer);
        this.activeOnPartial = null;
        this.activeOnError = null;
        resolve(txt);
      };
      this.worker!.postMessage({ type: "finish" });
    });
  }

  cancel(): void {
    this.activeOnPartial = null;
    this.activeOnError = null;
    this.finalResolve = null;
    this.startResolve = null;
    this.startReject = null;
    try {
      this.worker?.postMessage({ type: "cancel" });
    } catch {
      /* ignore */
    }
  }
}

let tinyAsrClientSingleton: TinyAsrWorkerClient | null = null;

function getTinyAsrClient(): TinyAsrWorkerClient {
  if (!tinyAsrClientSingleton) {
    tinyAsrClientSingleton = new TinyAsrWorkerClient();
  }
  return tinyAsrClientSingleton;
}

export function preloadTinyAsr(apiBase?: string): void {
  if (typeof window === "undefined" || typeof Worker === "undefined") return;
  void getTinyAsrClient()
    .ensureReady(apiBase)
    .catch(() => {
      /* silent warm-up; startTinyAsrRecorder will surface/fallback cleanly */
    });
}

export async function startTinyAsrRecorder(
  opts: TinyAsrRecorderOptions = {}
): Promise<TinyAsrRecorderHandle> {
  const client = getTinyAsrClient();
  await client.ensureReady(opts.apiBase);

  const audioConstraints: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    ...(opts.deviceId && opts.deviceId !== "default" ? { deviceId: { ideal: opts.deviceId } } : {}),
  };

  const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  let lastPartial = "";
  try {
    await client.startSession(
      (rawText) => {
        const clean = normalizeKnownAcronyms(rawText, opts.acronyms);
        lastPartial = clean;
        opts.onPartial?.(clean);
      },
      (msg) => opts.onError?.(msg)
    );
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
    throw err;
  }

  const inputRate = ctx.sampleRate || 48000;
  const ratio = inputRate / 16000;
  const CHUNK_SAMPLES = 1440; // ~90ms at 16 kHz
  const maxDurationSec = opts.maxDurationSec ?? 60;
  const maxSamples16k = Math.floor(16000 * maxDurationSec);

  const source = ctx.createMediaStreamSource(stream);
  const dummySink = ctx.createMediaStreamDestination();

  let carry: Float32Array<ArrayBufferLike> = new Float32Array(0);
  let resamplePos = 0;
  const pending16k: number[] = [];
  let totalSamples16k = 0;
  let maxPeakOverall = 0;
  let smoothedLevel = 0;
  let stopped = false;
  let maxHitFired = false;

  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let workletBlobUrl: string | null = null;
  let watchdogTimer: number | null = null;
  let sawAnyFrame = false;

  const flushChunk = (count: number) => {
    if (count <= 0) return;
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = pending16k[i];
    pending16k.splice(0, count);
    client.pushPcm(out);
  };

  const pushFrame = (samples: Float32Array) => {
    if (stopped || samples.length === 0) return;
    let sum = 0;
    let framePeak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > framePeak) framePeak = a;
      sum += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sum / samples.length);
    if (framePeak > maxPeakOverall) maxPeakOverall = framePeak;

    const visual = Math.min(1, Math.pow(rms * 14.0, 0.85));
    smoothedLevel = smoothedLevel * 0.6 + visual * 0.4;
    opts.onLevel?.(smoothedLevel);

    if (totalSamples16k >= maxSamples16k) {
      if (!maxHitFired) {
        maxHitFired = true;
        opts.onMaxDuration?.();
      }
      return;
    }

    if (Math.abs(ratio - 1.0) < 1e-6) {
      for (let i = 0; i < samples.length; i++) {
        pending16k.push(samples[i]);
        totalSamples16k += 1;
      }
    } else {
      let merged: Float32Array<ArrayBufferLike>;
      if (carry.length > 0) {
        merged = new Float32Array(carry.length + samples.length);
        merged.set(carry, 0);
        merged.set(samples, carry.length);
      } else {
        merged = samples;
      }
      while (resamplePos + ratio <= merged.length) {
        const fStart = resamplePos;
        const fEnd = resamplePos + ratio;
        const iStart = Math.floor(fStart);
        const iEnd = Math.min(merged.length - 1, Math.floor(fEnd));
        let acc = 0;
        let weight = 0;
        for (let j = iStart; j <= iEnd; j++) {
          const w = Math.min(fEnd, j + 1) - Math.max(fStart, j);
          if (w > 0) {
            acc += merged[j] * w;
            weight += w;
          }
        }
        pending16k.push(weight > 0 ? acc / weight : 0);
        totalSamples16k += 1;
        resamplePos = fEnd;
      }
      const consumed = Math.floor(resamplePos);
      if (consumed > 0 && consumed <= merged.length) {
        carry = merged.slice(consumed);
        resamplePos -= consumed;
      } else {
        carry = merged;
      }
    }

    while (pending16k.length >= CHUNK_SAMPLES) {
      flushChunk(CHUNK_SAMPLES);
    }
  };

  const attachScriptFallback = () => {
    if (stopped || scriptNode) return;
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
    } catch {}
    scriptNode = ctx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = (ev) => {
      sawAnyFrame = true;
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      pushFrame(copy);
    };
    source.connect(scriptNode);
    scriptNode.connect(dummySink);
  };

  let usedWorklet = false;
  if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
    try {
      workletBlobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(workletBlobUrl);
      workletNode = new AudioWorkletNode(ctx, "litgraph-pcm-processor");
      workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data) {
          sawAnyFrame = true;
          pushFrame(ev.data);
        }
      };
      source.connect(workletNode);
      workletNode.connect(dummySink);
      usedWorklet = true;
      watchdogTimer = window.setTimeout(() => {
        if (!stopped && !sawAnyFrame) attachScriptFallback();
      }, 350);
    } catch {
      usedWorklet = false;
    }
  }

  if (!usedWorklet) {
    attachScriptFallback();
  }

  const cleanupAudio = () => {
    stopped = true;
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
        workletNode = null;
      }
      if (scriptNode) {
        scriptNode.onaudioprocess = null;
        scriptNode.disconnect();
        scriptNode = null;
      }
      source.disconnect();
      dummySink.disconnect();
    } catch {}
    if (workletBlobUrl) {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = null;
    }
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };

  return {
    stop: async () => {
      const peak = maxPeakOverall;
      const durationSec = totalSamples16k / 16000;
      cleanupAudio();
      if (pending16k.length > 0) {
        flushChunk(pending16k.length);
      }
      const rawFinal = await client.finish(lastPartial, 2500);
      const finalText = normalizeKnownAcronyms(rawFinal || lastPartial, opts.acronyms).trim();
      return { text: finalText, durationSec, peak };
    },
    cancel: () => {
      cleanupAudio();
      pending16k.length = 0;
      client.cancel();
    },
  };
}

/**
 * LocalAgreement / trailing-word stabilization for live STT previews.
 * - Longest common word prefix across consecutive polls = confirmed stable text.
 * - While speech is still ongoing (no pause yet) and the latest transcript extends
 *   past the confirmed prefix, hold back the very last 1 unfinished word so mid-syllable
 *   Whisper guesses do not flash across the screen.
 */
export function stabilizePartialTranscript(
  prevRaw: string,
  currRaw: string,
  opts?: { isFinal?: boolean; hasPause?: boolean; prevDisplayed?: string }
): string {
  const currClean = (currRaw || "").trim();
  const prevDisplayedClean = (opts?.prevDisplayed ?? prevRaw ?? "").trim();
  if (!currClean) {
    return opts?.isFinal ? "" : prevDisplayedClean;
  }
  if (opts?.isFinal || opts?.hasPause) return currClean;

  const currWords = currClean.split(/\s+/).filter(Boolean);
  const prevClean = (prevRaw || "").trim();
  if (!prevClean) {
    return currWords.length > 1 ? currWords.slice(0, -1).join(" ") : currClean;
  }

  const prevWords = prevClean.split(/\s+/).filter(Boolean);
  const prevDispWords = prevDisplayedClean ? prevDisplayedClean.split(/\s+/).filter(Boolean) : prevWords;
  const norm = (w: string) => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");

  let prefixLen = 0;
  const maxCheck = Math.min(prevWords.length, currWords.length);
  while (prefixLen < maxCheck && norm(prevWords[prefixLen]) === norm(currWords[prefixLen])) {
    prefixLen += 1;
  }

  const candidateWords =
    currWords.length > prefixLen && currWords.length > 1 ? currWords.slice(0, -1) : currWords;

  // Guard against backwards shrink caused by minor mid-sentence fluctuations (e.g. "a" vs "the")
  // or transient Whisper partial drops.
  if (candidateWords.length < prevDispWords.length - 2) {
    if (currWords.length >= prevDispWords.length - 2) {
      return (currWords.length > 1 ? currWords.slice(0, -1) : currWords).join(" ");
    }
    return prevDispWords.join(" ");
  }

  return candidateWords.join(" ");
}

/** Align speech cleaning with backend src/voice_engine.py clean_text_for_speech() and chunk without truncating. */
export function splitSpeechChunks(text: string): string[] {
  const cleaned = (text || "")
    .replace(/```[\s\S]*?```/g, " code block omitted. ")
    .replace(/\$\$[\s\S]*?\$\$/g, " equation. ")
    .replace(/\$[^$\n]+\$/g, " formula ")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .replace(/\[[^\]]*\.pdf[^\]]*\]/gi, "")
    .replace(/\[E\d+(?:\s*[-–,]\s*E?\d+)*\]/g, "")
    .replace(/\[(\d+)\]/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[#*_`~>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];

  const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [cleaned];
  const chunks: string[] = [];
  let current = "";
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    const limit = chunks.length === 0 ? 180 : 350;
    if (current && current.length + s.length + 1 > limit) {
      chunks.push(current);
      current = s;
    } else {
      current = current ? `${current} ${s}` : s;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
