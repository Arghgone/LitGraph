"use client";

import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { ChatMessage } from "@/lib/ui-types";

interface ConversationMinimapProps {
  messages: ChatMessage[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onSelectMessage: (id: string) => void;
}

export function ConversationMinimap({
  messages,
  scrollContainerRef,
  onSelectMessage,
}: ConversationMinimapProps) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [visibleIds, setVisibleIds] = useState<Set<string>>(new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverY, setHoverY] = useState<number>(0);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || messages.length < 2) return;

    const updateVisible = () => {
      const cRect = container.getBoundingClientRect();
      const next = new Set<string>();
      const nodes = container.querySelectorAll<HTMLElement>("[data-chat-msg-id]");
      nodes.forEach((node) => {
        const r = node.getBoundingClientRect();
        if (r.bottom > cRect.top + 32 && r.top < cRect.bottom - 32) {
          const id = node.dataset.chatMsgId;
          if (id) next.add(id);
        }
      });
      setVisibleIds(next);
    };

    updateVisible();
    container.addEventListener("scroll", updateVisible, { passive: true });
    window.addEventListener("resize", updateVisible);
    return () => {
      container.removeEventListener("scroll", updateVisible);
      window.removeEventListener("resize", updateVisible);
    };
  }, [messages.length, scrollContainerRef]);

  if (messages.length < 2) return null;

  const hoveredMsg = hoverIdx !== null ? messages[hoverIdx] : null;
  const previewText = hoveredMsg
    ? hoveredMsg.content.replace(/\s+/g, " ").trim().slice(0, 72) || "Streaming response…"
    : "";

  return (
    <div
      ref={railRef}
      onMouseLeave={() => setHoverIdx(null)}
      className="pointer-events-auto absolute left-3 top-1/2 z-30 hidden -translate-y-1/2 flex-col items-start gap-[6px] py-3 pl-1 pr-3 sm:flex"
      aria-label="Conversation minimap"
    >
      {messages.map((m, i) => {
        const isVisible = visibleIds.has(m.id);
        const isUser = m.role === "user";
        const dist = hoverIdx === null ? 99 : Math.abs(hoverIdx - i);
        // Smooth Gaussian fisheye expansion
        const boost = hoverIdx === null ? 0 : Math.exp(-(dist * dist) / 2.2);
        const baseW = isUser ? 12 : 9;
        const width = Math.round(baseW + boost * 16);

        return (
          <button
            key={m.id}
            type="button"
            onMouseEnter={(e) => {
              setHoverIdx(i);
              const railTop = railRef.current?.getBoundingClientRect().top ?? 0;
              const r = e.currentTarget.getBoundingClientRect();
              setHoverY(r.top - railTop + r.height / 2);
            }}
            onClick={() => onSelectMessage(m.id)}
            className="group flex h-2.5 items-center py-1 text-left focus:outline-none cursor-pointer"
            aria-label={`Jump to ${isUser ? "prompt" : "response"} ${i + 1}`}
          >
            <span
              style={{ width }}
              className={`block h-[2px] rounded-full transition-[width,background-color,opacity] duration-150 ease-out ${
                hoverIdx === i
                  ? "bg-gradient-to-r from-cyan-400 via-pink-500 to-orange-400 opacity-100"
                  : isVisible
                    ? "bg-[var(--text-primary)] opacity-85"
                    : "bg-[var(--text-muted)] opacity-35 group-hover:opacity-75"
              }`}
            />
          </button>
        );
      })}

      <AnimatePresence>
        {hoveredMsg && (
          <motion.div
            key={hoveredMsg.id}
            initial={{ opacity: 0, x: -6, scale: 0.96 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: -4, scale: 0.96 }}
            transition={{ duration: 0.14, ease: "easeOut" }}
            style={{ top: hoverY }}
            className="pointer-events-none absolute left-10 -translate-y-1/2 whitespace-nowrap rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 px-2.5 py-1.5 shadow-xl backdrop-blur-md"
          >
            <div className="flex items-center gap-2">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  hoveredMsg.role === "user"
                    ? "bg-orange-400"
                    : "bg-cyan-400"
                }`}
              />
              <span className="max-w-[240px] truncate text-[11px] font-medium text-[var(--text-primary)]">
                {previewText}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}