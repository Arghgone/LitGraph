"use client";

import React, { useState } from "react";
import { motion } from "framer-motion";
import {
  ArrowUpRight,
  Cpu,
  Database,
  FileSearch,
  Github,
  Layers,
  Lock,
  ShieldCheck,
  WifiOff,
} from "lucide-react";
import { Spotlight } from "@/components/ui/spotlight";
import { BentoCard } from "@/components/ui/bento-card";
import { InstallerConsole } from "@/components/installer-console";
import { PipelineVisualizer, type ProfileId } from "@/components/pipeline-visualizer";

export default function HomePage() {
  const [profile, setProfile] = useState<ProfileId>("auto");

  return (
    <main className="relative min-h-screen overflow-x-clip">
      <Spotlight />

      {/* Top Navigation */}
      <header className="sticky top-0 z-40 border-b border-white/[0.06] bg-[#050507]/75 backdrop-blur-xl">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10">
              <Layers className="h-4 w-4 text-emerald-400" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">
              LitGraph
            </span>
            <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-[10px] text-zinc-400">
              v2.5 offline
            </span>
          </div>

          <a
            href="https://github.com/Arghgone/LitGraph"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-white/20 hover:text-white"
          >
            <Github className="h-3.5 w-3.5" />
            Arghgone/LitGraph
            <ArrowUpRight className="h-3 w-3 text-zinc-500" />
          </a>
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-6 pb-28 pt-16 sm:pt-24">
        {/* Hero */}
        <motion.section
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45 }}
          className="mx-auto max-w-3xl text-center"
        >
          <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-emerald-500/25 bg-emerald-500/[0.07] px-3.5 py-1 text-xs font-medium text-emerald-300">
            <WifiOff className="h-3.5 w-3.5" />
            Air-Gapped After Install · Zero Cloud Bills · Zero API Keys
          </div>

          <h1 className="bg-gradient-to-b from-white via-zinc-100 to-zinc-400 bg-clip-text text-4xl font-semibold tracking-tight text-transparent sm:text-6xl sm:leading-[1.06]">
            Visual Multi-Hop GraphRAG,
            <br />
            Built for Local Hardware.
          </h1>

          <p className="mx-auto mt-5 max-w-2xl text-base leading-relaxed text-zinc-400 sm:text-lg">
            One click provisions OpenDataLoader PDF triage, unified HNSW + BM25 + 1-hop graph
            retrieval, and local Qwen synthesis—scaling seamlessly across dedicated GPUs and
            standard CPU-only machines.
          </p>
        </motion.section>

        {/* Primary 1-Click Installer Console */}
        <section className="mx-auto mt-12 max-w-4xl">
          <InstallerConsole profile={profile} onProfileChange={setProfile} />
        </section>

        {/* Live Morphing Pipeline Topology */}
        <section className="mt-12">
          <PipelineVisualizer profile={profile} />
        </section>

        {/* Engineering Bento Grid */}
        <section className="mt-16">
          <div className="mb-8 flex flex-col justify-between gap-2 sm:flex-row sm:items-end">
            <div>
              <p className="font-mono text-xs uppercase tracking-[0.2em] text-emerald-400">
                Architecture
              </p>
              <h2 className="mt-1.5 text-2xl font-semibold tracking-tight text-white sm:text-3xl">
                Built like production systems, not a notebook demo.
              </h2>
            </div>
            <p className="text-sm text-zinc-400">
              Every module degrades gracefully across hardware tiers.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
            <BentoCard className="md:col-span-4">
              <div className="flex items-center gap-2 text-xs font-mono text-emerald-400">
                <Database className="h-4 w-4" /> TRUE TRI-INDEX RETRIEVAL
              </div>
              <h3 className="mt-3 text-lg font-semibold text-white">
                Semantic Vectors + Exact Keywords + 1-Hop Graph Context
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">
                Combines 384-dim BGE-Small HNSW vectors, sanitized Lucene/BM25 lexical scoring,
                and direct Markdown table search via Weighted Reciprocal Rank Fusion—then traverses
                <code className="mx-1 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-xs text-zinc-200">
                  NEXT_CHUNK
                </code>
                and
                <code className="mx-1 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-xs text-zinc-200">
                  HAS_TABLE
                </code>
                edges so the LLM receives complete narrative blocks instead of fragmented shards.
              </p>
              <div className="mt-5 grid grid-cols-3 gap-2 font-mono text-xs">
                <div className="rounded-lg border border-white/[0.06] bg-black/40 p-3">
                  <div className="text-zinc-500">Embeddings</div>
                  <div className="mt-1 text-zinc-100">0 MB VRAM</div>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-black/40 p-3">
                  <div className="text-zinc-500">Retrieval</div>
                  <div className="mt-1 text-zinc-100">20–40 ms</div>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-black/40 p-3">
                  <div className="text-zinc-500">Storage</div>
                  <div className="mt-1 text-zinc-100">SQLite (Embedded)</div>
                </div>
              </div>
            </BentoCard>

            <BentoCard className="md:col-span-2">
              <div className="flex items-center gap-2 text-xs font-mono text-sky-400">
                <Cpu className="h-4 w-4" /> AUTONOMOUS VRAM SWAP
              </div>
              <h3 className="mt-3 text-lg font-semibold text-white">
                Adaptive VRAM Orchestration
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">
                On GPU profiles, dropping a PDF batch cleanly evicts{" "}
                <code className="font-mono text-xs text-zinc-200">llama-server</code>, runs one
                JVM triage pass on CUDA, flushes VRAM, and restores Qwen automatically so
                memory-constrained GPUs never OOM. On CPU machines, eviction stays off.
              </p>
            </BentoCard>

            <BentoCard className="md:col-span-2">
              <div className="flex items-center gap-2 text-xs font-mono text-rose-400">
                <FileSearch className="h-4 w-4" /> VISUAL PROVENANCE
              </div>
              <h3 className="mt-3 text-lg font-semibold text-white">
                Click-to-Verify Bounding Boxes
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">
                Every cited paragraph, equation, and extracted table preserves exact top-left PDF
                coordinates and highlights directly over the rendered source page.
              </p>
            </BentoCard>

            <BentoCard className="md:col-span-2">
              <div className="flex items-center gap-2 text-xs font-mono text-amber-400">
                <ShieldCheck className="h-4 w-4" /> PDF SANITIZATION
              </div>
              <h3 className="mt-3 text-lg font-semibold text-white">
                Built-In Prompt-Injection Filter
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">
                OpenDataLoader automatically strips hidden white-on-white text, zero-size fonts,
                and off-page adversarial layers before chunking.
              </p>
            </BentoCard>

            <BentoCard className="md:col-span-2">
              <div className="flex items-center gap-2 text-xs font-mono text-violet-400">
                <Lock className="h-4 w-4" /> 100% AIR-GAPPED
              </div>
              <h3 className="mt-3 text-lg font-semibold text-white">
                Unplug Wi-Fi After Setup
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-zinc-400">
                Once the installer finishes pre-caching your GGUF weights and ONNX embeddings,
                LitGraph never sends a single byte off your machine.
              </p>
            </BentoCard>
          </div>
        </section>

        {/* Footer */}
        <footer className="mt-20 flex flex-col items-center justify-between gap-3 border-t border-white/[0.06] pt-8 text-xs text-zinc-500 sm:flex-row">
          <span>LitGraph · Graph-Based Multi-Hop Research Assistant</span>
          <span className="font-mono">Offline · OpenDataLoader · SQLite · llama.cpp</span>
        </footer>
      </div>
    </main>
  );
}
