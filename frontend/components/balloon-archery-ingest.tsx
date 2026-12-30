"use client";

import React, { useEffect, useRef, useState } from "react";
import { soundFX } from "@/lib/sound";
import type { IngestTelemetryState } from "@/lib/ui-types";

export interface BalloonArcheryIngestProps {
  ingest: IngestTelemetryState;
  backgrounded?: boolean;
  hiddenInBackground?: boolean;
  onBackground?: () => void;
  onClearBackground?: () => void;
  deepScientific?: boolean;
  forceOcr?: boolean;
  llmOnline: boolean;
  statusLoaded: boolean;
  workbenchActive: boolean;
  composerShellRef: React.RefObject<HTMLDivElement | null>;
  onComposerDockedChange: (docked: boolean) => void;
  onStageActiveChange?: (active: boolean) => void;
  onStartLlm: () => void;
}

const ETA_STORAGE_KEY = "litgraph_ingest_eta_ema_v2";

interface IngestEtaStats {
  secPerPage: number;
  secPerPdfBase: number;
  embedSecPerPage: number;
  llmRestoreSec: number;
}

const DEFAULT_ETA_STATS: IngestEtaStats = {
  secPerPage: 0.24,
  secPerPdfBase: 1.4,
  embedSecPerPage: 0.06,
  llmRestoreSec: 12.0,
};

