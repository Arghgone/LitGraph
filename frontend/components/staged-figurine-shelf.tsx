"use client";

import React, { useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Flame, Play, Trash2, X } from "lucide-react";
import type { OriginRect } from "@/lib/ui-types";

export const FIGURINE_PALETTE = [
  "#4949fe",
  "#fe5f14",
  "#949cfe",
  "#6b6fff",
  "#fffe71",
  "#38bdf8",
  "#fe9826",
  "#cedffc",
  "#a78bfa",
  "#b0b9fe",
];

export interface StagedFigurineShelfProps {
  files: File[];
  indexedNames: Set<string>;
  deepScientific: boolean;
  setDeepScientific: (v: boolean) => void;
  forceParse: boolean;
  setForceParse: (v: boolean) => void;
  forceOcr?: boolean;
  setForceOcr?: (v: boolean) => void;
  ingestActive: boolean;
  onRemoveFile: (name: string) => void;
  onClearAll: () => void;
  onStartIngest: (origins: Record<string, OriginRect>) => void;
}

function formatSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 0.1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function StagedFigurineShelf({
  files,
  indexedNames,
  deepScientific,
  setDeepScientific,
  forceParse,
  setForceParse,
  forceOcr = false,
  setForceOcr,
  ingestActive,
  onRemoveFile,
  onClearAll,
  onStartIngest,
}: StagedFigurineShelfProps) {
  const bodyRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const handleIngestClick = () => {
    if (!files.length || ingestActive) return;
    const origins: Record<string, OriginRect> = {};
    for (const f of files) {
      const el = bodyRefs.current[f.name];
      if (el) {
        const r = el.getBoundingClientRect();
        origins[f.name] = {
          x: r.left + r.width * 0.5,
          y: r.top + r.height * 0.5,
          w: r.width,
          h: r.height,
        };
      }
    }
    onStartIngest(origins);
  };

  return (
    <AnimatePresence initial={false}>
      {files.length > 0 && !ingestActive && (
        <motion.div
          initial={{ opacity: 0, y: -16 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -12 }}
          transition={{ type: "spring", stiffness: 360, damping: 30 }}
          className="z-20 shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/92 px-5 py-3 backdrop-blur-xl"
        >
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4">
            {/* Horizontal Row of True-Size (36x46px) Dormant 3D Paper Figurines */}
            <div className="flex min-w-0 flex-1 items-end gap-4 overflow-x-auto pb-1 pt-1">
              {files.map((file, idx) => {
                const color = FIGURINE_PALETTE[idx % FIGURINE_PALETTE.length];
                const shortName = file.name.replace(/\.pdf$/i, "");
                const alreadyIndexed = !forceParse && indexedNames.has(file.name.toLowerCase());
                return (
                  <motion.div
                    key={file.name}
                    layout
                    initial={{ opacity: 0, y: -14, scale: 0.85 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.75 }}
                    transition={{ type: "spring", stiffness: 380, damping: 26 }}
                    className="group relative flex w-[92px] shrink-0 flex-col items-center"
                  >
                    <button
                      type="button"
                      onClick={() => onRemoveFile(file.name)}
                      title={`Remove ${file.name}`}
                      className="absolute -right-0.5 -top-1.5 z-10 flex h-4 w-4 cursor-pointer items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-muted)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>

                    {/* Exact 36x46px 3D-Lit Dormant Figurine (matches Canvas Archer 1:1) */}
                    <div
                      ref={(el) => {
                        bodyRefs.current[file.name] = el;
                      }}
                      className="relative flex h-[46px] w-[36px] flex-col items-center justify-center overflow-hidden rounded-[7px] border border-[#beb9ff]/35 shadow-[inset_0_1px_2px_rgba(255,255,255,0.28),0_8px_18px_rgba(5,4,16,0.55)]"
                      style={{
                        background: `linear-gradient(148deg, rgba(44,42,86,0.96) 0%, rgba(17,15,38,0.96) 58%, rgba(10,9,26,0.98) 100%)`,
                      }}
                    >
                      {/* Dog-ear folded corner */}
                      <span
                        className="absolute right-0 top-0 h-[10px] w-[10px] border-b border-l border-white/30 bg-[#dedcff]/20"
                        style={{ clipPath: "polygon(0 0, 100% 100%, 0 100%)" }}
                      />
                      {/* Specular top-left glass sheen */}
                      <span
                        className="pointer-events-none absolute inset-x-0 top-0 h-5"
                        style={{
                          background:
                            "linear-gradient(135deg, rgba(255,255,255,0.22) 0%, rgba(255,255,255,0) 70%)",
                        }}
                      />
                      {/* Resting liquid level at base */}
                      <span
                        className="absolute inset-x-0 bottom-0 h-[6px] opacity-85"
                        style={{ background: color }}
                      />
                      {/* Sleeping closed eyes */}
                      <div className="flex -translate-y-1.5 items-center gap-1.5">
                        <span className="block h-[1.5px] w-1.5 rounded-full bg-[#f1f0ff]/85" />
                        <span className="block h-[1.5px] w-1.5 rounded-full bg-[#f1f0ff]/85" />
                      </div>
                    </div>

                    {/* Resting pedestal line */}
                    <div
                      className="mt-1 h-[3px] w-11 rounded-full opacity-55"
                      style={{
                        background: `linear-gradient(90deg, transparent, ${color}, transparent)`,
                      }}
                    />

                    <span
                      className="mt-1 w-full truncate text-center font-mono text-[11.5px] text-[var(--text-primary)]"
                      title={file.name}
                    >
                      {shortName}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {alreadyIndexed ? "indexed ✓" : formatSize(file.size)}
                    </span>
                  </motion.div>
                );
              })}
            </div>

            {/* Right Action Cluster */}
            <div className="flex shrink-0 flex-col items-end gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClearAll}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <Trash2 className="h-3 w-3" /> Clear
                </button>
                <button
                  type="button"
                  onClick={handleIngestClick}
                  className={(() => {
                    const nNew = forceParse
                      ? files.length
                      : files.filter((f) => !indexedNames.has(f.name.toLowerCase())).length;
                    return nNew === 0
                      ? "inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[#949cfe]/35 bg-[#4949fe]/15 px-4 py-1.5 text-xs font-medium text-[#cedffc] transition-colors hover:bg-[#4949fe]/25"
                      : "inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-[#14162e] px-4 py-1.5 text-xs font-medium text-white shadow-[0_4px_18px_rgba(20,22,46,0.18)] transition-all hover:bg-[#1e2248] dark:bg-[#f1f0ff] dark:text-[#050410] dark:hover:bg-white active:scale-[0.98]";
                  })()}
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {(() => { const nNew = forceParse ? files.length : files.filter((f) => !indexedNames.has(f.name.toLowerCase())).length; return nNew === 0 ? "All Indexed ✓" : `Parse & Ingest (${nNew})`; })()}
                </button>
              </div>

              <div className="flex items-center gap-3 font-mono text-xs text-[var(--text-muted)]">
                <label className="flex cursor-pointer select-none items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={deepScientific}
                    onChange={(e) => setDeepScientific(e.target.checked)}
                    className="accent-[#4949fe]"
                  />
                  <span className="flex items-center gap-1">
                    <Flame className="h-2.5 w-2.5 text-[#949cfe]" /> Formula Hybrid
                  </span>
                </label>
                <label className="flex cursor-pointer select-none items-center gap-1">
                  <input
                    type="checkbox"
                    checked={forceParse}
                    onChange={(e) => setForceParse(e.target.checked)}
                    className="accent-[#4949fe]"
                  />
                  <span>Force Re-Parse</span>
                </label>
                {setForceOcr && (
                  <label className="flex cursor-pointer select-none items-center gap-1" title="Force OCR on uploaded PDFs">
                    <input
                      type="checkbox"
                      checked={forceOcr}
                      onChange={(e) => setForceOcr(e.target.checked)}
                      className="accent-[#4949fe]"
                    />
                    <span>Force OCR</span>
                  </label>
                )}
              </div>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}