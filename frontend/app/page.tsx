"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ChevronDown,
  Command,
  Download,
  FileText,
  Home,
  Loader2,
  Maximize2,
  Minimize2,
  MoreVertical,
  Network,
  Pencil,
  Pin,
  PinOff,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";

import {
  clearCorpus,
  createWorkspace,
  deleteChatApi,
  deleteChatExport,
  deleteFindingApi,
  deletePaper,
  deleteWorkspace,
  exportBibtex,
  exportChatPdf,
  exportMatrix,
  exportPdfUrl,
  generateChatTitle,
  getCorpus,
  getFollowups,
  getGraph,
  getHealth,
  getStatus,
  listChatExports,
  listChatsApi,
  listFindingsApi,
  listWorkspaces,
  locatePdfSnippet,
  patchChatApi,
  pdfUrl,
  startLlm,
  stopLlm,
  streamChat,
  streamIngest,
  switchWorkspace,
  syncCache,
  upsertChatApi,
  upsertFindingApi,
  type ChatExportItem,
  type ChatTelemetryEvent,
  type CorpusItem,
  type EvidenceRecord,
  type GraphResponse,
  type IngestTypedEvent,
  type StatusResponse,
  type WorkspaceInfo,
} from "@/lib/api";
import { soundFX } from "@/lib/sound";
import {
  clearLegacyThreadStorage,
  makeThreadTitle,
  sanitizeMessages,
  sortThreads,
  type SavedChatThread,
} from "@/lib/chat-store";
import { loadUserProfile, saveUserProfile } from "@/lib/profile-store";
import {
  clearLegacyFindingsStorage,
  type PinnedFinding,
} from "@/lib/findings-store";
import type {
  ActivePdfTarget,
  ChatMessage,
  CitationSparkFlight,
  IngestTelemetryState,
  OriginRect,
  QueryTelemetryState,
} from "@/lib/ui-types";

import { OnyxLitgraphPreloader, type PreloaderPhase } from "@/components/onyx-litgraph-preloader";
import ThemeShaderBackground from "@/components/theme-shader-background";
import { LitgraphSidebar, type RetrievalTuning } from "@/components/sidebar";
import { SettingsDrawer } from "@/components/settings-drawer";
import { ShortcutsModal } from "@/components/shortcuts-modal";
import { WorkspacesHome } from "@/components/workspaces-home";
import { StagedFigurineShelf } from "@/components/staged-figurine-shelf";
import { ChatPanel, REFUSAL_TEXT_RE } from "@/components/chat-panel";
import { PdfInspector, prefetchPdfUrl, warmupPdfWorker } from "@/components/pdf-inspector";
import { GraphExplorer } from "@/components/graph-explorer";
import { CitationSpark } from "@/components/citation-spark";
import { CommandPalette } from "@/components/command-palette";
import { EngineeringDrawer } from "@/components/engineering-drawer";
import { BalloonArcheryIngest } from "@/components/balloon-archery-ingest";
import { cleanPaperFilename } from "@/components/ink-stream-text";

const EMPTY_INGEST: IngestTelemetryState = {
  active: false,
  phase: "idle",
  currentStage: "ready",
  totalPages: 0,
  completedPages: 0,
  pagesByFile: {},
  scannedPagesByFile: {},
  workerCount: 0,
  embeddedUnits: 0,
  totalUnits: 0,
  embeddedFiles: 0,
  totalEmbedFiles: 0,
  startedAt: null,
  elapsedSec: null,
  files: [],
  papers: {},
  lines: [],
  mode: "local",
  deepScientific: false,
};

