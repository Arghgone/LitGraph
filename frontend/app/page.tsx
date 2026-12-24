"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Activity,
  ChevronDown,
  Command,
  Database,
  FileText,
  FlaskConical,
  Flame,
  Layers,
  MessageSquarePlus,
  Network,
  PanelLeft,
  PanelRight,
  Sliders,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import {
  createWorkspace,
  exportBibtex,
  exportMatrix,
  getCorpus,
  getHealth,
  getStatus,
  listWorkspaces,
  locatePdfSnippet,
  startLlm,
  stopHybrid,
  stopLlm,
  streamChat,
  switchWorkspace,
  type ChatTelemetryEvent,
  type CorpusItem,
  type EvidenceRecord,
  type IngestTypedEvent,
  type StatusResponse,
  type WorkspaceInfo,
} from "@/lib/api";
import { ChatPanel, type ChatMessage } from "@/components/chat-panel";
import { CitationTether, type HoveredCitationState } from "@/components/citation-tether";
import { CommandPalette } from "@/components/command-palette";
import { DiagnosticsModal } from "@/components/diagnostics-modal";
import {
  EngineeringDrawer,
  type IngestTelemetryState,
  type QueryTelemetryState,
} from "@/components/engineering-drawer";
import { GraphExplorer } from "@/components/graph-explorer";
import { GravitationalDropField } from "@/components/gravitational-drop-field";
import { IngestionCinema } from "@/components/ingestion-cinema";
import { OnyxLitgraphPreloader } from "@/components/onyx-litgraph-preloader";
import { PdfInspector } from "@/components/pdf-inspector";
import { Sidebar, type SavedSessionSummary, type TuningState } from "@/components/sidebar";
import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler";

const STORAGE_KEY = "litgraph_sessions_v3";

interface StoredSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  focusedPaperId: string | null;
}

