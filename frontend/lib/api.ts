export interface StatusDefaults {
  top_k: number;
  max_context_chars: number;
  disable_thinking: boolean;
  reranker_enabled: boolean;
  reranker_model: string;
  decompose_enabled: boolean;
  hybrid_warm_idle_s: number;
}

export interface IngestProgressSnapshot {
  active: boolean;
  current_stage: "warmup" | "parse_ocr" | "embed" | "graph_links" | "ready";
  total_pages: number;
  completed_pages: number;
  worker_count: number;
  pages_by_file?: Record<string, number>;
  scanned_pages_by_file?: Record<string, number>;
}

export interface StatusResponse {
  profile: string;
  has_gpu: boolean;
  vram_mb: number;
  parser_mode: string;
  vram_swap: boolean;
  use_neo4j: boolean;
  llm_idle_timeout_s: number;
  store: string;
  gpu_state?: string;
  gpu_error?: string | null;
  llm_online: boolean;
  llm_model: string;
  hybrid_warm_online: boolean;
  streaming_stt_available?: boolean;
  streaming_stt_engine?: string | null;
  tinyasr_available?: boolean;
  tinyasr_engine?: string | null;
  corpus_count: number;
  ingest_progress?: IngestProgressSnapshot;
  defaults: StatusDefaults;
}

export interface CorpusItem {
  paper_id: string;
  title: string;
  size_mb: number;
  parser_mode: string;
  chunks: number;
  tables: number;
  figures: number;
  cached: boolean;
}

export interface CorpusResponse {
  store: string;
  papers: CorpusItem[];
}

export interface EvidenceRecord {
  cid: string;
  chunk_index: number | null;
  text: string;
  prev_text?: string;
  next_text?: string;
  page_no: number;
  bbox: number[];
  bboxes?: number[][];
  section: string;
  paper_id: string;
  paper_title?: string;
  table_markdown?: string | null;
  figure_captions?: string[];
  signals: string[];
  score: number;
  wrrf_score?: number;
  rerank_score?: number;
  mode?: string;
}

export interface EvidenceMapEntry {
  id: string;
  paper_id: string;
  page_no: number;
  bbox?: number[];
  bboxes?: number[][];
  quote?: string;
}

export interface CitationWarning {
  citation: string;
  paper_id?: string;
  page_no?: number;
  reason: string;
}

export interface ChatMetaEvent {
  run_id: string;
  store: string;
  mode: string;
  mentioned: string[];
  inferred: [string, number][];
  sub_queries: string[];
  retrieval_ms: number;
  records: EvidenceRecord[];
  evidence_map?: Record<string, EvidenceMapEntry>;
}

export interface ChatDoneEvent {
  run_id: string;
  elapsed_ms: number;
  total_chars: number;
  validated_text?: string;
  citation_warnings?: CitationWarning[];
}

export interface ChatRequest {
  query: string;
  top_k?: number;
  max_context_chars?: number;
  temperature?: number;
  rerank?: boolean;
  decompose?: boolean;
  disable_thinking?: boolean;
  history?: { role: "user" | "assistant"; content: string }[];
  active_paper_ids?: string[];
}

export interface IngestDoneEvent {
  run_id: string;
  returncode: number;
  elapsed_s: number;
  corpus: CorpusItem[];
}

export interface GraphNode {
  id: string;
  type: "paper" | "concept" | "citation";
  kind?: string;
  label: string;
  title?: string;
  paper_id?: string;
  paper_count?: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  type: "USES_CONCEPT" | "CITES_REF" | "CITES_PAPER";
  label: string;
}

export interface GraphResponse {
  store: string;
  stats: {
    papers: number;
    shared_concepts: number;
    shared_citations: number;
    direct_citations: number;
    nodes: number;
    edges: number;
  };
  nodes: GraphNode[];
  edges: GraphEdge[];
  raw: {
    shared_concepts: { name: string; kind: string; papers: string[]; aliases?: string[] }[];
    shared_citations: { key: string; label: string; papers: string[] }[];
    direct_citations: { source: string; target: string; via: string }[];
  };
}

