"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import {
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  FileText,
  MapPin,
  Square,
  Table2,
  X,
} from "lucide-react";
import { exportAudit, type ChatDoneEvent, type ChatMetaEvent, type CorpusItem, type EvidenceRecord } from "@/lib/api";
import { ConversationMinimap, type MinimapItem } from "@/components/conversation-minimap";
import type { QueryTelemetryState } from "@/components/engineering-drawer";
import { GuardrailBanner, StreamingInkProse } from "@/components/ink-stream-text";
import { QueryMotionHud } from "@/components/query-motion-hud";
import { ThermalOrb } from "@/components/thermal-orb";
import { GlyphMoundVoiceInput } from "@/components/ui/glyph-mound-voice-input";
import { MorphingText } from "@/components/ui/morphing-text";
import { PlaceholdersAndVanishInput } from "@/components/ui/placeholders-and-vanish-input";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  statusText?: string;
  meta?: ChatMetaEvent;
  done?: ChatDoneEvent;
  streaming?: boolean;
  telemetry?: QueryTelemetryState;
}

interface ChatPanelProps {
  messages: ChatMessage[];
  input: string;
  isStreaming: boolean;
  onInputChange: (val: string) => void;
  onSend: () => void;
  onStop: () => void;
  onOpenCitation: (
    paperId: string,
    pageNo: number,
    bbox?: number[] | null,
    section?: string,
    siblingRecords?: EvidenceRecord[],
    snippet?: string
  ) => void;
  onCitationHover?: (paperId: string, pageNo: number, el: HTMLElement) => void;
  onCitationLeave?: () => void;
}

const CITE_TOKEN_RE = /(\[(?:unverified:\s*)?[^\[\]]+?\.pdf,\s*(?:Page|p\.)\s*\d+\])/gi;
const CITE_PARSE_RE = /^\[(unverified:\s*)?([^\[\]]+?\.pdf),\s*(?:Page|p\.)\s*(\d+)\]$/i;

function normalizeMathDelimiters(md: string): string {
  return md
    .replace(/\\\[([\s\S]*?)\\\]/g, (_m, expr: string) => `\n$$\n${expr.trim()}\n$$\n`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_m, expr: string) => `$${expr.trim()}$`);
}

const MODE_STYLES: Record<string, string> = {
  LOCAL: "bg-cyan-500/15 text-cyan-300 ring-cyan-400/30",
  MULTI_PAPER: "bg-violet-500/15 text-violet-300 ring-violet-400/30",
  GLOBAL: "bg-amber-500/15 text-amber-300 ring-amber-400/30",
  GRAPH: "bg-emerald-500/15 text-emerald-300 ring-emerald-400/30",
};

function formatCitationLabel(paperId: string): string {
  const stem = paperId.replace(/\.pdf$/i, "");
  // Keep compact arXiv IDs (e.g. 1706.03762)
  if (/^\d{4}\.\d{4,5}/.test(stem)) return stem.slice(0, 12);
  // Trim redundant prefixes/underscores (e.g. NEFIA27_NEF27P0209_Impulse -> Impulse)
  const parts = stem.split(/[_\-]+/).filter((p) => p.length >= 2);
  const tail = parts.length > 1 ? parts[parts.length - 1] : stem;
  return tail.length > 18 ? `${tail.slice(0, 16)}…` : tail;
}

