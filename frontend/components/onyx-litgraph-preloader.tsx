"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

const FORGE_MS = 480;
const HOLD_MS = 500;
const LIFT_MS = 380;

const FEATURE_CAPTIONS = [
  "READING LAYOUTS",
  "TRACING CITATIONS",
  "MAPPING EVIDENCE",
  "GROUNDING CLAIMS",
  "ZERO CLOUD",
];

const PALETTE = {
  stage: "#05050a",
  metal: "#1e1b2e",
  shade: "#08070f",
  cyan: "#22d3ee",
  magenta: "#db2777",
  ember: "#f97316",
  gold: "#fef08a",
  ink: "#f8fafc",
};

interface OnyxLitgraphPreloaderProps {
  /** 0..1 readiness progress driven by live /api/health & /api/status */
  progress?: number;
  /** Manual replay trigger (e.g. from Ctrl+K command palette) */
  forceOpen?: boolean;
  /** Minimum orbit duration floor in ms so sequence always reads smoothly */
  minOrbitMs?: number;
  onDismiss: () => void;
}

const GLYPHS: { key: string; label: string; svg: React.ReactNode }[] = [
  {
    key: "pdf",
    label: "PDF",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <path d="M28 16h30l18 18v50H28V16z" stroke={PALETTE.cyan} strokeWidth="3.2" strokeLinejoin="round" />
        <path d="M58 16v18h18" stroke={PALETTE.gold} strokeWidth="2.4" strokeLinejoin="round" />
        <line x1="38" y1="50" x2="66" y2="50" stroke={PALETTE.ink} strokeOpacity="0.65" strokeWidth="2.8" strokeLinecap="round" />
        <line x1="38" y1="62" x2="62" y2="62" stroke={PALETTE.ink} strokeOpacity="0.5" strokeWidth="2.8" strokeLinecap="round" />
        <line x1="38" y1="74" x2="54" y2="74" stroke={PALETTE.ink} strokeOpacity="0.35" strokeWidth="2.8" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    key: "xycut",
    label: "XY-Cut",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <rect x="18" y="18" width="64" height="64" rx="8" stroke={PALETTE.ink} strokeOpacity="0.45" strokeWidth="2.8" />
        <line x1="18" y1="48" x2="82" y2="48" stroke={PALETTE.magenta} strokeWidth="3.2" />
        <line x1="52" y1="18" x2="52" y2="48" stroke={PALETTE.cyan} strokeWidth="3.2" />
        <line x1="38" y1="48" x2="38" y2="82" stroke={PALETTE.ember} strokeOpacity="0.85" strokeWidth="2.6" />
      </svg>
    ),
  },
  {
    key: "vector",
    label: "Vector",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <path d="M16 58 C 30 22, 42 22, 50 50 C 58 78, 70 78, 84 42" stroke={PALETTE.ember} strokeWidth="3.4" strokeLinecap="round" />
        <circle cx="28" cy="38" r="3.5" fill={PALETTE.cyan} />
        <circle cx="50" cy="50" r="3.5" fill={PALETTE.gold} />
        <circle cx="72" cy="62" r="3.5" fill={PALETTE.magenta} />
      </svg>
    ),
  },
  {
    key: "graph",
    label: "Graph",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <line x1="50" y1="22" x2="24" y2="72" stroke={PALETTE.cyan} strokeOpacity="0.7" strokeWidth="2.8" />
        <line x1="50" y1="22" x2="76" y2="72" stroke={PALETTE.magenta} strokeOpacity="0.7" strokeWidth="2.8" />
        <line x1="24" y1="72" x2="76" y2="72" stroke={PALETTE.ember} strokeOpacity="0.7" strokeWidth="2.8" />
        <circle cx="50" cy="22" r="8" fill={PALETTE.metal} stroke={PALETTE.gold} strokeWidth="3" />
        <circle cx="24" cy="72" r="8" fill={PALETTE.metal} stroke={PALETTE.cyan} strokeWidth="2.6" />
        <circle cx="76" cy="72" r="8" fill={PALETTE.metal} stroke={PALETTE.magenta} strokeWidth="2.6" />
      </svg>
    ),
  },
  {
    key: "verify",
    label: "Verify",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <circle cx="50" cy="50" r="30" stroke={PALETTE.ink} strokeOpacity="0.45" strokeWidth="2.8" />
        <path d="M34 51 L45 62 L67 39" stroke={PALETTE.gold} strokeWidth="4.2" strokeLinecap="round" strokeLinejoin="round" />
        <line x1="50" y1="12" x2="50" y2="20" stroke={PALETTE.cyan} strokeWidth="2.4" strokeLinecap="round" />
        <line x1="50" y1="80" x2="50" y2="88" stroke={PALETTE.ember} strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    ),
  },
];

type Phase = "orbit" | "forge" | "hold" | "lift";

