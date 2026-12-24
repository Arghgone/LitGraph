"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { motion } from "motion/react";
import { Check, Copy, FileCheck2, Square } from "lucide-react";

import { exportAudit } from "@/lib/api";
import type { ChatMessage } from "@/lib/ui-types";
import { ThermalOrb } from "@/components/thermal-orb";
import { MorphingText } from "@/components/ui/morphing-text";
import { PlaceholdersAndVanishInput } from "@/components/ui/placeholders-and-vanish-input";
import { GlyphMoundVoiceInput } from "@/components/ui/glyph-mound-voice-input";
import { ConversationMinimap } from "@/components/conversation-minimap";
import { QueryMotionHud } from "@/components/query-motion-hud";
import {
  CITATION_REGEX,
  CitationPill,
  GuardrailBanner,
  StreamingInkProse,
} from "@/components/ink-stream-text";

export interface ChatPanelProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  corpusCount: number;
  composerDocked: boolean;
  llmActive: boolean;
  hideEmptyState?: boolean;
  onSend: (query: string) => void;
  onStop: () => void;
  onCitationClick: (paperId: string, page: number, quote?: string) => void;
  onCitationHover: (paperId: string, page: number, rect: DOMRect) => void;
  onCitationLeave: () => void;
}

const PLACEHOLDERS = [
  "Compare methodologies across loaded papers…",
  "Extract key metrics with exact page citations…",
  "Trace shared references between two papers…",
  "Verify a formula or claim against the corpus…",
];

const STARTER_CHIPS = [
  "Summarize the core contribution of each loaded paper with page citations.",
  "Compare experimental results and evaluation metrics across the corpus.",
  "Which papers share common references or foundational mechanisms?",
];

