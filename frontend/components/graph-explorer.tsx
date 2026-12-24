"use client";

import React, { useEffect, useRef, useState } from "react";
import { BookOpen, RefreshCw, X } from "lucide-react";
import type { GraphNode, GraphResponse } from "@/lib/api";

export interface GraphExplorerProps {
  graph: GraphResponse | null;
  activeSurvivors?: { paper_id: string; logit: number }[];
  onRefresh: () => void;
  onOpenInReader: (paperId: string) => void;
}

interface SimNode {
  id: string;
  raw: GraphNode;
  x: number;
  y: number;
  vx: number;
  vy: number;
  z: number;
  targetZ: number;
  radius: number;
  pinned?: boolean;
}

export function GraphExplorer({
  graph,
  activeSurvivors = [],
  onRefresh,
  onOpenInReader,
}: GraphExplorerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const nodesRef = useRef<SimNode[]>([]);
  const camRef = useRef({ x: 0, y: 0, zoom: 1 });
  const dragRef = useRef<{
    mode: "none" | "pan" | "node";
    node: SimNode | null;
    startX: number;
    startY: number;
    moved: boolean;
  }>({ mode: "none", node: null, startX: 0, startY: 0, moved: false });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !graph) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const survivorSet = new Set(activeSurvivors.map((s) => s.paper_id.toLowerCase()));

    // Initialize simulation nodes around golden spiral
    const simNodes: SimNode[] = graph.nodes.map((n, i) => {
      const angle = i * 2.39996;
      const r = 48 + Math.sqrt(i + 1) * 44;
      return {
        id: n.id,
        raw: n,
        x: Math.cos(angle) * r,
        y: Math.sin(angle) * r,
        vx: 0,
        vy: 0,
        z: 0.72,
        targetZ: 0.72,
        radius: n.type === "paper" ? 13 : n.type === "concept" ? 8 : 6.5,
      };
    });
    nodesRef.current = simNodes;
    const byId = new Map(simNodes.map((n) => [n.id, n]));

    const edges = graph.edges
      .map((e) => ({ raw: e, a: byId.get(e.source), b: byId.get(e.target) }))
      .filter((e): e is { raw: (typeof graph.edges)[number]; a: SimNode; b: SimNode } =>
        Boolean(e.a && e.b)
      );

    // Build 1-hop adjacency
    const adj = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!adj.has(e.a.id)) adj.set(e.a.id, new Set());
      if (!adj.has(e.b.id)) adj.set(e.b.id, new Set());
      adj.get(e.a.id)!.add(e.b.id);
      adj.get(e.b.id)!.add(e.a.id);
    }

    let W = 800;
    let H = 600;
    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = Math.max(300, r.width);
      H = Math.max(300, r.height);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    let raf = 0;
    const t0 = performance.now();

    const step = (now: number) => {
      const t = (now - t0) / 1000;
      const sel = selectedIdRef.current;
      const neighbors = sel ? adj.get(sel) ?? new Set<string>() : null;

      // Force simulation (velocity-Verlet + cooling damping)
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i];
        if (!a.pinned) {
          // Gentle center gravity
          a.vx -= a.x * 0.0012;
          a.vy -= a.y * 0.0012;
        }
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          const d2 = dx * dx + dy * dy + 24;
          const dist = Math.sqrt(d2);
          const rep = 1450 / d2;
          dx /= dist;
          dy /= dist;
          if (!a.pinned) {
            a.vx -= dx * rep;
            a.vy -= dy * rep;
          }
          if (!b.pinned) {
            b.vx += dx * rep;
            b.vy += dy * rep;
          }
        }
      }

      for (const e of edges) {
        const dx = e.b.x - e.a.x;
        const dy = e.b.y - e.a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const targetLen = e.raw.type === "CITES_PAPER" ? 135 : 105;
        const force = (dist - targetLen) * 0.012;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (!e.a.pinned) {
          e.a.vx += fx;
          e.a.vy += fy;
        }
        if (!e.b.pinned) {
          e.b.vx -= fx;
          e.b.vy -= fy;
        }
      }

      for (const n of simNodes) {
        if (!n.pinned) {
          n.vx *= 0.86;
          n.vy *= 0.86;
          n.x += n.vx;
          n.y += n.vy;
        }
        if (!sel) n.targetZ = n.raw.type === "paper" ? 0.88 : 0.66;
        else if (n.id === sel) n.targetZ = 1.0;
        else if (neighbors?.has(n.id)) n.targetZ = 0.9;
        else n.targetZ = 0.24;
        n.z += (n.targetZ - n.z) * 0.1;
      }

      // Draw
      ctx.clearRect(0, 0, W, H);
      ctx.save();
      ctx.translate(W * 0.5 + camRef.current.x, H * 0.5 + camRef.current.y);
      ctx.scale(camRef.current.zoom, camRef.current.zoom);

      // Edges + directional thermal CITES particle streams
      for (let ei = 0; ei < edges.length; ei++) {
        const e = edges[ei];
        const focused =
          !sel || e.a.id === sel || e.b.id === sel;
        const isCite = e.raw.type === "CITES_PAPER" || e.raw.type === "CITES_REF";

        ctx.strokeStyle = isCite
          ? focused
            ? "rgba(249, 115, 22, 0.42)"
            : "rgba(249, 115, 22, 0.08)"
          : focused
            ? "rgba(148, 156, 254, 0.30)"
            : "rgba(148, 163, 184, 0.06)";
        ctx.lineWidth = focused ? (isCite ? 1.4 : 1) : 0.7;

        const mx = (e.a.x + e.b.x) * 0.5 + (e.b.y - e.a.y) * 0.08;
        const my = (e.a.y + e.b.y) * 0.5 - (e.b.x - e.a.x) * 0.08;
        ctx.beginPath();
        ctx.moveTo(e.a.x, e.a.y);
        ctx.quadraticCurveTo(mx, my, e.b.x, e.b.y);
        ctx.stroke();

        // Flowing thermal directional particle along CITES edges
        if (isCite && focused) {
          const speed = sel ? 0.65 : 0.36;
          const u = (t * speed + ei * 0.23) % 1;
          const inv = 1 - u;
          const px = inv * inv * e.a.x + 2 * inv * u * mx + u * u * e.b.x;
          const py = inv * inv * e.a.y + 2 * inv * u * my + u * u * e.b.y;
          ctx.fillStyle = u > 0.65 ? "#fffe71" : u > 0.32 ? "#fe5f14" : "#949cfe";
          ctx.beginPath();
          ctx.arc(px, py, 2.3, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Draw nodes back-to-front by z-depth
      const sorted = [...simNodes].sort((a, b) => a.z - b.z);
      for (const n of sorted) {
        const scale = 0.62 + n.z * 0.52;
        const r = n.radius * scale;
        const alpha = 0.2 + n.z * 0.8;
        const isPaper = n.raw.type === "paper";
        const isSurvivor =
          isPaper &&
          survivorSet.has((n.raw.paper_id ?? n.raw.label).toLowerCase());

        // Live retrieval survivor pulsing orbital halo
        if (isSurvivor) {
          const pulseR = r + 6 + Math.sin(t * 4) * 2.5;
          ctx.strokeStyle = "rgba(148, 156, 254, 0.85)";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(n.x, n.y, pulseR, 0, Math.PI * 2);
          ctx.stroke();
        }

        const grad = ctx.createRadialGradient(n.x - r * 0.3, n.y - r * 0.3, r * 0.1, n.x, n.y, r);
        if (isPaper) {
          grad.addColorStop(0, "#fffdf5");
          grad.addColorStop(0.35, "#fe5f14");
          grad.addColorStop(0.75, "#e11802");
          grad.addColorStop(1, "#1b1763");
        } else if (n.raw.type === "concept") {
          grad.addColorStop(0, "#e0f2fe");
          grad.addColorStop(0.55, "#949cfe");
          grad.addColorStop(1, "#1e3a8a");
        } else {
          grad.addColorStop(0, "#fef08a");
          grad.addColorStop(1, "#9a3412");
        }

        ctx.globalAlpha = alpha;
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fill();

        if (n.id === sel) {
          ctx.strokeStyle = "#fffdf5";
          ctx.lineWidth = 2;
          ctx.stroke();
        }

        // Crisp labels on foreground nodes
        if (n.z > 0.68 || isPaper) {
          const label = (n.raw.label || n.id).replace(/\.pdf$/i, "");
          const short = label.length > 26 ? `${label.slice(0, 24)}…` : label;
          ctx.font = `${isPaper ? 500 : 400} ${isPaper ? 11 : 9.5}px Inter, system-ui, sans-serif`;
          ctx.fillStyle = `rgba(244, 244, 246, ${(alpha * 0.92).toFixed(2)})`;
          ctx.textAlign = "center";
          ctx.fillText(short, n.x, n.y + r + 13);
        }
        ctx.globalAlpha = 1;
      }

      ctx.restore();
      raf = requestAnimationFrame(step);
    };

    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [graph, activeSurvivors]);

  const screenToWorld = (clientX: number, clientY: number) => {
    const r = canvasRef.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    const sx = clientX - r.left - r.width * 0.5 - camRef.current.x;
    const sy = clientY - r.top - r.height * 0.5 - camRef.current.y;
    return { x: sx / camRef.current.zoom, y: sy / camRef.current.zoom };
  };

  const hitTest = (wx: number, wy: number) =>
    nodesRef.current.find((n) => Math.hypot(n.x - wx, n.y - wy) <= n.radius + 7) ?? null;

  const selectedNode = graph?.nodes.find((n) => n.id === selectedId) ?? null;
  const incomingCount =
    selectedNode && graph
      ? graph.edges.filter((e) => e.target === selectedNode.id).length
      : 0;
  const outgoingCount =
    selectedNode && graph
      ? graph.edges.filter((e) => e.source === selectedNode.id).length
      : 0;

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden">
      {/* Floating minimal controls */}
      <div className="pointer-events-none absolute left-4 top-4 z-20 flex items-center gap-2">
        <div className="pointer-events-auto flex items-center gap-3 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/90 px-3.5 py-1.5 font-mono text-[11px] text-[var(--text-secondary)] backdrop-blur-xl">
          <span>{graph?.stats.papers ?? 0} papers</span>
          <span className="text-[var(--text-muted)]">·</span>
          <span>{graph?.stats.edges ?? 0} links</span>
          <button
            type="button"
            onClick={onRefresh}
            className="ml-1 text-[var(--text-muted)] hover:text-orange-400 cursor-pointer"
            title="Refresh graph"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        onPointerDown={(e) => {
          const w = screenToWorld(e.clientX, e.clientY);
          const hit = hitTest(w.x, w.y);
          if (hit) {
            hit.pinned = true;
            dragRef.current = {
              mode: "node",
              node: hit,
              startX: e.clientX,
              startY: e.clientY,
              moved: false,
            };
          } else {
            dragRef.current = {
              mode: "pan",
              node: null,
              startX: e.clientX,
              startY: e.clientY,
              moved: false,
            };
          }
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (d.mode === "none") return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (Math.hypot(dx, dy) > 4) d.moved = true;
          if (d.mode === "node" && d.node) {
            const w = screenToWorld(e.clientX, e.clientY);
            d.node.x = w.x;
            d.node.y = w.y;
          } else if (d.mode === "pan") {
            camRef.current.x += dx;
            camRef.current.y += dy;
            d.startX = e.clientX;
            d.startY = e.clientY;
          }
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (d.mode === "node" && d.node) {
            d.node.pinned = false;
            if (!d.moved) setSelectedId(d.node.id);
          } else if (d.mode === "pan" && !d.moved) {
            setSelectedId(null);
          }
          dragRef.current = { mode: "none", node: null, startX: 0, startY: 0, moved: false };
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            /* ignore */
          }
        }}
        onWheel={(e) => {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.1 : 0.91;
          camRef.current.zoom = Math.max(0.35, Math.min(2.6, camRef.current.zoom * factor));
        }}
        className="h-full w-full cursor-grab active:cursor-grabbing"
      />

      {/* Focused Node Inspector Card */}
      {selectedNode && (
        <div className="absolute bottom-5 right-5 z-20 w-72 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 p-4 shadow-2xl backdrop-blur-xl">
          <div className="flex items-start justify-between gap-2">
            <div>
              <span className="font-mono text-[10px] uppercase tracking-wider text-orange-400">
                {selectedNode.type}
              </span>
              <h4 className="mt-0.5 text-sm font-semibold text-[var(--text-primary)]">
                {selectedNode.title || selectedNode.label}
              </h4>
            </div>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="rounded-md p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-3 flex gap-4 font-mono text-[11px] text-[var(--text-secondary)]">
            <span>{incomingCount} incoming</span>
            <span>{outgoingCount} outgoing</span>
          </div>

          {selectedNode.type === "paper" && (
            <button
              type="button"
              onClick={() => onOpenInReader(selectedNode.paper_id ?? selectedNode.label)}
              className="mt-3.5 flex w-full items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-[#4949fe] via-[#e11802] to-[#fe5f14] px-3 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 cursor-pointer"
            >
              <BookOpen className="h-3.5 w-3.5" /> Open in Reader
            </button>
          )}
        </div>
      )}
    </div>
  );
}