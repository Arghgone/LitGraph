"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

const GLYPHS = ["·", ":", "-", "+", "*", "#", "%", "@"];

export interface SpokenMorphWord {
  id: string;
  word: string;
  bornAt: number;
}

export interface GlyphVoiceState {
  listening: boolean;
  supported: boolean;
  spokenWords: SpokenMorphWord[];
  bandsRef: React.RefObject<Float32Array>;
  ampRef: React.RefObject<number>;
  caretRatioRef: React.RefObject<number>;
  launchSparksRef: React.RefObject<
    Array<{ x: number; y: number; vx: number; vy: number; ch: string; life: number; color: string }>
  >;
  toggle: () => void;
  stop: () => void;
}

export function useGlyphVoiceDictation(
  currentValue: string,
  onValueChange: (nextValue: string) => void,
  disabled = false
): GlyphVoiceState {
  const [listening, setListening] = useState(false);
  const [supported, setSupported] = useState(true);
  const [spokenWords, setSpokenWords] = useState<SpokenMorphWord[]>([]);

  const recRef = useRef<{ stop: () => void } | null>(null);
  const baseTextRef = useRef("");
  const prevWordCountRef = useRef(0);
  const currentValueRef = useRef(currentValue);
  currentValueRef.current = currentValue;
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;

  const bandsRef = useRef<Float32Array>(new Float32Array(54));
  const ampRef = useRef(0.24);
  const caretRatioRef = useRef(0.18);
  const launchSparksRef = useRef<
    Array<{ x: number; y: number; vx: number; vy: number; ch: string; life: number; color: string }>
  >([]);
  const audioCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    if (!w.SpeechRecognition && !w.webkitSpeechRecognition) {
      setSupported(false);
    }
    return () => {
      recRef.current?.stop();
      audioCleanupRef.current?.();
    };
  }, []);

  const triggerWordLaunch = useCallback((count: number) => {
    const colors = ["#4949fe", "#949cfe", "#fe5f14", "#fffe71", "#ffffff"];
    const originX = 16 + caretRatioRef.current * (680 - 32);
    for (let k = 0; k < Math.min(18, count * 7); k++) {
      launchSparksRef.current.push({
        x: originX + (Math.random() - 0.5) * 46,
        y: 44 + Math.random() * 14,
        vx: (Math.random() - 0.5) * 24,
        vy: -135 - Math.random() * 90,
        ch: GLYPHS[Math.floor(Math.random() * GLYPHS.length)],
        life: 1,
        color: colors[k % colors.length],
      });
    }
  }, []);

  const stop = useCallback(() => {
    try {
      recRef.current?.stop();
    } catch {
      /* ignore */
    }
    recRef.current = null;
    audioCleanupRef.current?.();
    audioCleanupRef.current = null;
    setListening(false);
    setSpokenWords([]);
    prevWordCountRef.current = 0;
  }, []);

  const toggle = useCallback(async () => {
    if (disabled || !supported) return;
    if (listening) {
      stop();
      return;
    }

    const w = window as unknown as Record<string, unknown>;
    const SpeechRec = (w.SpeechRecognition || w.webkitSpeechRecognition) as
      | (new () => {
          continuous: boolean;
          interimResults: boolean;
          lang: string;
          onresult:
            | ((ev: {
                results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
              }) => void)
            | null;
          onerror: (() => void) | null;
          onend: (() => void) | null;
          start: () => void;
          stop: () => void;
        })
      | undefined;

    if (!SpeechRec) return;

    baseTextRef.current = currentValueRef.current.trim();
    setSpokenWords([]);
    prevWordCountRef.current = 0;
    caretRatioRef.current = baseTextRef.current ? 0.35 : 0.14;

    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const ac = new AudioContext();
        const src = ac.createMediaStreamSource(stream);
        const analyser = ac.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.72;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        let active = true;
        const sample = () => {
          if (!active) return;
          analyser.getByteFrequencyData(data);
          let sum = 0;
          const bands = bandsRef.current;
          for (let i = 0; i < bands.length; i++) {
            const distFromCenter = Math.abs(i - bands.length / 2) / (bands.length / 2);
            const bin = Math.min(data.length - 1, Math.floor(distFromCenter * (data.length * 0.55)));
            const v = data[bin] / 255;
            bands[i] = v;
            sum += v;
          }
          ampRef.current = 0.18 + Math.min(0.95, (sum / bands.length) * 2.1);
          requestAnimationFrame(sample);
        };
        sample();
        audioCleanupRef.current = () => {
          active = false;
          stream.getTracks().forEach((tr) => tr.stop());
          ac.close().catch(() => {});
        };
      } catch {
        ampRef.current = 0.4;
      }
    }

    const rec = new SpeechRec();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (ev) => {
      let finalStr = "";
      let interimStr = "";
      for (let i = 0; i < ev.results.length; i++) {
        const r = ev.results[i];
        const txt = r[0]?.transcript ?? "";
        if (r.isFinal) finalStr += txt + " ";
        else interimStr += txt;
      }
      const spoken = `${finalStr}${interimStr}`.replace(/\s+/g, " ").trim();
      const words = spoken ? spoken.split(" ") : [];
      const now = performance.now();

      if (words.length > prevWordCountRef.current) {
        triggerWordLaunch(words.length - prevWordCountRef.current);
      }
      prevWordCountRef.current = words.length;

      setSpokenWords((prev) =>
        words.map((word, idx) => {
          const existing = prev[idx];
          if (existing && existing.word === word) return existing;
          return { id: `${idx}-${word}`, word, bornAt: now };
        })
      );

      const nextFull = baseTextRef.current ? `${baseTextRef.current} ${spoken}` : spoken;
      onValueChangeRef.current(nextFull.trim());
    };
    rec.onerror = () => stop();
    rec.onend = () => stop();
    recRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      stop();
    }
  }, [disabled, supported, listening, stop, triggerWordLaunch]);

  return {
    listening,
    supported,
    spokenWords,
    bandsRef,
    ampRef,
    caretRatioRef,
    launchSparksRef,
    toggle,
    stop,
  };
}