export function ChatPanel({
  messages,
  isStreaming,
  corpusCount,
  composerDocked,
  llmActive,
  hideEmptyState = false,
  onSend,
  onStop,
  onCitationClick,
  onCitationHover,
  onCitationLeave,
}: ChatPanelProps) {
  const [input, setInput] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [auditingId, setAuditingId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth", block: "end" });
  }, [messages.length, isStreaming]);

  const handleSubmit = useCallback(
    (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const q = input.trim();
      if (!q || isStreaming || !composerDocked) return;
      setInput("");
      onSend(q);
    },
    [input, isStreaming, composerDocked, onSend]
  );

  const handleCopy = async (m: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(m.content);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId((prev) => (prev === m.id ? null : prev)), 1500);
    } catch {
      /* ignore */
    }
  };

  const handleAuditDownload = async (m: ChatMessage, idx: number) => {
    const prevUser = [...messages.slice(0, idx)].reverse().find((x) => x.role === "user");
    setAuditingId(m.id);
    try {
      const res = await exportAudit({
        query: prevUser?.content ?? "",
        answer: m.content,
        records: m.records ?? [],
        format: "markdown",
      });
      const blob = new Blob([res.content ?? ""], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `litgraph-audit-${m.id.slice(0, 8)}.md`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    } finally {
      setAuditingId(null);
    }
  };

  const renderWithCitations = useCallback(
    (children: React.ReactNode): React.ReactNode => {
      return React.Children.map(children, (child) => {
        if (typeof child !== "string") return child;
        const re = new RegExp(CITATION_REGEX.source, "gi");
        const parts: React.ReactNode[] = [];
        let last = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(child)) !== null) {
          if (m.index > last) parts.push(child.slice(last, m.index));
          const paperId = m[1].trim();
          const page = parseInt(m[2], 10) || 1;
          const nearbyQuote = child
            .slice(Math.max(0, m.index - 110), m.index)
            .replace(/[*_`#]/g, "")
            .trim();
          parts.push(
            <CitationPill
              key={`${paperId}-${page}-${m.index}`}
              paperId={paperId}
              page={page}
              onClick={(pid, pg) => onCitationClick(pid, pg, nearbyQuote)}
              onHover={(pid, pg, el) => onCitationHover(pid, pg, el.getBoundingClientRect())}
              onLeave={onCitationLeave}
            />
          );
          last = m.index + m[0].length;
        }
        if (last < child.length) parts.push(child.slice(last));
        return parts.length > 0 ? parts : child;
      });
    },
    [onCitationClick, onCitationHover, onCitationLeave]
  );

  const jumpToMessage = (id: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-chat-msg-id="${id}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const beamActive = composerDocked && llmActive && !isStreaming;

  return (
    <section className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden">
      {/* Left-edge Conversation Scroll Minimap (chat scroll.mp4) */}
      <ConversationMinimap
        messages={messages}
        scrollContainerRef={scrollRef}
        onSelectMessage={jumpToMessage}
      />

      {/* Conversation Stream */}
      <div
        ref={scrollRef}
        className={`flex-1 overflow-y-auto px-5 pb-6 pt-5 sm:px-10 ${
          messages.length > 0 ? "chat-scroll-mask" : ""
        }`}
      >
        {messages.length === 0 ? (
          hideEmptyState ? null : (
          <div className="mx-auto flex h-full max-w-2xl flex-col items-center justify-center gap-4 text-center">
            <ThermalOrb size={76} active={isStreaming} />
            <div className="w-full space-y-2.5">
              <MorphingText
                texts={["Trace Claims", "Map Citations", "Verify Formulas", "Zero Cloud"]}
                className="h-9 text-2xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-[28px]"
              />
              <p className="mx-auto max-w-md text-xs leading-relaxed text-[var(--text-secondary)]">
                {corpusCount > 0
                  ? `${corpusCount} paper${corpusCount === 1 ? "" : "s"} indexed locally. Every claim is pinned to an exact page coordinate.`
                  : "Drop PDFs anywhere on the stage or select files in the rail to build your local citation graph."}
              </p>
            </div>

            {corpusCount > 0 && composerDocked && (
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {STARTER_CHIPS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => onSend(prompt)}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2 text-left text-xs text-[var(--text-secondary)] transition-all hover:border-orange-500/40 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}
          </div>
          )
        ) : (
          <div className="mx-auto flex max-w-3xl flex-col gap-6 py-2">
            {messages.map((m, idx) => {
              if (m.role === "user") {
                return (
                  <motion.div
                    key={m.id}
                    data-chat-msg-id={m.id}
                    initial={
                      m.dockedFromComposer
                        ? { opacity: 0, y: 110, scale: 0.94 }
                        : { opacity: 0, y: 10 }
                    }
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={{ type: "spring", stiffness: 340, damping: 30, mass: 0.85 }}
                    className="flex justify-end"
                  >
                    <div className="max-w-[82%] rounded-2xl rounded-br-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-2.5 text-[14px] leading-relaxed text-[var(--text-primary)] shadow-sm">
                      {m.content}
                    </div>
                  </motion.div>
                );
              }

              const isHardAbstain = Boolean(m.telemetry?.abstain);
              return (
                <motion.div
                  key={m.id}
                  data-chat-msg-id={m.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.22, ease: "easeOut" }}
                  className={`rounded-2xl px-1 py-1 ${
                    isHardAbstain ? "guardrail-abstain-rim px-4 py-3.5" : ""
                  }`}
                >
                  <QueryMotionHud
                    telemetry={m.telemetry}
                    isStreaming={Boolean(m.isStreaming)}
                    elapsedMs={m.elapsedMs}
                  />

                  <GuardrailBanner
                    abstain={m.telemetry?.abstain}
                    lowConfidence={m.telemetry?.lowConfidence}
                  />

                  {m.isStreaming ? (
                    <StreamingInkProse
                      text={m.content}
                      onCitationClick={(pid, pg) => onCitationClick(pid, pg)}
                      onCitationHover={(pid, pg, el) =>
                        onCitationHover(pid, pg, el.getBoundingClientRect())
                      }
                      onCitationLeave={onCitationLeave}
                    />
                  ) : (
                    <div className="prose prose-sm max-w-none dark:prose-invert prose-p:leading-[1.72] prose-p:text-[var(--text-primary)] prose-headings:font-semibold prose-headings:text-[var(--text-primary)] prose-code:font-mono prose-code:text-[12px] prose-pre:border prose-pre:border-[var(--border-subtle)] prose-pre:bg-black/40 prose-table:text-xs">
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm, remarkMath]}
                        rehypePlugins={[rehypeKatex]}
                        components={{
                          p: ({ children }) => <p>{renderWithCitations(children)}</p>,
                          li: ({ children }) => <li>{renderWithCitations(children)}</li>,
                          td: ({ children }) => <td>{renderWithCitations(children)}</td>,
                          blockquote: ({ children }) => (
                            <blockquote className="border-l-2 border-orange-500/50 pl-3 text-[var(--text-secondary)]">
                              {renderWithCitations(children)}
                            </blockquote>
                          ),
                        }}
                      >
                        {m.content}
                      </ReactMarkdown>
                    </div>
                  )}

                  {!m.isStreaming && m.content && (
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy(m)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 font-mono text-[10px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {copiedId === m.id ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" /> Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" /> Copy
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => handleAuditDownload(m, idx)}
                        disabled={auditingId === m.id}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 font-mono text-[10px] text-[var(--text-muted)] transition-colors hover:border-orange-500/40 hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-40"
                      >
                        <FileCheck2 className="h-3 w-3" />
                        {auditingId === m.id ? "Exporting…" : "Audit .md"}
                      </button>
                    </div>
                  )}
                </motion.div>
              );
            })}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {/* Bottom Docked Composer — illuminates with Thermal Border Beam once docked & LLM ready */}
      <div className="shrink-0 px-4 pb-4 pt-2 sm:px-8">
        <motion.div
          animate={{
            opacity: composerDocked ? 1 : 0,
            y: composerDocked ? 0 : 18,
            scale: composerDocked ? 1 : 0.96,
          }}
          transition={{ type: "spring", stiffness: 320, damping: 28 }}
          className={`mx-auto max-w-3xl rounded-full transition-shadow duration-300 ${
            composerDocked ? "pointer-events-auto" : "pointer-events-none"
          } `}
        >
          <div className={`thermal-beam-shell ${beamActive ? "beam-on" : ""}`}><div className="relative z-10 flex items-center gap-1.5 rounded-full bg-[var(--bg-elevated)] px-2 py-1">
            <div className="min-w-0 flex-1 [&>form]:!max-w-none [&>form]:!bg-transparent [&>form]:!shadow-none [&>form]:!h-10 [&>form_input]:!text-[13.5px] [&>form_input]:!pl-4">
              <PlaceholdersAndVanishInput
                placeholders={
                  messages.length > 0 ? ["Ask a follow-up question…", ...PLACEHOLDERS] : PLACEHOLDERS
                }
                value={input}
                disabled={isStreaming || !composerDocked}
                onChange={(e) => setInput(e.target.value)}
                onSubmit={handleSubmit}
              />
            </div>

            <GlyphMoundVoiceInput
              disabled={isStreaming || !composerDocked}
              onTranscript={(txt) => setInput((prev) => (prev ? `${prev} ${txt}` : txt))}
            />

            {isStreaming && (
              <button
                type="button"
                onClick={onStop}
                className="flex h-8 items-center gap-1.5 rounded-full border border-orange-500/40 bg-orange-500/15 px-3 font-mono text-[11px] text-orange-300 transition-colors hover:bg-orange-500/25 cursor-pointer"
              >
                <Square className="h-3 w-3 fill-current" /> Stop
              </button>
            )}
          </div>
          </div>
        </motion.div>
      </div>
    </section>
  );
}