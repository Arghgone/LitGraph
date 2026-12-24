"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Command,
  MessageSquare,
  Network,
  PanelRight,
  SlidersHorizontal,
  Upload,
} from "lucide-react";

import {
  createWorkspace,
  deletePaper,
  exportBibtex,
  exportMatrix,
  getCorpus,
  getGraph,
  getHealth,
  getStatus,
  listWorkspaces,
  locatePdfSnippet,
  startLlm,
  stopLlm,
  streamChat,
  streamIngest,
  switchWorkspace,
  syncCache,
  type ChatTelemetryEvent,
  type CorpusItem,
  type GraphResponse,
  type IngestTypedEvent,
  type StatusResponse,
  type WorkspaceInfo,
} from "@/lib/api";
import type {
  ActivePdfTarget,
  ChatMessage,
  HoveredCitation,
  IngestTelemetryState,
  QueryTelemetryState,
} from "@/lib/ui-types";

import { OnyxLitgraphPreloader } from "@/components/onyx-litgraph-preloader";
import { ThermalOrb } from "@/components/thermal-orb";
import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler";
import { LitgraphSidebar } from "@/components/sidebar";
import { ChatPanel } from "@/components/chat-panel";
import { PdfInspector } from "@/components/pdf-inspector";
import { GraphExplorer } from "@/components/graph-explorer";
import { CitationTether } from "@/components/citation-tether";
import { CommandPalette } from "@/components/command-palette";
import { EngineeringDrawer } from "@/components/engineering-drawer";
import { BalloonArcheryIngest } from "@/components/balloon-archery-ingest";

const EMPTY_INGEST: IngestTelemetryState = {
  active: false,
  phase: "idle",
  startedAt: null,
  elapsedSec: null,
  files: [],
  papers: {},
  lines: [],
  mode: "local",
  deepScientific: false,
};

