"use client";

import React, { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Check, Copy, Cpu, Play, X } from "lucide-react";
import { getReport, runProbe, type StatusResponse } from "@/lib/api";
import type { IngestTelemetryState, QueryTelemetryState } from "@/lib/ui-types";

export interface EngineeringDrawerProps {
  open: boolean;
  onClose: () => void;
  activeWorkspace: string;
  status: StatusResponse | null;
  deepScientific: boolean;
  queryTelemetry: QueryTelemetryState;
  ingestTelemetry: IngestTelemetryState;
}

export function EngineeringDrawer({
  open,
  onClose,
  activeWorkspace,
  status,
  deepScientific,
  queryTelemetry,
  ingestTelemetry,
}: EngineeringDrawerProps) {
  const [probing, setProbing] = useState(false);
  const [probeOut, setProbeOut] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const handleProbe = async () => {
    setProbing(true);
    try {
      const res = await runProbe();
      setProbeOut(JSON.stringify(res, null, 2));
    } catch (e) {
      setProbeOut(String(e));
    } finally {
      setProbing(false);
    }
  };

  const handleCopyReport = async () => {
    try {
      const txt = await getReport();
      await navigator.clipboard.writeText(txt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore */
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          initial={{ x: "100%", opacity: 0.6 }}
          animate={{ x: 0, opacity: 1 }}
          exit={{ x: "100%", opacity: 0.6 }}
          transition={{ type: "spring", stiffness: 360, damping: 34 }}
          className="fixed inset-y-0 right-0 z-[110] flex w-full max-w-md flex-col border-l border-[var(--border-strong)] bg-[var(--bg-elevated)]/96 shadow-2xl backdrop-blur-2xl"
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
            <div className="flex items-center gap-2">
              <Cpu className="h-4 w-4 text-orange-400" />
              <span className="font-mono text-xs font-medium uppercase tracking-wider text-[var(--text-primary)]">
                Engineering Inspector
              </span>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-4 font-mono text-[11px]">
            {/* Runtime Hardware */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-1.5">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                Runtime State
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Workspace</span>
                <span className="text-[var(--text-primary)]">{activeWorkspace}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">GPU / VRAM</span>
                <span className="text-cyan-400">
                  {status?.has_gpu ? `${status.vram_mb} MB` : "CPU Mode"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Local LLM</span>
                <span className={status?.llm_online ? "text-emerald-400" : "text-orange-400"}>
                  {status?.llm_online ? status.llm_model || "Online" : "Standby"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--text-secondary)]">Parser</span>
                <span className="text-[var(--text-primary)]">
                  {deepScientific ? "hybrid_scientific" : status?.parser_mode ?? "local"}
                </span>
              </div>
            </div>

            {/* Latest Query Telemetry */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-1.5">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                Latest Query Telemetry
              </div>
              {queryTelemetry.route ? (
                <>
                  <div className="flex justify-between">
                    <span className="text-[var(--text-secondary)]">Mode / Route</span>
                    <span>
                      {queryTelemetry.route.mode} ({queryTelemetry.route.route_ms.toFixed(1)}ms)
                    </span>
                  </div>
                  {queryTelemetry.recall && (
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Recall</span>
                      <span>
                        {queryTelemetry.recall.candidates.length} candidates (
                        {queryTelemetry.recall.recall_ms.toFixed(1)}ms)
                      </span>
                    </div>
                  )}
                  {queryTelemetry.rerank && (
                    <div className="flex justify-between">
                      <span className="text-[var(--text-secondary)]">Rerank</span>
                      <span>
                        {queryTelemetry.rerank.survivors.length} kept /{" "}
                        {queryTelemetry.rerank.pruned_count} pruned (
                        {queryTelemetry.rerank.rerank_ms.toFixed(1)}ms)
                      </span>
                    </div>
                  )}
                </>
              ) : (
                <div className="text-[var(--text-muted)]">No queries run yet</div>
              )}
            </div>

            {/* Latest Ingest Telemetry */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 space-y-1.5">
              <div className="flex justify-between text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                <span>Ingest Telemetry</span>
                <span>{ingestTelemetry.phase}</span>
              </div>
              {ingestTelemetry.lines.length > 0 ? (
                <pre className="max-h-40 overflow-auto rounded-lg bg-black/40 p-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
                  {ingestTelemetry.lines.slice(-14).join("\n")}
                </pre>
              ) : (
                <div className="text-[var(--text-muted)]">No ingest logs yet</div>
              )}
            </div>

            {/* Actions */}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleProbe}
                disabled={probing}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] hover:border-orange-500/40 cursor-pointer"
              >
                <Play className="h-3.5 w-3.5 text-orange-400" />
                {probing ? "Probing…" : "Run Probe"}
              </button>
              <button
                type="button"
                onClick={handleCopyReport}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3 py-2 text-xs text-[var(--text-primary)] hover:border-cyan-400/40 cursor-pointer"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400" /> Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-cyan-400" /> Copy Report
                  </>
                )}
              </button>
            </div>

            {probeOut && (
              <pre className="max-h-56 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-black/40 p-2.5 text-[10px] text-[var(--text-secondary)]">
                {probeOut}
              </pre>
            )}
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}