export interface StatusDefaults {
  top_k: number;
  max_context_chars: number;
  disable_thinking: boolean;
  reranker_enabled: boolean;
  reranker_model: string;
  decompose_enabled: boolean;
  hybrid_warm_idle_s: number;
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
  corpus_count: number;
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

export interface ChatMetaEvent {
  run_id: string;
  store: string;
  mode: string;
  mentioned: string[];
  inferred: [string, number][];
  sub_queries: string[];
  retrieval_ms: number;
  records: EvidenceRecord[];
}

export interface ChatDoneEvent {
  run_id: string;
  elapsed_ms: number;
  total_chars: number;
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
    shared_concepts: { name: string; kind: string; papers: string[] }[];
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
}

export function locatePdfSnippet(
  paperId: string,
  pageNo: number,
  snippet: string,
  fallbackBbox?: number[] | null
): Promise<LocateBBoxResponse> {
  return fetchJson<LocateBBoxResponse>(`/api/pdf/${encodeURIComponent(paperId)}/locate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      page_no: pageNo,
      snippet,
      fallback_bbox: fallbackBbox && fallbackBbox.length === 4 ? fallbackBbox : null,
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

export function getStatus(): Promise<StatusResponse> {
  return fetchJson<StatusResponse>("/api/status");
}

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
    onDone?: (done: ChatDoneEvent) => void;
    onError?: (err: string) => void;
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
    else if (event === "done" && handlers.onDone) handlers.onDone(data as ChatDoneEvent);
    else if (event === "error" && handlers.onError) handlers.onError(String(obj.message ?? "Unknown error"));
  });
}

export async function streamIngest(
  formData: FormData,
  handlers: {
    onLog?: (line: string) => void;
    onDone?: (done: IngestDoneEvent) => void;
    onError?: (err: string) => void;
  },
  signal?: AbortSignal
): Promise<void> {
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
    if (event === "log" && handlers.onLog) handlers.onLog(String(obj.line ?? ""));
    else if (event === "done" && handlers.onDone) handlers.onDone(data as IngestDoneEvent);
    else if (event === "error" && handlers.onError) handlers.onError(String(obj.message ?? "Unknown error"));
  });
}
