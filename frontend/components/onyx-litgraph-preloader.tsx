"use client";

import * as React from "react";
import { OrbLoader } from "@/components/ui/orb-loader";
import { soundFX } from "@/lib/sound";

export type PreloaderPhase = "load" | "unify" | "reveal" | "handoff" | "done";

export interface OnyxGlyph {
  d: string;
  stroke?: number;
  tag: string;
  label?: string;
}

export interface OnyxLitgraphPreloaderProps {
  progress?: number;
  forceOpen?: boolean;
  onComplete?: () => void;
  onPhaseChange?: (phase: PreloaderPhase) => void;
  minOrbitMs?: number;
  dissolveInPlace?: boolean;
  className?: string;
}

const LITGRAPH_GLYPHS: OnyxGlyph[] = [
  {
    d: "M24 14 H62 L76 28 V86 H24 Z M34 40 H66 M34 54 H52 M34 68 H66 M58 50 V70",
    stroke: 6.5,
    tag: "Layout AST",
    label: "PARSING PDF LAYOUTS & FORMULAS",
  },
  {
    d: "M50 24 L26 68 M50 24 L74 68 M26 68 L74 68 M50 16 A8 8 0 1 0 50.01 16 M26 60 A8 8 0 1 0 26.01 60 M74 60 A8 8 0 1 0 74.01 60",
    stroke: 6,
    tag: "Citation Graph",
    label: "MAPPING CROSS-PAPER CITATIONS",
  },
  {
    d: "M18 34 V18 H34 M66 18 H82 V34 M82 66 V82 H66 M34 82 H18 V66 M34 44 H66 V56 H34 Z",
    stroke: 6.5,
    tag: "Exact BBox",
    label: "PINNING PAGE BOUNDING BOXES",
  },
  {
    d: "M18 28 H82 M28 46 H72 M38 64 H62 M44 74 L50 80 L64 66",
    stroke: 6.5,
    tag: "Hybrid Rerank",
    label: "RERANKING TRI-INDEX EVIDENCE",
  },
  {
    d: "M50 13 L79 24 V47 C79 65 66 78 50 87 C34 78 21 65 21 47 V24 Z M35 50 L45 60 L66 39",
    stroke: 7,
    tag: "100% Local",
    label: "ZERO-CLOUD OFFLINE GPU ENGINE",
  },
];

const TILTS = [
  [16, -22, -10],
  [-12, 24, 8],
  [20, 14, -4],
  [-18, -16, 12],
  [10, 22, -14],
];

const DUST = [
  [20, 62, 2, 11, -2],
  [31, 36, 1.5, 14, -6],
  [44, 72, 2, 13, -4],
  [54, 28, 1.5, 16, -8],
  [63, 58, 2, 12, -5],
  [74, 42, 1.5, 15, -1],
  [79, 68, 2, 14, -9],
  [38, 52, 1, 11, -3],
];

const clamp01 = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x);
const ogpLit = (p: number, i: number, n: number) => clamp01(clamp01(p) * n - i);
const ogpCount = (p: number, n: number) => Math.min(n, Math.floor(clamp01(p) * n + 1e-9));

function ogpSlot(i: number, n: number) {
  const a = ((-90 + (360 / n) * i) * Math.PI) / 180;
  return {
    x: Math.round(Math.cos(a) * 1e4) / 1e4,
    y: Math.round(Math.sin(a) * 1e4) / 1e4,
  };
}

function ogpRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FACE = 384;

function mkCanvas(n: number) {
  const c = document.createElement("canvas");
  c.width = n;
  c.height = n;
  return c;
}

function mkCtx(c: HTMLCanvasElement) {
  const g = c.getContext("2d");
  if (!g) throw new Error("no 2d context");
  return g;
}

function roundRect(g: CanvasRenderingContext2D, n: number, r: number) {
  g.beginPath();
  g.moveTo(r, 0);
  g.arcTo(n, 0, n, n, r);
  g.arcTo(n, n, 0, n, r);
  g.arcTo(0, n, 0, 0, r);
  g.arcTo(0, 0, n, 0, r);
  g.closePath();
}

