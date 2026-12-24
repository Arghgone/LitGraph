"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { IngestTelemetryState } from "@/components/engineering-drawer";

interface BalloonArcheryIngestProps {
  active: boolean;
  telemetry: IngestTelemetryState;
  llmReady: boolean;
  deepScientific?: boolean;
  onStartLlm: () => void | Promise<void>;
  onDocked?: () => void;
}

interface ArcherEntity {
  id: string;
  label: string;
  count: number;
  side: "left" | "right";
  slot: number;
  totalOnSide: number;
  color: string;
  fill: number; // 0..1 liquid tummy fill
  targetFill: number;
  cached: boolean;
  popped: boolean;
  giggleUntil: number;
  slosh: number;
  fired: boolean;
}

const THERMAL_COLORS = [
  "#22d3ee",
  "#db2777",
  "#f97316",
  "#fef08a",
  "#818cf8",
  "#34d399",
  "#38bdf8",
  "#f472b6",
  "#fb923c",
  "#a78bfa",
];

export function BalloonArcheryIngest({
  active,
  telemetry,
  llmReady,
  deepScientific = false,
  onStartLlm,
  onDocked,
}: BalloonArcheryIngestProps) {
  const [visible, setVisible] = useState(false);
  const [standbyMode, setStandbyMode] = useState(false);
  const [poppedCount, setPoppedCount] = useState(0);
  const [dropping, setDropping] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const archersRef = useRef<ArcherEntity[]>([]);
  const ptrRef = useRef({ x: 0, y: 0 });
  const queueTimerRef = useRef<number | null>(null);

  const papers = useMemo(() => Object.values(telemetry.papers), [telemetry.papers]);
  const phase = telemetry.phase?.phase ?? null;
  const ingestComplete = !active && phase === "complete";

  // Build 1–10 archers (11+ PDFs grouped into 10 Squad Captains wearing ×N pills)
  const squadSpecs = useMemo(() => {
    const raw =
      papers.length > 0
        ? papers.map((p) => ({
            id: p.paper_id,
            label: p.paper_id,
            cached: p.phase === "delta_skip",
            fill:
              p.phase === "delta_skip"
                ? 1
                : p.phase === "embed_index"
                  ? 1
                  : p.phase === "ast_build"
                    ? 0.85
                    : phase === "odl_parse"
                      ? 0.55
                      : 0.15,
          }))
        : [
            { id: "slot-1", label: "Batch", cached: false, fill: phase === "odl_parse" ? 0.55 : 0.2 },
            { id: "slot-2", label: "Stream", cached: false, fill: phase === "odl_parse" ? 0.45 : 0.18 },
          ];

    const cap = Math.min(10, raw.length);
    const groups: { id: string; label: string; count: number; fill: number; cached: boolean }[] =
      Array.from({ length: cap }, (_, i) => ({
        id: `squad-${i}`,
        label: raw[i]?.label ?? `Unit ${i + 1}`,
        count: 0,
        fill: 0,
        cached: true,
      }));

    raw.forEach((item, idx) => {
      const g = groups[idx % cap];
      g.count += 1;
      g.fill += item.fill;
      if (!item.cached) g.cached = false;
    });
    return groups.map((g) => ({ ...g, fill: g.fill / Math.max(1, g.count) }));
  }, [papers, phase]);

  // Show overlay during active ingest OR standby float when LLM stopped
  useEffect(() => {
    if (active) {
      setStandbyMode(false);
      setDropping(false);
      setPoppedCount(0);
      setVisible(true);
    } else if (!llmReady && visible && !dropping) {
      setStandbyMode(true);
    } else if (ingestComplete && llmReady && visible && !dropping) {
      // Hold final Keystone balloon until both ingestComplete AND llmReady
      const left = archersRef.current.filter((a) => !a.popped);
      if (left.length <= 1) {
        for (const a of left) a.popped = true;
        setPoppedCount(archersRef.current.length);
        setDropping(true);
        window.setTimeout(() => {
          setVisible(false);
          setDropping(false);
          onDocked?.();
        }, 560);
      }
    }
  }, [active, ingestComplete, llmReady, visible, dropping, onDocked]);

  // Sync archer entities with squadSpecs
  useEffect(() => {
    const prev = new Map(archersRef.current.map((a) => [a.id, a]));
    const leftTotal = Math.ceil(squadSpecs.length / 2);
    const rightTotal = Math.floor(squadSpecs.length / 2);
    archersRef.current = squadSpecs.map((spec, idx) => {
      const old = prev.get(spec.id);
      const side: "left" | "right" = idx % 2 === 0 ? "left" : "right";
      const slot = Math.floor(idx / 2);
      return {
        id: spec.id,
        label: spec.label,
        count: spec.count,
        side,
        slot,
        totalOnSide: side === "left" ? leftTotal : rightTotal,
        color: spec.cached ? "#34d399" : THERMAL_COLORS[idx % THERMAL_COLORS.length],
        fill: old ? old.fill : 0.08,
        targetFill: spec.fill,
        cached: spec.cached,
        popped: old ? old.popped : false,
        giggleUntil: old ? old.giggleUntil : 0,
        slosh: old ? old.slosh : 0,
        fired: old ? old.fired : false,
      };
    });
  }, [squadSpecs]);

  // Staggered firing cadence (240–460ms alternating sides), reserving final Keystone Balloon
  useEffect(() => {
    if (!visible || standbyMode || dropping) return;
    const scheduleNext = () => {
      const ready = archersRef.current.filter((a) => !a.popped && a.fill >= 0.96);
      const remainingTotal = archersRef.current.filter((a) => !a.popped).length;
      if (ready.length > 0 && remainingTotal > 1) {
        ready[0].popped = true;
        ready[0].fired = true;
        setPoppedCount((c) => c + 1);
      }
      queueTimerRef.current = window.setTimeout(
        scheduleNext,
        240 + Math.round(Math.random() * 220)
      );
    };
    queueTimerRef.current = window.setTimeout(scheduleNext, 420);
    return () => {
      if (queueTimerRef.current) window.clearTimeout(queueTimerRef.current);
    };
  }, [visible, standbyMode, dropping]);

  // 144fps Canvas2D Archery & Sloshing Liquid Renderer
  useEffect(() => {
    if (!visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let t = 0;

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
      t += 0.03;
      ctx.clearRect(0, 0, w, h);

      const archers = archersRef.current;
      const remaining = archers.filter((a) => !a.popped);
      const total = Math.max(1, archers.length);
      const popFrac = poppedCount / total;

      // Suspended input capsule descends & tilts gently as balloons pop
      const capsuleW = Math.min(460, w * 0.56);
      const capsuleH = 44;
      const cx = w / 2;
      const cy = dropping
        ? h - 64
        : h * 0.36 + popFrac * (h * 0.36) + Math.sin(t * 1.4) * 5;
      const tilt = dropping ? 0 : Math.sin(t * 1.1) * (0.04 * (1 - popFrac));

      // Draw glossy thermal balloons tethered to the capsule
      remaining.forEach((a, idx) => {
        const spread = remaining.length === 1 ? 0 : (idx / (remaining.length - 1) - 0.5) * (capsuleW * 0.9);
        const bx = cx + spread + Math.sin(t * 1.5 + idx) * 8;
        const by = cy - 115 - (idx % 2) * 26 + Math.cos(t * 1.3 + idx) * 6;
        const br = remaining.length === 1 ? 26 : 19;

        // Tether string
        ctx.beginPath();
        ctx.moveTo(cx + spread * 0.72, cy - capsuleH / 2);
        ctx.quadraticCurveTo(bx, (by + cy) / 2, bx, by + br);
        ctx.strokeStyle = "rgba(255,255,255,0.28)";
        ctx.lineWidth = 1;
        ctx.stroke();

        // Keystone glow on final balloon
        if (remaining.length === 1) {
          ctx.beginPath();
          ctx.arc(bx, by, br + 9 + Math.sin(t * 3) * 3, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(254, 240, 138, 0.75)";
          ctx.lineWidth = 2;
          ctx.stroke();
        }

        const g = ctx.createRadialGradient(bx - br * 0.3, by - br * 0.3, 2, bx, by, br);
        g.addColorStop(0, "#ffffff");
        g.addColorStop(0.28, a.color);
        g.addColorStop(1, "rgba(5,5,10,0.9)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(bx, by, br * 0.92, br * 1.05, 0, 0, Math.PI * 2);
        ctx.fill();
      });

      // Draw translucent paper-sheet archers with sloshing liquid tummy & tracking eyes
      const now = performance.now();
      for (const a of archers) {
        a.fill += (a.targetFill - a.fill) * 0.06;
        a.slosh *= 0.92;
        const giggle = now < a.giggleUntil;
        const x = a.side === "left" ? 76 : w - 76;
        const ySpan = Math.min(h - 220, 420);
        const yStart = h / 2 - ySpan / 2;
        const y =
          a.totalOnSide <= 1
            ? h / 2
            : yStart + (a.slot / (a.totalOnSide - 1)) * ySpan;

        const wiggle = giggle ? Math.sin(t * 18) * 5 : 0;
        const aw = 38;
        const ah = 48;
        const ax = x - aw / 2 + wiggle;
        const ay = y - ah / 2;

        // Glass platform ledge
        ctx.fillStyle = "rgba(255,255,255,0.08)";
        ctx.fillRect(ax - 8, ay + ah + 2, aw + 16, 4);

        // Clip liquid tummy inside translucent paper-sheet body
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(ax, ay, aw, ah, 8);
        ctx.fillStyle = "rgba(255,255,255,0.06)";
        ctx.fill();
        ctx.strokeStyle = a.cached ? "rgba(52,211,153,0.85)" : "rgba(255,255,255,0.28)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.clip();

        const fillH = ah * Math.max(0.04, Math.min(1, a.fill));
        const wy = ay + ah - fillH;
        ctx.beginPath();
        ctx.moveTo(ax, ay + ah);
        for (let sx = 0; sx <= aw; sx += 4) {
          const wave = Math.sin(sx * 0.25 + t * 3.2) * (2.5 + a.slosh * 6);
          ctx.lineTo(ax + sx, wy + wave);
        }
        ctx.lineTo(ax + aw, ay + ah);
        ctx.closePath();
        ctx.fillStyle = a.color;
        ctx.globalAlpha = 0.72;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.restore();

        // Proximity tracking eyes (or ^ ^ when tickled)
        const eyeY = ay + 16;
        const dx = ptrRef.current.x - x;
        const dy = ptrRef.current.y - eyeY;
        const dist = Math.hypot(dx, dy) || 1;
        const pxOff = (dx / dist) * 2.2;
        const pyOff = (dy / dist) * 1.8;

        ctx.strokeStyle = "#f8fafc";
        ctx.fillStyle = "#f8fafc";
        if (giggle) {
          ctx.lineWidth = 1.6;
          for (const ex of [ax + 12, ax + 26]) {
            ctx.beginPath();
            ctx.moveTo(ex - 3, eyeY + 1);
            ctx.lineTo(ex, eyeY - 2.5);
            ctx.lineTo(ex + 3, eyeY + 1);
            ctx.stroke();
          }
        } else {
          for (const ex of [ax + 12, ax + 26]) {
            ctx.beginPath();
            ctx.arc(ex + pxOff, eyeY + pyOff, 2, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // Squad ×N badge or ✦ CACHED pill
        if (a.count > 1 || a.cached) {
          ctx.font = "bold 9px monospace";
          ctx.textAlign = "center";
          ctx.fillStyle = a.cached ? "#6ee7b7" : "#fef08a";
          ctx.fillText(a.cached ? "✦ CACHED" : `×${a.count}`, x, ay - 7);
        }
      }

      // Draw suspended frosted input capsule
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(tilt);
      ctx.beginPath();
      ctx.roundRect(-capsuleW / 2, -capsuleH / 2, capsuleW, capsuleH, 22);
      ctx.fillStyle = "rgba(13, 12, 24, 0.84)";
      ctx.fill();
      ctx.strokeStyle =
        remaining.length <= 1 ? "rgba(254,240,138,0.65)" : "rgba(34,211,238,0.45)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.font = "500 12px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillStyle = "#e2e8f0";
      ctx.fillText(
        standbyMode
          ? "Click to wake workspace"
          : deepScientific
            ? "Parsing formulas & structure..."
            : remaining.length === 1 && !llmReady
              ? "Warming local engine..."
              : `Indexing batch (${poppedCount}/${archers.length})`,
        0,
        4
      );
      ctx.restore();

      raf = window.requestAnimationFrame(draw);
    };

    raf = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [visible, standbyMode, dropping, poppedCount, deepScientific, llmReady]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (standbyMode) {
      void onStartLlm();
      return;
    }
    const ySpan = Math.min(h - 220, 420);
    const yStart = h / 2 - ySpan / 2;
    for (const a of archersRef.current) {
      const x = a.side === "left" ? 76 : w - 76;
      const y =
        a.totalOnSide <= 1 ? h / 2 : yStart + (a.slot / (a.totalOnSide - 1)) * ySpan;
      if (Math.hypot(e.clientX - x, e.clientY - y) < 34) {
        a.giggleUntil = performance.now() + 650;
        a.slosh = 1.0;
        break;
      }
    }
  };

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="balloon-archery-stage"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
          className="fixed inset-0 z-[70] bg-[#05050a]/72 backdrop-blur-[2px]"
          onPointerMove={(e) => {
            ptrRef.current = { x: e.clientX, y: e.clientY };
          }}
        >
          <canvas
            ref={canvasRef}
            onClick={handleCanvasClick}
            className="h-full w-full cursor-pointer"
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
