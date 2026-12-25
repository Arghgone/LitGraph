"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Flame,
  FolderKanban,
  Pin,
  PinOff,
  Plus,
  Power,
  RefreshCw,
  Sliders,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Sidebar as AceternitySidebar, SidebarBody } from "@/components/ui/sidebar";
import { FileUpload } from "@/components/ui/file-upload";
import type { CorpusItem, StatusResponse, WorkspaceInfo } from "@/lib/api";
import type { OriginRect } from "@/lib/ui-types";

export interface RetrievalTuning {
  topK: number;
  rerank: boolean;
  decompose: boolean;
  disableThinking: boolean;
}

export interface LitgraphSidebarProps {
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pinned: boolean;
  setPinned: React.Dispatch<React.SetStateAction<boolean>>;
  corpus: CorpusItem[];
  workspaces: WorkspaceInfo[];
  activeWorkspace: string;
  activePaperId: string | null;
  status: StatusResponse | null;
  deepScientific: boolean;
  setDeepScientific: (v: boolean) => void;
  tuning: RetrievalTuning;
  setTuning: React.Dispatch<React.SetStateAction<RetrievalTuning>>;
  ingestActive: boolean;
  onSelectFilesForIngest: (
    files: File[],
    opts: { force: boolean; deepScientific: boolean; origins?: Record<string, OriginRect> }
  ) => void;
  onOpenPaper: (paperId: string) => void;
  onDeletePaper: (paperId: string) => void;
  onClearCorpus: () => void;
  onNewChat: () => void;
  onSwitchWorkspace: (id: string) => void;
  onCreateWorkspace: (name: string) => void;
  onDeleteWorkspace: (id: string) => void;
  onExportMatrix: (fmt: "markdown" | "csv") => void;
  onExportBibtex: () => void;
  onSyncCache: () => void;
  onToggleLlm: () => void;
}

const FIGURINE_TINTS = [
  "#4949fe",
  "#fe5f14",
  "#949cfe",
  "#e11802",
  "#fffe71",
  "#6b6fff",
  "#ff3604",
  "#cedffc",
  "#fe9826",
  "#b0b9fe",
];

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 0.1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Miniature dormant 3D-lit frosted-glass paper body waiting to wake up on Parse & Ingest */
function DormantPaperBody({ color }: { color: string }) {
  return (
    <div
      className="relative flex h-8 w-6 shrink-0 flex-col items-center justify-center overflow-hidden rounded-[6px] border border-white/20 shadow-[inset_0_1px_2px_rgba(255,255,255,0.28),0_4px_10px_rgba(0,0,0,0.45)]"
      style={{
        background: `linear-gradient(150deg, rgba(38,36,72,0.95) 0%, rgba(12,11,28,0.98) 72%, ${color}33 100%)`,
      }}
    >
      {/* Dog-ear folded corner */}
      <span
        className="absolute right-0 top-0 h-2 w-2 border-b border-l border-white/25 bg-white/15"
        style={{ clipPath: "polygon(0 0, 100% 100%, 0 100%)" }}
      />
      {/* Resting liquid sliver at bottom */}
      <span
        className="absolute inset-x-0 bottom-0 h-1.5 opacity-75"
        style={{ background: color }}
      />
      {/* Sleeping closed eyes (wake up into blinking eyes on Parse & Ingest) */}
      <div className="flex items-center gap-1 -translate-y-0.5">
        <span className="block h-[1.5px] w-1.5 rounded-full bg-[#f1f0ff]/65" />
        <span className="block h-[1.5px] w-1.5 rounded-full bg-[#f1f0ff]/65" />
      </div>
    </div>
  );
}

