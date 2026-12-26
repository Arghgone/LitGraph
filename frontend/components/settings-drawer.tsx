"use client";

import React, { useEffect } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Activity,
  Sliders,
  User,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { StatusResponse } from "@/lib/api";
import type { RetrievalTuning } from "@/components/sidebar";

export interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  profileName?: string;
  onSaveProfileName?: (name: string) => void;
  muted: boolean;
  onToggleMute: () => void;
  status: StatusResponse | null;
  tuning: RetrievalTuning;
  setTuning: React.Dispatch<React.SetStateAction<RetrievalTuning>>;
  onOpenDiagnostics: () => void;
}

export function SettingsDrawer({
  open,
  onClose,
  profileName = "",
  onSaveProfileName,
  muted,
  onToggleMute,
  status,
  tuning,
  setTuning,
  onOpenDiagnostics,
}: SettingsDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const temperature = tuning.temperature ?? 0.2;
  const maxContextChars =
    tuning.maxContextChars ?? status?.defaults.max_context_chars ?? 16000;

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-[#050410]/70 backdrop-blur-sm"
          />

          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Settings"
            initial={{ opacity: 0, y: 12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.97 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="relative z-10 w-full max-w-md overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/98 shadow-2xl backdrop-blur-xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div>
                <h2 className="font-serif text-lg font-normal tracking-[-0.015em] text-[var(--text-primary)]">
                  Settings
                </h2>
                <p className="text-xs text-[var(--text-muted)]">
                  Engine diagnostics, sound, and retrieval parameters
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Close settings"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[75vh] space-y-5 overflow-y-auto px-5 py-4">
              {/* Profile Name */}
              {onSaveProfileName && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-3">
                  <label className="mb-1.5 flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                    <User className="h-3.5 w-3.5 text-[#949cfe]" />
                    <span>Profile Name</span>
                  </label>
                  <input
                    type="text"
                    value={profileName}
                    onChange={(e) => onSaveProfileName(e.target.value)}
                    placeholder="What should LitGraph call you?"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-colors focus:border-[#949cfe]/60"
                  />
                </div>
              )}

              {/* Sound Effects */}
              <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-3">
                <div className="flex items-center gap-2.5">
                  {muted ? (
                    <VolumeX className="h-4 w-4 text-[var(--text-muted)]" />
                  ) : (
                    <Volume2 className="h-4 w-4 text-[#949cfe]" />
                  )}
                  <div>
                    <div className="text-sm font-medium text-[var(--text-primary)]">
                      Sound Effects
                    </div>
                    <div className="text-xs text-[var(--text-muted)]">
                      Subtle clicks, page turns, and prompt chimes
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onToggleMute}
                  className={`cursor-pointer rounded-full border px-3 py-1 font-mono text-xs transition-colors ${
                    muted
                      ? "border-[var(--border-subtle)] bg-transparent text-[var(--text-muted)]"
                      : "border-[#949cfe]/55 bg-[#4949fe]/20 text-[#cedffc]"
                  }`}
                >
                  {muted ? "Off" : "On"}
                </button>
              </div>

              {/* LLM & Retrieval Tuning */}
              <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                <div className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                  <Sliders className="h-3.5 w-3.5 text-[#949cfe]" />
                  <span>LLM &amp; Retrieval Tuning</span>
                </div>

                <label className="block space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[var(--text-secondary)]">Top-K Chunks</span>
                    <span className="font-mono text-[#cedffc]">{tuning.topK}</span>
                  </div>
                  <input
                    type="range"
                    min={3}
                    max={12}
                    value={tuning.topK}
                    onChange={(e) =>
                      setTuning((t) => ({ ...t, topK: parseInt(e.target.value, 10) }))
                    }
                    className="w-full accent-[#4949fe]"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[var(--text-secondary)]">Temperature</span>
                    <span className="font-mono text-[#cedffc]">{temperature.toFixed(2)}</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={temperature}
                    onChange={(e) =>
                      setTuning((t) => ({ ...t, temperature: parseFloat(e.target.value) }))
                    }
                    className="w-full accent-[#4949fe]"
                  />
                </label>

                <label className="block space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[var(--text-secondary)]">Max Context Chars</span>
                    <span className="font-mono text-[#cedffc]">
                      {maxContextChars.toLocaleString()}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={4000}
                    max={32000}
                    step={1000}
                    value={maxContextChars}
                    onChange={(e) =>
                      setTuning((t) => ({
                        ...t,
                        maxContextChars: parseInt(e.target.value, 10),
                      }))
                    }
                    className="w-full accent-[#4949fe]"
                  />
                </label>

                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2.5 text-xs text-[var(--text-secondary)]">
                  <label className="flex cursor-pointer items-center justify-between">
                    <span>Cross-Encoder Rerank</span>
                    <input
                      type="checkbox"
                      checked={tuning.rerank}
                      onChange={(e) =>
                        setTuning((t) => ({ ...t, rerank: e.target.checked }))
                      }
                      className="accent-[#4949fe]"
                    />
                  </label>
                  <label className="flex cursor-pointer items-center justify-between">
                    <span>Query Decompose</span>
                    <input
                      type="checkbox"
                      checked={tuning.decompose}
                      onChange={(e) =>
                        setTuning((t) => ({ ...t, decompose: e.target.checked }))
                      }
                      className="accent-[#4949fe]"
                    />
                  </label>
                  <label className="flex cursor-pointer items-center justify-between">
                    <span>Fast Answer (Disable Thinking)</span>
                    <input
                      type="checkbox"
                      checked={tuning.disableThinking}
                      onChange={(e) =>
                        setTuning((t) => ({ ...t, disableThinking: e.target.checked }))
                      }
                      className="accent-[#4949fe]"
                    />
                  </label>
                </div>
              </div>

              {/* Engineering Inspector */}
              <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-3">
                <div className="flex items-center gap-2.5">
                  <Activity className="h-4 w-4 text-[#949cfe]" />
                  <div>
                    <div className="text-sm font-medium text-[var(--text-primary)]">
                      Engineering Inspector
                    </div>
                    <div className="text-xs text-[var(--text-muted)]">
                      Telemetry, VRAM, ingest logs &amp; retrieval probe
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenDiagnostics();
                  }}
                  className="cursor-pointer rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] transition-colors hover:border-[#949cfe]/60"
                >
                  Open
                </button>
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

export default SettingsDrawer;
