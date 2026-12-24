"use client";

import React, { useEffect, useState } from "react";
import type { HoveredCitation } from "@/lib/ui-types";

interface CitationTetherProps {
  hovered: HoveredCitation | null;
  onClear?: () => void;
}

interface TetherCoords {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  exactTarget: boolean;
}

export function CitationTether({ hovered, onClear }: CitationTetherProps) {
  const [coords, setCoords] = useState<TetherCoords | null>(null);

  useEffect(() => {
    if (!hovered) {
      setCoords(null);
      return;
    }

    const compute = () => {
      const exactEl = document.querySelector<HTMLElement>('[data-pdf-tether-target="active"]');
      const paneEl = document.querySelector<HTMLElement>("[data-pdf-pane-anchor]");
      const targetEl = exactEl ?? paneEl;
      if (!targetEl) {
        setCoords(null);
        return;
      }

      const tRect = targetEl.getBoundingClientRect();
      if (tRect.width === 0 && tRect.height === 0) {
        setCoords(null);
        return;
      }

      const x1 = hovered.rect.right + 4;
      const y1 = hovered.rect.top + hovered.rect.height * 0.5;
      const x2 = exactEl ? tRect.left : tRect.left + 2;
      const y2 = exactEl
        ? tRect.top + tRect.height * 0.5
        : Math.max(tRect.top + 80, Math.min(tRect.bottom - 80, y1));

      setCoords({ x1, y1, x2, y2, exactTarget: Boolean(exactEl) });
    };

    compute();
    const clear = () => onClear?.();
    window.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    return () => {
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
    };
  }, [hovered, onClear]);

  if (!coords) return null;

  const dx = Math.max(60, Math.abs(coords.x2 - coords.x1) * 0.48);
  const pathD = `M ${coords.x1} ${coords.y1} C ${coords.x1 + dx} ${coords.y1}, ${coords.x2 - dx} ${coords.y2}, ${coords.x2} ${coords.y2}`;

  return (
    <svg
      className="pointer-events-none fixed inset-0 z-50 h-screen w-screen overflow-visible"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="thermal-tether-grad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#4949fe" />
          <stop offset="48%" stopColor="#e11802" />
          <stop offset="82%" stopColor="#fe5f14" />
          <stop offset="100%" stopColor="#fffe71" />
        </linearGradient>
        <filter id="thermal-tether-glow" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="3.5" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* Ambient thermal glow */}
      <path
        d={pathD}
        fill="none"
        stroke="url(#thermal-tether-grad)"
        strokeWidth="4.5"
        strokeLinecap="round"
        opacity="0.28"
        filter="url(#thermal-tether-glow)"
      />

      {/* Specular core filament */}
      <path
        d={pathD}
        fill="none"
        stroke="url(#thermal-tether-grad)"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity="0.92"
      />

      {/* Traveling thermal photons */}
      {[0, 0.36, 0.72].map((begin, idx) => (
        <circle key={idx} r={idx === 0 ? 3.2 : 2.2} fill={idx === 0 ? "#fffdf5" : "#fffe71"}>
          <animateMotion
            dur="1.05s"
            begin={`${begin}s`}
            repeatCount="indefinite"
            path={pathD}
          />
        </circle>
      ))}

      {/* Start and target reticles */}
      <circle cx={coords.x1} cy={coords.y1} r="3" fill="#4949fe" />
      <circle
        cx={coords.x2}
        cy={coords.y2}
        r={coords.exactTarget ? 6 : 4.5}
        fill="none"
        stroke="#fffe71"
        strokeWidth="1.5"
        opacity="0.9"
      />
      <circle cx={coords.x2} cy={coords.y2} r="2.2" fill="#fffdf5" />
    </svg>
  );
}