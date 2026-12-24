"use client";

import { MapPin, ShieldAlert, ShieldCheck } from "lucide-react";
import type { AbstainEvent, EvidenceRecord, LowConfidenceEvent } from "@/lib/api";

const STREAM_CITE_RE = /(\[(?:unverified:\s*)?[^\[\]]+?\.pdf,\s*(?:Page|p\.)\s*\d+\])/gi;
const STREAM_CITE_PARSE_RE = /^\[(unverified:\s*)?([^\[\]]+?\.pdf),\s*(?:Page|p\.)\s*(\d+)\]$/i;

function shortPaper(paperId: string): string {
  const stem = paperId.replace(/\.pdf$/i, "");
  if (/^\d{4}\.\d{4,5}/.test(stem)) return stem.slice(0, 12);
  const parts = stem.split(/[_\-]+/).filter((p) => p.length >= 2);
  const tail = parts.length > 1 ? parts[parts.length - 1] : stem;
  return tail.length > 18 ? `${tail.slice(0, 16)}…` : tail;
}

/**
 * Renders streaming text word-by-word with focus-blur ink crystallize animation
 * keyed sequentially so already-revealed words never re-blur or jitter.
 * Citation tokens `[filename.pdf, Page X]` NEVER blur — they render crisp immediately.
 */
export function StreamingInkProse({
  text,
  records,
  onOpenCitation,
  onCitationHover,
  onCitationLeave,
}: {
  text: string;
  records: EvidenceRecord[];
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
}) {
  if (!text) return null;
  const parts = text.split(STREAM_CITE_RE);
  let wordCounter = 0;

  return (
    <div className="whitespace-pre-wrap leading-relaxed">
      {parts.map((part, pIdx) => {
        const citeMatch = part.match(STREAM_CITE_PARSE_RE);
        if (citeMatch) {
          const isUnverified = Boolean(citeMatch[1]);
          const paperId = citeMatch[2].trim();
          const pageNo = Number(citeMatch[3]);
          const label = shortPaper(paperId);
          if (isUnverified) {
            return (
              <span
                key={`c-${pIdx}`}
                className="mx-0.5 inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-300 ring-1 ring-amber-400/30"
              >
                {label} · p.{pageNo}?
              </span>
            );
          }
          const matched = records.find(
            (r) => r.paper_id?.toLowerCase() === paperId.toLowerCase() && r.page_no === pageNo
          );
          return (
            <button
              key={`c-${pIdx}`}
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
                  records
                )
              }
              className="mx-0.5 inline-flex items-center gap-1 rounded-md bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[11px] font-medium text-indigo-200 ring-1 ring-indigo-400/35 transition hover:bg-indigo-500/35 hover:text-white"
            >
              <MapPin className="h-2.5 w-2.5 text-rose-300" />
              {label} · p.{pageNo}
            </button>
          );
        }

        const tokens = part.split(/(\s+)/);
        return tokens.map((tok) => {
          const idx = wordCounter++;
          if (!tok) return null;
          if (/^\s+$/.test(tok)) return <span key={`ws-${idx}`}>{tok}</span>;
          return (
            <span key={`w-${idx}`} className="ink-crystallize inline-block">
              {tok}
            </span>
          );
        });
      })}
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
      <div className="mb-2.5 flex items-center justify-between gap-2 rounded-lg border border-amber-300/35 bg-amber-400/10 px-3 py-1.5 font-mono text-[10px] text-amber-100">
        <span className="flex items-center gap-1.5 font-semibold tracking-wide">
          <ShieldAlert className="h-3.5 w-3.5 text-amber-300" />
          Unverified in Corpus
        </span>
        <span className="text-amber-200/80">
          {abstain.reason}
          {abstain.top1_logit != null ? ` · logit ${abstain.top1_logit.toFixed(2)}` : ""}
        </span>
      </div>
    );
  }
  if (lowConfidence) {
    return (
      <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 font-mono text-[10px] text-zinc-300">
        <ShieldCheck className="h-3 w-3 text-cyan-300/80" />
        <span>Marginal Rerank Signal</span>
        {lowConfidence.top1_logit != null && (
          <span className="text-zinc-500">({lowConfidence.top1_logit.toFixed(2)})</span>
        )}
      </div>
    );
  }
  return null;
}
