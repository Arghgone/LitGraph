"use client";

import React, { useState } from "react";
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
} from "lucide-react";
import { Sidebar as AceternitySidebar, SidebarBody } from "@/components/ui/sidebar";
import { FileUpload } from "@/components/ui/file-upload";
import type { CorpusItem, StatusResponse, WorkspaceInfo } from "@/lib/api";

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
  onSelectFilesForIngest: (files: File[], opts: { force: boolean; deepScientific: boolean }) => void;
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
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [forceParse, setForceParse] = useState(false);
  const [creatingWs, setCreatingWs] = useState(false);
  const [wsName, setWsName] = useState("");
  const [uploadKey, setUploadKey] = useState(0);
  const [interactLock, setInteractLock] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [tuningOpen, setTuningOpen] = useState(false);

  const effectiveOpen = pinned || interactLock ? true : open;
  const activeWsObj = workspaces.find((w) => w.id === activeWorkspace);

  const handleStage = (files: File[]) => {
    const pdfs = files.filter((f) => f.name.toLowerCase().endsWith(".pdf"));
    if (!pdfs.length) return;
    setStagedFiles((prev) => {
      const map = new Map(prev.map((f) => [f.name, f]));
      pdfs.forEach((f) => map.set(f.name, f));
      return Array.from(map.values());
    });
  };

  const triggerIngest = () => {
    if (!stagedFiles.length || ingestActive) return;
    const batch = [...stagedFiles];
    setStagedFiles([]);
    setUploadKey((k) => k + 1);
    onSelectFilesForIngest(batch, { force: forceParse, deepScientific });
  };

  const submitWorkspace = (e: React.FormEvent) => {
    e.preventDefault();
    const n = wsName.trim();
    if (!n) return;
    onCreateWorkspace(n);
    setWsName("");
    setCreatingWs(false);
    setInteractLock(false);
  };

  return (
    <AceternitySidebar
      open={effectiveOpen}
      setOpen={pinned || interactLock ? () => {} : setOpen}
      animate
    >
      <SidebarBody className="!h-full !justify-between overflow-x-hidden border-r border-[var(--border-subtle)] !bg-[var(--bg-surface)] !px-2.5 !py-3 backdrop-blur-xl">
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
          {/* Header Row */}
          <div className="flex items-center justify-between px-1">
            <button
              type="button"
              onClick={onNewChat}
              className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-orange-500/40 cursor-pointer"
              title="New conversation"
            >
              <Plus className="h-3.5 w-3.5 shrink-0 text-orange-400" />
              {effectiveOpen && <span className="whitespace-nowrap">New Chat</span>}
            </button>

            {effectiveOpen && (
              <button
                type="button"
                onClick={() => setPinned((p) => !p)}
                title={pinned ? "Unpin rail (hover to expand)" : "Pin rail open"}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                {pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>

          {effectiveOpen ? (
            <>
              {/* Workspace Switcher + Delete */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                    <FolderKanban className="h-3 w-3" /> Workspace
                  </span>
                  <div className="flex items-center gap-2">
                    {activeWsObj && !activeWsObj.is_default && (
                      <button
                        type="button"
                        onClick={() => onDeleteWorkspace(activeWorkspace)}
                        title="Delete workspace"
                        className="text-[var(--text-muted)] hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setCreatingWs((v) => !v)}
                      className="font-mono text-[10px] text-cyan-400 hover:text-orange-300 cursor-pointer"
                    >
                      {creatingWs ? "Cancel" : "+ New"}
                    </button>
                  </div>
                </div>

                {creatingWs ? (
                  <form onSubmit={submitWorkspace} className="flex gap-1">
                    <input
                      value={wsName}
                      onFocus={() => setInteractLock(true)}
                      onBlur={() => setInteractLock(false)}
                      onChange={(e) => setWsName(e.target.value)}
                      placeholder="Workspace name…"
                      className="min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-orange-400"
                    />
                    <button
                      type="submit"
                      className="rounded-md bg-orange-500/20 px-2 py-1 font-mono text-[10px] text-orange-300 hover:bg-orange-500/30 cursor-pointer"
                    >
                      Add
                    </button>
                  </form>
                ) : (
                  <select
                    onFocus={() => setInteractLock(true)}
                    onBlur={() => setInteractLock(false)}
                    value={activeWorkspace}
                    onChange={(e) => onSwitchWorkspace(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-orange-400/60"
                  >
                    {workspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>
                        {ws.name} ({ws.paper_count})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Aceternity FileUpload + Parse & Ingest */}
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
                  <div className="mt-2 space-y-1.5">
                    <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-secondary)]">
                      <span>{stagedFiles.length} PDF(s) staged</span>
                      <button
                        type="button"
                        onClick={() => {
                          setStagedFiles([]);
                          setUploadKey((k) => k + 1);
                        }}
                        className="text-[var(--text-muted)] hover:text-orange-400 cursor-pointer"
                      >
                        Clear
                      </button>
                    </div>
                    <button
                      type="button"
                      disabled={ingestActive}
                      onClick={triggerIngest}
                      className="w-full rounded-lg bg-gradient-to-r from-cyan-500 via-pink-500 to-orange-500 px-3 py-1.5 text-xs font-medium text-white shadow-md transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer"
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
                      className="accent-orange-500"
                    />
                    <span className="flex items-center gap-1">
                      <Flame className="h-2.5 w-2.5 text-orange-400" /> Formula Hybrid
                    </span>
                  </label>
                  <label className="flex cursor-pointer select-none items-center gap-1">
                    <input
                      type="checkbox"
                      checked={forceParse}
                      onChange={(e) => setForceParse(e.target.checked)}
                      className="accent-cyan-400"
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
                      className="hover:text-[var(--text-primary)] cursor-pointer"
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
                          className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] text-rose-300 hover:bg-rose-500/35 cursor-pointer"
                        >
                          Confirm Clear
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmClear(true)}
                          title="Remove entire corpus"
                          className="hover:text-rose-400 cursor-pointer"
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
                              ? "border-orange-500/45 bg-orange-500/10"
                              : "border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <FileText className="h-3.5 w-3.5 shrink-0 text-cyan-400/80" />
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
                            className="text-[var(--text-muted)] opacity-0 transition-opacity hover:text-rose-400 group-hover:opacity-100 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Quick Exports + Collapsible Retrieval Tuning */}
              <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                {corpus.length > 0 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onExportMatrix("markdown")}
                      className="flex flex-1 items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-[10px] text-[var(--text-secondary)] hover:border-cyan-400/40 hover:text-[var(--text-primary)] cursor-pointer"
                      title="Export comparison matrix (.md)"
                    >
                      <Download className="h-2.5 w-2.5" /> .md
                    </button>
                    <button
                      type="button"
                      onClick={() => onExportMatrix("csv")}
                      className="flex flex-1 items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-[10px] text-[var(--text-secondary)] hover:border-cyan-400/40 hover:text-[var(--text-primary)] cursor-pointer"
                      title="Export comparison matrix (.csv)"
                    >
                      <Download className="h-2.5 w-2.5" /> .csv
                    </button>
                    <button
                      type="button"
                      onClick={onExportBibtex}
                      className="flex flex-1 items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 font-mono text-[10px] text-[var(--text-secondary)] hover:border-orange-400/40 hover:text-[var(--text-primary)] cursor-pointer"
                      title="Export BibTeX (.bib)"
                    >
                      <Download className="h-2.5 w-2.5" /> .bib
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setTuningOpen((v) => !v)}
                  className="flex w-full items-center justify-between rounded-md px-1.5 py-1 font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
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
                        className="w-24 accent-orange-500"
                      />
                    </label>
                    <label className="flex cursor-pointer items-center justify-between">
                      <span>Cross-Encoder Rerank</span>
                      <input
                        type="checkbox"
                        checked={tuning.rerank}
                        onChange={(e) => setTuning((t) => ({ ...t, rerank: e.target.checked }))}
                        className="accent-cyan-400"
                      />
                    </label>
                    <label className="flex cursor-pointer items-center justify-between">
                      <span>Query Decompose</span>
                      <input
                        type="checkbox"
                        checked={tuning.decompose}
                        onChange={(e) => setTuning((t) => ({ ...t, decompose: e.target.checked }))}
                        className="accent-cyan-400"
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
                        className="accent-orange-500"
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

        {/* Footer — Quiet Engine Toggle */}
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
                    ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]"
                    : "bg-orange-400/70"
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
  );
}