"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { ShieldCheck, Info } from "lucide-react";
import type { AbstainEvent, LowConfidenceEvent } from "@/lib/api";

// Matches:
//  1) [file.pdf, Page 9] / [Table | Source: file.pdf, Page 9] / [Excerpt 1 | Source: file.pdf, Page 9 | ...]
//  2) Unbracketed: file.pdf, Page 4 / file.pdf, p. 4
//  3) Unbracketed: page 9 of file.pdf
export const CITATION_REGEX =
  /(?:\[(?:[^\]\[]*?[|:]\s*)?([^\]\[|:]+?\.pdf)\s*,\s*(?:Page|p\.?)\s*(\d+)(?:\s*\|[^\]\[]*)?\])|(?:\b([A-Za-z0-9._-]+\.pdf)\s*,\s*(?:Page|p\.?)\s*(\d+)\b)|(?:\b[Pp]age\s+(\d+)\s+of\s+([A-Za-z0-9._-]+\.pdf)\b)/gi;

export function cleanPaperFilename(raw: string): string {
  const trimmed = raw.trim();
  const afterColon = trimmed.includes(":") ? trimmed.split(":").pop()!.trim() : trimmed;
  const afterPipe = afterColon.includes("|") ? afterColon.split("|").pop()!.trim() : afterColon;
  return afterPipe.replace(/^["'`(]+|["'`)]+$/g, "").trim();
}

export function extractCitationMatch(m: RegExpExecArray): { paperId: string; page: number } {
  const paperRaw = m[1] ?? m[3] ?? m[6] ?? "";
  const pageRaw = m[2] ?? m[4] ?? m[5] ?? "1";
  return {
    paperId: cleanPaperFilename(paperRaw),
    page: parseInt(pageRaw, 10) || 1,
  };
}

/**
 * Normalizes LaTeX \[...\] and \(...\) into remark-math $$...$$ and $...$
 * and preserves intentional single line breaks outside code blocks / tables.
 */
export function normalizeMarkdownForDisplay(raw: string): string {
  if (!raw) return raw;
  const segments = raw.split(/(```[\s\S]*?```)/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg; // Keep fenced code untouched
      let s = seg
        .replace(/\\\[([\s\S]*?)\\\]/g, (_, inner: string) => `\n$$\n${inner.trim()}\n$$\n`)
        .replace(/\\\(([\s\S]*?)\\\)/g, (_, inner: string) => `$${inner.trim()}$`);

      // Preserve single newlines between labeled prose lines (without breaking tables or headings)
      const lines = s.split("\n");
      const out: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const next = lines[i + 1];
        const isBlank = !line.trim();
        const isTableOrFence =
          /^\s*\|/.test(line) ||
          /^\s*\$\$/.test(line) ||
          /^\s*#{1,6}\s/.test(line) ||
          /^\s*([-*+]|\d+\.)\s/.test(line);
        const nextIsStructural =
          next === undefined ||
          !next.trim() ||
          /^\s*\|/.test(next) ||
          /^\s*\$\$/.test(next) ||
          /^\s*#{1,6}\s/.test(next) ||
          /^\s*([-*+]|\d+\.)\s/.test(next);

        if (!isBlank && !isTableOrFence && !nextIsStructural && !line.endsWith("  ")) {
          out.push(`${line}  `);
        } else {
          out.push(line);
        }
      }
      return out.join("\n");
    })
    .join("");
}

export interface CitationPillProps {
  paperId: string;
  page: number;
  label?: string;
  active?: boolean;
  onClick?: (paperId: string, page: number, rect: DOMRect) => void;
}

