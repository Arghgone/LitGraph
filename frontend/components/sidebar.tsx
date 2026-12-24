"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Flame,
  MessageSquare,
  PanelLeftClose,
  RefreshCw,
  Sliders,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  clearCorpus,
  deletePaper,
  streamIngest,
  syncCache,
  type CorpusItem,
  type IngestDoneEvent,
  type IngestTypedEvent,
  type StatusResponse,
} from "@/lib/api";

export interface SavedSessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
}

export interface TuningState {
  topK: number;
  maxContextChars: number;
  temperature: number;
  rerank: boolean;
  decompose: boolean;
  disableThinking: boolean;
}

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  status: StatusResponse | null;
  corpus: CorpusItem[];
  activePaperId: string | null;
  queuedFiles?: File[];
  onConsumeQueuedFiles?: () => void;
  sessions?: SavedSessionSummary[];
  activeSessionId?: string | null;
  onSelectSession?: (id: string) => void;
  onDeleteSession?: (id: string) => void;
  tuning: TuningState;
  onTuningChange: (next: TuningState) => void;
  onSelectPaper: (paperId: string) => void;
  onPaperDeleted?: (paperId: string) => void;
  onClearChat: () => void;
  onRefreshAll: () => Promise<void>;
  onFinishBatch: () => Promise<void>;
  deepScientific?: boolean;
  onIngestStart?: (files: File[]) => void;
  onIngestEvent?: (ev: IngestTypedEvent) => void;
  onIngestLine?: (line: string) => void;
  onIngestDone?: (done: IngestDoneEvent) => void;
  onIngestError?: (msg: string) => void;
}

