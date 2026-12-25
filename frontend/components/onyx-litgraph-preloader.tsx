"use client";

import * as React from "react";
import { OrbLoader } from "@/components/ui/orb-loader";

export interface OnyxGlyph {
  d: string;
  stroke?: number;
  label?: string;
}

export interface OnyxPalette {
  stage: string;
  metal: string;
  shade: string;
  rim: string;
  glitter: string;
  ink: string;
}

export interface OnyxLitgraphPreloaderProps {
  progress?: number;
  forceOpen?: boolean;
  onComplete?: () => void;
  minOrbitMs?: number;
  className?: string;
}

const LITGRAPH_PALETTE: OnyxPalette = {
  stage: "#050410",
  metal: "#252344",
  shade: "#09081a",
  rim: "#949cfe",
  glitter: "#f1f0ff",
  ink: "#f1f0ff",
};

const LITGRAPH_GLYPHS: OnyxGlyph[] = [
  {
    d: "M24 14 H62 L76 28 V86 H24 Z M34 40 H66 M34 54 H50 M34 68 H66 M56 50 V72",
    stroke: 6.5,
    label: "READING LAYOUTS",
  },
  {
    d: "M34 22 H22 V78 H34 M66 22 H78 V78 H66 M37 50 H63 M54 41 L63 50 L54 59",
    stroke: 7.5,
    label: "TRACING CITATIONS",
  },
  {
    d: "M50 22 L24 72 L76 72 Z",
    stroke: 7,
    label: "MAPPING EVIDENCE",
  },
  {
    d: "M50 13 L79 24 V47 C79 65 66 78 50 87 C34 78 21 65 21 47 V24 Z M35 50 L45 60 L66 39",
    stroke: 7,
    label: "GROUNDING CLAIMS",
  },
  {
    d: "M50 14 C53 40 60 47 86 50 C60 53 53 60 50 86 C47 60 40 53 14 50 C40 47 47 40 50 14 Z",
    label: "ZERO CLOUD",
  },
];

const LITGRAPH_MARK: OnyxGlyph = {
  d: "M50 20 L22 72 H78 Z M50 38 V72",
  stroke: 12,
  label: "LitGraph",
};