function CrystallizingWord({ word, bornAt }: { word: string; bornAt: number }) {
  const [rendered, setRendered] = useState(() =>
    word.replace(/\S/g, (_, idx) => GLYPHS[idx % GLYPHS.length])
  );

  useEffect(() => {
    let raf = 0;
    const dur = 380;
    const tick = (now: number) => {
      const p = Math.min(1, (now - bornAt) / dur);
      const locked = Math.floor(p * word.length);
      let out = "";
      for (let i = 0; i < word.length; i++) {
        if (i < locked) out += word[i];
        else out += GLYPHS[(i * 5 + Math.floor(now / 32)) % GLYPHS.length];
      }
      setRendered(out);
      if (p < 1) raf = requestAnimationFrame(tick);
      else setRendered(word);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [word, bornAt]);

  return (
    <motion.span
      initial={{ opacity: 0, y: 26, scale: 0.78, filter: "blur(3px)" }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
      transition={{ type: "spring", stiffness: 360, damping: 24 }}
      className="inline-block text-[13.5px] leading-[1.55] text-[var(--text-primary)]"
    >
      {rendered}
    </motion.span>
  );
}

/**
 * Top text area overlay while dictating: tracks the live horizontal caret
 * position so the ASCII mound below shifts right beneath the newest word!
 */
export function CrystallizingWordOverlay({
  baseText,
  words,
  caretRatioRef,
}: {
  baseText: string;
  words: SpokenMorphWord[];
  caretRatioRef: React.RefObject<number>;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const caretRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    const box = containerRef.current;
    const marker = caretRef.current;
    if (!box || !marker) return;
    const br = box.getBoundingClientRect();
    const mr = marker.getBoundingClientRect();
    if (br.width > 20) {
      const ratio = (mr.left - br.left) / br.width;
      caretRatioRef.current = Math.max(0.1, Math.min(0.9, ratio));
    }
  }, [baseText, words, caretRatioRef]);

  return (
    <div
      ref={containerRef}
      className="pointer-events-none flex min-h-[24px] flex-wrap items-baseline gap-x-1.5 gap-y-0.5 py-0.5 text-[13.5px] leading-[1.55]"
    >
      {baseText && <span className="text-[var(--text-secondary)]">{baseText}</span>}
      {words.length === 0 ? (
        <span className="font-mono text-xs text-[var(--text-muted)]">
          Speak — glyphs rise directly under your words…
        </span>
      ) : (
        words.map((w) => <CrystallizingWord key={w.id} word={w.word} bornAt={w.bornAt} />)
      )}
      <span
        ref={caretRef}
        className="inline-block h-3.5 w-[2px] translate-y-0.5 rounded-full bg-[#fe5f14] animate-pulse"
      />
    </div>
  );
}

/**
 * Seamless borderless ASCII Glyph Mound directly below the text field.
 * The crest tracks horizontally beneath the live text caret and fires
 * glowing glyphs straight upward into each incoming word.
 */
export function GlyphMoundBelowField({ voice }: { voice: GlyphVoiceState }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!voice.listening) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = 680;
    const H = 64;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let raf = 0;
    const t0 = performance.now();
    let last = t0;
    const cols = 54;
    const rows = 6;
    const colHeights = new Float32Array(cols);
    let smoothCrestU = voice.caretRatioRef.current;

    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = (now - t0) / 1000;
      ctx.clearRect(0, 0, W, H);
      ctx.font = "600 10px JetBrains Mono, ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      // Smoothly glide active mound peak directly under the live caret
      smoothCrestU += (voice.caretRatioRef.current - smoothCrestU) * Math.min(1, dt * 8);

      const bands = voice.bandsRef.current;
      const amp = voice.ampRef.current;

      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        // Primary crest centered at live caret + gentle broad base swell
        const caretPeak = Math.exp(-Math.pow((u - smoothCrestU) * 4.4, 2));
        const baseSwell = 0.28 * Math.exp(-Math.pow((u - 0.5) * 2.4, 2));
        const env = Math.min(1, caretPeak * 0.86 + baseSwell);

        const liveBand = bands[c] || 0;
        const organicWave =
          0.54 +
          0.26 * Math.sin(t * 6.2 + c * 0.38) +
          0.2 * Math.cos(t * 4.0 - c * 0.25);
        const targetH = env * (1.0 + (amp * 3.1 + liveBand * 4.4) * organicWave);
        colHeights[c] += (targetH - colHeights[c]) * 0.25;

        const litRows = Math.min(rows, Math.max(1, Math.round(colHeights[c])));
        const x = 14 + u * (W - 28);

        for (let r = 0; r < litRows; r++) {
          const y = H - 6 - r * 8.8;
          const heat = r / Math.max(1, rows - 1);
          const glyphIdx = Math.min(
            GLYPHS.length - 1,
            Math.floor(
              (heat * 0.72 + caretPeak * 0.28 + ((c + Math.floor(t * 11)) % 3) * 0.08) *
                GLYPHS.length
            )
          );
          const ch = GLYPHS[glyphIdx];

          if (heat > 0.8) ctx.fillStyle = "#ffffff";
          else if (heat > 0.62) ctx.fillStyle = "#fffe71";
          else if (heat > 0.44) ctx.fillStyle = "#fe5f14";
          else if (heat > 0.26) ctx.fillStyle = "#e11802";
          else if (heat > 0.12) ctx.fillStyle = "#949cfe";
          else ctx.fillStyle = "#4949fe";

          ctx.globalAlpha = 0.24 + env * 0.76;
          ctx.fillText(ch, x, y);
        }
      }

      // Rising ASCII particles launching UPWARD from the caret crest straight into the text
      const sparks = voice.launchSparksRef.current;
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.life -= dt * 2.1;
        if (sp.life <= 0 || sp.y < -8) {
          sparks.splice(i, 1);
          continue;
        }
        ctx.globalAlpha = sp.life;
        ctx.fillStyle = sp.color;
        ctx.fillText(sp.ch, sp.x, sp.y);
      }

      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [voice.listening, voice.bandsRef, voice.ampRef, voice.caretRatioRef, voice.launchSparksRef]);

  return (
    <AnimatePresence initial={false}>
      {voice.listening && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          className="overflow-hidden"
        >
          {/* Borderless shared cavity melting smoothly under the text field */}
          <div className="px-3 pb-1.5 pt-0">
            <canvas
              ref={canvasRef}
              style={{ width: "100%", height: 64 }}
              className="block w-full"
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}