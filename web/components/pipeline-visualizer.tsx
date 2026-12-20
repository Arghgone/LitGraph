"use client";

import React from "react";
import { motion } from "framer-motion";
import { Cpu, Database, FileText, GitBranch, ScanEye } from "lucide-react";

export type ProfileId = "auto" | "gpu" | "cpu";

const STAGES = (profile: ProfileId) => [
  {
    id: "ingest",
    icon: FileText,
    label: "Batch PDF Triage",
    engine: profile === "cpu" ? "OpenDataLoader Local" : "OpenDataLoader Hybrid",
    spec:
      profile === "cpu"
        ? "Java XY-Cut++ · ~400 MB RAM"
        : "XY-Cut++ → docling-fast GPU",
    accent: "text-sky-400 border-sky-500/30 bg-sky-500/10",
  },
  {
    id: "index",
    icon: Database,
    label: "Unified Tri-Index",
    engine: "FastEmbed + Graph",
    spec: "HNSW 384d + Lucene/BM25 + Tables",
    accent: "text-emerald-400 border-emerald-500/30 bg-emerald-500/10",
  },
  {
    id: "retrieve",
    icon: GitBranch,
    label: "Multi-Hop WRRF",
    engine: "1-Hop Expansion",
    spec: "NEXT_CHUNK + HAS_TABLE + Summary",
    accent: "text-amber-400 border-amber-500/30 bg-amber-500/10",
  },
  {
    id: "llm",
    icon: Cpu,
    label: "Local Synthesis",
    engine: profile === "cpu" ? "Qwen3-1.7B Q4_K_M" : "Qwen2.5-7B Q4_K_M",
    spec:
      profile === "cpu"
        ? "CPU -ngl 0 · 4K ctx · 1.11 GB"
        : "CUDA -ngl 99 · 8K ctx · VRAM Swap",
    accent: "text-violet-400 border-violet-500/30 bg-violet-500/10",
  },
  {
    id: "prove",
    icon: ScanEye,
    label: "Visual Grounding",
    engine: "PyMuPDF Inspector",
    spec: "Exact [x0, y0, x1, y1] Bounding Box",
    accent: "text-rose-400 border-rose-500/30 bg-rose-500/10",
  },
];

export function PipelineVisualizer({ profile }: { profile: ProfileId }) {
  const stages = STAGES(profile);

  return (
    <div className="relative rounded-2xl border border-white/[0.08] bg-zinc-950/60 p-6 backdrop-blur-xl">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-[0.18em] text-zinc-400">
          <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_10px_#10b981]" />
          Live Execution Topology ·{" "}
          {profile === "cpu" ? "Air-Gapped CPU" : "6 GB VRAM Autonomous Swap"}
        </div>
        <span className="rounded-full border border-white/10 bg-white/[0.03] px-3 py-1 font-mono text-[11px] text-zinc-300">
          0 cloud tokens · 100% localhost
        </span>
      </div>

      <div className="relative grid grid-cols-1 gap-3 md:grid-cols-5">
        {/* Connecting horizontal signal line on desktop */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-8 right-8 top-9 hidden h-px bg-gradient-to-r from-sky-500/30 via-emerald-500/40 to-rose-500/30 md:block"
        >
          <motion.div
            className="h-full w-24 bg-gradient-to-r from-transparent via-emerald-400 to-transparent"
            animate={{ x: ["-10%", "480%"] }}
            transition={{ duration: 3.4, repeat: Infinity, ease: "linear" }}
          />
        </div>

        {stages.map((stage, i) => {
          const Icon = stage.icon;
          return (
            <motion.div
              key={`${profile}-${stage.id}`}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25, delay: i * 0.05 }}
              className="relative flex flex-col justify-between rounded-xl border border-white/[0.07] bg-black/50 p-4"
            >
              <div className="mb-3 flex items-center justify-between">
                <div
                  className={`flex h-9 w-9 items-center justify-center rounded-lg border ${stage.accent}`}
                >
                  <Icon className="h-4 w-4" />
                </div>
                <span className="font-mono text-[10px] text-zinc-500">
                  0{i + 1}
                </span>
              </div>
              <div>
                <div className="text-xs font-medium text-zinc-400">
                  {stage.label}
                </div>
                <div className="mt-0.5 text-sm font-semibold text-zinc-100">
                  {stage.engine}
                </div>
                <div className="mt-1.5 font-mono text-[11px] leading-snug text-zinc-500">
                  {stage.spec}
                </div>
              </div>
            </motion.div>
          );
        })}
      </div>
    </div>
  );
}
