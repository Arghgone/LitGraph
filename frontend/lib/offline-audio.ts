"use client";

/**
 * 100% offline real-time microphone streamer.
 * Uses an off-main-thread AudioWorklet (with ScriptProcessorNode fallback) to capture
 * live mono PCM, downsample to 16 kHz WAV on the fly, drive live mic RMS visualization,
 * and emit serialized rolling-buffer WAV snapshots every ~650ms so local faster-whisper
 * crystallizes words in real time as you speak.
 */
export interface OfflineRecorderHandle {
  stop: () => Promise<Blob>;
  cancel: () => void;
}

export interface OfflineRecorderOptions {
  onLevel?: (rms01: number) => void;
  onPartialAudio?: (wav: Blob, signal: AbortSignal) => Promise<void>;
  onError?: (message: string) => void;
  partialIntervalMs?: number;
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

function downsampleTo16k(chunks: Float32Array[], inputRate: number, maxSeconds?: number): Float32Array {
  let totalLen = 0;
  for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].length;
  if (totalLen === 0) return new Float32Array(0);

  const maxInSamples = maxSeconds ? Math.floor(maxSeconds * inputRate) : totalLen;
  const skip = Math.max(0, totalLen - maxInSamples);
  const sliceLen = totalLen - skip;

  const merged = new Float32Array(sliceLen);
  let seen = 0;
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const cEnd = seen + c.length;
    if (cEnd <= skip) {
      seen = cEnd;
      continue;
    }
    const startIdx = Math.max(0, skip - seen);
    const sub = startIdx > 0 ? c.subarray(startIdx) : c;
    merged.set(sub, offset);
    offset += sub.length;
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
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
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

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === "suspended") {
    await ctx.resume().catch(() => {});
  }

  const inputRate = ctx.sampleRate || 48000;
  const source = ctx.createMediaStreamSource(stream);
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  const pcmChunks: Float32Array[] = [];
  const maxSamples = inputRate * 60;
  let totalSamples = 0;
  let lastTranscribedSamples = 0;
  let peakSinceLastPoll = 0;
  let smoothedLevel = 0;
  let stopped = false;
  let partialBusy = false;
  let activePartialAbort: AbortController | null = null;

  const pushFrame = (samples: Float32Array) => {
    if (stopped || samples.length === 0) return;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / samples.length);
    const instant = Math.min(1, rms * 6.5);
    smoothedLevel = smoothedLevel * 0.65 + instant * 0.35;
    if (instant > peakSinceLastPoll) peakSinceLastPoll = instant;
    opts.onLevel?.(smoothedLevel);

    if (totalSamples < maxSamples) {
      pcmChunks.push(samples);
      totalSamples += samples.length;
    }
  };

  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let workletBlobUrl: string | null = null;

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
      workletNode.connect(silentGain);
      silentGain.connect(ctx.destination);
      usedWorklet = true;
    } catch {
      usedWorklet = false;
    }
  }

  if (!usedWorklet) {
    scriptNode = ctx.createScriptProcessor(4096, 1, 1);
    scriptNode.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      pushFrame(copy);
    };
    source.connect(scriptNode);
    scriptNode.connect(silentGain);
    silentGain.connect(ctx.destination);
  }

  let pollTimer: number | null = null;
  if (opts.onPartialAudio) {
    const intervalMs = Math.max(450, opts.partialIntervalMs ?? 650);
    const tickPartial = async () => {
      if (stopped) return;
      const newSamples = totalSamples - lastTranscribedSamples;
      // Fire as soon as >= 0.45s of audio exists and >= 0.3s of new speech arrived
      if (!partialBusy && totalSamples >= inputRate * 0.45 && newSamples >= inputRate * 0.30 && peakSinceLastPoll > 0.015) {
        partialBusy = true;
        const snapshotSamples = totalSamples;
        peakSinceLastPoll = 0;
        const ctrl = new AbortController();
        activePartialAbort = ctrl;
        try {
          const wav = encodeWav16k(downsampleTo16k(pcmChunks, inputRate, 24), 16000);
          await opts.onPartialAudio!(wav, ctrl.signal);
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
      silentGain.disconnect();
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
      const finalSamples = downsampleTo16k(pcmChunks, inputRate);
      cleanup();
      return encodeWav16k(finalSamples, 16000);
    },
    cancel: () => {
      cleanup();
    },
  };
}

/** Split markdown/prose into clean short chunks so TTS starts speaking in < 0.8s. */
export function splitSpeechChunks(text: string): string[] {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\[[^\]]*\.pdf[^\]]*\]/gi, "")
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
    const limit = chunks.length === 0 ? 170 : 320;
    if (current && current.length + s.length + 1 > limit) {
      chunks.push(current);
      current = s;
    } else {
      current = current ? `${current} ${s}` : s;
    }
  }
  if (current) chunks.push(current);
  return chunks.slice(0, 10);
}