export default function LitgraphWorkbench() {
  const [bootProgress, setBootProgress] = useState(0.2);
  const [replayBoot, setReplayBoot] = useState(false);

  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState("default");
  const [corpus, setCorpus] = useState<CorpusItem[]>([]);
  const [graph, setGraph] = useState<GraphResponse | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarPinned, setSidebarPinned] = useState(false);
  const [balloonStageActive, setBalloonStageActive] = useState(false);
  const [viewMode, setViewMode] = useState<"workbench" | "graph">("workbench");
  const [pdfOpen, setPdfOpen] = useState(false);
  const [pdfTarget, setPdfTarget] = useState<ActivePdfTarget | null>(null);
  const [hoveredCitation, setHoveredCitation] = useState<HoveredCitation | null>(null);

  const [deepScientific, setDeepScientific] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [windowDragOver, setWindowDragOver] = useState(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [queryTelemetry, setQueryTelemetry] = useState<QueryTelemetryState>({});
  const [ingestTelemetry, setIngestTelemetry] = useState<IngestTelemetryState>(EMPTY_INGEST);
  const [composerDocked, setComposerDocked] = useState(true);

  const chatAbortRef = useRef<AbortController | null>(null);
  const ingestAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);

  const refreshAll = useCallback(async () => {
    try {
      const [st, corp, wsRes] = await Promise.all([
        getStatus(),
        getCorpus(),
        listWorkspaces().catch(() => null),
      ]);
      setStatus(st);
      setStatusLoaded(true);
      setCorpus(corp.papers ?? []);
      if (wsRes) {
        setWorkspaces(wsRes.workspaces ?? []);
        setActiveWorkspace(wsRes.active || "default");
      }
      setBootProgress(1);
    } catch {
      setStatusLoaded(true);
    }
  }, []);

  const refreshGraph = useCallback(async () => {
    try {
      const g = await getGraph(2);
      setGraph(g);
    } catch {
      /* ignore */
    }
  }, []);

  // Initial boot + quiet background status heartbeat
  useEffect(() => {
    getHealth()
      .then(() => setBootProgress(0.6))
      .catch(() => {});
    refreshAll();
    refreshGraph();

    const iv = setInterval(() => {
      getStatus()
        .then((st) => {
          setStatus(st);
          setStatusLoaded(true);
        })
        .catch(() => {});
    }, 5000);
    return () => clearInterval(iv);
  }, [refreshAll, refreshGraph]);

  // Global keyboard shortcuts: Ctrl+K (Palette) & Ctrl+Shift+D (Engineering Drawer)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setDrawerOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Ingest Handler (shared by window drag-drop and sidebar FileUpload)
  const runIngest = useCallback(
    async (files: File[], opts: { force: boolean; deepScientific: boolean }) => {
      const pdfs = files.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
      if (!pdfs.length) return;

      ingestAbortRef.current?.abort();
      const ctrl = new AbortController();
      ingestAbortRef.current = ctrl;

      const formData = new FormData();
      pdfs.forEach((f) => formData.append("files", f));

      setIngestTelemetry({
        active: true,
        phase: "preflight",
        startedAt: Date.now(),
        elapsedSec: null,
        files: pdfs.map((f) => ({ name: f.name, size: f.size })),
        papers: {},
        lines: [],
        mode: opts.deepScientific ? "hybrid" : "local",
        deepScientific: opts.deepScientific,
      });

      try {
        await streamIngest(
          formData,
          {
            onLine: (line) => {
              setIngestTelemetry((prev) => ({
                ...prev,
                lines: [...prev.lines.slice(-80), line],
              }));
            },
            onEvent: (ev: IngestTypedEvent) => {
              if (ev.type === "phase") {
                setIngestTelemetry((prev) => ({ ...prev, phase: ev.phase }));
              } else if (ev.type === "paper_progress") {
                setIngestTelemetry((prev) => ({
                  ...prev,
                  papers: {
                    ...prev.papers,
                    [ev.paper_id]: {
                      paper_id: ev.paper_id,
                      phase: ev.phase,
                      completed: ev.completed,
                      total: ev.total,
                      stats: ev.stats,
                    },
                  },
                }));
              }
            },
            onDone: (done) => {
              setCorpus(done.corpus ?? []);
              setIngestTelemetry((prev) => ({
                ...prev,
                active: false,
                phase: "complete",
                elapsedSec: done.elapsed_s,
              }));
              refreshAll();
              refreshGraph();
            },
            onError: (err) => {
              setIngestTelemetry((prev) => ({
                ...prev,
                active: false,
                phase: "complete",
                lines: [...prev.lines, `[error] ${err}`],
              }));
            },
          },
          ctrl.signal,
          { force: opts.force, deep_scientific: opts.deepScientific }
        );
      } catch (err) {
        setIngestTelemetry((prev) => ({
          ...prev,
          active: false,
          phase: "complete",
          lines: [...prev.lines, `[error] ${String(err)}`],
        }));
      }
    },
    [refreshAll, refreshGraph]
  );

  // Clean full-window PDF drag-and-drop with failsafe clear
  useEffect(() => {
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setWindowDragOver(false);
    };
    const onDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      dragDepthRef.current++;
      setWindowDragOver(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
    };
    const onDragLeave = () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setWindowDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      clearDrag();
      const dropped = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
        f.name.toLowerCase().endsWith(".pdf")
      );
      if (dropped.length > 0) {
        runIngest(dropped, { force: false, deepScientific });
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearDrag();
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("blur", clearDrag);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("blur", clearDrag);
      window.removeEventListener("keydown", onKey);
    };
  }, [runIngest, deepScientific]);

  // Chat Send Handler
  const handleSend = useCallback(
    async (query: string) => {
      chatAbortRef.current?.abort();
      const ctrl = new AbortController();
      chatAbortRef.current = ctrl;

      const userId = `u-${Date.now()}`;
      const asstId = `a-${Date.now() + 1}`;
      const history = messages
        .filter((m) => !m.isStreaming && m.content.trim())
        .slice(-8)
        .map((m) => ({ role: m.role, content: m.content }));

      setMessages((prev) => [
        ...prev,
        { id: userId, role: "user", content: query, createdAt: Date.now(), dockedFromComposer: true },
        { id: asstId, role: "assistant", content: "", createdAt: Date.now(), isStreaming: true, telemetry: {} },
      ]);
      setQueryTelemetry({});
      setIsStreaming(true);

      const applyTelemetry = (ev: ChatTelemetryEvent) => {
        setQueryTelemetry((prev) => {
          const next: QueryTelemetryState = { ...prev };
          if (ev.type === "query_route") next.route = ev;
          else if (ev.type === "retrieval_candidates") next.recall = ev;
          else if (ev.type === "rerank_survivors") next.rerank = ev;
          else if (ev.type === "low_confidence") next.lowConfidence = ev;
          else if (ev.type === "abstain") next.abstain = ev;
          return next;
        });
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== asstId) return m;
            const t: QueryTelemetryState = { ...(m.telemetry ?? {}) };
            if (ev.type === "query_route") t.route = ev;
            else if (ev.type === "retrieval_candidates") t.recall = ev;
            else if (ev.type === "rerank_survivors") t.rerank = ev;
            else if (ev.type === "low_confidence") t.lowConfidence = ev;
            else if (ev.type === "abstain") t.abstain = ev;
            return { ...m, telemetry: t };
          })
        );
      };

      try {
        await streamChat(
          {
            query,
            history,
            top_k: status?.defaults.top_k,
            max_context_chars: status?.defaults.max_context_chars,
            rerank: status?.defaults.reranker_enabled,
            decompose: status?.defaults.decompose_enabled,
            disable_thinking: status?.defaults.disable_thinking,
          },
          {
            onTelemetry: applyTelemetry,
            onMeta: (meta) => {
              setMessages((prev) =>
                prev.map((m) => (m.id === asstId ? { ...m, records: meta.records } : m))
              );
            },
            onToken: (tok) => {
              setMessages((prev) =>
                prev.map((m) => (m.id === asstId ? { ...m, content: m.content + tok } : m))
              );
            },
            onDone: (done) => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === asstId
                    ? { ...m, isStreaming: false, elapsedMs: done.elapsed_ms }
                    : m
                )
              );
            },
            onError: (err) => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === asstId
                    ? { ...m, isStreaming: false, content: m.content || `Error: ${err}` }
                    : m
                )
              );
            },
          },
          ctrl.signal
        );
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === asstId
                ? { ...m, isStreaming: false, content: m.content || `Error: ${String(err)}` }
                : m
            )
          );
        }
      } finally {
        setIsStreaming(false);
        setMessages((prev) =>
          prev.map((m) => (m.id === asstId ? { ...m, isStreaming: false } : m))
        );
      }
    },
    [messages, status]
  );

  // Citation Jump -> Locate exact sub-bboxes + Open PDF Pane
  const handleCitationClick = useCallback(
    async (paperId: string, page: number, quote?: string) => {
      setViewMode("workbench");
      setPdfOpen(true);
      setPdfTarget({ paperId, page, snippet: quote });

      // Look for matching evidence record for stronger fallback bbox
      const latestRecords = [...messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.records?.length)?.records;
      const rec = latestRecords?.find(
        (r) => r.paper_id.toLowerCase() === paperId.toLowerCase() && r.page_no === page
      );

      try {
        const loc = await locatePdfSnippet(
          paperId,
          page,
          rec?.text ?? quote ?? "",
          rec?.bbox ?? null,
          { quote: quote ?? undefined }
        );
        setPdfTarget({
          paperId,
          page: loc.page_no || page,
          bbox: loc.bbox,
          subBboxesNorm: loc.sub_bboxes_norm,
          matchedText: loc.matched_text,
          matchScore: loc.match_score,
          snippet: quote,
        });
      } catch {
        /* PDF still opens on target page */
      }
    },
    [messages]
  );

  // Workspace & Export Helpers
  const handleSwitchWorkspace = async (id: string) => {
    try {
      await switchWorkspace(id);
      setMessages([]);
      setPdfTarget(null);
      setPdfOpen(false);
      await refreshAll();
      await refreshGraph();
    } catch {
      /* ignore */
    }
  };

  const handleCreateWorkspace = async (name: string) => {
    try {
      await createWorkspace(name, "", true);
      setMessages([]);
      setPdfTarget(null);
      setPdfOpen(false);
      await refreshAll();
      await refreshGraph();
    } catch {
      /* ignore */
    }
  };

  const downloadText = (filename: string, text: string, mime: string) => {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportMatrix = async (fmt: "markdown" | "csv") => {
    try {
      const res = await exportMatrix({ format: fmt });
      const body = typeof res.content === "string" ? res.content : JSON.stringify(res.content, null, 2);
      downloadText(
        `litgraph-matrix.${fmt === "csv" ? "csv" : "md"}`,
        body,
        fmt === "csv" ? "text/csv;charset=utf-8" : "text/markdown;charset=utf-8"
      );
    } catch {
      /* ignore */
    }
  };

  const handleExportBibtex = async () => {
    try {
      const bib = await exportBibtex();
      downloadText("litgraph-corpus.bib", bib, "application/x-bibtex;charset=utf-8");
    } catch {
      /* ignore */
    }
  };

  const handleToggleLlm = async () => {
    try {
      if (status?.llm_online) await stopLlm();
      else await startLlm();
      await refreshAll();
    } catch {
      /* ignore */
    }
  };

  const activeWsName =
    workspaces.find((w) => w.id === activeWorkspace)?.name ?? activeWorkspace;

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden thermal-canvas">
      {/* Fast Onyx 3D Glyph Preloader (fixed z-[9999]) */}
      <OnyxLitgraphPreloader
        progress={bootProgress}
        forceOpen={replayBoot}
        onComplete={() => setReplayBoot(false)}
      />

      {/* Minimal Floating Top Bar */}
      <header className="z-30 flex h-12 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 backdrop-blur-xl">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <ThermalOrb size={22} active={isStreaming || ingestTelemetry.active} />
            <span className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              LitGraph
            </span>
          </div>
          <span className="hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] sm:inline-block">
            {activeWsName}
          </span>
        </div>

        {/* Center Segmented Switch: Workbench / Graph */}
        <div className="flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5">
          <button
            type="button"
            onClick={() => setViewMode("workbench")}
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
              viewMode === "workbench"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" /> Workbench
          </button>
          <button
            type="button"
            onClick={() => {
              setViewMode("graph");
              refreshGraph();
            }}
            className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
              viewMode === "graph"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Network className="h-3.5 w-3.5" /> Graph
          </button>
        </div>

        {/* Right Utility Actions */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="hidden items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 font-mono text-[10px] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] md:flex cursor-pointer"
          >
            <Command className="h-3 w-3" /> Ctrl K
          </button>

          <button
            type="button"
            onClick={() => setPdfOpen((v) => !v)}
            title="Toggle PDF reader pane"
            className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors cursor-pointer ${
              pdfOpen
                ? "border-orange-500/45 bg-orange-500/12 text-orange-300"
                : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setDrawerOpen((v) => !v)}
            title="Engineering Inspector (Ctrl+Shift+D)"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] cursor-pointer"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>

          <AnimatedThemeToggler
            duration={420}
            variant="circle"
            className="flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          />
        </div>
      </header>

      {/* Main 3-Surface Spatial Workbench */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <LitgraphSidebar
          open={sidebarOpen}
          setOpen={setSidebarOpen}
          pinned={sidebarPinned}
          setPinned={setSidebarPinned}
          corpus={corpus}
          workspaces={workspaces}
          activeWorkspace={activeWorkspace}
          activePaperId={pdfTarget?.paperId ?? null}
          status={status}
          deepScientific={deepScientific}
          setDeepScientific={setDeepScientific}
          ingestActive={ingestTelemetry.active}
          onSelectFilesForIngest={runIngest}
          onOpenPaper={(pid) => {
            setViewMode("workbench");
            setPdfTarget({ paperId: pid, page: 1 });
            setPdfOpen(true);
          }}
          onDeletePaper={async (pid) => {
            try {
              await deletePaper(pid);
              if (pdfTarget?.paperId === pid) setPdfTarget(null);
              await refreshAll();
              await refreshGraph();
            } catch {
              /* ignore */
            }
          }}
          onNewChat={() => setMessages([])}
          onSwitchWorkspace={handleSwitchWorkspace}
          onCreateWorkspace={handleCreateWorkspace}
          onSyncCache={async () => {
            await syncCache().catch(() => {});
            await refreshAll();
          }}
          onToggleLlm={handleToggleLlm}
        />

        <main className="relative flex min-w-0 flex-1 overflow-hidden">
          {viewMode === "workbench" ? (
            <>
              <ChatPanel
                messages={messages}
                isStreaming={isStreaming}
                corpusCount={corpus.length}
                composerDocked={composerDocked}
                hideEmptyState={balloonStageActive || ingestTelemetry.active}
                llmActive={Boolean(status?.llm_online)}
                onSend={handleSend}
                onStop={() => chatAbortRef.current?.abort()}
                onCitationClick={handleCitationClick}
                onCitationHover={(paperId, page, rect) =>
                  setHoveredCitation({ paperId, page, rect })
                }
                onCitationLeave={() => setHoveredCitation(null)}
              />

              <AnimatePresence initial={false}>
                {pdfOpen && (
                  <motion.div
                    initial={{ width: 0, opacity: 0 }}
                    animate={{ width: "44%", opacity: 1 }}
                    exit={{ width: 0, opacity: 0 }}
                    transition={{ type: "spring", stiffness: 320, damping: 32 }}
                    className="h-full min-w-[340px] max-w-[720px] shrink-0 overflow-hidden"
                  >
                    <PdfInspector
                      target={pdfTarget}
                      hoveredCitation={hoveredCitation}
                      onPageChange={(pg) =>
                        setPdfTarget((prev) =>
                          prev ? { ...prev, page: pg, subBboxesNorm: undefined, bbox: undefined } : prev
                        )
                      }
                      onClose={() => setPdfOpen(false)}
                    />
                  </motion.div>
                )}
              </AnimatePresence>
            </>
          ) : (
            <GraphExplorer
              graph={graph}
              activeSurvivors={queryTelemetry.rerank?.survivors ?? []}
              onRefresh={refreshGraph}
              onOpenInReader={(pid) => {
                setViewMode("workbench");
                setPdfTarget({ paperId: pid, page: 1 });
                setPdfOpen(true);
              }}
            />
          )}
        </main>
      </div>

      {/* Full-Window Thermal Drag-and-Drop Overlay */}
      <AnimatePresence>
        {windowDragOver && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="pointer-events-none fixed inset-0 z-[100] flex items-center justify-center bg-black/65 backdrop-blur-md"
          >
            <div className="thermal-border-beam rounded-3xl">
              <div className="flex flex-col items-center gap-3 rounded-3xl bg-[var(--bg-elevated)]/95 px-12 py-10 text-center">
                <Upload className="h-9 w-9 text-orange-400" />
                <div className="text-base font-semibold text-[var(--text-primary)]">
                  Drop PDFs to Parse &amp; Ingest
                </div>
                <div className="font-mono text-[11px] text-[var(--text-muted)]">
                  Releases Squad Archers · Press Esc to cancel
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Balloon-Archery Ingest Stage & Standby Balloon Float */}
      <BalloonArcheryIngest
        ingest={ingestTelemetry}
        llmOnline={Boolean(status?.llm_online)}
        statusLoaded={statusLoaded}
        onComposerDockedChange={setComposerDocked}
        onStageActiveChange={setBalloonStageActive}
        onStartLlm={async () => {
          await startLlm().catch(() => {});
          await refreshAll();
        }}
      />

      {/* Light-Filament Citation Tether */}
      <CitationTether
        hovered={hoveredCitation}
        onClear={() => setHoveredCitation(null)}
      />

      {/* Ctrl+K Command Palette */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        corpus={corpus}
        deepScientific={deepScientific}
        llmOnline={Boolean(status?.llm_online)}
        onSwitchWorkspace={handleSwitchWorkspace}
        onCreateWorkspace={handleCreateWorkspace}
        onExportMatrix={handleExportMatrix}
        onExportBibtex={handleExportBibtex}
        onToggleLeftRail={() => setSidebarPinned((p) => !p)}
        onToggleRightReader={() => setPdfOpen((v) => !v)}
        onToggleGraphView={() => setViewMode((m) => (m === "workbench" ? "graph" : "workbench"))}
        onToggleDeepScientific={() => setDeepScientific((v) => !v)}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
        onReplayBoot={() => setReplayBoot(true)}
        onToggleLlm={handleToggleLlm}
        onOpenPaper={(pid) => {
          setViewMode("workbench");
          setPdfTarget({ paperId: pid, page: 1 });
          setPdfOpen(true);
        }}
      />

      {/* Ctrl+Shift+D Engineering Drawer */}
      <EngineeringDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        activeWorkspace={activeWsName}
        status={status}
        deepScientific={deepScientific}
        queryTelemetry={queryTelemetry}
        ingestTelemetry={ingestTelemetry}
      />
    </div>
  );
}