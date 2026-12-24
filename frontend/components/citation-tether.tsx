"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

export interface HoveredCitationState {
  paperId: string;
  page: number;
  rect: DOMRect;
}

interface CitationTetherProps {
  hoveredCitation: HoveredCitationState | null;
  onClear: () => void;
}

export function CitationTether({ hoveredCitation, onClear }: CitationTetherProps) {
  const [target, setTarget] = useState<{ x: number; y: number; exact: boolean } | null>(null);

  useEffect(() => {
    if (!hoveredCitation) {
      setTarget(null);
      return;
    }

    const computeTarget = () => {
      const exactEl = document.querySelector<HTMLElement>('[data-pdf-tether-target="active"]');
      if (exactEl) {
        const r = exactEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          setTarget({ x: r.left, y: r.top + r.height / 2, exact: true });
          return;
        }
      }
      const paneEl = document.querySelector<HTMLElement>("[data-pdf-pane-anchor]");
      if (paneEl) {
        const r = paneEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          setTarget({ x: r.left + 2, y: r.top + Math.min(r.height * 0.35, 220), exact: false });
          return;
        }
      }
      setTarget(null);
    };

    computeTarget();

    const handleClear = () => onClear();
    window.addEventListener("resize", handleClear);
    window.addEventListener("scroll", handleClear, true);
    return () => {
      window.removeEventListener("resize", handleClear);
      window.removeEventListener("scroll", handleClear, true);
    };
  }, [hoveredCitation, onClear]);

  const show = Boolean(hoveredCitation && target);

  let d = "";
  let sx = 0;
  let sy = 0;
  let tx = 0;
  let ty = 0;
  if (hoveredCitation && target) {
    sx = hoveredCitation.rect.right;
    sy = hoveredCitation.rect.top + hoveredCitation.rect.height / 2;
    tx = target.x;
    ty = target.y;
    const dx = Math.max(60, Math.abs(tx - sx) * 0.48);
    d = `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
  }

  return (
    <AnimatePresence>
      {show && (
        <motion.svg
          key="citation-tether-svg"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          className="pointer-events-none fixed inset-0 z-50 h-screen w-screen overflow-visible"
        >
          <defs>
            <linearGradient id="lg-tether-grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#22d3ee" stopOpacity="0.95" />
              <stop offset="38%" stopColor="#db2777" stopOpacity="0.95" />
              <stop offset="72%" stopColor="#f97316" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#fef08a" stopOpacity="1" />
            </linearGradient>
            <filter id="lg-tether-glow" x="-20%" y="-20%" width="140%" height="140%">
              <feGaussianBlur stdDeviation="3.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Soft glow stroke */}
          <path
            d={d}
            fill="none"
            stroke="url(#lg-tether-grad)"
            strokeOpacity="0.4"
            strokeWidth="5"
            filter="url(#lg-tether-glow)"
          />

          {/* Crisp specular core drawn via stroke-dashoffset */}
          <motion.path
            d={d}
            fill="none"
            stroke="url(#lg-tether-grad)"
            strokeWidth="1.6"
            strokeLinecap="round"
            initial={{ pathLength: 0 }}
            animate={{ pathLength: 1 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
          />

          {/* 3 Luminous photon pulses traveling along the Bezier path */}
          {[0, 0.45, 0.9].map((begin, idx) => (
            <circle key={idx} r="2.6" fill="#e0f2fe" filter="url(#lg-tether-glow)">
              <animateMotion
                dur="1.35s"
                begin={`${begin}s`}
                repeatCount="indefinite"
                path={d}
              />
            </circle>
          ))}

          {/* Source & Target Anchor Rings */}
          <circle cx={sx} cy={sy} r="3.5" fill="#818cf8" fillOpacity="0.9" />
          <circle
            cx={tx}
            cy={ty}
            r={target?.exact ? 7 : 5}
            fill="none"
            stroke="#67e8f9"
            strokeWidth="1.6"
            filter="url(#lg-tether-glow)"
          />
          <circle cx={tx} cy={ty} r="2.5" fill="#ffffff" />
        </motion.svg>
      )}
    </AnimatePresence>
  );
}