function sprinkle(
  g: CanvasRenderingContext2D,
  rnd: () => number,
  n: number,
  count: number,
  color: string,
  alpha: number
) {
  g.fillStyle = color;
  for (let k = 0; k < count; k++) {
    const x = rnd() * n;
    const y = rnd() * n;
    const b = rnd();
    const lit = 0.4 + 0.6 * (1 - (x + y) / (2 * n));
    g.globalAlpha = alpha * lit * (b * b * 0.9 + 0.04);
    const s = b > 0.99 ? 2.2 : b > 0.92 ? 1.5 : 1;
    g.fillRect(x, y, s, s);
  }
  g.globalAlpha = 1;
}

function glyphMask(glyph: OnyxGlyph) {
  const c = mkCanvas(FACE);
  const g = mkCtx(c);
  const k = (FACE * 0.64) / 100;
  g.setTransform(k, 0, 0, k, FACE * 0.18, FACE * 0.18);
  const path = new Path2D(glyph.d);
  g.fillStyle = "#fff";
  g.strokeStyle = "#fff";
  if (glyph.stroke) {
    g.lineWidth = glyph.stroke;
    g.lineCap = "round";
    g.lineJoin = "round";
    g.stroke(path);
  } else {
    g.fill(path, "evenodd");
  }
  return c;
}

function paintDebossedFace(glyph: OnyxGlyph, seed: number) {
  const rnd = ogpRng(seed);
  const n = FACE;
  const c = mkCanvas(n);
  const g = mkCtx(c);
  roundRect(g, n, n * 0.22);
  g.clip();

  const base = g.createLinearGradient(0, 0, n, n);
  base.addColorStop(0, "#27254a");
  base.addColorStop(0.62, "#0a091d");
  base.addColorStop(1, "#070616");
  g.fillStyle = base;
  g.fillRect(0, 0, n, n);

  const bloom = g.createRadialGradient(n * 0.26, n * 0.2, 0, n * 0.26, n * 0.2, n * 0.85);
  bloom.addColorStop(0, "rgba(148,156,254,0.22)");
  bloom.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = bloom;
  g.fillRect(0, 0, n, n);

  sprinkle(g, rnd, n, 6500, "#000", 0.48);
  sprinkle(g, rnd, n, 8000, "#f1f0ff", 0.82);

  const mask = glyphMask(glyph);
  const inv = mkCanvas(n);
  const ig = mkCtx(inv);
  ig.fillStyle = "#fff";
  ig.fillRect(0, 0, n, n);
  ig.globalCompositeOperation = "destination-out";
  ig.drawImage(mask, 0, 0);

  const well = mkCanvas(n);
  const w = mkCtx(well);
  w.drawImage(mask, 0, 0);
  w.globalCompositeOperation = "source-in";
  const floor = w.createLinearGradient(0, 0, n, n);
  floor.addColorStop(0, "#050410");
  floor.addColorStop(1, "#18163a");
  w.fillStyle = floor;
  w.fillRect(0, 0, n, n);
  w.globalCompositeOperation = "source-atop";
  w.shadowColor = "rgba(0,0,0,0.92)";
  w.shadowBlur = 8;
  w.shadowOffsetX = 6 + n * 3;
  w.shadowOffsetY = 8;
  w.drawImage(inv, -n * 3, 0);
  w.shadowColor = "rgba(148,156,254,0.3)";
  w.shadowBlur = 2;
  w.shadowOffsetX = -2 + n * 3;
  w.shadowOffsetY = -2;
  w.drawImage(inv, -n * 3, 0);
  w.shadowColor = "transparent";
  g.drawImage(well, 0, 0);

  const bevel = g.createLinearGradient(0, 0, n, n);
  bevel.addColorStop(0, "rgba(206,223,252,0.42)");
  bevel.addColorStop(0.5, "rgba(73,73,254,0.2)");
  bevel.addColorStop(1, "rgba(148,156,254,0.26)");
  g.lineWidth = n * 0.026;
  g.strokeStyle = bevel;
  roundRect(g, n, n * 0.22);
  g.stroke();
  return c;
}

