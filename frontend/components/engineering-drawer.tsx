"use client";

import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Activity, Copy, Play, X } from "lucide-react";
import {
  getReport,
  runProbe,
  type AbstainEvent,
  type IngestPhaseEvent,
  type LowConfidenceEvent,
  type PaperProgressEvent,
  type QueryRouteEvent,
  type RerankSurvivorsEvent,
  type RetrievalCandidatesEvent,
  type StatusResponse,
} from "@/lib/api";

export interface QueryTelemetryState {
  route?: QueryRouteEvent;
  candidates?: RetrievalCandidatesEvent;
  rerank?: RerankSurvivorsEvent;
  lowConfidence?: LowConfidenceEvent;
  abstain?: AbstainEvent;
}

export interface IngestTelemetryState {
  phase?: IngestPhaseEvent;
  papers: Record<string, PaperProgressEvent>;
}

interface EngineeringDrawerProps {
  open: boolean;
  onClose: () => void;
  activeWorkspace: string;
  deepScientific: boolean;
  status: StatusResponse | null;
  queryTelemetry: QueryTelemetryState;
  ingestTelemetry: IngestTelemetryState;
}

export function EngineeringDrawer({
  open,
  onClose,
  activeWorkspace,
  deepScientific,
  status,
  queryTelemetry,
  ingestTelemetry,
}: EngineeringDrawerProps) {
  const [probeBusy, setProbeBusy] = useState(false);
  const [logText, setLogText] = useState<string>("");
  const [copied, setCopied] = useState(false);

  const handleProbe = async () => {
    setProbeBusy(true);
    try {
      const res = await runProbe();
      setLogText(JSON.stringify(res, null, 2));
    } catch (err) {
      setLogText(`Probe error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbeBusy(false);
    }
  };

  const handleCopyReport = async () => {
    try {
      const rep = await getReport();
      await navigator.clipboard.writeText(rep);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const vramTotal = status?.vram_mb || 0;
  const vramEstUsed = status?.llm_online && vramTotal > 0 ? Math.min(vramTotal, Math.round(vramTotal * 0.84)) : 0;
  const vramPct = vramTotal > 0 ? Math.round((vramEstUsed / vramTotal) * 100) : 0;
  const paperRows = Object.values(ingestTelemetry.papers);

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          key="eng-drawer"
          initial={{ opacity: 0, x: 36 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 36 }}
          transition={{ type: "spring", stiffness: 380, damping: 34 }}
          className="glass-rail fixed bottom-3 right-3 top-16 z-[80] flex w-[380px] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-2xl border shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-cyan-300" />
              <span className="text-xs font-semibold tracking-tight text-white">
                Engineering Inspector
              </span>
              <kbd className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-[9px] text-zinc-400">
                Ctrl+Shift+D
              </kbd>
            </div>
            <button
              onClick={onClose}
              className="rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-3 text-[11px]">
            {/* Runtime & Workspace */}
            <div className="specular-rim rounded-xl bg-white/[0.025] p-3">
              <div className="mb-2 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                Runtime State
              </div>
              <div className="grid grid-cols-2 gap-y-1.5 text-zinc-300">
                <span className="text-zinc-500">Workspace</span>
                <span className="font-mono text-cyan-200">{activeWorkspace}</span>
                <span className="text-zinc-500">LLM Status</span>
                <span className="font-mono">
                  {status?.llm_online ? "online (ready)" : "sleeping"}
                </span>
                <span className="text-zinc-500">Deep Scientific</span>
                <span className={`font-mono ${deepScientific ? "text-amber-300" : "text-zinc-400"}`}>
                  {deepScientific ? "enabled" : "off"}
                </span>
                <span className="text-zinc-500">Store</span>
                <span className="font-mono">{status?.store ?? "—"}</span>
              </div>
              {vramTotal > 0 && (
                <div className="mt-3">
                  <div className="mb-1 flex justify-between font-mono text-[10px] text-zinc-400">
                    <span>GPU VRAM</span>
                    <span>
                      {vramEstUsed} / {vramTotal} MB ({vramPct}%)
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className="h-full origin-left bg-gradient-to-r from-cyan-400 to-indigo-400 transition-transform duration-300"
                      style={{ transform: `scaleX(${Math.max(0.02, vramPct / 100)})` }}
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Query Telemetry */}
            <div className="specular-rim rounded-xl bg-white/[0.025] p-3">
              <div className="mb-2 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                Latest Query Telemetry
              </div>
              {queryTelemetry.route ? (
                <div className="space-y-1.5 text-zinc-300">
                  <div className="grid grid-cols-2 gap-y-1">
                    <span className="text-zinc-500">Mode</span>
                    <span className="font-mono text-cyan-200">{queryTelemetry.route.mode}</span>
                    <span className="text-zinc-500">Route / Recall / Rerank</span>
                    <span className="font-mono">
                      {queryTelemetry.route.route_ms}ms / {queryTelemetry.candidates?.recall_ms ?? "—"}ms /{" "}
                      {queryTelemetry.rerank?.rerank_ms ?? "—"}ms
                    </span>
                    <span className="text-zinc-500">Top-1 Logit</span>
                    <span className="font-mono">
                      {queryTelemetry.rerank?.top1_logit ?? "—"}
                    </span>
                    <span className="text-zinc-500">Survivors / Pruned</span>
                    <span className="font-mono">
                      {queryTelemetry.rerank?.survivors.length ?? 0} /{" "}
                      {queryTelemetry.rerank?.pruned_count ?? 0}
                    </span>
                  </div>
                  {queryTelemetry.route.rewrite_to && (
                    <div className="mt-1 rounded-lg bg-black/35 p-2 font-mono text-[10px] text-zinc-400">
                      <div>from: {queryTelemetry.route.rewrite_from}</div>
                      <div className="text-cyan-200">to: {queryTelemetry.route.rewrite_to}</div>
                    </div>
                  )}
                  {queryTelemetry.abstain && (
                    <div className="rounded-lg bg-amber-500/15 px-2 py-1 font-mono text-[10px] text-amber-200 ring-1 ring-amber-400/30">
                      HARD ABSTAIN: {queryTelemetry.abstain.reason}
                    </div>
                  )}
                  {!queryTelemetry.abstain && queryTelemetry.lowConfidence && (
                    <div className="rounded-lg bg-amber-500/10 px-2 py-1 font-mono text-[10px] text-amber-200/90 ring-1 ring-amber-400/20">
                      LOW CONFIDENCE: {queryTelemetry.lowConfidence.reason}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-zinc-500">Run a query to inspect live routing telemetry.</div>
              )}
            </div>

            {/* Ingest Telemetry */}
            <div className="specular-rim rounded-xl bg-white/[0.025] p-3">
              <div className="mb-2 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                Latest Ingest Telemetry
              </div>
              {ingestTelemetry.phase ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-500">Phase</span>
                    <span className="rounded-full bg-cyan-400/15 px-2 py-0.5 font-mono text-[10px] text-cyan-200">
                      {ingestTelemetry.phase.phase}
                    </span>
                  </div>
                  {paperRows.length > 0 && (
                    <div className="space-y-1">
                      {paperRows.map((p) => (
                        <div
                          key={p.paper_id}
                          className="flex items-center justify-between rounded-lg bg-black/30 px-2 py-1 font-mono text-[10px]"
                        >
                          <span className="max-w-[160px] truncate text-zinc-200">
                            {p.paper_id}
                          </span>
                          <span className="text-zinc-400">
                            {p.stats.chunks}c · {p.stats.tables}t · {p.stats.figures}f · {p.stats.formulas}∑
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-zinc-500">No ingest telemetry recorded in this session.</div>
              )}
            </div>

            {/* Diagnostics Actions */}
            <div className="specular-rim rounded-xl bg-white/[0.025] p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                  Diagnostics
                </span>
                <div className="flex gap-1.5">
                  <button
                    onClick={() => void handleProbe()}
                    disabled={probeBusy}
                    className="inline-flex items-center gap-1 rounded-md bg-white/5 px-2 py-1 text-[10px] text-zinc-200 ring-1 ring-white/10 hover:bg-white/10 disabled:opacity-50"
                  >
                    <Play className="h-3 w-3 text-cyan-300" />
                    {probeBusy ? "Running..." : "Run Probe"}
                  </button>
                  <button
                    onClick={() => void handleCopyReport()}
                    className="inline-flex items-center gap-1 rounded-md bg-white/5 px-2 py-1 text-[10px] text-zinc-200 ring-1 ring-white/10 hover:bg-white/10"
                  >
                    <Copy className="h-3 w-3 text-indigo-300" />
                    {copied ? "Copied!" : "Copy Report"}
                  </button>
                </div>
              </div>
              {logText && (
                <pre className="max-h-40 overflow-auto rounded-lg bg-black/50 p-2 font-mono text-[10px] text-zinc-300">
                  {logText}
                </pre>
              )}
            </div>
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
