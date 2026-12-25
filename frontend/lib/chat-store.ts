import type { ChatMessage } from "@/lib/ui-types";

export interface SavedChatThread {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
}

const STORAGE_PREFIX = "litgraph_threads_v1:";
const MAX_THREADS_PER_WORKSPACE = 25;

function storageKey(wsId: string): string {
  return `${STORAGE_PREFIX}${wsId || "default"}`;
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
    return parsed
      .filter((t): t is SavedChatThread => Boolean(t && t.id && Array.isArray(t.messages)))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

function saveWorkspaceThreads(wsId: string, threads: SavedChatThread[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(wsId),
      JSON.stringify(threads.slice(0, MAX_THREADS_PER_WORKSPACE))
    );
  } catch {
    /* ignore storage quota errors */
  }
}

export function upsertWorkspaceThread(wsId: string, thread: SavedChatThread): SavedChatThread[] {
  const existing = loadWorkspaceThreads(wsId);
  const cleanThread: SavedChatThread = {
    ...thread,
    title: thread.title || makeThreadTitle(thread.messages),
    updatedAt: thread.updatedAt || Date.now(),
    messages: sanitizeMessages(thread.messages),
  };
  const next = [cleanThread, ...existing.filter((t) => t.id !== cleanThread.id)].slice(
    0,
    MAX_THREADS_PER_WORKSPACE
  );
  saveWorkspaceThreads(wsId, next);
  return next;
}

export function deleteWorkspaceThread(wsId: string, threadId: string): SavedChatThread[] {
  const existing = loadWorkspaceThreads(wsId);
  const next = existing.filter((t) => t.id !== threadId);
  saveWorkspaceThreads(wsId, next);
  return next;
}
