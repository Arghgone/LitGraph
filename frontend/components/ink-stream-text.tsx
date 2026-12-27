"use client";

import React, { useMemo } from "react";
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
  active?: boolean;
  onClick?: (paperId: string, page: number, rect: DOMRect) => void;
}

export function CitationPill({ paperId, page, active = false, onClick }: CitationPillProps) {
  const cleanId = cleanPaperFilename(paperId);
  const shortName = cleanId.replace(/\.pdf$/i, "");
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
      <span className="max-w-[165px] truncate">{shortName}</span>
      <span className="text-[var(--text-secondary)]">p.{page}</span>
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
      <span className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 rounded-sm bg-gradient-to-t from-[#4949fe] via-[#949cfe] to-[#cedffc] animate-pulse align-baseline" />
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