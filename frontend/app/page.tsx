"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Database,
  FileText,
  Flame,
  MessageSquarePlus,
  Network,
  Plus,
  Sliders,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import {
  getCorpus,
  getStatus,
  locatePdfSnippet,
  startLlm,
  stopHybrid,
  stopLlm,
  streamChat,
  type CorpusItem,
  type EvidenceRecord,
  type StatusResponse,
} from "@/lib/api";
import { ChatPanel, type ChatMessage } from "@/components/chat-panel";
import { DiagnosticsModal } from "@/components/diagnostics-modal";
import { GraphExplorer } from "@/components/graph-explorer";
import { PdfInspector } from "@/components/pdf-inspector";
import { Sidebar, type SavedSessionSummary, type TuningState } from "@/components/sidebar";

const STORAGE_KEY = "litgraph_sessions_v3";

interface StoredSession {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
  focusedPaperId: string | null;
}

export default function LitGraphWorkspace() {
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"pdf" | "graph">("pdf");
  const [diagOpen, setDiagOpen] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [llmBusy, setLlmBusy] = useState(false);

  const [globalDrag, setGlobalDrag] = useState(false);
  const dragDepthRef = useRef(0);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);

  const clearGlobalDrag = useCallback(() => {
    dragDepthRef.current = 0;
    setGlobalDrag(false);
  }, []);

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
  const [activeSection, setActiveSection] = useState("");
  const [pageHits, setPageHits] = useState<EvidenceRecord[]>([]);

  // Restore saved sessions from localStorage on mount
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

  // Persist active chat thread to localStorage whenever messages settle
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

  const handleNewChat = () => {
    abortRef.current?.abort();
    setActiveSessionId(`s-${Date.now()}`);
    setMessages([]);
    setInput("");
    setFocusedPaperId(null);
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
    if (id === activeSessionId) {
      handleNewChat();
    }
  };

  const sessionSummaries: SavedSessionSummary[] = sessions.map((s) => ({
    id: s.id,
    title: s.title,
    updatedAt: s.updatedAt,
    messageCount: s.messages.length,
  }));

  const refreshAll = useCallback(async () => {
    try {
      const [st, cp] = await Promise.all([getStatus(), getCorpus()]);
      setStatus(st);
      setCorpus((prev) => {
        // Auto-focus a newly uploaded single PDF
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
    } catch {
      // Backend might still be booting
    }
  }, [messages.length]);

  useEffect(() => {
    void refreshAll();
    const id = setInterval(() => {
      void getStatus()
        .then(setStatus)
        .catch(() => {});
    }, 10000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Esc closes drawers, popovers & drag overlay back to pure 1-window chat view
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        clearGlobalDrag();
        setLeftOpen(false);
        setRightOpen(false);
        setTuningOpen(false);
        setDiagOpen(false);
      }
    };
    const onDragEnd = () => clearGlobalDrag();
    const onBlur = () => clearGlobalDrag();
    const onVisibilityChange = () => {
      if (document.hidden) clearGlobalDrag();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [clearGlobalDrag]);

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
      setRightTab("graph");
      openRightDrawer(true);
      return;
    }
    setRightTab("pdf");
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
    setActiveSection(section ?? "");
    if (siblingRecords) setPageHits(siblingRecords);

    if (snippet && snippet.trim().length >= 4) {
      void locatePdfSnippet(paperId, pageNo, snippet, fallback)
        .then((res) => {
          if (res.bbox && res.bbox.length === 4) {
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
    setRightTab("pdf");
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
          onMeta: (meta) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? { ...m, meta, statusText: undefined } : m))
            );
            // Keep right drawer closed unless user clicks; cache first real PDF hit metadata only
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
              const next = prev.map((m) => (m.id === assistantId ? { ...m, done, streaming: false } : m));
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
                  void locatePdfSnippet(matched?.paper_id ?? pid, pno, snip, matched?.bbox ?? null)
                    .then((res) => {
                      if (res.bbox && res.bbox.length === 4) {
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

  return (
    <div
      className="relative flex h-screen w-screen flex-col overflow-hidden bg-[#090b10]"
      onDragEnter={(e) => {
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
        if (!hasFiles) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setGlobalDrag(true);
      }}
      onDragOver={(e) => {
        const hasFiles = Array.from(e.dataTransfer?.types ?? []).includes("Files");
        if (!hasFiles) return;
        e.preventDefault();
        setGlobalDrag(true);
      }}
      onDragLeave={(e) => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (!e.relatedTarget || dragDepthRef.current === 0) {
          clearGlobalDrag();
        }
      }}
      onDragEnd={() => {
        clearGlobalDrag();
      }}
      onDrop={(e) => {
        clearGlobalDrag();
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        const pdfs = Array.from(e.dataTransfer.files).filter((f) =>
          f.name.toLowerCase().endsWith(".pdf")
        );
        if (pdfs.length) {
          setQueuedFiles(pdfs);
          setLeftOpen(true);
        }
      }}
    >
      {/* Global drag-and-drop overlay */}
      {globalDrag && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#090b10]/85 backdrop-blur-sm"
          onClick={clearGlobalDrag}
        >
          <div className="pointer-events-none rounded-2xl border-2 border-dashed border-cyan-400 bg-cyan-500/10 px-10 py-8 text-center">
            <Upload className="mx-auto mb-2 h-8 w-8 text-cyan-300" />
            <p className="text-sm font-semibold text-white">Drop PDF(s) to queue for ingestion</p>
            <p className="mt-1 text-xs text-zinc-400">Opens Library drawer automatically · Click or press Esc to dismiss</p>
          </div>
        </div>
      )}

      {/* Slim Top Header Bar */}
      <header className="relative z-40 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#11151f]/90 px-4 backdrop-blur-md">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-500/20 ring-1 ring-indigo-400/35">
            <Sparkles className="h-3.5 w-3.5 text-indigo-300" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-white">LitGraph</span>

          <span className="mx-1 h-4 w-px bg-white/10" />

          <button
            onClick={() => openLeftDrawer(!leftOpen)}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium ring-1 transition ${
              leftOpen
                ? "bg-indigo-500/20 text-indigo-200 ring-indigo-400/35"
                : "bg-white/5 text-zinc-300 ring-white/10 hover:bg-white/10"
            }`}
          >
            <Database className="h-3.5 w-3.5 text-emerald-400" />
            Library ({corpus.length})
          </button>

          <button
            onClick={() => openLeftDrawer(true)}
            className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10"
            title="Upload PDF"
          >
            <Plus className="h-3.5 w-3.5 text-cyan-400" />
            PDF
          </button>

          <button
            onClick={handleNewChat}
            className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2.5 py-1 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10"
            title="Start a new chat thread"
          >
            <MessageSquarePlus className="h-3.5 w-3.5 text-indigo-300" />
            New Chat
          </button>
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          {status?.hybrid_warm_online && (
            <button
              onClick={() => void handleFinishBatch()}
              className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-200 ring-1 ring-amber-400/35 hover:bg-amber-500/30"
              title="Stop warm HybridServer and reload LLM"
            >
              <Flame className="h-3 w-3" />
              Warm Hybrid
            </button>
          )}

          {/* Clickable Sleep/Wake LLM pill */}
          <button
            onClick={() => void handleToggleLlm()}
            disabled={llmBusy}
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ring-1 transition disabled:opacity-50 ${
              status?.llm_online
                ? "bg-emerald-500/15 text-emerald-200 ring-emerald-400/30 hover:bg-emerald-500/25"
                : "bg-white/5 text-zinc-300 ring-white/10 hover:bg-white/10"
            }`}
            title={
              status?.llm_online
                ? "Click to sleep LLM and free VRAM immediately"
                : "LLM is sleeping (lazy-loads on prompt). Click to wake now."
            }
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status?.llm_online ? "bg-emerald-400" : "bg-zinc-500"
              }`}
            />
            {llmBusy ? "..." : status?.llm_online ? "LLM: Online" : "LLM: Sleeping"}
          </button>

          <button
            onClick={() => {
              const nextOpen = rightTab === "graph" ? !rightOpen : true;
              setRightTab("graph");
              openRightDrawer(nextOpen);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium ring-1 transition ${
              rightOpen && rightTab === "graph"
                ? "bg-cyan-500/20 text-cyan-200 ring-cyan-400/35"
                : "bg-white/5 text-zinc-200 ring-white/10 hover:bg-white/10"
            }`}
          >
            <Network className="h-3.5 w-3.5 text-cyan-400" />
            Graph
          </button>

          <button
            onClick={() => setTuningOpen((v) => !v)}
            className={`rounded-lg p-1.5 ring-1 transition ${
              tuningOpen
                ? "bg-indigo-500/20 text-indigo-200 ring-indigo-400/35"
                : "bg-white/5 text-zinc-300 ring-white/10 hover:bg-white/10"
            }`}
            title="Retrieval & LLM Tuning"
          >
            <Sliders className="h-3.5 w-3.5" />
          </button>

          <button
            onClick={() => setDiagOpen(true)}
            className="rounded-lg bg-white/5 p-1.5 text-zinc-300 ring-1 ring-white/10 transition hover:bg-white/10"
            title="Diagnostics & Telemetry"
          >
            <Activity className="h-3.5 w-3.5 text-cyan-400" />
          </button>
        </div>

        {/* Compact Tuning Popover */}
        {tuningOpen && (
          <div className="absolute right-4 top-14 z-50 w-72 space-y-3 rounded-xl border border-white/10 bg-[#11151f]/98 p-4 text-xs text-zinc-200 shadow-2xl backdrop-blur-xl">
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
                className="w-full accent-indigo-500"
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
                className="w-full accent-indigo-500"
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
                className="w-full accent-indigo-500"
              />
            </div>
            <label className="flex items-center justify-between">
              <span>Cross-encoder reranker</span>
              <input
                type="checkbox"
                checked={tuning.rerank}
                onChange={(e) => setTuning({ ...tuning, rerank: e.target.checked })}
                className="accent-indigo-500"
              />
            </label>
            <label className="flex items-center justify-between">
              <span>Sub-query decomposition</span>
              <input
                type="checkbox"
                checked={tuning.decompose}
                onChange={(e) => setTuning({ ...tuning, decompose: e.target.checked })}
                className="accent-indigo-500"
              />
            </label>
            <label className="flex items-center justify-between">
              <span>Strip &lt;think&gt; blocks</span>
              <input
                type="checkbox"
                checked={tuning.disableThinking}
                onChange={(e) => setTuning({ ...tuning, disableThinking: e.target.checked })}
                className="accent-indigo-500"
              />
            </label>
          </div>
        )}
      </header>

      {/* Main 1-Window Non-Overlapping Flex Workspace */}
      <main className="flex min-h-0 flex-1 overflow-hidden">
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
        />

        <div className="flex h-full min-w-[360px] flex-1 flex-col overflow-hidden">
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
          />
        </div>

        {/* Right In-Flow Inspector Panel (PDF / Graph) */}
        {rightOpen && (
          <section className="flex h-full w-[46%] min-w-[400px] max-w-[680px] shrink-0 flex-col overflow-hidden border-l border-white/10 bg-[#11151f]/90 backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-white/10 bg-black/25 px-3 py-2">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setRightTab("pdf")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    rightTab === "pdf"
                      ? "bg-indigo-500/20 text-indigo-200 ring-1 ring-indigo-400/35"
                      : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"
                  }`}
                >
                  <FileText className="h-3.5 w-3.5" />
                  PDF Inspector
                </button>
                <button
                  onClick={() => setRightTab("graph")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    rightTab === "graph"
                      ? "bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/35"
                      : "text-zinc-400 hover:bg-white/5 hover:text-zinc-200"
                  }`}
                >
                  <Network className="h-3.5 w-3.5" />
                  Knowledge Graph
                </button>
              </div>
              <button
                onClick={() => setRightOpen(false)}
                className="rounded-md p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white"
                title="Close drawer (Esc)"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1">
              {rightTab === "pdf" ? (
                <PdfInspector
                  paperId={activePaperId}
                  pageNo={activePage}
                  activeBbox={activeBbox}
                  activeBboxes={activeBboxes}
                  activeSection={activeSection}
                  pageHits={pageHits}
                  onPageChange={setActivePage}
                  onFocusHit={(hit) =>
                    handleOpenCitation(hit.paper_id, hit.page_no, hit.bbox, hit.section, pageHits)
                  }
                />
              ) : (
                <GraphExplorer
                  refreshToken={graphRefresh}
                  onOpenPdf={(pid) => handleSelectPaper(pid)}
                  onPrefillQuery={(q) => {
                    setInput(q);
                    setRightOpen(false);
                  }}
                />
              )}
            </div>
          </section>
        )}
      </main>

      <DiagnosticsModal open={diagOpen} onClose={() => setDiagOpen(false)} />
    </div>
  );
}
