"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { QueryTelemetryState } from "@/components/engineering-drawer";
import { ThermalOrb } from "@/components/thermal-orb";

interface QueryMotionHudProps {
  telemetry: QueryTelemetryState;
  streaming?: boolean;
}

const MODE_META: Record<string, { badge: string; ring: string; rgb: string }> = {
  LOCAL: {
    badge: "bg-cyan-400/15 text-cyan-200 ring-cyan-300/35",
    ring: "rgba(103, 232, 249, 0.85)",
    rgb: "103, 232, 249",
  },
  MULTI_PAPER: {
    badge: "bg-sky-400/15 text-sky-200 ring-sky-300/35",
    ring: "rgba(56, 189, 248, 0.85)",
    rgb: "56, 189, 248",
  },
  GRAPH: {
    badge: "bg-indigo-400/15 text-indigo-200 ring-indigo-300/35",
    ring: "rgba(129, 140, 248, 0.85)",
    rgb: "129, 140, 248",
  },
  GLOBAL: {
    badge: "bg-violet-400/15 text-violet-200 ring-violet-300/35",
    ring: "rgba(167, 139, 250, 0.85)",
    rgb: "167, 139, 250",
  },
};

const GLYPHS = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#%*";

function KineticRewrite({ from, to }: { from: string; to: string }) {
  const [display, setDisplay] = useState(to);

  useEffect(() => {
    const start = performance.now();
    const duration = 320;
    let raf = 0;

    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      if (p >= 1) {
        setDisplay(to);
        return;
      }
      const locked = Math.floor(p * to.length);
      let out = "";
      for (let i = 0; i < to.length; i++) {
        if (i < locked || to[i] === " ") out += to[i];
        else out += GLYPHS[(i * 7 + Math.floor(now / 28)) % GLYPHS.length];
      }
      setDisplay(out);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [from, to]);

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-zinc-400">
      <span className="rounded bg-indigo-400/15 px-1.5 py-0.5 uppercase tracking-wider text-indigo-200 ring-1 ring-indigo-300/25">
        Contextualized
      </span>
      <span className="max-w-[460px] truncate text-cyan-200">{display}</span>
    </div>
  );
}

interface PlotNode {
  x: number;
  y: number;
  paper_id: string;
  page: number | null;
  logit: number;
  survived: boolean;
}

