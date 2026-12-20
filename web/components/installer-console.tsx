"use client";

import React, { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Check, Copy, Cpu, Download, Sparkles, Terminal, Zap } from "lucide-react";
import { BorderBeam } from "@/components/ui/border-beam";
import { type ProfileId } from "@/components/pipeline-visualizer";

interface ProfileMeta {
  id: ProfileId;
  label: string;
  badge: string;
  desc: string;
  footprint: string;
  model: string;
  icon: React.ElementType;
}

const PROFILES: ProfileMeta[] = [
  {
    id: "auto",
    label: "Auto-Detect",
    badge: "Recommended",
    desc: "Probes NVIDIA VRAM via nvidia-smi. Picks RTX Hybrid (>=4 GB VRAM) or CPU Offline automatically.",
    footprint: "1.5–5.2 GB",
    model: "Qwen2.5-7B or Qwen3-1.7B",
    icon: Sparkles,
  },
  {
    id: "gpu",
    label: "RTX GPU (6 GB+)",
    badge: "CUDA 12.1",
    desc: "OpenDataLoader Hybrid AI tables + Qwen2.5-7B with autonomous VRAM eviction during batch PDF ingestion.",
    footprint: "~5.2 GB disk · 5.4 GB VRAM",
    model: "Qwen2.5-7B-Instruct Q4_K_M",
    icon: Zap,
  },
  {
    id: "cpu",
    label: "CPU Offline (8 GB)",
    badge: "Zero GPU",
    desc: "Pure Java XY-Cut++ parser (~66 p/s, ~400 MB RAM) + Qwen3-1.7B on CPU. Runs on any teammate's laptop.",
    footprint: "~1.4 GB disk · 0 MB VRAM",
    model: "Qwen3-1.7B Q4_K_M",
    icon: Cpu,
  },
];

export function InstallerConsole({
  profile,
  onProfileChange,
}: {
  profile: ProfileId;
  onProfileChange: (p: ProfileId) => void;
}) {
  const [origin, setOrigin] = useState("https://litgraph.vercel.app");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
  }, []);

  const psCommand =
    profile === "auto"
      ? `irm ${origin}/install.ps1 | iex`
      : `$env:LITGRAPH_PROFILE="${profile}"; irm ${origin}/install.ps1 | iex`;

  const activeMeta = PROFILES.find((p) => p.id === profile) || PROFILES[0];

  const copyCommand = async () => {
    await navigator.clipboard.writeText(psCommand);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="relative rounded-2xl border border-white/[0.09] bg-zinc-950/80 p-5 shadow-[0_24px_80px_-24px_rgba(0,0,0,0.9)] backdrop-blur-2xl sm:p-7">
      <BorderBeam duration={10} />

      {/* Profile Segmented Switch */}
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="inline-flex rounded-xl border border-white/[0.08] bg-black/60 p-1">
          {PROFILES.map((item) => {
            const Icon = item.icon;
            const selected = profile === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onProfileChange(item.id)}
                className={`relative flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                  selected ? "text-white" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {selected && (
                  <motion.span
                    layoutId="profile-pill"
                    transition={{ type: "spring", stiffness: 420, damping: 32 }}
                    className="absolute inset-0 rounded-lg border border-white/15 bg-white/[0.08]"
                  />
                )}
                <Icon className="relative z-10 h-3.5 w-3.5 text-emerald-400" />
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
        </div>

        <span className="font-mono text-[11px] text-zinc-400">
          {activeMeta.model} ·{" "}
          <span className="text-emerald-400">{activeMeta.footprint}</span>
        </span>
      </div>

      <p className="mb-5 text-sm leading-relaxed text-zinc-400">
        {activeMeta.desc}
      </p>

      {/* Terminal Command Bar */}
      <div className="overflow-hidden rounded-xl border border-white/[0.09] bg-[#070709]">
        <div className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
            <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
            <span className="h-2.5 w-2.5 rounded-full bg-zinc-700" />
            <span className="ml-2 flex items-center gap-1.5 font-mono text-[11px] text-zinc-500">
              <Terminal className="h-3 w-3" /> PowerShell (Windows 10/11)
            </span>
          </div>
          <button
            type="button"
            onClick={copyCommand}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 font-mono text-[11px] text-zinc-200 transition hover:border-emerald-400/40 hover:bg-emerald-500/10"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-400" /> Copied
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" /> Copy
              </>
            )}
          </button>
        </div>
        <div className="overflow-x-auto px-4 py-4 font-mono text-xs sm:text-sm">
          <span className="select-none text-emerald-400">PS&gt; </span>
          <code className="text-zinc-100">{psCommand}</code>
        </div>
      </div>

      {/* Direct 1-Click .bat Download & Dry-Run Checklist */}
      <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <a
          href={`/api/setup-bat?profile=${profile}`}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-white px-5 py-2.5 text-sm font-semibold text-black shadow-[0_0_25px_rgba(255,255,255,0.16)] transition hover:bg-zinc-200"
        >
          <Download className="h-4 w-4" />
          Download 1-Click Installer (.bat)
        </a>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-500">
          <span>✓ Installs Python 3.12 + JRE 17</span>
          <span>✓ Pre-caches ONNX + GGUF</span>
          <span>✓ Adds Desktop Shortcut</span>
        </div>
      </div>
    </div>
  );
}
