"use client";

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Mic, MicOff } from "lucide-react";

interface SpeechRecLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

interface GlyphMoundVoiceInputProps {
  onTranscript: (text: string, isFinal: boolean) => void;
  disabled?: boolean;
}

export function GlyphMoundVoiceInput({ onTranscript, disabled = false }: GlyphMoundVoiceInputProps) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const recRef = useRef<SpeechRecLike | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const levelRef = useRef(0.15);

  useEffect(() => {
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecLike;
      webkitSpeechRecognition?: new () => SpeechRecLike;
    };
    setSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
  }, []);

  // Audio-reactive dotted/glyph mound Canvas2D visualizer while listening
  useEffect(() => {
    if (!listening) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let t = 0;
    let audioCtx: AudioContext | null = null;
    let stream: MediaStream | null = null;
    let analyser: AnalyserNode | null = null;
    let freqData: Uint8Array<ArrayBuffer> | null = null;

    const initMic = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioCtx = new AudioContext();
        const src = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 64;
        src.connect(analyser);
        freqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      } catch {
        // Fallback smoothly to breathing synthetic mound wave
      }
    };
    void initMic();

    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth || 240;
      const h = canvas.clientHeight || 28;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      t += 0.08;

      if (analyser && freqData) {
        analyser.getByteFrequencyData(freqData);
        let sum = 0;
        for (let i = 0; i < freqData.length; i++) sum += freqData[i];
        const avg = sum / Math.max(1, freqData.length) / 255;
        levelRef.current += (Math.max(0.14, avg * 1.9) - levelRef.current) * 0.25;
      } else {
        levelRef.current = 0.28 + Math.sin(t) * 0.14;
      }

      ctx.clearRect(0, 0, w, h);
      const cols = 28;
      for (let i = 0; i < cols; i++) {
        const u = i / (cols - 1);
        const env = Math.sin(u * Math.PI);
        const amp = (0.35 + 0.65 * Math.abs(Math.sin(t * 1.3 + i * 0.55))) * levelRef.current * env;
        const x = 6 + u * (w - 12);
        const dots = Math.max(1, Math.round(amp * 5));
        for (let d = 0; d < dots; d++) {
          const y = h - 4 - d * 5;
          ctx.beginPath();
          ctx.arc(x, y, 1.4, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(103, 232, 249, ${0.4 + env * 0.55})`;
          ctx.fill();
        }
      }

      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(raf);
      stream?.getTracks().forEach((tr) => tr.stop());
      void audioCtx?.close().catch(() => {});
    };
  }, [listening]);

  const toggle = () => {
    if (!supported || disabled) return;
    if (listening) {
      recRef.current?.stop();
      setListening(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecLike;
      webkitSpeechRecognition?: new () => SpeechRecLike;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) return;
    const rec = new Ctor();
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (ev) => {
      let interim = "";
      let finalTxt = "";
      for (let i = 0; i < ev.results.length; i++) {
        const item = ev.results[i];
        if (item.isFinal) finalTxt += item[0].transcript;
        else interim += item[0].transcript;
      }
      if (finalTxt) onTranscript(finalTxt.trim(), true);
      else if (interim) onTranscript(interim.trim(), false);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
    }
  };

  return (
    <div className="relative flex items-center">
      <button
        type="button"
        onClick={toggle}
        disabled={!supported || disabled}
        title={
          !supported
            ? "Voice dictation unavailable in this browser"
            : listening
              ? "Stop voice dictation"
              : "Voice dictation"
        }
        className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full ring-1 transition disabled:cursor-not-allowed disabled:opacity-40 ${
          listening
            ? "bg-cyan-400/20 text-cyan-200 ring-cyan-300/45"
            : "bg-white/[0.04] text-zinc-400 ring-white/10 hover:bg-white/[0.09] hover:text-zinc-200"
        }`}
      >
        {listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
      </button>

      <AnimatePresence>
        {listening && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            className="glass-surface pointer-events-none fixed bottom-20 left-1/2 z-40 h-8 w-64 -translate-x-1/2 overflow-hidden rounded-full px-3"
          >
            <canvas ref={canvasRef} className="h-full w-full" />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
