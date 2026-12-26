import type { ChatMessage } from "@/lib/ui-types";

export interface SavedChatThread {
  id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  messages: ChatMessage[];
}

const STORAGE_PREFIX = "litgraph_threads_v1:";
const MAX_THREADS_PER_WORKSPACE = 25;

function storageKey(wsId: string): string {
  return `${STORAGE_PREFIX}${wsId || "default"}`;
}

function sortThreads(threads: SavedChatThread[]): SavedChatThread[] {
  return [...threads].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

function sanitizeMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => ({
    ...m,
    isStreaming: false,
    dockedFromComposer: false,
  }));
}

export function makeThreadTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim());
  if (!firstUser) return "New conversation";
  const clean = firstUser.content.replace(/\s+/g, " ").trim();
  return clean.length > 44 ? `${clean.slice(0, 42)}…` : clean;
}

export function loadWorkspaceThreads(wsId: string): SavedChatThread[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey(wsId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortThreads(
      parsed.filter((t): t is SavedChatThread => Boolean(t && t.id && Array.isArray(t.messages)))
    );
  } catch {
    return [];
  }
}

function saveWorkspaceThreads(wsId: string, threads: SavedChatThread[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(wsId),
      JSON.stringify(sortThreads(threads).slice(0, MAX_THREADS_PER_WORKSPACE))
    );
  } catch {
    /* ignore storage quota errors */
  }
}

export function upsertWorkspaceThread(wsId: string, thread: SavedChatThread): SavedChatThread[] {
  const existing = loadWorkspaceThreads(wsId);
  const prev = existing.find((t) => t.id === thread.id);
  const cleanThread: SavedChatThread = {
    ...thread,
    pinned: thread.pinned ?? prev?.pinned ?? false,
    title: thread.title || prev?.title || makeThreadTitle(thread.messages),
    updatedAt: thread.updatedAt || Date.now(),
    messages: sanitizeMessages(thread.messages),
  };
  const next = sortThreads([
    cleanThread,
    ...existing.filter((t) => t.id !== cleanThread.id),
  ]).slice(0, MAX_THREADS_PER_WORKSPACE);
  saveWorkspaceThreads(wsId, next);
  return next;
}

export function renameWorkspaceThread(
  wsId: string,
  threadId: string,
  newTitle: string
): SavedChatThread[] {
  const trimmed = newTitle.trim();
  if (!trimmed) return loadWorkspaceThreads(wsId);
  const existing = loadWorkspaceThreads(wsId);
  const next = sortThreads(
    existing.map((t) => (t.id === threadId ? { ...t, title: trimmed } : t))
  );
  saveWorkspaceThreads(wsId, next);
  return next;
}

export function togglePinWorkspaceThread(
  wsId: string,
  threadId: string
): SavedChatThread[] {
  const existing = loadWorkspaceThreads(wsId);
  const next = sortThreads(
    existing.map((t) => (t.id === threadId ? { ...t, pinned: !t.pinned } : t))
  );
  saveWorkspaceThreads(wsId, next);
  return next;
}

export function deleteWorkspaceThread(wsId: string, threadId: string): SavedChatThread[] {
  const existing = loadWorkspaceThreads(wsId);
  const next = sortThreads(existing.filter((t) => t.id !== threadId));
  saveWorkspaceThreads(wsId, next);
  return next;
}
