"use client";

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { StatusResponse } from "@/lib/api";

const BOOT_SESSION_KEY = "litgraph_v4_aperture_seen";

interface ApertureBootProps {
  apiOnline: boolean;
  status: StatusResponse | null;
  forceOpen?: boolean;
  onDismiss: () => void;
}

interface SubsystemState {
  label: string;
  ready: boolean;
  detail: string;
}

export function ApertureBoot({ apiOnline, status, forceOpen = false, onDismiss }: ApertureBootProps) {
  const [visible, setVisible] = useState(false);
  const [opening, setOpening] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const progressRef = useRef(0);

  const subsystems: SubsystemState[] = [
    { label: "API", ready: apiOnline, detail: apiOnline ? "online" : "probing" },
    { label: "Store", ready: Boolean(status?.store), detail: status?.store || "mounting" },
    {
      label: "GPU/CUDA",
      ready: Boolean(status),
      detail: status?.has_gpu ? `${status.vram_mb || 0} MB` : status ? "CPU" : "probing",
    },
    {
      label: "Local LLM",
      ready: Boolean(status),
      detail: status?.llm_online ? "loaded" : status ? "sleeping" : "standby",
    },
  ];
  const readyCount = subsystems.filter((s) => s.ready).length;
  const targetOpen = opening ? 1 : (readyCount / subsystems.length) * 0.68;

  useEffect(() => {
    if (forceOpen) {
      setOpening(false);
      setVisible(true);
      progressRef.current = 0;
      return;
    }
    try {
      if (window.sessionStorage.getItem(BOOT_SESSION_KEY) === "1") {
        setVisible(false);
        return;
      }
      setVisible(true);
    } catch {
      setVisible(false);
    }
  }, [forceOpen]);

  const finishBoot = () => {
    if (opening) return;
    setOpening(true);
    try {
      window.sessionStorage.setItem(BOOT_SESSION_KEY, "1");
    } catch {
      // ignore
    }
    window.setTimeout(() => {
      setVisible(false);
      setOpening(false);
      onDismiss();
    }, 520);
  };

  useEffect(() => {
    if (!visible) return;
    if (readyCount === subsystems.length) {
      const t = window.setTimeout(() => finishBoot(), 340);
      return () => clearTimeout(t);
    }
    const fallback = window.setTimeout(() => finishBoot(), 2400);
    return () => clearTimeout(fallback);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, readyCount]);

  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let angle = 0;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const cx = w / 2;
      const cy = h / 2;
      const baseR = Math.min(w, h) * 0.24;

      progressRef.current += (targetOpen - progressRef.current) * 0.08;
      const p = progressRef.current;
      angle += 0.004;

      ctx.clearRect(0, 0, w, h);

      // Subtle chromatic glass refraction ring (cyan / white / indigo dispersion)
      const ringR = baseR * (1 + p * 0.55);
      const specs: [number, string, number][] = [
        [-2.2, "rgba(103, 232, 249, 0.28)", 1.2],
        [0, "rgba(255, 255, 255, 0.16)", 1.0],
        [2.2, "rgba(129, 140, 248, 0.28)", 1.2],
      ];
      for (const [dr, color, lw] of specs) {
        ctx.beginPath();
        ctx.arc(cx, cy, ringR + dr, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.stroke();
      }

      // Concentric precision degree ticks
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angle);
      const tickCount = 72;
      for (let i = 0; i < tickCount; i++) {
        const theta = (i / tickCount) * Math.PI * 2;
        const major = i % 6 === 0;
        const r0 = ringR + (major ? 10 : 12);
        const r1 = ringR + (major ? 22 : 16);
        ctx.beginPath();
        ctx.moveTo(Math.cos(theta) * r0, Math.sin(theta) * r0);
        ctx.lineTo(Math.cos(theta) * r1, Math.sin(theta) * r1);
        ctx.strokeStyle = major ? "rgba(103, 232, 249, 0.45)" : "rgba(255, 255, 255, 0.14)";
        ctx.lineWidth = major ? 1.2 : 0.7;
        ctx.stroke();
      }
      ctx.restore();

      // Iris diaphragm blades
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-angle * 0.6);
      const blades = 8;
      const irisR = baseR * Math.max(0.18, 0.85 * (1 - p * 0.88));
      for (let i = 0; i < blades; i++) {
        const a = (i / blades) * Math.PI * 2;
        ctx.beginPath();
        ctx.arc(Math.cos(a) * irisR * 0.42, Math.sin(a) * irisR * 0.42, irisR * 0.78, a - 0.55, a + 0.55);
        ctx.strokeStyle = "rgba(255, 255, 255, 0.11)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.restore();

      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [visible, targetOpen]);

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="aperture-boot"
          initial={{ opacity: 1, clipPath: "circle(100% at 50% 50%)" }}
          animate={{
            opacity: opening ? 0 : 1,
            scale: opening ? 1.04 : 1,
            clipPath: opening ? "circle(125% at 50% 50%)" : "circle(100% at 50% 50%)",
          }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.48, ease: [0.22, 1, 0.36, 1] }}
          className="fixed inset-0 z-[100] flex flex-col items-center justify-center bg-[#050609]/98"
        >
          <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />

          <div className="relative z-10 flex flex-col items-center gap-6 text-center">
            <div>
              <p className="font-mono text-[10px] uppercase tracking-[0.38em] text-cyan-300/80">
                LitGraph · Optical Spatial Engine
              </p>
              <h1 className="mt-2 text-2xl font-medium tracking-tight text-white">
                Initializing Workspace
              </h1>
            </div>

            <div className="flex items-center gap-4">
              {subsystems.map((sub) => (
                <div
                  key={sub.label}
                  className="flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] px-3 py-1.5"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full transition-colors ${
                      sub.ready ? "bg-cyan-300 shadow-[0_0_8px_rgba(103,232,249,0.75)]" : "bg-zinc-600"
                    }`}
                  />
                  <span className="text-[11px] font-medium text-zinc-200">{sub.label}</span>
                  <span className="font-mono text-[10px] text-zinc-500">{sub.detail}</span>
                </div>
              ))}
            </div>

            <button
              onClick={finishBoot}
              className="rounded-full border border-white/10 bg-white/[0.04] px-4 py-1 text-[11px] text-zinc-400 transition hover:border-white/20 hover:text-white"
            >
              Skip
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
