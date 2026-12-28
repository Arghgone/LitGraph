"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  FileDown,
  FileText,
  Loader2,
  MessageSquare,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  User,
  X,
} from "lucide-react";
import type { ChatExportItem, CorpusItem, StatusResponse, WorkspaceInfo } from "@/lib/api";
import type { SavedChatThread } from "@/lib/chat-store";
import type { PinnedFinding } from "@/lib/findings-store";

export interface RetrievalTuning {
  topK: number;
  rerank: boolean;
  decompose: boolean;
  disableThinking: boolean;
  temperature?: number;
  maxContextChars?: number;
}

export interface LitgraphSidebarProps {
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pinned: boolean;
  setPinned: React.Dispatch<React.SetStateAction<boolean>>;
  corpus: CorpusItem[];
  stagedCount?: number;
  workspaces?: WorkspaceInfo[];
  activeWorkspace?: string;
  activePaperId: string | null;
  profileName?: string;
  status: StatusResponse | null;
  tuning: RetrievalTuning;
  setTuning: React.Dispatch<React.SetStateAction<RetrievalTuning>>;
  onStageFiles?: (files: File[]) => void;
  onAddPdfs?: () => void;
  onOpenPaper: (paperId: string) => void;
  onDeletePaper: (paperId: string) => void;
  chatExports?: ChatExportItem[];
  onOpenExport?: (item: ChatExportItem) => void;
  onDeleteExport?: (filename: string) => void;
  findings?: PinnedFinding[];
  onExportFindings?: () => void;
  onRemoveFinding?: (id: string) => void;
  clearingCorpus?: boolean;
  onClearCorpus: () => void;
  onNewChat: () => void;
  threads?: SavedChatThread[];
  activeThreadId?: string | null;
  onSelectThread?: (id: string) => void;
  onRenameThread?: (id: string, title: string) => void;
  onTogglePinThread?: (id: string) => void;
  onDeleteThread?: (id: string) => void;
  onSwitchWorkspace?: (id: string) => void;
  onCreateWorkspace?: (name: string) => void;
  onDeleteWorkspace?: (id: string) => void;
  onExportMatrix?: (fmt: "markdown" | "csv") => void;
  onExportBibtex?: () => void;
  onSyncCache: () => void;
  onOpenSettings: () => void;
}

const DEFAULT_VISIBLE = 4;

