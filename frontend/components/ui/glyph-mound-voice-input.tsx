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

export function GlyphMoundVoiceInput({
  currentValue,
  onValueChange,
  disabled = false,
}: GlyphMoundVoiceInputProps) {
  const [listening, setListening] = useState(false);
  const [supported, setSupported] = useState(true);
  const [livePreview, setLivePreview] = useState("");

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const recRef = useRef<{ stop: () => void } | null>(null);
  const baseTextRef = useRef("");
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;

  const bandsRef = useRef<Float32Array>(new Float32Array(44));
  const ampRef = useRef(0.24);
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

  // Full-width audio-reactive ASCII Glyph Mound Canvas
  useEffect(() => {
    if (!listening) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = 640;
    const H = 82;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let raf = 0;
    const t0 = performance.now();
    const cols = 44;
    const rows = 8;
    const colHeights = new Float32Array(cols);

    const draw = (now: number) => {
      const t = (now - t0) / 1000;
      ctx.clearRect(0, 0, W, H);
      ctx.font = "600 10px JetBrains Mono, ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      const bands = bandsRef.current;
      const amp = ampRef.current;

      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        // Smooth Gaussian mound envelope centered horizontally
        const bell = Math.exp(-Math.pow((u - 0.5) * 3.05, 2));
        const liveBand = bands[c] || 0;
        const organicWave =
          0.5 +
          0.3 * Math.sin(t * 6.2 + c * 0.42) +
          0.2 * Math.cos(t * 4.1 - c * 0.25);
        const targetH = bell * (1.2 + (amp * 3.8 + liveBand * 5.2) * organicWave);
        colHeights[c] += (targetH - colHeights[c]) * 0.22;

        const litRows = Math.min(rows, Math.max(1, Math.round(colHeights[c])));
        const x = 14 + u * (W - 28);

        for (let r = 0; r < litRows; r++) {
          const y = H - 8 - r * 9.2;
          const intensity = r / Math.max(1, rows - 1);
          const glyphIdx = Math.min(
            GLYPHS.length - 1,
            Math.floor((intensity * 0.7 + bell * 0.35 + ((c + Math.floor(t * 10)) % 3) * 0.08) * GLYPHS.length)
          );
          const ch = GLYPHS[glyphIdx];

          if (intensity > 0.76) ctx.fillStyle = "#fffdf5";
          else if (intensity > 0.56) ctx.fillStyle = "#fde047";
          else if (intensity > 0.36) ctx.fillStyle = "#f97316";
          else if (intensity > 0.18) ctx.fillStyle = "#e11d74";
          else ctx.fillStyle = "#22d3ee";

          ctx.globalAlpha = 0.38 + bell * 0.62;
          ctx.fillText(ch, x, y);
        }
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
    setLivePreview("");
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
                results: ArrayLike<{
                  isFinal: boolean;
                  0: { transcript: string };
                }>;
              }) => void)
            | null;
          onerror: (() => void) | null;
          onend: (() => void) | null;
          start: () => void;
          stop: () => void;
        })
      | undefined;

    if (!SpeechRec) return;

    // Snapshot existing text ONCE — prevents cumulative interim repetition
    baseTextRef.current = currentValue.trim();
    setLivePreview("");

    // Real-time microphone spectrum for reactive mound peaks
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
            // Mirror spectrum symmetrically across the mound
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
      setLivePreview(spoken);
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
        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border transition-colors cursor-pointer disabled:opacity-40 ${
          listening
            ? "border-orange-500/70 bg-orange-500/20 text-orange-300 shadow-[0_0_14px_rgba(249,115,22,0.45)]"
            : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        }`}
      >
        {listening ? <Square className="h-3 w-3 fill-current" /> : <Mic className="h-3.5 w-3.5" />}
      </button>

      {/* Full-width Glyph Mound rising smoothly above the composer */}
      <AnimatePresence>
        {listening && (
          <motion.div
            initial={{ opacity: 0, y: 14, scaleY: 0.85 }}
            animate={{ opacity: 1, y: 0, scaleY: 1 }}
            exit={{ opacity: 0, y: 10, scaleY: 0.88 }}
            transition={{ type: "spring", stiffness: 360, damping: 28 }}
            style={{ transformOrigin: "bottom center" }}
            className="pointer-events-auto absolute inset-x-0 bottom-[calc(100%+10px)] z-30 overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/96 px-4 pb-2 pt-2.5 shadow-2xl backdrop-blur-2xl"
          >
            <div className="mb-1 flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-2 w-2 shrink-0 rounded-full bg-orange-400 animate-ping" />
                <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                  {livePreview || "Listening — speak your research question…"}
                </span>
              </div>
              <button
                type="button"
                onClick={stopAll}
                className="shrink-0 rounded-full border border-orange-500/40 bg-orange-500/15 px-2.5 py-0.5 font-mono text-[10px] text-orange-300 hover:bg-orange-500/25 cursor-pointer"
              >
                Done
              </button>
            </div>
            <canvas
              ref={canvasRef}
              style={{ width: "100%", height: 82 }}
              className="block w-full"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}