function loadEtaStats(): IngestEtaStats {
  try {
    const raw = window.localStorage.getItem(ETA_STORAGE_KEY);
    if (raw) return { ...DEFAULT_ETA_STATS, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_ETA_STATS };
}

function saveEtaStats(next: IngestEtaStats): void {
  try {
    window.localStorage.setItem(ETA_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

const STAGE_WEIGHTS: Record<string, number> = {
  warmup: 0.04,
  parse_ocr: 0.74,
  embed: 0.14,
  graph_links: 0.04,
  ready: 0.04,
};

function detectIsLightTheme(): boolean {
  if (typeof window === "undefined") return false;
  const root = document.documentElement;
  const body = document.body;
  const attr = (root.getAttribute("data-theme") || body?.getAttribute("data-theme") || "").toLowerCase();
  if (attr === "light") return true;
  if (attr === "dark") return false;
  if (root.classList.contains("light") || body?.classList.contains("light")) return true;
  if (root.classList.contains("dark") || body?.classList.contains("dark")) return false;
  try {
    const bg = getComputedStyle(body || root).backgroundColor;
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      return lum > 0.55;
    }
  } catch {
    /* ignore */
  }
  return false;
}

const PHYSICS = {
  GRAVITY: 740,           // px/s^2 for manual ballistic arrows
  MAX_DRAG: 128,          // max pullback distance in px
  MIN_DRAG: 18,           // min pullback to fire
  MIN_SPEED: 420,         // min launch speed px/s
  MAX_SPEED: 1240,        // max launch speed px/s
  MANUAL_TIMEOUT: 3.5,    // seconds before auto-mode restores
  HITSTOP_DURATION: 0.065 // 65 ms impact freeze frame
};

const IDLE_EMOTES = [
  { id: "stretch", badge: "∿ Stretch", duration: 2.0 },
  { id: "arrow_twirl", badge: "↻ Twirl", duration: 2.1 },
  { id: "foot_tap", badge: "♪ Tap", duration: 2.0 },
  { id: "wave", badge: "✦ Wave", duration: 1.9 },
  { id: "string_pluck", badge: "♫ Pluck", duration: 1.8 },
  { id: "head_bob", badge: "◉ Vibe", duration: 2.1 },
] as const;

const VICTORY_EMOTES = [
  { id: "backflip", badge: "★ Backflip!", duration: 1.55 },
  { id: "fist_pump", badge: "★ Fist Pump!", duration: 1.5 },
  { id: "theatrical_bow", badge: "★ Stage Bow!", duration: 1.55 },
  { id: "salute_spin", badge: "★ Salute Spin!", duration: 1.5 },
  { id: "victory_jig", badge: "★ Victory Jig!", duration: 1.55 },
  { id: "bow_toss", badge: "★ Bow Toss!", duration: 1.55 },
] as const;

type IdleEmote = (typeof IDLE_EMOTES)[number];
type VictoryEmote = (typeof VICTORY_EMOTES)[number];

const BALLOON_COLORS = [
  "#22d3ee", // cyan
  "#a78bfa", // violet
  "#34d399", // emerald
  "#fb7185", // rose
  "#3b82f6", // sapphire
  "#f97316", // tangerine
  "#ec4899", // pink
  "#84cc16", // lime
  "#6366f1", // indigo
];
const KEYSTONE_GOLD = "#fbbf24";
const KEYSTONE_GLOW = "#fde68a";

interface Bubble {
  x: number;
  y: number;
  r: number;
  vy: number;
}

interface ArcherUnit {
  id: string;
  index: number;
  side: "left" | "right";
  slot: number;
  count: number;
  label: string;
  paperIds: string[];
  totalSize: number;
  pageWeight: number;
  color: string;
  isKeystone: boolean;
  // Shuffled parallel fill order rank
  orderRank: number;
  // Smooth sidebar -> platform hop
  originX: number;
  originY: number;
  homeX: number;
  homeY: number;
  x: number;
  y: number;
  hopDelay: number;
  hopT: number;
  hopSoundPlayed: boolean;
  landSquash: number;
  // Liquid & bow state
  fill: number;
  targetFill: number;
  armed: boolean;
  equipFlash: number;
  bowEquip: number;
  cached: boolean;
  // Aiming & auto shooting
  aimAngle: number;
  drawAmount: number;
  recoil: number;
  autoMissesRemaining: number;
  autoState: "waiting" | "drawing";
  autoTimer: number;
  // Eyes & blink
  blinkTimer: number;
  blinkDuration: number;
  eyeOffsetX: number;
  eyeOffsetY: number;
  // Tickle & emotes
  tickleTimer: number;
  idleEmote: IdleEmote | null;
  idleEmoteTimer: number;
  nextIdleEmoteIn: number;
  victoryEmote: VictoryEmote | null;
  victoryTimer: number;
  // Per-archer manual mode (NEVER locks other archers)
  manualUntil: number;
  // Status
  popped: boolean;
  leaving: boolean;
  leaveProgress: number;
  leaveDir: number;
  gone: boolean;
  // Sloshing liquid bubbles
  sloshPhase: number;
  sloshAmp: number;
  bubbles: Bubble[];
}

interface BalloonUnit {
  index: number;
  archerId: string;
  color: string;
  baseX: number;
  baseY: number;
  x: number;
  y: number;
  r: number;
  swayFreqX: number;
  swayFreqY: number;
  swayAmpX: number;
  swayAmpY: number;
  phase: number;
  wobble: number;
  bounceY: number;
  popped: boolean;
  isKeystone: boolean;
  shining: boolean;
  shinePhase: number;
  anchorOffsetRatio: number;
}

interface BallisticArrow {
  id: number;
  archerIndex: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  color: string;
  isManual: boolean;
  cinematic: boolean;
  trail: { x: number; y: number }[];
  alive: boolean;
}

interface PopParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  r: number;
  alpha: number;
  life: number;
  maxLife: number;
  gravity: number;
  rot?: number;
  rotSpeed?: number;
  shape: "spark" | "shard" | "confetti";
}

interface ShockRing {
  x: number;
  y: number;
  r: number;
  maxR: number;
  color: string;
  alpha: number;
  lineWidth: number;
}

interface FloatingText {
  x: number;
  y: number;
  vy: number;
  text: string;
  color: string;
  alpha: number;
  life: number;
  maxLife: number;
}

interface SnappedString {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  life: number;
  maxLife: number;
  color: string;
}

function stepArrowKinematics(
  s: { x: number; y: number; vx: number; vy: number },
  dt: number
): void {
  s.vy += PHYSICS.GRAVITY * dt;
  s.x += s.vx * dt;
  s.y += s.vy * dt;
}

function getBalloonCenterAt(b: BalloonUnit, t: number): { x: number; y: number } {
  const swayX = Math.sin(t * b.swayFreqX + b.phase) * b.swayAmpX;
  const bobY = Math.cos(t * b.swayFreqY + b.phase * 1.3) * b.swayAmpY;
  return { x: b.baseX + swayX, y: b.baseY + bobY + b.bounceY };
}

// Alias for existing call sites
const getBalloonPosAtTime = getBalloonCenterAt;

function predictManualHit(
  startX: number,
  startY: number,
  vx: number,
  vy: number,
  balloon: BalloonUnit,
  startSimTime: number,
  stageW: number,
  stageH: number
): { hit: boolean; timeToHit: number } {
  if (!balloon || balloon.popped) return { hit: false, timeToHit: 0 };
  const dt = 1 / 120;
  const maxT = 2.6;
  const sim = { x: startX, y: startY, vx, vy };
  // Strict interior hit margin (<= 0.78 * r) so grazes NEVER trigger slow-mo
  const hitR = balloon.r * 0.78;

  for (let t = dt; t <= maxT; t += dt) {
    stepArrowKinematics(sim, dt);
    const bPos = getBalloonCenterAt(balloon, startSimTime + t);
    const dx = (sim.x - bPos.x) / hitR;
    const dy = (sim.y - bPos.y) / (hitR * 1.12);
    if (dx * dx + dy * dy <= 1.0) {
      return { hit: true, timeToHit: t };
    }
    if (sim.x < -120 || sim.x > stageW + 120 || sim.y > stageH + 120) break;
  }
  return { hit: false, timeToHit: 0 };
}

function computeBallisticVelocity(
  startX: number,
  startY: number,
  targetX: number,
  targetY: number,
  flightTime: number
): { vx: number; vy: number } {
  const vx = (targetX - startX) / flightTime;
  const vy = (targetY - startY - 0.5 * PHYSICS.GRAVITY * flightTime * flightTime) / flightTime;
  return { vx, vy };
}

function drawGlossyTeardrop(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  wobble: number,
  shining: boolean,
  shinePhase: number,
  isKeystone: boolean,
  targeted: boolean,
  now: number
) {
  ctx.save();
  ctx.translate(x, y);
  const wScale = 1 + Math.sin(now * 0.036) * wobble * 0.16;
  ctx.scale(wScale, 1 / wScale);

  // Luminous pulsing halo when owning archer's bow is equipped
  if (shining) {
    const pulse = 0.5 + 0.5 * Math.sin(shinePhase);
    const glowR = r * (1.8 + pulse * 0.42);
    const grad = ctx.createRadialGradient(0, 0, r * 0.35, 0, 0, glowR);
    grad.addColorStop(0, isKeystone ? "rgba(251, 191, 36, 0.58)" : `${color}88`);
    grad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, glowR, 0, Math.PI * 2);
    ctx.fill();

    for (let s = 0; s < 3; s++) {
      const sAng = shinePhase * 0.7 + (s * Math.PI * 2) / 3;
      const sx = Math.cos(sAng) * (r + 10);
      const sy = Math.sin(sAng) * (r * 1.15 + 8);
      ctx.fillStyle = `rgba(255,255,255,${0.35 + 0.55 * Math.sin(shinePhase * 2 + s)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Subtle reticle when user is dragging this balloon's archer
  if (targeted) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.5)";
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, r + 12, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    for (let k = 0; k < 4; k++) {
      const a = (k * Math.PI) / 2 + now * 0.0012;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * (r + 8), Math.sin(a) * (r + 8));
      ctx.lineTo(Math.cos(a) * (r + 15), Math.sin(a) * (r + 15));
      ctx.stroke();
    }
    ctx.restore();
  }

  // Glossy teardrop body
  ctx.beginPath();
  ctx.moveTo(0, r * 1.18);
  ctx.bezierCurveTo(-r * 1.18, r * 0.65, -r * 1.12, -r * 0.95, 0, -r * 1.05);
  ctx.bezierCurveTo(r * 1.12, -r * 0.95, r * 1.18, r * 0.65, 0, r * 1.18);
  ctx.closePath();

  const grad = ctx.createRadialGradient(-r * 0.34, -r * 0.38, r * 0.08, 0, 0, r * 1.35);
  grad.addColorStop(0, "#ffffff");
  grad.addColorStop(0.24, color);
  grad.addColorStop(0.82, color);
  grad.addColorStop(1, "rgba(8, 6, 22, 0.94)");
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.strokeStyle = isKeystone ? "rgba(254, 243, 199, 0.55)" : "rgba(255,255,255,0.24)";
  ctx.lineWidth = isKeystone ? 1.4 : 1;
  ctx.stroke();

  ctx.fillStyle = "rgba(255, 255, 255, 0.48)";
  ctx.beginPath();
  ctx.ellipse(-r * 0.34, -r * 0.32, r * 0.18, r * 0.34, -0.45, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(-3.5, r * 1.16);
  ctx.lineTo(3.5, r * 1.16);
  ctx.lineTo(0, r * 1.32);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function BalloonArcheryIngest({
  ingest,
  backgrounded = false,
  hiddenInBackground,
  onBackground,
  onClearBackground,
  deepScientific = false,
  forceOcr = false,
  llmOnline,
  statusLoaded,
  workbenchActive,
  composerShellRef,
  onComposerDockedChange,
  onStageActiveChange,
  onStartLlm,
}: BalloonArcheryIngestProps) {
  const isHiddenBg = hiddenInBackground ?? backgrounded;
  const ingestCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const standbyCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [stageVisible, setStageVisible] = useState(false);
  const [stageEntered, setStageEntered] = useState(false);
  const [fadingOut, setFadingOut] = useState(false);
  const [standbyActive, setStandbyActive] = useState(false);
  const [etaRemainingSec, setEtaRemainingSec] = useState<number | null>(null);
  const [progressPct, setProgressPct] = useState(0);
  const [hudMode, setHudMode] = useState<"auto" | "slowmo">("auto");
  const [muted, setMuted] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return soundFX.isMuted();
  });

  const ingestRef = useRef(ingest);
  ingestRef.current = ingest;
  const hiddenBgRef = useRef(isHiddenBg);
  hiddenBgRef.current = isHiddenBg;
  const deepSciRef = useRef(deepScientific);
  deepSciRef.current = deepScientific;
  const forceOcrRef = useRef(forceOcr);
  forceOcrRef.current = forceOcr;
  const llmRef = useRef(llmOnline);
  llmRef.current = llmOnline;
  const onDockedRef = useRef(onComposerDockedChange);
  onDockedRef.current = onComposerDockedChange;
  const onStageRef = useRef(onStageActiveChange);
  onStageRef.current = onStageActiveChange;
  const onClearBgRef = useRef(onClearBackground);
  onClearBgRef.current = onClearBackground;
  const onStartLlmRef = useRef(onStartLlm);
  onStartLlmRef.current = onStartLlm;

  useEffect(() => {
    onStageRef.current?.(stageVisible);
  }, [stageVisible]);

  // Hide-never-kill: start once when ingest becomes active, keep mounted until drop finishes.
  useEffect(() => {
    if (ingest.active && !stageVisible) {
      setStandbyActive(false);
      setFadingOut(false);
      setStageEntered(false);
      setProgressPct(0);
      setEtaRemainingSec(null);
      setHudMode("auto");
      setStageVisible(true);
      onDockedRef.current(true);
      requestAnimationFrame(() => requestAnimationFrame(() => setStageEntered(true)));
    }
  }, [ingest.active, stageVisible]);

  useEffect(() => {
    if (stageVisible || !statusLoaded) return;
    if (composerShellRef.current) composerShellRef.current.style.transform = "";
    if (!llmOnline && workbenchActive) {
      onDockedRef.current(true);
      setStandbyActive(true);
    } else if (llmOnline && !standbyActive) {
      onDockedRef.current(true);
    }
  }, [stageVisible, statusLoaded, llmOnline, workbenchActive, standbyActive, composerShellRef]);

  // =========================================================================
  // MODE A: Archers Theatre v2 (Shuffled parallel fill, Manual Drag, Slow-Mo, 12 Emotes)
  // =========================================================================
  useEffect(() => {
    if (!stageVisible) return;
    const canvas = ingestCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const files =
      ingestRef.current.files.length > 0
        ? ingestRef.current.files
        : [{ name: "document.pdf", size: 1200000 }];

    // 1 archer per PDF for up to 10 PDFs (+1 keystone LLM archer), else group into buckets
    const docUnitCount = files.length <= 10 ? Math.max(1, files.length) : 8;
    const buckets: {
      paperIds: string[];
      totalSize: number;
      origin?: { x: number; y: number };
    }[] = Array.from({ length: docUnitCount }, () => ({ paperIds: [], totalSize: 0 }));

    files.forEach((f, idx) => {
      const b = buckets[idx % docUnitCount];
      b.paperIds.push(f.name);
      b.totalSize += Math.max(50000, f.size || 500000);
      if (!b.origin && f.origin) b.origin = { x: f.origin.x, y: f.origin.y };
    });

    // Add final keystone archer representing LLM_READY / Graph readiness
    const totalArchers = buckets.length + 1;

    // Shuffle activation order so liquid fills organically in parallel (never left-to-right!)
    const shuffledOrder = Array.from({ length: buckets.length }, (_, i) => i);
    for (let i = shuffledOrder.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffledOrder[i], shuffledOrder[j]] = [shuffledOrder[j], shuffledOrder[i]];
    }

    let W = window.innerWidth;
    let H = window.innerHeight;

    const perSideInit = Math.ceil(totalArchers / 2);
    const computeHome = (side: "left" | "right", slot: number) => {
      const topPad = 112;
      const botPad = 112;
      const availH = Math.max(240, H - topPad - botPad);
      const stepY = availH / Math.max(1, perSideInit);
      return {
        x: side === "left" ? Math.max(82, W * 0.085) : Math.min(W - 82, W * 0.915),
        y: topPad + slot * stepY + stepY * 0.5,
      };
    };

    const getComposerAnchor = () => {
      const el = composerShellRef.current;
      const cr = canvas.getBoundingClientRect();
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 40) {
          return { cx: r.left - cr.left + r.width * 0.5, top: r.top - cr.top, w: r.width };
        }
      }
      return { cx: W * 0.5, top: H - 68, w: Math.min(680, W - 280) };
    };

    const getBucketPageWeight = (paperIds: string[], totalSize: number, st: IngestTelemetryState): number => {
      const pbf = st.pagesByFile ?? {};
      let pages = 0;
      for (const pid of paperIds) {
        const p = pbf[pid] ?? st.papers[pid]?.pages;
        if (typeof p === "number" && p > 0) {
          pages += p;
        } else {
          // Estimate from file size until backend preinspect payload arrives
          const f = files.find((x) => x.name === pid);
          const mb = Math.max(0.1, (f?.size || totalSize / Math.max(1, paperIds.length)) / (1024 * 1024));
          pages += Math.max(2, Math.round(mb * 10));
        }
      }
      return Math.max(1, pages);
    };

    const initialSt = ingestRef.current;
    const isPaperDone = (pid: string, st: IngestTelemetryState): boolean => {
      const p = st.papers[pid];
      if (!p) return false;
      return p.phase === "parsed" || p.phase === "embed_index" || p.phase === "delta_skip";
    };

    const archers: ArcherUnit[] = [];
    for (let i = 0; i < totalArchers; i++) {
      const isKeystone = i === totalArchers - 1;
      const side: "left" | "right" = i % 2 === 0 ? "left" : "right";
      const slot = Math.floor(i / 2);
      const home = computeHome(side, slot);
      const color = isKeystone ? KEYSTONE_GOLD : BALLOON_COLORS[i % BALLOON_COLORS.length];

      if (isKeystone) {
        archers.push({
          id: `archer-keystone`,
          index: i,
          side,
          slot,
          count: 1,
          label: "LLM Ready",
          paperIds: [],
          totalSize: 0,
          pageWeight: 4,
          color,
          isKeystone: true,
          orderRank: totalArchers - 1,
          originX: side === "left" ? 36 : W - 36,
          originY: home.y,
          homeX: home.x,
          homeY: home.y,
          x: side === "left" ? 36 : W - 36,
          y: home.y,
          hopDelay: 0.14 + i * 0.08,
          hopT: 0,
          hopSoundPlayed: false,
          landSquash: 0,
          fill: 0.06,
          targetFill: 0.06,
          armed: false,
          equipFlash: 0,
          bowEquip: 0,
          cached: false,
          aimAngle: side === "left" ? -0.35 : Math.PI + 0.35,
          drawAmount: 0,
          recoil: 0,
          autoMissesRemaining: 1,
          autoState: "waiting",
          autoTimer: 0.8 + Math.random() * 0.6,
          blinkTimer: 1.5 + Math.random() * 3.0,
          blinkDuration: 0,
          eyeOffsetX: 0,
          eyeOffsetY: 0,
          tickleTimer: 0,
          idleEmote: null,
          idleEmoteTimer: 0,
          nextIdleEmoteIn: 1.8 + Math.random() * 2.8,
          victoryEmote: null,
          victoryTimer: 0,
          manualUntil: 0,
          popped: false,
          leaving: false,
          leaveProgress: 0,
          leaveDir: side === "left" ? -1 : 1,
          gone: false,
          sloshPhase: Math.random() * Math.PI * 2,
          sloshAmp: 0.35,
          bubbles: Array.from({ length: 5 }, () => ({
            x: (Math.random() - 0.5) * 16,
            y: Math.random() * 22,
            r: 1.1 + Math.random() * 1.4,
            vy: 14 + Math.random() * 16,
          })),
        });
      } else {
        const b = buckets[i];
        const rawName = b.paperIds[0].replace(/\.pdf$/i, "");
        const label =
          b.paperIds.length > 1
            ? `${rawName.slice(0, 9)} +${b.paperIds.length - 1}`
            : rawName.slice(0, 14);
        const rank = shuffledOrder.indexOf(i);
        const alreadyDone = b.paperIds.every((pid) => isPaperDone(pid, initialSt));
        const originX = b.origin ? b.origin.x : side === "left" ? 36 : W - 36;
        const originY = b.origin ? b.origin.y : home.y;

        archers.push({
          id: `archer-${i}`,
          index: i,
          side,
          slot,
          count: b.paperIds.length,
          label,
          paperIds: b.paperIds,
          totalSize: b.totalSize,
          pageWeight: getBucketPageWeight(b.paperIds, b.totalSize, initialSt),
          color,
          isKeystone: false,
          orderRank: rank,
          originX,
          originY,
          homeX: home.x,
          homeY: home.y,
          x: alreadyDone ? home.x : originX,
          y: alreadyDone ? home.y : originY,
          hopDelay: alreadyDone ? 0 : 0.06 + rank * 0.09,
          hopT: alreadyDone ? 1 : 0,
          hopSoundPlayed: alreadyDone,
          landSquash: 0,
          fill: alreadyDone ? 1 : 0.06,
          targetFill: alreadyDone ? 1 : 0.06,
          armed: alreadyDone,
          equipFlash: 0,
          bowEquip: alreadyDone ? 1 : 0,
          cached: false,
          aimAngle: side === "left" ? -0.35 : Math.PI + 0.35,
          drawAmount: 0,
          recoil: 0,
          autoMissesRemaining: Math.random() < 0.55 ? 1 : 0,
          autoState: "waiting",
          autoTimer: 0.75 + Math.random() * 0.9,
          blinkTimer: 1.5 + Math.random() * 3.0,
          blinkDuration: 0,
          eyeOffsetX: 0,
          eyeOffsetY: 0,
          tickleTimer: 0,
          idleEmote: null,
          idleEmoteTimer: 0,
          nextIdleEmoteIn: 1.4 + Math.random() * 2.8,
          victoryEmote: null,
          victoryTimer: 0,
          manualUntil: 0,
          popped: alreadyDone,
          leaving: false,
          leaveProgress: 0,
          leaveDir: side === "left" ? -1 : 1,
          gone: alreadyDone,
          sloshPhase: Math.random() * Math.PI * 2,
          sloshAmp: 0.35,
          bubbles: Array.from({ length: 5 }, () => ({
            x: (Math.random() - 0.5) * 16,
            y: Math.random() * 22,
            r: 1.1 + Math.random() * 1.4,
            vy: 14 + Math.random() * 16,
          })),
        });
      }
    }

    const initAnchor = getComposerAnchor();
    const balloons: BalloonUnit[] = archers.map((a, idx) => {
      const frac = archers.length > 1 ? idx / (archers.length - 1) - 0.5 : 0;
      return {
        index: idx,
        archerId: a.id,
        color: a.color,
        baseX: initAnchor.cx + frac * Math.min(440, initAnchor.w * 0.72),
        baseY: initAnchor.top - 140,
        x: initAnchor.cx + frac * Math.min(440, initAnchor.w * 0.72),
        y: initAnchor.top - 140,
        r: a.isKeystone ? 25 : 22,
        swayFreqX: 0.9 + Math.random() * 0.45,
        swayFreqY: 1.2 + Math.random() * 0.45,
        swayAmpX: 6 + Math.random() * 5,
        swayAmpY: 4 + Math.random() * 4,
        phase: Math.random() * Math.PI * 2,
        wobble: 0,
        bounceY: 0,
        popped: a.popped,
        isKeystone: a.isKeystone,
        shining: a.armed && !a.popped,
        shinePhase: Math.random() * Math.PI * 2,
        anchorOffsetRatio: frac * 0.72,
      };
    });

    // Simulation & Cinematic State
    let simTime = 0;
    let realElapsed = 0;
    let timeScale = 1.0;
    let targetTimeScale = 1.0;
    let hitstopTimer = 0;

    let cinemaActive = false;
    let cinemaArrowId: number | null = null;
    let cinemaBalloonIdx: number | null = null;
    let cinemaStartedAt = 0;
    let cinemaMinDist = Infinity;
    let camZoom = 1.0;
    let targetCamZoom = 1.0;
    let camX = W * 0.5;
    let camY = H * 0.5;
    let targetCamX = W * 0.5;
    let targetCamY = H * 0.5;
    let letterbox = 0;
    let camShake = 0;

    // Un-transformed composer layout rect (cached once, re-measured on resize — ZERO transform feedback loop!)
    let cachedBaseCx = W * 0.5;
    let cachedBaseCy = H - 64;
    let cachedBaseTop = H - 96;
    let cachedBaseW = Math.min(680, W - 280);
    let hasBaseRect = false;
    let mouseX = W * 0.5;
    let mouseY = H * 0.5;
    let draggingArcherIdx: number | null = null;
    let dragPointerId: number | null = null;
    let dragCurrent = { x: 0, y: 0 };
    let lastTap = { archerIdx: -1, time: 0, x: 0, y: 0 };
    let nextEquipAllowedAt = 0;

    // Prompt Box Drop Physics
    let liftY = 0;
    let liftVy = 0;
    let boxTilt = 0;
    let landed = false;
    let fadeTriggered = false;

    // EMA ETA State (page-weighted + stage-weighted, ignores cold-start warmup spike)
    const etaStats = loadEtaStats();
    let emaRate = 0;
    let lastWeightedProgress = 0;
    let smoothedEtaSec: number | null = null;
    let lastUiSyncAt = 0;
    let emaSaved = false;
    let parseDoneAt: number | null = null;
    let embedStartAt: number | null = null;
    let restoreStartAt: number | null = null;
    let warmupEndedAt: number | null = null;

    // Projectiles & FX
    let nextArrowId = 1;
    const arrows: BallisticArrow[] = [];
    const particles: PopParticle[] = [];
    const rings: ShockRing[] = [];
    const floatingTexts: FloatingText[] = [];
    const snappedStrings: SnappedString[] = [];

    const pendingTimers: number[] = [];
    const scheduleTimeout = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        const idx = pendingTimers.indexOf(id);
        if (idx !== -1) pendingTimers.splice(idx, 1);
        fn();
      }, ms);
      pendingTimers.push(id);
    };

    const resize = () => {
      hasBaseRect = false;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pr = canvas.parentElement?.getBoundingClientRect();
      W = Math.max(240, Math.round(pr?.width || window.innerWidth));
      H = Math.max(240, Math.round(pr?.height || window.innerHeight));
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      archers.forEach((a) => {
        const h = computeHome(a.side, a.slot);
        a.homeX = h.x;
        a.homeY = h.y;
      });
    };
    resize();
    window.addEventListener("resize", resize);
    const parentRo = canvas.parentElement ? new ResizeObserver(resize) : null;
    if (parentRo && canvas.parentElement) parentRo.observe(canvas.parentElement);

    const spawnEquipBurst = (x: number, y: number, color: string) => {
      rings.push({ x, y, r: 6, maxR: 52, color, alpha: 0.85, lineWidth: 2.2 });
      for (let i = 0; i < 12; i++) {
        const ang = (Math.PI * 2 * i) / 12 + Math.random() * 0.2;
        const spd = 60 + Math.random() * 90;
        particles.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          r: 1.8 + Math.random() * 2,
          color,
          alpha: 1,
          life: 0.45 + Math.random() * 0.25,
          maxLife: 0.7,
          gravity: 120,
          shape: "spark",
        });
      }
    };

    const spawnBalloonPop = (x: number, y: number, color: string, cinematic: boolean) => {
      rings.push({
        x,
        y,
        r: 8,
        maxR: cinematic ? 148 : 84,
        color,
        alpha: 0.95,
        lineWidth: cinematic ? 4 : 2.5,
      });
      if (cinematic) {
        rings.push({ x, y, r: 4, maxR: 96, color: "#ffffff", alpha: 0.9, lineWidth: 2 });
      }
      const count = cinematic ? 42 : 22;
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = (cinematic ? 120 : 80) + Math.random() * (cinematic ? 300 : 190);
        const isConfetti = i % 3 === 0;
        particles.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd - 40,
          r: isConfetti ? 3.5 : 2.2 + Math.random() * 3,
          color: isConfetti ? (i % 2 === 0 ? "#ffffff" : "#fde68a") : color,
          alpha: 1,
          life: 0.6 + Math.random() * 0.5,
          maxLife: 1.1,
          gravity: isConfetti ? 250 : 370,
          rot: Math.random() * Math.PI * 2,
          rotSpeed: (Math.random() - 0.5) * 14,
          shape: isConfetti ? "confetti" : "shard",
        });
      }
    };

    const triggerTickle = (a: ArcherUnit) => {
      a.tickleTimer = 1.0;
      a.idleEmote = null;
      a.sloshAmp = 1.35;
      if (!hiddenBgRef.current) soundFX.playGiggle();
      const words = ["hehe!", "ha!", "hihi!", "teehee!"];
      floatingTexts.push({
        x: a.x + (Math.random() - 0.5) * 16,
        y: a.y - 44,
        vy: -42,
        text: words[Math.floor(Math.random() * words.length)],
        color: "#fde68a",
        alpha: 1,
        life: 0.95,
        maxLife: 0.95,
      });
      for (let i = 0; i < 9; i++) {
        const ang = -Math.PI * 0.1 - Math.random() * Math.PI * 0.8;
        const spd = 48 + Math.random() * 82;
        particles.push({
          x: a.x,
          y: a.y - 12,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          r: 2 + Math.random() * 1.8,
          color: i % 2 === 0 ? "#fde68a" : a.color,
          alpha: 1,
          life: 0.5 + Math.random() * 0.25,
          maxLife: 0.75,
          gravity: 160,
          shape: "spark",
        });
      }
    };

    const fireArrow = (a: ArcherUnit, vx: number, vy: number, isManual: boolean) => {
      const bowX = a.x;
      const bowY = a.y;
      const balloon = balloons[a.index];
      const arrowId = nextArrowId++;

      const arrow: BallisticArrow = {
        id: arrowId,
        archerIndex: a.index,
        x: bowX,
        y: bowY,
        vx,
        vy,
        angle: Math.atan2(vy, vx),
        color: a.isKeystone ? KEYSTONE_GLOW : a.color,
        isManual,
        cinematic: false,
        trail: [{ x: bowX, y: bowY }],
        alive: true,
      };

      // GTA-style cinematic slow-mo killcam ONLY for manual shots with strict interior hit!
      if (isManual && balloon && !balloon.popped && !cinemaActive) {
        const pred = predictManualHit(bowX, bowY, vx, vy, balloon, simTime, W, H);
        if (pred.hit) {
          arrow.cinematic = true;
          cinemaActive = true;
          cinemaArrowId = arrowId;
          cinemaBalloonIdx = balloon.index;
          cinemaStartedAt = realElapsed;
          const bPos = getBalloonCenterAt(balloon, simTime);
          cinemaMinDist = Math.hypot(bowX - bPos.x, bowY - bPos.y);
          targetTimeScale = 0.16;
          if (!hiddenBgRef.current) soundFX.playSlowMoDrop();
        }
      }

      if (!hiddenBgRef.current) soundFX.playArrowRelease(a.isKeystone || arrow.cinematic);
      arrows.push(arrow);
      a.recoil = 1;
      a.drawAmount = 0;
    };

    const popBalloon = (b: BalloonUnit, impactX: number, impactY: number, cinematic: boolean) => {
      if (b.popped) return;
      b.popped = true;
      b.shining = false;

      const anc = getComposerAnchor();
      const anchorX = anc.cx + b.anchorOffsetRatio * anc.w;
      const anchorY = anc.top + 2;
      snappedStrings.push({
        x1: impactX,
        y1: impactY,
        x2: anchorX,
        y2: anchorY,
        life: 0.45,
        maxLife: 0.45,
        color: b.color,
      });

      boxTilt += (impactX < anc.cx ? -1 : 1) * (cinematic ? 4.2 : 2.8);
      spawnBalloonPop(impactX, impactY, b.isKeystone ? KEYSTONE_GOLD : b.color, cinematic);
      const poppedSoFar = balloons.filter((x) => x.popped).length;
      if (!hiddenBgRef.current) soundFX.playBalloonPop(poppedSoFar);

      if (cinematic) {
        hitstopTimer = PHYSICS.HITSTOP_DURATION;
        camShake = 11;
        cinemaActive = false;
        cinemaArrowId = null;
        cinemaBalloonIdx = null;
        targetTimeScale = 1.0;
      } else {
        camShake = Math.max(camShake, 3.2);
      }

      // Play one of 6 Victory Emotes BEFORE leaping off platform
      const owner = archers[b.index];
      if (owner && !owner.popped) {
        owner.popped = true;
        owner.idleEmote = null;
        const vEmote = VICTORY_EMOTES[Math.floor(Math.random() * VICTORY_EMOTES.length)];
        owner.victoryEmote = vEmote;
        owner.victoryTimer = vEmote.duration;
        if (!hiddenBgRef.current) soundFX.playVictory();
      }
    };

    const getArcherAt = (x: number, y: number, radius = 50): ArcherUnit | null => {
      let best: ArcherUnit | null = null;
      let bestDist = radius;
      for (const a of archers) {
        if (a.gone || a.leaving) continue;
        const d = Math.hypot(x - a.x, y - a.y);
        if (d < bestDist) {
          bestDist = d;
          best = a;
        }
      }
      return best;
    };

    const getDragLaunchVector = (a: ArcherUnit) => {
      const bowX = a.x;
      const bowY = a.y;
      const rawDx = bowX - dragCurrent.x;
      const rawDy = bowY - dragCurrent.y;
      const dist = Math.hypot(rawDx, rawDy);
      const clamped = Math.min(PHYSICS.MAX_DRAG, dist);
      const ratio = Math.min(1, clamped / PHYSICS.MAX_DRAG);
      const angle = dist > 0.001 ? Math.atan2(rawDy, rawDx) : -Math.PI * 0.5;
      const speed = PHYSICS.MIN_SPEED + ratio * (PHYSICS.MAX_SPEED - PHYSICS.MIN_SPEED);
      return {
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        angle,
        ratio,
        dist,
        speed,
      };
    };

    const onPointerDown = (e: PointerEvent) => {
      if (hiddenBgRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      mouseX = x;
      mouseY = y;

      const hit = getArcherAt(x, y, 52);
      if (!hit) return;

      // Double-tap / double-click triggers tickle ONLY (does NOT shoot or enter manual aim)
      const now = performance.now();
      const isDoubleTap =
        lastTap.archerIdx === hit.index &&
        now - lastTap.time < 340 &&
        Math.hypot(x - lastTap.x, y - lastTap.y) < 30;

      if (isDoubleTap) {
        lastTap = { archerIdx: -1, time: 0, x: 0, y: 0 };
        draggingArcherIdx = null;
        dragPointerId = null;
        hit.drawAmount = 0;
        triggerTickle(hit);
        return;
      }

      lastTap = { archerIdx: hit.index, time: now, x, y };

      // Hold & drag on any bow-equipped archer enters PER-ARCHER Manual Mode (others stay Auto!)
      if (hit.armed && !hit.popped) {
        draggingArcherIdx = hit.index;
        dragPointerId = e.pointerId;
        dragCurrent = { x, y };
        hit.idleEmote = null;
        hit.manualUntil = realElapsed + PHYSICS.MANUAL_TIMEOUT;
        try {
          canvas.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      mouseX = x;
      mouseY = y;

      // Dragging updates aim + bow stretch SFX (per-archer only)
      if (draggingArcherIdx !== null && e.pointerId === dragPointerId) {
        dragCurrent = { x, y };
        const a = archers[draggingArcherIdx];
        if (a && a.armed && !a.popped) {
          a.manualUntil = realElapsed + PHYSICS.MANUAL_TIMEOUT;
          const vec = getDragLaunchVector(a);
          a.aimAngle = vec.angle;
          a.drawAmount = vec.ratio;
          if (vec.dist > PHYSICS.MIN_DRAG && !hiddenBgRef.current) {
            soundFX.playStretch(vec.ratio);
          }
        }
        canvas.style.cursor = "grabbing";
        return;
      }

      // Hover ONLY tracks eyes (NO hover-tickle)
      const hovered = getArcherAt(x, y, 48);
      canvas.style.cursor = hovered && hovered.armed && !hovered.popped ? "grab" : "default";
    };

    const endDrag = (e: PointerEvent) => {
      if (draggingArcherIdx === null || e.pointerId !== dragPointerId) return;
      const a = archers[draggingArcherIdx];
      draggingArcherIdx = null;
      dragPointerId = null;
      canvas.style.cursor = "default";

      if (a && a.armed && !a.popped) {
        const vec = getDragLaunchVector(a);
        if (vec.dist >= PHYSICS.MIN_DRAG) {
          fireArrow(a, vec.vx, vec.vy, true);
          a.manualUntil = realElapsed + PHYSICS.MANUAL_TIMEOUT;
        } else {
          a.drawAmount = 0;
        }
      }
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);

    // Draw helpers — exact tmp_theatre_v2_ref.html capsule-torso + circular-head archer renderer
    // with explicit Light + Dark contrast palettes.
    const drawPlatformAndArcher = (a: ArcherUnit, nowMs: number, isLight: boolean) => {
      const dir = a.side === "left" ? 1 : -1;
      const px = a.homeX;
      const py = a.homeY + 26;

      // 1. Floating Glassmorphic Platform (from tmp_theatre_v2_ref.html)
      ctx.save();
      ctx.translate(px, py);
      const platW = 86;
      const platH = 14;
      const dimmed = a.gone;

      // Platform under-glow
      const glow = ctx.createRadialGradient(0, 4, 4, 0, 4, 52);
      glow.addColorStop(0, dimmed ? (isLight ? "rgba(4,120,87,0.16)" : "rgba(52,211,153,0.14)") : `${a.color}3d`);
      glow.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.ellipse(0, 6, 52, 16, 0, 0, Math.PI * 2);
      ctx.fill();

      // Frosted platform slab
      ctx.fillStyle = isLight
        ? dimmed
          ? "rgba(16, 185, 129, 0.18)"
          : "rgba(255, 255, 255, 0.86)"
        : dimmed
          ? "rgba(15, 23, 42, 0.42)"
          : "rgba(22, 31, 52, 0.78)";
      ctx.strokeStyle = isLight
        ? dimmed
          ? "rgba(4, 120, 87, 0.65)"
          : "rgba(51, 65, 85, 0.35)"
        : dimmed
          ? "rgba(52, 211, 153, 0.35)"
          : "rgba(255, 255, 255, 0.18)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(-platW * 0.5, 0, platW, platH, 7);
      ctx.fill();
      ctx.stroke();

      // Completed emerald checkmark badge when archer has left
      if (dimmed) {
        ctx.fillStyle = isLight ? "rgba(16, 185, 129, 0.22)" : "rgba(16, 185, 129, 0.18)";
        ctx.strokeStyle = isLight ? "#047857" : "#34d399";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(0, -14, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.strokeStyle = isLight ? "#047857" : "#6ee7b7";
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(-4.5, -14);
        ctx.lineTo(-1, -10.5);
        ctx.lineTo(5, -17.5);
        ctx.stroke();
      }

      // Label under platform
      ctx.font = '600 9.5px "JetBrains Mono", monospace';
      ctx.textAlign = "center";
      ctx.fillStyle = isLight
        ? dimmed
          ? "#047857"
          : "#0f172a"
        : dimmed
          ? "rgba(110, 231, 183, 0.85)"
          : "rgba(203, 213, 225, 0.88)";
      ctx.fillText(a.label, 0, 28);
      ctx.restore();

      if (a.gone) return;

      // 2. Draw v2 Capsule-Torso + Circular-Head Archer (feet anchored on platform top at y + 26)
      ctx.save();
      let offsetX = 0;
      let offsetY = 0;
      let rotation = 0;
      let scaleX = 1 + a.landSquash * 0.12;
      let scaleY = 1 - a.landSquash * 0.1;
      let alpha = 1;
      let bowTossY = 0;

      // Leaving platform graceful arc & fade
      if (a.leaving) {
        const p = a.leaveProgress;
        offsetX = a.leaveDir * p * 115;
        offsetY = -Math.sin(p * Math.PI) * 72 + p * p * 35;
        rotation = a.leaveDir * p * 0.65;
        alpha = Math.max(0, 1 - p * 1.15);
      }

      // Tickle wiggle / squash-stretch
      if (a.tickleTimer > 0) {
        const t = a.tickleTimer * 26;
        offsetX += Math.sin(t) * 4.5;
        scaleX *= 1 + Math.sin(t * 1.2) * 0.12;
        scaleY *= 1 - Math.sin(t * 1.2) * 0.12;
        offsetY += -Math.abs(Math.sin(t * 0.6)) * 6;
      }

      // 6 Victory Emotes
      if (a.victoryEmote) {
        const p = 1 - a.victoryTimer / a.victoryEmote.duration;
        const id = a.victoryEmote.id;
        if (id === "backflip") {
          offsetY -= Math.sin(p * Math.PI) * 62;
          rotation = -p * Math.PI * 2;
        } else if (id === "fist_pump") {
          offsetY -= Math.abs(Math.sin(p * Math.PI * 3)) * 22;
          scaleY *= 1 + Math.sin(p * Math.PI * 6) * 0.08;
        } else if (id === "theatrical_bow") {
          rotation = Math.sin(p * Math.PI) * 0.48 * dir;
          offsetY += Math.sin(p * Math.PI) * 5;
        } else if (id === "salute_spin") {
          if (p < 0.55) {
            scaleX *= Math.cos((p / 0.55) * Math.PI * 2);
            offsetY -= Math.sin((p / 0.55) * Math.PI) * 18;
          }
        } else if (id === "victory_jig") {
          offsetX += Math.sin(p * Math.PI * 4) * 14;
          offsetY -= Math.abs(Math.sin(p * Math.PI * 4)) * 12;
        } else if (id === "bow_toss") {
          bowTossY = -Math.sin(p * Math.PI) * 54;
          offsetY -= Math.sin(p * Math.PI) * 8;
        }
      }

      // 6 Idle Emotes
      if (a.idleEmote && !a.victoryEmote && a.tickleTimer <= 0) {
        const p = 1 - a.idleEmoteTimer / a.idleEmote.duration;
        const id = a.idleEmote.id;
        if (id === "stretch") {
          scaleY *= 1 + Math.sin(p * Math.PI) * 0.14;
          scaleX *= 1 - Math.sin(p * Math.PI) * 0.07;
        } else if (id === "foot_tap") {
          offsetY -= Math.abs(Math.sin(p * Math.PI * 6)) * 2.5;
        } else if (id === "head_bob") {
          offsetY += Math.sin(p * Math.PI * 6) * 3.5;
          rotation = Math.sin(p * Math.PI * 3) * 0.08;
        }
      }

      ctx.globalAlpha = alpha;
      ctx.translate(a.x + offsetX - dir * a.recoil * 4, a.y + 26 + offsetY);
      ctx.rotate(rotation);
      ctx.scale(scaleX, scaleY);

      // Per-archer 3.5s manual countdown ring around ONLY the interacted archer
      const manualRem = a.manualUntil - realElapsed;
      if (manualRem > 0 && !a.popped && !a.leaving) {
        const frac = Math.max(0, Math.min(1, manualRem / PHYSICS.MANUAL_TIMEOUT));
        ctx.save();
        ctx.strokeStyle = isLight ? "rgba(180,83,9,0.22)" : "rgba(251,191,36,0.22)";
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.arc(0, -30, 36, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = isLight ? "#b45309" : "#fbbf24";
        ctx.lineWidth = 2.6;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(0, -30, 36, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
        ctx.stroke();
        ctx.restore();
      }

      // Little legs (v2 silhouette)
      ctx.strokeStyle = isLight ? "#1e293b" : "#cbd5e1";
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      const tapOffset = a.idleEmote?.id === "foot_tap" ? Math.abs(Math.sin(nowMs * 0.016)) * 4 : 0;
      ctx.beginPath();
      ctx.moveTo(-6, -12);
      ctx.lineTo(-7, -1);
      ctx.moveTo(6, -12);
      ctx.lineTo(7, -1 - tapOffset);
      ctx.stroke();

      // Translucent Capsule Torso with Animated Sloshing Liquid (v2 silhouette)
      const torsoW = 24;
      const torsoH = 30;
      const torsoY = -40;

      ctx.save();
      ctx.beginPath();
      ctx.roundRect(-torsoW * 0.5, torsoY, torsoW, torsoH, 11);
      ctx.clip();

      // Empty capsule glass interior (frosted white in light mode, deep obsidian in dark mode)
      ctx.fillStyle = isLight ? "rgba(255, 255, 255, 0.84)" : "rgba(15, 23, 42, 0.78)";
      ctx.fillRect(-torsoW * 0.5, torsoY, torsoW, torsoH);

      // Sloshing liquid fill (0..100%)
      if (a.fill > 0.01) {
        const fillH = torsoH * a.fill;
        const surfaceY = torsoY + torsoH - fillH;
        ctx.beginPath();
        ctx.moveTo(-torsoW * 0.5, torsoY + torsoH);
        for (let lx = -torsoW * 0.5; lx <= torsoW * 0.5; lx += 3) {
          const wave = Math.sin(lx * 0.35 + simTime * 5.2 + a.index) * (a.fill < 0.99 ? 2.2 : 0.7);
          ctx.lineTo(lx, surfaceY + wave);
        }
        ctx.lineTo(torsoW * 0.5, torsoY + torsoH);
        ctx.closePath();

        const liqGrad = ctx.createLinearGradient(0, surfaceY, 0, torsoY + torsoH);
        liqGrad.addColorStop(0, a.cached ? "#3b82f6" : a.color);
        liqGrad.addColorStop(1, a.cached ? "#1d4ed8" : isLight ? `${a.color}dd` : "#0f172a");
        ctx.fillStyle = liqGrad;
        ctx.fill();

        // Micro-bubbles inside liquid
        ctx.fillStyle = isLight ? "rgba(255,255,255,0.72)" : "rgba(255,255,255,0.45)";
        for (const bub of a.bubbles) {
          const by = torsoY + torsoH - (bub.y / 42) * fillH;
          if (by > surfaceY + 2) {
            ctx.beginPath();
            ctx.arc(bub.x * 0.55, by, bub.r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      ctx.restore();

      // Capsule glass rim
      ctx.strokeStyle = a.armed
        ? isLight
          ? a.isKeystone
            ? "#b45309"
            : "#0f172a"
          : a.color
        : isLight
          ? "#1e293b"
          : "rgba(255,255,255,0.32)";
      ctx.lineWidth = a.armed ? 1.9 : 1.35;
      ctx.beginPath();
      ctx.roundRect(-torsoW * 0.5, torsoY, torsoW, torsoH, 11);
      ctx.stroke();

      // Circular Head (v2 silhouette)
      const headY = -50;
      ctx.fillStyle = isLight ? "#f8fafc" : "#e2e8f0";
      ctx.beginPath();
      ctx.arc(0, headY, 11, 0, Math.PI * 2);
      ctx.fill();
      if (isLight) {
        ctx.strokeStyle = "#1e293b";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      // Eyes (Laughing ^ ^ when tickled, blink, or smooth cursor tracking)
      if (a.tickleTimer > 0) {
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 1.9;
        ctx.beginPath();
        ctx.arc(-4, headY + 1, 2.6, Math.PI * 1.1, Math.PI * 1.9);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(4, headY + 1, 2.6, Math.PI * 1.1, Math.PI * 1.9);
        ctx.stroke();
      } else if (a.blinkDuration > 0 || a.hopT < 0.08) {
        ctx.strokeStyle = "#0f172a";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(-6, headY);
        ctx.lineTo(-2, headY);
        ctx.moveTo(2, headY);
        ctx.lineTo(6, headY);
        ctx.stroke();
      } else {
        [-4, 4].forEach((ex) => {
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(ex, headY, 2.9, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#0f172a";
          ctx.beginPath();
          ctx.arc(ex + a.eyeOffsetX * 0.6, headY + a.eyeOffsetY * 0.6, 1.55, 0, Math.PI * 2);
          ctx.fill();
        });
      }

      // Idle Wave / Arrow Twirl props
      if (a.idleEmote?.id === "wave") {
        const wAng = Math.sin(nowMs * 0.014) * 0.45;
        ctx.save();
        ctx.translate(12, -32);
        ctx.rotate(-0.8 + wAng);
        ctx.strokeStyle = isLight ? "#1e293b" : "#e2e8f0";
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(10, -8);
        ctx.stroke();
        ctx.restore();
      } else if (a.idleEmote?.id === "arrow_twirl") {
        ctx.save();
        ctx.translate(-16, -28);
        ctx.rotate(nowMs * 0.011);
        ctx.strokeStyle = isLight ? "#1e293b" : a.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(-10, 0);
        ctx.lineTo(10, 0);
        ctx.stroke();
        ctx.restore();
      }

      // Centered Glowing Energy Bow (from tmp_theatre_v2_ref.html)
      if (a.armed && (!a.popped || a.victoryEmote?.id === "bow_toss")) {
        ctx.save();
        ctx.translate(0, -26 + bowTossY);
        ctx.rotate(a.victoryEmote ? -Math.PI * 0.5 + (bowTossY !== 0 ? nowMs * 0.01 : 0) : a.aimAngle);

        const flex = a.drawAmount * 6.5;
        const pullX = -10 - a.drawAmount * 14;

        // Bowstring
        ctx.strokeStyle = isLight ? "rgba(15,23,42,0.85)" : "rgba(255,255,255,0.85)";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(6 - flex * 0.4, -17);
        ctx.lineTo(pullX, 0);
        ctx.lineTo(6 - flex * 0.4, 17);
        ctx.stroke();

        // Bow limbs
        ctx.strokeStyle = a.isKeystone
          ? isLight
            ? "#b45309"
            : KEYSTONE_GOLD
          : isLight
            ? "#1e293b"
            : a.color;
        ctx.shadowColor = a.isKeystone ? KEYSTONE_GOLD : a.color;
        ctx.shadowBlur = isLight ? 4 : 10 + a.equipFlash * 16;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(6 - flex * 0.4, -17);
        ctx.quadraticCurveTo(18 - flex * 0.3, 0, 6 - flex * 0.4, 17);
        ctx.stroke();
        ctx.shadowBlur = 0;

        // Nocked arrow when drawing
        if (a.drawAmount > 0.04) {
          ctx.strokeStyle = isLight ? "#0f172a" : "#ffffff";
          ctx.lineWidth = 2.1;
          ctx.beginPath();
          ctx.moveTo(pullX, 0);
          ctx.lineTo(pullX + 26, 0);
          ctx.stroke();
          ctx.fillStyle = a.isKeystone ? (isLight ? "#b45309" : KEYSTONE_GOLD) : a.color;
          ctx.beginPath();
          ctx.moveTo(pullX + 30, 0);
          ctx.lineTo(pullX + 23, -3.5);
          ctx.lineTo(pullX + 23, 3.5);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }

      // Upright floating Emote Badge (high-contrast dark pill in both modes)
      const activeEmote = a.victoryEmote || a.idleEmote;
      if (activeEmote && !a.leaving) {
        ctx.save();
        ctx.rotate(-rotation);
        const badgeY = -74;
        ctx.font = '600 10px "Inter", system-ui, sans-serif';
        const tw = ctx.measureText(activeEmote.badge).width + 14;
        ctx.fillStyle = a.victoryEmote ? "rgba(120, 53, 15, 0.92)" : "rgba(15, 23, 42, 0.92)";
        ctx.strokeStyle = a.victoryEmote ? "rgba(251, 191, 36, 0.9)" : "rgba(148, 163, 184, 0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(-tw * 0.5, badgeY - 10, tw, 18, 9);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = a.victoryEmote ? "#fef3c7" : "#f8fafc";
        ctx.textAlign = "center";
        ctx.fillText(activeEmote.badge, 0, badgeY + 2.5);
        ctx.restore();
      }

      ctx.restore();
    };

    const drawAimingGuides = (isLight: boolean) => {
      if (draggingArcherIdx === null) return;
      const a = archers[draggingArcherIdx];
      if (!a || !a.armed || a.popped) return;
      const vec = getDragLaunchVector(a);
      if (vec.dist < PHYSICS.MIN_DRAG * 0.6) return;

      const bowX = a.x;
      const bowY = a.y;
      const r = vec.ratio;
      const mainRgb = isLight
        ? r < 0.5
          ? "79, 70, 229"   // deep indigo
          : r < 0.85
            ? "180, 83, 9"  // deep amber
            : "15, 23, 42"  // crisp slate
        : r < 0.5
          ? "34, 211, 238"
          : r < 0.85
            ? "251, 191, 36"
            : "254, 243, 199";

      // 3-layer parabolic guiding trajectory trails with high-contrast halo on light mode
      [-0.055, 0.055, 0].forEach((offset) => {
        const isMain = offset === 0;
        const ang = vec.angle + offset;
        const vx = Math.cos(ang) * vec.speed;
        const vy = Math.sin(ang) * vec.speed;
        const dots = isMain ? 18 : 11;
        for (let i = 1; i <= dots; i++) {
          const t = i * (isMain ? 0.042 : 0.045);
          const px = bowX + vx * t;
          const py = bowY + vy * t + 0.5 * PHYSICS.GRAVITY * t * t;
          const fade = 1 - i / (dots + 2);
          const rad = isMain ? 2.8 * fade + 1.1 : 1.5;

          if (isLight && isMain) {
            ctx.beginPath();
            ctx.arc(px, py, rad + 1.6, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(255,255,255,${(fade * 0.92).toFixed(2)})`;
            ctx.fill();
          }

          ctx.beginPath();
          ctx.arc(px, py, rad, 0, Math.PI * 2);
          ctx.fillStyle = isMain
            ? `rgba(${mainRgb}, ${(fade * 0.96).toFixed(2)})`
            : isLight
              ? `rgba(30, 41, 59, ${(fade * 0.35).toFixed(2)})`
              : `rgba(255, 255, 255, ${(fade * 0.24).toFixed(2)})`;
          ctx.fill();
        }
      });

      // Live angle° & speed% telemetry pill (crisp dark pill, bright text)
      const deg = Math.round((-vec.angle * 180) / Math.PI);
      const pct = Math.round(vec.ratio * 100);
      const label = `${deg}° • ${pct}%`;
      ctx.save();
      ctx.font = "600 10.5px JetBrains Mono, monospace";
      const lw = ctx.measureText(label).width + 14;
      const lx = bowX;
      const ly = bowY + 32;
      ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
      ctx.strokeStyle = isLight ? "rgba(255,255,255,0.6)" : "rgba(255,255,255,0.22)";
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.roundRect(lx - lw * 0.5, ly - 10, lw, 20, 7);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = r < 0.5 ? "#67e8f9" : r < 0.85 ? "#fcd34d" : "#fef9c3";
      ctx.textAlign = "center";
      ctx.fillText(label, lx, ly + 3.5);
      ctx.restore();
    };

    let raf = 0;
    let last = performance.now();
    let pageVisible = !document.hidden;

    const onVisibility = () => {
      pageVisible = !document.hidden;
      if (pageVisible && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      } else if (!pageVisible && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const frame = (now: number) => {
      raf = 0;
      if (!pageVisible) return;
      const realDt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      realElapsed += realDt;

      // Hit-stop freeze frame (does NOT stop backend polling/state!)
      if (hitstopTimer > 0) {
        hitstopTimer -= realDt;
        camShake = Math.max(0, camShake - realDt * 22);
        raf = requestAnimationFrame(frame);
        return;
      }

      const tsLerp = cinemaActive ? 10 : 5.5;
      timeScale += (targetTimeScale - timeScale) * Math.min(1, realDt * tsLerp);
      const dt = realDt * timeScale;
      simTime += dt;

      // Manual mode is STRICTLY per-archer (handled via a.manualUntil in each archer's loop)

      // Track real backend phase transitions for stage-weighted ETA
      const st = ingestRef.current;
      const stage = st.currentStage ?? "warmup";
      if (stage !== "warmup" && warmupEndedAt === null) warmupEndedAt = realElapsed;
      if (st.phase === "embed_index" && embedStartAt === null) {
        embedStartAt = realElapsed;
        if (parseDoneAt === null) parseDoneAt = realElapsed;
      }
      if (st.phase === "llm_restore" && restoreStartAt === null) {
        restoreStartAt = realElapsed;
        if (parseDoneAt === null) parseDoneAt = realElapsed;
      }

      const ingestFinished = !st.active || st.phase === "complete";
      const isFullyReady = ingestFinished && llmRef.current;

      // Refresh page weights as soon as backend preinspection sends pages_by_file
      let totalPages = 0;
      let weightedDonePages = 0;
      for (const a of archers) {
        if (!a.isKeystone) {
          a.pageWeight = getBucketPageWeight(a.paperIds, a.totalSize, st);
          totalPages += a.pageWeight;
        }
      }
      totalPages = Math.max(1, totalPages);

      const docArchers = archers.filter((a) => !a.isKeystone);
      docArchers.forEach((a) => {
        const matched = a.paperIds.map((pid) => st.papers[pid]).filter(Boolean);
        const doneCount = matched.filter(
          (p) => p.phase === "parsed" || p.phase === "embed_index" || p.phase === "delta_skip"
        ).length;
        const activeCount = matched.filter((p) => p.phase === "ast_build").length;
        const allCached =
          matched.length === a.paperIds.length &&
          matched.length > 0 &&
          matched.every((p) => p.phase === "delta_skip");
        if (allCached) a.cached = true;

        const realFrac =
          ingestFinished || doneCount >= a.paperIds.length
            ? 1
            : (doneCount + activeCount * 0.45) / Math.max(1, a.paperIds.length);
        weightedDonePages += a.pageWeight * realFrac;
      });

      // Real granular embedding progress from backend SSE (`embed_progress`)
      const embUnits = st.embeddedUnits ?? 0;
      const totUnits = st.totalUnits ?? 0;
      const embFiles = st.embeddedFiles ?? 0;
      const totEmbFiles = Math.max(1, st.totalEmbedFiles ?? files.length);
      const embedRealFrac =
        ingestFinished || st.phase === "llm_restore" || st.phase === "graph_links"
          ? 1
          : totUnits > 0
            ? Math.min(0.98, embUnits / totUnits)
            : embFiles > 0
              ? Math.min(0.98, embFiles / totEmbFiles)
              : st.phase === "embed_index" && embedStartAt !== null
                ? Math.min(0.18, (realElapsed - embedStartAt) * 0.025)
                : 0;

      // Stage-weighted + page-weighted progress (0..1):
      // warmup 4% | parse_ocr 48% | embed 42% | graph_links 4% | ready 2%
      const parseFrac = Math.min(1, weightedDonePages / totalPages);
      const warmupFrac = stage === "warmup" ? Math.min(0.9, realElapsed / 3.0) : 1;
      const graphFrac =
        ingestFinished || st.phase === "llm_restore"
          ? 1
          : st.phase === "graph_links" || stage === "graph_links"
            ? 0.55
            : 0;
      const readyFrac = isFullyReady
        ? 1
        : st.phase === "llm_restore" && restoreStartAt !== null
          ? Math.min(0.9, 1 - Math.exp(-(realElapsed - restoreStartAt) / Math.max(4, etaStats.llmRestoreSec)))
          : 0;

      const weightedProgress =
        STAGE_WEIGHTS.warmup * warmupFrac +
        STAGE_WEIGHTS.parse_ocr * parseFrac +
        STAGE_WEIGHTS.embed * embedRealFrac +
        STAGE_WEIGHTS.graph_links * graphFrac +
        STAGE_WEIGHTS.ready * readyFrac;

      // Ignore initial cold-start warmup spike when updating EMA rate
      if (realElapsed > 2.2 && warmupEndedAt !== null && weightedProgress < 0.995) {
        const instantRate = (weightedProgress - lastWeightedProgress) / Math.max(0.001, realDt);
        if (instantRate > 0 && instantRate < 0.35) {
          const alpha = 0.04;
          emaRate = emaRate === 0 ? instantRate : emaRate * (1 - alpha) + instantRate * alpha;
        }
      }
      lastWeightedProgress = Math.max(lastWeightedProgress, weightedProgress);

      // Compute monotonic, steady ETA (no hanging at ~4s!)
      if (isFullyReady) {
        smoothedEtaSec = 0;
      } else if (emaRate > 0.0005) {
        const rawEta = Math.max(1.0, (1 - lastWeightedProgress) / emaRate);
        if (smoothedEtaSec === null) {
          smoothedEtaSec = rawEta;
        } else {
          smoothedEtaSec =
            rawEta < smoothedEtaSec
              ? smoothedEtaSec + (rawEta - smoothedEtaSec) * Math.min(1, realDt * 0.42)
              : smoothedEtaSec + (rawEta - smoothedEtaSec) * Math.min(1, realDt * 0.2);
        }
      } else {
        const estParseSec = totalPages * etaStats.secPerPage + files.length * etaStats.secPerPdfBase;
        const estEmbedSec = Math.max(8, totalPages * etaStats.embedSecPerPage * 2.2);
        const totalEst = estParseSec + estEmbedSec + etaStats.llmRestoreSec;
        smoothedEtaSec = Math.max(2, totalEst - realElapsed);
      }

      if (isFullyReady && !emaSaved && realElapsed > 2.0) {
        emaSaved = true;
        const a = 0.28;
        const actualParse = parseDoneAt ?? realElapsed * 0.52;
        const actualRestore = restoreStartAt !== null ? Math.max(2, realElapsed - restoreStartAt) : etaStats.llmRestoreSec;
        const prev = loadEtaStats();
        saveEtaStats({
          secPerPage: prev.secPerPage * (1 - a) + Math.max(0.05, actualParse / totalPages) * a,
          secPerPdfBase: prev.secPerPdfBase * (1 - a) + Math.max(0.4, (actualParse * 0.25) / Math.max(1, files.length)) * a,
          embedSecPerPage: prev.embedSecPerPage,
          llmRestoreSec: prev.llmRestoreSec * (1 - a) + Math.max(3, actualRestore) * a,
        });
      }

      // Sync lightweight HUD React state (~8Hz)
      if (now - lastUiSyncAt > 125) {
        lastUiSyncAt = now;
        setProgressPct(Math.min(100, Math.round(lastWeightedProgress * 100)));
        setEtaRemainingSec(smoothedEtaSec !== null ? Math.max(0, Math.ceil(smoothedEtaSec)) : null);
        setHudMode(cinemaActive ? "slowmo" : "auto");
      }

      // Update Archers (randomized parallel fill, bow equip, eyes, emotes, auto-shooting)
      for (const a of archers) {
        const b = balloons[a.index];

        // Hop onto floating platform
        if (realElapsed > a.hopDelay && a.hopT < 1) {
          if (!a.hopSoundPlayed) {
            a.hopSoundPlayed = true;
            if (!hiddenBgRef.current) soundFX.playFigurineHop(a.slot);
          }
          const prev = a.hopT;
          a.hopT = Math.min(1, a.hopT + realDt / 0.72);
          if (prev < 1 && a.hopT >= 1) {
            a.landSquash = 1;
            a.sloshAmp = 1.1;
          }
        }
        a.landSquash *= Math.pow(0.015, realDt);

        if (!a.leaving && !a.gone) {
          const ease = 1 - Math.pow(1 - a.hopT, 3);
          const arcY = Math.sin(a.hopT * Math.PI) * -58;
          a.x = a.originX + (a.homeX - a.originX) * ease;
          a.y = a.originY + (a.homeY - a.originY) * ease + arcY;
        }

        // Milestone-staggered continuous fill across the ENTIRE run (0% -> 94%):
        // 3-4 shuffled archers fill in parallel from second 1; bows equip steadily starting at P ~ 8-10%!
        if (!a.armed) {
          if (a.isKeystone) {
            const nonKeyDone = docArchers.every((d) => d.popped || d.armed);
            a.targetFill = isFullyReady
              ? 1
              : st.phase === "graph_links" || stage === "graph_links"
                ? 0.72
                : nonKeyDone
                  ? 0.85
                  : Math.min(0.65, lastWeightedProgress * 0.7);
          } else {
            const nDocs = Math.max(1, docArchers.length);
            const k = a.orderRank;
            const jitter = (((k * 37) % 11) / 10 - 0.5) * 0.03; // deterministic +/-0.015
            const endK = Math.max(0.06, Math.min(0.95, ((k + 1) / (nDocs + 1)) * 0.94 + jitter));
            const startK = Math.max(0, endK - 0.28);
            const spanK = Math.max(0.08, endK - startK);
            const rawTarget = (lastWeightedProgress - startK) / spanK;
            a.targetFill = ingestFinished ? 1 : Math.max(0.04, Math.min(1, rawTarget));
          }

          const fillLerp = a.targetFill >= 1 ? 4.2 : 2.6;
          const prevFill = a.fill;
          a.fill = Math.min(1, a.fill + (a.targetFill - a.fill) * Math.min(1, dt * fillLerp));
          if (a.fill - prevFill > 0.004) a.sloshAmp = Math.min(1.3, a.sloshAmp + 0.1);

          // Equip bow immediately upon hitting 100% (staggered ~0.5s during fast bursts)
          const readyToEquip = a.isKeystone ? isFullyReady && a.fill >= 0.94 : a.fill >= 0.985;
          if (readyToEquip && a.hopT >= 0.8 && (a.isKeystone || ingestFinished || realElapsed >= nextEquipAllowedAt)) {
            a.fill = 1;
            a.armed = true;
            a.equipFlash = 1;
            a.bowEquip = 1;
            b.shining = true;
            if (!a.isKeystone) nextEquipAllowedAt = realElapsed + 0.5;
            spawnEquipBurst(a.x, a.y - 2, a.color);
            if (!hiddenBgRef.current) soundFX.playEquip(a.index * 0.25);
          }
        }

        if (a.equipFlash > 0) a.equipFlash = Math.max(0, a.equipFlash - realDt * 2.4);
        if (a.tickleTimer > 0) a.tickleTimer = Math.max(0, a.tickleTimer - realDt);
        a.recoil = Math.max(0, a.recoil - realDt * 3.8);
        a.sloshPhase += dt * 4.8;
        a.sloshAmp = Math.max(0.2, a.sloshAmp * Math.pow(0.3, dt));

        for (const bub of a.bubbles) {
          bub.y += bub.vy * dt;
          if (bub.y > a.fill * 40) {
            bub.y = 2;
            bub.x = (Math.random() - 0.5) * 16;
          }
        }

        // Smooth hover eye-tracking + blink
        a.blinkTimer -= realDt;
        if (a.blinkTimer <= 0) {
          a.blinkDuration = 0.13;
          a.blinkTimer = 2.4 + Math.random() * 3.6;
        }
        if (a.blinkDuration > 0) a.blinkDuration -= realDt;

        const lookAng = Math.atan2(mouseY - (a.y - 7), mouseX - a.x);
        const lookDist = Math.min(1.85, Math.hypot(mouseX - a.x, mouseY - (a.y - 7)) * 0.012);
        a.eyeOffsetX += (Math.cos(lookAng) * lookDist - a.eyeOffsetX) * Math.min(1, realDt * 14);
        a.eyeOffsetY += (Math.sin(lookAng) * lookDist - a.eyeOffsetY) * Math.min(1, realDt * 14);

        // Victory emote -> leap off platform
        if (a.victoryEmote) {
          a.victoryTimer -= dt;
          if (a.victoryTimer <= 0) {
            a.victoryEmote = null;
            a.leaving = true;
            a.leaveProgress = 0;
          }
          continue;
        }
        if (a.leaving && !a.gone) {
          a.leaveProgress += dt * 1.15;
          if (a.leaveProgress >= 1) a.gone = true;
          continue;
        }

        // Idle Emotes (6 cycled randomly)
        const isDragged = draggingArcherIdx === a.index;
        if (!isDragged && a.tickleTimer <= 0 && a.autoState !== "drawing" && !a.popped) {
          if (a.idleEmote) {
            a.idleEmoteTimer -= dt;
            if (a.idleEmoteTimer <= 0) {
              a.idleEmote = null;
              a.nextIdleEmoteIn = 2.4 + Math.random() * 3.6;
            }
          } else {
            a.nextIdleEmoteIn -= dt;
            if (a.nextIdleEmoteIn <= 0) {
              const pool = a.armed ? IDLE_EMOTES : IDLE_EMOTES.filter((e) => e.id !== "string_pluck");
              const chosen = pool[Math.floor(Math.random() * pool.length)];
              a.idleEmote = chosen;
              a.idleEmoteTimer = chosen.duration;
            }
          }
        }

        // Simultaneous Auto-Mode Shooting (PER-ARCHER manual lock: others keep shooting!)
        const isArcherManual = isDragged || a.manualUntil > realElapsed;
        if (a.armed && !a.popped && !isArcherManual && b && !b.popped) {
          const bowX = a.x;
          const bowY = a.y;
          const bPos = getBalloonPosAtTime(b, simTime);
          const canKill = !a.isKeystone || isFullyReady;

          if (a.autoState === "waiting") {
            const targetAng = Math.atan2(bPos.y - bowY, bPos.x - bowX);
            a.aimAngle += (targetAng - a.aimAngle) * Math.min(1, dt * 4.2);
            a.autoTimer -= dt;
            if (a.autoTimer <= 0) {
              a.autoState = "drawing";
              a.autoTimer = 0.68;
              a.idleEmote = null;
            }
          } else {
            a.autoTimer -= dt;
            a.drawAmount = Math.min(1, 1 - a.autoTimer / 0.68);
            const flightT = 0.58;
            const futurePos = getBalloonPosAtTime(b, simTime + flightT);
            let aimX = futurePos.x;
            let aimY = futurePos.y;
            if (!canKill || a.autoMissesRemaining > 0) {
              const missSide = a.index % 2 === 0 ? 1 : -1;
              aimX += missSide * (b.r + 24 + Math.random() * 14);
              aimY -= 14 + Math.random() * 10;
            }
            const sol = computeBallisticVelocity(bowX, bowY, aimX, aimY, flightT);
            a.aimAngle = Math.atan2(sol.vy, sol.vx);
            if (a.autoTimer <= 0) {
              fireArrow(a, sol.vx, sol.vy, false);
              if (a.autoMissesRemaining > 0) a.autoMissesRemaining--;
              a.autoState = "waiting";
              a.autoTimer = 0.95 + Math.random() * 0.85;
            }
          }
        }
      }

      // Prompt box suspension & drop contract
      const aliveBalloons = balloons.filter((b) => !b.popped);
      const topSafeMargin = 152;
      const composerRestTop = H - 108;
      const maxAllowedLift = Math.max(180, composerRestTop - topSafeMargin - 120);
      const maxLift = Math.min(420, H * 0.44, maxAllowedLift);
      const aliveRatio = balloons.length > 0 ? aliveBalloons.length / balloons.length : 0;

      if (aliveBalloons.length > 0) {
        const targetLift = -maxLift * Math.pow(aliveRatio, 0.9);
        liftY += (targetLift - liftY) * Math.min(1, dt * 4.2);
        boxTilt *= Math.pow(0.08, dt);
      } else if (!landed) {
        liftVy += 1850 * dt;
        liftY += liftVy * dt;
        boxTilt *= Math.pow(0.02, dt);
        if (liftY >= 0) {
          liftY = 0;
          if (Math.abs(liftVy) > 130) {
            liftVy = -liftVy * 0.28;
            if (!hiddenBgRef.current) soundFX.playThud();
          } else {
            liftVy = 0;
            boxTilt = 0;
            landed = true;
            if (!hiddenBgRef.current) soundFX.playDockLand();
            onDockedRef.current(true);
            onClearBgRef.current?.();
            if (!fadeTriggered) {
              fadeTriggered = true;
              setFadingOut(true);
              scheduleTimeout(() => {
                if (composerShellRef.current) composerShellRef.current.style.transform = "";
                setStageVisible(false);
                setFadingOut(false);
              }, 380);
            }
          }
        }
      }

      // Measure un-transformed composer layout rect ONCE (re-measured on resize) — zero feedback loop!
      if (composerShellRef.current && !hasBaseRect) {
        const prevT = composerShellRef.current.style.transform;
        composerShellRef.current.style.transform = "";
        const baseRect = composerShellRef.current.getBoundingClientRect();
        const cr = canvas.getBoundingClientRect();
        if (baseRect.width > 40) {
          cachedBaseCx = baseRect.left - cr.left + baseRect.width * 0.5;
          cachedBaseCy = baseRect.top - cr.top + baseRect.height * 0.5;
          cachedBaseTop = baseRect.top - cr.top;
          cachedBaseW = baseRect.width;
          hasBaseRect = true;
        }
        composerShellRef.current.style.transform = prevT;
      }

      // World-space anchor for balloons & strings (NEVER reads zoomed DOM rect!)
      const worldAnchor = {
        cx: cachedBaseCx,
        top: cachedBaseTop + liftY,
        w: cachedBaseW,
      };
      const anchor = worldAnchor;
      const spreadW = Math.min(anchor.w * 0.84, Math.max(200, aliveBalloons.length * 48));
      aliveBalloons.forEach((b, idx) => {
        const frac = aliveBalloons.length > 1 ? idx / (aliveBalloons.length - 1) - 0.5 : 0;
        const tx = anchor.cx + frac * spreadW;
        const stringLen = 74 + (idx % 3) * 14;
        const ty = anchor.top - stringLen - b.r;
        b.baseX += (tx - b.baseX) * Math.min(1, dt * 6.5);
        b.baseY += (ty - b.baseY) * Math.min(1, dt * 6.5);
        b.wobble *= Math.pow(0.05, dt);
        b.bounceY *= Math.pow(0.04, dt);
        const pos = getBalloonCenterAt(b, simTime);
        b.x = pos.x;
        b.y = pos.y;
        if (b.shining) b.shinePhase += dt * 3.8;
      });

      // Update Ballistic Arrows using the EXACT same shared stepArrowKinematics() helper
      const abortCinema = () => {
        cinemaActive = false;
        cinemaArrowId = null;
        cinemaBalloonIdx = null;
        cinemaMinDist = Infinity;
        targetTimeScale = 1.0;
      };

      for (const arrow of arrows) {
        if (!arrow.alive) continue;
        const prevX = arrow.x;
        const prevY = arrow.y;
        stepArrowKinematics(arrow, dt);
        arrow.angle = Math.atan2(arrow.vy, arrow.vx);
        arrow.trail.push({ x: arrow.x, y: arrow.y });
        if (arrow.trail.length > (arrow.cinematic ? 26 : 14)) arrow.trail.shift();

        const targetB = balloons[arrow.archerIndex];
        if (targetB && !targetB.popped) {
          const bPos = getBalloonCenterAt(targetB, simTime);
          const hitR = targetB.r + 6;
          for (let s = 1; s <= 4; s++) {
            const t = s / 4;
            const sx = prevX + (arrow.x - prevX) * t;
            const sy = prevY + (arrow.y - prevY) * t;
            const dx = (sx - bPos.x) / hitR;
            const dy = (sy - bPos.y) / (hitR * 1.14);
            if (dx * dx + dy * dy <= 1.0) {
              arrow.alive = false;
              popBalloon(targetB, bPos.x, bPos.y, arrow.cinematic);
              break;
            }
          }
        }

        // Tighten slow-mo near impact + HARD MISS-ABORT FAILSAFE (never trap user > 2.6s!)
        if (arrow.alive && arrow.cinematic && cinemaActive && cinemaArrowId === arrow.id && cinemaBalloonIdx !== null) {
          const cb = balloons[cinemaBalloonIdx];
          const wallSlowMoSec = realElapsed - cinemaStartedAt;
          if (!cb || cb.popped || wallSlowMoSec > 2.6 || arrow.y > worldAnchor.top + 80) {
            abortCinema();
          } else {
            const bPos = getBalloonCenterAt(cb, simTime);
            const curDist = Math.hypot(arrow.x - bPos.x, arrow.y - bPos.y);
            if (curDist < cinemaMinDist) {
              cinemaMinDist = curDist;
            } else if (curDist > cinemaMinDist + 24) {
              // Arrow passed closest approach without popping — abort immediately!
              abortCinema();
            }
            if (cinemaActive && curDist < 140) {
              targetTimeScale = 0.08;
            }
          }
        }

        if (arrow.x < -150 || arrow.x > W + 150 || arrow.y > H + 150) {
          arrow.alive = false;
          if (arrow.cinematic && cinemaArrowId === arrow.id) {
            abortCinema();
          }
        }
      }
      for (let i = arrows.length - 1; i >= 0; i--) {
        if (!arrows[i].alive) arrows.splice(i, 1);
      }

      // Cinematic Camera Interpolation — clamped zoom <= 1.32x and clamped (camX, camY) inside viewport bounds
      if (cinemaActive && cinemaArrowId !== null && cinemaBalloonIdx !== null) {
        const cArrow = arrows.find((a) => a.id === cinemaArrowId);
        const cBalloon = balloons[cinemaBalloonIdx];
        if (cArrow && cBalloon && !cBalloon.popped && realElapsed - cinemaStartedAt <= 2.6) {
          const bPos = getBalloonCenterAt(cBalloon, simTime);
          const midX = cArrow.x * 0.45 + bPos.x * 0.55;
          const midY = cArrow.y * 0.45 + bPos.y * 0.55;
          targetCamZoom = 1.32;
          const halfViewW = W / (2 * targetCamZoom);
          const halfViewH = H / (2 * targetCamZoom);
          targetCamX = Math.max(halfViewW, Math.min(W - halfViewW, midX));
          targetCamY = Math.max(halfViewH, Math.min(H - halfViewH, midY));
        } else {
          abortCinema();
        }
      } else {
        targetCamZoom = 1.0;
        targetCamX = W * 0.5;
        targetCamY = H * 0.5;
      }

      const camLerp = Math.min(1, realDt * (cinemaActive ? 5.2 : 4.2));
      camZoom += (targetCamZoom - camZoom) * camLerp;
      camX += (targetCamX - camX) * camLerp;
      camY += (targetCamY - camY) * camLerp;
      letterbox += ((cinemaActive ? 1 : 0) - letterbox) * Math.min(1, realDt * 6.5);
      camShake = Math.max(0, camShake - realDt * 26);

      // Pixel-locked DOM composer transform:
      // Canvas maps world (wx, wy) -> ((wx - camX) * zoom + W/2, (wy - camY) * zoom + H/2)
      if (composerShellRef.current) {
        if (landed && liftY === 0 && Math.abs(camZoom - 1) < 0.002 && Math.abs(camX - W * 0.5) < 0.5 && Math.abs(camY - H * 0.5) < 0.5) {
          composerShellRef.current.style.transform = "";
          composerShellRef.current.style.transformOrigin = "";
        } else {
          const tx = (cachedBaseCx - camX) * camZoom + W * 0.5 - cachedBaseCx;
          const ty = (cachedBaseCy + liftY - camY) * camZoom + H * 0.5 - cachedBaseCy;
          composerShellRef.current.style.transformOrigin = "center center";
          composerShellRef.current.style.transform =
            `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${camZoom.toFixed(4)}) rotate(${boxTilt.toFixed(2)}deg)`;
        }
      }

      // Update FX
      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vy += p.gravity * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        if (p.rot !== undefined && p.rotSpeed !== undefined) p.rot += p.rotSpeed * dt;
        p.life -= dt;
        p.alpha = Math.max(0, p.life / p.maxLife);
        if (p.life <= 0) particles.splice(i, 1);
      }
      for (let i = rings.length - 1; i >= 0; i--) {
        const rg = rings[i];
        rg.r += (rg.maxR - rg.r) * Math.min(1, dt * 9);
        rg.alpha -= dt * 1.9;
        if (rg.alpha <= 0.02) rings.splice(i, 1);
      }
      for (let i = snappedStrings.length - 1; i >= 0; i--) {
        snappedStrings[i].life -= dt;
        if (snappedStrings[i].life <= 0) snappedStrings.splice(i, 1);
      }
      for (let i = floatingTexts.length - 1; i >= 0; i--) {
        const ft = floatingTexts[i];
        ft.y += ft.vy * dt;
        ft.life -= dt;
        ft.alpha = Math.max(0, ft.life / ft.maxLife);
        if (ft.life <= 0) floatingTexts.splice(i, 1);
      }

      // ================== RENDER ==================
      const isLight = detectIsLightTheme();
      ctx.clearRect(0, 0, W, H);
      const shakeX = camShake > 0 ? (Math.random() - 0.5) * camShake : 0;
      const shakeY = camShake > 0 ? (Math.random() - 0.5) * camShake : 0;

      ctx.save();
      ctx.translate(W * 0.5 + shakeX, H * 0.5 + shakeY);
      ctx.scale(camZoom, camZoom);
      ctx.translate(-camX, -camY);

      // Balloon strings (high-contrast in light mode)
      for (const b of aliveBalloons) {
        const knotX = b.x;
        const knotY = b.y + b.r * 1.28;
        const anchorX = anchor.cx + b.anchorOffsetRatio * anchor.w;
        const anchorY = anchor.top + 2;
        ctx.strokeStyle = isLight ? "rgba(30, 41, 59, 0.42)" : "rgba(222, 220, 255, 0.36)";
        ctx.lineWidth = isLight ? 1.4 : 1.2;
        ctx.beginPath();
        ctx.moveTo(knotX, knotY);
        ctx.quadraticCurveTo(
          (knotX + anchorX) * 0.5 + Math.sin(simTime * 2.1 + b.index) * 4,
          (knotY + anchorY) * 0.5 + 10,
          anchorX,
          anchorY
        );
        ctx.stroke();
      }
      for (const ss of snappedStrings) {
        const p = ss.life / ss.maxLife;
        ctx.beginPath();
        ctx.moveTo(ss.x2, ss.y2);
        ctx.lineTo(
          ss.x2 + (ss.x1 - ss.x2) * p * 0.6,
          ss.y2 + (ss.y1 - ss.y2) * p * 0.6 + (1 - p) * 26
        );
        ctx.strokeStyle = isLight ? `rgba(30,41,59,${p * 0.48})` : `rgba(255,255,255,${p * 0.42})`;
        ctx.lineWidth = 1.25;
        ctx.stroke();
      }

      // Balloons
      for (const b of aliveBalloons) {
        drawGlossyTeardrop(
          ctx,
          b.x,
          b.y,
          b.r,
          b.isKeystone ? KEYSTONE_GOLD : b.color,
          b.wobble,
          b.shining,
          b.shinePhase,
          b.isKeystone,
          draggingArcherIdx === b.index,
          now
        );
      }

      // Platforms & Archers
      for (const a of archers) drawPlatformAndArcher(a, now, isLight);

      // Manual aiming 3-layer parabola + angle°/speed%
      drawAimingGuides(isLight);

      // Shockwaves
      for (const rg of rings) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, rg.alpha);
        ctx.strokeStyle = rg.color;
        ctx.lineWidth = rg.lineWidth;
        ctx.beginPath();
        ctx.arc(rg.x, rg.y, rg.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Arrows (high-contrast dark-slate shaft + crisp outline in light mode)
      for (const ar of arrows) {
        if (ar.trail.length > 1) {
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(ar.trail[0].x, ar.trail[0].y);
          for (let i = 1; i < ar.trail.length; i++) ctx.lineTo(ar.trail[i].x, ar.trail[i].y);
          ctx.strokeStyle = ar.cinematic ? (isLight ? "#b45309" : "#fef08a") : isLight ? "#1e293b" : ar.color;
          ctx.lineWidth = ar.cinematic ? 3.4 : 2.1;
          ctx.globalAlpha = ar.cinematic ? 0.78 : isLight ? 0.52 : 0.44;
          ctx.stroke();
          ctx.restore();
        }
        ctx.save();
        ctx.translate(ar.x, ar.y);
        ctx.rotate(ar.angle);
        if (ar.cinematic) {
          ctx.strokeStyle = isLight ? "rgba(15,23,42,0.42)" : "rgba(255,255,255,0.55)";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(6, -5);
          ctx.lineTo(-24, -10);
          ctx.moveTo(6, 5);
          ctx.lineTo(-24, 10);
          ctx.stroke();
        }
        ctx.strokeStyle = isLight ? "#0f172a" : "#ffffff";
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(-20, 0);
        ctx.lineTo(6, 0);
        ctx.stroke();
        ctx.fillStyle = ar.cinematic ? (isLight ? "#b45309" : "#fef08a") : ar.color;
        ctx.strokeStyle = isLight ? "#0f172a" : "transparent";
        ctx.lineWidth = isLight ? 1 : 0;
        ctx.shadowColor = ar.color;
        ctx.shadowBlur = ar.cinematic ? 12 : isLight ? 0 : 7;
        ctx.beginPath();
        ctx.moveTo(11, 0);
        ctx.lineTo(2, -4);
        ctx.lineTo(2, 4);
        ctx.closePath();
        ctx.fill();
        if (isLight) ctx.stroke();
        ctx.restore();
      }

      // Particles
      for (const p of particles) {
        ctx.save();
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.translate(p.x, p.y);
        ctx.fillStyle = p.color;
        if (p.shape === "confetti") {
          ctx.rotate(p.rot || 0);
          ctx.fillRect(-p.r, -p.r * 0.5, p.r * 2, p.r);
        } else if (p.shape === "shard") {
          ctx.rotate(p.rot || 0);
          ctx.beginPath();
          ctx.moveTo(0, -p.r);
          ctx.lineTo(p.r * 0.9, p.r);
          ctx.lineTo(-p.r * 0.8, p.r * 0.6);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(0, 0, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      // Floating tickle texts
      ctx.save();
      ctx.font = "700 12px Inter, system-ui, sans-serif";
      ctx.textAlign = "center";
      for (const ft of floatingTexts) {
        ctx.globalAlpha = ft.alpha;
        ctx.fillStyle = ft.color;
        ctx.fillText(ft.text, ft.x, ft.y);
      }
      ctx.restore();

      ctx.restore(); // end camera transform

      // Screen-space GTA-style cinema vignette & letterbox bars (below z-[60] HUD pill!)
      if (letterbox > 0.005) {
        const vig = ctx.createRadialGradient(
          W * 0.5,
          H * 0.5,
          Math.min(W, H) * 0.28,
          W * 0.5,
          H * 0.5,
          Math.max(W, H) * 0.72
        );
        vig.addColorStop(0, "rgba(0,0,0,0)");
        vig.addColorStop(1, `rgba(2, 4, 10, ${(letterbox * 0.52).toFixed(2)})`);
        ctx.fillStyle = vig;
        ctx.fillRect(0, 0, W, H);
        // Bottom & top subtle letterbox bars (top capped <= 52px so HUD pill always clears cleanly)
        const barH = Math.min(52, Math.round(H * 0.068 * letterbox));
        ctx.fillStyle = "#03050a";
        ctx.fillRect(0, 0, W, barH);
        ctx.fillRect(0, H - barH, W, barH);
      }

      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      pendingTimers.forEach((id) => window.clearTimeout(id));
      pendingTimers.length = 0;
      parentRo?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", resize);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", endDrag);
      canvas.removeEventListener("pointercancel", endDrag);
      if (composerShellRef.current) {
        composerShellRef.current.style.transform = "";
        composerShellRef.current.style.transformOrigin = "";
      }
    };
  }, [stageVisible, composerShellRef]);

  // =========================================================================
  // MODE B: Standby Float on the REAL Composer Bar
  // =========================================================================
  useEffect(() => {
    if (!standbyActive || stageVisible || !workbenchActive) return;
    const canvas = standbyCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let W = window.innerWidth;
    let H = window.innerHeight;
    let wakeRequested = false;
    let mouseX = W * 0.5;
    let mouseY = H * 0.5;

    const sBalloons = [
      { id: 0, side: -1, color: "#4949fe", x: W * 0.5 - 70, y: H - 190, r: 22, popped: false, wobble: 0 },
      { id: 1, side: 1, color: "#fe5f14", x: W * 0.5 + 70, y: H - 190, r: 22, popped: false, wobble: 0 },
    ];
    const particles: PopParticle[] = [];
    const rings: ShockRing[] = [];

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pr = canvas.parentElement?.getBoundingClientRect();
      W = Math.max(240, Math.round(pr?.width || window.innerWidth));
      H = Math.max(240, Math.round(pr?.height || window.innerHeight));
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);
    const parentRo = canvas.parentElement ? new ResizeObserver(resize) : null;
    if (parentRo && canvas.parentElement) parentRo.observe(canvas.parentElement);

    const burstBalloon = (b: (typeof sBalloons)[number]) => {
      if (b.popped) return;
      b.popped = true;
      soundFX.playBalloonPop(2);
      rings.push({ x: b.x, y: b.y, r: b.r * 0.5, maxR: b.r * 2.8, color: b.color, alpha: 0.9, lineWidth: 1.8 });
      for (let k = 0; k < 18; k++) {
        const ang = (Math.PI * 2 * k) / 18 + Math.random() * 0.25;
        const spd = 80 + Math.random() * 170;
        particles.push({
          x: b.x,
          y: b.y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          color: k % 3 === 0 ? "#ffffff" : b.color,
          r: 2 + Math.random() * 2.2,
          alpha: 1,
          life: 0.65,
          maxLife: 0.65,
          gravity: 240,
          shape: "spark",
        });
      }
    };

    const onWindowClick = (e: MouseEvent) => {
      for (const b of sBalloons) {
        if (!b.popped && Math.hypot(e.clientX - b.x, e.clientY - b.y) <= b.r + 12) {
          if (!wakeRequested) {
            wakeRequested = true;
            burstBalloon(b);
            onStartLlmRef.current();
          } else {
            b.wobble = 1.0;
          }
          return;
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      mouseX = e.clientX;
      mouseY = e.clientY;
      const over = sBalloons.some((b) => !b.popped && Math.hypot(mouseX - b.x, mouseY - b.y) <= b.r + 12);
      document.body.style.cursor = over ? "pointer" : "";
    };

    window.addEventListener("click", onWindowClick);
    window.addEventListener("pointermove", onPointerMove);

    let raf = 0;
    let last = performance.now();
    let lastDraw = 0;
    let pageVisible = !document.hidden;
    const MIN_FRAME_MS = 1000 / 24;

    const onVisibility = () => {
      pageVisible = !document.hidden;
      if (pageVisible && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      } else if (!pageVisible && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const frame = (now: number) => {
      raf = 0;
      if (!pageVisible) return;
      if (lastDraw !== 0 && now - lastDraw < MIN_FRAME_MS) {
        raf = requestAnimationFrame(frame);
        return;
      }
      lastDraw = now;
      const dt = Math.min(0.06, (now - last) / 1000);
      last = now;

      if (llmRef.current) {
        sBalloons.forEach((b) => {
          if (!b.popped) burstBalloon(b);
        });
      }

      const alive = sBalloons.filter((b) => !b.popped);
      if (composerShellRef.current) composerShellRef.current.style.transform = "";
      if (alive.length === 0) {
        onDockedRef.current(true);
        setStandbyActive(false);
        return;
      }

      ctx.clearRect(0, 0, W, H);
      const el = composerShellRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 40) {
          const cx = r.left + r.width * 0.5;
          const top = r.top;
          alive.forEach((b, idx) => {
            const offset = alive.length === 2 ? b.side * Math.min(110, r.width * 0.22) : 0;
            const tx = cx + offset + Math.sin(now * 0.0024 + idx * 2) * 5;
            const ty = top - 82 + Math.cos(now * 0.0028 + idx) * 4;
            b.x += (tx - b.x) * Math.min(1, dt * 7);
            b.y += (ty - b.y) * Math.min(1, dt * 7);
            b.wobble *= Math.pow(0.06, dt);

            const anchorX = cx + offset * 0.65;
            const anchorY = top + 2;
            ctx.strokeStyle = "rgba(222, 220, 255, 0.34)";
            ctx.lineWidth = 1.1;
            ctx.beginPath();
            ctx.moveTo(b.x, b.y + b.r * 1.28);
            ctx.quadraticCurveTo(
              (b.x + anchorX) * 0.5 + Math.sin(now * 0.003 + idx) * 3,
              (b.y + anchorY) * 0.5 + 12,
              anchorX,
              anchorY
            );
            ctx.stroke();

            drawGlossyTeardrop(
              ctx,
              b.x,
              b.y,
              b.r,
              b.color,
              b.wobble,
              !wakeRequested,
              now * 0.004,
              alive.length === 1 && wakeRequested,
              false,
              now
            );
          });
        }
      }

      for (let i = rings.length - 1; i >= 0; i--) {
        const rg = rings[i];
        rg.r += (rg.maxR - rg.r) * Math.min(1, dt * 10);
        rg.alpha -= dt * 2.2;
        if (rg.alpha <= 0) rings.splice(i, 1);
      }
      for (const rg of rings) {
        ctx.globalAlpha = Math.max(0, rg.alpha);
        ctx.strokeStyle = rg.color;
        ctx.lineWidth = rg.lineWidth;
        ctx.beginPath();
        ctx.arc(rg.x, rg.y, rg.r, 0, Math.PI * 2);
        ctx.stroke();
      }
      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vy += p.gravity * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.alpha -= dt * 1.5;
        if (p.alpha <= 0) particles.splice(i, 1);
      }
      for (const p of particles) {
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      parentRo?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      document.body.style.cursor = "";
      window.removeEventListener("resize", resize);
      window.removeEventListener("click", onWindowClick);
      window.removeEventListener("pointermove", onPointerMove);
      if (composerShellRef.current) composerShellRef.current.style.transform = "";
    };
  }, [standbyActive, stageVisible, workbenchActive, composerShellRef]);

  if (stageVisible) {
    const totalFiles = Math.max(1, ingest.files.length);
    const doneFiles = Object.values(ingest.papers).filter(
      (p) => p.phase === "parsed" || p.phase === "embed_index" || p.phase === "delta_skip"
    ).length;
    const latestActivePaper = Object.values(ingest.papers).find((p) => p.phase === "ast_build")?.paper_id;
    const embUnits = ingest.embeddedUnits ?? 0;
    const totUnits = ingest.totalUnits ?? 0;
    const embFiles = ingest.embeddedFiles ?? 0;
    const etaSuffix =
      etaRemainingSec !== null && etaRemainingSec > 0 && ingest.phase !== "complete"
        ? ` · ~${etaRemainingSec}s`
        : "";
    const stageStatusLabel =
      ingest.phase === "graph_links" || ingest.currentStage === "graph_links"
        ? `Linking knowledge graph… ${progressPct}%${etaSuffix}`
        : ingest.phase === "embed_index"
          ? totUnits > 0
            ? `Embedding ${embUnits}/${totUnits} chunks… ${progressPct}%${etaSuffix}`
            : embFiles > 0
              ? `Indexing ${embFiles}/${totalFiles} files… ${progressPct}%${etaSuffix}`
              : `Embedding ${totalFiles} file${totalFiles === 1 ? "" : "s"}… ${progressPct}%${etaSuffix}`
          : ingest.phase === "llm_restore"
            ? `Restoring LLM… (${doneFiles}/${totalFiles}) ${progressPct}%${etaSuffix}`
            : ingest.phase === "complete"
              ? `Indexed ${totalFiles}/${totalFiles} file${totalFiles === 1 ? "" : "s"}`
              : `Parsing ${Math.min(doneFiles, totalFiles)}/${totalFiles}${latestActivePaper ? ` — ${latestActivePaper}` : "…"} ${progressPct}%${etaSuffix}`;

    return (
      <div
        className={`absolute inset-0 transition-opacity duration-300 ease-out ${
          isHiddenBg ? "invisible pointer-events-none opacity-0" : "visible opacity-100"
        }`}
        aria-hidden={isHiddenBg}
      >
        <div
          className={`pointer-events-none absolute inset-0 z-[30] bg-[var(--bg-canvas)]/55 backdrop-blur-xl transition-opacity duration-500 ease-out ${
            !stageEntered || fadingOut ? "opacity-0" : "opacity-100"
          }`}
        />
        <canvas
          ref={ingestCanvasRef}
          className={`absolute inset-0 z-[35] block h-full w-full transition-opacity duration-500 ease-out ${
            !stageEntered || fadingOut || isHiddenBg ? "pointer-events-none opacity-0" : "opacity-100"
          }`}
        />
        {/* Sleek Top HUD Bar — z-[60] so it always renders ABOVE cinematic letterbox bars */}
        <div
          className={`pointer-events-none absolute left-1/2 top-3 z-[60] flex -translate-x-1/2 items-center gap-3 rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/90 px-4 py-1.5 font-mono text-[11px] tracking-wide text-[#f1f5f9] shadow-lg backdrop-blur-md transition-opacity duration-300 ${
            !stageEntered || fadingOut ? "opacity-0" : "opacity-100"
          }`}
        >
          <span>{stageStatusLabel}</span>
          {hudMode === "slowmo" && (
            <span className="flex items-center gap-1.5 rounded-full border border-rose-400/60 bg-rose-500/25 px-2 py-0.5 text-[10px] font-semibold text-rose-100">
              SLOW-MO
            </span>
          )}
        </div>

        {/* Right Action Controls — z-[60] above letterbox bars */}
        <div
          className={`absolute right-4 top-3 z-[60] flex items-center gap-2 transition-opacity duration-300 ${
            !stageEntered || fadingOut || isHiddenBg ? "pointer-events-none opacity-0" : "opacity-100"
          }`}
        >
          <button
            type="button"
            onClick={() => {
              const next = !muted;
              soundFX.setMuted(next);
              setMuted(next);
            }}
            className="cursor-pointer rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/85 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-[#cedffc] backdrop-blur-md hover:border-[#949cfe]/60"
            title={muted ? "Unmute Theatre SFX" : "Mute Theatre SFX"}
          >
            {muted ? "SFX Off" : "SFX On"}
          </button>
          {!ingest.active ? (
            <button
              type="button"
              onClick={() => {
                if (composerShellRef.current) composerShellRef.current.style.transform = "";
                setStageVisible(false);
                onClearBackground?.();
                onComposerDockedChange(llmOnline);
              }}
              className="cursor-pointer rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/85 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-[#f1f0ff] backdrop-blur-md hover:border-[#949cfe]/60"
            >
              Skip Drop
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onBackground?.()}
              className="cursor-pointer rounded-full border border-[#949cfe]/35 bg-[#0b0a1b]/88 px-3.5 py-1.5 font-mono text-[10.5px] tracking-wider text-[#cedffc] shadow-lg backdrop-blur-md transition-colors hover:border-[#cedffc]/60 hover:bg-[#1a1838]"
            >
              Continue in background
            </button>
          )}
        </div>

        {/* Subtle Bottom Interaction Hint */}
        <div
          className={`pointer-events-none absolute bottom-3 left-4 z-40 rounded-lg border border-white/10 bg-[#0b0a1b]/65 px-2.5 py-1 text-[10px] text-slate-300 backdrop-blur-md transition-opacity duration-300 ${
            !stageEntered || fadingOut || hudMode === "slowmo" ? "opacity-0" : "opacity-100"
          }`}
        >
          Hover: Eyes track &bull; Double-tap archer: Tickle &bull; Hold &amp; drag bow: Aim (Sure hit = Slow-mo)
        </div>
      </div>
    );
  }

  if (standbyActive && workbenchActive) {
    return (
      <canvas
        ref={standbyCanvasRef}
        className="pointer-events-none absolute inset-0 z-[25] block h-full w-full"
      />
    );
  }

  return null;
}