export function QueryMotionHud({ telemetry, streaming = false }: QueryMotionHudProps) {
  const [expanded, setExpanded] = useState(streaming);
  const [hovered, setHovered] = useState<PlotNode | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const nodesRef = useRef<PlotNode[]>([]);

  useEffect(() => {
    if (streaming) setExpanded(true);
    else setExpanded(false);
  }, [streaming]);

  const route = telemetry.route;
  const candidates = telemetry.candidates;
  const rerank = telemetry.rerank;
  const mode = route?.mode ?? "LOCAL";
  const style = MODE_META[mode] ?? MODE_META.LOCAL;

  const survivorKeys = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of rerank?.survivors ?? []) {
      map.set(`${s.paper_id.toLowerCase()}::${s.page ?? 1}`, s.logit);
    }
    return map;
  }, [rerank]);

  useEffect(() => {
    if (!expanded) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let t = 0;
    const shockStart = performance.now();

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, rect.width) * dpr;
      canvas.height = Math.max(1, rect.height) * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = (now: number) => {
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      const cx = w / 2;
      const cy = h / 2;
      t += 0.03;

      ctx.clearRect(0, 0, w, h);

      // Shockwave radar ring on route
      const elapsed = (now - shockStart) / 1000;
      if (elapsed < 1.2) {
        const sp = elapsed / 1.2;
        ctx.beginPath();
        ctx.arc(cx, cy, 8 + sp * Math.min(w, h) * 0.9, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${style.rgb}, ${Math.max(0, 0.55 * (1 - sp))})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      // Query anchor
      ctx.beginPath();
      ctx.arc(cx, cy, 4.5 + (streaming ? Math.sin(t * 2.8) * 1.1 : 0), 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${style.rgb}, 0.95)`;
      ctx.fill();

      const candList = candidates?.candidates ?? [];
      const survList = rerank?.survivors ?? [];
      const hasRerank = Boolean(rerank);
      const plotted: PlotNode[] = [];

      // Draw candidates drifting outward when pruned, survivors snapping onto inner orbital arc
      candList.slice(0, 20).forEach((c, idx) => {
        const key = `${c.paper_id.toLowerCase()}::${c.page ?? 1}`;
        const survLogit = survivorKeys.get(key);
        const survived = hasRerank ? survLogit !== undefined : false;
        const baseA = (idx / Math.max(1, candList.length)) * Math.PI * 2 + 0.25;
        const rx = survived ? Math.min(w * 0.28, 72) : Math.min(w * 0.44, 148);
        const ry = survived ? h * 0.30 : h * 0.42;
        const px = cx + Math.cos(baseA + (survived ? t * 0.08 : 0)) * rx;
        const py = cy + Math.sin(baseA + (survived ? t * 0.08 : 0)) * ry;

        if (survived) {
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(px, py);
          ctx.strokeStyle = `rgba(${style.rgb}, 0.28)`;
          ctx.lineWidth = 0.9;
          ctx.stroke();
        } else if (!hasRerank) {
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(px, py);
          ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
          ctx.lineWidth = 0.6;
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(px, py, survived ? 3.8 + Math.sin(t * 2 + idx) * 0.5 : 2.1, 0, Math.PI * 2);
        ctx.fillStyle = survived
          ? `rgba(${style.rgb}, 0.95)`
          : hasRerank
            ? "rgba(255, 255, 255, 0.16)"
            : "rgba(255, 255, 255, 0.45)";
        ctx.fill();

        if (survived || !hasRerank) {
          plotted.push({
            x: px,
            y: py,
            paper_id: c.paper_id,
            page: c.page,
            logit: survLogit ?? c.score,
            survived,
          });
        }
      });

      // Fallback plot if survivors came without raw candidates
      if (candList.length === 0 && survList.length > 0) {
        survList.forEach((s, idx) => {
          const baseA = (idx / survList.length) * Math.PI * 2;
          const px = cx + Math.cos(baseA + t * 0.08) * 68;
          const py = cy + Math.sin(baseA + t * 0.08) * (h * 0.28);
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(px, py);
          ctx.strokeStyle = `rgba(${style.rgb}, 0.3)`;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(px, py, 3.6, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${style.rgb}, 0.95)`;
          ctx.fill();
          plotted.push({
            x: px,
            y: py,
            paper_id: s.paper_id,
            page: s.page,
            logit: s.logit,
            survived: true,
          });
        });
      }

      nodesRef.current = plotted;
      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [expanded, candidates, rerank, survivorKeys, streaming, style.rgb]);

  if (!route && !candidates && !rerank) return null;

  const handleMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let nearest: PlotNode | null = null;
    let bestD = 12;
    for (const n of nodesRef.current) {
      const d = Math.hypot(mx - n.x, my - n.y);
      if (d < bestD) {
        bestD = d;
        nearest = n;
      }
    }
    setHovered(nearest);
  };

  return (
    <div className="mb-2.5 overflow-hidden rounded-xl border border-white/[0.08] bg-black/25">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-[10px] font-mono text-zinc-400 transition hover:bg-white/[0.03]"
      >
        <div className="flex flex-wrap items-center gap-2">
          <ThermalOrb size={18} active={streaming} />
          <motion.span
            layout
            transition={{ type: "spring", stiffness: 420, damping: 28 }}
            className={`rounded px-1.5 py-0.5 text-[9px] font-semibold ring-1 ${style.badge}`}
          >
            {mode}
          </motion.span>
          {route && <span>{route.route_ms}ms route</span>}
          {candidates && <span>{candidates.candidates.length} cand · {candidates.recall_ms}ms</span>}
          {rerank && (
            <span>
              {rerank.survivors.length} kept / {rerank.pruned_count} pruned
              {rerank.top1_logit != null ? ` · top1 ${rerank.top1_logit.toFixed(2)}` : ""}
            </span>
          )}
        </div>
        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            key="hud-body"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18 }}
            className="border-t border-white/[0.06] px-3 py-2"
          >
            {route?.rewrite_to && route.rewrite_from && (
              <div className="mb-2">
                <KineticRewrite from={route.rewrite_from} to={route.rewrite_to} />
              </div>
            )}
            <div className="relative h-24 w-full overflow-hidden rounded-lg bg-[#050609]/70">
              <canvas
                ref={canvasRef}
                onMouseMove={handleMove}
                onMouseLeave={() => setHovered(null)}
                className="h-full w-full"
              />
              {hovered && (
                <div
                  style={{ left: Math.min(220, Math.max(8, hovered.x + 8)), top: Math.max(6, hovered.y - 26) }}
                  className="pointer-events-none absolute rounded-md border border-white/15 bg-[#0d1018]/95 px-2 py-1 font-mono text-[9px] text-zinc-200 shadow-lg"
                >
                  {hovered.paper_id} · p.{hovered.page ?? 1} · {hovered.logit.toFixed(2)}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
