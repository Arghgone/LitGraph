export interface PinnedFinding {
  id: string;
  query: string;
  answer: string;
  citations: string[];
  savedAt: number;
}

const STORAGE_PREFIX = "litgraph_findings_v1:";
const MAX_FINDINGS = 40;

function storageKey(wsId: string): string {
  return `${STORAGE_PREFIX}${wsId || "default"}`;
}

export function loadWorkspaceFindings(wsId: string): PinnedFinding[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(storageKey(wsId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((f): f is PinnedFinding => Boolean(f && f.id && typeof f.answer === "string"))
      .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  } catch {
    return [];
  }
}

function saveWorkspaceFindings(wsId: string, items: PinnedFinding[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(wsId),
      JSON.stringify(items.slice(0, MAX_FINDINGS))
    );
  } catch {
    /* ignore storage quota errors */
  }
}

export function toggleWorkspaceFinding(
  wsId: string,
  finding: Omit<PinnedFinding, "savedAt">
): { items: PinnedFinding[]; pinned: boolean } {
  const existing = loadWorkspaceFindings(wsId);
  const exists = existing.some((f) => f.id === finding.id);
  const next = exists
    ? existing.filter((f) => f.id !== finding.id)
    : [{ ...finding, savedAt: Date.now() }, ...existing].slice(0, MAX_FINDINGS);
  saveWorkspaceFindings(wsId, next);
  return { items: next, pinned: !exists };
}

export function removeWorkspaceFinding(wsId: string, id: string): PinnedFinding[] {
  const next = loadWorkspaceFindings(wsId).filter((f) => f.id !== id);
  saveWorkspaceFindings(wsId, next);
  return next;
}