const TILTS = [
  [18, -24, -12],
  [-12, 28, 9],
  [22, 16, -4],
  [-20, -18, 14],
  [12, 24, -16],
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

interface OgpTextures {
  faces: string[];
  hero: string;
  back: string;
  glitA: string;
  glitB: string;
  grain: string;
}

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

function paintFace(
  glyph: OnyxGlyph | null,
  mode: "cut" | "deboss",
  pal: OnyxPalette,
  seed: number
) {
  const rnd = ogpRng(seed);
  const n = FACE;
  const c = mkCanvas(n);
  const g = mkCtx(c);
  roundRect(g, n, n * 0.2);
  g.clip();

  const base = g.createLinearGradient(0, 0, n, n);
  base.addColorStop(0, pal.metal);
  base.addColorStop(0.62, pal.shade);
  base.addColorStop(1, pal.shade);
  g.fillStyle = base;
  g.fillRect(0, 0, n, n);

  const bloom = g.createRadialGradient(n * 0.26, n * 0.2, 0, n * 0.26, n * 0.2, n * 0.85);
  bloom.addColorStop(0, "rgba(148,156,254,0.16)");
  bloom.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = bloom;
  g.fillRect(0, 0, n, n);

  sprinkle(g, rnd, n, 8000, "#000", 0.5);
  sprinkle(g, rnd, n, 9000, pal.glitter, 0.85);

  if (glyph) {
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
    if (mode === "cut") {
      // Louis Studios Thermal Spectrum inside the hero cut-through mark
      const cutGrad = w.createLinearGradient(0, n, n, 0);
      cutGrad.addColorStop(0, "#4949fe");
      cutGrad.addColorStop(0.36, "#949cfe");
      cutGrad.addColorStop(0.62, "#e11802");
      cutGrad.addColorStop(0.84, "#fe5f14");
      cutGrad.addColorStop(1, "#fffe71");
      w.fillStyle = cutGrad;
      w.fillRect(0, 0, n, n);
    } else {
      const floor = w.createLinearGradient(0, 0, n, n);
      floor.addColorStop(0, "#050410");
      floor.addColorStop(1, "#161430");
      w.fillStyle = floor;
      w.fillRect(0, 0, n, n);
      w.globalCompositeOperation = "source-atop";
      sprinkle(w, rnd, n, 1400, pal.glitter, 0.35);
    }
    w.globalCompositeOperation = "source-atop";
    const shade = (color: string, blur: number, dx: number, dy: number) => {
      w.shadowColor = color;
      w.shadowBlur = blur;
      w.shadowOffsetX = dx + n * 3;
      w.shadowOffsetY = dy;
      w.drawImage(inv, -n * 3, 0);
    };
    if (mode === "cut") {
      shade("rgba(0,0,0,0.9)", 5, 0, 5);
      shade("rgba(255,255,255,0.38)", 1, -1, -2);
    } else {
      shade("rgba(0,0,0,0.95)", 8, 6, 8);
      shade("rgba(148,156,254,0.28)", 2, -2, -2);
    }
    w.shadowColor = "transparent";
    g.drawImage(well, 0, 0);
  }

  const bevel = g.createLinearGradient(0, 0, n, n);
  bevel.addColorStop(0, "rgba(206,223,252,0.38)");
  bevel.addColorStop(0.45, "rgba(73,73,254,0.14)");
  bevel.addColorStop(1, "rgba(254,95,20,0.28)");
  g.lineWidth = n * 0.026;
  g.strokeStyle = bevel;
  roundRect(g, n, n * 0.2);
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

function paintGrain() {
  const n = 140;
  const c = mkCanvas(n);
  const g = mkCtx(c);
  const img = g.createImageData(n, n);
  const rnd = ogpRng(7);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.round(rnd() * 255);
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 24;
  }
  g.putImageData(img, 0, 0);
  return c;
}

const toUrl = (c: HTMLCanvasElement) => `url("${c.toDataURL("image/webp", 0.9)}")`;

function paintAll(pal: OnyxPalette): OgpTextures {
  return {
    faces: LITGRAPH_GLYPHS.map((gl, i) => toUrl(paintFace(gl, "deboss", pal, 101 + i * 17))),
    hero: toUrl(paintFace(LITGRAPH_MARK, "cut", pal, 977)),
    back: toUrl(paintFace(null, "deboss", pal, 1301)),
    glitA: toUrl(paintSparkle(11, 90)),
    glitB: toUrl(paintSparkle(29, 90)),
    grain: toUrl(paintGrain()),
  };
}

const OGP_CSS = `
.ogp-fixed {
  position: fixed;
  inset: 0;
  z-index: 9999;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  background-color: #050410;
  background-image:
    radial-gradient(50% 60% at 22% 48%, rgba(60, 54, 190, 0.24), rgba(60, 54, 190, 0) 70%),
    radial-gradient(42% 52% at 98% 98%, rgba(150, 40, 20, 0.16), rgba(150, 40, 20, 0) 70%);
  color: var(--ogp-ink);
  --ogp-t: calc(var(--ogp-u) * 0.165);
  --ogp-r: calc(var(--ogp-u) * 0.235);
  --ogp-h: calc(var(--ogp-u) * 0.29);
  cursor: pointer;
  user-select: none;
  transition: opacity 620ms cubic-bezier(0.22, 1, 0.36, 1) 120ms;
}
.ogp-fixed[data-phase="lift"] { opacity: 0; pointer-events: none; }
.ogp-fixed *, .ogp-fixed *::before, .ogp-fixed *::after { box-sizing: border-box; }

.ogp-spot {
  position: absolute;
  inset: -20%;
  pointer-events: none;
  background: radial-gradient(
    closest-side at calc(50% + var(--ogp-mx) * 5%) calc(47% + var(--ogp-my) * 5%),
    rgba(73, 73, 254, 0.14),
    rgba(254, 95, 20, 0.05) 48%,
    transparent 100%
  );
}
.ogp-orb-handoff {
  position: absolute;
  left: 50%;
  top: 47%;
  transform: translate(-50%, -50%) scale(0.5);
  opacity: 0;
  pointer-events: none;
  transition: opacity 680ms ease, transform 880ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ogp-fixed[data-phase="forge"] .ogp-orb-handoff {
  opacity: 0.5;
  transform: translate(-50%, -50%) scale(0.85);
}
.ogp-fixed[data-phase="reveal"] .ogp-orb-handoff,
.ogp-fixed[data-phase="lift"] .ogp-orb-handoff {
  opacity: 1;
  transform: translate(-50%, -50%) scale(1);
}

.ogp-vignette {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(ellipse at 50% 47%, transparent 36%, rgba(5, 4, 16, 0.78) 100%);
}
.ogp-grain {
  position: absolute;
  inset: -40%;
  pointer-events: none;
  opacity: 0.4;
  mix-blend-mode: overlay;
  background-image: var(--ogp-grain);
  background-size: 140px 140px;
}
.ogp-dust { position: absolute; inset: 0; pointer-events: none; }
.ogp-mote {
  position: absolute;
  border-radius: 50%;
  background: #cedffc;
  box-shadow: 0 0 6px rgba(148, 156, 254, 0.55);
  opacity: 0;
  animation: ogp-drift linear infinite;
}

.ogp-cam {
  position: absolute;
  inset: 0;
  perspective: calc(var(--ogp-u) * 2.2);
  perspective-origin: 50% 47%;
}
.ogp-rig {
  position: absolute;
  left: 50%;
  top: 47%;
  width: 0;
  height: 0;
  transform-style: preserve-3d;
  transform: rotateX(calc(var(--ogp-my) * -10deg)) rotateY(calc(var(--ogp-mx) * 13deg));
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
  transition: transform 880ms cubic-bezier(0.65, 0, 0.25, 1);
  transition-delay: calc(var(--i) * 38ms);
}
.ogp-fixed[data-phase="forge"] .ogp-slot,
.ogp-fixed[data-phase="reveal"] .ogp-slot,
.ogp-fixed[data-phase="lift"] .ogp-slot {
  transform: translate3d(0, 0, calc(var(--ogp-u) * -0.12)) rotateZ(150deg) scale(0.48);
}
.ogp-counter, .ogp-bob, .ogp-tile, .ogp-hero, .ogp-hero-turn, .ogp-hero-bob {
  position: absolute;
  inset: 0;
  transform-style: preserve-3d;
}
.ogp-counter { animation: ogp-spin 24s linear infinite reverse; }
.ogp-bob { animation: ogp-bob 4.5s ease-in-out infinite alternate; }
.ogp-tile { transform: rotateX(var(--rx)) rotateY(var(--ry)) rotateZ(var(--rz)); }
.ogp-layer, .ogp-face { position: absolute; inset: 0; border-radius: 20%; }
.ogp-layer {
  transform: translateZ(calc(var(--ogp-t) * 0.12 * var(--k) * -1));
  background: linear-gradient(215deg, #272546 0%, #09081a 46%, #14122e 70%, var(--ogp-rim) 100%);
}
.ogp-hero .ogp-layer { transform: translateZ(calc(var(--ogp-h) * 0.12 * var(--k) * -1)); }
.ogp-face {
  overflow: hidden;
  background-color: var(--ogp-shade);
  background-size: 100% 100%;
  filter: brightness(calc(0.32 + var(--ogp-lit) * 0.72));
  box-shadow: inset 0 0 0 1px rgba(190, 185, 255, 0.08);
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
  opacity: calc(0.1 + (0.5 + var(--ogp-mx) * 0.5) * (0.35 + var(--ogp-lit) * 0.55));
}
.ogp-glit-b {
  background-image: var(--ogp-glit-b);
  opacity: calc(0.1 + (0.5 - var(--ogp-mx) * 0.5) * (0.35 + var(--ogp-lit) * 0.55));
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
  opacity: calc(0.35 + var(--ogp-lit) * 0.55);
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
  animation: ogp-sweep 580ms cubic-bezier(0.3, 0, 0.2, 1) forwards;
}

.ogp-slot .ogp-leaf {
  animation: ogp-rack 0.85s cubic-bezier(0.2, 0.7, 0.2, 1) backwards;
  animation-delay: calc(80ms + var(--i) * 110ms);
  transition: opacity 420ms ease;
}
.ogp-fixed[data-phase="forge"] .ogp-slot .ogp-leaf,
.ogp-fixed[data-phase="reveal"] .ogp-slot .ogp-leaf,
.ogp-fixed[data-phase="lift"] .ogp-slot .ogp-leaf {
  opacity: 0;
  transition-delay: calc(280ms + var(--i) * 24ms);
}

.ogp-hero {
  left: calc(var(--ogp-h) * -0.5);
  top: calc(var(--ogp-h) * -0.5);
  width: var(--ogp-h);
  height: var(--ogp-h);
  transform: translateZ(calc(var(--ogp-u) * -0.45)) scale(0.42);
  transition: transform 920ms cubic-bezier(0.16, 1, 0.3, 1) 220ms;
  pointer-events: none;
}
.ogp-hero .ogp-leaf { opacity: 0; transition: opacity 320ms ease 200ms; }
.ogp-hero-turn {
  transform: rotateY(-180deg) rotateZ(-26deg);
  transition: transform 980ms cubic-bezier(0.22, 1, 0.36, 1) 240ms;
}
.ogp-fixed[data-phase="forge"] .ogp-hero,
.ogp-fixed[data-phase="reveal"] .ogp-hero {
  transform: translateZ(0) scale(1);
}
.ogp-fixed[data-phase="forge"] .ogp-hero-turn,
.ogp-fixed[data-phase="reveal"] .ogp-hero-turn {
  transform: rotateX(13deg) rotateY(-18deg) rotateZ(-4deg);
}
.ogp-fixed[data-phase="forge"] .ogp-hero .ogp-leaf,
.ogp-fixed[data-phase="reveal"] .ogp-hero .ogp-leaf { opacity: 1; }
.ogp-fixed[data-phase="lift"] .ogp-hero {
  transform: translateZ(calc(var(--ogp-u) * 1.55)) scale(1.38);
  transition: transform 540ms cubic-bezier(0.7, 0, 0.84, 0);
}
.ogp-fixed[data-phase="lift"] .ogp-hero .ogp-leaf { opacity: 0; transition: opacity 380ms ease; }
.ogp-fixed[data-phase="lift"] .ogp-hero-turn {
  transform: rotateX(13deg) rotateY(-18deg) rotateZ(-4deg);
  transition: none;
}
.ogp-face-front { transform: translateZ(0.5px); backface-visibility: hidden; }
.ogp-face-back {
  transform: translateZ(calc(var(--ogp-h) * -0.12 - 0.5px)) rotateY(180deg);
  backface-visibility: hidden;
}

.ogp-orbit-feature {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(47% + var(--ogp-r) + var(--ogp-t) * 0.55 + 18px);
  text-align: center;
  pointer-events: none;
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 11px;
  letter-spacing: 0.34em;
  text-transform: uppercase;
  color: rgba(222, 220, 255, 0.65);
  transition: opacity 260ms ease;
}
.ogp-fixed[data-phase="forge"] .ogp-orbit-feature,
.ogp-fixed[data-phase="reveal"] .ogp-orbit-feature,
.ogp-fixed[data-phase="lift"] .ogp-orbit-feature { opacity: 0; }

.ogp-title {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(47% + var(--ogp-h) * 0.5 + 30px);
  text-align: center;
  pointer-events: none;
}
.ogp-word {
  display: inline-block;
  margin: 0;
  font-size: max(22px, calc(var(--ogp-u) * 0.056));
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
.ogp-fixed[data-phase="lift"] .ogp-letter {
  animation: ogp-letter 440ms cubic-bezier(0.2, 0.7, 0.2, 1) forwards;
}
.ogp-caption {
  margin: 14px 0 0;
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 10px;
  letter-spacing: 0.32em;
  text-transform: uppercase;
  color: rgba(186, 182, 240, 0.7);
  opacity: 0;
  transition: opacity 380ms ease 180ms, letter-spacing 540ms cubic-bezier(0.2, 0.7, 0.2, 1) 180ms;
}
.ogp-fixed[data-phase="reveal"] .ogp-caption { opacity: 1; letter-spacing: 0.4em; }

.ogp-skip-hint {
  position: absolute;
  bottom: 22px;
  left: 50%;
  transform: translateX(-50%);
  font-family: var(--font-mono), ui-monospace, monospace;
  font-size: 10px;
  letter-spacing: 0.24em;
  text-transform: uppercase;
  color: rgba(186, 182, 240, 0.42);
  pointer-events: none;
}

@keyframes ogp-spin { to { transform: rotateZ(360deg); } }
@keyframes ogp-bob {
  from { transform: translate3d(0, -4px, -6px); }
  to { transform: translate3d(0, 4px, 10px); }
}
@keyframes ogp-rack { from { opacity: 0; filter: blur(12px) brightness(0.25); } }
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

type Phase = "load" | "forge" | "reveal" | "lift" | "done";

const FORGE_MS = 900;
const HOLD_MS = 1020;
const LIFT_MS = 620;
const LAYERS = 7;
const HERO_LAYERS = 11;

function Slab({
  layers,
  faceStyle,
  back,
  children,
}: {
  layers: number;
  faceStyle: React.CSSProperties;
  back?: React.CSSProperties;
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
      {back ? <span className="ogp-face ogp-face-back ogp-leaf" style={back} /> : null}
      <span className={"ogp-face ogp-leaf" + (back ? " ogp-face-front" : "")} style={faceStyle}>
        {children}
      </span>
    </>
  );
}

export function OnyxLitgraphPreloader({
  progress,
  forceOpen = false,
  onComplete,
  minOrbitMs = 2050,
  className = "",
}: OnyxLitgraphPreloaderProps) {
  const [phase, setPhase] = React.useState<Phase>("load");
  const [pct, setPct] = React.useState(0);
  const [tex, setTex] = React.useState<OgpTextures | null>(null);
  const [unit, setUnit] = React.useState(680);

  const rootRef = React.useRef<HTMLDivElement>(null);
  const tileRefs = React.useRef<(HTMLDivElement | null)[]>([]);
  const pointerRef = React.useRef<{ x: number; y: number } | null>(null);
  const rushRef = React.useRef(false);
  const progressRef = React.useRef(progress);
  progressRef.current = progress;
  const onCompleteRef = React.useRef(onComplete);
  onCompleteRef.current = onComplete;

  const n = LITGRAPH_GLYPHS.length;
  const litIdx = Math.min(n - 1, ogpCount(pct / 100, n));
  const activeFeature = LITGRAPH_GLYPHS[litIdx]?.label ?? "READING LAYOUTS";

  React.useEffect(() => {
    if (forceOpen) {
      rushRef.current = false;
      setPct(0);
      setPhase("load");
    }
  }, [forceOpen]);

  React.useEffect(() => {
    try {
      setTex(paintAll(LITGRAPH_PALETTE));
    } catch {
      /* fallback */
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
        el.style.setProperty("--ogp-lit", (1 - Math.pow(1 - v, 2)).toFixed(3));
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
      const easedTime = 1 - Math.pow(1 - timeFrac, 2.2);
      const ext = progressRef.current;
      const target = rushRef.current
        ? 1
        : ext !== undefined
          ? Math.min(easedTime, Math.max(easedTime * 0.85, clamp01(ext)))
          : easedTime;

      const rate = rushRef.current ? 0.25 : 0.16;
      shown += (target - shown) * Math.min(1, rate * (dt / 16.7));
      if (Math.abs(target - shown) < 0.004) shown = target;
      paint(shown);

      if (shown >= 0.996 && (rushRef.current || timeFrac >= 1)) {
        paint(1);
        setPhase("forge");
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    paint(0);
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [phase, minOrbitMs, n]);

  React.useEffect(() => {
    if (phase === "forge") {
      const t = setTimeout(() => setPhase("reveal"), FORGE_MS);
      return () => clearTimeout(t);
    }
    if (phase === "reveal") {
      const t = setTimeout(() => setPhase("lift"), HOLD_MS);
      return () => clearTimeout(t);
    }
    if (phase === "lift") {
      const t = setTimeout(() => {
        setPhase("done");
        onCompleteRef.current?.();
      }, LIFT_MS);
      return () => clearTimeout(t);
    }
  }, [phase]);

  React.useEffect(() => {
    if (phase === "done") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setPhase("lift");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase]);

  if (phase === "done") return null;

  const onActivate = () => {
    if (phase === "load") rushRef.current = true;
    else if (phase === "forge") setPhase("reveal");
    else if (phase === "reveal") setPhase("lift");
  };

  const bg = (url: string | undefined): React.CSSProperties => (url ? { backgroundImage: url } : {});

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
          "--ogp-stage": LITGRAPH_PALETTE.stage,
          "--ogp-metal": LITGRAPH_PALETTE.metal,
          "--ogp-shade": LITGRAPH_PALETTE.shade,
          "--ogp-rim": LITGRAPH_PALETTE.rim,
          "--ogp-glitter": LITGRAPH_PALETTE.glitter,
          "--ogp-ink": LITGRAPH_PALETTE.ink,
          "--ogp-glit-a": tex?.glitA ?? "none",
          "--ogp-glit-b": tex?.glitB ?? "none",
          "--ogp-grain": tex?.grain ?? "none",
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
      <div className="ogp-spot" />

      {/* Living Louis Studios Orb ignites behind the converging hero tile and stays centered into the workbench */}
      <div className="ogp-orb-handoff" aria-hidden="true">
        <OrbLoader size={144} speed={1.1} label="LitGraph awakening" />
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
                        <Slab layers={LAYERS} faceStyle={bg(tex?.faces[i])}>
                          <i className="ogp-glit ogp-glit-a" />
                          <i className="ogp-glit ogp-glit-b" />
                          <i className="ogp-sheen" />
                          <i className="ogp-sweep" />
                        </Slab>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="ogp-hero">
            <div className="ogp-hero-bob">
              <div className="ogp-hero-turn">
                <div className="ogp-tile" style={{ "--ogp-lit": 1 } as React.CSSProperties}>
                  <Slab layers={HERO_LAYERS} faceStyle={bg(tex?.hero)} back={bg(tex?.back)}>
                    <i className="ogp-glit ogp-glit-a" />
                    <i className="ogp-glit ogp-glit-b" />
                    <i className="ogp-sheen" />
                    <i className="ogp-sweep" />
                  </Slab>
                </div>
              </div>
            </div>
          </div>
        </div>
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
              style={{ animationDelay: `${40 + i * 38}ms` }}
            >
              {ch}
            </span>
          ))}
        </p>
        <p className="ogp-caption">LOCAL GRAPH-RAG WORKBENCH</p>
      </div>

      <div className="ogp-vignette" />
      <div className="ogp-grain" />
      <div className="ogp-skip-hint">Click or press Esc to skip</div>
    </div>
  );
}

export default OnyxLitgraphPreloader;