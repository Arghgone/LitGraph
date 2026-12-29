"use client";

import React, { useEffect } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Activity,
  Download,
  Mic,
  Moon,
  Sliders,
  Sun,
  User,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { getVoiceStatus, type StatusResponse, type VoiceStatus } from "@/lib/api";
import type { RetrievalTuning } from "@/components/sidebar";

export interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  profileName?: string;
  onSaveProfileName?: (name: string) => void;
  corpusCount?: number;
  onExportMatrix?: (fmt: "markdown" | "csv") => void;
  onExportBibtex?: () => void;
  muted: boolean;
  onToggleMute: () => void;
  status: StatusResponse | null;
  tuning: RetrievalTuning;
  setTuning: React.Dispatch<React.SetStateAction<RetrievalTuning>>;
  onOpenDiagnostics: () => void;
  ttsVoice?: string;
  onChangeTtsVoice?: (v: string) => void;
  sttModel?: string;
  onChangeSttModel?: (m: string) => void;
  autoReadReplies?: boolean;
  onToggleAutoRead?: () => void;
}

export function SettingsDrawer({
  open,
  onClose,
  profileName = "",
  onSaveProfileName,
  corpusCount = 0,
  onExportMatrix,
  onExportBibtex,
  muted,
  onToggleMute,
  status,
  tuning,
  setTuning,
  onOpenDiagnostics,
  ttsVoice = "af_heart",
  onChangeTtsVoice,
  sttModel = "tinyasr",
  onChangeSttModel,
  autoReadReplies = false,
  onToggleAutoRead,
}: SettingsDrawerProps) {
  const [isDark, setIsDark] = React.useState(true);
  const [voiceStatus, setVoiceStatus] = React.useState<VoiceStatus | null>(null);
  const [micDevices, setMicDevices] = React.useState<MediaDeviceInfo[]>([]);
  const [micDeviceId, setMicDeviceId] = React.useState("default");
  const [micRefreshing, setMicRefreshing] = React.useState(false);

  const refreshMicDevices = React.useCallback(async (requestPermission = false) => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    setMicRefreshing(true);
    try {
      if (requestPermission && navigator.mediaDevices.getUserMedia) {
        const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
        tmp.getTracks().forEach((t) => t.stop());
      }
      const list = await navigator.mediaDevices.enumerateDevices();
      setMicDevices(list.filter((d) => d.kind === "audioinput"));
    } catch {
      /* user denied or no mic */
    } finally {
      setMicRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setIsDark(document.documentElement.classList.contains("dark"));
    getVoiceStatus().then(setVoiceStatus).catch(() => setVoiceStatus(null));
    try {
      const savedMic = window.localStorage.getItem("litgraph_stt_device_id");
      if (savedMic) setMicDeviceId(savedMic);
    } catch {
      /* ignore */
    }
    navigator.mediaDevices
      ?.enumerateDevices?.()
      .then((list) => setMicDevices(list.filter((d) => d.kind === "audioinput")))
      .catch(() => setMicDevices([]));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const applyTheme = (dark: boolean) => {
    if (dark) {
      document.documentElement.classList.add("dark");
      try {
        window.localStorage.setItem("theme", "dark");
      } catch {
        /* ignore */
      }
    } else {
      document.documentElement.classList.remove("dark");
      try {
        window.localStorage.setItem("theme", "light");
      } catch {
        /* ignore */
      }
    }
    setIsDark(dark);
  };

  const temperature = tuning.temperature ?? 0.15;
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

              {/* Appearance */}
              <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-3">
                <div>
                  <div className="text-sm font-medium text-[var(--text-primary)]">
                    Appearance
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    Choose Dark or Light workspace theme
                  </div>
                </div>
                <div className="flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                  <button
                    type="button"
                    onClick={() => applyTheme(true)}
                    className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                      isDark
                        ? "bg-[#4949fe]/22 text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Moon className="h-3 w-3" /> Dark
                  </button>
                  <button
                    type="button"
                    onClick={() => applyTheme(false)}
                    className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                      !isDark
                        ? "bg-[#4949fe]/16 text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Sun className="h-3 w-3" /> Light
                  </button>
                </div>
              </div>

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

              {/* Voice (100% Offline) */}
              <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                <div className="flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                  <span className="flex items-center gap-2">
                    <Mic className="h-3.5 w-3.5 text-[#949cfe]" />
                    Voice (100% Offline)
                  </span>
                  <span
                    className="shrink-0 whitespace-nowrap text-[10px]"
                    title={
                      voiceStatus?.tinyasr_available && sttModel === "tinyasr"
                        ? "TinyASR WASM SIMD (36 MB local)"
                        : voiceStatus?.streaming_stt_available && sttModel === "auto"
                          ? "Zipformer live + base.en polish"
                          : undefined
                    }
                  >
                    {voiceStatus
                      ? (() => {
                          const streamingOk = Boolean(voiceStatus.streaming_stt_available);
                          const tinyAsrOk = Boolean(voiceStatus.tinyasr_available);
                          const sttLabel =
                            sttModel === "tinyasr" && tinyAsrOk
                              ? "TINYASR"
                              : sttModel === "zipformer" && streamingOk
                                ? "ZIPFORMER"
                                : sttModel === "auto" && streamingOk
                                  ? "HYBRID"
                                  : sttModel === "tiny.en" || sttModel === "base.en" || sttModel === "small.en"
                                    ? sttModel.toUpperCase()
                                    : (voiceStatus.stt_tier || "TINY.EN").toUpperCase();
                          return `STT: ${sttLabel} · TTS ${voiceStatus.tts_tier}`;
                        })()
                      : "Checking…"}
                  </span>
                </div>

                {onChangeTtsVoice && (
                  <label className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-[var(--text-secondary)]">TTS Voice</span>
                    <select
                      value={ttsVoice}
                      onChange={(e) => onChangeTtsVoice(e.target.value)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[#949cfe]/60"
                    >
                      {(voiceStatus?.voices ?? [
                        { id: "af_heart", label: "Heart (US Female)" },
                        { id: "af_bella", label: "Bella (US Female)" },
                        { id: "am_michael", label: "Michael (US Male)" },
                        { id: "am_adam", label: "Adam (US Male)" },
                        { id: "bf_emma", label: "Emma (UK Female)" },
                        { id: "bm_george", label: "George (UK Male)" },
                      ]).map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {onChangeSttModel && (() => {
                  const cachedList = voiceStatus?.cached_stt_tiers ?? voiceStatus?.stt?.cached_tiers;
                  const streamingAvailable = voiceStatus?.streaming_stt_available;
                  const tinyAsrAvailable = voiceStatus?.tinyasr_available;
                  const tierOpts: Array<{ id: string; label: string }> = [
                    { id: "tiny.en", label: "tiny.en (Fastest Whisper)" },
                    { id: "base.en", label: "base.en (Balanced)" },
                    { id: "small.en", label: "small.en (Best)" },
                  ];
                  return (
                    <label className="flex items-center justify-between gap-3 text-xs">
                      <span className="text-[var(--text-secondary)]">STT Tier</span>
                      <select
                        value={sttModel}
                        onChange={(e) => onChangeSttModel(e.target.value)}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[#949cfe]/60"
                      >
                        <option value="tinyasr" disabled={tinyAsrAvailable === false}>
                          TinyASR (Instant Offline · 32 MB){tinyAsrAvailable === false ? " (unavailable)" : ""}
                        </option>
                        {tierOpts.map((opt) => {
                          const isCached = !cachedList || cachedList.includes(opt.id);
                          return (
                            <option key={opt.id} value={opt.id} disabled={!isCached}>
                              {opt.label}{isCached ? "" : " (not downloaded)"}
                            </option>
                          );
                        })}
                        <option value="auto">
                          {streamingAvailable
                            ? "auto (Hybrid Zipformer + base.en)"
                            : "Auto (Memory-Aware)"}
                        </option>
                        <option value="zipformer" disabled={streamingAvailable === false}>
                          zipformer (Instant Live){streamingAvailable === false ? " (unavailable)" : ""}
                        </option>
                      </select>
                    </label>
                  );
                })()}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[var(--text-secondary)]">Microphone</span>
                    <button
                      type="button"
                      disabled={micRefreshing}
                      onClick={() => void refreshMicDevices(true)}
                      className="cursor-pointer rounded-md border border-[var(--border-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/60 hover:text-[var(--text-primary)] disabled:opacity-45"
                    >
                      {micRefreshing ? "Checking…" : "Refresh / Allow Mic"}
                    </button>
                  </div>
                  <select
                    value={micDeviceId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setMicDeviceId(val);
                      try {
                        window.localStorage.setItem("litgraph_stt_device_id", val);
                      } catch {
                        /* ignore */
                      }
                    }}
                    className="w-full truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[#949cfe]/60"
                  >
                    <option value="default">Default Microphone</option>
                    {micDevices.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Microphone ${i + 1}`}
                      </option>
                    ))}
                  </select>
                </div>

                {onToggleAutoRead && (
                  <label className="flex cursor-pointer items-center justify-between text-xs text-[var(--text-secondary)]">
                    <span>Auto-read replies</span>
                    <input
                      type="checkbox"
                      checked={autoReadReplies}
                      onChange={onToggleAutoRead}
                      className="accent-[#4949fe]"
                    />
                  </label>
                )}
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
                    max={28000}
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

              {/* Export Workspace */}
              {(onExportMatrix || onExportBibtex) && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                  <div className="mb-2 flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                    <span className="flex items-center gap-2">
                      <Download className="h-3.5 w-3.5 text-[#949cfe]" />
                      Export Workspace
                    </span>
                    <span>{corpusCount} paper{corpusCount === 1 ? "" : "s"}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {onExportMatrix && (
                      <>
                        <button
                          type="button"
                          disabled={corpusCount === 0}
                          onClick={() => onExportMatrix("markdown")}
                          className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-1.5 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/55 hover:text-[var(--text-primary)] disabled:opacity-40"
                        >
                          <Download className="h-3 w-3" /> .md
                        </button>
                        <button
                          type="button"
                          disabled={corpusCount === 0}
                          onClick={() => onExportMatrix("csv")}
                          className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-1.5 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/55 hover:text-[var(--text-primary)] disabled:opacity-40"
                        >
                          <Download className="h-3 w-3" /> .csv
                        </button>
                      </>
                    )}
                    {onExportBibtex && (
                      <button
                        type="button"
                        disabled={corpusCount === 0}
                        onClick={onExportBibtex}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-1.5 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/55 hover:text-[var(--text-primary)] disabled:opacity-40"
                      >
                        <Download className="h-3 w-3" /> .bib
                      </button>
                    )}
                  </div>
                </div>
              )}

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
