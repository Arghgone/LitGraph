"use client";

import { useEffect, useState } from "react";
import { Activity, Check, Copy, Download, RefreshCw, Trash2, X } from "lucide-react";
import { clearLogs, getReport, runProbe } from "@/lib/api";

interface DiagnosticsModalProps {
  open: boolean;
  onClose: () => void;
}

export function DiagnosticsModal({ open, onClose }: DiagnosticsModalProps) {
  const [report, setReport] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadReport = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const text = await getReport();
      setReport(text);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Failed to load report.");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadReport();
    }
  }, [open]);

  if (!open) return null;

  const handleProbe = async () => {
    setBusy(true);
    setNotice("Running environment probe...");
    try {
      await runProbe();
      await loadReport();
      setNotice("Environment probe updated.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Probe failed.");
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setNotice("Clipboard write failed.");
    }
  };

  const handleDownload = () => {
    const blob = new Blob([report], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "litgraph_diagnostics.md";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleClear = async () => {
    setBusy(true);
    try {
      const res = await clearLogs();
      setNotice(`Cleared ${res.removed} log file(s).`);
      await loadReport();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Clear logs failed.");
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="flex h-[82vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#11151f]/95 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Activity className="h-4 w-4 text-cyan-400" />
            <h2 className="text-sm font-semibold tracking-tight text-white">Diagnostics &amp; Telemetry Report</h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/10 hover:text-white"
            aria-label="Close diagnostics"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-black/20 px-5 py-2.5">
          <button
            onClick={handleProbe}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500/20 px-3 py-1.5 text-xs font-medium text-indigo-300 ring-1 ring-indigo-400/30 transition hover:bg-indigo-500/30 disabled:opacity-50"
          >
            <Activity className="h-3.5 w-3.5" />
            Run Env Probe
          </button>
          <button
            onClick={loadReport}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            Refresh Report
          </button>
          <button
            onClick={handleCopy}
            disabled={!report}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10 disabled:opacity-50"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy Markdown"}
          </button>
          <button
            onClick={handleDownload}
            disabled={!report}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-200 ring-1 ring-white/10 transition hover:bg-white/10 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            Download .md
          </button>
          <button
            onClick={handleClear}
            disabled={busy}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 ring-1 ring-rose-400/25 transition hover:bg-rose-500/25 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear Logs
          </button>
        </div>

        {notice && (
          <div className="border-b border-white/10 bg-cyan-500/10 px-5 py-1.5 text-xs text-cyan-200">{notice}</div>
        )}

        <div className="flex-1 overflow-auto bg-[#090b10] p-5">
          <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-zinc-300">
            {report || (busy ? "Loading report..." : "No diagnostics report available yet.")}
          </pre>
        </div>
      </div>
    </div>
  );
}
