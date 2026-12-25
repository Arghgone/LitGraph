"use client";

import React, { useMemo } from "react";
import { ShieldAlert, Info } from "lucide-react";
import type { AbstainEvent, LowConfidenceEvent } from "@/lib/api";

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
  onClick?: (paperId: string, page: number, rect: DOMRect) => void;
}

export function CitationPill({ paperId, page, onClick }: CitationPillProps) {
  const cleanId = cleanPaperFilename(paperId);
  const shortName = cleanId.replace(/\.pdf$/i, "");
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(cleanId, page, e.currentTarget.getBoundingClientRect());
      }}
      className="mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 align-baseline font-mono text-[11px] leading-none text-[var(--text-primary)] transition-colors duration-150 hover:border-[#949cfe]/75 hover:bg-[#4949fe]/15 hover:text-[#cedffc]"
      title={`Jump to ${cleanId}, Page ${page}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#949cfe]" />
      <span className="max-w-[140px] truncate">{shortName}</span>
      <span className="text-[var(--text-muted)]">p.{page}</span>
    </button>
  );
}

interface StreamingInkProseProps {
  text: string;
  onCitationClick?: (paperId: string, page: number, rect: DOMRect) => void;
}

export function StreamingInkProse({ text, onCitationClick }: StreamingInkProseProps) {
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
      <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-[#fe5f14]/40 bg-gradient-to-r from-[#e11802]/12 via-[#fe5f14]/8 to-transparent px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <ShieldAlert className="h-4 w-4 shrink-0 text-[#fe5f14]" />
          <div className="min-w-0">
            <div className="text-xs font-medium tracking-wide text-[#fffe71]">
              Unverified in Corpus
            </div>
            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
              Hard guardrail active · {abstain.reason}
            </div>
          </div>
        </div>
        {abstain.top1_logit !== null && abstain.top1_logit !== undefined && (
          <span className="shrink-0 rounded-md border border-[#fe5f14]/30 bg-black/25 px-2 py-0.5 font-mono text-[10px] text-[#fffe71]">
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