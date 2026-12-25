"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, Maximize2, RefreshCw, X } from "lucide-react";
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
  const [hoveredInfo, setHoveredInfo] = useState<{
    node: GraphNode;
    x: number;
    y: number;
    deg: number;
  } | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const hoveredIdRef = useRef<string | null>(null);

  const nodesRef = useRef<SimNode[]>([]);
  const camRef = useRef({ x: 0, y: 0, zoom: 1 });
  const viewportRef = useRef({ w: 800, h: 600 });
  const dragRef = useRef<{
    mode: "none" | "pan" | "node";
    node: SimNode | null;
    startX: number;
    startY: number;
    moved: boolean;
  }>({ mode: "none", node: null, startX: 0, startY: 0, moved: false });

  const fitGraphView = useCallback(() => {
    const nodes = nodesRef.current;
    if (!nodes.length) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x - 60);
      maxX = Math.max(maxX, n.x + 60);
      minY = Math.min(minY, n.y - 40);
      maxY = Math.max(maxY, n.y + 40);
    }
    const spanX = Math.max(120, maxX - minX);
    const spanY = Math.max(120, maxY - minY);
    const { w, h } = viewportRef.current;
    const zoom = Math.max(0.35, Math.min(1.6, Math.min((w * 0.72) / spanX, (h * 0.72) / spanY)));
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    camRef.current = { x: -cx * zoom, y: -cy * zoom, zoom };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !graph) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const survivorSet = new Set(activeSurvivors.map((s) => s.paper_id.toLowerCase()));

    // Initialize simulation nodes around golden spiral with generous spacing
    const simNodes: SimNode[] = graph.nodes.map((n, i) => {
      const angle = i * 2.39996;
      const r = 72 + Math.sqrt(i + 1) * 74;
      return {
        id: n.id,
        raw: n,
        x: Math.cos(angle) * r,
        y: Math.sin(angle) * r,
        vx: 0,
        vy: 0,
        z: 0.72,
        targetZ: 0.72,
        radius: n.type === "paper" ? 13 : n.type === "concept" ? 6 : 5.5,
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
      viewportRef.current = { w: W, h: H };
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    let raf = 0;
    let tickCount = 0;
    let didAutoFit = false;
    const t0 = performance.now();

    const step = (now: number) => {
      const t = (now - t0) / 1000;
      tickCount += 1;
      const sel = selectedIdRef.current;
      const hov = hoveredIdRef.current;
      const neighbors = sel ? adj.get(sel) ?? new Set<string>() : null;

      // Force simulation (stronger repulsion + label-clearance collision)
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i];
        if (!a.pinned) {
          a.vx -= a.x * 0.00075;
          a.vy -= a.y * 0.00075;
        }
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          const d2 = dx * dx + dy * dy + 36;
          const dist = Math.sqrt(d2);
          const rep = 3800 / d2;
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
          // Label-clearance collision push
          const minSep =
            a.raw.type === "paper" && b.raw.type === "paper"
              ? 128
              : a.raw.type === "paper" || b.raw.type === "paper"
                ? 76
                : 52;
          if (dist < minSep) {
            const push = (minSep - dist) * 0.028;
            if (!a.pinned) {
              a.vx -= dx * push;
              a.vy -= dy * push;
            }
            if (!b.pinned) {
              b.vx += dx * push;
              b.vy += dy * push;
            }
          }
        }
      }

      for (const e of edges) {
        const dx = e.b.x - e.a.x;
        const dy = e.b.y - e.a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const targetLen = e.raw.type === "CITES_PAPER" ? 210 : 165;
        const force = (dist - targetLen) * 0.011;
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
          n.vx *= 0.85;
          n.vy *= 0.85;
          n.x += n.vx;
          n.y += n.vy;
        }
        if (!sel) n.targetZ = n.raw.type === "paper" ? 0.92 : n.id === hov ? 0.95 : 0.62;
        else if (n.id === sel || n.id === hov) n.targetZ = 1.0;
        else if (neighbors?.has(n.id)) n.targetZ = 0.9;
        else n.targetZ = 0.24;
        n.z += (n.targetZ - n.z) * 0.12;
      }

      if (!didAutoFit && tickCount === 75) {
        didAutoFit = true;
        fitGraphView();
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
            ? "rgba(148, 156, 254, 0.44)"
            : "rgba(148, 156, 254, 0.09)"
          : focused
            ? "rgba(120, 130, 180, 0.28)"
            : "rgba(148, 163, 184, 0.06)";
        ctx.lineWidth = focused ? (isCite ? 1.4 : 1) : 0.7;

        const mx = (e.a.x + e.b.x) * 0.5 + (e.b.y - e.a.y) * 0.08;
        const my = (e.a.y + e.b.y) * 0.5 - (e.b.x - e.a.x) * 0.08;
        ctx.beginPath();
        ctx.moveTo(e.a.x, e.a.y);
        ctx.quadraticCurveTo(mx, my, e.b.x, e.b.y);
        ctx.stroke();

        // Flowing luminous indigo directional particle along CITES edges
        if (isCite && focused) {
          const speed = sel ? 0.58 : 0.32;
          const u = (t * speed + ei * 0.23) % 1;
          const inv = 1 - u;
          const px = inv * inv * e.a.x + 2 * inv * u * mx + u * u * e.b.x;
          const py = inv * inv * e.a.y + 2 * inv * u * my + u * u * e.b.y;
          ctx.fillStyle = u > 0.65 ? "#f1f0ff" : u > 0.32 ? "#cedffc" : "#949cfe";
          ctx.beginPath();
          ctx.arc(px, py, 2.2, 0, Math.PI * 2);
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
        const isHovered = n.id === hov;
        const isSurvivor =
          isPaper &&
          survivorSet.has((n.raw.paper_id ?? n.raw.label).toLowerCase());

        // Live retrieval survivor pulsing orbital halo
        if (isSurvivor) {
          const pulseR = r + 7 + Math.sin(t * 4) * 2.5;
          ctx.strokeStyle = "rgba(241, 240, 255, 0.78)";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(n.x, n.y, pulseR, 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = "rgba(148, 156, 254, 0.42)";
          ctx.lineWidth = 3.2;
          ctx.beginPath();
          ctx.arc(n.x, n.y, pulseR + 3, 0, Math.PI * 2);
          ctx.stroke();
        }

        const grad = ctx.createRadialGradient(n.x - r * 0.3, n.y - r * 0.3, r * 0.1, n.x, n.y, r);
        if (isPaper) {
          grad.addColorStop(0, "#cedffc");
          grad.addColorStop(0.35, "#6366f1");
          grad.addColorStop(0.72, "#4949fe");
          grad.addColorStop(1, "#12102c");
        } else {
          grad.addColorStop(0, "rgba(190, 200, 230, 0.8)");
          grad.addColorStop(0.6, "rgba(100, 116, 155, 0.65)");
          grad.addColorStop(1, "rgba(30, 34, 58, 0.75)");
        }

        ctx.globalAlpha = alpha;
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fill();

        if (n.id === sel || isHovered) {
          ctx.strokeStyle = "#f1f0ff";
          ctx.lineWidth = n.id === sel ? 2 : 1.4;
          ctx.stroke();
        }

        // Crisp labels on paper nodes; non-paper labels shown only when hovered or selected
        if (isPaper || isHovered || n.id === sel) {
          const label = (n.raw.label || n.id).replace(/\.pdf$/i, "");
          const short = label.length > 26 ? `${label.slice(0, 24)}…` : label;
          ctx.font = `${isPaper ? 500 : 400} ${isPaper ? 11 : 10}px Inter, system-ui, sans-serif`;
          ctx.fillStyle = `rgba(241, 240, 255, ${(alpha * 0.94).toFixed(2)})`;
          ctx.textAlign = "center";
          ctx.fillText(short, n.x, n.y + r + 14);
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
            onClick={fitGraphView}
            className="text-[var(--text-muted)] hover:text-[#cedffc] cursor-pointer"
            title="Fit view"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="text-[var(--text-muted)] hover:text-[#cedffc] cursor-pointer"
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
          if (d.mode === "none") {
            const w = screenToWorld(e.clientX, e.clientY);
            const hit = hitTest(w.x, w.y);
            hoveredIdRef.current = hit?.id ?? null;
            if (hit && graph) {
              const rect = e.currentTarget.getBoundingClientRect();
              const deg = graph.edges.filter(
                (edge) => edge.source === hit.id || edge.target === hit.id
              ).length;
              setHoveredInfo({
                node: hit.raw,
                x: e.clientX - rect.left,
                y: e.clientY - rect.top,
                deg,
              });
            } else {
              setHoveredInfo(null);
            }
            return;
          }
          setHoveredInfo(null);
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
        onPointerLeave={() => {
          hoveredIdRef.current = null;
          setHoveredInfo(null);
        }}
        className="h-full w-full cursor-grab active:cursor-grabbing"
      />

      {/* Frosted dark-glass hover tooltip */}
      {hoveredInfo && (
        <div
          style={{
            left: Math.min(hoveredInfo.x + 14, Math.max(12, viewportRef.current.w - 250)),
            top: Math.max(12, hoveredInfo.y - 10),
          }}
          className="pointer-events-none absolute z-30 max-w-[240px] rounded-xl border border-[#949cfe]/30 bg-[#0b0a1b]/92 px-3 py-2 shadow-2xl backdrop-blur-xl"
        >
          <div className="font-mono text-[10px] uppercase tracking-wider text-[#949cfe]">
            {hoveredInfo.node.type} · {hoveredInfo.deg} links
          </div>
          <div className="mt-0.5 text-xs font-medium leading-snug text-[#f1f0ff]">
            {hoveredInfo.node.title || hoveredInfo.node.label}
          </div>
          {hoveredInfo.node.type === "paper" && (
            <div className="mt-1 font-mono text-[10px] text-[var(--text-muted)]">
              Click to open in PDF Reader
            </div>
          )}
        </div>
      )}

      {/* Focused Node Inspector Card */}
      {selectedNode && (
        <div className="absolute bottom-5 right-5 z-20 w-72 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 p-4 shadow-2xl backdrop-blur-xl">
          <div className="flex items-start justify-between gap-2">
            <div>
              <span className="font-mono text-[10px] uppercase tracking-wider text-[#949cfe]">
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
              className="mt-3.5 flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#f1f0ff] px-3 py-2 text-xs font-medium text-[#050410] transition-colors hover:bg-white cursor-pointer"
            >
              <BookOpen className="h-3.5 w-3.5" /> Open in Reader
            </button>
          )}
        </div>
      )}
    </div>
  );
}