function cleanSnippetText(raw: string): string {
  return raw
    .replace(/\[(?:unverified:\s*)?[^\[\]]+?\.pdf,\s*(?:Page|p\.)\s*\d+\]/gi, " ")
    .replace(/[*_`#>\[\]()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function flattenChildrenText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenChildrenText).join(" ");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { href?: string; children?: React.ReactNode } }).props;
    if (props?.href) return `${props.href} ${flattenChildrenText(props.children)}`;
    return flattenChildrenText(props?.children);
  }
  return "";
}

function renderWithCitations(
  text: string,
  records: EvidenceRecord[],
  onOpenCitation: ChatPanelProps["onOpenCitation"],
  parentSnippet?: string,
  onCitationHover?: ChatPanelProps["onCitationHover"],
  onCitationLeave?: ChatPanelProps["onCitationLeave"]
) {
  // Strip stray spaces before trailing punctuation after citations
  const normalized = text.replace(/\s+([.,;:!?])/g, "$1");
  const parts = normalized.split(CITE_TOKEN_RE);
  if (parts.length === 1) return normalized;
  const fallbackSnippet = cleanSnippetText(parentSnippet || normalized);
  return parts.map((part, i) => {
    const m = part.match(CITE_PARSE_RE);
    if (!m) return <span key={i}>{part}</span>;
    const isUnverified = Boolean(m[1]);
    const paperId = m[2].trim();
    const pageNo = Number(m[3]);
    const shortName = formatCitationLabel(paperId);
    if (isUnverified) {
      return (
        <span
          key={i}
          className="mx-0.5 inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-300 ring-1 ring-amber-400/30"
          title={`Unverified citation: ${paperId}, Page ${pageNo} was not in retrieved excerpts`}
        >
          {shortName} · p.{pageNo}?
        </span>
      );
    }
    const matched = records.find(
      (r) => r.paper_id?.toLowerCase() === paperId.toLowerCase() && r.page_no === pageNo
    );
    const prevChunk = i > 0 ? cleanSnippetText(parts[i - 1]).slice(-240) : "";
    // Prefer full parent sentence/bullet when chunk right before pill is short/punctuation (e.g. after auto-linked URL)
    const snippet =
      prevChunk.length >= 24 && /[A-Za-z0-9]{3,}/.test(prevChunk)
        ? prevChunk
        : fallbackSnippet.slice(0, 320);
    return (
      <button
        key={i}
        type="button"
        data-citation-paper={matched?.paper_id ?? paperId}
        data-citation-page={pageNo}
        onMouseEnter={(e) => onCitationHover?.(matched?.paper_id ?? paperId, pageNo, e.currentTarget)}
        onMouseLeave={() => onCitationLeave?.()}
        onClick={() =>
          onOpenCitation(
            matched?.paper_id ?? paperId,
            pageNo,
            matched?.bbox ?? null,
            matched?.section ?? "",
            records,
            snippet
          )
        }
        className="mx-0.5 inline-flex items-center gap-1 rounded-md bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[11px] font-medium text-indigo-200 ring-1 ring-indigo-400/35 transition hover:bg-indigo-500/35 hover:text-white"
        title={`Jump to ${paperId}, Page ${pageNo}`}
      >
        <MapPin className="h-2.5 w-2.5 text-rose-300" />
        {shortName} · p.{pageNo}
      </button>
    );
  });
}

function CitationProvenance({
  meta,
  done,
  answerText = "",
  onOpenCitation,
}: {
  meta: ChatMetaEvent;
  done?: ChatDoneEvent;
  answerText?: string;
  onOpenCitation: ChatPanelProps["onOpenCitation"];
}) {
  const [expanded, setExpanded] = useState(false);
  const [openTables, setOpenTables] = useState<Record<string, boolean>>({});
  const citedSet = new Set<string>();
  const citeScan = answerText.matchAll(/\[([^\[\]]+?\.pdf),\s*(?:Page|p\.)\s*(\d+)\]/gi);
  for (const m of citeScan) {
    citedSet.add(`${m[1].trim().toLowerCase()}::${Number(m[2])}`);
  }
  const seenKeys = new Set<string>();
  const deduped: EvidenceRecord[] = [];
  for (const rec of meta.records || []) {
    const key = `${(rec.paper_id || "").toLowerCase()}::${rec.page_no || 1}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(rec);
  }
  deduped.sort((a, b) => {
    const ac = citedSet.has(`${(a.paper_id || "").toLowerCase()}::${a.page_no || 1}`) ? 1 : 0;
    const bc = citedSet.has(`${(b.paper_id || "").toLowerCase()}::${b.page_no || 1}`) ? 1 : 0;
    return bc - ac;
  });
  const records = deduped.slice(0, 6);

  return (
    <div className="mt-2.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-black/30 px-3 py-1 text-[11px] text-zinc-300 transition hover:border-white/20 hover:bg-white/[0.06]"
      >
        <MapPin className="h-3 w-3 text-rose-400" />
        <span>
          {records.length} {records.length === 1 ? "source" : "sources"} · {meta.retrieval_ms} ms
          {done ? ` · ${(done.elapsed_ms / 1000).toFixed(1)} s` : ""} ·{" "}
          <span className="font-medium text-indigo-300">
            {expanded ? "Hide provenance" : "View provenance"}
          </span>
        </span>
        {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
      </button>

      {expanded && (
        <div className="mt-2 space-y-2 rounded-xl border border-white/10 bg-black/25 p-2.5">
          {records.length === 0 ? (
            <p className="text-xs text-amber-300">No indexed chunks matched this query.</p>
          ) : (
            records.map((rec, idx) => {
              const hasBbox = Array.isArray(rec.bbox) && rec.bbox.length === 4;
              const isTblOpen = Boolean(openTables[rec.cid]);
              const isCited = citedSet.has(`${(rec.paper_id || "").toLowerCase()}::${rec.page_no || 1}`);
              return (
                <div
                  key={`${rec.cid}-${idx}`}
                  className="rounded-lg border border-white/10 bg-[#11151f]/70 p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onOpenCitation(
                          rec.paper_id,
                          rec.page_no || 1,
                          rec.bbox,
                          rec.section || "",
                          records,
                          cleanSnippetText(rec.text || "").slice(0, 240)
                        )
                      }
                      className="inline-flex items-center gap-1.5 text-left text-xs font-medium text-indigo-200 transition hover:text-white"
                    >
                      <MapPin className={`h-3.5 w-3.5 shrink-0 ${hasBbox ? "text-rose-400" : "text-zinc-500"}`} />
                      <span>
                        {rec.paper_id} · Page {rec.page_no}
                        {rec.section ? ` · ${rec.section.slice(0, 44)}` : ""}
                      </span>
                      {isCited && (
                        <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-400/30">
                          Cited
                        </span>
                      )}
                    </button>
                    <div className="flex items-center gap-1.5 text-[10px] font-mono text-zinc-400">
                      {typeof rec.rerank_score === "number" && (
                        <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-cyan-300">
                          CE {rec.rerank_score.toFixed(2)}
                        </span>
                      )}
                      <span className="rounded bg-white/5 px-1.5 py-0.5">
                        WRRF {(rec.wrrf_score ?? rec.score ?? 0).toFixed(3)}
                      </span>
                    </div>
                  </div>

                  {rec.signals?.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {rec.signals.map((sig) => (
                        <span
                          key={sig}
                          className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-zinc-400 ring-1 ring-white/10"
                        >
                          {sig}
                        </span>
                      ))}
                    </div>
                  )}

                  {rec.table_markdown && (
                    <div className="mt-2">
                      <button
                        type="button"
                        onClick={() =>
                          setOpenTables((prev) => ({ ...prev, [rec.cid]: !prev[rec.cid] }))
                        }
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-300 hover:text-amber-200"
                      >
                        <Table2 className="h-3 w-3" />
                        {isTblOpen ? "Hide Extracted Table" : "View Extracted Table"}
                      </button>
                      {isTblOpen && (
                        <div className="litgraph-md mt-1.5 max-h-60 overflow-auto rounded-lg border border-white/10 bg-[#090b10] p-2">
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{rec.table_markdown}</ReactMarkdown>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

export function ChatPanel({
  messages,
  input,
  isStreaming,
  centered = false,
  corpusCount = 0,
  corpusItems = [],
  focusedPaperId = null,
  composerDocked = true,
  llmActive = false,
  onClearFocus,
  onInputChange,
  onSend,
  onStop,
  onOpenCitation,
  onCitationHover,
  onCitationLeave,
}: ChatPanelProps & {
  centered?: boolean;
  corpusCount?: number;
  corpusItems?: CorpusItem[];
  focusedPaperId?: string | null;
  composerDocked?: boolean;
  llmActive?: boolean;
  onClearFocus?: () => void;
}) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const minimapItems = useMemo<MinimapItem[]>(
    () =>
      messages.map((m) => ({
        id: m.id,
        role: m.role,
        excerpt: m.content.replace(/\s+/g, " ").trim().slice(0, 72),
      })),
    [messages]
  );

  const rotatingPlaceholders =
    messages.length > 0
      ? [
          "Ask a follow-up question...",
          "Verify a specific number or table row...",
          "Compare this claim across another paper...",
          "Check which citation supports this...",
        ]
      : [
          "Ask across your offline research library...",
          "Compare methods and results between two PDFs...",
          "Trace direct citations across your corpus...",
          "Extract key metrics with exact page proof...",
        ];

  const quickPrompts =
    corpusItems.length >= 2
      ? [
          `Compare the methods and evaluation results of "${(corpusItems[0].title || corpusItems[0].paper_id).slice(0, 48)}" and "${(corpusItems[1].title || corpusItems[1].paper_id).slice(0, 48)}"`,
          "Summarize the key contributions of all uploaded papers",
          "Show which uploaded papers directly cite each other in the knowledge graph",
        ]
      : corpusItems.length === 1
      ? [
          `Summarize the key contributions and methodology of "${(corpusItems[0].title || corpusItems[0].paper_id).slice(0, 60)}"`,
          `What datasets, metrics, or key results are reported in ${corpusItems[0].paper_id}?`,
          `List the authors, dates, and main conclusions from ${corpusItems[0].paper_id}`,
        ]
      : [
          "Summarize the key contributions of all uploaded papers",
          "Compare the methods and evaluation benchmarks across my library",
          "Show which uploaded papers directly cite each other in the knowledge graph",
        ];

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col bg-transparent">
      <ConversationMinimap items={minimapItems} scrollContainerRef={scrollRef} />
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-5 py-5 [mask-image:linear-gradient(to_bottom,transparent_0%,black_20px,black_calc(100%-20px),transparent_100%)]"
      >
        <div className={`${centered ? "mx-auto max-w-3xl" : "w-full"} space-y-4 sm:pl-6`}>
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 pt-10 text-center">
            <div className="mb-3">
              <ThermalOrb size={54} active={isStreaming} />
            </div>
            <MorphingText
              texts={["Trace Claims", "Map Citations", "Verify Formulas", "Zero Cloud"]}
              className="h-12 max-w-xl text-3xl font-semibold tracking-tight text-zinc-900 dark:text-white md:h-14 lg:text-4xl"
            />
            <p className="mt-2 max-w-md text-xs text-zinc-400">
              Topic-aware multi-paper routing, CPU ONNX cross-encoder reranking, linearized tables, and click-to-verify PDF.js bounding boxes.
            </p>
            <div className="mt-5 flex max-w-xl flex-wrap justify-center gap-2">
              {quickPrompts.map((qp) => (
                <button
                  key={qp}
                  onClick={() => onInputChange(qp)}
                  className="rounded-xl border border-white/10 bg-[#11151f]/80 px-3 py-2 text-left text-xs text-zinc-300 transition hover:border-indigo-400/40 hover:bg-indigo-500/10 hover:text-white"
                >
                  {qp}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} data-turn-id={msg.id} className="flex justify-end">
                  <motion.div
                    initial={{ opacity: 0, y: 36, scale: 0.94 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={{ type: "spring", stiffness: 360, damping: 28, mass: 0.85 }}
                    className="max-w-[82%] rounded-2xl rounded-tr-sm border border-indigo-400/25 bg-indigo-500/20 px-4 py-2.5 text-sm leading-relaxed text-zinc-100"
                  >
                    {msg.content}
                  </motion.div>
                </div>
              );
            }

            const recs = msg.meta?.records ?? [];
            const modeClass = MODE_STYLES[msg.meta?.mode ?? "LOCAL"] ?? MODE_STYLES.LOCAL;
            const tel = msg.telemetry;
            const prevUser = idx > 0 && messages[idx - 1]?.role === "user" ? messages[idx - 1].content : "";
            const isAbstain = Boolean(tel?.abstain);

            const handleDownloadAudit = async () => {
              try {
                const res = await exportAudit({
                  query: prevUser,
                  answer: msg.content,
                  records: recs,
                  format: "markdown",
                });
                const md = res.content ?? "";
                const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `citation-audit-${msg.id}.md`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                URL.revokeObjectURL(url);
              } catch {
                // ignore
              }
            };

            return (
              <div key={msg.id} data-turn-id={msg.id} className="flex justify-start">
                <div
                  className={`w-full max-w-[94%] rounded-2xl rounded-tl-sm border border-white/10 bg-[#11151f]/75 px-4 py-3 text-sm leading-relaxed text-zinc-200 backdrop-blur-md ${
                    isAbstain ? "guardrail-abstain-rim" : ""
                  }`}
                >
                  {tel && <QueryMotionHud telemetry={tel} streaming={Boolean(msg.streaming)} />}
                  {tel && (
                    <GuardrailBanner
                      abstain={tel.abstain}
                      lowConfidence={tel.lowConfidence}
                    />
                  )}
                  {msg.statusText && !msg.content && (
                    <div className="mb-2 text-xs italic text-cyan-300">{msg.statusText}</div>
                  )}

                  <div className="litgraph-md">
                    {msg.streaming ? (
                      <>
                        <StreamingInkProse
                          text={msg.content}
                          records={recs}
                          onOpenCitation={onOpenCitation}
                          onCitationHover={onCitationHover}
                          onCitationLeave={onCitationLeave}
                        />
                        <span className="ml-1 inline-block h-4 w-1.5 animate-pulse bg-cyan-400 align-middle" />
                      </>
                    ) : (
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm, remarkMath]}
                        rehypePlugins={[rehypeKatex]}
                        components={{
                          a: ({ href, children }) => (
                            <a
                              href={href}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-cyan-300 underline decoration-cyan-400/50 underline-offset-2 transition hover:text-cyan-200"
                            >
                              {children}
                            </a>
                          ),
                          p: ({ children }) => {
                            const pText = flattenChildrenText(children);
                            return (
                              <p>
                                {Array.isArray(children)
                                  ? children.map((ch) =>
                                      typeof ch === "string"
                                        ? renderWithCitations(ch, recs, onOpenCitation, pText, onCitationHover, onCitationLeave)
                                        : ch
                                    )
                                  : typeof children === "string"
                                  ? renderWithCitations(children, recs, onOpenCitation, pText, onCitationHover, onCitationLeave)
                                  : children}
                              </p>
                            );
                          },
                          li: ({ children }) => {
                            const liText = flattenChildrenText(children);
                            return (
                              <li>
                                {Array.isArray(children)
                                  ? children.map((ch) =>
                                      typeof ch === "string"
                                        ? renderWithCitations(ch, recs, onOpenCitation, liText, onCitationHover, onCitationLeave)
                                        : ch
                                    )
                                  : typeof children === "string"
                                  ? renderWithCitations(children, recs, onOpenCitation, liText, onCitationHover, onCitationLeave)
                                  : children}
                              </li>
                            );
                          },
                        }}
                      >
                        {normalizeMathDelimiters(msg.content)}
                      </ReactMarkdown>
                    )}
                  </div>

                  {msg.meta && (
                    <>
                      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
                        <span className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold ring-1 ${modeClass}`}>
                          {msg.meta.mode}
                        </span>
                        <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono">
                          retrieval {msg.meta.retrieval_ms} ms
                        </span>
                        {msg.done && (
                          <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono">
                            total {(msg.done.elapsed_ms / 1000).toFixed(1)} s
                          </span>
                        )}
                        <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono">{msg.meta.store}</span>
                        {!msg.streaming && msg.content.trim().length > 0 && (
                          <button
                            type="button"
                            onClick={() => void handleDownloadAudit()}
                            className="ml-auto inline-flex items-center gap-1 rounded-md bg-white/[0.04] px-2 py-0.5 font-mono text-[10px] text-zinc-300 ring-1 ring-white/10 transition hover:bg-white/[0.09] hover:text-cyan-200"
                            title="Download Citation Audit (.md)"
                          >
                            <ClipboardCheck className="h-3 w-3 text-cyan-300" />
                            Audit
                          </button>
                        )}
                      </div>

                      {msg.meta.sub_queries?.length > 1 && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <span className="text-[10px] uppercase tracking-wider text-zinc-500">Sub-queries:</span>
                          {msg.meta.sub_queries.map((sq, si) => (
                            <span
                              key={si}
                              className="max-w-full truncate rounded-md bg-white/5 px-2 py-0.5 text-[11px] text-zinc-300 ring-1 ring-white/10"
                              title={sq}
                            >
                              {sq}
                            </span>
                          ))}
                        </div>
                      )}

                      <CitationProvenance
                        meta={msg.meta}
                        done={msg.done}
                        answerText={msg.content}
                        onOpenCitation={onOpenCitation}
                      />
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={endRef} />
        </div>
      </div>

      {/* Bottom sticky composer */}
      <div className="border-t border-white/10 bg-[#11151f]/75 px-4 py-3 backdrop-blur-md">
        <div className={`${centered ? "mx-auto max-w-3xl" : "w-full"} mb-1.5 flex items-center gap-2`}>
          {focusedPaperId ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/20 px-2.5 py-0.5 text-[11px] font-medium text-indigo-200 ring-1 ring-indigo-400/35">
              <FileText className="h-3 w-3" />
              Focused: {focusedPaperId}
              {onClearFocus && (
                <button
                  type="button"
                  onClick={onClearFocus}
                  className="ml-0.5 rounded-full p-0.5 text-indigo-200 hover:bg-white/10 hover:text-white"
                  title="Switch back to all PDFs"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/5 px-2.5 py-0.5 text-[11px] text-zinc-400 ring-1 ring-white/10">
              All {corpusCount} PDFs
            </span>
          )}
        </div>
        <div className={`${centered ? "mx-auto max-w-3xl" : "w-full"} flex items-center gap-2`}>
          <div className={`min-w-0 flex-1 ${composerDocked && llmActive ? "thermal-border-beam" : ""}`}>
            <PlaceholdersAndVanishInput
              placeholders={rotatingPlaceholders}
              value={input}
              disabled={isStreaming}
              onChange={(e) => onInputChange(e.target.value)}
              onSubmit={() => {
                if (!isStreaming && input.trim()) onSend();
              }}
            />
          </div>
          <GlyphMoundVoiceInput
            disabled={isStreaming}
            onTranscript={(text) => onInputChange(text)}
          />
          {isStreaming && (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full bg-rose-500/20 px-3.5 text-xs font-medium text-rose-200 ring-1 ring-rose-400/35 transition hover:bg-rose-500/30"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              Stop
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
