"use client";

import { useEffect, useState } from "react";

export interface MinimapItem {
  id: string;
  role: "user" | "assistant";
  excerpt: string;
}

interface ConversationMinimapProps {
  items: MinimapItem[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
}

export function ConversationMinimap({ items, scrollContainerRef }: ConversationMinimapProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [visibleIds, setVisibleIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root || items.length < 2) return;

    const updateVisible = () => {
      const rootRect = root.getBoundingClientRect();
      const next = new Set<string>();
      for (const item of items) {
        const el = root.querySelector<HTMLElement>(`[data-turn-id="${item.id}"]`);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom > rootRect.top + 16 && r.top < rootRect.bottom - 16) {
          next.add(item.id);
        }
      }
      setVisibleIds(next);
    };

    updateVisible();
    root.addEventListener("scroll", updateVisible, { passive: true });
    window.addEventListener("resize", updateVisible);
    return () => {
      root.removeEventListener("scroll", updateVisible);
      window.removeEventListener("resize", updateVisible);
    };
  }, [items, scrollContainerRef]);

  if (items.length < 2) return null;

  const jumpTo = (id: string) => {
    const root = scrollContainerRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(`[data-turn-id="${id}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  return (
    <div
      onMouseLeave={() => setHoveredIdx(null)}
      className="pointer-events-auto absolute left-2 top-1/2 z-20 hidden -translate-y-1/2 flex-col items-start gap-1.5 py-2 sm:flex"
      aria-label="Conversation minimap"
    >
      {items.map((item, idx) => {
        const inView = visibleIds.has(item.id);
        const dist = hoveredIdx === null ? 99 : Math.abs(idx - hoveredIdx);
        // Smooth fisheye horizontal width expansion
        const scaleX = dist === 0 ? 2.15 : dist === 1 ? 1.55 : dist === 2 ? 1.2 : 1;
        const baseColor = inView
          ? item.role === "user"
            ? "bg-cyan-300"
            : "bg-zinc-100"
          : "bg-zinc-600/70";

        return (
          <div key={item.id} className="relative flex items-center">
            <button
              type="button"
              onMouseEnter={() => setHoveredIdx(idx)}
              onClick={() => jumpTo(item.id)}
              style={{ transform: `scaleX(${scaleX})` }}
              className={`h-[3px] w-3.5 origin-left rounded-full transition-transform duration-150 ${baseColor}`}
              title={item.excerpt}
            />
            {hoveredIdx === idx && (
              <div className="glass-surface pointer-events-none absolute left-10 z-30 w-56 rounded-lg px-2.5 py-1.5 text-left text-[10px] text-zinc-200 shadow-xl">
                <span className="mr-1.5 font-mono text-[9px] uppercase text-cyan-300">
                  {item.role === "user" ? "You" : "LitGraph"}
                </span>
                <span className="line-clamp-1">{item.excerpt || "(empty turn)"}</span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