function paintSparkle(seed: number, count: number) {
  const n = 220;
  const c = mkCanvas(n);
  const g = mkCtx(c);
  const rnd = ogpRng(seed);
  for (let k = 0; k < count; k++) {
    const x = rnd() * n;
    const y = rnd() * n;
    const b = rnd();
    const r = 0.35 + b * 0.7;
    const dot = g.createRadialGradient(x, y, 0, x, y, r * 2);
    dot.addColorStop(0, `rgba(241,240,255,${(0.5 + b * 0.45).toFixed(2)})`);
    dot.addColorStop(1, "rgba(241,240,255,0)");
    g.fillStyle = dot;
    g.fillRect(x - r * 3, y - r * 3, r * 6, r * 6);
  }
  return c;
}

const toUrl = (c: HTMLCanvasElement) => `url("${c.toDataURL("image/webp", 0.9)}")`;

const OGP_CSS = `
.ogp-fixed {
  position: fixed;
  inset: 0;
  z-index: 9999;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  cursor: pointer;
  user-select: none;
  --ogp-t: calc(var(--ogp-u) * 0.145);
  --ogp-r: calc(var(--ogp-u) * 0.215);
}
.ogp-fixed *, .ogp-fixed *::before, .ogp-fixed *::after { box-sizing: border-box; }

.ogp-backdrop {
  position: absolute;
  inset: 0;
  background-color: #050410;
  background-image:
    radial-gradient(52% 62% at 22% 48%, rgba(60, 54, 190, 0.22), rgba(60, 54, 190, 0) 70%),
    radial-gradient(44% 52% at 96% 96%, rgba(120, 88, 220, 0.12), rgba(120, 88, 220, 0) 70%);
  transition: opacity 720ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ogp-fixed[data-phase="handoff"] .ogp-backdrop,
.ogp-fixed[data-phase="handoff"] .ogp-title,
.ogp-fixed[data-phase="handoff"] .ogp-skip-hint,
.ogp-fixed[data-phase="handoff"] .ogp-dust {
  opacity: 0;
  pointer-events: none;
}

.ogp-spot {
  position: absolute;
  inset: -20%;
  pointer-events: none;
  background: radial-gradient(
    closest-side at calc(50% + var(--ogp-mx) * 5%) calc(48% + var(--ogp-my) * 5%),
    rgba(73, 73, 254, 0.15),
    rgba(148, 156, 254, 0.04) 48%,
    transparent 100%
  );
}

.ogp-dust {
  position: absolute;
  inset: 0;
  pointer-events: none;
  transition: opacity 420ms ease;
}
.ogp-mote {
  position: absolute;
  border-radius: 50%;
  background: #cedffc;
  box-shadow: 0 0 6px rgba(148, 156, 254, 0.55);
  opacity: 0;
  animation: ogp-drift linear infinite;
}

/* Living OrbLoader stays anchored and glides seamlessly onto workbench orb */
.ogp-unified-orb {
  position: fixed;
  left: 50%;
  top: 48%;
  z-index: 6;
  pointer-events: none;
  transform: translate(calc(-50% + var(--orb-dx)), calc(-50% + var(--orb-dy))) scale(var(--orb-scale));
  opacity: var(--orb-opacity);
  transition:
    transform 860ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 220ms cubic-bezier(0.22, 1, 0.36, 1);
}

.ogp-cam {
  position: absolute;
  inset: 0;
  z-index: 4;
  perspective: calc(var(--ogp-u) * 2.2);
  perspective-origin: 50% 48%;
}
.ogp-rig {
  position: absolute;
  left: 50%;
  top: 48%;
  width: 0;
  height: 0;
  transform-style: preserve-3d;
  transform: rotateX(calc(var(--ogp-my) * -9deg)) rotateY(calc(var(--ogp-mx) * 12deg));
}
.ogp-ring {
  position: absolute;
  transform-style: preserve-3d;
  animation: ogp-spin 24s linear infinite;
}
.ogp-slot {
  position: absolute;
  left: calc(var(--ogp-t) * -0.5);
  top: calc(var(--ogp-t) * -0.5);
  width: var(--ogp-t);
  height: var(--ogp-t);
  transform-style: preserve-3d;
  transform: translate3d(calc(var(--x) * var(--ogp-r)), calc(var(--y) * var(--ogp-r)), 0);
  transition:
    transform 1040ms cubic-bezier(0.45, 0, 0.15, 1),
    opacity 720ms ease 140ms,
    filter 760ms ease 100ms;
  transition-delay: calc(var(--i) * 55ms);
}

/* Unhurried, fluid spiral directly into the swelling OrbLoader */
.ogp-fixed[data-phase="unify"] .ogp-slot,
.ogp-fixed[data-phase="reveal"] .ogp-slot,
.ogp-fixed[data-phase="handoff"] .ogp-slot {
  transform: translate3d(0, 0, 0) rotateZ(195deg) scale(0.14);
  opacity: 0;
  filter: blur(12px);
}

.ogp-counter, .ogp-bob, .ogp-tile {
  position: absolute;
  inset: 0;
  transform-style: preserve-3d;
}
.ogp-counter { animation: ogp-spin 24s linear infinite reverse; }
.ogp-bob { animation: ogp-bob 4.5s ease-in-out infinite alternate; }
.ogp-tile { transform: rotateX(var(--rx)) rotateY(var(--ry)) rotateZ(var(--rz)); }
.ogp-layer, .ogp-face { position: absolute; inset: 0; border-radius: 22%; }
.ogp-layer {
  transform: translateZ(calc(var(--ogp-t) * 0.12 * var(--k) * -1));
  background: linear-gradient(215deg, #272546 0%, #09081a 46%, #14122e 70%, #949cfe 100%);
}
.ogp-face {
  overflow: hidden;
  background-color: #09081a;
  background-size: 100% 100%;
  filter: brightness(calc(0.42 + var(--ogp-lit) * 0.62));
  box-shadow: inset 0 0 0 1px rgba(190, 185, 255, 0.1);
}
.ogp-glit {
  position: absolute;
  inset: 0;
  pointer-events: none;
  mix-blend-mode: screen;
  background-size: 55% 55%;
  background-repeat: repeat;
}
.ogp-glit-a {
  background-image: var(--ogp-glit-a);
  opacity: calc(0.12 + (0.5 + var(--ogp-mx) * 0.5) * (0.35 + var(--ogp-lit) * 0.52));
}
.ogp-glit-b {
  background-image: var(--ogp-glit-b);
  opacity: calc(0.12 + (0.5 - var(--ogp-mx) * 0.5) * (0.35 + var(--ogp-lit) * 0.52));
}
.ogp-sheen {
  position: absolute;
  inset: 0;
  pointer-events: none;
  mix-blend-mode: screen;
  background: radial-gradient(
    circle at calc(30% - var(--ogp-mx) * 28%) calc(24% - var(--ogp-my) * 28%),
    rgba(255, 255, 255, 0.22),
    rgba(148, 156, 254, 0.08) 40%,
    transparent 65%
  );
  opacity: calc(0.38 + var(--ogp-lit) * 0.52);
}
.ogp-sweep {
  position: absolute;
  inset: -40%;
  pointer-events: none;
  mix-blend-mode: screen;
  background: linear-gradient(115deg, transparent 42%, rgba(255, 255, 255, 0.3) 50%, transparent 58%);
  transform: translateX(-70%);
  opacity: 0;
}
.ogp-tile[data-lit="1"] .ogp-sweep {
  animation: ogp-sweep 640ms cubic-bezier(0.3, 0, 0.2, 1) forwards;
}

.ogp-slot .ogp-leaf {
  animation: ogp-rack 0.9s cubic-bezier(0.2, 0.7, 0.2, 1) backwards;
  animation-delay: calc(80ms + var(--i) * 115ms);
}

.ogp-orbit-feature {
  position: absolute;
  left: 0;
  right: 0;
  top: max(28px, calc(48% - var(--ogp-r) - var(--ogp-t) * 0.55 - 38px));
  z-index: 6;
  text-align: center;
  pointer-events: none;
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 11px;
  letter-spacing: 0.34em;
  text-transform: uppercase;
  color: rgba(222, 220, 255, 0.68);
  transition: opacity 320ms ease;
}
.ogp-tile-tag {
  position: absolute;
  left: 50%;
  top: calc(100% + 10px);
  transform: translateX(-50%);
  white-space: nowrap;
  pointer-events: none;
  padding: 2px 7px;
  border-radius: 9999px;
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 9.5px;
  letter-spacing: 0.08em;
  color: rgba(232, 230, 255, 0.92);
  background: rgba(11, 10, 27, 0.78);
  border: 1px solid rgba(170, 160, 255, 0.22);
  backdrop-filter: blur(6px);
  opacity: calc(0.32 + var(--ogp-lit) * 0.68);
  box-shadow: 0 0 calc(var(--ogp-lit) * 14px) rgba(148, 156, 254, calc(var(--ogp-lit) * 0.35));
  transition: opacity 320ms ease, box-shadow 320ms ease;
  animation: ogp-rack 0.9s cubic-bezier(0.2, 0.7, 0.2, 1) backwards;
  animation-delay: calc(80ms + var(--i) * 115ms);
}
.ogp-fixed[data-phase="unify"] .ogp-tile-tag,
.ogp-fixed[data-phase="reveal"] .ogp-tile-tag,
.ogp-fixed[data-phase="handoff"] .ogp-tile-tag { opacity: 0; }
.ogp-fixed[data-phase="unify"] .ogp-orbit-feature,
.ogp-fixed[data-phase="reveal"] .ogp-orbit-feature,
.ogp-fixed[data-phase="handoff"] .ogp-orbit-feature { opacity: 0; }

.ogp-title {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(48% + 92px);
  z-index: 6;
  text-align: center;
  pointer-events: none;
  transition: opacity 360ms ease;
}
.ogp-word {
  display: inline-block;
  margin: 0;
  font-size: max(22px, calc(var(--ogp-u) * 0.048));
  font-weight: 600;
  letter-spacing: 0.44em;
  text-indent: 0.44em;
  line-height: 1;
  text-transform: uppercase;
  white-space: nowrap;
}
.ogp-letter {
  display: inline-block;
  color: transparent;
  background: linear-gradient(180deg, #ffffff 10%, #cedffc 60%, #949cfe 100%);
  -webkit-background-clip: text;
  background-clip: text;
  opacity: 0;
  filter: blur(8px);
  transform: translateY(0.22em);
}
.ogp-fixed[data-phase="reveal"] .ogp-letter,
.ogp-fixed[data-phase="handoff"] .ogp-letter {
  animation: ogp-letter 480ms cubic-bezier(0.2, 0.7, 0.2, 1) forwards;
}
.ogp-caption {
  margin: 12px 0 0;
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 10px;
  letter-spacing: 0.32em;
  text-transform: uppercase;
  color: rgba(186, 182, 240, 0.7);
  opacity: 0;
  transition: opacity 380ms ease 160ms, letter-spacing 540ms cubic-bezier(0.2, 0.7, 0.2, 1) 160ms;
}
.ogp-fixed[data-phase="reveal"] .ogp-caption { opacity: 1; letter-spacing: 0.4em; }

.ogp-skip-hint {
  position: absolute;
  bottom: 22px;
  left: 50%;
  z-index: 6;
  transform: translateX(-50%);
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 10px;
  letter-spacing: 0.24em;
  text-transform: uppercase;
  color: rgba(186, 182, 240, 0.42);
  pointer-events: none;
  transition: opacity 280ms ease;
}

@keyframes ogp-spin { to { transform: rotateZ(360deg); } }
@keyframes ogp-bob {
  from { transform: translate3d(0, -4px, -6px); }
  to { transform: translate3d(0, 4px, 10px); }
}
@keyframes ogp-rack { from { opacity: 0; filter: blur(12px) brightness(0.35); } }
@keyframes ogp-sweep {
  0% { transform: translateX(-70%); opacity: 1; }
  100% { transform: translateX(70%); opacity: 1; }
}
@keyframes ogp-letter { to { opacity: 1; filter: blur(0); transform: none; } }
@keyframes ogp-drift {
  0% { opacity: 0; transform: translate3d(0, 0, 0); }
  20% { opacity: 0.65; }
  80% { opacity: 0.45; }
  100% { opacity: 0; transform: translate3d(24px, -90px, 0); }
}
`;