export function getApiBase(): string {
  const envBase = process.env.NEXT_PUBLIC_API_BASE?.trim();
  if (envBase) return envBase.replace(/\/$/, "");
  if (typeof window !== "undefined") {
    if (window.location.port === "3000") {
      return "http://127.0.0.1:8000";
    }
  }
  return "";
}

export function pdfUrl(paperId: string): string {
  return `${getApiBase()}/api/pdfs/${encodeURIComponent(paperId)}`;
}

export interface LocateBBoxResponse {
  bbox: number[] | null;
  exact: boolean;
  page_no: number;
  sub_bboxes?: number[][];
  sub_bboxes_norm?: number[][];
  matched_text?: string;
  match_score?: number;
}

export function locatePdfSnippet(
  paperId: string,
  pageNo: number,
  snippet: string,
  fallbackBbox?: number[] | null,
  opts?: { quote?: string; chunk_bbox?: string }
): Promise<LocateBBoxResponse> {
  return fetchJson<LocateBBoxResponse>(`/api/pdf/${encodeURIComponent(paperId)}/locate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      page_no: pageNo,
      snippet,
      fallback_bbox: fallbackBbox && fallbackBbox.length === 4 ? fallbackBbox : null,
      quote: opts?.quote ?? null,
      chunk_bbox: opts?.chunk_bbox ?? null,
    }),
  });
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiBase()}${path}`, init);
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status} ${res.statusText}: ${detail}`);
  }
  return (await res.json()) as T;
}

export function getHealth(): Promise<{ ok: boolean }> {
  return fetchJson<{ ok: boolean }>("/api/health");
}

export function getStatus(): Promise<StatusResponse> {
  return fetchJson<StatusResponse>("/api/status");
}

// ---------------------------------------------------------------------------
// v4 Workspaces
// ---------------------------------------------------------------------------
export interface WorkspaceInfo {
  id: string;
  name: string;
  description: string;
  active: boolean;
  is_default: boolean;
  paper_count: number;
  chat_count?: number;
  created_at?: number;
}

export interface WorkspacesResponse {
  active: string;
  workspaces: WorkspaceInfo[];
}

export function listWorkspaces(): Promise<WorkspacesResponse> {
  return fetchJson<WorkspacesResponse>("/api/workspaces");
}

export function createWorkspace(
  name: string,
  description = "",
  switchTo = true
): Promise<{ ok: boolean; workspace: WorkspaceInfo; active: string; workspaces: WorkspaceInfo[] }> {
  return fetchJson("/api/workspaces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, description, switch: switchTo }),
  });
}

export function switchWorkspace(
  id: string
): Promise<{ ok: boolean; active: string; workspace: WorkspaceInfo; corpus_count: number }> {
  return fetchJson(`/api/workspaces/${encodeURIComponent(id)}/switch`, { method: "POST" });
}

export function deleteWorkspace(
  id: string
): Promise<{ ok: boolean; deleted: string; active: string; switched_to_default: boolean; workspaces: WorkspaceInfo[] }> {
  return fetchJson(`/api/workspaces/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// ---------------------------------------------------------------------------
// v4 Exports (Matrix, BibTeX, Citation Audit)
// ---------------------------------------------------------------------------
export interface ExportMatrixOptions {
  paper_ids?: string[] | null;
  columns?: string[] | null;
  format?: "markdown" | "csv" | "json";
}

export interface ExportMatrixResponse {
  format: "markdown" | "csv" | "json";
  content: string | Record<string, unknown>[];
  paper_count: number;
  columns: string[];
}

export function exportMatrix(opts: ExportMatrixOptions = {}): Promise<ExportMatrixResponse> {
  return fetchJson<ExportMatrixResponse>("/api/export/matrix", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      paper_ids: opts.paper_ids ?? null,
      columns: opts.columns ?? null,
      format: opts.format ?? "markdown",
    }),
  });
}

