"use client";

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
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(sliceLen, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += merged[j];
    out[i] = sum / (end - start);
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
    echoCancellation: false,
    noiseSuppression: false,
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
  const tailWindowSamples = Math.floor(inputRate * 8.0);
  const commitThresholdSamples = Math.floor(inputRate * 7.5);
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
    const intervalMs = Math.max(450, opts.partialIntervalMs ?? 650);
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
      const startSample = Math.max(windowStartSample, totalSamples - tailWindowSamples);
      const finalSamples = downsampleRangeTo16k(pcmChunks, inputRate, startSample, totalSamples);
      const durationSec = finalSamples.length / 16000;
      const peak = maxPeakOverall;
      const prefix = committedPrefix.trim();
      cleanup();
      return { wav: encodeWav16k(finalSamples, 16000), durationSec, peak, committedPrefix: prefix };
    },
    cancel: () => {
      cleanup();
    },
  };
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