const UNIFY_MS = 1080;
const REVEAL_MS = 960;
const HANDOFF_MS = 820;
const LAYERS = 7;

function Slab({
  layers,
  faceStyle,
  children,
}: {
  layers: number;
  faceStyle: React.CSSProperties;
  children?: React.ReactNode;
}) {
  return (
    <>
      {Array.from({ length: layers }, (_, k) => (
        <span
          key={k}
          className="ogp-layer ogp-leaf"
          style={{ "--k": ((k + 1) / layers).toFixed(3) } as React.CSSProperties}
        />
      ))}
      <span className="ogp-face ogp-leaf" style={faceStyle}>
        {children}
      </span>
    </>
  );
}

export function OnyxLitgraphPreloader({
  progress,
  forceOpen = false,
  onComplete,
  onPhaseChange,
  minOrbitMs = 2150,
  dissolveInPlace = false,
  className = "",
}: OnyxLitgraphPreloaderProps) {
  const [phase, setPhase] = React.useState<PreloaderPhase>("load");
  const [pct, setPct] = React.useState(0);
  const [tex, setTex] = React.useState<{ faces: string[]; glitA: string; glitB: string } | null>(
    null
  );
  const [unit, setUnit] = React.useState(680);
  const [handoffDelta, setHandoffDelta] = React.useState({ dx: 0, dy: 0, scale: 1 });
  const [orbDissolve, setOrbDissolve] = React.useState(false);

  const rootRef = React.useRef<HTMLDivElement>(null);
  const tileRefs = React.useRef<(HTMLDivElement | null)[]>([]);
  const pointerRef = React.useRef<{ x: number; y: number } | null>(null);
  const rushRef = React.useRef(false);
  const lastLitCountRef = React.useRef(0);
  const progressRef = React.useRef(progress);
  progressRef.current = progress;
  const onCompleteRef = React.useRef(onComplete);
  onCompleteRef.current = onComplete;
  const onPhaseRef = React.useRef(onPhaseChange);
  onPhaseRef.current = onPhaseChange;

  React.useEffect(() => {
    onPhaseRef.current?.(phase);
  }, [phase]);

  const n = LITGRAPH_GLYPHS.length;
  const litCount = ogpCount(pct / 100, n);
  const activeFeature = LITGRAPH_GLYPHS[Math.min(n - 1, litCount)]?.label ?? "READING LAYOUTS";

  React.useEffect(() => {
    if (forceOpen) {
      rushRef.current = false;
      lastLitCountRef.current = 0;
      setOrbDissolve(false);
      setHandoffDelta({ dx: 0, dy: 0, scale: 1 });
      setPct(0);
      setPhase("load");
    }
  }, [forceOpen]);

  React.useEffect(() => {
    if (litCount > lastLitCountRef.current && phase === "load") {
      soundFX.playTileTick(litCount - 1);
      lastLitCountRef.current = litCount;
    }
  }, [litCount, phase]);

  React.useEffect(() => {
    try {
      setTex({
        faces: LITGRAPH_GLYPHS.map((gl, i) => toUrl(paintDebossedFace(gl, 101 + i * 17))),
        glitA: toUrl(paintSparkle(11, 90)),
        glitB: toUrl(paintSparkle(29, 90)),
      });
    } catch {
      /* CSS fallback */
    }
  }, []);

  React.useEffect(() => {
    const measure = () => {
      const u = Math.min(window.innerWidth, window.innerHeight);
      if (u > 0) setUnit(Math.round(u));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  React.useEffect(() => {
    if (phase === "done") return;
    const root = rootRef.current;
    if (!root) return;
    let raf = 0;
    let x = 0;
    let y = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const ptr = pointerRef.current;
      const s = (now - t0) / 1000;
      const tx = ptr ? ptr.x : Math.sin(s * 0.7) * 0.45;
      const ty = ptr ? ptr.y : Math.sin(s * 0.45 + 1.1) * 0.3;
      x += (tx - x) * 0.08;
      y += (ty - y) * 0.08;
      root.style.setProperty("--ogp-mx", x.toFixed(4));
      root.style.setProperty("--ogp-my", y.toFixed(4));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [phase]);

  React.useEffect(() => {
    if (phase !== "load") return;
    let raf = 0;
    let shown = 0;
    const start = performance.now();
    let last = start;
    let lastPct = -1;

    const paint = (p: number) => {
      tileRefs.current.forEach((el, i) => {
        if (!el) return;
        const v = ogpLit(p, i, n);
        const litStr = (1 - Math.pow(1 - v, 2)).toFixed(3);
        el.style.setProperty("--ogp-lit", litStr);
        el.closest<HTMLElement>(".ogp-slot")?.style.setProperty("--ogp-lit", litStr);
        el.dataset.lit = v >= 1 ? "1" : "0";
      });
      const next = Math.round(p * 100);
      if (next !== lastPct) {
        lastPct = next;
        setPct(next);
      }
    };

    const tick = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      const timeFrac = clamp01((now - start) / Math.max(450, minOrbitMs));
      const easedTime = 1 - Math.pow(1 - timeFrac, 2.1);
      const ext = progressRef.current;
      const target = rushRef.current
        ? 1
        : ext !== undefined
          ? Math.min(easedTime, Math.max(easedTime * 0.85, clamp01(ext)))
          : easedTime;

      const rate = rushRef.current ? 0.25 : 0.14;
      shown += (target - shown) * Math.min(1, rate * (dt / 16.7));
      if (Math.abs(target - shown) < 0.004) shown = target;
      paint(shown);

      if (shown >= 0.996 && (rushRef.current || timeFrac >= 1)) {
        paint(1);
        soundFX.playOrbUnify();
        setPhase("unify");
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    paint(0);
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [phase, minOrbitMs, n]);

  const beginHandoff = React.useCallback(() => {
    if (dissolveInPlace) {
      setHandoffDelta({ dx: 0, dy: 0, scale: 0.6 });
      setOrbDissolve(true);
      setPhase("handoff");
      return;
    }
    const heroOrb =
      document.querySelector<HTMLElement>('[data-workbench-hero-orb="true"]') ??
      document.querySelector<HTMLElement>('[data-workbench-brand-orb="true"]');
    if (heroOrb) {
      const r = heroOrb.getBoundingClientRect();
      const targetCx = r.left + r.width * 0.5;
      const targetCy = r.top + r.height * 0.5;
      const startCx = window.innerWidth * 0.5;
      const startCy = window.innerHeight * 0.48;
      setHandoffDelta({
        dx: Math.round(targetCx - startCx),
        dy: Math.round(targetCy - startCy),
        scale: r.width > 10 ? +(r.width / 144).toFixed(3) : 1,
      });
    }
    setPhase("handoff");
  }, [dissolveInPlace]);

  React.useEffect(() => {
    if (phase === "unify") {
      const t = setTimeout(() => setPhase("reveal"), UNIFY_MS);
      return () => clearTimeout(t);
    }
    if (phase === "reveal") {
      const t = setTimeout(() => beginHandoff(), REVEAL_MS);
      return () => clearTimeout(t);
    }
    if (phase === "handoff") {
      if (dissolveInPlace) {
        const tDone = setTimeout(() => {
          setPhase("done");
          onCompleteRef.current?.();
        }, 320);
        return () => clearTimeout(tDone);
      }
      // Crossfade the preloader orb over the final 220ms right on top of the mounted workbench orb
      const tFade = setTimeout(() => setOrbDissolve(true), HANDOFF_MS - 220);
      const tDone = setTimeout(() => {
        setPhase("done");
        onCompleteRef.current?.();
      }, HANDOFF_MS);
      return () => {
        clearTimeout(tFade);
        clearTimeout(tDone);
      };
    }
  }, [phase, beginHandoff, dissolveInPlace]);

  React.useEffect(() => {
    if (phase === "done") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        beginHandoff();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, beginHandoff]);

  if (phase === "done") return null;

  const onActivate = () => {
    if (phase === "load") rushRef.current = true;
    else if (phase === "unify") setPhase("reveal");
    else if (phase === "reveal") beginHandoff();
  };

  const orbScale =
    phase === "load"
      ? 0.16 + (pct / 100) * 0.24
      : phase === "unify"
        ? 1.06
        : phase === "reveal"
          ? 1.0
          : handoffDelta.scale;
  const orbOpacity = orbDissolve ? 0 : phase === "load" ? 0.22 + (pct / 100) * 0.5 : 1;
  const orbSpeed = phase === "unify" ? 1.55 : phase === "handoff" ? 0.85 : 0.95;

  return (
    <div
      ref={rootRef}
      className={`ogp-fixed ${className}`}
      data-phase={phase}
      style={
        {
          "--ogp-u": `${unit}px`,
          "--ogp-mx": 0,
          "--ogp-my": 0,
          "--ogp-lit": 0,
          "--ogp-glit-a": tex?.glitA ?? "none",
          "--ogp-glit-b": tex?.glitB ?? "none",
          "--orb-dx": `${phase === "handoff" ? handoffDelta.dx : 0}px`,
          "--orb-dy": `${phase === "handoff" ? handoffDelta.dy : 0}px`,
          "--orb-scale": orbScale,
          "--orb-opacity": orbOpacity,
        } as React.CSSProperties
      }
      onClick={onActivate}
      onPointerMove={(e) => {
        if (e.pointerType === "touch") return;
        pointerRef.current = {
          x: (e.clientX / window.innerWidth) * 2 - 1,
          y: (e.clientY / window.innerHeight) * 2 - 1,
        };
      }}
      onPointerLeave={() => {
        pointerRef.current = null;
      }}
      role="progressbar"
      aria-label="LitGraph launching"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
    >
      <style>{OGP_CSS}</style>

      <div className="ogp-backdrop">
        <div className="ogp-spot" />
      </div>

      <div className="ogp-dust" aria-hidden="true">
        {DUST.map(([left, top, size, dur, delay], i) => (
          <span
            key={i}
            className="ogp-mote"
            style={{
              left: `${left}%`,
              top: `${top}%`,
              width: size,
              height: size,
              animationDuration: `${dur}s`,
              animationDelay: `${delay}s`,
            }}
          />
        ))}
      </div>

      <div className="ogp-cam" aria-hidden="true">
        <div className="ogp-rig">
          <div className="ogp-ring">
            {LITGRAPH_GLYPHS.map((_, i) => {
              const { x, y } = ogpSlot(i, n);
              const [rx, ry, rz] = TILTS[i % TILTS.length];
              return (
                <div
                  key={i}
                  className="ogp-slot"
                  style={{ "--x": x, "--y": y, "--i": i } as React.CSSProperties}
                >
                  <div className="ogp-counter">
                    <div
                      className="ogp-bob"
                      style={{
                        animationDelay: `${-i * 1.1}s`,
                        animationDuration: `${4.2 + (i % 3) * 0.7}s`,
                      }}
                    >
                      <div
                        ref={(el) => {
                          tileRefs.current[i] = el;
                        }}
                        className="ogp-tile"
                        style={
                          {
                            "--rx": `${rx}deg`,
                            "--ry": `${ry}deg`,
                            "--rz": `${rz}deg`,
                          } as React.CSSProperties
                        }
                      >
                        <Slab
                          layers={LAYERS}
                          faceStyle={tex?.faces[i] ? { backgroundImage: tex.faces[i] } : {}}
                        >
                          <i className="ogp-glit ogp-glit-a" />
                          <i className="ogp-glit ogp-glit-b" />
                          <i className="ogp-sheen" />
                          <i className="ogp-sweep" />
                        </Slab>
                      </div>
                    </div>
                    <span className="ogp-tile-tag">{LITGRAPH_GLYPHS[i].tag}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="ogp-unified-orb" aria-hidden="true">
        <OrbLoader size={144} speed={orbSpeed} label="LitGraph orb" />
      </div>

      <div className="ogp-orbit-feature" aria-hidden="true">
        {activeFeature}
      </div>

      <div className="ogp-title" aria-hidden="true">
        <p className="ogp-word">
          {Array.from("LITGRAPH").map((ch, i) => (
            <span
              key={`${i}-${ch}`}
              className="ogp-letter"
              style={{ animationDelay: `${45 + i * 42}ms` }}
            >
              {ch}
            </span>
          ))}
        </p>
        <p className="ogp-caption">LOCAL GRAPH-RAG WORKBENCH</p>
      </div>

      <div className="ogp-skip-hint">Click or press Esc to skip</div>
    </div>
  );
}

export default OnyxLitgraphPreloader;