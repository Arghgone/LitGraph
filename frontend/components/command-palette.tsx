"use client";

import React, { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Download,
  FileText,
  Flame,
  FolderKanban,
  Network,
  PanelLeft,
  PanelRight,
  Power,
  RotateCcw,
  Search,
  Terminal,
} from "lucide-react";
import type { CorpusItem, WorkspaceInfo } from "@/lib/api";

interface CommandAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  workspaces: WorkspaceInfo[];
  activeWorkspace: string;
  corpus: CorpusItem[];
  deepScientific: boolean;
  llmOnline: boolean;
  onSwitchWorkspace: (id: string) => void;
  onCreateWorkspace: (name: string) => void;
  onExportMatrix: (fmt: "markdown" | "csv") => void;
  onExportBibtex: () => void;
  onToggleLeftRail: () => void;
  onToggleRightReader: () => void;
  onToggleGraphView: () => void;
  onToggleDeepScientific: () => void;
  onToggleDrawer: () => void;
  onReplayBoot: () => void;
  onToggleLlm: () => void;
  onOpenPaper: (paperId: string) => void;
}

export function CommandPalette({
  open,
  onClose,
  workspaces,
  activeWorkspace,
  corpus,
  deepScientific,
  llmOnline,
  onSwitchWorkspace,
  onExportMatrix,
  onExportBibtex,
  onToggleLeftRail,
  onToggleRightReader,
  onToggleGraphView,
  onToggleDeepScientific,
  onToggleDrawer,
  onReplayBoot,
  onToggleLlm,
  onOpenPaper,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);

  const actions = useMemo<CommandAction[]>(() => {
    const list: CommandAction[] = [
      {
        id: "export-md",
        group: "Exports",
        label: "Download Comparison Matrix (.md)",
        icon: <Download className="h-3.5 w-3.5 text-cyan-400" />,
        run: () => onExportMatrix("markdown"),
      },
      {
        id: "export-csv",
        group: "Exports",
        label: "Download Comparison Matrix (.csv)",
        icon: <Download className="h-3.5 w-3.5 text-cyan-400" />,
        run: () => onExportMatrix("csv"),
      },
      {
        id: "export-bib",
        group: "Exports",
        label: "Download BibTeX References (.bib)",
        icon: <Download className="h-3.5 w-3.5 text-orange-400" />,
        run: onExportBibtex,
      },
      {
        id: "toggle-graph",
        group: "Layout",
        label: "Toggle Knowledge Graph View",
        icon: <Network className="h-3.5 w-3.5" />,
        run: onToggleGraphView,
      },
      {
        id: "toggle-left",
        group: "Layout",
        label: "Toggle Corpus Sidebar",
        icon: <PanelLeft className="h-3.5 w-3.5" />,
        run: onToggleLeftRail,
      },
      {
        id: "toggle-right",
        group: "Layout",
        label: "Toggle PDF Reader Pane",
        icon: <PanelRight className="h-3.5 w-3.5" />,
        run: onToggleRightReader,
      },
      {
        id: "toggle-sci",
        group: "Engine",
        label: deepScientific ? "Disable Formula Hybrid Mode" : "Enable Formula Hybrid Mode",
        icon: <Flame className="h-3.5 w-3.5 text-orange-400" />,
        run: onToggleDeepScientific,
      },
      {
        id: "toggle-llm",
        group: "Engine",
        label: llmOnline ? "Stop Local LLM" : "Start Local LLM",
        icon: <Power className="h-3.5 w-3.5" />,
        run: onToggleLlm,
      },
      {
        id: "drawer",
        group: "Engineering",
        label: "Toggle Engineering Inspector",
        hint: "Ctrl+Shift+D",
        icon: <Terminal className="h-3.5 w-3.5" />,
        run: onToggleDrawer,
      },
      {
        id: "replay-boot",
        group: "Engineering",
        label: "Replay Onyx Launch Preloader",
        icon: <RotateCcw className="h-3.5 w-3.5" />,
        run: onReplayBoot,
      },
    ];

    workspaces.forEach((ws) => {
      list.push({
        id: `ws-${ws.id}`,
        group: "Workspaces",
        label: `Switch to "${ws.name}"`,
        hint: ws.id === activeWorkspace ? "Active" : `${ws.paper_count} papers`,
        icon: <FolderKanban className="h-3.5 w-3.5 text-pink-400" />,
        run: () => onSwitchWorkspace(ws.id),
      });
    });

    corpus.forEach((p) => {
      list.push({
        id: `paper-${p.paper_id}`,
        group: "Corpus",
        label: p.paper_id,
        hint: `${p.chunks} chunks`,
        icon: <FileText className="h-3.5 w-3.5 text-cyan-400" />,
        run: () => onOpenPaper(p.paper_id),
      });
    });

    return list;
  }, [
    workspaces,
    activeWorkspace,
    corpus,
    deepScientific,
    llmOnline,
    onExportMatrix,
    onExportBibtex,
    onToggleGraphView,
    onToggleLeftRail,
    onToggleRightReader,
    onToggleDeepScientific,
    onToggleLlm,
    onToggleDrawer,
    onReplayBoot,
    onSwitchWorkspace,
    onOpenPaper,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) => a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    setSelected(0);
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelected((s) => (filtered.length ? (s + 1) % filtered.length : 0));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelected((s) => (filtered.length ? (s - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === "Enter" && filtered[selected]) {
        e.preventDefault();
        filtered[selected].run();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, filtered, selected, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 z-[120] flex items-start justify-center bg-black/60 pt-[14vh] backdrop-blur-sm"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -8 }}
            transition={{ type: "spring", stiffness: 420, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-2xl"
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
              <Search className="h-4 w-4 text-[var(--text-muted)]" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Type a command, workspace, or paper…"
                className="flex-1 bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
              />
              <kbd className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                ESC
              </kbd>
            </div>

            <div className="max-h-[360px] overflow-y-auto p-1.5">
              {filtered.length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--text-muted)]">
                  No matching commands
                </div>
              ) : (
                filtered.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setSelected(idx)}
                    onClick={() => {
                      item.run();
                      onClose();
                    }}
                    className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs transition-colors cursor-pointer ${
                      idx === selected
                        ? "bg-[var(--bg-subtle)] text-[var(--text-primary)] ring-1 ring-orange-500/35"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      {item.icon}
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                      {item.hint ?? item.group}
                    </span>
                  </button>
                ))
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}