function downloadText(filename: string, content: string, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function LitGraphWorkspace() {
  // Spatial layout & overlays
  const [viewMode, setViewMode] = useState<"workbench" | "graph">("workbench");
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [apertureForceOpen, setApertureForceOpen] = useState(false);
  const [apiOnline, setApiOnline] = useState(false);
  const [llmBusy, setLlmBusy] = useState(false);

  // Lifted v4 workspace & mode state (ready for Batches 6-8)
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<string>("default");
  const [deepScientific, setDeepScientific] = useState<boolean>(false);
  const [queryTelemetry, setQueryTelemetry] = useState<QueryTelemetryState>({});
  const [ingestTelemetry, setIngestTelemetry] = useState<IngestTelemetryState>({ papers: {} });
  const [ingestActive, setIngestActive] = useState(false);
  const [ingestLines, setIngestLines] = useState<string[]>([]);
  const [ingestElapsedSec, setIngestElapsedSec] = useState<number | null>(null);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);

  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [corpus, setCorpus] = useState<CorpusItem[]>([]);
  const [graphRefresh, setGraphRefresh] = useState(0);

  const [tuning, setTuning] = useState<TuningState>({
    topK: 6,
    maxContextChars: 14000,
    temperature: 0.15,
    rerank: true,
    decompose: true,
    disableThinking: true,
  });

  const [sessions, setSessions] = useState<StoredSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>(() => `s-${Date.now()}`);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const [activePaperId, setActivePaperId] = useState<string | null>(null);
  const [focusedPaperId, setFocusedPaperId] = useState<string | null>(null);
  const [activePage, setActivePage] = useState(1);
  const [activeBbox, setActiveBbox] = useState<number[] | null>(null);
  const [activeBboxes, setActiveBboxes] = useState<number[][]>([]);
  const [subBboxesNorm, setSubBboxesNorm] = useState<number[][]>([]);
  const [matchedText, setMatchedText] = useState<string>("");
  const [matchScore, setMatchScore] = useState<number | undefined>(undefined);
  const [hoveredCitation, setHoveredCitation] = useState<HoveredCitationState | null>(null);
  const [activeSection, setActiveSection] = useState("");
  const [pageHits, setPageHits] = useState<EvidenceRecord[]>([]);

  // Restore saved sessions from localStorage
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as StoredSession[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        setSessions(parsed);
        setActiveSessionId(parsed[0].id);
        setMessages(parsed[0].messages || []);
        setFocusedPaperId(parsed[0].focusedPaperId ?? null);
      }
    } catch {
      // Ignore corrupt storage
    }
  }, []);

  // Persist active chat thread whenever messages settle
  useEffect(() => {
    if (messages.length === 0) return;
    if (messages.some((m) => m.streaming)) return;
    const firstUser = messages.find((m) => m.role === "user")?.content?.trim() ?? "New Chat";
    const title = firstUser.slice(0, 48);
    setSessions((prev) => {
      const next: StoredSession[] = [
        { id: activeSessionId, title, updatedAt: Date.now(), messages, focusedPaperId },
        ...prev.filter((s) => s.id !== activeSessionId),
      ].slice(0, 25);
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Storage quota exceeded
      }
      return next;
    });
  }, [messages, activeSessionId, focusedPaperId]);

  const handleIngestEvent = useCallback((ev: IngestTypedEvent) => {
    if (ev.type === "phase") {
      setIngestTelemetry((prev) => ({
        ...prev,
        phase: ev,
        papers: ev.phase === "preflight" ? {} : prev.papers,
      }));
    } else if (ev.type === "paper_progress") {
      setIngestTelemetry((prev) => ({
        ...prev,
        papers: { ...prev.papers, [ev.paper_id]: ev },
      }));
    }
  }, []);

  const handleChatTelemetry = useCallback((ev: ChatTelemetryEvent) => {
    setQueryTelemetry((prev) => {
      if (ev.type === "query_route") return { route: ev };
      if (ev.type === "retrieval_candidates") return { ...prev, candidates: ev };
      if (ev.type === "rerank_survivors") return { ...prev, rerank: ev };
      if (ev.type === "low_confidence") return { ...prev, lowConfidence: ev };
      if (ev.type === "abstain") return { ...prev, abstain: ev };
      return prev;
    });
  }, []);

  const refreshWorkspaces = useCallback(async () => {
    try {
      const res = await listWorkspaces();
      setActiveWorkspace(res.active);
      setWorkspaces(res.workspaces);
    } catch {
      // Backend might still be booting
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [hl, st, cp] = await Promise.all([getHealth().catch(() => ({ ok: false })), getStatus(), getCorpus()]);
      setApiOnline(Boolean(hl.ok));
      setStatus(st);
      setCorpus((prev) => {
        if (prev.length > 0 && cp.papers.length === prev.length + 1) {
          const prevIds = new Set(prev.map((p) => p.paper_id));
          const added = cp.papers.find((p) => !prevIds.has(p.paper_id));
          if (added) setFocusedPaperId(added.paper_id);
        }
        return cp.papers;
      });
      setGraphRefresh((n) => n + 1);
      setTuning((prev) =>
        messages.length === 0
          ? {
              ...prev,
              topK: st.defaults.top_k,
              maxContextChars: st.defaults.max_context_chars,
              rerank: st.defaults.reranker_enabled,
              decompose: st.defaults.decompose_enabled,
              disableThinking: st.defaults.disable_thinking,
            }
          : prev
      );
      void refreshWorkspaces();
    } catch {
      setApiOnline(false);
    }
  }, [messages.length, refreshWorkspaces]);

  useEffect(() => {
    void refreshAll();
    const id = setInterval(() => {
      void getStatus()
        .then((st) => {
          setApiOnline(true);
          setStatus(st);
        })
        .catch(() => setApiOnline(false));
    }, 10000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Global keyboard shortcuts (Ctrl+K palette, Ctrl+Shift+D engineering drawer, Esc)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        setWsMenuOpen(false);
        setTuningOpen(false);
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setDrawerOpen((v) => !v);
        return;
      }
      if (e.key === "Escape") {
        setPaletteOpen(false);
        setWsMenuOpen(false);
        setTuningOpen(false);
        setDiagOpen(false);
        setDrawerOpen(false);
        setLeftOpen(false);
        setRightOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const handleNewChat = () => {
    abortRef.current?.abort();
    setActiveSessionId(`s-${Date.now()}`);
    setMessages([]);
    setInput("");
    setFocusedPaperId(null);
    setQueryTelemetry({});
  };

  const handleSelectSession = (id: string) => {
    const found = sessions.find((s) => s.id === id);
    if (!found) return;
    abortRef.current?.abort();
    setActiveSessionId(found.id);
    setMessages(found.messages || []);
    setFocusedPaperId(found.focusedPaperId ?? null);
    setLeftOpen(false);
  };

  const handleDeleteSession = (id: string) => {
    setSessions((prev) => {
      const next = prev.filter((s) => s.id !== id);
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore
      }
      return next;
    });
    if (id === activeSessionId) handleNewChat();
  };

  const sessionSummaries: SavedSessionSummary[] = sessions.map((s) => ({
    id: s.id,
    title: s.title,
    updatedAt: s.updatedAt,
    messageCount: s.messages.length,
  }));

  const handleSwitchWorkspace = async (id: string) => {
    try {
      await switchWorkspace(id);
      setActiveWorkspace(id);
      setWsMenuOpen(false);
      // Cleanly reset PDF inspection on workspace switch
      setActivePaperId(null);
      setFocusedPaperId(null);
      setActiveBbox(null);
      setActiveBboxes([]);
      setActiveSection("");
      setPageHits([]);
      setRightOpen(false);
      await refreshAll();
    } catch {
      // ignore
    }
  };

  const handleCreateWorkspace = async (name: string) => {
    try {
      const res = await createWorkspace(name, "", true);
      setActiveWorkspace(res.active);
      setWorkspaces(res.workspaces);
      setActivePaperId(null);
      setFocusedPaperId(null);
      setActiveBbox(null);
      setActiveBboxes([]);
      setPageHits([]);
      setRightOpen(false);
      await refreshAll();
    } catch {
      // ignore
    }
  };

  const handleExportMatrix = async (fmt: "markdown" | "csv") => {
    try {
      const res = await exportMatrix({ format: fmt });
      const content = typeof res.content === "string" ? res.content : JSON.stringify(res.content, null, 2);
      const ext = fmt === "csv" ? "csv" : "md";
      const mime = fmt === "csv" ? "text/csv;charset=utf-8" : "text/markdown;charset=utf-8";
      downloadText(`litgraph-matrix-${activeWorkspace}.${ext}`, content, mime);
    } catch {
      // ignore
    }
  };

  const handleExportBibtex = async () => {
    try {
      const bib = await exportBibtex();
      downloadText(`litgraph-${activeWorkspace}.bib`, bib, "application/x-bibtex;charset=utf-8");
    } catch {
      // ignore
    }
  };

  const openLeftDrawer = (open: boolean) => {
    setLeftOpen(open);
    if (open && typeof window !== "undefined" && window.innerWidth < 1360) {
      setRightOpen(false);
    }
  };

  const openRightDrawer = (open: boolean) => {
    setRightOpen(open);
    if (open && typeof window !== "undefined" && window.innerWidth < 1360) {
      setLeftOpen(false);
    }
  };

  const handleOpenCitation = (
    paperId: string,
    pageNo: number,
    bbox?: number[] | null,
    section?: string,
    siblingRecords?: EvidenceRecord[],
    snippet?: string
  ) => {
    if (!paperId || !paperId.toLowerCase().endsWith(".pdf")) {
      setViewMode("graph");
      return;
    }
    setViewMode("workbench");
    openRightDrawer(true);
    setActivePaperId(paperId);
    setActivePage(pageNo);
    const matched = siblingRecords?.find(
      (r) =>
        r.paper_id === paperId &&
        r.page_no === pageNo &&
        (!bbox || (r.bbox && r.bbox.join(",") === bbox.join(",")))
    );
    const fallback = bbox && bbox.length === 4 ? bbox : null;
    setActiveBbox(fallback);
    setActiveBboxes(matched?.bboxes?.length ? matched.bboxes : []);
    setSubBboxesNorm([]);
    setMatchedText("");
    setMatchScore(undefined);
    setActiveSection(section ?? "");
    if (siblingRecords) setPageHits(siblingRecords);

    if (snippet && snippet.trim().length >= 4) {
      void locatePdfSnippet(paperId, pageNo, snippet, fallback, {
        quote: snippet,
        chunk_bbox: fallback ? fallback.join(",") : undefined,
      })
        .then((res) => {
          if (res.sub_bboxes_norm && res.sub_bboxes_norm.length > 0) {
            setSubBboxesNorm(res.sub_bboxes_norm);
            setMatchedText(res.matched_text ?? "");
            setMatchScore(res.match_score);
          }
          if (res.sub_bboxes && res.sub_bboxes.length > 0) {
            setActiveBboxes(res.sub_bboxes);
            setActiveBbox(res.sub_bboxes[0]);
          } else if (res.bbox && res.bbox.length === 4) {
            setActiveBbox(res.bbox);
            setActiveBboxes([res.bbox]);
          }
        })
        .catch(() => {
          // Keep fallback bbox on error
        });
    }
  };

  const handleSelectPaper = (paperId: string) => {
    if (!paperId || !paperId.toLowerCase().endsWith(".pdf")) return;
    setViewMode("workbench");
    openRightDrawer(true);
    setActivePaperId(paperId);
    setActivePage(1);
    setActiveBbox(null);
    setActiveBboxes([]);
    setActiveSection("");
    setPageHits([]);
  };

  const handleFinishBatch = async () => {
    await stopHybrid(true);
    await refreshAll();
  };

  const handleToggleLlm = async () => {
    if (llmBusy) return;
    setLlmBusy(true);
    try {
      const res = status?.llm_online ? await stopLlm() : await startLlm();
      setStatus((prev) => (prev ? { ...prev, llm_online: res.llm_online } : prev));
    } finally {
      setLlmBusy(false);
    }
  };

  const handleSend = async () => {
    const q = input.trim();
    if (!q || isStreaming) return;
    setInput("");

    const userMsg: ChatMessage = { id: `u-${Date.now()}`, role: "user", content: q };
    const assistantId = `a-${Date.now()}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      statusText: "Retrieving grounded evidence...",
      streaming: true,
    };

    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    setQueryTelemetry({});
    setIsStreaming(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const history = messages
      .filter((m) => !m.streaming && m.content.trim().length > 0)
      .slice(-6)
      .map((m) => ({ role: m.role, content: m.content }));

    try {
      await streamChat(
        {
          query: q,
          top_k: tuning.topK,
          max_context_chars: tuning.maxContextChars,
          temperature: tuning.temperature,
          rerank: tuning.rerank,
          decompose: tuning.decompose,
          disable_thinking: tuning.disableThinking,
          history,
          active_paper_ids: focusedPaperId ? [focusedPaperId] : [],
        },
        {
          onStatus: (msg) =>
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, statusText: msg } : m))
            ),
          onTelemetry: (ev) => {
            handleChatTelemetry(ev);
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== assistantId) return m;
                const prevTel = m.telemetry ?? {};
                const nextTel: QueryTelemetryState =
                  ev.type === "query_route"
                    ? { route: ev }
                    : ev.type === "retrieval_candidates"
                      ? { ...prevTel, candidates: ev }
                      : ev.type === "rerank_survivors"
                        ? { ...prevTel, rerank: ev }
                        : ev.type === "low_confidence"
                          ? { ...prevTel, lowConfidence: ev }
                          : { ...prevTel, abstain: ev };
                return { ...m, telemetry: nextTel };
              })
            );
          },
          onMeta: (meta) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, meta, statusText: undefined } : m))
            );
            const firstPdfHit = meta.records.find(
              (r) => r.paper_id && r.paper_id.toLowerCase().endsWith(".pdf")
            );
            if (firstPdfHit) {
              setPageHits(meta.records);
              if (!activePaperId) {
                setActivePaperId(firstPdfHit.paper_id);
                setActivePage(firstPdfHit.page_no || 1);
                setActiveBbox(firstPdfHit.bbox?.length === 4 ? firstPdfHit.bbox : null);
                setActiveSection(firstPdfHit.section || "");
              }
            }
          },
          onToken: (text) =>
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: m.content + text } : m
              )
            ),
          onDone: (done) => {
            setMessages((prev) => {
              const next = prev.map((m) =>
                m.id === assistantId ? { ...m, done, streaming: false } : m
              );
              const finished = next.find((m) => m.id === assistantId);
              const ans = finished?.content || "";
              const recs = finished?.meta?.records || [];
              const firstCite = ans.match(/([^\n]{0,240})\[([^\[\]]+?\.pdf),\s*(?:Page|p\.)\s*(\d+)\]/i);
              if (firstCite) {
                const snip = firstCite[1].replace(/[*_`#>\[\]()]+/g, " ").trim();
                const pid = firstCite[2].trim();
                const pno = Number(firstCite[3]);
                const matched = recs.find(
                  (r) => r.paper_id?.toLowerCase() === pid.toLowerCase() && r.page_no === pno
                );
                if (snip.length >= 6) {
                  void locatePdfSnippet(matched?.paper_id ?? pid, pno, snip, matched?.bbox ?? null, {
                    quote: snip,
                    chunk_bbox: matched?.bbox?.length === 4 ? matched.bbox.join(",") : undefined,
                  })
                    .then((res) => {
                      if (res.sub_bboxes && res.sub_bboxes.length > 0) {
                        setActivePaperId(matched?.paper_id ?? pid);
                        setActivePage(pno);
                        setActiveBbox(res.sub_bboxes[0]);
                        setActiveBboxes(res.sub_bboxes);
                      } else if (res.bbox && res.bbox.length === 4) {
                        setActivePaperId(matched?.paper_id ?? pid);
                        setActivePage(pno);
                        setActiveBbox(res.bbox);
                        setActiveBboxes([res.bbox]);
                      }
                    })
                    .catch(() => {});
                }
              }
              return next;
            });
            void getStatus()
              .then(setStatus)
              .catch(() => {});
          },
          onError: (err) =>
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, content: `${m.content}\n\n**Error:** ${err}`, streaming: false }
                  : m
              )
            ),
        },
        controller.signal
      );
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: `${m.content}\n\n**Connection error:** ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                  streaming: false,
                }
              : m
          )
        );
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m))
        );
      }
    } finally {
      setIsStreaming(false);
      abortRef.current = null;
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  const currentWsLabel =
    workspaces.find((w) => w.id === activeWorkspace)?.name ?? activeWorkspace;

  return (
    <div className="optical-canvas relative flex h-screen w-screen flex-col overflow-hidden">
      {/* Light-Filament Citation Tether Overlay */}
      <CitationTether
        hoveredCitation={hoveredCitation}
        onClear={() => setHoveredCitation(null)}
      />

      {/* Gravitational Refraction Drop Field (window-level drag-and-drop) */}
      <GravitationalDropField
        onDropFiles={(pdfs) => {
          setQueuedFiles(pdfs);
          setLeftOpen(true);
        }}
      />

      {/* Telemetry-Driven Ingestion Motion Cinema */}
      <IngestionCinema
        active={ingestActive}
        telemetry={ingestTelemetry}
        lines={ingestLines}
        modeLabel={status?.parser_mode ?? "local"}
        deepScientific={deepScientific}
        elapsedSec={ingestElapsedSec}
        onDismiss={() => {
          setIngestActive(false);
          setIngestTelemetry({ papers: {} });
          setIngestElapsedSec(null);
        }}
      />
      {/* Fast Onyx LitGraph 3D Glyph Preloader */}
      <OnyxLitgraphPreloader
        progress={(apiOnline ? 0.5 : 0.15) + (status ? 0.5 : 0)}
        forceOpen={apertureForceOpen}
        onDismiss={() => setApertureForceOpen(false)}
      />

      {/* Command Palette (Ctrl+K) */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        corpus={corpus}
        llmOnline={Boolean(status?.llm_online)}
        deepScientific={deepScientific}
        onSwitchWorkspace={handleSwitchWorkspace}
        onCreateWorkspace={handleCreateWorkspace}
        onExportMatrix={handleExportMatrix}
        onExportBibtex={handleExportBibtex}
        onToggleLeft={() => openLeftDrawer(!leftOpen)}
        onToggleRight={() => openRightDrawer(!rightOpen)}
        onToggleGraphView={() => setViewMode((v) => (v === "graph" ? "workbench" : "graph"))}
        onToggleDeepScientific={() => setDeepScientific((v) => !v)}
        onToggleEngineering={() => setDrawerOpen((v) => !v)}
        onReplayBoot={() => setApertureForceOpen(true)}
        onToggleLlm={handleToggleLlm}
        onOpenPaper={handleSelectPaper}
      />

      {/* Hidden Engineering Inspector Drawer (Ctrl+Shift+D) */}
      <EngineeringDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        activeWorkspace={activeWorkspace}
        deepScientific={deepScientific}
        status={status}
        queryTelemetry={queryTelemetry}
        ingestTelemetry={ingestTelemetry}
      />

      {/* Minimal Floating Glass Top Bar */}
      <header className="relative z-40 px-3 pt-2.5">
        <div className="glass-surface flex h-11 items-center justify-between gap-2 rounded-2xl px-3">
          {/* Left: Wordmark + Workspace Switcher + Pane Toggle */}
          <div className="flex items-center gap-2">
            <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-cyan-400/15 ring-1 ring-cyan-300/30">
              <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">LitGraph</span>

            <span className="mx-0.5 h-3.5 w-px bg-white/10" />

            {/* Workspace Switcher Pill */}
            <div className="relative">
              <button
                onClick={() => setWsMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-zinc-200 ring-1 ring-white/[0.08] transition hover:bg-white/[0.08]"
              >
                <Layers className="h-3 w-3 text-cyan-300" />
                <span className="max-w-[120px] truncate">{currentWsLabel}</span>
                <ChevronDown className="h-3 w-3 text-zinc-500" />
              </button>
              {wsMenuOpen && (
                <div className="glass-surface absolute left-0 top-9 z-50 w-56 rounded-xl p-1.5 text-xs">
                  {workspaces.map((ws) => (
                    <button
                      key={ws.id}
                      onClick={() => void handleSwitchWorkspace(ws.id)}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition ${
                        ws.id === activeWorkspace
                          ? "bg-cyan-400/15 text-cyan-200"
                          : "text-zinc-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <span className="truncate">{ws.name}</span>
                      <span className="font-mono text-[10px] text-zinc-500">{ws.paper_count}</span>
                    </button>
                  ))}
                  <div className="my-1 h-px bg-white/[0.08]" />
                  <button
                    onClick={() => {
                      setWsMenuOpen(false);
                      setPaletteOpen(true);
                    }}
                    className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] text-indigo-300 hover:bg-white/[0.06]"
                  >
                    + Manage via Ctrl+K...
                  </button>
                </div>
              )}
            </div>

            <button
              onClick={() => openLeftDrawer(!leftOpen)}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium ring-1 transition ${
                leftOpen
                  ? "bg-white/[0.09] text-white ring-white/20"
                  : "bg-white/[0.03] text-zinc-400 ring-white/[0.07] hover:text-zinc-200"
              }`}
              title="Toggle Corpus Rail"
            >
              <PanelLeft className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{corpus.length}</span>
            </button>

            <button
              onClick={handleNewChat}
              className="inline-flex items-center gap-1 rounded-full bg-white/[0.03] px-2 py-1 text-[11px] text-zinc-300 ring-1 ring-white/[0.07] transition hover:bg-white/[0.08]"
              title="New Chat"
            >
              <MessageSquarePlus className="h-3.5 w-3.5 text-indigo-300" />
            </button>
          </div>

          {/* Center: Segmented View Mode Pill + Command Palette Trigger */}
          <div className="hidden items-center gap-2 md:flex">
            <div className="flex items-center rounded-full bg-black/35 p-0.5 ring-1 ring-white/[0.08]">
              <button
                onClick={() => setViewMode("workbench")}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition ${
                  viewMode === "workbench"
                    ? "bg-white/[0.11] text-white shadow-sm"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Workbench
              </button>
              <button
                onClick={() => setViewMode("graph")}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-medium transition ${
                  viewMode === "graph"
                    ? "bg-cyan-400/20 text-cyan-200"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Network className="h-3 w-3" />
                Graph
              </button>
            </div>

            <button
              onClick={() => setPaletteOpen(true)}
              className="inline-flex items-center gap-2 rounded-full bg-white/[0.03] px-3 py-1 text-[11px] text-zinc-400 ring-1 ring-white/[0.07] transition hover:bg-white/[0.07] hover:text-zinc-200"
            >
              <Command className="h-3 w-3" />
              <span>Command</span>
              <kbd className="font-mono text-[9px] text-zinc-500">Ctrl+K</kbd>
            </button>
          </div>

          {/* Right: Deep Sci indicator, LLM Pill, Telemetry Pill, Right Toggle */}
          <div className="flex items-center gap-1.5 text-[11px]">
            {status?.hybrid_warm_online && (
              <button
                onClick={() => void handleFinishBatch()}
                className="inline-flex items-center gap-1 rounded-full bg-amber-400/15 px-2.5 py-1 text-[10px] font-medium text-amber-200 ring-1 ring-amber-300/30 hover:bg-amber-400/25"
                title="Stop warm HybridServer and reload LLM"
              >
                <Flame className="h-3 w-3" />
                Warm
              </button>
            )}

            <button
              onClick={() => setDeepScientific((v) => !v)}
              className={`rounded-full p-1.5 ring-1 transition ${
                deepScientific
                  ? "bg-amber-400/15 text-amber-300 ring-amber-300/35"
                  : "bg-white/[0.03] text-zinc-400 ring-white/[0.07] hover:text-zinc-200"
              }`}
              title={deepScientific ? "Deep Scientific Mode ON" : "Enable Deep Scientific Mode"}
            >
              <FlaskConical className="h-3.5 w-3.5" />
            </button>

            <button
              onClick={() => void handleToggleLlm()}
              disabled={llmBusy}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ring-1 transition disabled:opacity-50 ${
                status?.llm_online
                  ? "bg-cyan-400/12 text-cyan-200 ring-cyan-300/25 hover:bg-cyan-400/20"
                  : "bg-white/[0.03] text-zinc-400 ring-white/[0.07] hover:text-zinc-200"
              }`}
              title={status?.llm_online ? "Click to sleep LLM" : "Click to wake LLM"}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  status?.llm_online ? "bg-cyan-300" : "bg-zinc-600"
                }`}
              />
              <span className="hidden sm:inline">
                {llmBusy ? "..." : status?.llm_online ? "LLM" : "Sleep"}
              </span>
            </button>

            <button
              onClick={() => setDrawerOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-full px-2 py-1 ring-1 transition ${
                drawerOpen
                  ? "bg-cyan-400/15 text-cyan-200 ring-cyan-300/30"
                  : "bg-white/[0.03] text-zinc-400 ring-white/[0.07] hover:text-zinc-200"
              }`}
              title="Engineering Inspector (Ctrl+Shift+D)"
            >
              <Activity className="h-3.5 w-3.5" />
            </button>

            <AnimatedThemeToggler
              duration={420}
              variant="circle"
              className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-white/[0.03] text-zinc-300 ring-1 ring-white/[0.07] transition hover:bg-white/[0.09] hover:text-cyan-200 [&_svg]:h-3.5 [&_svg]:w-3.5"
              title="Toggle Dark / Light theme"
            />

            <button
              onClick={() => setTuningOpen((v) => !v)}
              className={`rounded-full p-1.5 ring-1 transition ${
                tuningOpen
                  ? "bg-indigo-400/20 text-indigo-200 ring-indigo-300/35"
                  : "bg-white/[0.03] text-zinc-400 ring-white/[0.07] hover:text-zinc-200"
              }`}
              title="Retrieval & LLM Tuning"
            >
              <Sliders className="h-3.5 w-3.5" />
            </button>

            <button
              onClick={() => {
                setViewMode("workbench");
                openRightDrawer(!rightOpen);
              }}
              className={`rounded-full p-1.5 ring-1 transition ${
                rightOpen && viewMode === "workbench"
                  ? "bg-white/[0.09] text-white ring-white/20"
                  : "bg-white/[0.03] text-zinc-400 ring-white/[0.07] hover:text-zinc-200"
              }`}
              title="Toggle PDF Reader"
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Compact Tuning Popover */}
        {tuningOpen && (
          <div className="glass-surface absolute right-3 top-14 z-50 w-72 space-y-3 rounded-2xl p-4 text-xs text-zinc-200">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-white">Retrieval &amp; LLM Tuning</span>
              <button onClick={() => setTuningOpen(false)} className="text-zinc-400 hover:text-white">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div>
              <div className="mb-1 flex justify-between text-[11px] text-zinc-400">
                <span>Top-K chunks</span>
                <span className="font-mono text-zinc-200">{tuning.topK}</span>
              </div>
              <input
                type="range"
                min={1}
                max={12}
                value={tuning.topK}
                onChange={(e) => setTuning({ ...tuning, topK: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>
            <div>
              <div className="mb-1 flex justify-between text-[11px] text-zinc-400">
                <span>Max context chars</span>
                <span className="font-mono text-zinc-200">{tuning.maxContextChars}</span>
              </div>
              <input
                type="range"
                min={2000}
                max={24000}
                step={500}
                value={tuning.maxContextChars}
                onChange={(e) => setTuning({ ...tuning, maxContextChars: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>
            <div>
              <div className="mb-1 flex justify-between text-[11px] text-zinc-400">
                <span>Temperature</span>
                <span className="font-mono text-zinc-200">{tuning.temperature.toFixed(2)}</span>
              </div>
              <input
                type="range"
                min={0}
                max={0.7}
                step={0.05}
                value={tuning.temperature}
                onChange={(e) => setTuning({ ...tuning, temperature: Number(e.target.value) })}
                className="w-full accent-cyan-400"
              />
            </div>
            <label className="flex items-center justify-between">
              <span>Cross-encoder reranker</span>
              <input
                type="checkbox"
                checked={tuning.rerank}
                onChange={(e) => setTuning({ ...tuning, rerank: e.target.checked })}
                className="accent-cyan-400"
              />
            </label>
            <label className="flex items-center justify-between">
              <span>Sub-query decomposition</span>
              <input
                type="checkbox"
                checked={tuning.decompose}
                onChange={(e) => setTuning({ ...tuning, decompose: e.target.checked })}
                className="accent-cyan-400"
              />
            </label>
            <label className="flex items-center justify-between">
              <span>Strip &lt;think&gt; blocks</span>
              <input
                type="checkbox"
                checked={tuning.disableThinking}
                onChange={(e) => setTuning({ ...tuning, disableThinking: e.target.checked })}
                className="accent-cyan-400"
              />
            </label>
          </div>
        )}
      </header>

      {/* Main Spatial Canvas */}
      <main className="relative flex min-h-0 flex-1 overflow-hidden p-2.5">
        <AnimatePresence mode="wait">
          {viewMode === "graph" ? (
            <motion.section
              key="view-graph"
              initial={{ opacity: 0, scale: 0.985 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.985 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="glass-surface flex h-full w-full flex-col overflow-hidden rounded-2xl"
            >
              <GraphExplorer
                refreshToken={graphRefresh}
                activeSurvivors={queryTelemetry.rerank?.survivors ?? []}
                onOpenPdf={(pid) => handleSelectPaper(pid)}
                onOpenInReader={(pid) => handleSelectPaper(pid)}
                onPrefillQuery={(q) => {
                  setInput(q);
                  setViewMode("workbench");
                }}
              />
            </motion.section>
          ) : (
            <motion.div
              key="view-workbench"
              initial={{ opacity: 0, scale: 0.99 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.99 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="flex h-full w-full min-h-0 gap-2.5 overflow-hidden"
            >
              {/* Left Corpus & Minimap Rail */}
              <Sidebar
                open={leftOpen}
                onClose={() => setLeftOpen(false)}
                status={status}
                corpus={corpus}
                activePaperId={activePaperId}
                queuedFiles={queuedFiles}
                onConsumeQueuedFiles={() => setQueuedFiles([])}
                sessions={sessionSummaries}
                activeSessionId={activeSessionId}
                onSelectSession={handleSelectSession}
                onDeleteSession={handleDeleteSession}
                tuning={tuning}
                onTuningChange={setTuning}
                onSelectPaper={handleSelectPaper}
                onPaperDeleted={(pid) => {
                  if (focusedPaperId === pid) setFocusedPaperId(null);
                  if (activePaperId === pid) {
                    setActivePaperId(null);
                    setActiveBbox(null);
                    setActiveBboxes([]);
                  }
                }}
                onClearChat={handleNewChat}
                onRefreshAll={refreshAll}
                onFinishBatch={handleFinishBatch}
                deepScientific={deepScientific}
                onIngestStart={() => {
                  setIngestActive(true);
                  setIngestLines([]);
                  setIngestElapsedSec(null);
                  setIngestTelemetry({ papers: {} });
                }}
                onIngestEvent={handleIngestEvent}
                onIngestLine={(line) => setIngestLines((prev) => [...prev.slice(-120), line])}
                onIngestDone={(done) => {
                  setIngestActive(false);
                  setIngestElapsedSec(done.elapsed_s);
                  setIngestTelemetry((prev) => ({
                    ...prev,
                    phase: {
                      type: "phase",
                      phase: "complete",
                      ts_ms: Date.now(),
                      meta: { elapsed_s: done.elapsed_s, returncode: done.returncode },
                    },
                  }));
                }}
                onIngestError={() => setIngestActive(false)}
              />

              {/* Center Kinetic Query & Synthesis Stream */}
              <div className="glass-surface flex h-full min-w-[360px] flex-1 flex-col overflow-hidden rounded-2xl">
                <ChatPanel
                  messages={messages}
                  input={input}
                  isStreaming={isStreaming}
                  centered={!leftOpen && !rightOpen}
                  corpusCount={corpus.length}
                  corpusItems={corpus}
                  focusedPaperId={focusedPaperId}
                  onClearFocus={() => setFocusedPaperId(null)}
                  onInputChange={setInput}
                  onSend={() => void handleSend()}
                  onStop={handleStop}
                  onOpenCitation={handleOpenCitation}
                  onCitationHover={(paperId, page, el) =>
                    setHoveredCitation({ paperId, page, rect: el.getBoundingClientRect() })
                  }
                  onCitationLeave={() => setHoveredCitation(null)}
                />
              </div>

              {/* Right Interactive BBox PDF Reader */}
              {rightOpen && (
                <section className="glass-surface flex h-full w-[45%] min-w-[380px] max-w-[680px] shrink-0 flex-col overflow-hidden rounded-2xl">
                  <div className="flex items-center justify-between border-b border-white/[0.08] bg-black/25 px-3 py-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-zinc-200">
                      <FileText className="h-3.5 w-3.5 text-cyan-300" />
                      <span>PDF Inspector</span>
                      {activePaperId && (
                        <span className="max-w-[180px] truncate font-mono text-[10px] text-zinc-500">
                          {activePaperId}
                        </span>
                      )}
                    </div>
                    <button
                      onClick={() => setRightOpen(false)}
                      className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
                      title="Close PDF Reader (Esc)"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="min-h-0 flex-1">
                    <PdfInspector
                      paperId={activePaperId}
                      pageNo={activePage}
                      activeBbox={activeBbox}
                      activeBboxes={activeBboxes}
                      subBboxesNorm={subBboxesNorm}
                      matchedText={matchedText}
                      matchScore={matchScore}
                      hoveredCitation={
                        hoveredCitation
                          ? { paperId: hoveredCitation.paperId, page: hoveredCitation.page }
                          : null
                      }
                      activeSection={activeSection}
                      pageHits={pageHits}
                      onPageChange={setActivePage}
                      onFocusHit={(hit) =>
                        handleOpenCitation(
                          hit.paper_id,
                          hit.page_no,
                          hit.bbox,
                          hit.section,
                          pageHits
                        )
                      }
                    />
                  </div>
                </section>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </main>

      {/* Legacy Diagnostics Modal kept accessible */}
      <DiagnosticsModal open={diagOpen} onClose={() => setDiagOpen(false)} />
    </div>
  );
}
