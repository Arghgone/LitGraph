"use client";

import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Mic, MicOff } from "lucide-react";

interface GlyphMoundVoiceInputProps {
  onTranscript: (text: string) => void;
  disabled?: boolean;
}

export function GlyphMoundVoiceInput({
  onTranscript,
  disabled = false,
}: GlyphMoundVoiceInputProps) {
  const [listening, setListening] = useState(false);
  const [supported, setSupported] = useState(true);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const recRef = useRef<{ stop: () => void } | null>(null);
  const ampRef = useRef(0.18);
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

  useEffect(() => {
    if (!listening) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = 280;
    const H = 44;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let raf = 0;
    const t0 = performance.now();
    const cols = 34;

    const draw = (now: number) => {
      const t = (now - t0) / 1000;
      ctx.clearRect(0, 0, W, H);
      const amp = ampRef.current;

      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        const bell = Math.exp(-Math.pow((u - 0.5) * 3.1, 2));
        const wave = 0.55 + 0.45 * Math.sin(t * 7.5 + c * 0.55);
        const moundH = bell * (10 + amp * 30 * wave);
        const dots = Math.max(1, Math.floor(moundH / 4.2));
        const x = 10 + u * (W - 20);

        for (let d = 0; d < dots; d++) {
          const y = H - 5 - d * 4.2;
          const heat = Math.min(1, d / 7);
          ctx.fillStyle =
            heat > 0.72
              ? "#fde047"
              : heat > 0.48
                ? "#f97316"
                : heat > 0.25
                  ? "#e11d74"
                  : "#22d3ee";
          ctx.globalAlpha = 0.45 + bell * 0.55;
          ctx.fillRect(x - 1, y - 1, 2.2, 2.2);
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
          onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
          onerror: (() => void) | null;
          onend: (() => void) | null;
          start: () => void;
          stop: () => void;
        })
      | undefined;

    if (!SpeechRec) return;

    // Optional mic amplitude analyser for organic mound height
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const ac = new AudioContext();
        const src = ac.createMediaStreamSource(stream);
        const analyser = ac.createAnalyser();
        analyser.fftSize = 64;
        src.connect(analyser);
        const data = new Uint8Array(analyser.frequencyBinCount);
        let active = true;
        const sample = () => {
          if (!active) return;
          analyser.getByteFrequencyData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i];
          ampRef.current = 0.16 + Math.min(0.84, sum / (data.length * 140));
          requestAnimationFrame(sample);
        };
        sample();
        audioCleanupRef.current = () => {
          active = false;
          stream.getTracks().forEach((tr) => tr.stop());
          ac.close().catch(() => {});
        };
      } catch {
        ampRef.current = 0.35;
      }
    }

    const rec = new SpeechRec();
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (ev) => {
      let text = "";
      for (let i = 0; i < ev.results.length; i++) {
        text += ev.results[i][0].transcript;
      }
      if (text.trim()) onTranscript(text.trim());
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
    <div className="relative flex items-center">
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
        className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors cursor-pointer disabled:opacity-40 ${
          listening
            ? "border-orange-500/60 bg-orange-500/15 text-orange-300"
            : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        }`}
      >
        {listening ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
      </button>

      <AnimatePresence>
        {listening && (
          <motion.div
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.96 }}
            transition={{ duration: 0.18 }}
            className="pointer-events-none absolute bottom-12 right-0 z-30 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 px-2 pt-1 shadow-2xl backdrop-blur-xl"
          >
            <div className="flex items-center justify-between px-1.5 pb-0.5 font-mono text-[9px] uppercase tracking-widest text-orange-300">
              <span>Listening</span>
              <span className="h-1.5 w-1.5 rounded-full bg-orange-400 animate-ping" />
            </div>
            <canvas ref={canvasRef} style={{ width: 280, height: 44 }} className="block" />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}