"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  Atom,
  BookOpen,
  Check,
  Compass,
  Cpu,
  FlaskConical,
  Layers,
  Library,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  User,
} from "lucide-react";
import type { WorkspaceInfo } from "@/lib/api";
import { ThermalOrb } from "@/components/thermal-orb";

const ICON_POOL = [
  BookOpen,
  Layers,
  Cpu,
  Atom,
  Compass,
  FlaskConical,
  Library,
  Sparkles,
];

function iconForWorkspace(id: string) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  return ICON_POOL[Math.abs(hash) % ICON_POOL.length];
}

export interface WorkspacesHomeProps {
  workspaces: WorkspaceInfo[];
  activeWorkspace: string;
  profileName: string;
  backendReady?: boolean;
  creatingWorkspace?: boolean;
  openingWorkspaceId?: string | null;
  deletingWorkspaceId?: string | null;
  hideOrb?: boolean;
  orbFromRectRef?: React.MutableRefObject<DOMRect | null>;
  onSaveProfileName: (name: string) => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: (name: string) => Promise<void> | void;
  onDeleteWorkspace: (workspaceId: string) => Promise<void> | void;
}

export function WorkspacesHome({
  workspaces,
  activeWorkspace,
  profileName,
  backendReady = true,
  creatingWorkspace = false,
  openingWorkspaceId = null,
  deletingWorkspaceId = null,
  hideOrb = false,
  orbFromRectRef,
  onSaveProfileName,
  onSelectWorkspace,
  onCreateWorkspace,
  onDeleteWorkspace,
}: WorkspacesHomeProps) {
  const [hydrated, setHydrated] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const [nameDraft, setNameDraft] = useState(profileName);
  const [creatingWs, setCreatingWs] = useState(false);
  const [wsDraft, setWsDraft] = useState("");
  const [submittingWs, setSubmittingWs] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const orbAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setHydrated(true);
  }, []);

  useEffect(() => {
    setNameDraft(profileName);
    if (profileName.trim()) {
      setEditingProfile(false);
    }
  }, [profileName]);

  useLayoutEffect(() => {
    const from = orbFromRectRef?.current;
    const el = orbAnchorRef.current;
    if (!from || !el || hideOrb) return;
    orbFromRectRef.current = null;
    el.style.transformOrigin = "center center";
    const to = el.getBoundingClientRect();
    if (to.width < 4 || from.width < 4) return;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    const scale = Math.max(0.2, Math.min(3.5, from.width / to.width));
    if (Math.hypot(dx, dy) < 2 && Math.abs(scale - 1) < 0.02) return;
    const anim = el.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})` },
        { transform: "translate3d(0, 0, 0) scale(1)" },
      ],
      { duration: 600, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" }
    );
    return () => anim.cancel();
  }, [hideOrb, orbFromRectRef]);

  const showProfileInput = editingProfile || (hydrated && !profileName.trim());

  const initial = profileName.trim()
    ? profileName.trim().charAt(0).toUpperCase()
    : null;

  const commitProfile = (e?: React.FormEvent) => {
    e?.preventDefault();
    const clean = nameDraft.trim();
    onSaveProfileName(clean);
    if (clean) setEditingProfile(false);
  };

  const commitCreateWorkspace = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const clean = wsDraft.trim();
    if (!clean || submittingWs) return;
    setSubmittingWs(true);
    try {
      await onCreateWorkspace(clean);
      setWsDraft("");
      setCreatingWs(false);
    } finally {
      setSubmittingWs(false);
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-transparent px-6 py-10 sm:px-12">
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center gap-8">
        {/* Continuous living orb anchor for Launcher -> Home -> Chat */}
        <div className="flex justify-center">
          <div
            ref={orbAnchorRef}
            data-orb-anchor="home"
            style={{ width: 96, height: 96, transformOrigin: "center center", opacity: hideOrb ? 0 : 1 }}
            className="relative inline-flex shrink-0 items-center justify-center will-change-transform"
          >
            {!hideOrb && <ThermalOrb size={96} active={false} />}
          </div>
        </div>

        {/* Profile Bar */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
          className="lg-glass-card flex flex-wrap items-center justify-between gap-4 rounded-2xl px-6 py-5"
        >
          <div className="flex items-center gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[#949cfe]/35 bg-gradient-to-br from-[#4949fe]/30 via-[#6366f1]/20 to-[#0b0a1b] font-serif text-xl text-[#f1f0ff] shadow-[0_0_24px_rgba(73,73,254,0.2)]">
              {initial ?? <User className="h-5 w-5 text-[#cedffc]" />}
            </div>

            {showProfileInput ? (
              <form onSubmit={commitProfile} className="flex flex-wrap items-center gap-2">
                <input
                  autoFocus={!profileName.trim()}
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && profileName.trim()) {
                      setNameDraft(profileName);
                      setEditingProfile(false);
                    }
                  }}
                  placeholder="What should LitGraph call you?"
                  className="w-60 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[#949cfe]"
                />
                <button
                  type="submit"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[#f1f0ff] px-3 py-1.5 text-xs font-medium text-[#050410] transition-opacity hover:opacity-90"
                >
                  <Check className="h-3.5 w-3.5" /> Save
                </button>
              </form>
            ) : (
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="font-serif text-2xl font-normal tracking-[-0.02em] text-[var(--text-primary)]">
                    {profileName}
                  </h1>
                  <button
                    type="button"
                    onClick={() => {
                      setNameDraft(profileName);
                      setEditingProfile(true);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-xs text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    title="Edit name"
                  >
                    <Pencil className="h-3 w-3" /> Edit
                  </button>
                </div>
                <p className="text-xs font-light text-[var(--text-muted)]">
                  Select a workspace to continue your research
                </p>
              </div>
            )}
          </div>

          <div className="font-mono text-xs text-[var(--text-muted)]">
            {backendReady
              ? `${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"}`
              : "Connecting…"}
          </div>
        </motion.div>

        {/* Workspaces Grid */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {!backendReady && workspaces.length === 0 &&
            [0, 1, 2].map((i) => (
              <div
                key={`ws-skel-${i}`}
                className="lg-glass-card flex min-h-[148px] flex-col justify-between rounded-2xl p-5"
              >
                <div className="h-9 w-9 animate-pulse rounded-xl bg-white/10" />
                <div className="mt-4 space-y-2">
                  <div className="h-4 w-2/3 animate-pulse rounded bg-white/12" />
                  <div className="h-3 w-1/2 animate-pulse rounded bg-white/8" />
                </div>
              </div>
            ))}
          {workspaces.map((ws, idx) => {
            const Icon = iconForWorkspace(ws.id);
            const isActive = ws.id === activeWorkspace;
            const isOpening = openingWorkspaceId === ws.id;
            const isDeleting = deletingWorkspaceId === ws.id;
            const isConfirmingDelete = confirmDeleteId === ws.id;

            return (
              <motion.div
                key={ws.id}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{
                  duration: 0.3,
                  delay: Math.min(idx * 0.04, 0.2),
                  ease: [0.22, 1, 0.36, 1],
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (openingWorkspaceId || isDeleting || isConfirmingDelete) return;
                    onSelectWorkspace(ws.id);
                  }
                }}
                onClick={() => {
                  if (openingWorkspaceId || isDeleting || isConfirmingDelete) return;
                  onSelectWorkspace(ws.id);
                }}
                className={`lg-glass-card group relative flex min-h-[148px] flex-col justify-between rounded-2xl p-5 transition-all ${
                  isOpening || isDeleting
                    ? "cursor-wait opacity-85"
                    : "cursor-pointer"
                } ${
                  isActive
                    ? "!border-[#7aa2ff]/55 shadow-[0_8px_28px_rgba(59,82,254,0.22)]"
                    : "hover:!border-[#7aa2ff]/45"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[#949cfe]">
                    {isOpening || isDeleting ? (
                      <Loader2 className="h-4.5 w-4.5 animate-spin" />
                    ) : (
                      <Icon className="h-4.5 w-4.5" />
                    )}
                  </div>

                  {!ws.is_default && !isOpening && !isDeleting && (
                    isConfirmingDelete ? (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-[#0b0a1b]/90 px-1.5 py-0.5 text-[10px] shadow-md backdrop-blur-md"
                      >
                        <button
                          type="button"
                          onClick={async () => {
                            setConfirmDeleteId(null);
                            await onDeleteWorkspace(ws.id);
                          }}
                          className="cursor-pointer rounded px-1.5 py-0.5 font-medium text-rose-300 hover:bg-rose-500/20"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="cursor-pointer rounded px-1.5 py-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteId(ws.id);
                        }}
                        title={`Delete ${ws.name}`}
                        className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] opacity-0 transition-opacity hover:bg-rose-500/15 hover:text-rose-300 group-hover:opacity-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )
                  )}
                </div>

                <div className="mt-4">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate font-serif text-lg font-normal tracking-[-0.015em] text-[var(--text-primary)]">
                      {ws.name}
                    </h2>
                    {isOpening ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#4949fe]/20 px-2 py-0.5 font-mono text-[10px] text-[#cedffc]">
                        Opening…
                      </span>
                    ) : isDeleting ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-500/18 px-2 py-0.5 font-mono text-[10px] text-rose-200">
                        Deleting…
                      </span>
                    ) : isActive ? (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#949cfe]" />
                    ) : null}
                  </div>
                  <div className="mt-1.5 flex items-center gap-3 font-mono text-[11px] text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1">
                      <BookOpen className="h-3 w-3 opacity-70" />
                      {ws.paper_count} paper{ws.paper_count === 1 ? "" : "s"}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <MessageSquare className="h-3 w-3 opacity-70" />
                      {ws.chat_count ?? 0} chat{(ws.chat_count ?? 0) === 1 ? "" : "s"}
                    </span>
                  </div>
                </div>
              </motion.div>
            );
          })}

          {/* Create New Workspace Card */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3, delay: 0.08, ease: [0.22, 1, 0.36, 1] }}
            onClick={() => {
              if (!backendReady) return;
              if (!creatingWs) setCreatingWs(true);
            }}
            className={`flex min-h-[148px] flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]/40 p-5 text-center transition-colors ${
              backendReady
                ? "cursor-pointer hover:border-[#949cfe]/60 hover:bg-[var(--bg-subtle)]"
                : "cursor-not-allowed opacity-60"
            }`}
          >
            {!backendReady ? (
              <>
                <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 text-[#949cfe]">
                  <Loader2 className="h-4.5 w-4.5 animate-spin" />
                </div>
                <div className="text-sm font-medium text-[var(--text-primary)]">
                  New Workspace
                </div>
                <div className="mt-0.5 text-xs font-light text-[var(--text-muted)]">
                  Connecting to local library…
                </div>
              </>
            ) : creatingWs ? (
              <form
                onSubmit={commitCreateWorkspace}
                onClick={(e) => e.stopPropagation()}
                className="flex w-full flex-col gap-2.5"
              >
                <input
                  autoFocus
                  disabled={submittingWs || creatingWorkspace}
                  value={wsDraft}
                  onChange={(e) => setWsDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && !submittingWs && !creatingWorkspace) {
                      setCreatingWs(false);
                      setWsDraft("");
                    }
                  }}
                  placeholder="Workspace name…"
                  className="w-full rounded-lg border border-[#949cfe]/55 bg-[var(--bg-elevated)] px-3 py-1.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none disabled:opacity-60"
                />
                {submittingWs || creatingWorkspace ? (
                  <div className="flex items-center justify-center gap-2 py-1 font-mono text-xs text-[#949cfe]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span className="truncate">Creating {wsDraft.trim() || "workspace"}…</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingWs(false);
                        setWsDraft("");
                      }}
                      className="cursor-pointer rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={!wsDraft.trim()}
                      className="cursor-pointer rounded-md bg-[#f1f0ff] px-3 py-1 text-xs font-medium text-[#050410] hover:opacity-90 disabled:opacity-40"
                    >
                      Create
                    </button>
                  </div>
                )}
              </form>
            ) : (
              <>
                <div className="mb-2 flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 text-[#949cfe]">
                  <Plus className="h-5 w-5" />
                </div>
                <div className="text-sm font-medium text-[var(--text-primary)]">
                  New Workspace
                </div>
                <div className="mt-0.5 text-xs font-light text-[var(--text-muted)]">
                  Isolated corpus &amp; knowledge graph
                </div>
              </>
            )}
          </motion.div>
        </div>
      </div>
    </div>
  );
}

export default WorkspacesHome;
