"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Activity,
  Download,
  FileText,
  FlaskConical,
  FolderPlus,
  Layers,
  Network,
  PanelLeft,
  PanelRight,
  Power,
  RotateCcw,
  Search,
} from "lucide-react";
import type { CorpusItem, WorkspaceInfo } from "@/lib/api";

export interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  workspaces: WorkspaceInfo[];
  activeWorkspace: string;
  corpus: CorpusItem[];
  llmOnline: boolean;
  deepScientific: boolean;
  onSwitchWorkspace: (id: string) => void | Promise<void>;
  onCreateWorkspace: (name: string) => void | Promise<void>;
  onExportMatrix: (fmt: "markdown" | "csv") => void | Promise<void>;
  onExportBibtex: () => void | Promise<void>;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onToggleGraphView: () => void;
  onToggleDeepScientific: () => void;
  onToggleEngineering: () => void;
  onReplayBoot: () => void;
  onToggleLlm: () => void | Promise<void>;
  onOpenPaper: (paperId: string) => void;
}

export function CommandPalette({
  open,
  onClose,
  workspaces,
  activeWorkspace,
  corpus,
  llmOnline,
  deepScientific,
  onSwitchWorkspace,
  onCreateWorkspace,
  onExportMatrix,
  onExportBibtex,
  onToggleLeft,
  onToggleRight,
  onToggleGraphView,
  onToggleDeepScientific,
  onToggleEngineering,
  onReplayBoot,
  onToggleLlm,
  onOpenPaper,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [creatingWs, setCreatingWs] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelected(0);
      setCreatingWs(false);
      setNewWsName("");
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = [];

    for (const ws of workspaces) {
      list.push({
        id: `ws-${ws.id}`,
        group: "Workspaces",
        label: `Switch to ${ws.name}`,
        hint: ws.id === activeWorkspace ? "active" : `${ws.paper_count} docs`,
        icon: <Layers className="h-3.5 w-3.5 text-cyan-300" />,
        run: () => {
          void onSwitchWorkspace(ws.id);
          onClose();
        },
      });
    }
    list.push({
      id: "ws-create",
      group: "Workspaces",
      label: "Create new workspace...",
      hint: "isolated store",
      icon: <FolderPlus className="h-3.5 w-3.5 text-indigo-300" />,
      run: () => setCreatingWs(true),
    });

    list.push(
      {
        id: "exp-md",
        group: "Exports",
        label: "Download Comparison Matrix (.md)",
        hint: "Markdown",
        icon: <Download className="h-3.5 w-3.5 text-cyan-300" />,
        run: () => {
          void onExportMatrix("markdown");
          onClose();
        },
      },
      {
        id: "exp-csv",
        group: "Exports",
        label: "Download Comparison Matrix (.csv)",
        hint: "CSV",
        icon: <Download className="h-3.5 w-3.5 text-cyan-300" />,
        run: () => {
          void onExportMatrix("csv");
          onClose();
        },
      },
      {
        id: "exp-bib",
        group: "Exports",
        label: "Download BibTeX (.bib)",
        hint: "citations",
        icon: <Download className="h-3.5 w-3.5 text-indigo-300" />,
        run: () => {
          void onExportBibtex();
          onClose();
        },
      }
    );

    list.push(
      {
        id: "lay-left",
        group: "Workspace Layout",
        label: "Toggle Left Corpus Rail",
        icon: <PanelLeft className="h-3.5 w-3.5 text-zinc-300" />,
        run: () => {
          onToggleLeft();
          onClose();
        },
      },
      {
        id: "lay-right",
        group: "Workspace Layout",
        label: "Toggle Right PDF Reader",
        icon: <PanelRight className="h-3.5 w-3.5 text-zinc-300" />,
        run: () => {
          onToggleRight();
          onClose();
        },
      },
      {
        id: "lay-graph",
        group: "Workspace Layout",
        label: "Toggle Full-Screen Knowledge Graph",
        icon: <Network className="h-3.5 w-3.5 text-cyan-300" />,
        run: () => {
          onToggleGraphView();
          onClose();
        },
      },
      {
        id: "lay-sci",
        group: "Workspace Layout",
        label: deepScientific ? "Disable Deep Scientific Mode" : "Enable Deep Scientific Mode",
        hint: "formula + full hybrid",
        icon: <FlaskConical className="h-3.5 w-3.5 text-amber-300" />,
        run: () => {
          onToggleDeepScientific();
          onClose();
        },
      }
    );

    list.push(
      {
        id: "eng-drawer",
        group: "Engineering",
        label: "Toggle Engineering Inspector",
        hint: "Ctrl+Shift+D",
        icon: <Activity className="h-3.5 w-3.5 text-cyan-300" />,
        run: () => {
          onToggleEngineering();
          onClose();
        },
      },
      {
        id: "eng-boot",
        group: "Engineering",
        label: "Replay Optical Aperture Boot",
        icon: <RotateCcw className="h-3.5 w-3.5 text-indigo-300" />,
        run: () => {
          onClose();
          onReplayBoot();
        },
      },
      {
        id: "eng-llm",
        group: "Engineering",
        label: llmOnline ? "Stop Local LLM (free VRAM)" : "Start Local LLM",
        hint: llmOnline ? "online" : "sleeping",
        icon: <Power className="h-3.5 w-3.5 text-zinc-300" />,
        run: () => {
          void onToggleLlm();
          onClose();
        },
      }
    );

    for (const item of corpus) {
      list.push({
        id: `doc-${item.paper_id}`,
        group: "Corpus Jump",
        label: item.title || item.paper_id,
        hint: item.paper_id,
        icon: <FileText className="h-3.5 w-3.5 text-zinc-400" />,
        run: () => {
          onOpenPaper(item.paper_id);
          onClose();
        },
      });
    }

    return list;
  }, [
    workspaces,
    activeWorkspace,
    corpus,
    llmOnline,
    deepScientific,
    onSwitchWorkspace,
    onExportMatrix,
    onExportBibtex,
    onToggleLeft,
    onToggleRight,
    onToggleGraphView,
    onToggleDeepScientific,
    onToggleEngineering,
    onReplayBoot,
    onToggleLlm,
    onOpenPaper,
    onClose,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter((a) =>
      `${a.group} ${a.label} ${a.hint ?? ""}`.toLowerCase().includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    if (selected >= filtered.length) setSelected(0);
  }, [filtered.length, selected]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (creatingWs) return;
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => (filtered.length ? (s + 1) % filtered.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => (filtered.length ? (s - 1 + filtered.length) % filtered.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filtered[selected];
      if (target) void target.run();
    }
  };

  const groups = useMemo(() => {
    const map = new Map<string, PaletteAction[]>();
    for (const a of filtered) {
      const arr = map.get(a.group) ?? [];
      arr.push(a);
      map.set(a.group, arr);
    }
    return Array.from(map.entries());
  }, [filtered]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="cmd-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={onClose}
          className="fixed inset-0 z-[90] flex items-start justify-center bg-[#050609]/70 px-4 pt-[12vh]"
        >
          <motion.div
            key="cmd-panel"
            initial={{ opacity: 0, scale: 0.96, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -6 }}
            transition={{ type: "spring", stiffness: 420, damping: 32 }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleKeyDown}
            className="glass-surface w-full max-w-xl overflow-hidden rounded-2xl"
          >
            {creatingWs ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = newWsName.trim();
                  if (!name) return;
                  void onCreateWorkspace(name);
                  setCreatingWs(false);
                  onClose();
                }}
                className="flex flex-col gap-3 p-4"
              >
                <div className="text-xs font-medium text-zinc-200">Create New Workspace</div>
                <input
                  autoFocus
                  value={newWsName}
                  onChange={(e) => setNewWsName(e.target.value)}
                  placeholder="e.g. robotics-survey"
                  className="w-full rounded-lg border border-white/10 bg-black/40 px-3 py-2 text-sm text-white outline-none focus:border-cyan-400/50"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setCreatingWs(false)}
                    className="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/5"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-cyan-400/20 px-3 py-1.5 text-xs font-medium text-cyan-200 ring-1 ring-cyan-300/40 hover:bg-cyan-400/30"
                  >
                    Create &amp; Switch
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="flex items-center gap-2.5 border-b border-white/[0.08] px-4 py-3">
                  <Search className="h-4 w-4 text-zinc-400" />
                  <input
                    ref={inputRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Type a command, workspace, or paper name..."
                    className="w-full bg-transparent text-sm text-zinc-100 placeholder:text-zinc-500 outline-none"
                  />
                  <kbd className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                    ESC
                  </kbd>
                </div>

                <div className="max-h-[55vh] overflow-y-auto p-2">
                  {groups.length === 0 && (
                    <div className="py-8 text-center text-xs text-zinc-500">
                      No matching commands.
                    </div>
                  )}
                  {groups.map(([group, items]) => (
                    <div key={group} className="mb-2 last:mb-0">
                      <div className="px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                        {group}
                      </div>
                      {items.map((action) => {
                        const flatIdx = filtered.indexOf(action);
                        const isSel = flatIdx === selected;
                        return (
                          <button
                            key={action.id}
                            onMouseEnter={() => setSelected(flatIdx)}
                            onClick={() => void action.run()}
                            className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                              isSel
                                ? "bg-white/[0.08] text-white"
                                : "text-zinc-300 hover:bg-white/[0.05]"
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-2.5">
                              {action.icon}
                              <span className="truncate">{action.label}</span>
                            </span>
                            {action.hint && (
                              <span className="shrink-0 font-mono text-[10px] text-zinc-500">
                                {action.hint}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