export function CitationPill({ paperId, page, label, active = false, onClick }: CitationPillProps) {
  const cleanId = cleanPaperFilename(paperId);
  const shortName = (label && label.trim() ? label.trim() : cleanId.replace(/\.pdf$/i, "")).trim();
  const displayName = shortName.length > 26 ? `${shortName.slice(0, 24)}…` : shortName;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(cleanId, page, e.currentTarget.getBoundingClientRect());
      }}
      className={`mx-0.5 inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 align-baseline font-mono text-xs leading-tight transition-colors duration-150 ${
        active
          ? "border-[#949cfe]/85 bg-[#4949fe]/22 text-[#ffffff]"
          : "border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:border-[#949cfe]/80 hover:bg-[#4949fe]/15 hover:text-[#cedffc]"
      }`}
      title={`Jump to ${cleanId}, Page ${page}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#949cfe]" />
      <span className="max-w-[180px] truncate">{displayName}</span>
      <span className="text-[var(--text-secondary)]">p.{page}</span>
    </button>
  );
}

interface StreamingInkProseProps {
  text: string;
  onCitationClick?: (paperId: string, page: number, rect: DOMRect) => void;
}

function _prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Snap a character index forward so we never split mid-word or mid-bracketed citation.
 */
function _snapToWordBoundary(text: string, idx: number): number {
  const len = text.length;
  if (idx >= len) return len;
  if (idx <= 0) return 0;

  // If inside a bracketed citation [ ... ], advance past the closing ']'
  const openBracket = text.lastIndexOf("[", idx - 1);
  if (openBracket !== -1) {
    const closeBefore = text.lastIndexOf("]", idx - 1);
    if (closeBefore < openBracket) {
      const nextClose = text.indexOf("]", idx);
      if (nextClose !== -1 && nextClose - openBracket <= 120) {
        return nextClose + 1;
      }
    }
  }

  let cur = idx;
  while (cur < len && !/\s/.test(text[cur])) cur++;
  while (cur < len && /\s/.test(text[cur])) cur++;
  return cur;
}

/**
 * Smoothly paces newly arriving assistant text (both streamed tokens and
 * single-chunk replies like LIBRARY/SOCIAL) so words unfade fluidly instead of
 * dumping onto the screen in one frame.
 */
export function usePacedReveal(
  targetText: string,
  isStreaming: boolean,
  enabled: boolean,
  haltSignal = 0
): { visibleText: string; isRevealing: boolean; revealComplete: boolean } {
  const reduced = useMemo(() => _prefersReducedMotion(), []);
  const active = enabled && !reduced;

  const [shownLen, setShownLen] = useState<number>(() => (active ? 0 : targetText.length));
  const shownLenRef = useRef<number>(shownLen);
  const targetRef = useRef<string>(targetText);
  const streamingRef = useRef<boolean>(isStreaming);
  const lastHaltRef = useRef<number>(haltSignal);

  targetRef.current = targetText;
  streamingRef.current = isStreaming;

  useEffect(() => {
    if (!active) {
      shownLenRef.current = targetText.length;
      setShownLen(targetText.length);
      return;
    }

    // Stop / Cancel immediately settles any queued buffer.
    if (haltSignal !== lastHaltRef.current) {
      lastHaltRef.current = haltSignal;
      shownLenRef.current = targetText.length;
      setShownLen(targetText.length);
      return;
    }

    // If text shrank (reset), clamp cleanly.
    if (targetText.length < shownLenRef.current) {
      shownLenRef.current = targetText.length;
      setShownLen(targetText.length);
      return;
    }

    if (shownLenRef.current >= targetText.length) {
      return;
    }

    let raf = 0;
    let lastTs = performance.now();
    let carry = 0;

    const step = (now: number) => {
      const dt = Math.min(64, Math.max(0, now - lastTs)) / 1000;
      lastTs = now;

      const tgt = targetRef.current;
      const cur = shownLenRef.current;
      const remaining = tgt.length - cur;
      if (remaining <= 0) return;

      // Adaptive proportional queue targeting ~180-220ms smoothing lag behind incoming tokens.
      // Same smooth curve continues after `done` so single-chunk replies glide in ~0.5-1.0s
      // and live streams never crawl or dump abruptly.
      const lagSec = streamingRef.current ? 0.18 : 0.24;
      const floorRate = streamingRef.current ? 115 : 155;
      const charsPerSec = Math.max(floorRate, Math.min(1100, remaining / lagSec));

      carry += charsPerSec * dt;
      if (carry >= 1) {
        const rawNext = Math.min(tgt.length, cur + Math.floor(carry));
        const snapped = _snapToWordBoundary(tgt, rawNext);
        carry = Math.max(0, carry - (snapped - cur));
        if (snapped > cur) {
          shownLenRef.current = snapped;
          setShownLen(snapped);
        }
      }

      if (shownLenRef.current < tgt.length) {
        raf = requestAnimationFrame(step);
      }
    };

    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [targetText, isStreaming, active, haltSignal]);

  if (!active) {
    return {
      visibleText: targetText,
      isRevealing: isStreaming,
      revealComplete: !isStreaming,
    };
  }

  const clamped = Math.min(shownLen, targetText.length);
  const doneRevealing = !isStreaming && clamped >= targetText.length;
  return {
    visibleText: targetText.slice(0, clamped),
    isRevealing: !doneRevealing,
    revealComplete: doneRevealing,
  };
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
      const { paperId, page } = extractCitationMatch(m);
      out.push({ kind: "cite", paperId, page, key: `c-${idx++}` });
      last = m.index + m[0].length;
    }
    if (last < text.length) pushProse(text.slice(last));
    return out;
  }, [text]);

  return (
    <div className="whitespace-pre-wrap text-[14.5px] leading-[1.74] text-[var(--text-primary)]">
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
      <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-[#4949fe]/25 bg-gradient-to-r from-[#4949fe]/10 via-[#949cfe]/6 to-transparent px-3.5 py-2.5 dark:border-[#949cfe]/35 dark:from-[#4949fe]/12 dark:via-[#949cfe]/8">
        <div className="flex min-w-0 items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 shrink-0 text-[#4949fe] dark:text-[#cedffc]" />
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">
              Not found in loaded papers
            </div>
            <div className="truncate text-xs text-[var(--text-secondary)]">
              No grounded evidence matched this query in the current workspace.
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (lowConfidence) {
    return (
      <div className="mb-2.5 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1 text-xs text-[var(--text-secondary)]">
        <Info className="h-3.5 w-3.5 text-[#949cfe]" />
        <span>Partial corpus match</span>
      </div>
    );
  }

  return null;
}