export function OnyxLitgraphPreloader({
  progress = 0,
  forceOpen = false,
  minOrbitMs = 900,
  onDismiss,
}: OnyxLitgraphPreloaderProps) {
  const [visible, setVisible] = useState(true);
  const [phase, setPhase] = useState<Phase>("orbit");
  const [captionIdx, setCaptionIdx] = useState(0);
  const [light, setLight] = useState({ x: 50, y: 38 });
  const noiseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const timersRef = useRef<number[]>([]);

  const wordmark = useMemo(() => "LITGRAPH".split(""), []);

  const clearTimers = () => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  };

  const dismissNow = () => {
    clearTimers();
    setPhase("lift");
    const t = window.setTimeout(() => {
      setVisible(false);
      onDismiss();
    }, LIFT_MS);
    timersRef.current.push(t);
  };

  useEffect(() => {
    if (forceOpen) {
      clearTimers();
      setPhase("orbit");
      setCaptionIdx(0);
      setVisible(true);
    }
  }, [forceOpen]);

  // Every fresh launch/reload plays the snappy ~2.2s sequence
  useEffect(() => {
    if (!visible) return;
    clearTimers();
    setCaptionIdx(0);
    const step = Math.max(120, Math.floor(minOrbitMs / FEATURE_CAPTIONS.length));
    FEATURE_CAPTIONS.forEach((_, i) => {
      if (i > 0) {
        timersRef.current.push(window.setTimeout(() => setCaptionIdx(i), i * step));
      }
    });
    const t1 = window.setTimeout(() => setPhase("forge"), minOrbitMs);
    const t2 = window.setTimeout(() => setPhase("hold"), minOrbitMs + FORGE_MS);
    const t3 = window.setTimeout(() => setPhase("lift"), minOrbitMs + FORGE_MS + HOLD_MS);
    const t4 = window.setTimeout(() => {
      setVisible(false);
      onDismiss();
    }, minOrbitMs + FORGE_MS + HOLD_MS + LIFT_MS);
    timersRef.current.push(t1, t2, t3, t4);
    return clearTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, minOrbitMs, forceOpen]);

  // Instant Enter/Escape/Space skip
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === "Escape" || e.key === " ") {
        e.preventDefault();
        dismissNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  // Procedural sandblasted metal grain + thermal glitter specks
  useEffect(() => {
    if (!visible) return;
    const canvas = noiseCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = 360;
    const h = 240;
    canvas.width = w;
    canvas.height = h;
    ctx.clearRect(0, 0, w, h);

    for (let i = 0; i < 650; i++) {
      const x = Math.random() * w;
      const y = Math.random() * h;
      const r = Math.random();
      if (r > 0.96) ctx.fillStyle = `rgba(254, 240, 138, ${0.18 + Math.random() * 0.28})`;
      else if (r > 0.93) ctx.fillStyle = `rgba(34, 211, 238, ${0.16 + Math.random() * 0.24})`;
      else ctx.fillStyle = `rgba(255, 255, 255, ${0.02 + Math.random() * 0.04})`;
      ctx.fillRect(x, y, r > 0.93 ? 1.5 : 1, r > 0.93 ? 1.5 : 1);
    }
  }, [visible]);

  const converging = phase === "forge" || phase === "hold" || phase === "lift";

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="onyx-litgraph-preloader"
          onClick={dismissNow}
          onPointerMove={(e) => {
            const x = (e.clientX / Math.max(1, window.innerWidth)) * 100;
            const y = (e.clientY / Math.max(1, window.innerHeight)) * 100;
            setLight({ x, y });
          }}
          initial={{ opacity: 1, scale: 1 }}
          animate={
            phase === "lift"
              ? { opacity: 0, scale: 1.07, y: -16 }
              : { opacity: 1, scale: 1, y: 0 }
          }
          exit={{ opacity: 0 }}
          transition={{ duration: LIFT_MS / 1000, ease: [0.22, 1, 0.36, 1] }}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 9999,
            backgroundColor: PALETTE.stage,
            backgroundImage: `radial-gradient(circle at ${light.x}% ${light.y}%, rgba(219,39,119,0.14), rgba(34,211,238,0.08) 28%, transparent 52%), radial-gradient(circle at 50% 50%, #141024 0%, ${PALETTE.stage} 70%)`,
          }}
          className="flex cursor-pointer flex-col items-center justify-center overflow-hidden select-none"
        >
          <canvas
            ref={noiseCanvasRef}
            className="pointer-events-none absolute inset-0 h-full w-full opacity-60 mix-blend-screen"
          />

          <div
            className="relative flex h-44 w-full max-w-xl items-center justify-center"
            style={{ perspective: "900px" }}
          >
            {GLYPHS.map((g, i) => {
              const offset = i - 2;
              const orbitX = offset * 88;
              const orbitY = Math.abs(offset) * 10 - 6;
              const orbitZ = -Math.abs(offset) * 32;
              const orbitRotY = -offset * 14;
              return (
                <motion.div
                  key={g.key}
                  initial={{ opacity: 0, x: orbitX * 1.15, y: orbitY + 26, scale: 0.78 }}
                  animate={
                    converging
                      ? { opacity: 0, x: 0, y: 0, z: 20, scale: 0.65, rotateY: 0 }
                      : { opacity: 1, x: orbitX, y: orbitY, z: orbitZ, scale: 1, rotateY: orbitRotY }
                  }
                  transition={{
                    duration: converging ? 0.34 : 0.4,
                    delay: converging ? Math.abs(offset) * 0.025 : i * 0.04,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  style={{
                    background: `linear-gradient(145deg, ${PALETTE.metal}, ${PALETTE.shade})`,
                    boxShadow:
                      "inset 0 1px 0 rgba(254,240,138,0.22), inset 0 -2px 6px rgba(0,0,0,0.8), 0 14px 30px -12px rgba(219,39,119,0.28)",
                  }}
                  className="absolute flex h-[74px] w-[74px] flex-col items-center justify-center gap-1 rounded-2xl border border-cyan-300/20"
                >
                  {g.svg}
                  <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-zinc-400">
                    {g.label}
                  </span>
                </motion.div>
              );
            })}

            {/* Hero forged LitGraph 3-node constellation emblem with thermal glow */}
            <motion.div
              initial={{ opacity: 0, scale: 0.6, rotateX: 18 }}
              animate={
                converging
                  ? { opacity: 1, scale: 1, rotateX: 0 }
                  : { opacity: 0, scale: 0.6, rotateX: 18 }
              }
              transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
              style={{
                background: `linear-gradient(145deg, #271f3b 0%, #100c1c 55%, ${PALETTE.shade} 100%)`,
                boxShadow:
                  "inset 0 1px 0 rgba(254,240,138,0.5), 0 0 0 1px rgba(219,39,119,0.55), 0 0 42px -6px rgba(249,115,22,0.45), 0 0 70px -10px rgba(34,211,238,0.35)",
              }}
              className="relative flex h-24 w-24 items-center justify-center rounded-3xl"
            >
              <svg viewBox="0 0 100 100" className="h-14 w-14" fill="none">
                <line x1="50" y1="18" x2="20" y2="76" stroke={PALETTE.cyan} strokeWidth="4.2" strokeLinecap="round" />
                <line x1="50" y1="18" x2="80" y2="76" stroke={PALETTE.magenta} strokeWidth="4.2" strokeLinecap="round" />
                <line x1="20" y1="76" x2="80" y2="76" stroke={PALETTE.ember} strokeWidth="4.2" strokeLinecap="round" />
                <circle cx="50" cy="18" r="9.5" fill={PALETTE.stage} stroke={PALETTE.gold} strokeWidth="3.5" />
                <circle cx="20" cy="76" r="9.5" fill={PALETTE.stage} stroke={PALETTE.cyan} strokeWidth="3.5" />
                <circle cx="80" cy="76" r="9.5" fill={PALETTE.stage} stroke={PALETTE.magenta} strokeWidth="3.5" />
              </svg>
            </motion.div>
          </div>

          <div className="mt-4 flex h-14 flex-col items-center justify-center overflow-hidden px-4">
            <AnimatePresence mode="wait">
              {!converging ? (
                <motion.p
                  key={`cap-${captionIdx}`}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 0.95, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                  className="font-mono text-xs uppercase tracking-[0.42em] text-cyan-300"
                >
                  {FEATURE_CAPTIONS[captionIdx]}
                </motion.p>
              ) : (
                <motion.div
                  key="wordmark-reveal"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="flex flex-col items-center"
                >
                  <div className="flex items-center gap-1.5">
                    {wordmark.map((ch, idx) => (
                      <motion.span
                        key={`${ch}-${idx}`}
                        initial={{ opacity: 0, y: 16 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.26, delay: idx * 0.022, ease: [0.22, 1, 0.36, 1] }}
                        style={{ color: PALETTE.ink }}
                        className="text-2xl font-semibold tracking-[0.24em]"
                      >
                        {ch}
                      </motion.span>
                    ))}
                  </div>
                  <p className="mt-1.5 font-mono text-[10px] uppercase tracking-[0.38em] text-amber-200/85">
                    LOCAL GRAPH-RAG WORKBENCH
                  </p>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="mt-6 h-[2px] w-48 overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full origin-left bg-gradient-to-r from-[#22d3ee] via-[#db2777] via-[#f97316] to-[#fef08a] transition-transform duration-300"
              style={{
                transform: `scaleX(${Math.max(converging ? 1 : 0.25, Math.min(1, progress || 0.25))})`,
              }}
            />
          </div>

          <p className="mt-3 font-mono text-[9px] uppercase tracking-[0.26em] text-zinc-500">
            Click or press Enter to skip
          </p>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
