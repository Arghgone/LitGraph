"use client";

import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { AbstainEvent, LowConfidenceEvent } from "@/lib/api";

interface InkTailProps {
  text: string;
  streaming: boolean;
}

/**
 * Splits off the very latest arriving tail segment (last ~24 chars) during streaming
 * so only that ephemeral chunk runs the lightweight CSS focus-blur ink reveal,
 * keeping full ReactMarkdown + KaTeX rendering completely flicker-free.
 */
export function splitInkTail(full: string, streaming: boolean): { stable: string; tail: string } {
  if (!streaming || full.length < 4) return { stable: full, tail: "" };
  const idx = Math.max(0, full.length - 24);
  const spaceIdx = full.indexOf(" ", idx);
  const cut = spaceIdx !== -1 && spaceIdx < full.length - 2 ? spaceIdx + 1 : idx;
  return { stable: full.slice(0, cut), tail: full.slice(cut) };
}

export function InkStreamTail({ text, streaming }: InkTailProps) {
  if (!streaming || !text) return null;
  return (
    <span key={text.length} className="ink-crystallize inline whitespace-pre-wrap text-zinc-100">
      {text}
    </span>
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
