"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  FolderKanban,
  Loader2,
  MessageSquare,
  Pin,
  PinOff,
  Plus,
  Power,
  RefreshCw,
  Sliders,
  Trash2,
  Upload,
} from "lucide-react";
import { Sidebar as AceternitySidebar, SidebarBody } from "@/components/ui/sidebar";
import { FileUpload } from "@/components/ui/file-upload";
import type { CorpusItem, StatusResponse, WorkspaceInfo } from "@/lib/api";
import type { SavedChatThread } from "@/lib/chat-store";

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
  stagedCount: number;
  workspaces: WorkspaceInfo[];
  activeWorkspace: string;
  activePaperId: string | null;
  status: StatusResponse | null;
  tuning: RetrievalTuning;
  setTuning: React.Dispatch<React.SetStateAction<RetrievalTuning>>;
  onStageFiles: (files: File[]) => void;
  onOpenPaper: (paperId: string) => void;
  onDeletePaper: (paperId: string) => void;
  clearingCorpus?: boolean;
  onClearCorpus: () => void;
  onNewChat: () => void;
  threads?: SavedChatThread[];
  activeThreadId?: string | null;
  onSelectThread?: (id: string) => void;
  onDeleteThread?: (id: string) => void;
  onSwitchWorkspace: (id: string) => void;
  onCreateWorkspace: (name: string) => void;
  onDeleteWorkspace: (id: string) => void;
  onExportMatrix: (fmt: "markdown" | "csv") => void;
  onExportBibtex: () => void;
  onSyncCache: () => void;
  onToggleLlm: () => void;
}