export function LitgraphSidebar({
  open,
  setOpen,
  pinned,
  setPinned,
  corpus,
  activePaperId,
  profileName = "",
  onAddPdfs,
  onOpenPaper,
  onDeletePaper,
  chatExports = [],
  onOpenExport,
  onDeleteExport,
  findings = [],
  onExportFindings,
  onRemoveFinding,
  clearingCorpus = false,
  onClearCorpus,
  threads = [],
  activeThreadId = null,
  onSelectThread,
  onRenameThread,
  onTogglePinThread,
  onDeleteThread,
  onSyncCache,
  onOpenSettings,
}: LitgraphSidebarProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [peekOpen, setPeekOpen] = useState(false);
  const [latched, setLatched] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [chatSearch, setChatSearch] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [confirmDeletePaper, setConfirmDeletePaper] = useState<string | null>(null);
  const [confirmDeleteExport, setConfirmDeleteExport] = useState<string | null>(null);
  const [copiedFindingId, setCopiedFindingId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isPinnedOpen = Boolean(pinned || open);
  const isPeekMode = !isPinnedOpen && peekOpen;
  const effectiveOpen = isPinnedOpen || peekOpen;

  const cancelCloseTimer = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const schedulePeekClose = () => {
    cancelCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setPeekOpen(false);
      setLatched(false);
    }, 200);
  };

  const latchIfPeeking = () => {
    if (isPeekMode && !latched) {
      cancelCloseTimer();
      setLatched(true);
    }
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);
  const [threadsOpen, setThreadsOpen] = useState(true);
  const [corpusOpen, setCorpusOpen] = useState(true);
  const [exportsOpen, setExportsOpen] = useState(true);
  const [findingsOpen, setFindingsOpen] = useState(true);
  const [showAllChats, setShowAllChats] = useState(false);
  const [showAllCorpus, setShowAllCorpus] = useState(false);
  const [showAllExports, setShowAllExports] = useState(false);
  const [showAllFindings, setShowAllFindings] = useState(false);

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (!wrapperRef.current) return;
      if (!wrapperRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
        if (isPeekMode && latched) {
          cancelCloseTimer();
          setLatched(false);
          setPeekOpen(false);
        }
      }
    };
    document.addEventListener("pointerdown", onDocDown);
    return () => document.removeEventListener("pointerdown", onDocDown);
  }, [isPeekMode, latched]);

  const toggleSidebar = () => {
    cancelCloseTimer();
    if (isPeekMode) {
      setPeekOpen(false);
      setLatched(false);
      return;
    }
    const next = !isPinnedOpen;
    setPinned(next);
    setOpen(next);
    setPeekOpen(false);
    setLatched(false);
  };

  const filteredThreads = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    if (!q) return threads.map((t) => ({ thread: t, matchedInBody: false }));
    const out: Array<{ thread: SavedChatThread; matchedInBody: boolean }> = [];
    for (const t of threads) {
      const titleHit = t.title.toLowerCase().includes(q);
      const bodyHit = !titleHit && t.messages.some((m) => (m.content || "").toLowerCase().includes(q));
      if (titleHit || bodyHit) {
        out.push({ thread: t, matchedInBody: bodyHit });
      }
    }
    return out;
  }, [threads, chatSearch]);

  const visibleThreads =
    chatSearch.trim() || showAllChats
      ? filteredThreads
      : filteredThreads.slice(0, DEFAULT_VISIBLE);
  const hiddenThreadsCount = Math.max(0, filteredThreads.length - DEFAULT_VISIBLE);

  const visibleCorpus = showAllCorpus ? corpus : corpus.slice(0, DEFAULT_VISIBLE);
  const hiddenCorpusCount = Math.max(0, corpus.length - DEFAULT_VISIBLE);

  const visibleExports = showAllExports ? chatExports : chatExports.slice(0, DEFAULT_VISIBLE);
  const hiddenExportsCount = Math.max(0, chatExports.length - DEFAULT_VISIBLE);

  const visibleFindings = showAllFindings ? findings : findings.slice(0, DEFAULT_VISIBLE);
  const hiddenFindingsCount = Math.max(0, findings.length - DEFAULT_VISIBLE);

  const commitRename = (id: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed && onRenameThread) {
      onRenameThread(id, trimmed);
    }
    setRenamingId(null);
  };

  const focusSearch = () => {
    setPinned(true);
    setOpen(true);
    setTimeout(() => {
      searchInputRef.current?.focus();
    }, 180);
  };

  return (
    <aside
      ref={wrapperRef as React.RefObject<HTMLElement>}
      aria-label="Workspace sidebar"
      onMouseEnter={cancelCloseTimer}
      onMouseLeave={() => {
        if (isPeekMode && !latched) {
          schedulePeekClose();
        }
      }}
      onPointerDownCapture={latchIfPeeking}
      onFocusCapture={latchIfPeeking}
      onKeyDownCapture={latchIfPeeking}
      onInputCapture={latchIfPeeking}
      className={`relative h-full shrink-0 transition-[width] duration-300 ease-out ${
        isPinnedOpen ? "w-[272px] max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40" : "w-12"
      }`}
    >
      <div
        className={`flex h-full flex-col justify-between overflow-x-hidden border-r px-2.5 py-3 transition-[width,box-shadow,background-color] duration-200 ease-out ${
          isPeekMode
            ? "lg-glass-drawer absolute inset-y-0 left-0 z-40 w-[272px]"
            : "lg-glass-panel relative w-full"
        }`}
      >
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
            {effectiveOpen ? (
              <>
                <div className="flex items-center justify-between px-1">
                  <span className="font-mono text-[10px] uppercase tracking-widest text-[var(--text-muted)]">
                    Library
                  </span>
                  <button
                    type="button"
                    onClick={toggleSidebar}
                    title="Collapse sidebar"
                    aria-label="Collapse sidebar"
                    className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <PanelLeftClose className="h-4 w-4" />
                  </button>
                </div>
                {/* Scrollable Middle: Chats + Corpus + Exported PDFs (when non-empty) */}
                <div
                  onScroll={latchIfPeeking}
                  onWheel={latchIfPeeking}
                  className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5"
                >
                  {/* Chat History */}
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-1.5">
                    <button
                      type="button"
                      onClick={() => setThreadsOpen((v) => !v)}
                      className="flex w-full cursor-pointer items-center justify-between px-1.5 py-1 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <span className="flex items-center gap-1.5">
                        <MessageSquare className="h-3 w-3 text-[#949cfe]" />
                        Chats ({filteredThreads.length})
                      </span>
                      {threadsOpen ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                    </button>

                    {threadsOpen && (
                      <div className="mt-1 space-y-1">
                        <div className="relative px-0.5 pb-0.5">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                          <input
                            ref={searchInputRef}
                            type="text"
                            value={chatSearch}
                            onChange={(e) => setChatSearch(e.target.value)}
                            placeholder="Search chats…"
                            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 py-1.5 pl-7 pr-2 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-colors focus:border-[#949cfe]/55"
                          />
                        </div>
                        {visibleThreads.length === 0 ? (
                          <div className="px-2 py-2.5 text-center text-[11px] text-[var(--text-muted)]">
                            {chatSearch ? "No matching chats" : "No saved chats yet"}
                          </div>
                        ) : (
                          visibleThreads.map(({ thread: th, matchedInBody }, thIdx) => {
                            const isCurrent = th.id === activeThreadId;
                            const isRenaming = renamingId === th.id;
                            const menuOpen = openMenuId === th.id;
                            const flipUp = visibleThreads.length > 2 && thIdx >= visibleThreads.length - 2;
                            const turnCount = th.messages.filter((m) => m.role === "user").length;
                            return (
                              <div
                                key={th.id}
                                onClick={() => !isRenaming && onSelectThread?.(th.id)}
                                className={`group relative flex cursor-pointer items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-[13px] leading-snug transition-colors ${
                                  isCurrent
                                    ? "bg-[#4949fe]/18 text-[var(--text-primary)]"
                                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                                }`}
                              >
                                {isRenaming ? (
                                  <div
                                    className="flex flex-1 items-center gap-1"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <input
                                      autoFocus
                                      value={renameDraft}
                                      onChange={(e) => setRenameDraft(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") commitRename(th.id);
                                        if (e.key === "Escape") setRenamingId(null);
                                      }}
                                      onBlur={() => commitRename(th.id)}
                                      className="min-w-0 flex-1 rounded border border-[#949cfe]/60 bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[13px] text-[var(--text-primary)] outline-none"
                                    />
                                    <button
                                      type="button"
                                      onMouseDown={(e) => e.preventDefault()}
                                      onClick={() => commitRename(th.id)}
                                      className="cursor-pointer rounded p-0.5 text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                                      title="Save title"
                                    >
                                      <Check className="h-3 w-3" />
                                    </button>
                                  </div>
                                ) : (
                                  <>
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1">
                                        {th.pinned && (
                                          <Pin className="h-2.5 w-2.5 shrink-0 text-[#949cfe]" />
                                        )}
                                        <span className="truncate font-medium">{th.title}</span>
                                      </div>
                                      <div className="flex items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                                        <span>{turnCount} turn{turnCount === 1 ? "" : "s"}</span>
                                        {matchedInBody && (
                                          <span className="rounded bg-[#4949fe]/15 px-1 text-[10px] text-[#4949fe] dark:text-[#cedffc]">
                                            Matched in chat
                                          </span>
                                        )}
                                      </div>
                                    </div>

                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setOpenMenuId(menuOpen ? null : th.id);
                                      }}
                                      title="Chat actions"
                                      className={`shrink-0 cursor-pointer rounded p-1 text-[var(--text-muted)] transition-opacity hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] ${
                                        menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                                      }`}
                                    >
                                      <MoreVertical className="h-3.5 w-3.5" />
                                    </button>

                                    {menuOpen && (
                                      <div
                                        onClick={(e) => e.stopPropagation()}
                                        className={`absolute right-1 z-50 w-36 overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1 shadow-2xl backdrop-blur-xl ${
                                          flipUp ? "bottom-full mb-1" : "top-8"
                                        }`}
                                      >
                                        {onTogglePinThread && (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              onTogglePinThread(th.id);
                                              setOpenMenuId(null);
                                            }}
                                            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                                          >
                                            {th.pinned ? (
                                              <>
                                                <PinOff className="h-3 w-3" /> Unpin
                                              </>
                                            ) : (
                                              <>
                                                <Pin className="h-3 w-3" /> Pin
                                              </>
                                            )}
                                          </button>
                                        )}
                                        {onRenameThread && (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setOpenMenuId(null);
                                              setRenameDraft(th.title);
                                              setRenamingId(th.id);
                                            }}
                                            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                                          >
                                            <Pencil className="h-3 w-3" /> Rename
                                          </button>
                                        )}
                                        {onDeleteThread && (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setOpenMenuId(null);
                                              onDeleteThread(th.id);
                                            }}
                                            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-rose-500 dark:text-rose-300 hover:bg-rose-500/12"
                                          >
                                            <Trash2 className="h-3 w-3" /> Delete
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            );
                          })
                        )}

                        {!chatSearch.trim() && hiddenThreadsCount > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowAllChats((v) => !v)}
                            className="mt-1 w-full cursor-pointer rounded-lg px-2 py-1 text-left font-mono text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          >
                            {showAllChats ? "Show less" : `Show more (+${hiddenThreadsCount})`}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Collapsible Corpus Accordion */}
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-1.5">
                    <div className="flex items-center justify-between px-1.5 py-1">
                      <button
                        type="button"
                        onClick={() => setCorpusOpen((v) => !v)}
                        className="flex flex-1 cursor-pointer items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <FileText className="h-3 w-3 text-[#949cfe]" />
                        <span>Corpus ({corpus.length})</span>
                        {corpusOpen ? (
                          <ChevronDown className="ml-auto h-3 w-3" />
                        ) : (
                          <ChevronRight className="ml-auto h-3 w-3" />
                        )}
                      </button>

                      <div className="ml-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={onSyncCache}
                          title="Sync AST cache"
                          className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          <RefreshCw className="h-3 w-3" />
                        </button>
                        {clearingCorpus ? (
                          <Loader2 className="h-3 w-3 animate-spin text-[#949cfe]" />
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
                              className="cursor-pointer rounded bg-[#4949fe]/25 px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)] hover:bg-[#4949fe]/45"
                            >
                              Clear?
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmClear(true)}
                              title="Remove entire corpus"
                              className="cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          ))
                        )}
                      </div>
                    </div>

                    {corpusOpen && (
                      <div
                        className={`mt-1 space-y-0.5 transition-opacity ${
                          clearingCorpus ? "pointer-events-none opacity-45" : "opacity-100"
                        }`}
                      >
                        {corpus.length === 0 ? (
                          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-3 text-center text-[11px] text-[var(--text-muted)]">
                            No papers yet · use + in composer or drop PDFs
                          </div>
                        ) : (
                          visibleCorpus.map((paper) => {
                            const active = activePaperId === paper.paper_id;
                            return (
                              <div
                                key={paper.paper_id}
                                onClick={() => onOpenPaper(paper.paper_id)}
                                className={`group flex cursor-pointer items-start justify-between gap-2 rounded-lg border px-2 py-1.5 transition-colors ${
                                  active
                                    ? "border-[#949cfe]/55 bg-[#4949fe]/15"
                                    : "border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[13px] font-medium leading-snug text-[var(--text-primary)]">
                                    {paper.paper_id.replace(/\.pdf$/i, "")}
                                  </div>
                                  <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                    {paper.chunks}c · {paper.tables}t · {paper.figures}f
                                  </div>
                                </div>
                                {confirmDeletePaper === paper.paper_id ? (
                                  <div
                                    onClick={(e) => e.stopPropagation()}
                                    className="flex shrink-0 items-center gap-1"
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        onDeletePaper(paper.paper_id);
                                        setConfirmDeletePaper(null);
                                      }}
                                      className="cursor-pointer rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-300 hover:bg-rose-500/35"
                                    >
                                      Confirm
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeletePaper(null)}
                                      className="cursor-pointer rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setConfirmDeletePaper(paper.paper_id);
                                    }}
                                    title={`Remove ${paper.paper_id}`}
                                    className="cursor-pointer text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                )}
                              </div>
                            );
                          })
                        )}

                        {hiddenCorpusCount > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowAllCorpus((v) => !v)}
                            className="mt-1 w-full cursor-pointer rounded-lg px-2 py-1 text-left font-mono text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          >
                            {showAllCorpus ? "Show less" : `Show more (+${hiddenCorpusCount})`}
                          </button>
                        )}

                        {onAddPdfs && (
                          <button
                            type="button"
                            onClick={onAddPdfs}
                            className="mt-2 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--border-subtle)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/50 hover:bg-[#4949fe]/10 hover:text-[var(--text-primary)]"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            <span>Add PDFs</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Collapsible Findings Accordion (hidden when empty) */}
                  {findings.length > 0 && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-1.5">
                      <button
                        type="button"
                        onClick={() => setFindingsOpen((v) => !v)}
                        className="flex w-full cursor-pointer items-center justify-between px-1.5 py-1 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex items-center gap-1.5">
                          <Bookmark className="h-3 w-3 text-[#949cfe]" />
                          Findings ({findings.length})
                        </span>
                        {findingsOpen ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </button>

                      {findingsOpen && (
                        <div className="mt-1 space-y-0.5">
                          {visibleFindings.map((item) => (
                            <div
                              key={item.id}
                              onClick={() => {
                                navigator.clipboard?.writeText(item.answer).catch(() => {});
                                setCopiedFindingId(item.id);
                                if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                                copyTimerRef.current = setTimeout(() => setCopiedFindingId(null), 1500);
                              }}
                              title="Click to copy finding"
                              className="group flex cursor-pointer items-start justify-between gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="truncate text-[13px] font-medium leading-snug text-[var(--text-primary)]">
                                    {item.query || "Pinned finding"}
                                  </div>
                                  {copiedFindingId === item.id && (
                                    <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[9px] text-emerald-400">
                                      Copied
                                    </span>
                                  )}
                                </div>
                                <div className="line-clamp-2 text-[11px] text-[var(--text-muted)]">
                                  {item.answer.slice(0, 120)}
                                </div>
                              </div>
                              {onRemoveFinding && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRemoveFinding(item.id);
                                  }}
                                  title="Remove finding"
                                  className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          ))}

                          {hiddenFindingsCount > 0 && (
                            <button
                              type="button"
                              onClick={() => setShowAllFindings((v) => !v)}
                              className="mt-1 w-full cursor-pointer rounded-lg px-2 py-1 text-left font-mono text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                            >
                              {showAllFindings ? "Show less" : `Show more (+${hiddenFindingsCount})`}
                            </button>
                          )}

                          {onExportFindings && (
                            <button
                              type="button"
                              onClick={onExportFindings}
                              className="mt-1.5 flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[#949cfe]/35 bg-[#4949fe]/12 py-1.5 font-mono text-[11px] text-[var(--text-primary)] transition-colors hover:bg-[#4949fe]/22"
                            >
                              <FileDown className="h-3 w-3 text-[#949cfe]" />
                              Export Brief PDF
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Collapsible Exported PDFs Accordion (hidden when empty) */}
                  {chatExports.length > 0 && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-1.5">
                      <button
                        type="button"
                        onClick={() => setExportsOpen((v) => !v)}
                        className="flex w-full cursor-pointer items-center justify-between px-1.5 py-1 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <span className="flex items-center gap-1.5">
                          <FileDown className="h-3 w-3 text-[#949cfe]" />
                          Exported PDFs ({chatExports.length})
                        </span>
                        {exportsOpen ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </button>

                      {exportsOpen && (
                        <div className="mt-1 space-y-0.5">
                          {visibleExports.map((item) => (
                            <div
                              key={item.filename}
                              onClick={() => onOpenExport?.(item)}
                              className="group flex cursor-pointer items-start justify-between gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)]"
                              title={`Open ${item.filename}`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[13px] font-medium leading-snug text-[var(--text-primary)]">
                                  {item.title}
                                </div>
                                <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                                  {Math.max(1, Math.round(item.size_bytes / 1024))} KB
                                </div>
                              </div>
                              {onDeleteExport && (
                                confirmDeleteExport === item.filename ? (
                                  <div
                                    onClick={(e) => e.stopPropagation()}
                                    className="flex shrink-0 items-center gap-1"
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        onDeleteExport(item.filename);
                                        setConfirmDeleteExport(null);
                                      }}
                                      className="cursor-pointer rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-300 hover:bg-rose-500/35"
                                    >
                                      Confirm
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteExport(null)}
                                      className="cursor-pointer rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setConfirmDeleteExport(item.filename);
                                    }}
                                    title={`Delete ${item.filename}`}
                                    className="cursor-pointer text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                )
                              )}
                            </div>
                          ))}

                          {hiddenExportsCount > 0 && (
                            <button
                              type="button"
                              onClick={() => setShowAllExports((v) => !v)}
                              className="mt-1 w-full cursor-pointer rounded-lg px-2 py-1 text-left font-mono text-[10px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                            >
                              {showAllExports ? "Show less" : `Show more (+${hiddenExportsCount})`}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-col items-center gap-3 pt-1 text-[var(--text-muted)]">
                <button
                  type="button"
                  onMouseEnter={() => {
                    cancelCloseTimer();
                    if (!isPinnedOpen) setPeekOpen(true);
                  }}
                  onMouseLeave={() => {
                    if (isPeekMode && !latched) schedulePeekClose();
                  }}
                  onClick={toggleSidebar}
                  title="Expand sidebar"
                  aria-label="Expand sidebar"
                  className="cursor-pointer rounded-lg p-2 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <PanelLeftOpen className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={focusSearch}
                  title="Search chats"
                  className="cursor-pointer rounded-lg p-2 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Search className="h-4 w-4" />
                </button>
                <div title={`${threads.length} Chats`} className="flex flex-col items-center gap-0.5">
                  <MessageSquare className="h-4 w-4" />
                  <span className="font-mono text-[10px]">{threads.length}</span>
                </div>
                <div title={`${corpus.length} Papers`} className="flex flex-col items-center gap-0.5">
                  <FileText className="h-4 w-4" />
                  <span className="font-mono text-[10px]">{corpus.length}</span>
                </div>
              </div>
            )}
          </div>

          {/* Bottom: User Profile + Settings Row */}
          <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
            {effectiveOpen ? (
              <div className="flex items-center justify-between gap-2 rounded-lg px-1.5 py-1.5">
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left transition-opacity hover:opacity-90"
                  title="Edit profile & settings"
                >
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#949cfe]/35 bg-gradient-to-br from-[#4949fe]/30 via-[#6366f1]/20 to-transparent font-serif text-xs text-[var(--text-primary)]">
                    {profileName.trim() ? (
                      profileName.trim().charAt(0).toUpperCase()
                    ) : (
                      <User className="h-3.5 w-3.5 text-[#949cfe]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium leading-snug text-[var(--text-primary)]">
                      {profileName.trim() || "Researcher"}
                    </div>
                    <div className="truncate text-[10px] text-[var(--text-muted)]">
                      {profileName.trim() ? "Profile & preferences" : "Set profile"}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title="Settings & Engine Inspector"
                  className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Settings className="h-3.5 w-3.5 text-[#949cfe]" />
                </button>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2">
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title={profileName.trim() || "Set profile"}
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[#949cfe]/35 bg-gradient-to-br from-[#4949fe]/30 via-[#6366f1]/20 to-transparent font-serif text-xs text-[var(--text-primary)]"
                >
                  {profileName.trim() ? (
                    profileName.trim().charAt(0).toUpperCase()
                  ) : (
                    <User className="h-3.5 w-3.5 text-[#949cfe]" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  title="Settings & Engine Inspector"
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <Settings className="h-3.5 w-3.5 text-[#949cfe]" />
                </button>
              </div>
            )}
          </div>
      </div>
    </aside>
  );
}
