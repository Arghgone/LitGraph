"use client";

import React, { useMemo } from "react";
import { ShieldAlert, Info } from "lucide-react";
import type { AbstainEvent, LowConfidenceEvent } from "@/lib/api";

// Matches [foo.pdf, Page 9], [Table | Source: foo.pdf, Page 9], [Excerpt 1 | Source: foo.pdf, Page 9 | Section: ...]
// Group 1 is ALWAYS just the clean PDF filename (never includes "Table | Source:").
export const CITATION_REGEX =
  /\[(?:[^\]\[]*?[|:]\s*)?([^\]\[|:]+?\.pdf)\s*,\s*(?:Page|p\.?)\s*(\d+)(?:\s*\|[^\]\[]*)?\]/gi;

export function cleanPaperFilename(raw: string): string {
  const trimmed = raw.trim();
  const afterColon = trimmed.includes(":") ? trimmed.split(":").pop()!.trim() : trimmed;
  const afterPipe = afterColon.includes("|") ? afterColon.split("|").pop()!.trim() : afterColon;
  return afterPipe.replace(/^["'`(]+|["'`)]+$/g, "").trim();
}

export interface CitationPillProps {
  paperId: string;
  page: number;
  onClick?: (paperId: string, page: number) => void;
  onHover?: (paperId: string, page: number, el: HTMLElement) => void;
  onLeave?: () => void;
}

export function CitationPill({
  paperId,
  page,
  onClick,
  onHover,
  onLeave,
}: CitationPillProps) {
  const cleanId = cleanPaperFilename(paperId);
  const shortName = cleanId.replace(/\.pdf$/i, "");
  return (
    <button
      type="button"
      data-citation-paper={cleanId}
      data-citation-page={page}
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(cleanId, page);
      }}
      onMouseEnter={(e) => onHover?.(cleanId, page, e.currentTarget)}
      onMouseLeave={() => onLeave?.()}
      className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 align-baseline font-mono text-[11px] leading-none text-[var(--text-primary)] transition-colors duration-150 hover:border-orange-500/60 hover:bg-orange-500/12 hover:text-amber-200 cursor-pointer"
      title={`Inspect ${cleanId}, Page ${page}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-gradient-to-tr from-[#4949fe] via-[#fe5f14] to-[#fffe71]" />
      <span className="max-w-[140px] truncate">{shortName}</span>
      <span className="text-[var(--text-muted)]">p.{page}</span>
    </button>
  );
}

interface StreamingInkProseProps {
  text: string;
  onCitationClick?: (paperId: string, page: number) => void;
  onCitationHover?: (paperId: string, page: number, el: HTMLElement) => void;
  onCitationLeave?: () => void;
}

export function StreamingInkProse({
  text,
  onCitationClick,
  onCitationHover,
  onCitationLeave,
}: StreamingInkProseProps) {
  const tokens = useMemo(() => {
    const out: Array<
      | { kind: "cite"; paperId: string; page: number; key: string }
      | { kind: "word"; value: string; key: string }
      | { kind: "br"; key: string }
    > = [];

    let idx = 0;
    let last = 0;
    const re = new RegExp(CITATION_REGEX.source, "gi");
    let m: RegExpExecArray | null;

    const pushProse = (slice: string) => {
      if (!slice) return;
      const lines = slice.split("\n");
      lines.forEach((line, li) => {
        if (li > 0) out.push({ kind: "br", key: `br-${idx++}` });
        const parts = line.match(/\S+\s*|\s+/g);
        if (!parts) return;
        for (const p of parts) out.push({ kind: "word", value: p, key: `w-${idx++}` });
      });
    };

    while ((m = re.exec(text)) !== null) {
      if (m.index > last) pushProse(text.slice(last, m.index));
      out.push({
        kind: "cite",
        paperId: cleanPaperFilename(m[1]),
        page: parseInt(m[2], 10) || 1,
        key: `c-${idx++}`,
      });
      last = m.index + m[0].length;
    }
    if (last < text.length) pushProse(text.slice(last));
    return out;
  }, [text]);

  return (
    <div className="whitespace-pre-wrap text-[14.5px] leading-[1.72] text-[var(--text-primary)]">
      {tokens.map((t) => {
        if (t.kind === "br") return <br key={t.key} />;
        if (t.kind === "cite") {
          return (
            <CitationPill
              key={t.key}
              paperId={t.paperId}
              page={t.page}
              onClick={onCitationClick}
              onHover={onCitationHover}
              onLeave={onCitationLeave}
            />
          );
        }
        return (
          <span key={t.key} className="ink-crystallize">
            {t.value}
          </span>
        );
      })}
      <span className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 rounded-sm bg-gradient-to-t from-[#4949fe] via-[#fe5f14] to-[#fffe71] animate-pulse align-baseline" />
    </div>
  );
}

export function GuardrailBanner({
  abstain,
  lowConfidence,
}: {
  abstain?: AbstainEvent;
  lowConfidence?: LowConfidenceEvent;
}) {
  if (abstain) {
    return (
      <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-orange-500/35 bg-gradient-to-r from-orange-500/12 via-pink-500/8 to-transparent px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <ShieldAlert className="h-4 w-4 shrink-0 text-orange-400" />
          <div className="min-w-0">
            <div className="text-xs font-medium tracking-wide text-orange-300">
              Unverified in Corpus
            </div>
            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
              Hard guardrail active · {abstain.reason}
            </div>
          </div>
        </div>
        {abstain.top1_logit !== null && abstain.top1_logit !== undefined && (
          <span className="shrink-0 rounded-md border border-orange-500/25 bg-black/25 px-2 py-0.5 font-mono text-[10px] text-orange-300">
            logit {abstain.top1_logit.toFixed(2)}
          </span>
        )}
      </div>
    );
  }

  if (lowConfidence) {
    return (
      <div className="mb-2.5 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
        <Info className="h-3 w-3 text-[#949cfe]" />
        <span>Marginal rerank signal</span>
        {lowConfidence.top1_logit !== null && lowConfidence.top1_logit !== undefined && (
          <span className="text-[var(--text-muted)]">({lowConfidence.top1_logit.toFixed(2)})</span>
        )}
      </div>
    );
  }

  return null;
}