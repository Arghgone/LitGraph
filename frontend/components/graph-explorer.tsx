"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Network, RefreshCw, RotateCcw, Sparkles } from "lucide-react";
import { getGraph, type GraphEdge, type GraphNode, type GraphResponse } from "@/lib/api";

interface GraphExplorerProps {
  refreshToken: number;
  onOpenPdf: (paperId: string) => void;
  onPrefillQuery: (query: string) => void;
  activeSurvivors?: { paper_id: string; logit: number }[];
  onOpenInReader?: (paperId: string) => void;
}

interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  z: number;
  pinned?: boolean;
}

const NODE_COLORS: Record<string, string> = {
  paper: "#67e8f9",
  dataset: "#34d399",
  method: "#818cf8",
  metric: "#fbbf24",
  acronym: "#94a3b8",
  citation: "#f472b6",
};

function nodeColor(n: GraphNode): string {
  if (n.type === "paper") return NODE_COLORS.paper;
  if (n.type === "citation") return NODE_COLORS.citation;
  return NODE_COLORS[n.kind ?? "acronym"] ?? NODE_COLORS.acronym;
}

function baseRadius(n: GraphNode): number {
  if (n.type === "paper") return 13;
  return 6 + Math.min(7, (n.paper_count ?? 1) * 1.3);
}

function categoryKey(n: GraphNode): string {
  if (n.type === "paper") return "papers";
  if (n.type === "citation") return "citations";
  const k = (n.kind ?? "acronym").toLowerCase();
  if (k === "dataset") return "datasets";
  if (k === "method") return "methods";
  if (k === "metric") return "metrics";
  return "acronyms";
}