class PaneErrorBoundary extends React.Component<
  { name: string; children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { name: string; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || "Unexpected render error" };
  }

  componentDidCatch(error: Error) {
    console.error(`[PaneErrorBoundary:${this.props.name}]`, error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="max-w-sm rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 p-5 shadow-xl">
            <div className="font-serif text-base text-[var(--text-primary)]">
              {this.props.name} encountered an issue
            </div>
            <p className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="mt-3.5 cursor-pointer rounded-lg border border-[#949cfe]/55 bg-[#4949fe]/18 px-3.5 py-1.5 font-mono text-xs text-[var(--text-primary)] hover:bg-[#4949fe]/28"
            >
              Reload pane
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function LitgraphWorkbench() {
  const [bootProgress, setBootProgress] = useState(0.2);
  const [bootPhase, setBootPhase] = useState<PreloaderPhase>("load");
  const [replayBoot, setReplayBoot] = useState(false);
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);
  const [clearingCorpus, setClearingCorpus] = useState(false);
  const [muted, setMuted] = useState(false);

  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState("default");
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [openingWorkspaceId, setOpeningWorkspaceId] = useState<string | null>(null);
  const [deletingWorkspaceId, setDeletingWorkspaceId] = useState<string | null>(null);
  const [wsDropdownOpen, setWsDropdownOpen] = useState(false);
  const wsDropdownRef = useRef<HTMLDivElement | null>(null);
  const [corpus, setCorpus] = useState<CorpusItem[]>([]);
  const [chatExports, setChatExports] = useState<ChatExportItem[]>([]);
  const [profileName, setProfileName] = useState("");
  const [graph, setGraph] = useState<GraphResponse | null>(null);

  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [deepScientific, setDeepScientific] = useState(false);
  const [forceParse, setForceParse] = useState(false);
  const [forceOcr, setForceOcr] = useState(false);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarPinned, setSidebarPinned] = useState(false);
  const [balloonStageActive, setBalloonStageActive] = useState(false);
  const [ingestBackgrounded, setIngestBackgrounded] = useState(false);
  const [ingestPillOpen, setIngestPillOpen] = useState(false);
  const prevIngestActiveRef = useRef(false);
  const prevLlmOnlineRef = useRef(false);
  const postIngestRefreshPendingRef = useRef(false);
  const [viewMode, setViewMode] = useState<"home" | "chat">("home");
  const orbFromRectRef = useRef<DOMRect | null>(null);
  const transitionViewMode = useCallback((next: "home" | "chat" | ((v: "home" | "chat") => "home" | "chat")) => {
    if (typeof document !== "undefined") {
      orbFromRectRef.current =
        document.querySelector<HTMLElement>("[data-orb-anchor]")?.getBoundingClientRect() ?? null;
    }
    setViewMode(next);
  }, []);
  const [incognito, setIncognito] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [ttsVoice, setTtsVoice] = useState("af_heart");
  const [sttModel, setSttModel] = useState("tinyasr");
  const [autoReadReplies, setAutoReadReplies] = useState(false);

  useEffect(() => {
    try {
      const v = window.localStorage.getItem("litgraph_tts_voice");
      const m = window.localStorage.getItem("litgraph_stt_model");
      const migratedTinyAsr = window.localStorage.getItem("litgraph_stt_default_tinyasr_v1");
      const a = window.localStorage.getItem("litgraph_auto_read");
      if (v) setTtsVoice(v);
      if (!migratedTinyAsr) {
        window.localStorage.setItem("litgraph_stt_default_tinyasr_v1", "1");
        if (!m || m === "auto" || m === "tiny.en") {
          window.localStorage.setItem("litgraph_stt_model", "tinyasr");
          setSttModel("tinyasr");
        } else {
          setSttModel(m);
        }
      } else if (m) {
        setSttModel(m);
      }
      if (a === "1") setAutoReadReplies(true);
    } catch {
      /* ignore */
    }
  }, []);
  const [findings, setFindings] = useState<PinnedFinding[]>([]);
  const [indexedFlash, setIndexedFlash] = useState(false);
  const [wsCreateDraft, setWsCreateDraft] = useState("");
  const [wsCreatingInline, setWsCreatingInline] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuRenaming, setMenuRenaming] = useState(false);
  const [menuRenameDraft, setMenuRenameDraft] = useState("");
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [rightPinned, setRightPinned] = useState(false);
  const [rightTab, setRightTab] = useState<"pdf" | "graph">("pdf");
  const [pdfOpen, setPdfOpen] = useState(false);
  const [pdfExpanded, setPdfExpanded] = useState(false);
  const [pdfTarget, setPdfTarget] = useState<ActivePdfTarget | null>(null);
  const [openPdfTabs, setOpenPdfTabs] = useState<ActivePdfTarget[]>([]);
  const [draftQuote, setDraftQuote] = useState<{ id: number; text: string } | null>(null);
  const [pendingSpark, setPendingSpark] = useState<CitationSparkFlight | null>(null);
  const [sparkFlight, setSparkFlight] = useState<CitationSparkFlight | null>(null);
  const [sparkLandedId, setSparkLandedId] = useState(0);
  const pendingSparkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const TUNING_STORAGE_KEY = "litgraph_tuning_v1";
  const [tuning, setTuning] = useState<RetrievalTuning>({
    topK: 6,
    temperature: 0.15,
    rerank: true,
    decompose: true,
    disableThinking: true,
  });
  const savedTuningKeysRef = useRef<Set<keyof RetrievalTuning>>(new Set());
  const tuningHydratedRef = useRef(false);

  const handleSetTuning: React.Dispatch<React.SetStateAction<RetrievalTuning>> = useCallback(
    (action) => {
      setTuning((prev) => {
        const next = typeof action === "function" ? action(prev) : action;
        const clamped: RetrievalTuning = {
          ...next,
          topK: Math.min(12, Math.max(1, Number(next.topK) || 6)),
          ...(next.temperature !== undefined
            ? { temperature: Math.min(1, Math.max(0, Number(next.temperature))) }
            : {}),
          ...(next.maxContextChars !== undefined
            ? { maxContextChars: Math.min(28000, Math.max(2000, Number(next.maxContextChars))) }
            : {}),
        };
        try {
          window.localStorage.setItem(TUNING_STORAGE_KEY, JSON.stringify(clamped));
        } catch {
          /* ignore */
        }
        return clamped;
      });
    },
    []
  );

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(TUNING_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<RetrievalTuning>;
        const patch: Partial<RetrievalTuning> = {};
        if (typeof parsed.topK === "number" && Number.isFinite(parsed.topK)) {
          patch.topK = Math.min(12, Math.max(1, Math.round(parsed.topK)));
          savedTuningKeysRef.current.add("topK");
        }
        if (typeof parsed.temperature === "number" && Number.isFinite(parsed.temperature)) {
          patch.temperature = Math.min(1, Math.max(0, parsed.temperature));
          savedTuningKeysRef.current.add("temperature");
        }
        if (typeof parsed.maxContextChars === "number" && Number.isFinite(parsed.maxContextChars)) {
          patch.maxContextChars = Math.min(28000, Math.max(2000, Math.round(parsed.maxContextChars)));
          savedTuningKeysRef.current.add("maxContextChars");
        }
        if (typeof parsed.rerank === "boolean") {
          patch.rerank = parsed.rerank;
          savedTuningKeysRef.current.add("rerank");
        }
        if (typeof parsed.decompose === "boolean") {
          patch.decompose = parsed.decompose;
          savedTuningKeysRef.current.add("decompose");
        }
        if (typeof parsed.disableThinking === "boolean") {
          patch.disableThinking = parsed.disableThinking;
          savedTuningKeysRef.current.add("disableThinking");
        }
        if (Object.keys(patch).length > 0) {
          setTuning((prev) => ({ ...prev, ...patch }));
        }
      }
    } catch {
      /* ignore */
    } finally {
      tuningHydratedRef.current = true;
    }
  }, []);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [windowDragOver, setWindowDragOver] = useState(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [threads, setThreads] = useState<SavedChatThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [backendReady, setBackendReady] = useState(false);
  const [wakingLlm, setWakingLlm] = useState(false);
  const [queryTelemetry, setQueryTelemetry] = useState<QueryTelemetryState>({});
  const [ingestTelemetry, setIngestTelemetry] = useState<IngestTelemetryState>(EMPTY_INGEST);
  const [composerDocked, setComposerDocked] = useState(true);
  const [liveMessageIds, setLiveMessageIds] = useState<Set<string>>(() => new Set());
  const [libraryMessageIds, setLibraryMessageIds] = useState<Set<string>>(() => new Set());

  const paperTitleMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of corpus) {
      const pid = c.paper_id.trim().toLowerCase();
      const title = (c.title || "").trim();
      if (pid && title && title.toLowerCase() !== pid && title.toLowerCase() !== pid.replace(/\.pdf$/i, "")) {
        map[pid] = title;
      }
    }
    return map;
  }, [corpus]);

  const chatAbortRef = useRef<AbortController | null>(null);
  const composerShellRef = useRef<HTMLDivElement | null>(null);
  const sidebarFileInputRef = useRef<HTMLInputElement | null>(null);
  const ingestAbortRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const defaultsHydratedRef = useRef(false);

  useEffect(() => {
    setMuted(soundFX.isMuted());
    setProfileName(loadUserProfile().displayName);
  }, []);

  const handleSaveProfileName = useCallback((name: string) => {
    const saved = saveUserProfile({ displayName: name });
    setProfileName(saved.displayName);
  }, []);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    soundFX.setMuted(next);
  };

  const stageIncomingFiles = useCallback((files: File[]) => {
    const pdfs = files.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) return;
    setViewMode("chat");
    soundFX.playStagePlop(pdfs.length);
    setStagedFiles((prev) => {
      const map = new Map(prev.map((f) => [f.name, f]));
      pdfs.forEach((f) => map.set(f.name, f));
      return Array.from(map.values());
    });
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [st, corp, wsRes, expRes] = await Promise.all([
        getStatus(),
        getCorpus(),
        listWorkspaces().catch(() => null),
        listChatExports().catch(() => null),
      ]);
      setStatus(st);
      setStatusLoaded(true);
      setBackendReady(true);
      if (!defaultsHydratedRef.current && st.defaults && tuningHydratedRef.current) {
        defaultsHydratedRef.current = true;
        const savedKeys = savedTuningKeysRef.current;
        setTuning((prev) => ({
          ...prev,
          topK: savedKeys.has("topK") ? prev.topK : st.defaults.top_k,
          temperature: savedKeys.has("temperature") ? prev.temperature : 0.15,
          maxContextChars: savedKeys.has("maxContextChars")
            ? prev.maxContextChars
            : Math.min(28000, Math.max(2000, st.defaults.max_context_chars)),
          rerank: savedKeys.has("rerank") ? prev.rerank : st.defaults.reranker_enabled,
          decompose: savedKeys.has("decompose") ? prev.decompose : st.defaults.decompose_enabled,
          disableThinking: savedKeys.has("disableThinking")
            ? prev.disableThinking
            : st.defaults.disable_thinking,
        }));
      }
      setCorpus(corp.papers ?? []);
      if (wsRes) {
        setWorkspaces(wsRes.workspaces ?? []);
        setActiveWorkspace(wsRes.active || "default");
      }
      if (expRes) {
        setChatExports(expRes.exports ?? []);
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

  useEffect(() => {
    getHealth()
      .then(() => setBootProgress(0.6))
      .catch(() => {});
    refreshAll();
    refreshGraph();
  }, [refreshAll, refreshGraph]);

  // Fast cold-boot poll every 400ms during splash until FastAPI responds so Workspaces Home is pre-connected
  useEffect(() => {
    if (backendReady) return;
    let cancelled = false;
    const poll = () => {
      if (cancelled) return;
      getHealth().catch(() => {});
      listWorkspaces()
        .then((res) => {
          if (cancelled || !res) return;
          setWorkspaces(res.workspaces);
          setActiveWorkspace(res.active);
        })
        .catch(() => {});
      void refreshAll();
    };
    poll();
    const iv = setInterval(poll, 400);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [backendReady, refreshAll]);

  // Clear lifted wakingLlm once the engine reports online
  useEffect(() => {
    if (status?.llm_online) setWakingLlm(false);
  }, [status?.llm_online]);

  const handleWakeLlm = useCallback(async () => {
    setWakingLlm(true);
    await startLlm().catch(() => {});
    await refreshAll();
  }, [refreshAll]);

  // Hydrate persistent chat threads & findings from per-workspace user.db whenever activeWorkspace changes
  useEffect(() => {
    clearLegacyThreadStorage();
    clearLegacyFindingsStorage();
    setActiveThreadId(null);
    setMessages([]);
    setDraftQuote(null);
    setThreads([]);
    setFindings([]);
    let cancelled = false;
    Promise.all([
      listChatsApi().catch(() => ({ threads: [] })),
      listFindingsApi().catch(() => ({ findings: [] })),
    ]).then(([cRes, fRes]) => {
      if (cancelled) return;
      const loadedThreads = sortThreads(
        (cRes.threads ?? []).map((t) => ({
          id: t.id,
          title: t.title,
          updatedAt: t.updatedAt,
          pinned: Boolean(t.pinned),
          messages: sanitizeMessages((t.messages ?? []) as ChatMessage[]),
        }))
      );
      setThreads(loadedThreads);
      setFindings(
        (fRes.findings ?? []).map((f) => ({
          id: f.id,
          query: f.query,
          answer: f.answer,
          citations: f.citations ?? [],
          savedAt: f.savedAt,
        }))
      );
    });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace]);

  // Auto-save active thread to user.db whenever streaming completes or user updates messages (skip in Incognito)
  useEffect(() => {
    if (incognito || isStreaming || messages.length === 0) return;
    const hasUser = messages.some((m) => m.role === "user" && m.content.trim());
    if (!hasUser) return;
    const tid = activeThreadId ?? `th-${Date.now()}`;
    if (!activeThreadId) setActiveThreadId(tid);
    const existing = threads.find((t) => t.id === tid);
    const cleanThread: SavedChatThread = {
      id: tid,
      title: existing?.title || makeThreadTitle(messages),
      pinned: existing?.pinned ?? false,
      updatedAt: Date.now(),
      messages: sanitizeMessages(messages),
    };
    setThreads((prev) =>
      sortThreads([cleanThread, ...prev.filter((t) => t.id !== cleanThread.id)])
    );
    void upsertChatApi(cleanThread).catch(() => {});
  }, [messages, isStreaming, activeWorkspace, activeThreadId, incognito]);

  // Close 3-dots header menu and workspace quick-switcher on outside click
  useEffect(() => {
    if (!menuOpen && !wsDropdownOpen) return;
    const onDown = (e: PointerEvent) => {
      if (menuOpen && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setMenuRenaming(false);
      }
      if (wsDropdownOpen && wsDropdownRef.current && !wsDropdownRef.current.contains(e.target as Node)) {
        setWsDropdownOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menuOpen, wsDropdownOpen]);

  // Isolate PDF tabs, right sidebar state, and composer quote drafts per workspace
  const prevActiveWsRef = useRef(activeWorkspace);
  useEffect(() => {
    if (prevActiveWsRef.current === activeWorkspace) return;
    prevActiveWsRef.current = activeWorkspace;
    setOpenPdfTabs([]);
    setPdfTarget(null);
    setPdfOpen(false);
    setPdfExpanded(false);
    setRightPinned(false);
    setDraftQuote(null);
  }, [activeWorkspace]);

  const handleRenameThread = useCallback(
    (id: string, title: string) => {
      const trimmed = title.trim();
      if (!trimmed) return;
      setThreads((prev) =>
        sortThreads(prev.map((t) => (t.id === id ? { ...t, title: trimmed } : t)))
      );
      void patchChatApi(id, { title: trimmed }).catch(() => {});
    },
    []
  );

  const handleTogglePinThread = useCallback(
    (id: string) => {
      setThreads((prev) => {
        const target = prev.find((t) => t.id === id);
        if (!target) return prev;
        const nextPinned = !target.pinned;
        void patchChatApi(id, { pinned: nextPinned }).catch(() => {});
        return sortThreads(
          prev.map((t) => (t.id === id ? { ...t, pinned: nextPinned } : t))
        );
      });
    },
    []
  );

  const handleNewChat = useCallback(() => {
    chatAbortRef.current?.abort();
    setIsStreaming(false);
    setActiveThreadId(`th-${Date.now()}`);
    setMessages([]);
    setQueryTelemetry({});
  }, []);

  const handleSelectThread = useCallback(
    (id: string) => {
      const found = threads.find((t) => t.id === id);
      if (!found) return;
      chatAbortRef.current?.abort();
      setIsStreaming(false);
      setActiveThreadId(found.id);
      setMessages(found.messages);
      setQueryTelemetry({});
      setViewMode("chat");
    },
    [threads]
  );

  const handleDeleteThread = useCallback(
    (id: string) => {
      void deleteChatApi(id).catch(() => {});
      setThreads((prev) => {
        const next = sortThreads(prev.filter((t) => t.id !== id));
        if (activeThreadId === id) {
          if (next.length > 0) {
            setActiveThreadId(next[0].id);
            setMessages(next[0].messages);
          } else {
            setActiveThreadId(null);
            setMessages([]);
          }
        }
        return next;
      });
    },
    [activeThreadId]
  );

  // Adaptive status heartbeat: 400ms only during active wake or ingest, 5000ms when idle
  useEffect(() => {
    const fast = wakingLlm || ingestTelemetry.active;
    const iv = setInterval(() => {
      getStatus()
        .then((st) => {
          setStatus(st);
          setStatusLoaded(true);
        })
        .catch(() => {});
    }, fast ? 400 : 5000);
    return () => clearInterval(iv);
  }, [wakingLlm, ingestTelemetry.active]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setDrawerOpen((v) => !v);
      } else if (!inField && e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const runIngest = useCallback(
    async (
      files: File[],
      opts: { force: boolean; forceOcr?: boolean; deepScientific: boolean; origins?: Record<string, OriginRect> }
    ) => {
      const pdfs = files.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
      if (!pdfs.length) return;

      const restoreStaged = () => {
        setStagedFiles((prev) => {
          const seen = new Set(prev.map((f) => f.name.toLowerCase()));
          return [...prev, ...pdfs.filter((f) => !seen.has(f.name.toLowerCase()))];
        });
      };

      ingestAbortRef.current?.abort();
      const ctrl = new AbortController();
      ingestAbortRef.current = ctrl;

      const formData = new FormData();
      pdfs.forEach((f) => formData.append("files", f));

      setIngestTelemetry({
        active: true,
        phase: "preflight",
        currentStage: "warmup",
        totalPages: 0,
        completedPages: 0,
        pagesByFile: {},
        scannedPagesByFile: {},
        workerCount: pdfs.length,
        embeddedUnits: 0,
        totalUnits: 0,
        embeddedFiles: 0,
        totalEmbedFiles: pdfs.length,
        startedAt: Date.now(),
        elapsedSec: null,
        files: pdfs.map((f) => ({
          name: f.name,
          size: f.size,
          origin: opts.origins?.[f.name],
        })),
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
                setIngestTelemetry((prev) => {
                  const meta = ev.meta || {};
                  const metaPages = (meta.pages_by_file as Record<string, number> | undefined) ?? undefined;
                  const metaScanned = (meta.scanned_pages_by_file as Record<string, number> | undefined) ?? undefined;
                  return {
                    ...prev,
                    phase: ev.phase,
                    currentStage: ev.current_stage ?? (meta.current_stage as IngestTelemetryState["currentStage"]) ?? prev.currentStage,
                    totalPages: typeof ev.total_pages === "number" ? ev.total_pages : (typeof meta.total_pages === "number" ? meta.total_pages : prev.totalPages),
                    completedPages: typeof ev.completed_pages === "number" ? ev.completed_pages : (typeof meta.completed_pages === "number" ? meta.completed_pages : prev.completedPages),
                    workerCount: typeof ev.worker_count === "number" ? ev.worker_count : (typeof meta.worker_count === "number" ? meta.worker_count : prev.workerCount),
                    pagesByFile: metaPages ? { ...(prev.pagesByFile ?? {}), ...metaPages } : prev.pagesByFile,
                    scannedPagesByFile: metaScanned ? { ...(prev.scannedPagesByFile ?? {}), ...metaScanned } : prev.scannedPagesByFile,
                  };
                });
                if (ev.phase === "llm_restore" || ev.phase === "complete") {
                  getStatus()
                    .then((st) => setStatus(st))
                    .catch(() => {});
                }
              } else if (ev.type === "embed_progress") {
                setIngestTelemetry((prev) => ({
                  ...prev,
                  currentStage: ev.current_stage ?? "embed",
                  embeddedUnits: Math.max(prev.embeddedUnits ?? 0, ev.embedded_units),
                  totalUnits: Math.max(prev.totalUnits ?? 0, ev.total_units),
                  embeddedFiles: Math.max(prev.embeddedFiles ?? 0, ev.embedded_files),
                  totalEmbedFiles: Math.max(prev.totalEmbedFiles ?? 0, ev.total_files),
                }));
              } else if (ev.type === "paper_progress") {
                const phaseRank: Record<string, number> = {
                  ast_build: 1,
                  parsed: 2,
                  embed_index: 3,
                  delta_skip: 3,
                };
                setIngestTelemetry((prev) => {
                  const existing = prev.papers[ev.paper_id];
                  const nextRank = phaseRank[ev.phase] ?? 0;
                  const prevRank = existing ? (phaseRank[existing.phase] ?? 0) : 0;
                  const keepPhase = existing && prevRank > nextRank ? existing.phase : ev.phase;
                  const nextPagesByFile =
                    typeof ev.pages === "number" && ev.pages > 0
                      ? { ...(prev.pagesByFile ?? {}), [ev.paper_id]: ev.pages }
                      : prev.pagesByFile;
                  return {
                    ...prev,
                    currentStage: ev.current_stage ?? prev.currentStage,
                    totalPages: typeof ev.total_pages === "number" ? Math.max(prev.totalPages ?? 0, ev.total_pages) : prev.totalPages,
                    completedPages: typeof ev.completed_pages === "number" ? Math.max(prev.completedPages ?? 0, ev.completed_pages) : prev.completedPages,
                    workerCount: typeof ev.worker_count === "number" ? ev.worker_count : prev.workerCount,
                    pagesByFile: nextPagesByFile,
                    papers: {
                      ...prev.papers,
                      [ev.paper_id]: {
                        paper_id: ev.paper_id,
                        phase: keepPhase,
                        completed: Math.max(existing?.completed ?? 0, ev.completed),
                        total: Math.max(existing?.total ?? 0, ev.total),
                        pages: typeof ev.pages === "number" ? ev.pages : existing?.pages,
                        stats: ev.stats,
                      },
                    },
                  };
                });
              }
            },
            onDone: (done) => {
              setCorpus(done.corpus ?? []);
              getStatus()
                .then((st) => setStatus(st))
                .catch(() => {});
              setIngestTelemetry((prev) => ({
                ...prev,
                active: false,
                phase: "complete",
                elapsedSec: done.elapsed_s,
              }));
              setIndexedFlash(true);
              setTimeout(() => setIndexedFlash(false), 2500);
              refreshAll();
              refreshGraph();
            },
            onError: (err) => {
              restoreStaged();
              setIngestTelemetry((prev) => ({
                ...prev,
                active: false,
                phase: "complete",
                lines: [...prev.lines, `[error] ${err}`],
              }));
            },
          },
          ctrl.signal,
          { force: opts.force, deep_scientific: opts.deepScientific, force_ocr: Boolean(opts.forceOcr) }
        );
      } catch (err) {
        restoreStaged();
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

  // Dragging PDFs anywhere on the window stages them as full-size dormant figurines on the top shelf!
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
        stageIncomingFiles(dropped);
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
  }, [stageIncomingFiles]);

  const upsertPdfTab = useCallback((nextTarget: ActivePdfTarget) => {
    setOpenPdfTabs((prev) => {
      const idx = prev.findIndex(
        (t) => t.paperId.toLowerCase() === nextTarget.paperId.toLowerCase()
      );
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], ...nextTarget };
        return copy;
      }
      const next = [...prev, nextTarget];
      return next.length > 6 ? next.slice(next.length - 6) : next;
    });
  }, []);

  const handleSelectPdfTab = useCallback(
    (paperId: string) => {
      const found = openPdfTabs.find((t) => t.paperId.toLowerCase() === paperId.toLowerCase());
      if (found) {
        setViewMode("chat");
        setRightTab("pdf");
        setRightPinned(true);
        setPdfOpen(true);
        setPdfTarget(found);
      }
    },
    [openPdfTabs]
  );

  const handleClosePdfTab = useCallback(
    (paperId: string) => {
      setOpenPdfTabs((prev) => {
        const idx = prev.findIndex((t) => t.paperId.toLowerCase() === paperId.toLowerCase());
        if (idx < 0) return prev;
        const next = prev.filter((_, i) => i !== idx);
        if (pdfTarget && pdfTarget.paperId.toLowerCase() === paperId.toLowerCase()) {
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          setPdfTarget(fallback);
          if (!fallback) {
            setPdfExpanded(false);
            setPdfOpen(false);
            setRightPinned(false);
          }
        }
        return next;
      });
    },
    [pdfTarget]
  );

  const handleAskFromSelection = useCallback((formattedQuote: string) => {
    setDraftQuote({ id: Date.now(), text: formattedQuote });
  }, []);

  const handleSend = useCallback(
    async (query: string, historyOverride?: ChatMessage[]) => {
      chatAbortRef.current?.abort();
      const ctrl = new AbortController();
      chatAbortRef.current = ctrl;

      const userId = `u-${Date.now()}`;
      const asstId = `a-${Date.now() + 1}`;
      const mintedTid = activeThreadId ?? `th-${Date.now()}`;
      if (!activeThreadId && !incognito) setActiveThreadId(mintedTid);
      const baseMessages = historyOverride ?? messages;
      const history = baseMessages
        .filter((m) => !m.isStreaming && m.content.trim())
        .slice(-16)
        .map((m) => ({ role: m.role, content: m.content }));

      setLiveMessageIds((prev) => {
        const next = new Set(prev);
        next.add(asstId);
        return next;
      });
      setMessages((prev) => {
        const source = historyOverride ?? prev;
        return [
          ...source.map((m) => (m.followups ? { ...m, followups: undefined } : m)),
          { id: userId, role: "user", content: query, createdAt: Date.now(), dockedFromComposer: true },
          { id: asstId, role: "assistant", content: "", createdAt: Date.now(), isStreaming: true, telemetry: {} },
        ];
      });
      setQueryTelemetry({});
      setIsStreaming(true);

      let streamedAnswer = "";
      let streamedRecords: EvidenceRecord[] = [];
      let hadAbstain = false;
      let receivedFollowups = false;
      let streamMode = "";

      const applyTelemetry = (ev: ChatTelemetryEvent) => {
        if (ev.type === "abstain") hadAbstain = true;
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
            top_k: tuning.topK,
            temperature: tuning.temperature ?? 0.15,
            max_context_chars:
              tuning.maxContextChars !== undefined
                ? Math.min(28000, Math.max(2000, tuning.maxContextChars))
                : status?.defaults.max_context_chars !== undefined
                  ? Math.min(28000, Math.max(2000, status.defaults.max_context_chars))
                  : undefined,
            rerank: tuning.rerank,
            decompose: tuning.decompose,
            disable_thinking: tuning.disableThinking,
          },
          {
            onTelemetry: applyTelemetry,
            onMeta: (meta) => {
              streamMode = String(meta.mode || "").toUpperCase();
              const isLib =
                streamMode === "LIBRARY" || Boolean((meta as unknown as Record<string, unknown>).is_library);
              if (isLib) {
                setLibraryMessageIds((prev) => {
                  const next = new Set(prev);
                  next.add(asstId);
                  return next;
                });
              }
              streamedRecords = meta.records ?? [];
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === asstId
                    ? { ...m, records: meta.records, evidence_map: meta.evidence_map }
                    : m
                )
              );
            },
            onToken: (tok) => {
              streamedAnswer += tok;
              setMessages((prev) =>
                prev.map((m) => (m.id === asstId ? { ...m, content: m.content + tok } : m))
              );
            },
            onFollowups: (list) => {
              const cleaned = list.filter(Boolean).slice(0, 3);
              if (!cleaned.length) return;
              receivedFollowups = true;
              setMessages((prev) =>
                prev.map((m) => (m.id === asstId ? { ...m, followups: cleaned } : m))
              );
            },
            onDone: (done) => {
              if (done.validated_text) {
                streamedAnswer = done.validated_text;
              }
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === asstId
                    ? {
                        ...m,
                        content: done.validated_text ?? m.content,
                        citation_warnings: done.citation_warnings,
                        isStreaming: false,
                        elapsedMs: done.elapsed_ms,
                      }
                    : m
                )
              );
              const trimmed = streamedAnswer.trim();
              const isRefusal = REFUSAL_TEXT_RE.test(trimmed);
              if (!receivedFollowups && trimmed.length > 40 && !hadAbstain && !isRefusal && streamMode !== "CHAT") {
                getFollowups({ query, answer: trimmed, records: streamedRecords })
                  .then((res) => {
                    const list = (res.followups ?? []).filter(Boolean).slice(0, 3);
                    if (!list.length) return;
                    setMessages((prev) =>
                      prev.map((m) => (m.id === asstId ? { ...m, followups: list } : m))
                    );
                  })
                  .catch(() => {});
              }

              // Auto-generate clean 3-5 word title on the first completed turn
              if (!incognito && baseMessages.filter((m) => m.role === "assistant").length === 0 && trimmed.length > 10) {
                const targetTid = mintedTid;
                generateChatTitle(query, trimmed)
                  .then(({ title }) => {
                    if (!title) return;
                    setThreads((prev) =>
                      sortThreads(prev.map((t) => (t.id === targetTid ? { ...t, title } : t)))
                    );
                    void patchChatApi(targetTid, { title }).catch(() => {});
                  })
                  .catch(() => {});
              }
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
    [messages, status, tuning]
  );

  const handleTargetReady = useCallback((triggerId: number) => {
    if (pendingSparkTimerRef.current) {
      clearTimeout(pendingSparkTimerRef.current);
      pendingSparkTimerRef.current = null;
    }
    setPendingSpark((cur) => {
      if (cur && cur.id === triggerId) {
        setSparkFlight(cur);
        return null;
      }
      return cur;
    });
  }, []);

  const handleEditLastPrompt = useCallback(
    (userMsgId: string, updatedQuery: string) => {
      const q = updatedQuery.trim();
      if (!q) return;
      chatAbortRef.current?.abort();
      const idx = messages.findIndex((m) => m.id === userMsgId);
      if (idx < 0) return;
      const truncated = messages.slice(0, idx);
      handleSend(q, truncated);
    },
    [messages, handleSend]
  );

  // Citation Click -> Open PDF & Locate -> Target Ready -> Spark Flies & Lands -> BBox + Spotlight
  const handleCitationClick = useCallback(
    async (
      rawPaperId: string,
      page: number,
      fromRect: DOMRect,
      quote?: string,
      explicitRec?: EvidenceRecord
    ) => {
      const cleaned = cleanPaperFilename(rawPaperId);
      const exactCorpusMatch =
        corpus.find((p) => p.paper_id.toLowerCase() === cleaned.toLowerCase())?.paper_id ??
        corpus.find((p) =>
          p.paper_id.toLowerCase().includes(cleaned.replace(/\.pdf$/i, "").toLowerCase())
        )?.paper_id ??
        cleaned;

      const flightId = Date.now();
      if (pendingSparkTimerRef.current) {
        clearTimeout(pendingSparkTimerRef.current);
        pendingSparkTimerRef.current = null;
      }
      setSparkLandedId(0);
      setSparkFlight(null);
      setPendingSpark({
        id: flightId,
        fromX: fromRect.left + fromRect.width * 0.5,
        fromY: fromRect.top + fromRect.height * 0.5,
        paperId: exactCorpusMatch,
        page,
      });
      pendingSparkTimerRef.current = setTimeout(() => {
        handleTargetReady(flightId);
      }, 900);

      setViewMode("chat");
      setRightTab("pdf");
      setRightPinned(true);
      setPdfOpen(true);

      const fallbackRec =
        explicitRec ??
        [...messages]
          .reverse()
          .flatMap((m) => m.records ?? [])
          .find(
            (r) =>
              r.paper_id.toLowerCase() === exactCorpusMatch.toLowerCase() && r.page_no === page
          );

      const initialTarget: ActivePdfTarget = {
        paperId: exactCorpusMatch,
        page,
        highlightPage: page,
        bbox: fallbackRec?.bbox?.length === 4 ? fallbackRec.bbox : null,
        snippet: quote ?? fallbackRec?.text?.slice(0, 160),
        spotlightTriggerId: flightId,
        locateDone: false,
      };
      setPdfTarget(initialTarget);
      upsertPdfTab(initialTarget);

      try {
        const loc = await locatePdfSnippet(
          exactCorpusMatch,
          page,
          fallbackRec?.text ?? quote ?? "",
          fallbackRec?.bbox ?? null,
          { quote: quote ?? undefined }
        );
        const resolvedPage = loc.page_no || page;
        const resolvedTarget: ActivePdfTarget = {
          paperId: exactCorpusMatch,
          page: resolvedPage,
          highlightPage: resolvedPage,
          bbox: loc.bbox ?? (fallbackRec?.bbox?.length === 4 ? fallbackRec.bbox : null),
          subBboxesNorm: loc.sub_bboxes_norm,
          matchedText: loc.matched_text,
          matchScore: loc.match_score,
          snippet: quote,
          spotlightTriggerId: flightId,
          locateDone: true,
        };
        setPdfTarget(resolvedTarget);
        upsertPdfTab(resolvedTarget);
      } catch {
        setPdfTarget((prev) =>
          prev && prev.spotlightTriggerId === flightId ? { ...prev, locateDone: true } : prev
        );
      }
    },
    [corpus, messages, handleTargetReady, upsertPdfTab]
  );

  const handleSwitchWorkspace = async (id: string) => {
    const wsName = workspaces.find((w) => w.id === id)?.name ?? id;
    setNoticeBanner(null);
    setOpeningWorkspaceId(id);
    try {
      await switchWorkspace(id);
      setActiveThreadId(null);
      setMessages([]);
      setDraftQuote(null);
      setPdfTarget(null);
      setPdfOpen(false);
      setPdfExpanded(false);
      await refreshAll();
      await refreshGraph();
      setNoticeBanner(`Opened ${wsName}`);
      setTimeout(() => setNoticeBanner((cur) => (cur === `Opened ${wsName}` ? null : cur)), 2200);
    } catch {
      setNoticeBanner(`Failed to open ${wsName}`);
      setTimeout(() => setNoticeBanner((cur) => (cur === `Failed to open ${wsName}` ? null : cur)), 3000);
    } finally {
      setOpeningWorkspaceId(null);
    }
  };

  useEffect(() => {
    const t = window.setTimeout(() => {
      void warmupPdfWorker();
    }, 1200);
    return () => window.clearTimeout(t);
  }, []);

  // Staggered prefetch of first 2 unique cited PDFs from latest assistant turn
  useEffect(() => {
    if (isStreaming || messages.length === 0) return;
    const lastAsst = [...messages].reverse().find((m) => m.role === "assistant" && !m.isStreaming);
    if (!lastAsst?.records?.length) return;
    const uniq: string[] = [];
    for (const r of lastAsst.records) {
      const pid = (r.paper_id ?? "").trim();
      if (pid && pid.toLowerCase().endsWith(".pdf") && !uniq.includes(pid)) {
        uniq.push(pid);
        if (uniq.length >= 2) break;
      }
    }
    const timers = uniq.map((pid, idx) =>
      window.setTimeout(() => prefetchPdfUrl(pdfUrl(pid)), idx * 250)
    );
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [isStreaming, messages]);

  // Clear background flag & auto-refresh Corpus/Graph when ingest finishes or LLM comes back online post-ingest
  useEffect(() => {
    const wasActive = prevIngestActiveRef.current;
    const isNowActive = ingestTelemetry.active;
    prevIngestActiveRef.current = isNowActive;
    if (wasActive && !isNowActive) {
      setIngestBackgrounded(false);
      setIngestPillOpen(false);
      postIngestRefreshPendingRef.current = true;
      void (async () => {
        await refreshAll();
        await refreshGraph();
        setNoticeBanner("Indexed PDFs are now visible in Corpus & Graph");
        setTimeout(
          () => setNoticeBanner((cur) => (cur?.startsWith("Indexed PDFs") ? null : cur)),
          4000
        );
      })();
      const safety = window.setTimeout(() => {
        void refreshAll();
        void refreshGraph();
      }, 1200);
      return () => window.clearTimeout(safety);
    }
  }, [ingestTelemetry.active, refreshAll, refreshGraph]);

  useEffect(() => {
    const wasOnline = prevLlmOnlineRef.current;
    const isOnline = Boolean(status?.llm_online);
    prevLlmOnlineRef.current = isOnline;
    if (!wasOnline && isOnline && postIngestRefreshPendingRef.current) {
      postIngestRefreshPendingRef.current = false;
      void refreshAll();
      void refreshGraph();
      setNoticeBanner("Indexing & model reload complete — Corpus & Graph updated");
      setTimeout(
        () => setNoticeBanner((cur) => (cur?.startsWith("Indexing & model reload") ? null : cur)),
        4000
      );
    }
  }, [status?.llm_online, refreshAll, refreshGraph]);

  const handleCreateWorkspace = async (name: string) => {
    if (!backendReady) {
      setNoticeBanner("Starting local engine — try again in a moment");
      setTimeout(() => setNoticeBanner((cur) => (cur?.startsWith("Starting local engine") ? null : cur)), 2500);
      return;
    }
    if (creatingWorkspace) return;
    setCreatingWorkspace(true);
    setNoticeBanner(`Creating ${name}…`);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        createWorkspace(name, "", false),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Timed out after 12s")), 12000);
        }),
      ]);
      await refreshAll();
      setNoticeBanner(`Created workspace "${name}"`);
      setTimeout(
        () => setNoticeBanner((cur) => (cur === `Created workspace "${name}"` ? null : cur)),
        2500
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not create workspace";
      setNoticeBanner(`Failed to create ${name}: ${msg}`);
      setTimeout(
        () => setNoticeBanner((cur) => (cur?.startsWith(`Failed to create ${name}`) ? null : cur)),
        3500
      );
    } finally {
      if (timer) clearTimeout(timer);
      setCreatingWorkspace(false);
    }
  };

  const handleDeleteWorkspace = async (id: string) => {
    const wsName = workspaces.find((w) => w.id === id)?.name ?? id;
    setDeletingWorkspaceId(id);
    try {
      await deleteWorkspace(id);
      setMessages([]);
      setPdfTarget(null);
      setPdfOpen(false);
      setPdfExpanded(false);
      await refreshAll();
      await refreshGraph();
      setNoticeBanner(`Deleted ${wsName}`);
      setTimeout(() => setNoticeBanner((cur) => (cur === `Deleted ${wsName}` ? null : cur)), 2500);
    } catch {
      setNoticeBanner(`Failed to delete ${wsName}`);
      setTimeout(() => setNoticeBanner((cur) => (cur === `Failed to delete ${wsName}` ? null : cur)), 3000);
    } finally {
      setDeletingWorkspaceId(null);
    }
  };

  const handleClearCorpus = async () => {
    if (clearingCorpus) return;
    setClearingCorpus(true);
    setNoticeBanner("Clearing corpus & resetting local index…");
    try {
      const res = await clearCorpus();
      setPdfTarget(null);
      setPdfOpen(false);
      setPdfExpanded(false);
      await refreshAll();
      await refreshGraph();
      soundFX.playSoftClick();
      setNoticeBanner(`Cleared ${res.removed_files} paper${res.removed_files === 1 ? "" : "s"} from workspace.`);
      setTimeout(() => setNoticeBanner(null), 2600);
    } catch {
      setNoticeBanner("Could not clear corpus.");
      setTimeout(() => setNoticeBanner(null), 2600);
    } finally {
      setClearingCorpus(false);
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
      const body =
        typeof res.content === "string" ? res.content : JSON.stringify(res.content, null, 2);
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

  const handleDownloadChatPdf = useCallback(async () => {
    if (messages.length === 0) {
      setNoticeBanner("No messages in this conversation to export.");
      setTimeout(() => setNoticeBanner(null), 2400);
      return;
    }
    const activeTitle =
      threads.find((t) => t.id === activeThreadId)?.title ?? makeThreadTitle(messages);
    try {
      setNoticeBanner("Generating PDF export…");
      const item = await exportChatPdf(
        activeTitle,
        messages.map((m) => ({ role: m.role, content: m.content }))
      );
      const expRes = await listChatExports().catch(() => null);
      if (expRes) setChatExports(expRes.exports ?? []);
      const a = document.createElement("a");
      a.href = exportPdfUrl(item.filename);
      a.download = item.filename;
      a.click();
      setNoticeBanner(`Saved & downloaded ${item.filename}`);
      setTimeout(() => setNoticeBanner(null), 3200);
    } catch {
      setNoticeBanner("Could not export chat as PDF.");
      setTimeout(() => setNoticeBanner(null), 2800);
    }
  }, [messages, threads, activeThreadId]);

  const handleOpenExport = useCallback(
    (item: ChatExportItem) => {
      const target: ActivePdfTarget = {
        paperId: item.filename,
        page: 1,
        pdfUrlOverride: exportPdfUrl(item.filename),
      };
      setViewMode("chat");
      setPdfTarget(target);
      upsertPdfTab(target);
      setRightTab("pdf");
      setRightPinned(true);
      setPdfOpen(true);
    },
    [upsertPdfTab]
  );

  const handleDeleteExport = useCallback(
    async (filename: string) => {
      try {
        await deleteChatExport(filename);
        setChatExports((prev) => prev.filter((e) => e.filename !== filename));
        handleClosePdfTab(filename);
      } catch {
        /* ignore */
      }
    },
    [handleClosePdfTab]
  );

  const handleTogglePinFinding = useCallback(
    (msg: ChatMessage, userQuery: string) => {
      const citations = Array.from(
        new Set(
          (msg.records ?? [])
            .map((r) => `${r.paper_id} p.${r.page_no}`)
            .slice(0, 8)
        )
      );
      let pinned = false;
      setFindings((prev) => {
        const exists = prev.some((f) => f.id === msg.id);
        pinned = !exists;
        if (exists) {
          void deleteFindingApi(msg.id).catch(() => {});
          return prev.filter((f) => f.id !== msg.id);
        }
        const created: PinnedFinding = {
          id: msg.id,
          query: userQuery,
          answer: msg.content,
          citations,
          savedAt: Date.now(),
        };
        void upsertFindingApi({ ...created, threadId: activeThreadId }).catch(() => {});
        return [created, ...prev];
      });
      soundFX.playSoftClick();
      setNoticeBanner(pinned ? "Pinned to workspace Findings" : "Removed from Findings");
      setTimeout(() => setNoticeBanner(null), 1800);
    },
    [activeThreadId]
  );

  const handleRemoveFinding = useCallback((id: string) => {
    setFindings((prev) => prev.filter((f) => f.id !== id));
    void deleteFindingApi(id).catch(() => {});
  }, []);

  const handleExportFindingsBrief = useCallback(async () => {
    if (findings.length === 0) return;
    try {
      setNoticeBanner("Exporting Findings brief…");
      const briefMessages = findings.flatMap((f) => [
        { role: "user", content: f.query || "Pinned finding" },
        { role: "assistant", content: f.answer },
      ]);
      const item = await exportChatPdf("Research Findings Brief", briefMessages);
      const expRes = await listChatExports().catch(() => null);
      if (expRes) setChatExports(expRes.exports ?? []);
      const a = document.createElement("a");
      a.href = exportPdfUrl(item.filename);
      a.download = item.filename;
      a.click();
      handleOpenExport(item);
      setNoticeBanner(`Saved & opened ${item.filename}`);
      setTimeout(() => setNoticeBanner(null), 2800);
    } catch {
      setNoticeBanner("Could not export Findings brief.");
      setTimeout(() => setNoticeBanner(null), 2600);
    }
  }, [findings, handleOpenExport]);

  const handleToggleLlm = async () => {
    try {
      if (status?.llm_online) await stopLlm();
      else await startLlm();
      await refreshAll();
    } catch {
      /* ignore */
    }
  };

  // Standby balloons & composer lift stripped: composer stays anchored permanently at the bottom
  const composerStandby = false;
  const activeWsName =
    workspaces.find((w) => w.id === activeWorkspace)?.name ?? activeWorkspace;
  const activeThreadObj = threads.find((t) => t.id === activeThreadId) ?? null;
  const rightPanelExpanded = rightPinned || pdfExpanded;

  return (
    <div className="relative flex h-screen w-screen flex-col overflow-hidden bg-transparent">
      <ThemeShaderBackground />
      <input
        ref={sidebarFileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) stageIncomingFiles(files);
          e.currentTarget.value = "";
        }}
      />
      <OnyxLitgraphPreloader
        progress={bootProgress}
        forceOpen={replayBoot}
        onPhaseChange={setBootPhase}
        onHandoffStart={() => setBootPhase("handoff")}
        onComplete={() => setReplayBoot(false)}
      />

      {/* App Chrome Wrapper: invisible during preloader orbit/unify/reveal so zero UI bleeds behind launcher */}
      <div
        className={`relative flex min-h-0 flex-1 flex-col ${
          bootPhase === "handoff" || bootPhase === "done"
            ? "opacity-100 transition-opacity duration-500 ease-out"
            : "pointer-events-none select-none opacity-0"
        }`}
      >
      {/* Minimal Floating Top Bar */}
      <header className="lg-glass-panel relative z-30 flex h-12 shrink-0 items-center justify-between gap-3 border-b px-4">
        {openingWorkspaceId && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-transparent">
            <div className="h-full w-1/2 animate-pulse rounded-full bg-gradient-to-r from-transparent via-[#7aa2ff] to-transparent" />
          </div>
        )}
        {/* Left: Brand serif Home button + active workspace badge */}
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => transitionViewMode((v) => (v === "home" ? "chat" : "home"))}
            className="flex shrink-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            title={viewMode === "home" ? "Return to chat" : "Workspaces home"}
          >
            <span className="font-serif text-[17px] font-normal tracking-[-0.015em]">
              LitGraph
            </span>
            <Home className="h-3.5 w-3.5 opacity-70" />
          </button>

          {viewMode === "chat" && (
            <div ref={wsDropdownRef} className="relative hidden items-center gap-1.5 sm:flex">
              <span className="select-none text-xs text-[var(--text-muted)]">/</span>
              <button
                type="button"
                onClick={() => setWsDropdownOpen((v) => !v)}
                className="inline-flex max-w-[180px] cursor-pointer items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                title="Switch workspace"
              >
                <span className="truncate">{activeWsName}</span>
                <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
              </button>

              <AnimatePresence>
                {wsDropdownOpen && (
                  <motion.div
                    initial={{ opacity: 0, y: 4, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 4, scale: 0.97 }}
                    transition={{ duration: 0.14 }}
                    className="absolute left-2 top-8 z-50 w-56 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/98 p-1 shadow-2xl backdrop-blur-xl"
                  >
                    <div className="max-h-60 overflow-y-auto">
                      {workspaces.map((ws) => {
                        const isCur = ws.id === activeWorkspace;
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            onClick={async () => {
                              setWsDropdownOpen(false);
                              if (!isCur) await handleSwitchWorkspace(ws.id);
                            }}
                            className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                              isCur
                                ? "bg-[#4949fe]/18 text-[var(--text-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            <span className="truncate font-medium">{ws.name}</span>
                            <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                              {ws.paper_count}p
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="my-1 h-px bg-[var(--border-subtle)]" />
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const n = wsCreateDraft.trim();
                        if (!n || wsCreatingInline) return;
                        setWsCreatingInline(true);
                        try {
                          await handleCreateWorkspace(n);
                          setWsCreateDraft("");
                          setWsDropdownOpen(false);
                        } finally {
                          setWsCreatingInline(false);
                        }
                      }}
                      className="flex items-center gap-1 px-1.5 py-1"
                    >
                      <input
                        value={wsCreateDraft}
                        disabled={wsCreatingInline}
                        onChange={(e) => setWsCreateDraft(e.target.value)}
                        placeholder="+ New workspace…"
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[#949cfe]/55 disabled:opacity-50"
                      />
                      {wsCreatingInline && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#949cfe]" />}
                    </form>
                    <button
                      type="button"
                      onClick={() => {
                        setWsDropdownOpen(false);
                        transitionViewMode("home");
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Home className="h-3.5 w-3.5 opacity-70" />
                      <span>View all workspaces</span>
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </div>

        {/* Center: Command Search Bar */}
        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          className="flex w-full max-w-md cursor-pointer items-center justify-between gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-1.5 text-xs text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Search className="h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
            <span className="truncate">Search papers, chats, commands…</span>
          </span>
          <span className="hidden shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] sm:inline-flex">
            <Command className="h-2.5 w-2.5" /> K
          </span>
        </button>

        {/* Right: Background Ingest Pill · LLM Status · 3-Dots Menu */}
        <div className="flex shrink-0 items-center gap-1.5">
          {((ingestTelemetry.active && ingestBackgrounded) || (ingestTelemetry.active && !balloonStageActive) || indexedFlash) && (
            <div className="relative hidden sm:block">
              <button
                type="button"
                onClick={() => {
                  if (ingestTelemetry.active) setIngestPillOpen((v) => !v);
                }}
                className="flex cursor-pointer items-center gap-1.5 rounded-full border border-[#949cfe]/40 bg-[#4949fe]/12 px-2.5 py-1 font-mono text-[11px] text-[#4949fe] dark:text-[#cedffc]"
                title={ingestTelemetry.active ? "View indexing progress" : "Indexing complete"}
              >
                {ingestTelemetry.active ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>
                      {ingestTelemetry.phase === "llm_restore"
                        ? "Restoring LLM…"
                        : `Indexing ${Object.keys(ingestTelemetry.papers).length}/${Math.max(1, ingestTelemetry.files.length)}…`}
                    </span>
                  </>
                ) : (
                  <span>Indexed ✓</span>
                )}
              </button>

              {ingestTelemetry.active && ingestPillOpen && (
                <div className="absolute right-0 top-full z-[90] mt-2 w-72 rounded-xl border border-[var(--border-strong)] bg-white p-3 shadow-2xl dark:bg-[#0d0c1e]">
                  <div className="mb-2 flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                    <span>{ingestTelemetry.phase || "Indexing"}</span>
                    <span>
                      {Object.keys(ingestTelemetry.papers).length}/{Math.max(1, ingestTelemetry.files.length)}
                    </span>
                  </div>
                  <div className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5 text-xs">
                    {ingestTelemetry.files.map((f) => {
                      const doneStats = ingestTelemetry.papers[f.name];
                      const statusLabel =
                        doneStats?.phase === "embed_index" || doneStats?.phase === "delta_skip"
                          ? "Indexed ✓"
                          : doneStats?.phase === "parsed"
                            ? "Parsed"
                            : ingestTelemetry.phase === "odl_parse" || ingestTelemetry.phase === "ast_build"
                              ? "Parsing"
                              : ingestTelemetry.phase === "embed_index"
                                ? "Indexing"
                                : "Queued";
                      return (
                        <div
                          key={f.name}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-subtle)] px-2 py-1"
                        >
                          <span className="truncate font-mono text-[11px] text-[var(--text-primary)]">
                            {f.name}
                          </span>
                          <span
                            className={`shrink-0 font-mono text-[10px] ${
                              doneStats ? "text-emerald-500" : "text-[#949cfe]"
                            }`}
                          >
                            {statusLabel}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIngestPillOpen(false);
                      setIngestBackgrounded(false);
                    }}
                    className="mt-2.5 flex w-full cursor-pointer items-center justify-center rounded-lg border border-[#949cfe]/45 bg-[#4949fe]/15 px-3 py-1.5 font-mono text-[11px] text-[#4949fe] transition-colors hover:bg-[#4949fe]/25 dark:text-[#cedffc]"
                  >
                    Show Archery Theatre
                  </button>
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={handleToggleLlm}
            title={status?.llm_online ? "Local LLM online — click to sleep" : "Local LLM standby — click to wake"}
            className={`hidden cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors sm:flex ${
              wakingLlm
                ? "border-amber-400/45 bg-amber-500/12 text-amber-700 dark:text-amber-200"
                : status?.llm_online
                  ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-200 hover:bg-emerald-500/20"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-200 hover:bg-amber-500/20"
            }`}
          >
            {wakingLlm ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  status?.llm_online ? "bg-emerald-500 dark:bg-emerald-400" : "bg-amber-500 dark:bg-amber-400"
                }`}
              />
            )}
            <span>{wakingLlm ? "Waking" : status?.llm_online ? "Online" : "Standby"}</span>
          </button>

          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => {
                setMenuOpen((v) => !v);
                setMenuRenaming(false);
              }}
              title="Chat actions"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-subtle)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <MoreVertical className="h-3.5 w-3.5" />
            </button>

            <AnimatePresence>
              {menuOpen && (
                <motion.div
                  initial={{ opacity: 0, y: 4, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 4, scale: 0.97 }}
                  transition={{ duration: 0.14 }}
                  className="absolute right-0 top-10 z-[90] w-52 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-white p-1 shadow-2xl dark:bg-[#0d0c1e]"
                >
                  {menuRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (activeThreadId && menuRenameDraft.trim()) {
                          handleRenameThread(activeThreadId, menuRenameDraft);
                        }
                        setMenuRenaming(false);
                        setMenuOpen(false);
                      }}
                      className="flex items-center gap-1 p-1.5"
                    >
                      <input
                        autoFocus
                        value={menuRenameDraft}
                        onChange={(e) => setMenuRenameDraft(e.target.value)}
                        placeholder="Chat title…"
                        className="min-w-0 flex-1 rounded-md border border-[#949cfe]/55 bg-[var(--bg-subtle)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none"
                      />
                      <button
                        type="submit"
                        className="cursor-pointer rounded-md bg-[#4949fe]/25 px-2 py-1 font-mono text-[11px] text-[#cedffc]"
                      >
                        Save
                      </button>
                    </form>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={!activeThreadObj}
                        onClick={() => {
                          if (!activeThreadObj) return;
                          setMenuRenameDraft(activeThreadObj.title);
                          setMenuRenaming(true);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <Pencil className="h-3.5 w-3.5" /> Rename
                      </button>
                      <button
                        type="button"
                        disabled={!activeThreadObj}
                        onClick={() => {
                          if (activeThreadObj) handleTogglePinThread(activeThreadObj.id);
                          setMenuOpen(false);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        {activeThreadObj?.pinned ? (
                          <>
                            <PinOff className="h-3.5 w-3.5" /> Unpin
                          </>
                        ) : (
                          <>
                            <Pin className="h-3.5 w-3.5" /> Pin
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          handleDownloadChatPdf();
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                      >
                        <Download className="h-3.5 w-3.5" /> Download as PDF
                      </button>
                      <div className="my-1 h-px bg-[var(--border-subtle)]" />
                      <button
                        type="button"
                        disabled={!activeThreadObj}
                        onClick={() => {
                          if (activeThreadObj) handleDeleteThread(activeThreadObj.id);
                          setMenuOpen(false);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-rose-300 hover:bg-rose-500/12 disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Delete
                      </button>
                    </>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </header>

      {/* Main Spatial Workbench */}
      {viewMode === "home" ? (
        <div className="relative z-10 flex min-h-0 flex-1 overflow-hidden">
          <PaneErrorBoundary name="Workspaces Home">
            <WorkspacesHome
              workspaces={workspaces}
              activeWorkspace={activeWorkspace}
              profileName={profileName}
              backendReady={backendReady}
              creatingWorkspace={creatingWorkspace}
              openingWorkspaceId={openingWorkspaceId}
              deletingWorkspaceId={deletingWorkspaceId}
              hideOrb={bootPhase !== "done"}
              orbFromRectRef={orbFromRectRef}
              onSaveProfileName={handleSaveProfileName}
              onSelectWorkspace={async (wsId) => {
                if (typeof document !== "undefined") {
                  orbFromRectRef.current =
                    document.querySelector<HTMLElement>("[data-orb-anchor]")?.getBoundingClientRect() ?? null;
                }
                if (wsId !== activeWorkspace) {
                  await handleSwitchWorkspace(wsId);
                }
                setViewMode("chat");
              }}
              onCreateWorkspace={async (name) => {
                await handleCreateWorkspace(name);
              }}
              onDeleteWorkspace={handleDeleteWorkspace}
            />
          </PaneErrorBoundary>
        </div>
      ) : (
      <div
        className={`relative z-10 flex min-h-0 flex-1 ${
          balloonStageActive || composerStandby ? "overflow-visible" : "overflow-hidden"
        }`}
      >
        <LitgraphSidebar
          open={sidebarOpen}
          setOpen={setSidebarOpen}
          pinned={sidebarPinned}
          setPinned={setSidebarPinned}
          corpus={corpus}
          chatExports={chatExports}
          onOpenExport={handleOpenExport}
          onDeleteExport={handleDeleteExport}
          findings={findings}
          onExportFindings={handleExportFindingsBrief}
          onRemoveFinding={handleRemoveFinding}
          stagedCount={stagedFiles.length}
          workspaces={workspaces}
          activeWorkspace={activeWorkspace}
          activePaperId={pdfTarget?.paperId ?? null}
          profileName={profileName}
          status={status}
          tuning={tuning}
          setTuning={setTuning}
          onStageFiles={stageIncomingFiles}
          onAddPdfs={() => sidebarFileInputRef.current?.click()}
          onOpenPaper={(pid) => {
            setViewMode("chat");
            const t: ActivePdfTarget = { paperId: pid, page: 1 };
            setPdfTarget(t);
            upsertPdfTab(t);
            setRightTab("pdf");
            setRightPinned(true);
            setPdfOpen(true);
          }}
          onDeletePaper={async (pid) => {
            try {
              await deletePaper(pid);
              handleClosePdfTab(pid);
              await refreshAll();
              await refreshGraph();
            } catch {
              /* ignore */
            }
          }}
          clearingCorpus={clearingCorpus}
          onClearCorpus={handleClearCorpus}
          onNewChat={handleNewChat}
          threads={threads}
          activeThreadId={activeThreadId}
          onSelectThread={handleSelectThread}
          onRenameThread={handleRenameThread}
          onTogglePinThread={handleTogglePinThread}
          onDeleteThread={handleDeleteThread}
          onSwitchWorkspace={handleSwitchWorkspace}
          onCreateWorkspace={handleCreateWorkspace}
          onDeleteWorkspace={handleDeleteWorkspace}
          onExportMatrix={handleExportMatrix}
          onExportBibtex={handleExportBibtex}
          onSyncCache={async () => {
            await syncCache().catch(() => {});
            await refreshAll();
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />

        {/* Right Column: Horizontal Top Staged Figurine Shelf + Main Workbench / Graph */}
        <div
          className={`relative flex min-w-0 flex-1 flex-col ${
            balloonStageActive || composerStandby ? "overflow-visible" : "overflow-hidden"
          }`}
        >
          <StagedFigurineShelf
            files={stagedFiles}
            indexedNames={new Set(corpus.map((c) => c.paper_id.toLowerCase()))}
            deepScientific={deepScientific}
            setDeepScientific={setDeepScientific}
            forceParse={forceParse}
            setForceParse={setForceParse}
            forceOcr={forceOcr}
            setForceOcr={setForceOcr}
            ingestActive={ingestTelemetry.active}
            onRemoveFile={(name) =>
              setStagedFiles((prev) => prev.filter((f) => f.name !== name))
            }
            onClearAll={() => setStagedFiles([])}
            onStartIngest={(origins) => {
              const indexedSet = new Set(corpus.map((c) => c.paper_id.toLowerCase()));
              const newFiles = forceParse
                ? [...stagedFiles]
                : stagedFiles.filter((f) => !indexedSet.has(f.name.toLowerCase()));
              setStagedFiles([]);
              if (newFiles.length === 0) {
                soundFX.playSoftClick();
                setNoticeBanner("All selected PDFs are already indexed in this workspace.");
                setTimeout(() => setNoticeBanner(null), 3200);
                syncCache().then(() => refreshAll()).catch(() => {});
                return;
              }
              runIngest(newFiles, { force: forceParse, forceOcr, deepScientific, origins });
            }}
          />

          <AnimatePresence>
            {noticeBanner && (
              <motion.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="pointer-events-none absolute left-1/2 top-3 z-40 -translate-x-1/2 rounded-full border border-[#949cfe]/35 bg-[#0b0a1b]/95 px-4 py-1.5 font-mono text-xs text-[#cedffc] shadow-xl backdrop-blur-xl"
              >
                <span className="inline-flex items-center gap-2">{clearingCorpus && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#949cfe]" />}{noticeBanner}</span>
              </motion.div>
            )}
          </AnimatePresence>

          <main
            className={`relative flex min-h-0 flex-1 bg-transparent ${
              balloonStageActive || composerStandby ? "overflow-visible" : "overflow-hidden"
            }`}
          >
            <PaneErrorBoundary name="Chat Panel">
              <ChatPanel
                messages={messages}
                isStreaming={isStreaming}
                liveMessageIds={liveMessageIds}
                libraryMessageIds={libraryMessageIds}
                corpusCount={corpus.length}
                corpus={corpus}
                bootPhase={bootPhase}
                activePdfPaperId={pdfOpen || rightPinned ? pdfTarget?.paperId ?? null : null}
                activePdfPage={pdfOpen || rightPinned ? pdfTarget?.page ?? null : null}
                composerDocked={composerDocked}
                composerAirborne={balloonStageActive && !ingestBackgrounded}
                composerStandby={composerStandby}
                hideComposerForBgIngest={ingestTelemetry.active && ingestBackgrounded}
                composerShellRef={composerShellRef}
                llmActive={Boolean(status?.llm_online)}
                wakingLlm={wakingLlm}
                backendReady={backendReady}
                onWakeLlm={handleWakeLlm}
                hideEmptyState={(balloonStageActive || ingestTelemetry.active) && !ingestBackgrounded}
                ingestBackgrounded={ingestBackgrounded}
                hideTopRightPill={menuOpen}
                hideOrb={bootPhase !== "done"}
                orbFromRectRef={orbFromRectRef}
                incognito={incognito}
                profileName={profileName}
                activeWorkspace={activeWorkspace}
                ttsVoice={ttsVoice}
                sttModel={sttModel}
                autoReadReplies={autoReadReplies}
                onNewChat={handleNewChat}
                onToggleIncognito={() => setIncognito((v) => !v)}
                pinnedFindingIds={new Set(findings.map((f) => f.id))}
                onTogglePinFinding={handleTogglePinFinding}
                onStageFiles={stageIncomingFiles}
                onSend={handleSend}
                onStop={() => chatAbortRef.current?.abort()}
                onCitationClick={handleCitationClick}
                draftQuote={draftQuote}
                onAskFromSelection={handleAskFromSelection}
                onEditLastPrompt={handleEditLastPrompt}
              />
            </PaneErrorBoundary>
            <BalloonArcheryIngest
              ingest={ingestTelemetry}
              backgrounded={ingestBackgrounded}
              hiddenInBackground={ingestBackgrounded}
              onBackground={() => setIngestBackgrounded(true)}
              onClearBackground={() => setIngestBackgrounded(false)}
              deepScientific={ingestTelemetry.deepScientific}
              llmOnline={Boolean(status?.llm_online)}
              statusLoaded={statusLoaded}
              workbenchActive={false}
              composerShellRef={composerShellRef}
              onComposerDockedChange={setComposerDocked}
              onStageActiveChange={setBalloonStageActive}
              onStartLlm={handleWakeLlm}
            />

            {/* Right Sidebar: true normal flex-flow resizing pane (no hover overlap) */}
            <div
              className={
                pdfExpanded
                  ? "lg-glass-drawer absolute inset-0 z-40 flex h-full w-full flex-col overflow-hidden"
                  : rightPinned
                    ? "lg-glass-panel relative flex h-full w-[48%] min-w-[460px] max-w-[820px] shrink-0 flex-col overflow-hidden border-l transition-[width] duration-300 ease-out"
                    : "lg-glass-panel relative flex h-full w-[44px] shrink-0 flex-col items-center gap-2 overflow-hidden border-l py-3 transition-[width] duration-300 ease-out"
              }
            >
              <div className={rightPanelExpanded ? "flex h-full w-full flex-col overflow-hidden" : "flex flex-col items-center gap-2"}>
              {!rightPanelExpanded ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRightTab("pdf");
                      setRightPinned(true);
                      setPdfOpen(true);
                    }}
                    title="Open PDF Reader"
                    className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg transition-colors ${
                      rightTab === "pdf"
                        ? "bg-[#4949fe]/18 text-[#4949fe] dark:text-[#cedffc]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <FileText className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRightTab("graph");
                      setRightPinned(true);
                      refreshGraph();
                    }}
                    title="Open Knowledge Graph"
                    className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg transition-colors ${
                      rightTab === "graph"
                        ? "bg-[#4949fe]/18 text-[#4949fe] dark:text-[#cedffc]"
                        : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Network className="h-4 w-4" />
                  </button>
                </>
              ) : (
                <div className="min-h-0 flex-1 overflow-hidden">
                  {rightTab === "pdf" ? (
                    <PaneErrorBoundary name="PDF Reader">
                      <PdfInspector
                        target={pdfTarget}
                        openTabs={openPdfTabs}
                        availablePapers={corpus.map((c) => c.paper_id)}
                        paperTitleMap={paperTitleMap}
                        sparkLandedId={sparkLandedId}
                        expanded={pdfExpanded}
                        hideHeader
                        onToggleExpand={() => setPdfExpanded((v) => !v)}
                        onSwitchToGraph={() => {
                          setRightTab("graph");
                          setRightPinned(true);
                          refreshGraph();
                        }}
                        onOpenPaper={(pid, pg = 1) => {
                          const t: ActivePdfTarget = { paperId: pid, page: pg };
                          upsertPdfTab(t);
                          setPdfTarget(t);
                          setRightTab("pdf");
                          setRightPinned(true);
                          setPdfOpen(true);
                        }}
                        onSelectTab={handleSelectPdfTab}
                        onCloseTab={handleClosePdfTab}
                        onAskFromSelection={handleAskFromSelection}
                        onPageChange={(pg) =>
                          setPdfTarget((prev) => {
                            if (!prev) return prev;
                            const next = { ...prev, page: pg };
                            upsertPdfTab(next);
                            return next;
                          })
                        }
                        onTargetReady={handleTargetReady}
                        onClose={() => {
                          setPdfExpanded(false);
                          setRightPinned(false);
                          setPdfOpen(false);
                        }}
                      />
                    </PaneErrorBoundary>
                  ) : (
                    <PaneErrorBoundary name="Knowledge Graph">
                      <GraphExplorer
                        graph={graph}
                        activeSurvivors={queryTelemetry.rerank?.survivors ?? []}
                        expanded={pdfExpanded}
                        onToggleExpand={() => setPdfExpanded((v) => !v)}
                        onClose={() => {
                          setPdfExpanded(false);
                          setRightPinned(false);
                          setPdfOpen(false);
                        }}
                        hasPdfTabs={openPdfTabs.length > 0}
                        onSwitchToPdf={() => {
                          setRightTab("pdf");
                          setRightPinned(true);
                          setPdfOpen(true);
                        }}
                        onRefresh={refreshGraph}
                        onOpenInReader={(pid) => {
                          const t: ActivePdfTarget = { paperId: pid, page: 1 };
                          setPdfTarget(t);
                          upsertPdfTab(t);
                          setRightTab("pdf");
                          setRightPinned(true);
                          setPdfOpen(true);
                        }}
                      />
                    </PaneErrorBoundary>
                  )}
                </div>
              )}
              </div>
            </div>
          </main>
        </div>
      </div>
      )}

      {/* Full-Window Drag-and-Drop Overlay */}
      <AnimatePresence>
        {windowDragOver && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="pointer-events-none fixed inset-0 z-[100] flex items-center justify-center bg-[#050410]/70 backdrop-blur-md"
          >
            <div className="rounded-3xl border border-[#949cfe]/40 bg-[#0b0a1b]/95 px-12 py-10 text-center shadow-2xl">
              <Upload className="mx-auto mb-3 h-9 w-9 text-[#949cfe]" />
              <div className="text-base font-semibold text-[var(--text-primary)]">
                Drop PDFs onto the Top Staging Shelf
              </div>
              <div className="mt-1 font-mono text-xs text-[var(--text-muted)]">
                Inspect dormant figurines, then press Parse &amp; Ingest · Esc to cancel
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      </div>
      {/* End App Chrome Wrapper */}

      <CitationSpark
        flight={sparkFlight}
        onLand={(id) => setSparkLandedId(id)}
        onDone={(id) => setSparkFlight((prev) => (prev?.id === id ? null : prev))}
      />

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
        onToggleRightReader={() => {
          setRightTab("pdf");
          setRightPinned((p) => !p);
          setPdfOpen((v) => !v);
        }}
        onToggleGraphView={() => {
          setRightTab((t) => (t === "graph" ? "pdf" : "graph"));
          setRightPinned(true);
          refreshGraph();
        }}
        onToggleDeepScientific={() => setDeepScientific((v) => !v)}
        onToggleDrawer={() => setDrawerOpen((v) => !v)}
        onReplayBoot={() => setReplayBoot(true)}
        onToggleLlm={handleToggleLlm}
        onOpenPaper={(pid) => {
          setViewMode("chat");
          const t: ActivePdfTarget = { paperId: pid, page: 1 };
          setPdfTarget(t);
          upsertPdfTab(t);
          setRightTab("pdf");
          setRightPinned(true);
          setPdfOpen(true);
        }}
      />

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        profileName={profileName}
        onSaveProfileName={handleSaveProfileName}
        corpusCount={corpus.length}
        onExportMatrix={handleExportMatrix}
        onExportBibtex={handleExportBibtex}
        muted={muted}
        onToggleMute={toggleMute}
        status={status}
        tuning={tuning}
        setTuning={handleSetTuning}
        onOpenDiagnostics={() => setDrawerOpen(true)}
        ttsVoice={ttsVoice}
        onChangeTtsVoice={(v) => {
          setTtsVoice(v);
          try {
            window.localStorage.setItem("litgraph_tts_voice", v);
          } catch {
            /* ignore */
          }
        }}
        sttModel={sttModel}
        onChangeSttModel={(m) => {
          setSttModel(m);
          try {
            window.localStorage.setItem("litgraph_stt_model", m);
          } catch {
            /* ignore */
          }
        }}
        autoReadReplies={autoReadReplies}
        onToggleAutoRead={() =>
          setAutoReadReplies((prev) => {
            const next = !prev;
            try {
              window.localStorage.setItem("litgraph_auto_read", next ? "1" : "0");
            } catch {
              /* ignore */
            }
            return next;
          })
        }
      />

      <ShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />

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