export function LitgraphSidebar({
  open,
  setOpen,
  pinned,
  setPinned,
  corpus,
  stagedCount,
  workspaces,
  activeWorkspace,
  activePaperId,
  status,
  tuning,
  setTuning,
  onStageFiles,
  onOpenPaper,
  onDeletePaper,
  clearingCorpus = false,
  onClearCorpus,
  onNewChat,
  threads = [],
  activeThreadId = null,
  onSelectThread,
  onDeleteThread,
  onSwitchWorkspace,
  onCreateWorkspace,
  onDeleteWorkspace,
  onExportMatrix,
  onExportBibtex,
  onSyncCache,
  onToggleLlm,
}: LitgraphSidebarProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [engaged, setEngaged] = useState(false);
  const [creatingWs, setCreatingWs] = useState(false);
  const [wsName, setWsName] = useState("");
  const [uploadKey, setUploadKey] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [threadsOpen, setThreadsOpen] = useState(true);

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

  const lockedOpen = pinned || engaged;
  const effectiveOpen = lockedOpen ? true : open;
  const activeWsObj = workspaces.find((w) => w.id === activeWorkspace);

  const handlePicked = (files: File[]) => {
    const pdfs = files.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) return;
    onStageFiles(pdfs);
    setUploadKey((k) => k + 1);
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
                className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1.5 text-[13px] font-medium text-[var(--text-primary)] transition-colors hover:border-[#949cfe]/55"
                title="New conversation"
              >
                <Plus className="h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
                {effectiveOpen && <span className="whitespace-nowrap">New Chat</span>}
              </button>

              {effectiveOpen && (
                <button
                  type="button"
                  onClick={() => setPinned((p) => !p)}
                  title={pinned ? "Unpin rail" : "Pin rail open"}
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
                {/* Saved Workspace Threads (Collapsible) */}
                {threads.length > 0 && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60 p-1.5">
                    <button
                      type="button"
                      onClick={() => setThreadsOpen((v) => !v)}
                      className="flex w-full cursor-pointer items-center justify-between px-1.5 py-1 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <span className="flex items-center gap-1.5">
                        <MessageSquare className="h-3 w-3 text-[#949cfe]" />
                        Threads ({threads.length})
                      </span>
                      {threadsOpen ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                    </button>
                    {threadsOpen && (
                      <div className="mt-1 max-h-40 space-y-0.5 overflow-y-auto pr-0.5">
                        {threads.map((th) => {
                          const isCurrent = th.id === activeThreadId;
                          const turnCount = th.messages.filter((m) => m.role === "user").length;
                          return (
                            <div
                              key={th.id}
                              onClick={() => onSelectThread?.(th.id)}
                              className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors ${
                                isCurrent
                                  ? "bg-[#4949fe]/18 text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium">{th.title}</div>
                                <div className="font-mono text-[10px] text-[var(--text-muted)]">
                                  {turnCount} turn{turnCount === 1 ? "" : "s"}
                                </div>
                              </div>
                              {onDeleteThread && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onDeleteThread(th.id);
                                  }}
                                  title="Delete thread"
                                  className="shrink-0 cursor-pointer rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-white/10 hover:text-[var(--text-primary)] group-hover:opacity-100"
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

                {/* Workspace Switcher */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 font-mono text-xs uppercase tracking-wider text-[var(--text-muted)]">
                      <FolderKanban className="h-3 w-3 text-[#949cfe]" /> Workspace
                    </span>
                    <div className="flex items-center gap-2">
                      {activeWsObj && !activeWsObj.is_default && (
                        <button
                          type="button"
                          onClick={() => onDeleteWorkspace(activeWorkspace)}
                          title="Delete workspace"
                          className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setCreatingWs((v) => !v)}
                        className="cursor-pointer font-mono text-xs text-[#949cfe] hover:text-[#cedffc]"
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
                        className="min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-[#949cfe]"
                      />
                      <button
                        type="submit"
                        className="cursor-pointer rounded-md bg-[#4949fe]/25 px-2 py-1 font-mono text-xs text-[#cedffc] hover:bg-[#4949fe]/40"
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

                {/* FileUpload adds PDFs straight onto the Top Horizontal Figurine Shelf */}
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
                  <div className="overflow-hidden rounded-lg">
                    <FileUpload
                      key={uploadKey}
                      compact
                      multiple
                      accept={{ "application/pdf": [".pdf"] }}
                      onChange={handlePicked}
                    />
                  </div>
                  {stagedCount > 0 && (
                    <div className="mt-1.5 text-center font-mono text-xs text-[#949cfe]">
                      {stagedCount} staged on top shelf ↑
                    </div>
                  )}
                </div>

                {/* Corpus List + Sync + Clear Corpus */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div className="mb-1.5 flex items-center justify-between px-1 font-mono text-xs uppercase tracking-wider text-[var(--text-muted)]">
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
                      {clearingCorpus ? (
                        <span className="inline-flex items-center gap-1 rounded bg-[#4949fe]/20 px-1.5 py-0.5 text-[11px] text-[#cedffc]">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Clearing…
                        </span>
                      ) : (
                        corpus.length > 0 &&
                        (confirmClear ? (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmClear(false);
                              onClearCorpus();
                            }}
                            onMouseLeave={() => setConfirmClear(false)}
                            className="cursor-pointer rounded bg-[#4949fe]/25 px-1.5 py-0.5 text-[11px] text-[#cedffc] hover:bg-[#4949fe]/45"
                          >
                            Confirm Clear
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmClear(true)}
                            title="Remove entire corpus"
                            className="cursor-pointer hover:text-[var(--text-primary)]"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        ))
                      )}
                    </div>
                  </div>

                  <div className={`flex-1 space-y-1 overflow-y-auto pr-0.5 transition-opacity ${clearingCorpus ? "pointer-events-none opacity-45" : "opacity-100"}`}>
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
                                ? "border-[#949cfe]/55 bg-[#4949fe]/15"
                                : "border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <FileText className="h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
                                <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                                  {paper.paper_id.replace(/\.pdf$/i, "")}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate pl-5 font-mono text-xs text-[var(--text-muted)]">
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
                              className="cursor-pointer text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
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
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-xs text-[var(--text-secondary)] hover:border-[#949cfe]/55 hover:text-[var(--text-primary)]"
                        title="Export comparison matrix (.md)"
                      >
                        <Download className="h-2.5 w-2.5" /> .md
                      </button>
                      <button
                        type="button"
                        onClick={() => onExportMatrix("csv")}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-xs text-[var(--text-secondary)] hover:border-[#949cfe]/55 hover:text-[var(--text-primary)]"
                        title="Export comparison matrix (.csv)"
                      >
                        <Download className="h-2.5 w-2.5" /> .csv
                      </button>
                      <button
                        type="button"
                        onClick={onExportBibtex}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-xs text-[var(--text-secondary)] hover:border-[#949cfe]/55 hover:text-[var(--text-primary)]"
                        title="Export BibTeX (.bib)"
                      >
                        <Download className="h-2.5 w-2.5" /> .bib
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => setTuningOpen((v) => !v)}
                    className="flex w-full cursor-pointer items-center justify-between rounded-md px-1.5 py-1 font-mono text-xs uppercase tracking-wider text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <span className="flex items-center gap-1.5">
                      <Sliders className="h-3 w-3" /> Tuning
                    </span>
                    {tuningOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                  </button>

                  {tuningOpen && (
                    <div className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2 font-mono text-xs text-[var(--text-secondary)]">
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
                          className="w-24 accent-[#4949fe]"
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
                          className="accent-[#4949fe]"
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
                  <span className="font-mono text-[11px]">{corpus.length}</span>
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
                      : "bg-[#f59e0b]/80"
                  }`}
                />
                {effectiveOpen && (
                  <span className="truncate font-mono text-xs">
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