export function Sidebar({
  open,
  onClose,
  status,
  corpus,
  activePaperId,
  queuedFiles,
  onConsumeQueuedFiles,
  sessions = [],
  activeSessionId = null,
  onSelectSession,
  onDeleteSession,
  tuning,
  onTuningChange,
  onSelectPaper,
  onPaperDeleted,
  onClearChat,
  onRefreshAll,
  onFinishBatch,
  deepScientific = false,
  onIngestStart,
  onIngestEvent,
  onIngestLine,
  onIngestDone,
  onIngestError,
}: SidebarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);

  const [modeChoice, setModeChoice] = useState<"auto" | "local" | "hybrid">("auto");
  const [hybridMode, setHybridMode] = useState<"auto" | "full">("auto");
  const [useOcr, setUseOcr] = useState(false);
  const [vramSwap, setVramSwap] = useState<boolean>(true);
  const [keepHybridWarm, setKeepHybridWarm] = useState(false);
  const [verboseLogs, setVerboseLogs] = useState(true);

  const [ingesting, setIngesting] = useState(false);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logsOpen, setLogsOpen] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [chatsOpen, setChatsOpen] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  useEffect(() => {
    if (!queuedFiles || queuedFiles.length === 0) return;
    setSelectedFiles((prev) => {
      const seen = new Set(prev.map((f) => f.name));
      return [...prev, ...queuedFiles.filter((f) => !seen.has(f.name))];
    });
    onConsumeQueuedFiles?.();
  }, [queuedFiles, onConsumeQueuedFiles]);

  if (!open) return null;

  const resolvedMode = modeChoice === "auto" ? status?.parser_mode ?? "hybrid" : modeChoice;

  const addFiles = (files: FileList | null) => {
    if (!files) return;
    const pdfs = Array.from(files).filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) return;
    setSelectedFiles((prev) => {
      const seen = new Set(prev.map((f) => f.name));
      return [...prev, ...pdfs.filter((f) => !seen.has(f.name))];
    });
  };

  const handleIngest = async () => {
    if (!selectedFiles.length || ingesting) return;
    setIngesting(true);
    setLogsOpen(true);
    const startMsg = `[+  0.00s] Uploading ${selectedFiles.length} PDF(s)...`;
    setLogLines([startMsg]);
    onIngestStart?.(selectedFiles);
    onIngestLine?.(startMsg);

    const form = new FormData();
    for (const f of selectedFiles) form.append("files", f);
    form.append("mode", modeChoice);
    form.append("hybrid_mode", hybridMode);
    form.append("ocr", String(useOcr));
    form.append("vram_swap", String(resolvedMode === "hybrid" ? vramSwap : false));
    form.append("keep_hybrid_warm", String(resolvedMode === "hybrid" ? keepHybridWarm : false));
    form.append("deep_scientific", String(deepScientific));
    form.append("verbose", String(verboseLogs));

    try {
      await streamIngest(
        form,
        {
          onLog: (line) => {
            setLogLines((prev) => [...prev.slice(-120), line]);
            onIngestLine?.(line);
          },
          onEvent: (ev) => onIngestEvent?.(ev),
          onDone: async (done) => {
            const doneLine = `[done] rc=${done.returncode} elapsed=${done.elapsed_s}s corpus=${done.corpus.length}`;
            setLogLines((prev) => [...prev, doneLine]);
            onIngestLine?.(doneLine);
            onIngestDone?.(done);
            setSelectedFiles([]);
            await onRefreshAll();
          },
          onError: (msg) => {
            setLogLines((prev) => [...prev, `[error] ${msg}`]);
            onIngestError?.(msg);
          },
        },
        undefined,
        { deep_scientific: deepScientific }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLogLines((prev) => [...prev, `[error] ${msg}`]);
      onIngestError?.(msg);
    } finally {
      setIngesting(false);
    }
  };

  const handleSync = async () => {
    setBusyAction("sync");
    try {
      await syncCache();
      await onRefreshAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteOne = async (paperId: string) => {
    setBusyAction(paperId);
    try {
      await deletePaper(paperId);
      setConfirmDeleteId(null);
      onPaperDeleted?.(paperId);
      await onRefreshAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleWipe = async () => {
    setBusyAction("wipe");
    try {
      await clearCorpus();
      setConfirmWipe(false);
      await onRefreshAll();
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col overflow-hidden border-r border-white/10 bg-[#11151f]/90 backdrop-blur-md">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
          <Upload className="h-3.5 w-3.5 text-cyan-400" />
          Ingest &amp; Corpus
        </div>
        <button
          onClick={onClose}
          className="rounded-md p-1 text-zinc-400 transition hover:bg-white/10 hover:text-white"
          title="Collapse sidebar"
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 py-3 space-y-4">
        {/* Dropzone */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
          onClick={() => inputRef.current?.click()}
          className={`cursor-pointer rounded-xl border border-dashed p-3.5 text-center transition ${
            dragging
              ? "border-cyan-400 bg-cyan-500/10"
              : "border-white/15 bg-black/20 hover:border-white/30 hover:bg-white/[0.03]"
          }`}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".pdf,application/pdf"
            multiple
            className="hidden"
            onChange={(e) => addFiles(e.target.files)}
          />
          <Upload className="mx-auto mb-1.5 h-4 w-4 text-zinc-400" />
          <p className="text-xs font-medium text-zinc-200">Drop PDFs or click to browse</p>
          <p className="mt-0.5 text-[11px] text-zinc-500">Single JVM batch parse</p>
        </div>

        {selectedFiles.length > 0 && (
          <div className="space-y-1.5">
            {selectedFiles.map((f) => (
              <div
                key={f.name}
                className="flex items-center justify-between gap-2 rounded-lg bg-white/5 px-2.5 py-1.5 text-[11px] text-zinc-200 ring-1 ring-white/10"
              >
                <span className="truncate">{f.name}</span>
                <button
                  onClick={() => setSelectedFiles((prev) => prev.filter((x) => x.name !== f.name))}
                  className="text-zinc-500 hover:text-rose-300"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Parser options */}
        <div className="space-y-2.5 rounded-xl border border-white/10 bg-black/20 p-3">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                Parser Mode
              </label>
              <select
                value={modeChoice}
                onChange={(e) => setModeChoice(e.target.value as "auto" | "local" | "hybrid")}
                className="w-full rounded-lg border border-white/10 bg-[#0d111a] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-indigo-400"
              >
                <option value="auto">auto ({status?.parser_mode ?? "hybrid"})</option>
                <option value="hybrid">hybrid (Docling)</option>
                <option value="local">local (Java)</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                Hybrid Strategy
              </label>
              <select
                value={hybridMode}
                disabled={resolvedMode !== "hybrid"}
                onChange={(e) => setHybridMode(e.target.value as "auto" | "full")}
                className="w-full rounded-lg border border-white/10 bg-[#0d111a] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-indigo-400 disabled:opacity-40"
              >
                <option value="auto">auto triage</option>
                <option value="full">full docling</option>
              </select>
            </div>
          </div>

          <div className="space-y-1.5 text-xs text-zinc-300">
            <label className="flex items-center justify-between gap-2">
              <span className={resolvedMode !== "hybrid" ? "text-zinc-500" : ""}>Force OCR (scanned)</span>
              <input
                type="checkbox"
                checked={useOcr}
                disabled={resolvedMode !== "hybrid"}
                onChange={(e) => setUseOcr(e.target.checked)}
                className="accent-indigo-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span>VRAM swap (evict LLM)</span>
              <input
                type="checkbox"
                checked={vramSwap}
                onChange={(e) => setVramSwap(e.target.checked)}
                className="accent-indigo-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className={resolvedMode !== "hybrid" ? "text-zinc-500" : ""}>Keep HybridServer warm</span>
              <input
                type="checkbox"
                checked={keepHybridWarm}
                disabled={resolvedMode !== "hybrid"}
                onChange={(e) => setKeepHybridWarm(e.target.checked)}
                className="accent-amber-500"
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span>Verbose logs</span>
              <input
                type="checkbox"
                checked={verboseLogs}
                onChange={(e) => setVerboseLogs(e.target.checked)}
                className="accent-indigo-500"
              />
            </label>
          </div>

          <button
            onClick={handleIngest}
            disabled={!selectedFiles.length || ingesting}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-500 px-3 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {ingesting ? (
              <>
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                Parsing &amp; Indexing...
              </>
            ) : (
              <>
                <Upload className="h-3.5 w-3.5" />
                Parse &amp; Index Batch
              </>
            )}
          </button>

          {status?.hybrid_warm_online && (
            <button
              onClick={onFinishBatch}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-1.5 text-xs font-medium text-amber-200 ring-1 ring-amber-400/30 transition hover:bg-amber-500/30"
            >
              <Flame className="h-3.5 w-3.5" />
              Finish Batch &amp; Reload LLM
            </button>
          )}
        </div>

        {/* Live ingest log */}
        {logLines.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-[#090b10]">
            <button
              onClick={() => setLogsOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2 text-[11px] font-medium text-zinc-300"
            >
              <span className="flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5 text-cyan-400" />
                Ingest Log ({logLines.length})
              </span>
              {logsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
            {logsOpen && (
              <pre className="max-h-44 overflow-auto border-t border-white/10 px-2.5 py-2 font-mono text-[10px] leading-relaxed text-zinc-400">
                {logLines.join("\n")}
              </pre>
            )}
          </div>
        )}

        {/* Retrieval & LLM tuning */}
        <div className="rounded-xl border border-white/10 bg-black/20">
          <button
            onClick={() => setTuningOpen((v) => !v)}
            className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-300"
          >
            <span className="flex items-center gap-1.5">
              <Sliders className="h-3.5 w-3.5 text-indigo-400" />
              Retrieval &amp; LLM Tuning
            </span>
            {tuningOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
          {tuningOpen && (
            <div className="space-y-3 border-t border-white/10 px-3 py-2.5 text-xs text-zinc-300">
              <div>
                <div className="mb-1 flex justify-between text-[11px] text-zinc-400">
                  <span>Top-K chunks</span>
                  <span className="font-mono text-zinc-200">{tuning.topK}</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={12}
                  step={1}
                  value={tuning.topK}
                  onChange={(e) => onTuningChange({ ...tuning, topK: Number(e.target.value) })}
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
                  onChange={(e) => onTuningChange({ ...tuning, maxContextChars: Number(e.target.value) })}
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
                  onChange={(e) => onTuningChange({ ...tuning, temperature: Number(e.target.value) })}
                  className="w-full accent-indigo-500"
                />
              </div>
              <label className="flex items-center justify-between gap-2">
                <span>Cross-encoder reranker</span>
                <input
                  type="checkbox"
                  checked={tuning.rerank}
                  onChange={(e) => onTuningChange({ ...tuning, rerank: e.target.checked })}
                  className="accent-indigo-500"
                />
              </label>
              <label className="flex items-center justify-between gap-2">
                <span>Sub-query decomposition</span>
                <input
                  type="checkbox"
                  checked={tuning.decompose}
                  onChange={(e) => onTuningChange({ ...tuning, decompose: e.target.checked })}
                  className="accent-indigo-500"
                />
              </label>
              <label className="flex items-center justify-between gap-2">
                <span>Strip &lt;think&gt; blocks</span>
                <input
                  type="checkbox"
                  checked={tuning.disableThinking}
                  onChange={(e) => onTuningChange({ ...tuning, disableThinking: e.target.checked })}
                  className="accent-indigo-500"
                />
              </label>
            </div>
          )}
        </div>

        {/* Recent Chats */}
        {sessions.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-black/20">
            <button
              onClick={() => setChatsOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-300"
            >
              <span className="flex items-center gap-1.5">
                <MessageSquare className="h-3.5 w-3.5 text-cyan-400" />
                Recent Chats ({sessions.length})
              </span>
              {chatsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
            {chatsOpen && (
              <div className="space-y-1 border-t border-white/10 p-2 max-h-44 overflow-y-auto">
                {sessions.map((s) => {
                  const isActive = s.id === activeSessionId;
                  return (
                    <div
                      key={s.id}
                      className={`group flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-xs transition ${
                        isActive ? "bg-indigo-500/20 text-indigo-100" : "text-zinc-300 hover:bg-white/5"
                      }`}
                    >
                      <button
                        onClick={() => onSelectSession?.(s.id)}
                        className="min-w-0 flex-1 truncate text-left"
                        title={s.title}
                      >
                        {s.title}
                      </button>
                      {onDeleteSession && (
                        <button
                          onClick={() => onDeleteSession(s.id)}
                          className="shrink-0 rounded p-0.5 text-zinc-500 opacity-0 transition hover:bg-white/10 hover:text-rose-300 group-hover:opacity-100"
                          title="Delete chat"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Indexed Corpus */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-1">
            <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              <Database className="h-3.5 w-3.5 text-emerald-400" />
              Indexed Corpus ({corpus.length})
            </span>
          </div>
          {corpus.length === 0 ? (
            <p className="rounded-lg border border-white/5 bg-black/20 px-3 py-2.5 text-xs text-zinc-500">
              No PDFs uploaded yet.
            </p>
          ) : (
            <div className="space-y-1">
              {corpus.map((item) => {
                const isActive = item.paper_id === activePaperId;
                const confirming = confirmDeleteId === item.paper_id;
                return (
                  <div
                    key={item.paper_id}
                    className={`group rounded-lg border px-2.5 py-2 transition ${
                      isActive
                        ? "border-indigo-400/50 bg-indigo-500/15"
                        : "border-white/5 bg-black/20 hover:border-white/15 hover:bg-white/[0.04]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <button
                        onClick={() => onSelectPaper(item.paper_id)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                        <span className="truncate text-xs font-medium text-zinc-100">{item.paper_id}</span>
                      </button>
                      {confirming ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            onClick={() => void handleDeleteOne(item.paper_id)}
                            disabled={busyAction === item.paper_id}
                            className="rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-500"
                          >
                            Del
                          </button>
                          <button
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded bg-white/10 px-1 py-0.5 text-[10px] text-zinc-300"
                          >
                            No
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setConfirmDeleteId(item.paper_id)}
                          className="shrink-0 rounded p-1 text-zinc-500 opacity-0 transition hover:bg-white/10 hover:text-rose-300 group-hover:opacity-100"
                          title={`Delete ${item.paper_id}`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[10px] text-zinc-400">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono uppercase ${
                          item.parser_mode === "hybrid"
                            ? "bg-indigo-500/20 text-indigo-300"
                            : "bg-emerald-500/15 text-emerald-300"
                        }`}
                      >
                        {item.parser_mode}
                      </span>
                      <span>{item.chunks} chunks</span>
                      <span>·</span>
                      <span>{item.tables} tbl</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Footer actions */}
      <div className="space-y-2 border-t border-white/10 bg-black/20 p-3">
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={handleSync}
            disabled={busyAction !== null}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyAction === "sync" ? "animate-spin" : ""}`} />
            Sync Cache
          </button>
          <button
            onClick={onClearChat}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-white/5 px-2.5 py-1.5 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10"
          >
            Clear Chat
          </button>
        </div>

        {!confirmWipe ? (
          <button
            onClick={() => setConfirmWipe(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-300 ring-1 ring-rose-400/20 transition hover:bg-rose-500/20"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear Corpus
          </button>
        ) : (
          <div className="flex items-center gap-1.5">
            <button
              onClick={handleWipe}
              disabled={busyAction === "wipe"}
              className="flex-1 rounded-lg bg-rose-600 px-2 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-500"
            >
              Confirm Delete
            </button>
            <button
              onClick={() => setConfirmWipe(false)}
              className="rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-white/15"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
