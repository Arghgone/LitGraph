"use client";

/**
 * 100% offline real-time microphone streamer.
 * Captures live mono PCM via WebAudio (no MediaRecorder wait, no ffmpeg, no cloud),
 * downsamples to 16 kHz WAV on the fly, feeds real-time RMS to GlyphMoundVoiceInput,
 * and emits serialized rolling-buffer WAV snapshots every ~750ms while speaking so
 * local faster-whisper crystallizes words live out of the mound.
 */
export interface OfflineRecorderHandle {
  stop: () => Promise<Blob>;
  cancel: () => void;
}

export interface OfflineRecorderOptions {
  onLevel?: (rms01: number) => void;
  /** Called periodically (~750ms) with cumulative 16kHz WAV while speech is active. Serialized: never overlaps. */
  onPartialAudio?: (wav: Blob, signal: AbortSignal) => Promise<void>;
  partialIntervalMs?: number;
}

function downsampleTo16k(chunks: Float32Array[], inputRate: number): Float32Array {
  let totalLen = 0;
  for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].length;
  if (totalLen === 0) return new Float32Array(0);

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], offset);
    offset += chunks[i].length;
  }

  const targetRate = 16000;
  if (inputRate === targetRate) return merged;

  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(totalLen / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(totalLen, Math.max(start + 1, Math.floor((i + 1) * ratio)));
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
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  // Route through 0-gain node so onaudioprocess ticks with zero speaker feedback
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(ctx.destination);

  const pcmChunks: Float32Array[] = [];
  const maxSamples = inputRate * 60; // Cap at 60s
  let totalSamples = 0;
  let lastTranscribedSamples = 0;
  let peakSinceLastPoll = 0;
  let stopped = false;
  let partialBusy = false;
  let activePartialAbort: AbortController | null = null;

  processor.onaudioprocess = (ev) => {
    if (stopped) return;
    const ch = ev.inputBuffer.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    const rms = Math.sqrt(sum / ch.length);
    const level = Math.min(1, rms * 4.8);
    if (level > peakSinceLastPoll) peakSinceLastPoll = level;
    opts.onLevel?.(level);

    if (totalSamples < maxSamples) {
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      pcmChunks.push(copy);
      totalSamples += copy.length;
    }
  };

  let pollTimer: number | null = null;
  if (opts.onPartialAudio) {
    const intervalMs = Math.max(450, opts.partialIntervalMs ?? 750);
    const tickPartial = async () => {
      if (stopped) return;
      // Only fire when at least ~0.45s of new audio exists and some voice energy was heard
      const newSamples = totalSamples - lastTranscribedSamples;
      if (!partialBusy && totalSamples >= inputRate * 0.45 && newSamples >= inputRate * 0.35 && peakSinceLastPoll > 0.035) {
        partialBusy = true;
        const snapshotSamples = totalSamples;
        peakSinceLastPoll = 0;
        const ctrl = new AbortController();
        activePartialAbort = ctrl;
        try {
          const wav = encodeWav16k(downsampleTo16k(pcmChunks, inputRate), 16000);
          await opts.onPartialAudio!(wav, ctrl.signal);
          lastTranscribedSamples = snapshotSamples;
        } catch {
          // Ignore aborted or transient partial tick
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
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      silentGain.disconnect();
    } catch {}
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
