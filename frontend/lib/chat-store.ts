import type { ChatMessage } from "@/lib/ui-types";

export interface SavedChatThread {
  id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  messages: ChatMessage[];
}

const LEGACY_STORAGE_PREFIX = "litgraph_threads_v1:";

export function sortThreads(threads: SavedChatThread[]): SavedChatThread[] {
  return [...threads].sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

export function sanitizeMessages(messages: ChatMessage[]): ChatMessage[] {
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

/** Clear legacy client-only thread keys so user.db is the sole durable source of truth. */
export function clearLegacyThreadStorage(): void {
  if (typeof window === "undefined") return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && key.startsWith(LEGACY_STORAGE_PREFIX)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    /* ignore storage errors */
  }
}
