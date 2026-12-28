"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, FileText, Maximize2, Minimize2, RefreshCw, X } from "lucide-react";
import type { GraphNode, GraphResponse } from "@/lib/api";

export interface GraphExplorerProps {
  graph: GraphResponse | null;
  activeSurvivors?: { paper_id: string; logit: number }[];
  expanded?: boolean;
  onToggleExpand?: () => void;
  onClose?: () => void;
  onSwitchToPdf?: () => void;
  hasPdfTabs?: boolean;
  onRefresh: () => void;
  onOpenInReader: (paperId: string) => void;
}

interface SimNode {
  id: string;
  raw: GraphNode;
  baseX: number;
  baseY: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  phase: number;
  z: number;
  targetZ: number;
  radius: number;
  pinned?: boolean;
}

export function GraphExplorer({
  graph,
  activeSurvivors = [],
  expanded = false,
  onToggleExpand,
  onClose,
  onSwitchToPdf,
  hasPdfTabs = false,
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
  const survivorSetRef = useRef<Set<string>>(new Set());
  survivorSetRef.current = new Set(activeSurvivors.map((s) => s.paper_id.toLowerCase()));
  const assemblyStartRef = useRef<number>(0);
  const assemblyDoneRef = useRef<boolean>(false);
  const lastDataKeyRef = useRef<string>("");

  const nodesRef = useRef<SimNode[]>([]);
  const camRef = useRef({ x: 0, y: 0, zoom: 1 });
  const viewportRef = useRef({ w: 800, h: 600 });
  const requestDrawRef = useRef<() => void>(() => {});
  const reheatRef = useRef<(energy?: number) => void>(() => {});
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
      const padX = n.raw.type === "paper" ? 96 : 64;
      const padY = n.raw.type === "paper" ? 56 : 42;
      minX = Math.min(minX, n.x - padX);
      maxX = Math.max(maxX, n.x + padX);
      minY = Math.min(minY, n.y - padY);
      maxY = Math.max(maxY, n.y + padY);
    }
    const spanX = Math.max(160, maxX - minX);
    const spanY = Math.max(160, maxY - minY);
    const { w, h } = viewportRef.current;
    const zoom = Math.max(0.32, Math.min(1.45, Math.min((w * 0.80) / spanX, (h * 0.78) / spanY)));
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    camRef.current = { x: -cx * zoom, y: -cy * zoom, zoom };
    requestDrawRef.current();
  }, []);

  const dataKey = graph
    ? `${graph.nodes.map((n) => n.id).join(",")}|${graph.edges.map((e) => `${e.source}>${e.target}`).join(",")}`
    : "";

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !graph) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (lastDataKeyRef.current !== dataKey) {
      lastDataKeyRef.current = dataKey;
      assemblyStartRef.current = performance.now();
      assemblyDoneRef.current = false;
    } else if (assemblyStartRef.current === 0) {
      assemblyStartRef.current = performance.now();
    }

    // Initialize simulation nodes around golden spiral with generous spacing
    const simNodes: SimNode[] = graph.nodes.map((n, i) => {
      const angle = i * 2.39996;
      const r = 72 + Math.sqrt(i + 1) * 74;
      const x = Math.cos(angle) * r;
      const y = Math.sin(angle) * r;
      return {
        id: n.id,
        raw: n,
        baseX: x,
        baseY: y,
        x,
        y,
        vx: 0,
        vy: 0,
        phase: (i * 1.6180339) % (Math.PI * 2),
        z: n.type === "paper" ? 0.92 : 0.62,
        targetZ: n.type === "paper" ? 0.92 : 0.62,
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

    // Settle layout synchronously once (~180 damped iterations) for zero runtime oscillation
    for (let tick = 0; tick < 180; tick++) {
      const energy = Math.max(0.02, Math.pow(0.968, tick));
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i];
        a.vx -= a.baseX * 0.00075 * energy;
        a.vy -= a.baseY * 0.00075 * energy;
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j];
          let dx = b.baseX - a.baseX;
          let dy = b.baseY - a.baseY;
          const d2 = dx * dx + dy * dy + 36;
          const dist = Math.sqrt(d2);
          const rep = (3800 / d2) * energy;
          dx /= dist;
          dy /= dist;
          a.vx -= dx * rep;
          a.vy -= dy * rep;
          b.vx += dx * rep;
          b.vy += dy * rep;
          const minSep =
            a.raw.type === "paper" && b.raw.type === "paper"
              ? 128
              : a.raw.type === "paper" || b.raw.type === "paper"
                ? 76
                : 52;
          if (dist < minSep) {
            const push = (minSep - dist) * 0.028 * energy;
            a.vx -= dx * push;
            a.vy -= dy * push;
            b.vx += dx * push;
            b.vy += dy * push;
          }
        }
      }
      for (const e of edges) {
        const dx = e.b.baseX - e.a.baseX;
        const dy = e.b.baseY - e.a.baseY;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const targetLen = e.raw.type === "CITES_PAPER" ? 210 : 165;
        const force = (dist - targetLen) * 0.011 * energy;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        e.a.vx += fx;
        e.a.vy += fy;
        e.b.vx -= fx;
        e.b.vy -= fy;
      }
      for (const n of simNodes) {
        n.vx *= 0.8;
        n.vy *= 0.8;
        const spd = Math.hypot(n.vx, n.vy);
        if (spd > 14) {
          n.vx = (n.vx / spd) * 14;
          n.vy = (n.vy / spd) * 14;
        }
        n.baseX += n.vx;
        n.baseY += n.vy;
      }
    }
    for (const n of simNodes) {
      n.vx = 0;
      n.vy = 0;
      n.x = n.baseX;
      n.y = n.baseY;
    }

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
    let lastLayoutW = 0;
    let lastLayoutH = 0;

    const computeSettledLayout = (cssW: number, cssH: number) => {
      const spreadX = Math.max(110, cssW * 0.34);
      const spreadY = Math.max(110, cssH * 0.34);
      const nCount = Math.max(1, simNodes.length);
      for (let i = 0; i < simNodes.length; i++) {
        const ang = (i / nCount) * Math.PI * 2;
        simNodes[i].baseX = Math.cos(ang) * spreadX * (0.72 + (i % 3) * 0.14);
        simNodes[i].baseY = Math.sin(ang) * spreadY * (0.72 + ((i + 1) % 3) * 0.14);
        simNodes[i].vx = 0;
        simNodes[i].vy = 0;
      }
      for (let iter = 0; iter < 120; iter++) {
        for (let i = 0; i < simNodes.length; i++) {
          for (let j = i + 1; j < simNodes.length; j++) {
            const a = simNodes[i];
            const b = simNodes[j];
            const dx = b.baseX - a.baseX;
            const dy = b.baseY - a.baseY;
            const d2 = dx * dx + dy * dy + 1;
            const d = Math.sqrt(d2);
            const minD = Math.max(68, Math.min(130, Math.min(cssW, cssH) * 0.24));
            if (d < minD) {
              const push = ((minD - d) / d) * 0.22;
              a.baseX -= dx * push;
              a.baseY -= dy * push;
              b.baseX += dx * push;
              b.baseY += dy * push;
            }
          }
        }
        for (const e of edges) {
          const dx = e.b.baseX - e.a.baseX;
          const dy = e.b.baseY - e.a.baseY;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const targetD = Math.min(cssW, cssH) * 0.32;
          const pull = ((d - targetD) / d) * 0.04;
          e.a.baseX += dx * pull;
          e.a.baseY += dy * pull;
          e.b.baseX -= dx * pull;
          e.b.baseY -= dy * pull;
        }
        for (const sn of simNodes) {
          sn.baseX *= 0.96;
          sn.baseY *= 0.96;
          sn.x = sn.baseX;
          sn.y = sn.baseY;
        }
      }
      lastLayoutW = cssW;
      lastLayoutH = cssH;
    };

    const resize = () => {
      const host = canvas.parentElement ?? canvas;
      const r = host.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = Math.max(200, Math.round(r.width));
      const cssH = Math.max(200, Math.round(r.height));
      W = cssW;
      H = cssH;
      viewportRef.current = { w: cssW, h: cssH };
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (Math.abs(cssW - lastLayoutW) > 12 || Math.abs(cssH - lastLayoutH) > 12) {
        computeSettledLayout(cssW, cssH);
      }
    };
    resize();
    const ro = new ResizeObserver(() => {
      resize();
      fitGraphView();
      draw();
    });
    if (canvas.parentElement) ro.observe(canvas.parentElement);

    let raf = 0;
    let lastDraw = 0;
    let pageVisible = !document.hidden;
    const MIN_FRAME_MS = 1000 / 24;
    const ASSEMBLY_MS = 600;
    const maxDist = Math.max(
      1,
      ...simNodes.map((n) => Math.hypot(n.baseX, n.baseY))
    );
    const easeOutCubic = (x: number) => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);
    fitGraphView();

    const draw = (elapsedMs = ASSEMBLY_MS + 1000) => {
      const sel = selectedIdRef.current;
      const hov = hoveredIdRef.current;
      const isDark = document.documentElement.classList.contains("dark");
      const rawGlobalP = Math.max(0, Math.min(1, elapsedMs / ASSEMBLY_MS));
      const edgeP = easeOutCubic(Math.max(0, Math.min(1, (rawGlobalP - 0.2) / 0.8)));

      ctx.clearRect(0, 0, W, H);
      ctx.save();
      ctx.translate(W * 0.5 + camRef.current.x, H * 0.5 + camRef.current.y);
      ctx.scale(camRef.current.zoom, camRef.current.zoom);

      // Edges (smoothly extend from source to target during assembly)
      if (edgeP > 0.005) {
        ctx.globalAlpha = edgeP;
        for (let ei = 0; ei < edges.length; ei++) {
          const e = edges[ei];
          const focused = !sel || e.a.id === sel || e.b.id === sel;
          const isCite = e.raw.type === "CITES_PAPER" || e.raw.type === "CITES_REF";

          ctx.strokeStyle = isDark
            ? isCite
              ? focused
                ? "rgba(148, 156, 254, 0.44)"
                : "rgba(148, 156, 254, 0.09)"
              : focused
                ? "rgba(120, 130, 180, 0.28)"
                : "rgba(148, 163, 184, 0.06)"
            : isCite
              ? focused
                ? "rgba(73, 73, 254, 0.28)"
                : "rgba(73, 73, 254, 0.08)"
              : focused
                ? "rgba(55, 53, 88, 0.24)"
                : "rgba(55, 53, 88, 0.07)";
          ctx.lineWidth = focused ? (isCite ? 1.4 : 1) : 0.7;

          const ex = e.a.x + (e.b.x - e.a.x) * edgeP;
          const ey = e.a.y + (e.b.y - e.a.y) * edgeP;
          const mx = (e.a.x + ex) * 0.5 + (ey - e.a.y) * 0.08;
          const my = (e.a.y + ey) * 0.5 - (ex - e.a.x) * 0.08;
          ctx.beginPath();
          ctx.moveTo(e.a.x, e.a.y);
          ctx.quadraticCurveTo(mx, my, ex, ey);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }

      // Draw nodes back-to-front by z-depth
      const sorted = [...simNodes].sort((a, b) => a.z - b.z);
      for (const n of sorted) {
        const stagger = (Math.hypot(n.baseX, n.baseY) / maxDist) * 140;
        const np = easeOutCubic((elapsedMs - stagger) / Math.max(200, ASSEMBLY_MS - 140));
        if (np <= 0.01) continue;
        const assemblyScale = 0.25 + np * 0.75;
        const scale = (0.62 + n.z * 0.52) * assemblyScale;
        const r = n.radius * scale;
        const nodeAlpha = (0.2 + n.z * 0.8) * np;
        const isPaper = n.raw.type === "paper";
        const isHovered = n.id === hov;
        const isSurvivor =
          isPaper &&
          survivorSetRef.current.has((n.raw.paper_id ?? n.raw.label).toLowerCase());

        // Static soft luminous ring for active retrieval survivors (no pulse)
        if (isSurvivor) {
          ctx.strokeStyle = isDark ? "rgba(241, 240, 255, 0.72)" : "rgba(73, 73, 254, 0.72)";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 6.5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = isDark ? "rgba(148, 156, 254, 0.30)" : "rgba(73, 73, 254, 0.24)";
          ctx.lineWidth = 3.5;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 9.5, 0, Math.PI * 2);
          ctx.stroke();
        }

        const grad = ctx.createRadialGradient(n.x - r * 0.3, n.y - r * 0.3, r * 0.1, n.x, n.y, r);
        if (isPaper) {
          grad.addColorStop(0, "#cedffc");
          grad.addColorStop(0.35, "#6366f1");
          grad.addColorStop(0.72, "#4949fe");
          grad.addColorStop(1, isDark ? "#12102c" : "#2b2a8f");
        } else {
          grad.addColorStop(0, isDark ? "rgba(190, 200, 230, 0.8)" : "rgba(99, 102, 241, 0.65)");
          grad.addColorStop(0.6, isDark ? "rgba(100, 116, 155, 0.65)" : "rgba(79, 70, 229, 0.45)");
          grad.addColorStop(1, isDark ? "rgba(30, 34, 58, 0.75)" : "rgba(55, 53, 88, 0.55)");
        }

        ctx.globalAlpha = nodeAlpha;
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fill();

        if (n.id === sel || isHovered) {
          ctx.strokeStyle = isDark ? "#f1f0ff" : "#18172b";
          ctx.lineWidth = n.id === sel ? 2 : 1.4;
          ctx.stroke();
        }

        // Crisp ellipsized labels on paper nodes; non-paper labels shown only when hovered or selected
        if (isPaper || isHovered || n.id === sel) {
          const rawLabel = (n.raw.label || n.id).replace(/\.pdf$/i, "").trim();
          const maxChars = isHovered || n.id === sel ? 34 : 22;
          const short = rawLabel.length > maxChars ? `${rawLabel.slice(0, maxChars - 1)}…` : rawLabel;
          ctx.font = `${isPaper ? 500 : 400} ${isPaper ? 11 : 10}px Switzer, system-ui, sans-serif`;
          ctx.textAlign = "center";
          const tw = ctx.measureText(short).width;
          if (tw > 4) {
            ctx.fillStyle = isDark ? "rgba(8, 8, 22, 0.55)" : "rgba(248, 249, 255, 0.72)";
            ctx.fillRect(n.x - tw * 0.5 - 3, n.y + r + 4, tw + 6, 13);
          }
          ctx.fillStyle = isDark
            ? `rgba(232, 231, 255, ${(nodeAlpha * 0.94).toFixed(2)})`
            : `rgba(24, 23, 43, ${(nodeAlpha * 0.92).toFixed(2)})`;
          ctx.fillText(short, n.x, n.y + r + 14);
        }
        ctx.globalAlpha = 1;
      }

      ctx.restore();
    };

    const step = (now: number) => {
      raf = 0;
      if (!pageVisible) return;
      const elapsedMs = assemblyDoneRef.current
        ? ASSEMBLY_MS + 1000
        : now - assemblyStartRef.current;
      if (!assemblyDoneRef.current && elapsedMs >= ASSEMBLY_MS + 160) {
        assemblyDoneRef.current = true;
      }
      const assembling = !assemblyDoneRef.current;
      // Full 60 FPS during assembly, then calm 24 FPS zero-G float
      if (!assembling && lastDraw !== 0 && now - lastDraw < MIN_FRAME_MS) {
        raf = requestAnimationFrame(step);
        return;
      }
      lastDraw = now;

      const t = (now - assemblyStartRef.current) / 1000;
      const sel = selectedIdRef.current;
      const hov = hoveredIdRef.current;
      const neighbors = sel ? adj.get(sel) ?? new Set<string>() : null;

      // Assembly interpolation + calm zero-G drift around settled (baseX, baseY)
      for (const n of simNodes) {
        if (n.pinned) {
          n.x = n.baseX;
          n.y = n.baseY;
        } else {
          const stagger = (Math.hypot(n.baseX, n.baseY) / maxDist) * 140;
          const np = easeOutCubic((elapsedMs - stagger) / Math.max(200, ASSEMBLY_MS - 140));
          const floatX = Math.sin(t * 0.42 + n.phase) * 3.5 * np;
          const floatY = Math.cos(t * 0.35 + n.phase * 1.3) * 3.5 * np;
          n.x = n.baseX * np + floatX;
          n.y = n.baseY * np + floatY;
        }
        if (!sel) n.targetZ = n.raw.type === "paper" ? 0.92 : n.id === hov ? 0.95 : 0.62;
        else if (n.id === sel || n.id === hov) n.targetZ = 1.0;
        else if (neighbors?.has(n.id)) n.targetZ = 0.9;
        else n.targetZ = 0.24;
        n.z += (n.targetZ - n.z) * 0.14;
      }

      draw(elapsedMs);
      raf = requestAnimationFrame(step);
    };

    const scheduleStep = () => {
      if (pageVisible && !raf) raf = requestAnimationFrame(step);
    };

    const onVisibility = () => {
      pageVisible = !document.hidden;
      if (pageVisible) scheduleStep();
      else if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    requestDrawRef.current = () => {
      draw();
      scheduleStep();
    };
    reheatRef.current = () => {
      draw();
      scheduleStep();
    };

    scheduleStep();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      requestDrawRef.current = () => {};
      reheatRef.current = () => {};
    };
  }, [dataKey, fitGraphView]);

  useEffect(() => {
    requestDrawRef.current();
  }, [selectedId]);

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
      {/* Single compact top bar: stats left, [PDF] [Refresh] [Expand] [Close] right */}
      <div className="z-20 flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3">
        <div className="flex items-center gap-2 font-mono text-[11px] text-[var(--text-secondary)]">
          <span>{graph?.stats.papers ?? 0} papers</span>
          <span className="text-[var(--text-muted)]">·</span>
          <span>{graph?.stats.edges ?? 0} links</span>
        </div>
        <div className="flex items-center gap-0.5">
          {onSwitchToPdf && hasPdfTabs && (
            <button
              type="button"
              onClick={onSwitchToPdf}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title="Switch to PDF Reader"
            >
              <FileText className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            title="Refresh graph"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          {onToggleExpand && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title={expanded ? "Restore split pane" : "Expand graph"}
            >
              {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title="Close panel"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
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
            const prevHover = hoveredIdRef.current;
            hoveredIdRef.current = hit?.id ?? null;
            if (prevHover !== hoveredIdRef.current) {
              requestDrawRef.current();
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
            }
            return;
          }
          setHoveredInfo(null);
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (Math.hypot(dx, dy) > 4) d.moved = true;
          if (d.mode === "node" && d.node) {
            const w = screenToWorld(e.clientX, e.clientY);
            d.node.baseX = w.x;
            d.node.baseY = w.y;
            d.node.x = w.x;
            d.node.y = w.y;
            requestDrawRef.current();
          } else if (d.mode === "pan") {
            camRef.current.x += dx;
            camRef.current.y += dy;
            d.startX = e.clientX;
            d.startY = e.clientY;
            requestDrawRef.current();
          }
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (d.mode === "node" && d.node) {
            d.node.pinned = false;
            if (!d.moved) setSelectedId(d.node.id);
            else reheatRef.current(0.28);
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
          requestDrawRef.current();
        }}
        onPointerLeave={() => {
          if (hoveredIdRef.current !== null) {
            hoveredIdRef.current = null;
            requestDrawRef.current();
          }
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
          {hoveredInfo.node.type === "concept" && (() => {
            const match = graph?.raw.shared_concepts.find(
              (c) => c.name.toLowerCase() === (hoveredInfo.node.label || "").toLowerCase()
            );
            const aliases = (match?.aliases ?? []).filter(
              (a) => a && a.toLowerCase() !== (hoveredInfo.node.label || "").toLowerCase()
            );
            return aliases.length > 0 ? (
              <div className="mt-1 font-mono text-[10px] text-[#cedffc]/85">
                {aliases.join(", ")}
              </div>
            ) : null;
          })()}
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
              {selectedNode.type === "concept" && (() => {
                const match = graph?.raw.shared_concepts.find(
                  (c) => c.name.toLowerCase() === (selectedNode.label || "").toLowerCase()
                );
                const aliases = (match?.aliases ?? []).filter(
                  (a) => a && a.toLowerCase() !== (selectedNode.label || "").toLowerCase()
                );
                return aliases.length > 0 ? (
                  <p className="mt-1 font-mono text-[10px] text-[#949cfe]">
                    Aliases: {aliases.join(", ")}
                  </p>
                ) : null;
              })()}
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