"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

const BOOT_SESSION_KEY = "litgraph_v4_onyx_seen";

const FORGE_MS = 520;
const HOLD_MS = 550;
const LIFT_MS = 400;

const FEATURE_CAPTIONS = [
  "READING LAYOUTS",
  "TRACING CITATIONS",
  "MAPPING EVIDENCE",
  "GROUNDING CLAIMS",
  "ZERO CLOUD",
];

const PALETTE = {
  stage: "#040508",
  metal: "#252936",
  shade: "#0a0c12",
  rim: "#67e8f9",
  glitter: "#e0f7ff",
  ink: "#f1f5f9",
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
        <path
          d="M28 16h30l18 18v50H28V16z"
          stroke={PALETTE.rim}
          strokeWidth="3.2"
          strokeLinejoin="round"
        />
        <path d="M58 16v18h18" stroke={PALETTE.glitter} strokeWidth="2.4" strokeLinejoin="round" />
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
        <line x1="18" y1="48" x2="82" y2="48" stroke={PALETTE.rim} strokeWidth="3.2" />
        <line x1="52" y1="18" x2="52" y2="48" stroke={PALETTE.rim} strokeWidth="3.2" />
        <line x1="38" y1="48" x2="38" y2="82" stroke={PALETTE.glitter} strokeOpacity="0.8" strokeWidth="2.6" />
      </svg>
    ),
  },
  {
    key: "vector",
    label: "Vector",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <path
          d="M16 58 C 30 22, 42 22, 50 50 C 58 78, 70 78, 84 42"
          stroke={PALETTE.rim}
          strokeWidth="3.4"
          strokeLinecap="round"
        />
        <circle cx="28" cy="38" r="3.5" fill={PALETTE.glitter} />
        <circle cx="50" cy="50" r="3.5" fill={PALETTE.ink} />
        <circle cx="72" cy="62" r="3.5" fill={PALETTE.rim} />
      </svg>
    ),
  },
  {
    key: "graph",
    label: "Graph",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <line x1="50" y1="22" x2="24" y2="72" stroke={PALETTE.ink} strokeOpacity="0.55" strokeWidth="2.8" />
        <line x1="50" y1="22" x2="76" y2="72" stroke={PALETTE.ink} strokeOpacity="0.55" strokeWidth="2.8" />
        <line x1="24" y1="72" x2="76" y2="72" stroke={PALETTE.rim} strokeOpacity="0.7" strokeWidth="2.8" />
        <circle cx="50" cy="22" r="8" fill={PALETTE.metal} stroke={PALETTE.rim} strokeWidth="3" />
        <circle cx="24" cy="72" r="8" fill={PALETTE.metal} stroke={PALETTE.glitter} strokeWidth="2.6" />
        <circle cx="76" cy="72" r="8" fill={PALETTE.metal} stroke={PALETTE.glitter} strokeWidth="2.6" />
      </svg>
    ),
  },
  {
    key: "verify",
    label: "Verify",
    svg: (
      <svg viewBox="0 0 100 100" className="h-9 w-9" fill="none">
        <circle cx="50" cy="50" r="30" stroke={PALETTE.ink} strokeOpacity="0.45" strokeWidth="2.8" />
        <path
          d="M34 51 L45 62 L67 39"
          stroke={PALETTE.rim}
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line x1="50" y1="12" x2="50" y2="20" stroke={PALETTE.glitter} strokeWidth="2.4" strokeLinecap="round" />
        <line x1="50" y1="80" x2="50" y2="88" stroke={PALETTE.glitter} strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    ),
  },
];

type Phase = "orbit" | "forge" | "hold" | "lift";