export function GraphExplorer({
  refreshToken,
  onOpenPdf,
  onPrefillQuery,
  activeSurvivors = [],
  onOpenInReader,
}: GraphExplorerProps) {
  const [minShared, setMinShared] = useState<1 | 2>(2);
  const [graph, setGraph] = useState<GraphResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [filters, setFilters] = useState<Record<string, boolean>>({
    papers: true,
    datasets: true,
    methods: true,
    metrics: true,
    acronyms: true,
    citations: true,
  });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const nodesRef = useRef<SimNode[]>([]);
  const viewRef = useRef({ x: 0, y: 0, zoom: 1 });
  const selectedRef = useRef<string | null>(null);
  const dragRef = useRef<{
    kind: "node" | "pan";
    node?: SimNode;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);

  const survivorSet = useMemo(() => {
    const s = new Set<string>();
    for (const item of activeSurvivors) {
      if (item.paper_id) s.add(item.paper_id.toLowerCase());
    }
    return s;
  }, [activeSurvivors]);

  const loadGraph = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getGraph(minShared);
      setGraph(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load knowledge graph.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadGraph();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minShared, refreshToken]);

  const visibleData = useMemo(() => {
    if (!graph) return { nodes: [] as GraphNode[], edges: [] as GraphEdge[] };
    const vNodes = graph.nodes.filter((n) => filters[categoryKey(n)]);
    const allowed = new Set(vNodes.map((n) => n.id));
    const vEdges = graph.edges.filter((e) => allowed.has(e.source) && allowed.has(e.target));
    return { nodes: vNodes, edges: vEdges };
  }, [graph, filters]);

  // Seed simulation nodes whenever visible data changes
  useEffect(() => {
    const prev = new Map(nodesRef.current.map((n) => [n.id, n]));
    nodesRef.current = visibleData.nodes.map((n, i) => {
      const old = prev.get(n.id);
      if (old) return { ...n, x: old.x, y: old.y, vx: old.vx, vy: old.vy, z: old.z, pinned: old.pinned };
      const angle = (i / Math.max(1, visibleData.nodes.length)) * Math.PI * 2;
      const dist = n.type === "paper" ? 130 : 220;
      return {
        ...n,
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
        z: 0.85,
      };
    });
  }, [visibleData]);

  // 144fps Force-Directed Depth Field Canvas2D
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let t = 0;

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
      const nodes = nodesRef.current;
      const edges = visibleData.edges;
      const selId = selectedRef.current;
      t += 0.016;

      // Build 1-hop neighborhood for z-depth focus
      const neighbors = new Set<string>();
      if (selId) {
        neighbors.add(selId);
        for (const e of edges) {
          if (e.source === selId) neighbors.add(e.target);
          else if (e.target === selId) neighbors.add(e.source);
        }
      }

      const byId = new Map(nodes.map((n) => [n.id, n]));

      // Velocity-Verlet / spring-repulsion simulation
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        if (!a.pinned) {
          a.vx += -a.x * 0.0022;
          a.vy += -a.y * 0.0022;
        }
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d2 = dx * dx + dy * dy + 24;
          const dist = Math.sqrt(d2);
          const f = 1900 / d2;
          const fx = (dx / dist) * f;
          const fy = (dy / dist) * f;
          if (!a.pinned) {
            a.vx -= fx;
            a.vy -= fy;
          }
          if (!b.pinned) {
            b.vx += fx;
            b.vy += fy;
          }
        }
      }

      for (const e of edges) {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const rest = e.type === "CITES_PAPER" ? 135 : 108;
        const pull = (dist - rest) * 0.009;
        const fx = (dx / dist) * pull;
        const fy = (dy / dist) * pull;
        if (!a.pinned) {
          a.vx += fx;
          a.vy += fy;
        }
        if (!b.pinned) {
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      for (const n of nodes) {
        if (!n.pinned) {
          n.vx *= 0.84;
          n.vy *= 0.84;
          n.x += n.vx;
          n.y += n.vy;
        }
        const targetZ = selId ? (neighbors.has(n.id) ? 1.0 : 0.25) : 0.85;
        n.z += (targetZ - n.z) * 0.1;
      }

      ctx.clearRect(0, 0, w, h);
      const { x: vx, y: vy, zoom } = viewRef.current;

      ctx.save();
      ctx.translate(w / 2 + vx, h / 2 + vy);
      ctx.scale(zoom, zoom);

      // Draw curved edges + directional CITES particle streams
      for (let ei = 0; ei < edges.length; ei++) {
        const e = edges[ei];
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        const isFocus = selId !== null && (e.source === selId || e.target === selId);
        const isCite = e.type === "CITES_PAPER";
        const alpha = selId ? (isFocus ? 0.72 : 0.08) : isCite ? 0.55 : 0.18;

        const mx = (a.x + b.x) / 2 - (b.y - a.y) * 0.12;
        const my = (a.y + b.y) / 2 + (b.x - a.x) * 0.12;

        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(mx, my, b.x, b.y);
        ctx.strokeStyle = isCite
          ? `rgba(244, 114, 182, ${alpha})`
          : isFocus
            ? `rgba(103, 232, 249, ${alpha})`
            : `rgba(255, 255, 255, ${alpha})`;
        ctx.lineWidth = isFocus ? 1.9 : isCite ? 1.5 : 0.9;
        ctx.stroke();

        // Directional particle stream for CITES edges (or focused edges)
        if (isCite || isFocus) {
          const speed = isFocus ? 0.65 : 0.32;
          const p = (t * speed + ei * 0.27) % 1;
          const inv = 1 - p;
          const px = inv * inv * a.x + 2 * inv * p * mx + p * p * b.x;
          const py = inv * inv * a.y + 2 * inv * p * my + p * p * b.y;
          ctx.beginPath();
          ctx.arc(px, py, isFocus ? 2.6 : 1.9, 0, Math.PI * 2);
          ctx.fillStyle = isCite ? "#f97316" : isFocus ? "#fef08a" : "#22d3ee";
          ctx.fill();
        }
      }

      // Draw nodes sorted back-to-front by z-depth
      const sorted = [...nodes].sort((a, b) => a.z - b.z);
      for (const n of sorted) {
        const zScale = 0.68 + n.z * 0.42;
        const r = baseRadius(n) * zScale;
        const col = nodeColor(n);
        const isSel = n.id === selId;
        const isSurvivor =
          n.type === "paper" &&
          survivorSet.has((n.paper_id ?? n.label).toLowerCase());

        ctx.globalAlpha = 0.22 + n.z * 0.78;

        // Live Retrieval Synergy orbital cyan halo
        if (isSurvivor) {
          const pulse = 1 + Math.sin(t * 3.5) * 0.14;
          ctx.beginPath();
          ctx.arc(n.x, n.y, (r + 7) * pulse, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(103, 232, 249, 0.78)";
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }

        // Specular halo
        if (isSel || n.z > 0.7) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + (isSel ? 5 : 2), 0, Math.PI * 2);
          ctx.fillStyle = isSel ? "rgba(103, 232, 249, 0.2)" : "rgba(255, 255, 255, 0.04)";
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.strokeStyle = isSel ? "#ffffff" : "rgba(255,255,255,0.35)";
        ctx.lineWidth = isSel ? 2 : 1;
        ctx.stroke();

        // Crisp label for focused or foreground nodes
        if (n.z > 0.55 || isSel || isSurvivor) {
          const label = n.label.length > 22 ? `${n.label.slice(0, 20)}…` : n.label;
          ctx.font = `${isSel ? "600 10px" : "500 9px"} ui-sans-serif, system-ui, sans-serif`;
          ctx.textAlign = "center";
          ctx.fillStyle = isSel ? "#ffffff" : "#e5e7eb";
          ctx.fillText(label, n.x, n.y + r + 12);
        }
      }

      ctx.globalAlpha = 1;
      ctx.restore();
      raf = window.requestAnimationFrame(draw);
    };

    raf = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [visibleData, survivorSet]);

  const screenToWorld = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const { x: vx, y: vy, zoom } = viewRef.current;
    return {
      x: (clientX - rect.left - rect.width / 2 - vx) / zoom,
      y: (clientY - rect.top - rect.height / 2 - vy) / zoom,
    };
  };

  const hitTest = (clientX: number, clientY: number): SimNode | null => {
    const pt = screenToWorld(clientX, clientY);
    for (let i = nodesRef.current.length - 1; i >= 0; i--) {
      const n = nodesRef.current[i];
      const r = baseRadius(n) + 6;
      if (Math.hypot(pt.x - n.x, pt.y - n.y) <= r) return n;
    }
    return null;
  };

  const selectedNode = selectedId
    ? nodesRef.current.find((n) => n.id === selectedId) ??
      graph?.nodes.find((n) => n.id === selectedId) ??
      null
    : null;

  const citeCounts = useMemo(() => {
    if (!selectedNode || !graph) return { incoming: 0, outgoing: 0 };
    let incoming = 0;
    let outgoing = 0;
    for (const e of graph.edges) {
      if (e.type !== "CITES_PAPER") continue;
      if (e.target === selectedNode.id) incoming += 1;
      if (e.source === selectedNode.id) outgoing += 1;
    }
    return { incoming, outgoing };
  }, [selectedNode, graph]);

  const filterMeta = [
    { key: "papers", label: "Papers", color: NODE_COLORS.paper },
    { key: "datasets", label: "Datasets", color: NODE_COLORS.dataset },
    { key: "methods", label: "Methods", color: NODE_COLORS.method },
    { key: "metrics", label: "Metrics", color: NODE_COLORS.metric },
    { key: "acronyms", label: "Acronyms", color: NODE_COLORS.acronym },
    { key: "citations", label: "Citations", color: NODE_COLORS.citation },
  ];

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-black/25 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {filterMeta.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilters((prev) => ({ ...prev, [f.key]: !prev[f.key] }))}
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-medium ring-1 transition ${
                filters[f.key]
                  ? "bg-white/[0.09] text-zinc-100 ring-white/20"
                  : "bg-transparent text-zinc-500 ring-white/[0.06]"
              }`}
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: f.color }} />
              {f.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex overflow-hidden rounded-full ring-1 ring-white/10">
            <button
              onClick={() => setMinShared(2)}
              className={`px-2.5 py-0.5 font-mono text-[10px] ${
                minShared === 2 ? "bg-cyan-400/20 text-cyan-200" : "bg-black/30 text-zinc-400"
              }`}
            >
              2+
            </button>
            <button
              onClick={() => setMinShared(1)}
              className={`px-2.5 py-0.5 font-mono text-[10px] ${
                minShared === 1 ? "bg-cyan-400/20 text-cyan-200" : "bg-black/30 text-zinc-400"
              }`}
            >
              1+
            </button>
          </div>
          <button
            onClick={() => {
              viewRef.current = { x: 0, y: 0, zoom: 1 };
              setSelectedId(null);
            }}
            className="rounded-full bg-white/[0.04] p-1 text-zinc-300 ring-1 ring-white/10 hover:bg-white/10"
            title="Reset view & depth focus"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => void loadGraph()}
            className="rounded-full bg-white/[0.04] p-1 text-zinc-300 ring-1 ring-white/10 hover:bg-white/10"
            title="Refresh graph"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Stats strip */}
      {graph && (
        <div className="flex items-center gap-3 border-b border-white/[0.06] bg-black/20 px-3 py-1 font-mono text-[10px] text-zinc-400">
          <span>{graph.stats.papers} papers</span>
          <span>·</span>
          <span>{graph.stats.shared_concepts} concepts</span>
          <span>·</span>
          <span>{graph.stats.direct_citations} direct cites</span>
          {activeSurvivors.length > 0 && (
            <span className="rounded-full bg-cyan-400/15 px-2 py-0.5 text-cyan-200">
              {activeSurvivors.length} active retrieval halos
            </span>
          )}
          <span className="ml-auto text-zinc-500">{graph.store}</span>
        </div>
      )}

      {/* Interactive Canvas2D Force-Directed Depth Field */}
      <div className="relative flex-1 overflow-hidden bg-[#050609]/60">
        {error && (
          <div className="absolute left-3 right-3 top-3 z-10 rounded-lg border border-rose-400/30 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}
        {!loading && visibleData.nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-zinc-500">
            <Network className="mb-2 h-8 w-8 text-zinc-600" />
            <p className="text-xs">No shared graph nodes match the current filter.</p>
          </div>
        )}

        <canvas
          ref={canvasRef}
          className="h-full w-full cursor-grab active:cursor-grabbing"
          onPointerDown={(e) => {
            const hit = hitTest(e.clientX, e.clientY);
            if (hit) {
              setSelectedId(hit.id);
              hit.pinned = true;
              dragRef.current = {
                kind: "node",
                node: hit,
                startX: e.clientX,
                startY: e.clientY,
                origX: hit.x,
                origY: hit.y,
              };
            } else {
              setSelectedId(null);
              dragRef.current = {
                kind: "pan",
                startX: e.clientX,
                startY: e.clientY,
                origX: viewRef.current.x,
                origY: viewRef.current.y,
              };
            }
          }}
          onPointerMove={(e) => {
            const d = dragRef.current;
            if (!d) return;
            if (d.kind === "pan") {
              viewRef.current.x = d.origX + (e.clientX - d.startX);
              viewRef.current.y = d.origY + (e.clientY - d.startY);
            } else if (d.node) {
              d.node.x = d.origX + (e.clientX - d.startX) / viewRef.current.zoom;
              d.node.y = d.origY + (e.clientY - d.startY) / viewRef.current.zoom;
            }
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
          onPointerLeave={() => {
            dragRef.current = null;
          }}
          onWheel={(e) => {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.1 : 0.9;
            viewRef.current.zoom = Math.max(0.35, Math.min(3.0, viewRef.current.zoom * factor));
          }}
        />

        {/* Floating glass node inspector card */}
        {selectedNode && (
          <div className="glass-surface absolute bottom-4 left-4 right-4 max-w-lg rounded-2xl p-3.5 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: nodeColor(selectedNode) }}
                  />
                  <span className="truncate font-semibold text-white">{selectedNode.label}</span>
                  <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[9px] uppercase text-zinc-300">
                    {selectedNode.kind ?? selectedNode.type}
                  </span>
                </div>
                {selectedNode.title && selectedNode.title !== selectedNode.label && (
                  <p className="mt-1 line-clamp-2 text-[11px] text-zinc-400">{selectedNode.title}</p>
                )}
                {selectedNode.type === "paper" && (
                  <p className="mt-1 font-mono text-[10px] text-zinc-400">
                    {citeCounts.incoming} incoming · {citeCounts.outgoing} outgoing direct cites
                  </p>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {selectedNode.type === "paper" ? (
                  <>
                    <button
                      onClick={() => {
                        const pid = selectedNode.paper_id ?? selectedNode.label;
                        if (onOpenInReader) onOpenInReader(pid);
                        else onOpenPdf(pid);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-cyan-400/20 px-2.5 py-1.5 text-[11px] font-medium text-cyan-200 ring-1 ring-cyan-300/35 hover:bg-cyan-400/30"
                    >
                      <FileText className="h-3 w-3" />
                      Open in Reader
                    </button>
                    <button
                      onClick={() =>
                        onPrefillQuery(
                          `Summarize the methodology and key findings in ${selectedNode.paper_id ?? selectedNode.label}.`
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-white/[0.06] px-2.5 py-1.5 text-[11px] text-zinc-200 ring-1 ring-white/10 hover:bg-white/10"
                    >
                      <Sparkles className="h-3 w-3" />
                      Ask
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() =>
                      onPrefillQuery(`Which uploaded papers use ${selectedNode.label} and how?`)
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-400/20 px-2.5 py-1.5 text-[11px] font-medium text-indigo-200 ring-1 ring-indigo-300/30 hover:bg-indigo-400/30"
                  >
                    <Sparkles className="h-3 w-3" />
                    Ask about node
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
