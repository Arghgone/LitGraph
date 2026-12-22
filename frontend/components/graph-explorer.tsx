"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Network, RefreshCw, RotateCcw, Sparkles } from "lucide-react";
import { getGraph, type GraphEdge, type GraphNode, type GraphResponse } from "@/lib/api";

interface GraphExplorerProps {
  refreshToken: number;
  onOpenPdf: (paperId: string) => void;
  onPrefillQuery: (query: string) => void;
}

interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

const NODE_COLORS: Record<string, string> = {
  paper: "#6366f1",
  dataset: "#10b981",
  method: "#8b5cf6",
  metric: "#f59e0b",
  acronym: "#94a3b8",
  citation: "#f43f5e",
};

function nodeColor(n: GraphNode): string {
  if (n.type === "paper") return NODE_COLORS.paper;
  if (n.type === "citation") return NODE_COLORS.citation;
  return NODE_COLORS[n.kind ?? "acronym"] ?? NODE_COLORS.acronym;
}

function nodeRadius(n: GraphNode): number {
  if (n.type === "paper") return 13;
  return 7 + Math.min(7, (n.paper_count ?? 1) * 1.4);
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

export function GraphExplorer({ refreshToken, onOpenPdf, onPrefillQuery }: GraphExplorerProps) {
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

  const [nodes, setNodes] = useState<SimNode[]>([]);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState(1);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{
    kind: "node" | "pan";
    nodeId?: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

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

  // Run lightweight deterministic force layout (~150 ticks)
  useEffect(() => {
    if (!visibleData.nodes.length) {
      setNodes([]);
      return;
    }

    const cx = 360;
    const cy = 270;
    const simNodes: SimNode[] = visibleData.nodes.map((n, i) => {
      const angle = (i / visibleData.nodes.length) * Math.PI * 2;
      const dist = n.type === "paper" ? 130 : 210;
      return {
        ...n,
        x: cx + Math.cos(angle) * dist,
        y: cy + Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
      };
    });

    const idxMap = new Map(simNodes.map((n, i) => [n.id, i]));
    const edges = visibleData.edges
      .map((e) => ({ a: idxMap.get(e.source), b: idxMap.get(e.target) }))
      .filter((e): e is { a: number; b: number } => e.a !== undefined && e.b !== undefined);

    for (let tick = 0; tick < 150; tick++) {
      // Repulsion
      for (let i = 0; i < simNodes.length; i++) {
        for (let j = i + 1; j < simNodes.length; j++) {
          const dx = simNodes[j].x - simNodes[i].x;
          const dy = simNodes[j].y - simNodes[i].y;
          const d2 = dx * dx + dy * dy + 16;
          const force = 2600 / d2;
          const dist = Math.sqrt(d2);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          simNodes[i].vx -= fx;
          simNodes[i].vy -= fy;
          simNodes[j].vx += fx;
          simNodes[j].vy += fy;
        }
      }

      // Spring attraction
      for (const e of edges) {
        const a = simNodes[e.a];
        const b = simNodes[e.b];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const rest = 105;
        const pull = (dist - rest) * 0.045;
        const fx = (dx / dist) * pull;
        const fy = (dy / dist) * pull;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      // Center gravity & damping
      for (const n of simNodes) {
        n.vx += (cx - n.x) * 0.012;
        n.vy += (cy - n.y) * 0.012;
        n.vx *= 0.82;
        n.vy *= 0.82;
        n.x += n.vx;
        n.y += n.vy;
      }
    }

    setNodes(simNodes);
  }, [visibleData]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;

  const connectedPapers = useMemo(() => {
    if (!selectedNode || !graph) return [];
    if (selectedNode.type === "paper") return [];
    const linked = new Set<string>();
    for (const e of graph.edges) {
      if (e.target === selectedNode.id && e.source.startsWith("paper::")) {
        linked.add(e.source.replace("paper::", ""));
      }
    }
    return Array.from(linked).sort();
  }, [selectedNode, graph]);

  const connectedConcepts = useMemo(() => {
    if (!selectedNode || !graph || selectedNode.type !== "paper") return [];
    const labels: string[] = [];
    for (const e of graph.edges) {
      if (e.source === selectedNode.id) {
        const target = graph.nodes.find((n) => n.id === e.target);
        if (target) labels.push(target.label);
      }
    }
    return labels.slice(0, 10);
  }, [selectedNode, graph]);

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "pan") {
      setPan({ x: drag.origX + (e.clientX - drag.startX), y: drag.origY + (e.clientY - drag.startY) });
    } else if (drag.nodeId) {
      const dx = (e.clientX - drag.startX) / zoom;
      const dy = (e.clientY - drag.startY) / zoom;
      setNodes((prev) =>
        prev.map((n) => (n.id === drag.nodeId ? { ...n, x: drag.origX + dx, y: drag.origY + dy } : n))
      );
    }
  };

  const handleSvgPointerUp = () => {
    dragRef.current = null;
  };

  const handleWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    setZoom((z) => Math.max(0.35, Math.min(3.0, Number((z * factor).toFixed(2)))));
  };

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
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-black/25 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {filterMeta.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilters((prev) => ({ ...prev, [f.key]: !prev[f.key] }))}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium ring-1 transition ${
                filters[f.key]
                  ? "bg-white/10 text-zinc-100 ring-white/20"
                  : "bg-transparent text-zinc-500 ring-white/5"
              }`}
            >
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: f.color }} />
              {f.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex overflow-hidden rounded-md ring-1 ring-white/10">
            <button
              onClick={() => setMinShared(2)}
              className={`px-2 py-1 text-[10px] font-mono ${
                minShared === 2 ? "bg-indigo-500/30 text-indigo-200" : "bg-black/30 text-zinc-400"
              }`}
            >
              2+
            </button>
            <button
              onClick={() => setMinShared(1)}
              className={`px-2 py-1 text-[10px] font-mono ${
                minShared === 1 ? "bg-indigo-500/30 text-indigo-200" : "bg-black/30 text-zinc-400"
              }`}
            >
              1+
            </button>
          </div>
          <button
            onClick={() => {
              setPan({ x: 0, y: 0 });
              setZoom(1);
            }}
            className="rounded-md bg-white/5 p-1 text-zinc-300 hover:bg-white/10"
            title="Reset view"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => void loadGraph()}
            className="rounded-md bg-white/5 p-1 text-zinc-300 hover:bg-white/10"
            title="Refresh graph"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Stats strip */}
      {graph && (
        <div className="flex items-center gap-3 border-b border-white/10 bg-[#0d111a]/80 px-3 py-1.5 text-[10px] font-mono text-zinc-400">
          <span>{graph.stats.papers} papers</span>
          <span>·</span>
          <span>{graph.stats.shared_concepts} concepts</span>
          <span>·</span>
          <span>{graph.stats.shared_citations} shared cites</span>
          <span>·</span>
          <span>{graph.stats.direct_citations} direct cites</span>
          <span className="ml-auto text-zinc-500">{graph.store}</span>
        </div>
      )}

      {/* Interactive SVG Canvas */}
      <div className="relative flex-1 overflow-hidden bg-[#07090e]">
        {error && (
          <div className="absolute left-3 right-3 top-3 z-10 rounded-lg border border-rose-400/30 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}
        {!loading && nodes.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center text-zinc-500">
            <Network className="mb-2 h-8 w-8 text-zinc-600" />
            <p className="text-xs">No shared graph nodes match the current filter.</p>
          </div>
        )}

        <svg
          ref={svgRef}
          className="h-full w-full cursor-grab active:cursor-grabbing"
          onPointerDown={(e) => {
            if ((e.target as Element).tagName === "svg") {
              setSelectedId(null);
              dragRef.current = {
                kind: "pan",
                startX: e.clientX,
                startY: e.clientY,
                origX: pan.x,
                origY: pan.y,
              };
            }
          }}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={handleSvgPointerUp}
          onPointerLeave={handleSvgPointerUp}
          onWheel={handleWheel}
        >
          <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
            {visibleData.edges.map((edge, idx) => {
              const a = nodeById.get(edge.source);
              const b = nodeById.get(edge.target);
              if (!a || !b) return null;
              const isHighlighted =
                selectedId !== null && (edge.source === selectedId || edge.target === selectedId);
              return (
                <line
                  key={`${edge.source}-${edge.target}-${idx}`}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  stroke={
                    edge.type === "CITES_PAPER"
                      ? "#f43f5e"
                      : isHighlighted
                      ? "#38bdf8"
                      : "rgba(255,255,255,0.12)"
                  }
                  strokeWidth={edge.type === "CITES_PAPER" ? 2.2 : isHighlighted ? 1.8 : 1}
                  strokeDasharray={edge.type === "CITES_REF" ? "4 3" : undefined}
                />
              );
            })}

            {nodes.map((node) => {
              const r = nodeRadius(node);
              const fill = nodeColor(node);
              const isSelected = node.id === selectedId;
              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  className="cursor-pointer"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSelectedId(node.id);
                    dragRef.current = {
                      kind: "node",
                      nodeId: node.id,
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: node.x,
                      origY: node.y,
                    };
                  }}
                >
                  <circle
                    r={r + (isSelected ? 4 : 0)}
                    fill={fill}
                    fillOpacity={isSelected ? 0.95 : 0.78}
                    stroke={isSelected ? "#ffffff" : "rgba(255,255,255,0.28)"}
                    strokeWidth={isSelected ? 2 : 1}
                  />
                  <text
                    y={r + 12}
                    textAnchor="middle"
                    className="pointer-events-none select-none fill-zinc-300 text-[9px] font-medium"
                  >
                    {node.label.length > 20 ? `${node.label.slice(0, 18)}…` : node.label}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      {/* Bottom Detail Bar */}
      {selectedNode && (
        <div className="border-t border-white/10 bg-[#11151f]/95 p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: nodeColor(selectedNode) }}
                />
                <span className="truncate text-xs font-semibold text-white">{selectedNode.label}</span>
                <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-mono uppercase text-zinc-300">
                  {selectedNode.kind ?? selectedNode.type}
                </span>
              </div>
              {selectedNode.title && selectedNode.title !== selectedNode.label && (
                <p className="mt-1 line-clamp-1 text-[11px] text-zinc-400">{selectedNode.title}</p>
              )}
              {connectedPapers.length > 0 && (
                <p className="mt-1 text-[11px] text-zinc-400">
                  Linked papers: <span className="font-mono text-zinc-200">{connectedPapers.join(", ")}</span>
                </p>
              )}
              {connectedConcepts.length > 0 && (
                <p className="mt-1 text-[11px] text-zinc-400">
                  Shared links: <span className="text-zinc-200">{connectedConcepts.join(", ")}</span>
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {selectedNode.type === "paper" ? (
                <>
                  <button
                    onClick={() => onOpenPdf(selectedNode.paper_id ?? selectedNode.label)}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-500/20 px-2.5 py-1.5 text-[11px] font-medium text-indigo-200 ring-1 ring-indigo-400/30 hover:bg-indigo-500/30"
                  >
                    <FileText className="h-3 w-3" />
                    Open PDF
                  </button>
                  <button
                    onClick={() =>
                      onPrefillQuery(
                        `Summarize the methodology, datasets, and key findings in ${selectedNode.paper_id ?? selectedNode.label}.`
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 ring-1 ring-white/10 hover:bg-white/10"
                  >
                    <Sparkles className="h-3 w-3" />
                    Ask
                  </button>
                </>
              ) : (
                <button
                  onClick={() => {
                    if (selectedNode.type === "citation") {
                      onPrefillQuery(
                        `Which uploaded papers cite ${selectedNode.label.replace(/[()]/g, "")} and how do they use it differently?`
                      );
                    } else if (connectedPapers.length >= 2) {
                      onPrefillQuery(
                        `Compare how ${connectedPapers.slice(0, 4).join(" and ")} use ${selectedNode.label}.`
                      );
                    } else {
                      onPrefillQuery(`Which uploaded papers use ${selectedNode.label} and how?`);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-cyan-500/20 px-2.5 py-1.5 text-[11px] font-medium text-cyan-200 ring-1 ring-cyan-400/30 hover:bg-cyan-500/30"
                >
                  <Sparkles className="h-3 w-3" />
                  Compare connected papers
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
