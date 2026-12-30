import type {
  AbstainEvent,
  CitationWarning,
  EvidenceMapEntry,
  EvidenceRecord,
  IngestPhaseEvent,
  LowConfidenceEvent,
  PaperProgressEvent,
  QueryRouteEvent,
  RerankSurvivorsEvent,
  RetrievalCandidatesEvent,
} from "@/lib/api";

export interface QueryTelemetryState {
  route?: QueryRouteEvent;
  recall?: RetrievalCandidatesEvent;
  rerank?: RerankSurvivorsEvent;
  lowConfidence?: LowConfidenceEvent;
  abstain?: AbstainEvent;
}

export interface PaperProgressSnapshot {
  paper_id: string;
  phase: PaperProgressEvent["phase"];
  completed: number;
  total: number;
  pages?: number;
  stats: PaperProgressEvent["stats"];
}

export interface OriginRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface IngestFileOrigin {
  name: string;
  size: number;
  origin?: OriginRect;
}

export interface IngestTelemetryState {
  active: boolean;
  phase: IngestPhaseEvent["phase"] | "idle";
  currentStage?: "warmup" | "parse_ocr" | "embed" | "graph_links" | "ready";
  totalPages?: number;
  completedPages?: number;
  pagesByFile?: Record<string, number>;
  scannedPagesByFile?: Record<string, number>;
  workerCount?: number;
  embeddedUnits?: number;
  totalUnits?: number;
  embeddedFiles?: number;
  totalEmbedFiles?: number;
  startedAt: number | null;
  elapsedSec: number | null;
  files: IngestFileOrigin[];
  papers: Record<string, PaperProgressSnapshot>;
  lines: string[];
  mode: "local" | "hybrid";
  deepScientific: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  records?: EvidenceRecord[];
  evidence_map?: Record<string, EvidenceMapEntry>;
  citation_warnings?: CitationWarning[];
  followups?: string[];
  telemetry?: QueryTelemetryState;
  elapsedMs?: number;
  isStreaming?: boolean;
  dockedFromComposer?: boolean;
}

export interface CitationSparkFlight {
  id: number;
  fromX: number;
  fromY: number;
  paperId: string;
  page: number;
}

export interface ActivePdfTarget {
  paperId: string;
  page: number;
  highlightPage?: number;
  bbox?: number[] | null;
  subBboxesNorm?: number[][];
  matchedText?: string;
  matchScore?: number;
  snippet?: string;
  spotlightTriggerId?: number;
  locateDone?: boolean;
  pdfUrlOverride?: string;
}