export async function exportBibtex(paperIds?: string[]): Promise<string> {
  const qs = paperIds && paperIds.length ? `?paper_ids=${encodeURIComponent(paperIds.join(","))}` : "";
  const res = await fetch(`${getApiBase()}/api/export/bibtex${qs}`);
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}`);
  }
  return res.text();
}

export interface ExportAuditPayload {
  query: string;
  answer: string;
  records: EvidenceRecord[];
  format?: "markdown" | "json";
}

export interface ExportAuditResponse {
  format: "markdown" | "json";
  content?: string;
  rows?: Record<string, unknown>[];
  row_count?: number;
  cited_count?: number;
}

export function exportAudit(payload: ExportAuditPayload): Promise<ExportAuditResponse> {
  return fetchJson<ExportAuditResponse>("/api/export/audit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: payload.query,
      answer: payload.answer,
      records: payload.records,
      format: payload.format ?? "markdown",
    }),
  });
}

export interface ChatExportItem {
  filename: string;
  title: string;
  size_bytes: number;
  created_at: number;
  url: string;
}

export function exportChatPdf(
  title: string,
  messages: Array<{ role: string; content: string }>
): Promise<ChatExportItem> {
  return fetchJson<ChatExportItem>("/api/chat/export-pdf", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, messages }),
  });
}

export function listChatExports(): Promise<{ exports: ChatExportItem[] }> {
  return fetchJson<{ exports: ChatExportItem[] }>("/api/exports");
}

export function exportPdfUrl(filename: string): string {
  return `${getApiBase()}/api/exports/${encodeURIComponent(filename)}`;
}

export function deleteChatExport(filename: string): Promise<{ ok: boolean; deleted: string }> {
  return fetchJson(`/api/exports/${encodeURIComponent(filename)}`, {
    method: "DELETE",
  });
}

export function getFollowups(req: {
  query: string;
  answer: string;
  records: EvidenceRecord[];
}): Promise<{ followups: string[] }> {
  return fetchJson<{ followups: string[] }>("/api/chat/followups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
}

export function generateChatTitle(
  query: string,
  answer: string
): Promise<{ title: string }> {
  return fetchJson<{ title: string }>("/api/chat/title", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, answer }),
  });
}

// ---------------------------------------------------------------------------
// v4 Typed Telemetry Contracts
// ---------------------------------------------------------------------------
export interface IngestPhaseEvent {
  type: "phase";
  phase: "preflight" | "odl_parse" | "ast_build" | "embed_index" | "graph_links" | "llm_restore" | "complete";
  ts_ms: number;
  current_stage?: "warmup" | "parse_ocr" | "embed" | "graph_links" | "ready";
  total_pages?: number;
  completed_pages?: number;
  worker_count?: number;
  meta: Record<string, unknown>;
}

export interface EmbedProgressEvent {
  type: "embed_progress";
  current_stage?: "embed" | "graph_links";
  embedded_units: number;
  total_units: number;
  embedded_files: number;
  total_files: number;
  paper_id?: string;
}

export interface PaperProgressEvent {
  type: "paper_progress";
  phase: "ast_build" | "parsed" | "embed_index" | "delta_skip";
  paper_id: string;
  completed: number;
  total: number;
  pages?: number;
  completed_pages?: number;
  total_pages?: number;
  current_stage?: "warmup" | "parse_ocr" | "embed" | "graph_links" | "ready";
  worker_count?: number;
  stats: {
    chunks: number;
    tables: number;
    figures: number;
    formulas: number;
  };
}

export type IngestTypedEvent = IngestPhaseEvent | PaperProgressEvent | EmbedProgressEvent;

export interface QueryRouteEvent {
  type: "query_route";
  mode: string;
  rewrite_from: string | null;
  rewrite_to: string | null;
  route_ms: number;
}

export interface RetrievalCandidatesEvent {
  type: "retrieval_candidates";
  candidates: { paper_id: string; page: number | null; score: number }[];
  recall_ms: number;
}

export interface RerankSurvivorsEvent {
  type: "rerank_survivors";
  survivors: { paper_id: string; page: number | null; logit: number }[];
  pruned_count: number;
  top1_logit: number | null;
  low_conf: boolean;
  rerank_ms: number;
}

export interface LowConfidenceEvent {
  type: "low_confidence";
  reason: string;
  top1_logit: number | null;
}

export interface AbstainEvent {
  type: "abstain";
  reason: string;
  top1_logit: number | null;
}

export type ChatTelemetryEvent =
  | QueryRouteEvent
  | RetrievalCandidatesEvent
  | RerankSurvivorsEvent
  | LowConfidenceEvent
  | AbstainEvent;

export function getCorpus(): Promise<CorpusResponse> {
  return fetchJson<CorpusResponse>("/api/corpus");
}

export function clearCorpus(): Promise<{ ok: boolean; removed_files: number; store: string }> {
  return fetchJson("/api/corpus", { method: "DELETE" });
}

export function deletePaper(paperId: string): Promise<{ ok: boolean; deleted: string; store: string }> {
  return fetchJson(`/api/corpus/${encodeURIComponent(paperId)}`, { method: "DELETE" });
}

export function syncCache(): Promise<{ ok: boolean; synced: number; store: string }> {
  return fetchJson("/api/sync", { method: "POST" });
}

export function getGraph(minShared = 2): Promise<GraphResponse> {
  return fetchJson<GraphResponse>(`/api/graph?min_shared=${encodeURIComponent(String(minShared))}`);
}

export function startLlm(): Promise<{ ok: boolean; llm_online: boolean }> {
  return fetchJson("/api/llm/start", { method: "POST" });
}

export function stopLlm(): Promise<{ ok: boolean; llm_online: boolean }> {
  return fetchJson("/api/llm/stop", { method: "POST" });
}

export function startHybrid(ocr = false): Promise<{ ok: boolean; url: string | null; llm_online: boolean }> {
  return fetchJson("/api/hybrid/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ocr, reload_llm: false }),
  });
}

export function stopHybrid(reloadLlm = true): Promise<{ ok: boolean; hybrid_stopped: boolean; llm_online: boolean }> {
  return fetchJson("/api/hybrid/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ocr: false, reload_llm: reloadLlm }),
  });
}

export function runProbe(): Promise<Record<string, unknown>> {
  return fetchJson("/api/diagnostics/probe", { method: "POST" });
}

export async function getReport(): Promise<string> {
  const res = await fetch(`${getApiBase()}/api/diagnostics/report`);
  if (!res.ok) {
    throw new Error(`${res.status} ${res.statusText}`);
  }
  return res.text();
}

export function clearLogs(): Promise<{ ok: boolean; removed: number }> {
  return fetchJson("/api/diagnostics/logs", { method: "DELETE" });
}

export async function streamSSE(
  response: Response,
  onEvent: (event: string, data: unknown) => void
): Promise<void> {
  if (!response.body) {
    throw new Error("Empty streaming response body.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx !== -1) {
      const rawBlock = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      sepIdx = buffer.indexOf("\n\n");

      let eventName = "message";
      const dataLines: string[] = [];
      for (const rawLine of rawBlock.split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length > 0) {
        const joined = dataLines.join("\n");
        try {
          onEvent(eventName, JSON.parse(joined));
        } catch {
          onEvent(eventName, joined);
        }
      }
    }
  }
}

export async function streamChat(
  req: ChatRequest,
  handlers: {
    onStatus?: (msg: string) => void;
    onMeta?: (meta: ChatMetaEvent) => void;
    onToken?: (text: string) => void;
    onFollowups?: (followups: string[]) => void;
    onDone?: (done: ChatDoneEvent) => void;
    onError?: (err: string) => void;
    onTelemetry?: (ev: ChatTelemetryEvent) => void;
  },
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(`${getApiBase()}/api/chat/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status} ${res.statusText}: ${detail}`);
  }
  await streamSSE(res, (event, data) => {
    const obj = (data ?? {}) as Record<string, unknown>;
    if (event === "status" && handlers.onStatus) handlers.onStatus(String(obj.message ?? ""));
    else if (event === "meta" && handlers.onMeta) handlers.onMeta(data as ChatMetaEvent);
    else if (event === "token" && handlers.onToken) handlers.onToken(String(obj.text ?? ""));
    else if (event === "followups" && handlers.onFollowups) {
      const list = Array.isArray(obj.followups)
        ? obj.followups.map((x) => String(x)).filter(Boolean)
        : [];
      handlers.onFollowups(list);
    } else if (event === "done" && handlers.onDone) handlers.onDone(data as ChatDoneEvent);
    else if (event === "error" && handlers.onError) handlers.onError(String(obj.message ?? "Unknown error"));
    else if (
      handlers.onTelemetry &&
      (event === "query_route" ||
        event === "retrieval_candidates" ||
        event === "rerank_survivors" ||
        event === "low_confidence" ||
        event === "abstain")
    ) {
      handlers.onTelemetry(data as ChatTelemetryEvent);
    }
  });
}

export async function streamIngest(
  formData: FormData,
  handlers: {
    onLog?: (line: string) => void;
    onLine?: (line: string) => void;
    onEvent?: (ev: IngestTypedEvent) => void;
    onDone?: (done: IngestDoneEvent) => void;
    onError?: (err: string) => void;
  },
  signal?: AbortSignal,
  opts?: { force?: boolean; deep_scientific?: boolean; force_ocr?: boolean }
): Promise<void> {
  if (opts?.force !== undefined && !formData.has("force")) {
    formData.set("force", String(opts.force));
  }
  if (opts?.deep_scientific !== undefined && !formData.has("deep_scientific")) {
    formData.set("deep_scientific", String(opts.deep_scientific));
  }
  if (opts?.force_ocr !== undefined && !formData.has("force_ocr")) {
    formData.set("force_ocr", String(opts.force_ocr));
  }
  const res = await fetch(`${getApiBase()}/api/ingest/stream`, {
    method: "POST",
    body: formData,
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status} ${res.statusText}: ${detail}`);
  }
  await streamSSE(res, (event, data) => {
    const obj = (data ?? {}) as Record<string, unknown>;
    if (event === "log") {
      const line = String(obj.line ?? "");
      if (handlers.onLog) handlers.onLog(line);
      if (handlers.onLine) handlers.onLine(line);
    } else if (event === "done" && handlers.onDone) {
      handlers.onDone(data as IngestDoneEvent);
    } else if (event === "error" && handlers.onError) {
      handlers.onError(String(obj.message ?? "Unknown error"));
    } else if (
      handlers.onEvent &&
      (obj.type === "phase" || obj.type === "paper_progress")
    ) {
      handlers.onEvent(obj as unknown as IngestTypedEvent);
    }
  });
}