export function LitgraphSidebar({
  open,
  setOpen,
  pinned,
  setPinned,
  corpus,
  workspaces,
  activeWorkspace,
  activePaperId,
  status,
  deepScientific,
  setDeepScientific,
  tuning,
  setTuning,
  ingestActive,
  onSelectFilesForIngest,
  onOpenPaper,
  onDeletePaper,
  onClearCorpus,
  onNewChat,
  onSwitchWorkspace,
  onCreateWorkspace,
  onDeleteWorkspace,
  onExportMatrix,
  onExportBibtex,
  onSyncCache,
  onToggleLlm,
}: LitgraphSidebarProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const stagedItemRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const [engaged, setEngaged] = useState(false);
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [forceParse, setForceParse] = useState(false);
  const [creatingWs, setCreatingWs] = useState(false);
  const [wsName, setWsName] = useState("");
  const [uploadKey, setUploadKey] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (!wrapperRef.current) return;
      if (!wrapperRef.current.contains(e.target as Node)) {
        setEngaged(false);
        if (!pinned) setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDocDown);
    return () => document.removeEventListener("pointerdown", onDocDown);
  }, [pinned, setOpen]);

  const lockedOpen = pinned || engaged || stagedFiles.length > 0;
  const effectiveOpen = lockedOpen ? true : open;
  const activeWsObj = workspaces.find((w) => w.id === activeWorkspace);

  const handleStage = (files: File[]) => {
    const pdfs = files.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) return;
    setEngaged(true);
    setStagedFiles((prev) => {
      const map = new Map(prev.map((f) => [f.name, f]));
      pdfs.forEach((f) => map.set(f.name, f));
      return Array.from(map.values());
    });
    setUploadKey((k) => k + 1);
  };

  const removeStaged = (name: string) => {
    setStagedFiles((prev) => prev.filter((f) => f.name !== name));
  };

  const triggerIngest = () => {
    if (!stagedFiles.length || ingestActive) return;
    // Capture live screen coordinates of each dormant paper body BEFORE clearing tray
    const origins: Record<string, OriginRect> = {};
    for (const f of stagedFiles) {
      const el = stagedItemRefs.current[f.name];
      if (el) {
        const r = el.getBoundingClientRect();
        origins[f.name] = { x: r.left + 16, y: r.top + r.height * 0.5, w: r.width, h: r.height };
      }
    }
    const batch = [...stagedFiles];
    setStagedFiles([]);
    setUploadKey((k) => k + 1);
    setEngaged(false);
    if (!pinned) setOpen(false);
    onSelectFilesForIngest(batch, { force: forceParse, deepScientific, origins });
  };

  const submitWorkspace = (e: React.FormEvent) => {
    e.preventDefault();
    const n = wsName.trim();
    if (!n) return;
    onCreateWorkspace(n);
    setWsName("");
    setCreatingWs(false);
  };

  return (
    <div
      ref={wrapperRef}
      onPointerDownCapture={() => setEngaged(true)}
      onFocusCapture={() => setEngaged(true)}
      className="h-full shrink-0"
    >
      <AceternitySidebar
        open={effectiveOpen}
        setOpen={lockedOpen ? () => {} : setOpen}
        animate
      >
        <SidebarBody className="!h-full !justify-between overflow-x-hidden border-r border-[var(--border-subtle)] !bg-[var(--bg-surface)] !px-2.5 !py-3 backdrop-blur-xl">
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            {/* Header Row */}
            <div className="flex items-center justify-between px-1">
              <button
                type="button"
                onClick={onNewChat}
                className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[#fe5f14]/50"
                title="New conversation"
              >
                <Plus className="h-3.5 w-3.5 shrink-0 text-[#fe5f14]" />
                {effectiveOpen && <span className="whitespace-nowrap">New Chat</span>}
              </button>

              {effectiveOpen && (
                <button
                  type="button"
                  onClick={() => setPinned((p) => !p)}
                  title={pinned ? "Unpin rail (auto-collapse when clicking outside)" : "Pin rail open"}
                  className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-md transition-colors ${
                    pinned
                      ? "bg-[#4949fe]/20 text-[#949cfe]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                </button>
              )}
            </div>

            {effectiveOpen ? (
              <>
                {/* Workspace Switcher */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      <FolderKanban className="h-3 w-3 text-[#949cfe]" /> Workspace
                    </span>
                    <div className="flex items-center gap-2">
                      {activeWsObj && !activeWsObj.is_default && (
                        <button
                          type="button"
                          onClick={() => onDeleteWorkspace(activeWorkspace)}
                          title="Delete workspace"
                          className="cursor-pointer text-[var(--text-muted)] hover:text-[#fe5f14]"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setCreatingWs((v) => !v)}
                        className="cursor-pointer font-mono text-[10px] text-[#949cfe] hover:text-[#fffe71]"
                      >
                        {creatingWs ? "Cancel" : "+ New"}
                      </button>
                    </div>
                  </div>

                  {creatingWs ? (
                    <form onSubmit={submitWorkspace} className="flex gap-1">
                      <input
                        value={wsName}
                        onChange={(e) => setWsName(e.target.value)}
                        placeholder="Workspace name…"
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-[#fe5f14]"
                      />
                      <button
                        type="submit"
                        className="cursor-pointer rounded-md bg-[#4949fe]/25 px-2 py-1 font-mono text-[10px] text-[#cedffc] hover:bg-[#4949fe]/40"
                      >
                        Add
                      </button>
                    </form>
                  ) : (
                    <select
                      value={activeWorkspace}
                      onChange={(e) => onSwitchWorkspace(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-[#949cfe]"
                    >
                      {workspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {ws.name} ({ws.paper_count})
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {/* Upload Dropzone + Dormant 3D Paper Figurine Staged Tray */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
                  <div className="overflow-hidden rounded-lg">
                    <FileUpload
                      key={uploadKey}
                      compact
                      multiple
                      accept={{ "application/pdf": [".pdf"] }}
                      onChange={handleStage}
                    />
                  </div>

                  {stagedFiles.length > 0 && (
                    <div className="mt-2 space-y-2">
                      <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-secondary)]">
                        <span>Ready to wake ({stagedFiles.length})</span>
                        <button
                          type="button"
                          onClick={() => setStagedFiles([])}
                          className="cursor-pointer text-[var(--text-muted)] hover:text-[#fe5f14]"
                        >
                          Clear all
                        </button>
                      </div>

                      <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 p-1.5">
                        {stagedFiles.map((file, idx) => (
                          <div
                            key={file.name}
                            ref={(el) => {
                              stagedItemRefs.current[file.name] = el;
                            }}
                            className="flex items-center justify-between gap-2 rounded-md border border-white/[0.06] bg-white/[0.02] px-1.5 py-1"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <DormantPaperBody
                                color={FIGURINE_TINTS[idx % FIGURINE_TINTS.length]}
                              />
                              <div className="min-w-0">
                                <div
                                  className="truncate text-[11px] font-medium text-[var(--text-primary)]"
                                  title={file.name}
                                >
                                  {file.name.replace(/\.pdf$/i, "")}
                                </div>
                                <div className="font-mono text-[9px] text-[var(--text-muted)]">
                                  {formatMb(file.size)} · dormant
                                </div>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => removeStaged(file.name)}
                              className="shrink-0 cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:text-[#fe5f14]"
                              title={`Remove ${file.name}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        ))}
                      </div>

                      <button
                        type="button"
                        disabled={ingestActive}
                        onClick={triggerIngest}
                        className="w-full cursor-pointer rounded-lg bg-gradient-to-r from-[#4949fe] via-[#e11802] to-[#fe5f14] px-3 py-1.5 text-xs font-medium text-white shadow-md transition-opacity hover:opacity-90 disabled:opacity-40"
                      >
                        Parse &amp; Ingest ({stagedFiles.length})
                      </button>
                    </div>
                  )}

                  <div className="mt-2 flex items-center justify-between gap-2 pt-1 font-mono text-[10px] text-[var(--text-muted)]">
                    <label className="flex cursor-pointer select-none items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={deepScientific}
                        onChange={(e) => setDeepScientific(e.target.checked)}
                        className="accent-[#fe5f14]"
                      />
                      <span className="flex items-center gap-1">
                        <Flame className="h-2.5 w-2.5 text-[#fe5f14]" /> Formula Hybrid
                      </span>
                    </label>
                    <label className="flex cursor-pointer select-none items-center gap-1">
                      <input
                        type="checkbox"
                        checked={forceParse}
                        onChange={(e) => setForceParse(e.target.checked)}
                        className="accent-[#4949fe]"
                      />
                      <span>Force</span>
                    </label>
                  </div>
                </div>

                {/* Corpus List + Sync + Clear Corpus */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div className="mb-1.5 flex items-center justify-between px-1 font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                    <span>Corpus ({corpus.length})</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onSyncCache}
                        title="Sync AST cache"
                        className="cursor-pointer hover:text-[var(--text-primary)]"
                      >
                        <RefreshCw className="h-3 w-3" />
                      </button>
                      {corpus.length > 0 &&
                        (confirmClear ? (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmClear(false);
                              onClearCorpus();
                            }}
                            onMouseLeave={() => setConfirmClear(false)}
                            className="cursor-pointer rounded bg-[#e11802]/25 px-1.5 py-0.5 text-[9px] text-[#fffe71] hover:bg-[#e11802]/45"
                          >
                            Confirm Clear
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmClear(true)}
                            title="Remove entire corpus"
                            className="cursor-pointer hover:text-[#fe5f14]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        ))}
                    </div>
                  </div>

                  <div className="flex-1 space-y-1 overflow-y-auto pr-0.5">
                    {corpus.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
                        No papers yet
                      </div>
                    ) : (
                      corpus.map((paper) => {
                        const active = activePaperId === paper.paper_id;
                        return (
                          <div
                            key={paper.paper_id}
                            onClick={() => onOpenPaper(paper.paper_id)}
                            className={`group flex cursor-pointer items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 transition-colors ${
                              active
                                ? "border-[#fe5f14]/50 bg-[#fe5f14]/12"
                                : "border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <FileText className="h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
                                <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                  {paper.paper_id.replace(/\.pdf$/i, "")}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate pl-5 font-mono text-[10px] text-[var(--text-muted)]">
                                {paper.chunks}c · {paper.tables}t · {paper.figures}f
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onDeletePaper(paper.paper_id);
                              }}
                              title={`Remove ${paper.paper_id}`}
                              className="cursor-pointer text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[#fe5f14] group-hover:opacity-100"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Exports + Collapsible Retrieval Tuning */}
                <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                  {corpus.length > 0 && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onExportMatrix("markdown")}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-[10px] text-[var(--text-secondary)] hover:border-[#949cfe]/50 hover:text-[var(--text-primary)]"
                        title="Export comparison matrix (.md)"
                      >
                        <Download className="h-2.5 w-2.5" /> .md
                      </button>
                      <button
                        type="button"
                        onClick={() => onExportMatrix("csv")}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-[10px] text-[var(--text-secondary)] hover:border-[#949cfe]/50 hover:text-[var(--text-primary)]"
                        title="Export comparison matrix (.csv)"
                      >
                        <Download className="h-2.5 w-2.5" /> .csv
                      </button>
                      <button
                        type="button"
                        onClick={onExportBibtex}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-[10px] text-[var(--text-secondary)] hover:border-[#fe5f14]/50 hover:text-[var(--text-primary)]"
                        title="Export BibTeX (.bib)"
                      >
                        <Download className="h-2.5 w-2.5" /> .bib
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => setTuningOpen((v) => !v)}
                    className="flex w-full cursor-pointer items-center justify-between rounded-md px-1.5 py-1 font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <span className="flex items-center gap-1.5">
                      <Sliders className="h-3 w-3" /> Tuning
                    </span>
                    {tuningOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  </button>

                  {tuningOpen && (
                    <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-[10px] text-[var(--text-secondary)]">
                      <label className="flex items-center justify-between">
                        <span>Top-K ({tuning.topK})</span>
                        <input
                          type="range"
                          min={3}
                          max={12}
                          value={tuning.topK}
                          onChange={(e) =>
                            setTuning((t) => ({ ...t, topK: parseInt(e.target.value, 10) }))
                          }
                          className="w-24 accent-[#fe5f14]"
                        />
                      </label>
                      <label className="flex cursor-pointer items-center justify-between">
                        <span>Cross-Encoder Rerank</span>
                        <input
                          type="checkbox"
                          checked={tuning.rerank}
                          onChange={(e) => setTuning((t) => ({ ...t, rerank: e.target.checked }))}
                          className="accent-[#4949fe]"
                        />
                      </label>
                      <label className="flex cursor-pointer items-center justify-between">
                        <span>Query Decompose</span>
                        <input
                          type="checkbox"
                          checked={tuning.decompose}
                          onChange={(e) => setTuning((t) => ({ ...t, decompose: e.target.checked }))}
                          className="accent-[#4949fe]"
                        />
                      </label>
                      <label className="flex cursor-pointer items-center justify-between">
                        <span>Fast Answer (No Think)</span>
                        <input
                          type="checkbox"
                          checked={tuning.disableThinking}
                          onChange={(e) =>
                            setTuning((t) => ({ ...t, disableThinking: e.target.checked }))
                          }
                          className="accent-[#fe5f14]"
                        />
                      </label>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-col items-center gap-3 pt-2 text-[var(--text-muted)]">
                <div title="Upload PDFs" className="rounded-lg p-2 hover:bg-[var(--bg-subtle)]">
                  <Upload className="h-4 w-4" />
                </div>
                <div title={`${corpus.length} Papers`} className="flex flex-col items-center gap-0.5">
                  <FileText className="h-4 w-4" />
                  <span className="font-mono text-[9px]">{corpus.length}</span>
                </div>
                <div title="Retrieval Tuning" className="rounded-lg p-2 hover:bg-[var(--bg-subtle)]">
                  <Sliders className="h-4 w-4" />
                </div>
              </div>
            )}
          </div>

          <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
            <button
              type="button"
              onClick={onToggleLlm}
              title={status?.llm_online ? "Stop local LLM" : "Start local LLM"}
              className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    status?.llm_online
                      ? "bg-[#949cfe] shadow-[0_0_8px_rgba(73,73,254,0.85)]"
                      : "bg-[#fe5f14]/80"
                  }`}
                />
                {effectiveOpen && (
                  <span className="truncate font-mono text-[10px]">
                    {status?.llm_online ? "Engine Ready" : "Engine Standby"}
                  </span>
                )}
              </span>
              {effectiveOpen && <Power className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />}
            </button>
          </div>
        </SidebarBody>
      </AceternitySidebar>
    </div>
  );
}