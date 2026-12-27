"use client";

import React, { useEffect } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Keyboard, X } from "lucide-react";

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const GROUPS = [
  {
    title: "Navigation",
    items: [
      { keys: ["Ctrl", "K"], desc: "Open command palette" },
      { keys: ["Ctrl", "Shift", "D"], desc: "Toggle engineering inspector" },
      { keys: ["?"], desc: "Toggle keyboard shortcuts" },
      { keys: ["Esc"], desc: "Exit expanded view or close modal" },
    ],
  },
  {
    title: "Chat & Voice",
    items: [
      { keys: ["/"], desc: "Focus chat composer" },
      { keys: ["@"], desc: "Paper-scope mention autocomplete" },
      { keys: ["Enter"], desc: "Send message (or stop dictation)" },
      { keys: ["Shift", "Enter"], desc: "Insert new line" },
      { keys: ["Alt", "H"], desc: "Toggle voice dictation (or Win+H)" },
      { keys: ["Enter", "Enter"], desc: "Stop dictation, then send query" },
    ],
  },
  {
    title: "PDF Reader",
    items: [
      { keys: ["Ctrl", "F"], desc: "Find text inside active PDF" },
      { keys: ["←", "→"], desc: "Turn page / spread" },
      { keys: ["Alt"], desc: "Hold for PDF text selection" },
      { keys: ["Wheel"], desc: "Zoom at cursor position" },
    ],
  },
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[96] flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-[#050410]/65 backdrop-blur-sm"
          />

          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
            initial={{ opacity: 0, y: 12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.97 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="relative z-10 w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/98 shadow-2xl backdrop-blur-xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
              <div className="flex items-center gap-2.5">
                <Keyboard className="h-4 w-4 text-[#949cfe]" />
                <h2 className="font-serif text-lg font-normal tracking-[-0.015em] text-[var(--text-primary)]">
                  Keyboard Shortcuts
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Close shortcuts"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-[72vh] space-y-5 overflow-y-auto px-5 py-4">
              {GROUPS.map((group) => (
                <div key={group.title}>
                  <div className="mb-2 font-mono text-[10.5px] uppercase tracking-wider text-[var(--text-muted)]">
                    {group.title}
                  </div>
                  <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/60">
                    {group.items.map((item) => (
                      <div
                        key={item.desc}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                      >
                        <span className="text-[var(--text-secondary)]">{item.desc}</span>
                        <span className="flex shrink-0 items-center gap-1">
                          {item.keys.map((k) => (
                            <kbd
                              key={k}
                              className="rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)] shadow-sm"
                            >
                              {k}
                            </kbd>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

export default ShortcutsModal;