export interface VoiceOption {
  id: string;
  label: string;
  lang: string;
}

export interface VoiceSubsystemStatus {
  available: boolean;
  engine: string;
  device: string;
  compute_type?: string;
  tier?: string;
  model_path?: string | null;
  voices_path?: string | null;
  cached_tiers?: string[];
  reason?: string;
}

export interface VoiceStatus {
  offline_only?: boolean;
  cached_stt_tiers?: string[];
  stt?: VoiceSubsystemStatus;
  tts?: VoiceSubsystemStatus;
  available_ram_gb: number;
  stt_ready: boolean;
  stt_tier: string;
  stt_loaded: string | null;
  tts_ready: boolean;
  tts_tier: string;
  tts_loaded: string | null;
  streaming_stt_available?: boolean;
  streaming_stt_engine?: string | null;
  tinyasr_available?: boolean;
  tinyasr_engine?: string | null;
  voices: VoiceOption[];
}

export function getVoiceStatus(): Promise<VoiceStatus> {
  return fetchJson<VoiceStatus>("/api/voice/status");
}

// ---------------------------------------------------------------------------
// v4 user.db persistence (/api/chats & /api/findings)
// ---------------------------------------------------------------------------
export interface PersistedChatThread {
  id: string;
  title: string;
  updatedAt: number;
  createdAt?: number;
  pinned?: boolean;
  messages: unknown[];
}

