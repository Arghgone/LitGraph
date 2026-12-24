"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Minimize2,
  Maximize2,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { PaperProgressEvent } from "@/lib/api";
import type { IngestTelemetryState } from "@/components/engineering-drawer";

interface IngestionCinemaProps {
  active: boolean;
  telemetry: IngestTelemetryState;
  lines: string[];
  modeLabel: string;
  deepScientific: boolean;
  elapsedSec?: number | null;
  onDismiss: () => void;
}

const PHASE_LABELS: Record<string, string> = {
  preflight: "Blueprint Calibration",
  odl_parse: "XY-Cut++ Slicer",
  ast_build: "Voxel Sharding",
  embed_index: "Synaptic Ignition",
  llm_restore: "Thermal Core Lock-In",
  complete: "Index Ready",
};

export function IngestionCinema({
  active,
  telemetry,
  lines,
  modeLabel,
  deepScientific,
  elapsedSec,
  onDismiss,
}: IngestionCinemaProps) {
  const [minimized, setMinimized] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [selectedPaper, setSelectedPaper] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const phase = telemetry.phase?.phase ?? (active ? "preflight" : null);
  const papers = useMemo(() => Object.values(telemetry.papers), [telemetry.papers]);
  const isComplete = phase === "complete" && !active;

  const totals = useMemo(() => {
    let chunks = 0;
    let tables = 0;
    let figures = 0;
    let formulas = 0;
    let cached = 0;
    for (const p of papers) {
      chunks += p.stats.chunks;
      tables += p.stats.tables;
      figures += p.stats.figures;
      formulas += p.stats.formulas;
      if (p.phase === "delta_skip") cached += 1;
    }
    return { chunks, tables, figures, formulas, cached };
  }, [papers]);

  // Reset minimize when a fresh run starts
  useEffect(() => {
    if (active && phase === "preflight") {
      setMinimized(false);
      setSelectedPaper(null);
    }
  }, [active, phase]);

  // Stage-specific 144fps Canvas2D visualizer
  useEffect(() => {
    if ((!active && !isComplete) || minimized) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let t = 0;

    // Pre-seeded shards/particles
    const particles = Array.from({ length: 44 }, (_, i) => ({
      a: (i / 44) * Math.PI * 2,
      r: 30 + (i % 5) * 18,
      speed: 0.012 + (i % 7) * 0.004,
      kind: i % 3, // 0 chunk, 1 table, 2 figure/formula
    }));

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, rect.width) * dpr;
      canvas.height = Math.max(1, rect.height) * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      const cx = w / 2;
      const cy = h / 2;
      t += 0.025;

      ctx.clearRect(0, 0, w, h);

      if (phase === "preflight") {
        // Blueprint Calibration: wireframe cards + laser scanline
        const cardW = 54;
        const cardH = 72;
        const gap = 16;
        const count = Math.max(1, Math.min(4, papers.length || 3));
        const startX = cx - (count * cardW + (count - 1) * gap) / 2;
        for (let i = 0; i < count; i++) {
          const x = startX + i * (cardW + gap);
          const y = cy - cardH / 2;
          const isCached = papers[i]?.phase === "delta_skip";
          ctx.strokeStyle = isCached ? "rgba(52, 211, 153, 0.7)" : "rgba(103, 232, 249, 0.35)";
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, cardW, cardH);

          // Internal blueprint lines
          ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
          for (let l = 0; l < 5; l++) {
            ctx.fillRect(x + 8, y + 12 + l * 10, cardW - 16 - (l === 4 ? 14 : 0), 3);
          }

          if (isCached) {
            ctx.fillStyle = "rgba(16, 185, 129, 0.16)";
            ctx.fillRect(x + 4, y + cardH / 2 - 9, cardW - 8, 18);
            ctx.fillStyle = "rgba(167, 243, 208, 0.95)";
            ctx.font = "bold 7px monospace";
            ctx.textAlign = "center";
            ctx.fillText("CACHED", x + cardW / 2, y + cardH / 2 + 2.5);
          }
        }
        // Sweeping cyan scanline
        const scanY = cy - cardH / 2 + ((Math.sin(t * 1.9) + 1) / 2) * cardH;
        const grad = ctx.createLinearGradient(0, scanY - 8, 0, scanY + 8);
        grad.addColorStop(0, "rgba(103, 232, 249, 0)");
        grad.addColorStop(0.5, "rgba(103, 232, 249, 0.85)");
        grad.addColorStop(1, "rgba(103, 232, 249, 0)");
        ctx.fillStyle = grad;
        ctx.fillRect(startX - 18, scanY - 8, count * (cardW + gap) + 20, 16);
      } else if (phase === "odl_parse") {
        // Live XY-Cut++ Slicer
        const dw = 150;
        const dh = 96;
        const dx = cx - dw / 2;
        const dy = cy - dh / 2;
        ctx.strokeStyle = "rgba(255,255,255,0.18)";
        ctx.strokeRect(dx, dy, dw, dh);

        const p = (Math.sin(t * 1.1) + 1) / 2;
        const boxes: [number, number, number, number, string][] = [
          [dx + 6, dy + 6, dw * 0.44, dh * 0.36, "rgba(103,232,249,0.22)"],
          [dx + dw * 0.52, dy + 6, dw * 0.42, dh * 0.36, "rgba(129,140,248,0.24)"],
          [dx + 6, dy + dh * 0.48, dw * 0.55, dh * 0.44, "rgba(103,232,249,0.18)"],
          [dx + dw * 0.64, dy + dh * 0.48, dw * 0.3, dh * 0.44, "rgba(251,191,36,0.24)"],
        ];
        boxes.forEach(([bx, by, bw, bh, fill], i) => {
          if (p > i * 0.2) {
            ctx.fillStyle = fill;
            ctx.fillRect(bx, by, bw, bh);
            ctx.strokeStyle = fill.replace(/0\.\d+\)/, "0.7)");
            ctx.strokeRect(bx, by, bw, bh);
          }
        });
        // Active split lines
        ctx.strokeStyle = "rgba(103, 232, 249, 0.8)";
        ctx.lineWidth = 1.2;
        const vy = dy + dh * 0.45;
        ctx.beginPath();
        ctx.moveTo(dx - 10, vy);
        ctx.lineTo(dx + (dw + 10) * Math.min(1, p * 1.3), vy);
        ctx.stroke();
        const hx = dx + dw * 0.5;
        ctx.beginPath();
        ctx.moveTo(hx, dy - 8);
        ctx.lineTo(hx, dy + (dh + 8) * Math.min(1, p * 1.1));
        ctx.stroke();
      } else if (phase === "ast_build") {
        // Voxel Sharding along curved cubic Bezier arcs into central index core
        ctx.beginPath();
        ctx.arc(cx, cy, 18 + Math.sin(t * 2.4) * 2.5, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(103, 232, 249, 0.14)";
        ctx.fill();
        ctx.strokeStyle = "rgba(103, 232, 249, 0.7)";
        ctx.stroke();

        for (let i = 0; i < 18; i++) {
          const prog = (t * 0.55 + i / 18) % 1;
          const side = i % 2 === 0 ? -1 : 1;
          const sx = cx + side * (w * 0.34);
          const sy = cy + ((i % 5) - 2) * 18;
          const bx = cx + side * 48;
          const by = cy - 36 + (i % 3) * 32;
          const inv = 1 - prog;
          const px = inv * inv * sx + 2 * inv * prog * bx + prog * prog * cx;
          const py = inv * inv * sy + 2 * inv * prog * by + prog * prog * cy;

          const kind = i % 3;
          ctx.fillStyle =
            kind === 0
              ? "rgba(103, 232, 249, 0.85)"
              : kind === 1
                ? "rgba(129, 140, 248, 0.9)"
                : "rgba(251, 191, 36, 0.9)";
          if (kind === 2) {
            ctx.save();
            ctx.translate(px, py);
            ctx.rotate(Math.PI / 4);
            ctx.fillRect(-3.5, -3.5, 7, 7);
            ctx.restore();
          } else {
            ctx.fillRect(px - 3, py - 3, 6, 6);
          }
        }
      } else if (phase === "embed_index") {
        // Synaptic Ignition Surge: particle nebula + directional edges
        const pts: [number, number][] = [];
        for (const pt of particles) {
          pt.a += pt.speed;
          const px = cx + Math.cos(pt.a) * (pt.r * 1.65);
          const py = cy + Math.sin(pt.a * 1.25) * (pt.r * 0.65);
          pts.push([px, py]);
          ctx.fillStyle =
            pt.kind === 0
              ? "rgba(103, 232, 249, 0.85)"
              : pt.kind === 1
                ? "rgba(129, 140, 248, 0.85)"
                : "rgba(255, 255, 255, 0.7)";
          ctx.beginPath();
          ctx.arc(px, py, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.strokeStyle = "rgba(103, 232, 249, 0.16)";
        ctx.lineWidth = 0.8;
        for (let i = 0; i < pts.length; i++) {
          for (let j = i + 1; j < Math.min(pts.length, i + 4); j++) {
            ctx.beginPath();
            ctx.moveTo(pts[i][0], pts[i][1]);
            ctx.lineTo(pts[j][0], pts[j][1]);
            ctx.stroke();
          }
        }
      } else {
        // LLM Restore (Thermal Core Lock-In) or Complete breathing pulse
        const damped = phase === "complete" ? 0.18 : Math.max(0.22, Math.abs(Math.cos(t * 0.6)));
        ctx.beginPath();
        for (let x = 24; x < w - 24; x += 4) {
          const norm = (x - w / 2) / (w / 2);
          const env = Math.exp(-norm * norm * 3.2);
          const y = cy + Math.sin(x * 0.08 - t * 3.2) * 28 * env * damped;
          if (x === 24) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle =
          phase === "complete" ? "rgba(103, 232, 249, 0.85)" : "rgba(251, 191, 36, 0.85)";
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [active, isComplete, minimized, phase, papers]);

  if (!active && !isComplete) return null;

  const focusedPaper: PaperProgressEvent | undefined =
    papers.find((p) => p.paper_id === selectedPaper) ?? papers[papers.length - 1];

  return (
    <AnimatePresence>
      {minimized ? (
        <motion.button
          key="cinema-pill"
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -10 }}
          onClick={() => setMinimized(false)}
          className="glass-surface fixed left-1/2 top-16 z-[75] flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1.5 text-[11px] text-zinc-200"
        >
          {isComplete ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 animate-pulse text-cyan-300" />
          )}
          <span>
            {isComplete
              ? `Indexed in ${elapsedSec?.toFixed(1) ?? "0.0"}s`
              : PHASE_LABELS[phase ?? "preflight"] ?? "Ingesting"}
          </span>
          <Maximize2 className="h-3 w-3 text-zinc-400" />
        </motion.button>
      ) : (
        <motion.section
          key="cinema-hud"
          initial={{ opacity: 0, y: 18, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 14, scale: 0.98 }}
          transition={{ type: "spring", stiffness: 360, damping: 32 }}
          className="glass-surface fixed bottom-5 left-1/2 z-[75] w-[620px] max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-hidden rounded-2xl"
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-2.5">
            <div className="flex items-center gap-2">
              {isComplete ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              ) : (
                <Sparkles className="h-4 w-4 text-cyan-300" />
              )}
              <span className="text-xs font-semibold text-white">
                {PHASE_LABELS[phase ?? "preflight"] ?? "Processing"}
              </span>
              <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[9px] uppercase text-zinc-400">
                {deepScientific ? "hybrid_scientific" : modeLabel}
              </span>
              {isComplete && elapsedSec != null && (
                <span className="font-mono text-[10px] text-emerald-300">
                  {elapsedSec.toFixed(1)}s
                </span>
              )}
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setLogsOpen((v) => !v)}
                className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                title="Toggle raw SSE log strip"
              >
                <Terminal className="h-3.5 w-3.5" />
              </button>
              <button
                onClick={() => setMinimized(true)}
                className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                title="Minimize"
              >
                <Minimize2 className="h-3.5 w-3.5" />
              </button>
              {isComplete && (
                <button
                  onClick={onDismiss}
                  className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                  title="Dismiss"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Canvas Visualizer */}
          <div className="relative h-32 w-full bg-black/25">
            <canvas ref={canvasRef} className="h-full w-full" />
            <div className="pointer-events-none absolute right-3 top-2.5 flex gap-3 font-mono text-[10px] text-zinc-400">
              <span>
                <strong className="text-cyan-200">{totals.chunks}</strong>c
              </span>
              <span>
                <strong className="text-indigo-200">{totals.tables}</strong>t
              </span>
              <span>
                <strong className="text-amber-200">{totals.figures}</strong>f
              </span>
              <span>
                <strong className="text-zinc-200">{totals.formulas}</strong>∑
              </span>
            </div>
          </div>

          {/* Interactive Paper Chips */}
          {papers.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto border-t border-white/[0.08] px-3 py-2">
              {papers.map((p) => {
                const isSel = focusedPaper?.paper_id === p.paper_id;
                return (
                  <button
                    key={p.paper_id}
                    onMouseEnter={() => setSelectedPaper(p.paper_id)}
                    onClick={() => setSelectedPaper(p.paper_id)}
                    className={`shrink-0 rounded-full px-2.5 py-1 font-mono text-[10px] ring-1 transition ${
                      isSel
                        ? "bg-cyan-400/15 text-cyan-200 ring-cyan-300/35"
                        : p.phase === "delta_skip"
                          ? "bg-emerald-500/10 text-emerald-300 ring-emerald-400/25"
                          : "bg-white/[0.04] text-zinc-400 ring-white/10 hover:text-zinc-200"
                    }`}
                  >
                    {p.paper_id.slice(0, 22)} · {p.stats.chunks}c/{p.stats.tables}t/{p.stats.figures}f/{p.stats.formulas}∑
                  </button>
                );
              })}
            </div>
          )}

          {/* Expandable raw SSE log strip */}
          <button
            onClick={() => setLogsOpen((v) => !v)}
            className="flex w-full items-center justify-between border-t border-white/[0.06] bg-black/20 px-4 py-1 text-[10px] text-zinc-500 hover:text-zinc-300"
          >
            <span>Stream Log ({lines.length})</span>
            {logsOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
          {logsOpen && (
            <pre className="max-h-32 overflow-y-auto bg-black/45 px-4 py-2 font-mono text-[10px] text-zinc-400">
              {lines.slice(-40).join("\n") || "Waiting for stream..."}
            </pre>
          )}
        </motion.section>
      )}
    </AnimatePresence>
  );
}
