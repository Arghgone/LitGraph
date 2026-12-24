"use client";

import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Mic, Square } from "lucide-react";

interface GlyphMoundVoiceInputProps {
  currentValue: string;
  onValueChange: (nextValue: string) => void;
  disabled?: boolean;
}

const GLYPHS = ["·", ":", "-", "+", "*", "#", "%", "@"];

interface MorphWord {
  id: string;
  word: string;
  bornAt: number;
}

function MorphingSpokenWord({ word, bornAt }: { word: string; bornAt: number }) {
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
        if (i < locked) {
          out += word[i];
        } else {
          out += GLYPHS[(i * 5 + Math.floor(now / 36)) % GLYPHS.length];
        }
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
      initial={{ opacity: 0, y: 26, scale: 0.72, filter: "blur(3px)" }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
      transition={{ type: "spring", stiffness: 360, damping: 24 }}
      className="inline-block font-mono text-[12px] text-[#f1f0ff]"
    >
      {rendered}
    </motion.span>
  );
}

export function GlyphMoundVoiceInput({
  currentValue,
  onValueChange,
  disabled = false,
}: GlyphMoundVoiceInputProps) {
  const [listening, setListening] = useState(false);
  const [supported, setSupported] = useState(true);
  const [spokenWords, setSpokenWords] = useState<MorphWord[]>([]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const recRef = useRef<{ stop: () => void } | null>(null);
  const baseTextRef = useRef("");
  const prevWordCountRef = useRef(0);
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;

  const bandsRef = useRef<Float32Array>(new Float32Array(48));
  const ampRef = useRef(0.24);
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

  // Spawn rising glyph sparks from mound center whenever new words crystallize
  const triggerWordLaunch = (count: number) => {
    const colors = ["#4949fe", "#949cfe", "#fe5f14", "#fffe71", "#ffffff"];
    for (let k = 0; k < Math.min(14, count * 5); k++) {
      launchSparksRef.current.push({
        x: 320 + (Math.random() - 0.5) * 180,
        y: 52 + Math.random() * 14,
        vx: (Math.random() - 0.5) * 55,
        vy: -95 - Math.random() * 85,
        ch: GLYPHS[Math.floor(Math.random() * GLYPHS.length)],
        life: 1,
        color: colors[k % colors.length],
      });
    }
  };

  useEffect(() => {
    if (!listening) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = 640;
    const H = 74;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let raf = 0;
    const t0 = performance.now();
    let last = t0;
    const cols = 48;
    const rows = 7;
    const colHeights = new Float32Array(cols);

    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = (now - t0) / 1000;
      ctx.clearRect(0, 0, W, H);
      ctx.font = "600 10px JetBrains Mono, ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      const bands = bandsRef.current;
      const amp = ampRef.current;

      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        const bell = Math.exp(-Math.pow((u - 0.5) * 3.0, 2));
        const liveBand = bands[c] || 0;
        const organicWave =
          0.52 +
          0.28 * Math.sin(t * 6.0 + c * 0.4) +
          0.2 * Math.cos(t * 4.2 - c * 0.24);
        const targetH = bell * (1.2 + (amp * 3.4 + liveBand * 4.8) * organicWave);
        colHeights[c] += (targetH - colHeights[c]) * 0.24;

        const litRows = Math.min(rows, Math.max(1, Math.round(colHeights[c])));
        const x = 14 + u * (W - 28);

        for (let r = 0; r < litRows; r++) {
          const y = H - 7 - r * 9.0;
          const heat = r / Math.max(1, rows - 1);
          const glyphIdx = Math.min(
            GLYPHS.length - 1,
            Math.floor((heat * 0.7 + bell * 0.3 + ((c + Math.floor(t * 11)) % 3) * 0.08) * GLYPHS.length)
          );
          const ch = GLYPHS[glyphIdx];

          // Louis Studios Thermal Ramp: cobalt -> lavender -> crimson -> orange -> yellow -> white
          if (heat > 0.8) ctx.fillStyle = "#ffffff";
          else if (heat > 0.62) ctx.fillStyle = "#fffe71";
          else if (heat > 0.44) ctx.fillStyle = "#fe5f14";
          else if (heat > 0.26) ctx.fillStyle = "#e11802";
          else if (heat > 0.12) ctx.fillStyle = "#949cfe";
          else ctx.fillStyle = "#4949fe";

          ctx.globalAlpha = 0.38 + bell * 0.62;
          ctx.fillText(ch, x, y);
        }
      }

      // Draw ascending ASCII glyphs flying up into the spoken words
      const sparks = launchSparksRef.current;
      for (let i = sparks.length - 1; i >= 0; i--) {
        const sp = sparks[i];
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.life -= dt * 2.1;
        if (sp.life <= 0 || sp.y < -6) {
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
  }, [listening]);

  const stopAll = () => {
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
  };

  const toggle = async () => {
    if (disabled || !supported) return;
    if (listening) {
      stopAll();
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

    baseTextRef.current = currentValue.trim();
    setSpokenWords([]);
    prevWordCountRef.current = 0;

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
        ampRef.current = 0.42;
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
    rec.onerror = () => stopAll();
    rec.onend = () => stopAll();
    recRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      stopAll();
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={toggle}
        disabled={disabled || !supported}
        title={
          !supported
            ? "Voice dictation unavailable in this browser"
            : listening
              ? "Stop voice dictation"
              : "Dictate query"
        }
        className={`flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-colors disabled:opacity-40 ${
          listening
            ? "border-[#fe5f14]/70 bg-[#fe5f14]/20 text-[#fffe71] shadow-[0_0_14px_rgba(254,95,20,0.45)]"
            : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        }`}
      >
        {listening ? <Square className="h-3 w-3 fill-current" /> : <Mic className="h-3.5 w-3.5" />}
      </button>

      <AnimatePresence>
        {listening && (
          <motion.div
            initial={{ opacity: 0, y: 14, scaleY: 0.85 }}
            animate={{ opacity: 1, y: 0, scaleY: 1 }}
            exit={{ opacity: 0, y: 10, scaleY: 0.88 }}
            transition={{ type: "spring", stiffness: 360, damping: 28 }}
            style={{ transformOrigin: "bottom center" }}
            className="pointer-events-auto absolute inset-x-0 bottom-[calc(100%+10px)] z-30 overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[#08071a]/96 px-4 pb-1.5 pt-3 shadow-2xl backdrop-blur-2xl"
          >
            {/* Landing zone where rising ASCII glyphs morph into real spoken words */}
            <div className="mb-1.5 flex min-h-[26px] items-start justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                {spokenWords.length === 0 ? (
                  <span className="flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
                    <span className="h-2 w-2 rounded-full bg-[#fe5f14] animate-ping" />
                    Speak — glyphs crystallize into words…
                  </span>
                ) : (
                  spokenWords.map((item) => (
                    <MorphingSpokenWord key={item.id} word={item.word} bornAt={item.bornAt} />
                  ))
                )}
              </div>
              <button
                type="button"
                onClick={stopAll}
                className="shrink-0 cursor-pointer rounded-full border border-[#fe5f14]/45 bg-[#fe5f14]/15 px-2.5 py-0.5 font-mono text-[10px] text-[#fffe71] hover:bg-[#fe5f14]/25"
              >
                Done
              </button>
            </div>

            <canvas
              ref={canvasRef}
              style={{ width: "100%", height: 74 }}
              className="block w-full"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}