export interface PersistedFinding {
  id: string;
  threadId?: string | null;
  query: string;
  answer: string;
  note?: string;
  citations: string[];
  savedAt: number;
}

export function listChatsApi(): Promise<{ threads: PersistedChatThread[] }> {
  return fetchJson<{ threads: PersistedChatThread[] }>("/api/chats");
}

export function upsertChatApi(
  thread: PersistedChatThread
): Promise<{ ok: boolean; thread: { id: string; title: string; pinned: boolean; updatedAt: number } }> {
  return fetchJson(`/api/chats/${encodeURIComponent(thread.id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(thread),
  });
}

export function patchChatApi(
  threadId: string,
  patch: { title?: string; pinned?: boolean }
): Promise<{ ok: boolean; id: string }> {
  return fetchJson(`/api/chats/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export function deleteChatApi(threadId: string): Promise<{ ok: boolean; deleted: string }> {
  return fetchJson(`/api/chats/${encodeURIComponent(threadId)}`, {
    method: "DELETE",
  });
}

export function listFindingsApi(): Promise<{ findings: PersistedFinding[] }> {
  return fetchJson<{ findings: PersistedFinding[] }>("/api/findings");
}

export function upsertFindingApi(
  finding: PersistedFinding
): Promise<{ ok: boolean; finding: { id: string; savedAt: number } }> {
  return fetchJson("/api/findings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(finding),
  });
}

export function deleteFindingApi(findingId: string): Promise<{ ok: boolean; deleted: string }> {
  return fetchJson(`/api/findings/${encodeURIComponent(findingId)}`, {
    method: "DELETE",
  });
}

export function warmupOfflineStt(model?: string): void {
  void fetch(`${getApiBase()}/api/voice/warmup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: model && model !== "auto" ? model : null }),
  }).catch(() => {});
}

export async function transcribeAudioOffline(
  wav: Blob,
  optsOrModel?:
    | string
    | { model?: string; partial?: boolean; signal?: AbortSignal; activePaperId?: string; promptHints?: string }
): Promise<{
  text: string;
  model: string;
  elapsed_ms: number;
  skipped?: boolean;
  peak?: number;
  duration_s?: number;
}> {
  const opts =
    typeof optsOrModel === "string"
      ? { model: optsOrModel, partial: false }
      : (optsOrModel ?? {});
  const fd = new FormData();
  fd.append("audio", wav, "dictation.wav");
  if (opts.model === "tiny.en" || opts.model === "base.en" || opts.model === "small.en") {
    fd.append("model", opts.model);
  }
  fd.append("partial", opts.partial ? "true" : "false");
  if (opts.activePaperId) {
    fd.append("active_paper_id", opts.activePaperId);
  }
  if (opts.promptHints) {
    fd.append("prompt_hints", opts.promptHints);
  }

  const timeoutMs = opts.partial ? 4500 : 8000;
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await fetch(`${getApiBase()}/api/voice/transcribe`, {
      method: "POST",
      body: fd,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      const err = new Error(`${res.status} ${res.statusText}: ${detail}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function synthesizeSpeechOffline(
  text: string,
  voice = "af_heart",
  speed = 1.05,
  signal?: AbortSignal
): Promise<Blob> {
  const res = await fetch(`${getApiBase()}/api/voice/speak`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice, speed }),
    signal,
  });
  if (!res.ok) {
    const err = new Error(`TTS ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.blob();
}