export function OnyxLitgraphPreloader({
  progress = 0,
  forceOpen = false,
  minOrbitMs = 950,
  onDismiss,
}: OnyxLitgraphPreloaderProps) {
  const [visible, setVisible] = useState(false);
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
    try {
      window.sessionStorage.setItem(BOOT_SESSION_KEY, "1");
    } catch {
      // ignore
    }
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
      setVisible(true);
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

  // Snappy phase timeline: orbit (>=950ms) -> forge (520ms) -> hold/reveal (550ms) -> lift (400ms)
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
    const t3 = window.setTimeout(() => {
      try {
        window.sessionStorage.setItem(BOOT_SESSION_KEY, "1");
      } catch {
        // ignore
      }
      setPhase("lift");
    }, minOrbitMs + FORGE_MS + HOLD_MS);
    const t4 = window.setTimeout(() => {
      setVisible(false);
      onDismiss();
    }, minOrbitMs + FORGE_MS + HOLD_MS + LIFT_MS);
    timersRef.current.push(t1, t2, t3, t4);
    return clearTimers;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, minOrbitMs]);

  // Instant Enter/Escape skip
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

  // Sandblasted black-metal procedural noise + subtle glitter specks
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
      const isGlitter = Math.random() > 0.94;
      ctx.fillStyle = isGlitter
        ? `rgba(224, 247, 255, ${0.14 + Math.random() * 0.28})`
        : `rgba(255, 255, 255, ${0.02 + Math.random() * 0.04})`;
      ctx.fillRect(x, y, isGlitter ? 1.5 : 1, isGlitter ? 1.5 : 1);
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
              ? { opacity: 0, scale: 1.08, y: -18 }
              : { opacity: 1, scale: 1, y: 0 }
          }
          exit={{ opacity: 0 }}
          transition={{ duration: LIFT_MS / 1000, ease: [0.22, 1, 0.36, 1] }}
          style={{
            backgroundColor: PALETTE.stage,
            backgroundImage: `radial-gradient(circle at ${light.x}% ${light.y}%, rgba(103,232,249,0.11), transparent 42%), radial-gradient(circle at 50% 50%, #111520 0%, ${PALETTE.stage} 68%)`,
          }}
          className="fixed inset-0 z-[120] flex cursor-pointer flex-col items-center justify-center overflow-hidden select-none"
        >
          {/* Procedural sandblasted metal grain + glitter layer */}
          <canvas
            ref={noiseCanvasRef}
            className="pointer-events-none absolute inset-0 h-full w-full opacity-60 mix-blend-screen"
          />

          {/* 3D Orbiting -> Converging Tiles + Hero Emblem */}
          <div
            className="relative flex h-44 w-full max-w-xl items-center justify-center"
            style={{ perspective: "900px" }}
          >
            {GLYPHS.map((g, i) => {
              const offset = i - 2; // -2, -1, 0, 1, 2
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
                      ? {
                          opacity: 0,
                          x: 0,
                          y: 0,
                          z: 20,
                          scale: 0.65,
                          rotateY: 0,
                        }
                      : {
                          opacity: 1,
                          x: orbitX,
                          y: orbitY,
                          z: orbitZ,
                          scale: 1,
                          rotateY: orbitRotY,
                        }
                  }
                  transition={{
                    duration: converging ? 0.36 : 0.42,
                    delay: converging ? Math.abs(offset) * 0.03 : i * 0.045,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  style={{
                    background: `linear-gradient(145deg, ${PALETTE.metal}, ${PALETTE.shade})`,
                    boxShadow:
                      "inset 0 1px 0 rgba(224,247,255,0.22), inset 0 -2px 6px rgba(0,0,0,0.75), 0 14px 30px -12px rgba(0,0,0,0.9)",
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

            {/* Hero forged LitGraph 3-node constellation emblem */}
            <motion.div
              initial={{ opacity: 0, scale: 0.6, rotateX: 18 }}
              animate={
                converging
                  ? { opacity: 1, scale: 1, rotateX: 0 }
                  : { opacity: 0, scale: 0.6, rotateX: 18 }
              }
              transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
              style={{
                background: `linear-gradient(145deg, #2d3345 0%, #12151f 55%, ${PALETTE.shade} 100%)`,
                boxShadow:
                  "inset 0 1px 0 rgba(224,247,255,0.45), 0 0 0 1px rgba(103,232,249,0.45), 0 20px 60px -12px rgba(103,232,249,0.32)",
              }}
              className="relative flex h-24 w-24 items-center justify-center rounded-3xl"
            >
              <svg viewBox="0 0 100 100" className="h-14 w-14" fill="none">
                <line x1="50" y1="18" x2="20" y2="76" stroke={PALETTE.rim} strokeWidth="4.2" strokeLinecap="round" />
                <line x1="50" y1="18" x2="80" y2="76" stroke={PALETTE.rim} strokeWidth="4.2" strokeLinecap="round" />
                <line x1="20" y1="76" x2="80" y2="76" stroke={PALETTE.glitter} strokeWidth="4.2" strokeLinecap="round" />
                <circle cx="50" cy="18" r="9.5" fill={PALETTE.stage} stroke={PALETTE.glitter} strokeWidth="3.5" />
                <circle cx="20" cy="76" r="9.5" fill={PALETTE.stage} stroke={PALETTE.rim} strokeWidth="3.5" />
                <circle cx="80" cy="76" r="9.5" fill={PALETTE.stage} stroke={PALETTE.rim} strokeWidth="3.5" />
              </svg>
            </motion.div>
          </div>

          {/* Orbit feature caption vs Reveal LITGRAPH letter-rack wordmark */}
          <div className="mt-4 flex h-14 flex-col items-center justify-center overflow-hidden px-4">
            <AnimatePresence mode="wait">
              {!converging ? (
                <motion.p
                  key={`cap-${captionIdx}`}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 0.9, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                  className="font-mono text-xs uppercase tracking-[0.42em] text-cyan-200/90"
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
                        transition={{
                          duration: 0.28,
                          delay: idx * 0.025,
                          ease: [0.22, 1, 0.36, 1],
                        }}
                        style={{ color: PALETTE.ink }}
                        className="text-2xl font-semibold tracking-[0.24em]"
                      >
                        {ch}
                      </motion.span>
                    ))}
                  </div>
                  <p className="mt-1.5 font-mono text-[10px] uppercase tracking-[0.38em] text-cyan-200/80">
                    LOCAL GRAPH-RAG WORKBENCH
                  </p>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Subtle readiness progress rail */}
          <div className="mt-6 h-[2px] w-48 overflow-hidden rounded-full bg-white/10">
            <div
              className="h-full origin-left bg-gradient-to-r from-indigo-400 via-cyan-300 to-white transition-transform duration-300"
              style={{
                transform: `scaleX(${Math.max(
                  converging ? 1 : 0.25,
                  Math.min(1, progress || 0.25)
                )})`,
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
