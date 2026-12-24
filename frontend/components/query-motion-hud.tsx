"use client";

import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { ThermalOrb } from "@/components/thermal-orb";
import type { QueryTelemetryState } from "@/lib/ui-types";

interface QueryMotionHudProps {
  telemetry?: QueryTelemetryState;
  isStreaming?: boolean;
  elapsedMs?: number;
}

const SCRAMBLE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function RewriteScramble({ from, to }: { from: string; to: string }) {
  const [display, setDisplay] = useState(to);

  useEffect(() => {
    let frame = 0;
    const total = 14;
    let raf = 0;
    const step = () => {
      frame++;
      const progress = frame / total;
      const locked = Math.floor(progress * to.length);
      let next = "";
      for (let i = 0; i < to.length; i++) {
        if (i < locked || to[i] === " ") next += to[i];
        else next += SCRAMBLE_CHARS[(i * 7 + frame * 3) % SCRAMBLE_CHARS.length];
      }
      setDisplay(next);
      if (frame < total) raf = requestAnimationFrame(step);
      else setDisplay(to);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [from, to]);

  return (
    <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider text-cyan-400">
        Contextualized
      </span>
      <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">{display}</span>
    </div>
  );
}

function ConstellationCanvas({
  candidates,
  survivors,
  isStreaming,
}: {
  candidates: { paper_id: string; page: number | null; score: number }[];
  survivors: { paper_id: string; page: number | null; logit: number }[];
  isStreaming: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hovered, setHovered] = useState<{ paper_id: string; page: number | null; logit?: number; x: number; y: number } | null>(null);
  const hitNodesRef = useRef<Array<{ x: number; y: number; paper_id: string; page: number | null; logit?: number }>>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = 320;
    const H = 76;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const survivorKeys = new Set(survivors.map((s) => `${s.paper_id}:${s.page ?? 0}`));
    const hasPruned = survivors.length > 0;
    let raf = 0;
    const t0 = performance.now();

    const render = (now: number) => {
      const t = (now - t0) / 1000;
      ctx.clearRect(0, 0, W, H);
      const cx = 36;
      const cy = H * 0.5;

      // Subtle radar pulse from query anchor
      const ringR = ((t * 42) % 90) + 6;
      const ringAlpha = Math.max(0, 1 - ringR / 96) * (isStreaming ? 0.32 : 0.12);
      ctx.strokeStyle = `rgba(34, 211, 238, ${ringAlpha.toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, -Math.PI * 0.45, Math.PI * 0.45);
      ctx.stroke();

      // Anchor dot
      ctx.fillStyle = "#f97316";
      ctx.beginPath();
      ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
      ctx.fill();

      const hits: typeof hitNodesRef.current = [];
      const total = Math.min(candidates.length || survivors.length, 18);

      for (let i = 0; i < total; i++) {
        const c = candidates[i] ?? survivors[i];
        if (!c) continue;
        const key = `${c.paper_id}:${c.page ?? 0}`;
        const surv = survivors.find((s) => `${s.paper_id}:${s.page ?? 0}` === key);
        const kept = !hasPruned || survivorKeys.has(key);

        const frac = total > 1 ? i / (total - 1) : 0.5;
        const baseAngle = (frac - 0.5) * 1.15;
        const baseDist = kept ? 96 + (i % 3) * 38 : 195 + (i % 4) * 24;
        const x = cx + Math.cos(baseAngle) * baseDist + Math.sin(t * 1.3 + i) * (kept ? 2 : 0.8);
        const y = cy + Math.sin(baseAngle) * (kept ? 28 : 34) + Math.cos(t * 1.1 + i) * 1.5;

        if (kept) {
          const grad = ctx.createLinearGradient(cx, cy, x, y);
          grad.addColorStop(0, "rgba(34, 211, 238, 0.28)");
          grad.addColorStop(0.6, "rgba(225, 29, 116, 0.25)");
          grad.addColorStop(1, "rgba(249, 115, 22, 0.55)");
          ctx.strokeStyle = grad;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(x, y);
          ctx.stroke();

          ctx.fillStyle = isStreaming ? "#fde047" : "#22d3ee";
          ctx.beginPath();
          ctx.arc(x, y, 3.2, 0, Math.PI * 2);
          ctx.fill();
          hits.push({ x, y, paper_id: c.paper_id, page: c.page, logit: surv?.logit });
        } else {
          ctx.fillStyle = "rgba(148, 163, 184, 0.22)";
          ctx.beginPath();
          ctx.arc(x, y, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      hitNodesRef.current = hits;
      if (isStreaming) raf = requestAnimationFrame(render);
    };

    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [candidates, survivors, isStreaming]);

  return (
    <div className="relative mt-2">
      <canvas
        ref={canvasRef}
        style={{ width: 320, height: 76 }}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const mx = e.clientX - r.left;
          const my = e.clientY - r.top;
          const hit = hitNodesRef.current.find((n) => Math.hypot(n.x - mx, n.y - my) < 10);
          setHovered(hit ?? null);
        }}
        onMouseLeave={() => setHovered(null)}
        className="block max-w-full rounded-lg border border-[var(--border-subtle)] bg-black/25"
      />
      {hovered && (
        <div
          style={{ left: Math.min(200, Math.max(8, hovered.x + 8)), top: Math.max(4, hovered.y - 26) }}
          className="pointer-events-none absolute z-10 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[10px] text-[var(--text-primary)] shadow-lg whitespace-nowrap"
        >
          {hovered.paper_id.replace(/\.pdf$/i, "")}
          {hovered.page ? ` · p.${hovered.page}` : ""}
          {hovered.logit !== undefined ? ` · ${hovered.logit.toFixed(2)}` : ""}
        </div>
      )}
    </div>
  );
}

export function QueryMotionHud({ telemetry, isStreaming = false, elapsedMs }: QueryMotionHudProps) {
  const [expanded, setExpanded] = useState(isStreaming);

  useEffect(() => {
    setExpanded(isStreaming);
  }, [isStreaming]);

  if (!telemetry?.route && !isStreaming) return null;

  const mode = telemetry?.route?.mode ?? "LOCAL";
  const survivors = telemetry?.rerank?.survivors ?? [];
  const candidates = telemetry?.recall?.candidates ?? [];
  const pruned = telemetry?.rerank?.pruned_count ?? 0;
  const totalMs =
    elapsedMs ??
    Math.round(
      (telemetry?.route?.route_ms ?? 0) +
        (telemetry?.recall?.recall_ms ?? 0) +
        (telemetry?.rerank?.rerank_ms ?? 0)
    );

  return (
    <div className="mb-2.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
      >
        <ThermalOrb size={16} active={isStreaming} />
        <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-primary)]">
          {mode}
        </span>
        {survivors.length > 0 && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {survivors.length} kept · {pruned} pruned
          </span>
        )}
        {totalMs > 0 && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {totalMs >= 1000 ? `${(totalMs / 1000).toFixed(1)}s` : `${totalMs}ms`}
          </span>
        )}
        {expanded ? (
          <ChevronDown className="h-3 w-3 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3 w-3 text-[var(--text-muted)]" />
        )}
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: "easeOut" }}
            className="overflow-hidden"
          >
            <div className="mt-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
              <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-[var(--text-muted)]">
                {telemetry?.route && <span>route {telemetry.route.route_ms.toFixed(0)}ms</span>}
                {telemetry?.recall && (
                  <span>
                    recall {candidates.length} ({telemetry.recall.recall_ms.toFixed(0)}ms)
                  </span>
                )}
                {telemetry?.rerank && (
                  <span>
                    rerank {telemetry.rerank.rerank_ms.toFixed(0)}ms
                    {telemetry.rerank.top1_logit !== null
                      ? ` · top1 ${telemetry.rerank.top1_logit.toFixed(2)}`
                      : ""}
                  </span>
                )}
              </div>

              {telemetry?.route?.rewrite_from &&
                telemetry.route.rewrite_to &&
                telemetry.route.rewrite_from !== telemetry.route.rewrite_to && (
                  <RewriteScramble
                    from={telemetry.route.rewrite_from}
                    to={telemetry.route.rewrite_to}
                  />
                )}

              {(candidates.length > 0 || survivors.length > 0) && (
                <ConstellationCanvas
                  candidates={candidates}
                  survivors={survivors}
                  isStreaming={isStreaming}
                />
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}