export interface PinnedFinding {
  id: string;
  query: string;
  answer: string;
  citations: string[];
  savedAt: number;
}

const LEGACY_STORAGE_PREFIX = "litgraph_findings_v1:";

/** Clear legacy client-only findings keys so user.db is the sole durable source of truth. */
export function clearLegacyFindingsStorage(): void {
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
