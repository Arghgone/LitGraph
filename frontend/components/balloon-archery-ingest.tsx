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

const ETA_STORAGE_KEY = "litgraph_ingest_eta_ema_v1";

interface IngestEtaStats {
  secPerPdfBase: number;
  secPerMbParse: number;
  embedSecPerPdf: number;
  llmRestoreSec: number;
}

const DEFAULT_ETA_STATS: IngestEtaStats = {
  secPerPdfBase: 1.8,
  secPerMbParse: 2.4,
  embedSecPerPdf: 1.2,
  llmRestoreSec: 16.0,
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

function estimateTotalIngestSec(
  fileBytes: number[],
  opts: { deepScientific?: boolean; forceOcr?: boolean; stats?: IngestEtaStats } = {}
): { totalSec: number; parseSec: number; embedSec: number; restoreSec: number } {
  const s = opts.stats ?? loadEtaStats();
  const count = Math.max(1, fileBytes.length);
  const totalMb = fileBytes.reduce((acc, b) => acc + Math.max(0.05, b / (1024 * 1024)), 0);
  const modeMult = (opts.deepScientific ? 1.45 : 1.0) * (opts.forceOcr ? 1.5 : 1.0);
  const parseSec = Math.max(4, (count * s.secPerPdfBase + totalMb * s.secPerMbParse) * modeMult);
  const embedSec = Math.max(3, 2.5 + count * s.embedSecPerPdf);
  const restoreSec = Math.max(5, s.llmRestoreSec);
  return {
    parseSec,
    embedSec,
    restoreSec,
    totalSec: Math.max(10, parseSec + embedSec + restoreSec),
  };
}

type SlotStage = "waiting" | "filling" | "trial" | "aim_hit" | "popped";

function evaluateEqualSlot(
  i: number,
  K: number,
  p: number,
  isFullyReady: boolean
): { stage: SlotStage; fill: number; stageT: number } {
  const start = i / K;
  const end = (i + 1) / K;
  const u = Math.max(0, Math.min(1, (p - start) / (end - start)));
  const isLast = i === K - 1;

  if (u <= 0) return { stage: "waiting", fill: 0, stageT: 0 };
  if (u < 0.54) {
    const t = u / 0.54;
    return { stage: "filling", fill: t, stageT: t };
  }
  if (u < 0.78) {
    const t = (u - 0.54) / 0.24;
    return { stage: "trial", fill: 1, stageT: t };
  }
  if (u < 0.99 || (isLast && !isFullyReady)) {
    const t = Math.min(0.96, (u - 0.78) / 0.21);
    return { stage: "aim_hit", fill: 1, stageT: t };
  }
  return { stage: "popped", fill: 1, stageT: 1 };
}

const BALLOON_COLORS = [
  "#ff5e6c", // coral red
  "#3b82f6", // sapphire
  "#10b981", // emerald
  "#f97316", // tangerine
  "#a855f7", // orchid violet
  "#06b6d4", // cyan
  "#ec4899", // rose pink
  "#84cc16", // lime teal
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
  side: "left" | "right";
  slot: number;
  count: number;
  label: string;
  paperIds: string[];
  totalSize: number;
  color: string;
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
  armedAt: number;
  unlockAt: number | null;
  missedOnce: boolean;
  willMissFirst: boolean;
  // Organic staggered liquid & bow arming
  fill: number;
  targetFill: number;
  fillSpeed: number;
  armDelay: number;
  cached: boolean;
  blinkTimer: number;
  tickleTimer: number;
  cheerTimer: number;
  sloshAmp: number;
  sloshPhase: number;
  armed: boolean;
  popped: boolean;
  drawCharge: number;
  recoil: number;
  bowEquip: number;
  bowDroop: number;
  fillDuration: number;
  waveIdx: number;
  inWaveSlot: number;
  fillStartedAt: number | null;
  poppedAt: number | null;
  departT: number;
  departed: boolean;
  bubbles: Bubble[];
}

interface BalloonUnit {
  archerId: string;
  color: string;
  x: number;
  y: number;
  r: number;
  wobble: number;
  bounceY: number;
  popped: boolean;
  isKeystone: boolean;
  readyToPop: boolean;
}

interface HomingArrow {
  kind: "homing";
  startX: number;
  startY: number;
  x: number;
  y: number;
  angle: number;
  t: number;
  dur: number;
  arcLift: number;
  color: string;
  golden: boolean;
  targetArcherId: string;
}

interface SillyArrow {
  kind: "silly";
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  color: string;
  life: number;
}

type ArrowProj = HomingArrow | SillyArrow;

interface PopParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  r: number;
  alpha: number;
}

interface ShockRing {
  x: number;
  y: number;
  r: number;
  maxR: number;
  color: string;
  alpha: number;
}

type BalloonStage = "idle" | "filling" | "trial" | "aim_hit" | "popped";

function computeTargetProgress(params: {
  completedParse: number;
  totalFiles: number;
  phase: string;
  llmOnline: boolean;
  secSinceLastParse: number;
  secInEmbed: number;
  secInRestore: number;
}): number {
  const { completedParse, totalFiles, phase, llmOnline, secSinceLastParse, secInEmbed, secInRestore } = params;
  const total = Math.max(1, totalFiles);
  if (phase === "complete" && llmOnline) return 1.0;

  if (phase !== "embed_index" && phase !== "llm_restore" && phase !== "complete") {
    const inFlightCreep = completedParse < total ? 0.82 * (1 - Math.exp(-secSinceLastParse / 9.0)) : 0;
    return Math.min(0.67, 0.68 * ((completedParse + inFlightCreep) / total));
  }
  if (phase === "embed_index") {
    return 0.68 + 0.17 * (1 - Math.exp(-secInEmbed / 11.0));
  }
  return 0.86 + 0.115 * (1 - Math.exp(-secInRestore / 9.0));
}

function evaluateBalloonSlot(
  slotIndex: number,
  totalBalloons: number,
  visP: number,
  realP: number
): { stage: BalloonStage; fill: number; localT: number } {
  const regularCount = Math.max(1, totalBalloons - 1);
  const isKeystone = slotIndex === totalBalloons - 1;
  const start = isKeystone ? 0.86 : (slotIndex / regularCount) * 0.88;
  const end = isKeystone ? 1.0 : ((slotIndex + 1) / regularCount) * 0.88;
  const span = Math.max(0.001, end - start);
  const u = Math.max(0, Math.min(1, (visP - start) / span));

  if (u <= 0) return { stage: "idle", fill: 0, localT: 0 };
  if (u < 0.52) return { stage: "filling", fill: u / 0.52, localT: u / 0.52 };
  if (u < 0.76) return { stage: "trial", fill: 1, localT: (u - 0.52) / 0.24 };
  const canPop = isKeystone ? realP >= 1.0 : realP >= end;
  if (u < 0.98 || !canPop) {
    return { stage: "aim_hit", fill: 1, localT: Math.min(1, (u - 0.76) / 0.22) };
  }
  return { stage: "popped", fill: 1, localT: 1 };
}

function isPointOnArcherBody(px: number, py: number, ax: number, ay: number): boolean {
  return Math.abs(px - ax) <= 34 && py >= ay - 78 && py <= ay + 14;
}

function drawGlossyTeardrop(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  wobble: number,
  readyHalo: boolean,
  isKeystone: boolean,
  hovered: boolean,
  now: number
) {
  ctx.save();
  ctx.translate(x, y);
  const wScale = 1 + Math.sin(now * 0.036) * wobble * 0.16;
  const hoverScale = hovered && readyHalo ? 1.09 : 1;
  ctx.scale(wScale * hoverScale, (1 / wScale) * hoverScale);

  // Ready-to-pop inviting halo (lets user take initiative & pop it themselves!)
  if (readyHalo) {
    const pulse = 5 + Math.sin(now * 0.008) * 3;
    ctx.strokeStyle = isKeystone
      ? "rgba(255, 254, 113, 0.85)"
      : hovered
        ? "rgba(255, 255, 255, 0.9)"
        : "rgba(206, 223, 252, 0.52)";
    ctx.lineWidth = isKeystone || hovered ? 2 : 1.3;
    ctx.beginPath();
    ctx.arc(0, 0, r + pulse, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.moveTo(0, r * 1.18);
  ctx.bezierCurveTo(-r * 1.18, r * 0.65, -r * 1.12, -r * 0.95, 0, -r * 1.05);
  ctx.bezierCurveTo(r * 1.12, -r * 0.95, r * 1.18, r * 0.65, 0, r * 1.18);
  ctx.closePath();

  const grad = ctx.createRadialGradient(-r * 0.34, -r * 0.38, r * 0.08, 0, 0, r * 1.35);
  grad.addColorStop(0, "#ffffff");
  grad.addColorStop(0.24, color);
  grad.addColorStop(0.8, color);
  grad.addColorStop(1, "rgba(8, 6, 22, 0.94)");
  ctx.fillStyle = grad;
  ctx.fill();

  // 3D Fresnel bottom bounce rim
  ctx.strokeStyle = "rgba(255,255,255,0.22)";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = "rgba(255, 255, 255, 0.5)";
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
  // MODE A: Full 3D-Lit Co-op Balloon-Archery Stage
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

    // 1 balloon + archer per PDF for 1..16 PDFs (group into squads only if > 16)
    const unitCount = files.length <= 16 ? Math.max(1, files.length) : 12;
    const buckets: {
      paperIds: string[];
      totalSize: number;
      origin?: { x: number; y: number };
    }[] = Array.from({ length: unitCount }, () => ({ paperIds: [], totalSize: 0 }));

    files.forEach((f, idx) => {
      const b = buckets[idx % unitCount];
      b.paperIds.push(f.name);
      b.totalSize += Math.max(50000, f.size || 500000);
      if (!b.origin && f.origin) b.origin = { x: f.origin.x, y: f.origin.y };
    });

    let W = window.innerWidth;
    let H = window.innerHeight;

    const perSideInit = Math.ceil(unitCount / 2);
    const computeHome = (side: "left" | "right", slot: number) => {
      const topPad = 106;
      const botPad = 108;
      const availH = Math.max(240, H - topPad - botPad);
      const stepY = availH / Math.max(1, perSideInit);
      return {
        x: side === "left" ? 86 : W - 86,
        y: topPad + slot * stepY + stepY * 0.5,
      };
    };

    // Shuffled organic arm order so archers NEVER acquire bows simultaneously
    const armOrder = buckets.map((_, i) => i).sort(() => Math.random() - 0.5);

    const isPaperCompleted = (pid: string, st: IngestTelemetryState): boolean => {
      const p = st.papers[pid];
      if (!p) return false;
      return p.phase === "parsed" || p.phase === "embed_index" || p.phase === "delta_skip";
    };

    const initialSt = ingestRef.current;
    const archers: ArcherUnit[] = buckets.map((b, i) => {
      const side: "left" | "right" = i % 2 === 0 ? "left" : "right";
      const slot = Math.floor(i / 2);
      const color = BALLOON_COLORS[i % BALLOON_COLORS.length];
      const home = computeHome(side, slot);
      const originX = b.origin ? b.origin.x : side === "left" ? 36 : W - 36;
      const originY = b.origin ? b.origin.y : home.y;
      const rawName = b.paperIds[0].replace(/\.pdf$/i, "");
      const label =
        b.paperIds.length > 1
          ? `${rawName.slice(0, 10)} +${b.paperIds.length - 1} more`
          : rawName.slice(0, 18);
      const orderRank = armOrder.indexOf(i);
      const alreadyDone = b.paperIds.every((pid) => isPaperCompleted(pid, initialSt));

      return {
        id: `archer-${i}`,
        side,
        slot,
        count: b.paperIds.length,
        label,
        paperIds: b.paperIds,
        totalSize: b.totalSize,
        color,
        originX,
        originY,
        homeX: home.x,
        homeY: home.y,
        x: alreadyDone ? home.x : originX,
        y: alreadyDone ? home.y : originY,
        hopDelay: alreadyDone ? 0 : 0.08 + i * 0.14,
        hopT: alreadyDone ? 1 : 0,
        hopSoundPlayed: alreadyDone,
        landSquash: 0,
        armedAt: 0,
        unlockAt: null,
        missedOnce: false,
        willMissFirst: Math.random() < 0.35,
        fill: alreadyDone ? 1 : 0.12,
        targetFill: alreadyDone ? 1 : 0.12,
        fillSpeed: 1.8,
        armDelay: 0,
        cached: false,
        blinkTimer: 1.2 + Math.random() * 2.4,
        tickleTimer: 0,
        cheerTimer: 0,
        sloshAmp: 0.35,
        sloshPhase: Math.random() * Math.PI * 2,
        armed: alreadyDone,
        popped: alreadyDone,
        drawCharge: 0,
        recoil: 0,
        bowEquip: alreadyDone ? 1 : 0,
        bowDroop: 0,
        fillDuration: 5.0 + Math.random() * 1.0,
        waveIdx: Math.floor(orderRank / 2),
        inWaveSlot: orderRank % 2,
        fillStartedAt: null,
        poppedAt: alreadyDone ? -5 : null,
        departT: alreadyDone ? 1 : 0,
        departed: alreadyDone,
        bubbles: Array.from({ length: 5 }, () => ({
          x: (Math.random() - 0.5) * 18,
          y: Math.random() * 24,
          r: 1.1 + Math.random() * 1.4,
          vy: 14 + Math.random() * 16,
        })),
      };
    });

    let liftY = 0;
    let liftVy = 0;
    let boxTilt = 0;
    let landed = false;
    let fadeTriggered = false;
    let nextAutoShotTimer = 0.65;
    let preferSide: "left" | "right" = "left";
    let mouseX = W * 0.5;
    let mouseY = H * 0.5;
    let elapsedSinceStart = 0;
    let ingestDoneAt: number | null = null;
    let keystoneCharge = 0;
    let keystoneSinceReady = 0;

    const pendingTimers: number[] = [];
    const scheduleTimeout = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        const idx = pendingTimers.indexOf(id);
        if (idx !== -1) pendingTimers.splice(idx, 1);
        fn();
      }, ms);
      pendingTimers.push(id);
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
      return { cx: W * 0.5, top: H - 68 + liftY, w: Math.min(680, W - 280) };
    };

    const initAnchor = getComposerAnchor();
    const balloons: BalloonUnit[] = archers.map((a, idx) => {
      const frac = archers.length > 1 ? idx / (archers.length - 1) - 0.5 : 0;
      return {
        archerId: a.id,
        color: a.color,
        x: initAnchor.cx + frac * Math.min(420, initAnchor.w * 0.65),
        y: initAnchor.top - 160,
        r: 24,
        wobble: 0,
        bounceY: 0,
        popped: a.popped,
        isKeystone: false,
        readyToPop: false,
      };
    });

    const arrows: ArrowProj[] = [];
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

    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      mouseX = e.clientX - rect.left;
      mouseY = e.clientY - rect.top;
    };

    const fireHomingArrow = (a: ArcherUnit, golden = false) => {
      const dir = a.side === "left" ? 1 : -1;
      const startX = a.x + dir * 25;
      const startY = a.y - 4;
      arrows.push({
        kind: "homing",
        startX,
        startY,
        x: startX,
        y: startY,
        angle: dir > 0 ? -0.35 : Math.PI + 0.35,
        t: 0,
        dur: golden ? 0.46 : 0.6 + Math.random() * 0.1,
        arcLift: golden ? 76 : 102 + Math.random() * 44,
        color: golden ? KEYSTONE_GLOW : a.color,
        golden,
        targetArcherId: a.id,
      });
      soundFX.playArrowRelease(golden);
      a.recoil = 1;
      a.drawCharge = 0;
    };

    const fireNearMissArrow = (a: ArcherUnit, b: BalloonUnit) => {
      const dir = a.side === "left" ? 1 : -1;
      const startX = a.x + dir * 25;
      const startY = a.y - 4;
      const missSide = Math.random() > 0.5 ? 1 : -1;
      const aimX = b.x + missSide * (b.r + 22);
      const aimY = b.y - 26 - Math.random() * 18;
      const flight = 0.44;
      const grav = 540;
      const vx = (aimX - startX) / flight;
      const vy = (aimY - startY - 0.5 * grav * flight * flight) / flight;
      arrows.push({
        kind: "silly",
        x: startX,
        y: startY,
        vx,
        vy,
        angle: Math.atan2(vy, vx),
        color: a.color,
        life: 0,
      });
      soundFX.playArrowRelease(false);
      a.recoil = 0.9;
      a.drawCharge = 0;
      // Wobble the target balloon right as the arrow whizzes past!
      scheduleTimeout(() => {
        if (!b.popped) {
          b.wobble = 1.25;
          b.bounceY = -7;
          soundFX.playBalloonBoing();
        }
      }, 360);
    };

    const fireSillyArrow = (a: ArcherUnit) => {
      const dir = a.side === "left" ? 1 : -1;
      arrows.push({
        kind: "silly",
        x: a.x + dir * 20,
        y: a.y - 10,
        vx: dir * (160 + Math.random() * 90),
        vy: -560 - Math.random() * 140,
        angle: -Math.PI * 0.4,
        color: a.color,
        life: 0,
      });
      a.recoil = 0.8;
      a.drawCharge = 0;
    };

    const popBalloon = (targetB: BalloonUnit, poppedByUser = false) => {
      if (targetB.popped) return;
      targetB.popped = true;
      const poppedSoFar = balloons.filter((x) => x.popped).length;
      soundFX.playBalloonPop(poppedSoFar);
      const owner = archers.find((u) => u.id === targetB.archerId);
      if (owner) {
        owner.popped = true;
        owner.poppedAt = elapsedSinceStart;
        if (poppedByUser) owner.cheerTimer = 1.05;
      }
      const anc = getComposerAnchor();
      boxTilt += (targetB.x < anc.cx ? -1 : 1) * 3.1;
      rings.push({
        x: targetB.x,
        y: targetB.y,
        r: targetB.r * 0.55,
        maxR: targetB.r * 3.1,
        color: targetB.isKeystone ? "#fffe71" : targetB.color,
        alpha: 0.95,
      });
      for (let k = 0; k < 22; k++) {
        const ang = (Math.PI * 2 * k) / 22 + Math.random() * 0.25;
        const spd = 95 + Math.random() * 220;
        particles.push({
          x: targetB.x,
          y: targetB.y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          color: k % 3 === 0 ? "#ffffff" : targetB.color,
          r: 2.1 + Math.random() * 2.6,
          alpha: 1,
        });
      }
    };

    // Full-body archer tickle trigger (shared by click & pointermove scrubbing)
    let lastTicklePt: { x: number; y: number } | null = null;
    let lastTickleAt = 0;

    const triggerTickle = (a: ArcherUnit, playAudio = true) => {
      a.tickleTimer = 0.85;
      a.sloshAmp = 1.35;
      if (playAudio) soundFX.playTickle();
      for (let k = 0; k < 6; k++) {
        particles.push({
          x: a.x + (Math.random() - 0.5) * 26,
          y: a.y - 18 + (Math.random() - 0.5) * 18,
          vx: (Math.random() - 0.5) * 75,
          vy: -48 - Math.random() * 52,
          color: k % 2 === 0 ? KEYSTONE_GLOW : a.color,
          r: 2.2,
          alpha: 0.95,
        });
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      if (hiddenBgRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;

      // 1. Check balloons first
      for (const b of balloons) {
        if (!b.popped && Math.hypot(px - b.x, myClamp(py) - (b.y + b.bounceY)) <= b.r + 12) {
          if (b.readyToPop) {
            popBalloon(b, true);
          } else {
            b.wobble = 1.35;
            b.bounceY = -11;
            soundFX.playBalloonBoing();
            rings.push({
              x: b.x,
              y: b.y,
              r: b.r * 0.9,
              maxR: b.r * 1.75,
              color: "#949cfe",
              alpha: 0.55,
            });
          }
          return;
        }
      }

      // 2. Click-only full-body archer tickling (NO hover tickling)
      for (const archer of archers) {
        if (archer.departed) continue;
        if (Math.abs(px - archer.x) <= 36 && py >= archer.y - 82 && py <= archer.y + 16) {
          triggerTickle(archer, true);
          return;
        }
      }
    };

    const myClamp = (v: number) => v;

    // pointermove strictly updates cursor style & eye-tracking — NEVER triggers tickling!
    const handlePointerHover = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      mouseX = e.clientX - rect.left;
      mouseY = e.clientY - rect.top;
    };

    canvas.addEventListener("pointermove", handlePointerHover);
    canvas.addEventListener("pointerdown", handlePointerDown);

    const draw3DPlatformAndArcher = (
      a: ArcherUnit,
      now: number,
      isKeystoneArcher: boolean,
      keystoneWaiting: boolean
    ) => {
      const dir = a.side === "left" ? 1 : -1;
      const bw = 36;
      const bh = 46;

      // 3D-Lit Frosted Glass Platform Slab at home position
      const px = a.homeX;
      const py = a.homeY + 33;
      const slabGrad = ctx.createLinearGradient(px - 36, py, px + 36, py + 8);
      slabGrad.addColorStop(0, "rgba(170,160,255,0.08)");
      slabGrad.addColorStop(0.5, "rgba(222,220,255,0.24)");
      slabGrad.addColorStop(1, "rgba(73,73,254,0.12)");
      ctx.fillStyle = slabGrad;
      ctx.beginPath();
      ctx.roundRect(px - 36, py, 72, 7, 3.5);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.22)";
      ctx.lineWidth = 0.8;
      ctx.stroke();

      // Colored platform glow & contact shadow
      ctx.fillStyle = a.color;
      ctx.globalAlpha = a.hopT >= 1 ? 0.26 : 0.08;
      ctx.beginPath();
      ctx.ellipse(px, py + 7, 25, 3.5, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      if (a.hopT > 0.2 && !a.popped && !a.departed) {
        ctx.fillStyle = "rgba(206, 204, 248, 0.78)";
        ctx.font = "500 9.5px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.fillText(a.label, px, py + 21);
      }

      const tickle = a.tickleTimer > 0;
      const cheering = a.cheerTimer > 0;
      const awake = a.hopT > 0.06;

      const wiggle = tickle ? Math.sin(now * 0.032) * 3.0 : 0;
      const cheerHop = cheering ? Math.abs(Math.sin(now * 0.015)) * -7 : 0;
      const walkBob = a.departT > 0 ? Math.abs(Math.sin(now * 0.014)) * -4.5 : 0;
      const idleBob = a.hopT >= 1 && a.departT === 0 ? Math.sin(now * 0.0035 + a.slot) * 1.4 : 0;
      const prox = a.hopT >= 1 && a.departT === 0 ? Math.max(0, 1 - Math.hypot(mouseX - a.x, mouseY - a.y) / 190) : 0;
      const lean =
        prox * (mouseX > a.x ? 3.5 : -3.5) +
        (tickle ? Math.sin(now * 0.024) * 4.5 : 0) +
        (a.hopT < 1 ? (1 - a.hopT) * dir * 11 : 0);

      const sq = a.landSquash;
      const scaleX = 1 + sq * 0.12;
      const scaleY = 1 - sq * 0.1;

      if (a.departed) return;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - Math.max(0, (a.departT - 0.45) / 0.55));
      ctx.translate(a.x + wiggle - dir * a.recoil * 5, a.y + idleBob + cheerHop + walkBob + sq * 3);
      ctx.rotate((lean * Math.PI) / 180);
      ctx.scale(scaleX, scaleY);

      // Animated little legs unfold once woken up (with smooth walk stride on exit)
      if (awake) {
        const legScale = Math.min(1, a.hopT * 2.2);
        const legKick =
          a.departT > 0
            ? Math.sin(now * 0.016) * 6.5
            : tickle || cheering
              ? Math.sin(now * 0.032) * 3.5
              : a.hopT < 1
                ? Math.sin(a.hopT * Math.PI) * 4.5
                : 0;
        ctx.strokeStyle = "rgba(241, 240, 255, 0.9)";
        ctx.lineWidth = 2.4;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(-7, bh / 2 - 1);
        ctx.lineTo(-9, bh / 2 + 10 * legScale - legKick);
        ctx.lineTo(-5, bh / 2 + 10 * legScale - legKick);
        ctx.moveTo(7, bh / 2 - 1);
        ctx.lineTo(9, bh / 2 + 10 * legScale + legKick);
        ctx.lineTo(13, bh / 2 + 10 * legScale + legKick);
        ctx.stroke();
      }

      // 3D-Lit Frosted-Glass Paper Figurine Body
      const fold = 10;
      const traceBody = () => {
        ctx.beginPath();
        ctx.moveTo(-bw / 2 + 7, -bh / 2);
        ctx.lineTo(bw / 2 - fold, -bh / 2);
        ctx.lineTo(bw / 2, -bh / 2 + fold);
        ctx.lineTo(bw / 2, bh / 2 - 7);
        ctx.quadraticCurveTo(bw / 2, bh / 2, bw / 2 - 7, bh / 2);
        ctx.lineTo(-bw / 2 + 7, bh / 2);
        ctx.quadraticCurveTo(-bw / 2, bh / 2, -bw / 2, bh / 2 - 7);
        ctx.lineTo(-bw / 2, -bh / 2 + 7);
        ctx.quadraticCurveTo(-bw / 2, -bh / 2, -bw / 2 + 7, -bh / 2);
        ctx.closePath();
      };

      // Subtle 3D thickness edge shadow behind figurine
      ctx.save();
      ctx.translate(-dir * 2.2, 2.5);
      traceBody();
      ctx.fillStyle = "rgba(73, 73, 254, 0.25)";
      ctx.fill();
      ctx.restore();

      ctx.save();
      traceBody();
      ctx.clip();

      // Translucent obsidian-glass volume gradient
      const glassGrad = ctx.createLinearGradient(-bw / 2, -bh / 2, bw / 2, bh / 2);
      glassGrad.addColorStop(0, "rgba(44, 42, 86, 0.96)");
      glassGrad.addColorStop(0.55, "rgba(17, 15, 38, 0.96)");
      glassGrad.addColorStop(1, "rgba(10, 9, 26, 0.98)");
      ctx.fillStyle = glassGrad;
      ctx.fillRect(-bw / 2, -bh / 2, bw, bh);

      // Glowing internal thermal liquid tummy
      const liqTop = bh / 2 - a.fill * bh;
      const liqGrad = ctx.createLinearGradient(0, liqTop, 0, bh / 2);
      liqGrad.addColorStop(0, a.cached ? "#cedffc" : a.color);
      liqGrad.addColorStop(1, a.cached ? "#4949fe" : "rgba(14, 12, 36, 0.94)");
      ctx.fillStyle = liqGrad;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      ctx.moveTo(-bw / 2, bh / 2);
      for (let lx = -bw / 2; lx <= bw / 2; lx += 3) {
        const wy =
          liqTop +
          Math.sin(lx * 0.24 + a.sloshPhase) * 2.5 * a.sloshAmp +
          Math.cos(lx * 0.42 - a.sloshPhase * 1.4) * 1.0 * a.sloshAmp;
        ctx.lineTo(lx, wy);
      }
      ctx.lineTo(bw / 2, bh / 2);
      ctx.closePath();
      ctx.fill();

      // Luminous meniscus line
      ctx.strokeStyle = "rgba(255,255,255,0.6)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let lx = -bw / 2; lx <= bw / 2; lx += 4) {
        const wy = liqTop + Math.sin(lx * 0.24 + a.sloshPhase) * 2.5 * a.sloshAmp;
        if (lx === -bw / 2) ctx.moveTo(lx, wy);
        else ctx.lineTo(lx, wy);
      }
      ctx.stroke();

      // Rising micro-bubbles
      ctx.fillStyle = "rgba(255,255,255,0.62)";
      for (const bub of a.bubbles) {
        const by = bh / 2 - bub.y;
        if (by > liqTop + 3) {
          ctx.beginPath();
          ctx.arc(bub.x, by, bub.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Top-left 3D glass specular sheen
      const sheen = ctx.createLinearGradient(-bw / 2, -bh / 2, bw / 4, 0);
      sheen.addColorStop(0, "rgba(255,255,255,0.24)");
      sheen.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = sheen;
      ctx.fillRect(-bw / 2, -bh / 2, bw, bh * 0.55);

      ctx.globalAlpha = 1;
      ctx.restore();

      // Specular 3D Rim Highlight
      traceBody();
      ctx.strokeStyle =
        isKeystoneArcher && keystoneWaiting
          ? "#fffe71"
          : a.armed
            ? "rgba(255,255,255,0.85)"
            : "rgba(190,185,255,0.36)";
      ctx.lineWidth = a.armed ? 1.5 : 1.1;
      ctx.stroke();

      // Folded dog-ear flap with subtle shadow
      ctx.beginPath();
      ctx.moveTo(bw / 2 - fold, -bh / 2);
      ctx.lineTo(bw / 2 - fold, -bh / 2 + fold);
      ctx.lineTo(bw / 2, -bh / 2 + fold);
      ctx.fillStyle = "rgba(222,220,255,0.22)";
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.34)";
      ctx.lineWidth = 0.9;
      ctx.stroke();

      // Eyes (dormant -> awake tracking -> happy ^ ^ on tickle/cheer)
      const eyeY = -7;
      if (!awake || a.blinkTimer < 0) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(-9, eyeY);
        ctx.lineTo(-3, eyeY);
        ctx.moveTo(3, eyeY);
        ctx.lineTo(9, eyeY);
        ctx.stroke();
      } else if (tickle || cheering) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.8;
        [-6, 6].forEach((ex) => {
          ctx.beginPath();
          ctx.arc(ex, eyeY + 2, 3.4, Math.PI, 0);
          ctx.stroke();
        });
        ctx.fillStyle = cheering ? "rgba(255, 254, 113, 0.85)" : "rgba(254, 95, 20, 0.85)";
        ctx.beginPath();
        ctx.arc(-10.5, eyeY + 4, 2.5, 0, Math.PI * 2);
        ctx.arc(10.5, eyeY + 4, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(0, eyeY + 7, 3.1, 0, Math.PI);
        ctx.fill();
      } else {
        const ang = Math.atan2(mouseY - a.y, mouseX - a.x);
        const pxEye = Math.cos(ang) * 1.6;
        const pyEye = Math.sin(ang) * 1.6;
        [-6, 6].forEach((ex) => {
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(ex, eyeY, 3.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#050410";
          ctx.beginPath();
          ctx.arc(ex + pxEye, eyeY + pyEye, 1.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#fff";
          ctx.beginPath();
          ctx.arc(ex + pxEye - 0.6, eyeY + pyEye - 0.6, 0.65, 0, Math.PI * 2);
          ctx.fill();
        });
      }

      // Arms, Persistent Drawn Bow & Droop ("lost focus") when tickled
      if (awake) {
        ctx.strokeStyle = "rgba(241, 240, 255, 0.92)";
        ctx.lineWidth = 2.2;
        ctx.lineCap = "round";
        if (a.armed && !a.popped) {
          const pull =
            isKeystoneArcher && keystoneWaiting
              ? 6 + keystoneCharge * 8
              : 4 + a.drawCharge * 7;
          const droopRad = dir * a.bowDroop * (48 * Math.PI) / 180;
          const equipScale = 0.55 + a.bowEquip * 0.45;

          ctx.save();
          ctx.translate(dir * (bw / 2 - 2), 2);
          ctx.rotate(droopRad);
          ctx.scale(equipScale, equipScale);

          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(dir * 14, -4);
          ctx.moveTo(-dir * (bw / 2 - 6), 1);
          ctx.lineTo(dir * (6 - pull), -4);
          ctx.stroke();

          const bowX = dir * 14;
          ctx.strokeStyle = isKeystoneArcher ? KEYSTONE_GOLD : "#cedffc";
          ctx.lineWidth = isKeystoneArcher ? 2.2 : 1.9;
          ctx.beginPath();
          ctx.arc(
            bowX - dir * 5,
            -4,
            13,
            dir > 0 ? -1.1 : Math.PI - 1.1,
            dir > 0 ? 1.1 : Math.PI + 1.1
          );
          ctx.stroke();

          ctx.strokeStyle = "rgba(255,255,255,0.78)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(bowX + dir * 1, -15);
          ctx.lineTo(bowX - dir * pull, -4);
          ctx.lineTo(bowX + dir * 1, 7);
          ctx.stroke();

          const tipX = bowX + dir * 11;
          ctx.strokeStyle = isKeystoneArcher ? KEYSTONE_GLOW : a.color;
          ctx.lineWidth = isKeystoneArcher ? 2.2 : 1.8;
          ctx.beginPath();
          ctx.moveTo(bowX - dir * pull, -4);
          ctx.lineTo(tipX, -4);
          ctx.stroke();

          if (isKeystoneArcher && keystoneWaiting) {
            for (let s = 0; s < 3; s++) {
              const sa = now * 0.007 + (s * Math.PI * 2) / 3;
              const sr = 6 + (1 - keystoneCharge) * 4.5;
              ctx.fillStyle = s === 0 ? "#ffffff" : KEYSTONE_GOLD;
              ctx.beginPath();
              ctx.arc(tipX + Math.cos(sa) * sr, -4 + Math.sin(sa) * sr, 1.8, 0, Math.PI * 2);
              ctx.fill();
            }
          }
          ctx.restore();
        } else if (tickle || cheering) {
          const flap = Math.sin(now * 0.036) * 5;
          ctx.beginPath();
          ctx.moveTo(-bw / 2, 0);
          ctx.lineTo(-bw / 2 - 10, -8 + flap);
          ctx.moveTo(bw / 2, 0);
          ctx.lineTo(bw / 2 + 10, -8 - flap);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(-bw / 2, 2);
          ctx.lineTo(-bw / 2 - 6, 9);
          ctx.moveTo(bw / 2, 2);
          ctx.lineTo(bw / 2 + 6, 9);
          ctx.stroke();
        }
      }

      if (a.count > 1 && a.hopT > 0.6) {
        ctx.fillStyle = "rgba(11, 10, 27, 0.92)";
        ctx.strokeStyle = a.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(-15, -bh / 2 - 18, 30, 14, 7);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = "600 9px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.fillText(`×${a.count}`, 0, -bh / 2 - 8);
      } else if (a.cached && a.hopT > 0.6) {
        ctx.fillStyle = "#cedffc";
        ctx.font = "600 8.5px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.fillText("✦ CACHED", 0, -bh / 2 - 8);
      }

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

    // ETA-divided equal-spaced timeline (0..1) with persistent EMA calibration
    const etaStats = loadEtaStats();
    const fileBytes = files.map((f) => Math.max(50000, f.size || 500000));
    const etaInit = estimateTotalIngestSec(fileBytes, {
      deepScientific: deepSciRef.current,
      forceOcr: forceOcrRef.current,
      stats: etaStats,
    });
    let activeEtaSec = etaInit.totalSec;
    let emaSaved = false;

    const completedParseIds = new Set<string>();
    const seedSt = ingestRef.current;
    Object.values(seedSt.papers).forEach((p) => {
      if (p.phase === "parsed" || p.phase === "embed_index" || p.phase === "delta_skip") {
        completedParseIds.add(p.paper_id);
      }
    });
    const tStartMs = performance.now();
    let parseEndSec: number | null = null;
    let embedStartSec: number | null = seedSt.phase === "embed_index" ? 0 : null;
    let embedEndSec: number | null = null;
    let restoreStartSec: number | null = seedSt.phase === "llm_restore" ? 0 : null;
    let timelineProgress = 0;
    let lastEtaUiAt = 0;
    const trialFired = new Set<string>();

    // Native 60 FPS loop (continues updating in memory even while hiddenInBackground === true)
    const frame = (now: number) => {
      raf = 0;
      if (!pageVisible) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      elapsedSinceStart = (now - tStartMs) / 1000;

      const st = ingestRef.current;
      Object.values(st.papers).forEach((p) => {
        if (p.phase === "parsed" || p.phase === "embed_index" || p.phase === "delta_skip") {
          completedParseIds.add(p.paper_id);
        }
      });

      if (st.phase === "embed_index" && embedStartSec === null) {
        embedStartSec = elapsedSinceStart;
        if (parseEndSec === null) parseEndSec = elapsedSinceStart;
      }
      if (st.phase === "llm_restore" && restoreStartSec === null) {
        restoreStartSec = elapsedSinceStart;
        if (embedEndSec === null) embedEndSec = elapsedSinceStart;
        if (parseEndSec === null) parseEndSec = elapsedSinceStart;
      }

      const ingestFinished = !st.active || st.phase === "complete";
      if (ingestFinished && ingestDoneAt === null) {
        ingestDoneAt = elapsedSinceStart;
        if (parseEndSec === null) parseEndSec = elapsedSinceStart;
        if (embedEndSec === null) embedEndSec = elapsedSinceStart;
      }
      const isFullyReady = ingestFinished && llmRef.current;

      // Save EMA calibration once when run completes
      if (isFullyReady && !emaSaved && elapsedSinceStart > 2.0) {
        emaSaved = true;
        const alpha = 0.35;
        const nPdf = Math.max(1, files.length);
        const totalMb = Math.max(
          0.2,
          fileBytes.reduce((acc, b) => acc + b / (1024 * 1024), 0)
        );
        const actualParse = parseEndSec ?? etaInit.parseSec;
        const actualEmbed =
          embedStartSec !== null && embedEndSec !== null
            ? Math.max(1, embedEndSec - embedStartSec)
            : etaInit.embedSec;
        const actualRestore =
          restoreStartSec !== null
            ? Math.max(2, elapsedSinceStart - restoreStartSec)
            : etaInit.restoreSec;
        const prev = loadEtaStats();
        saveEtaStats({
          secPerPdfBase: prev.secPerPdfBase * (1 - alpha) + Math.max(0.4, (actualParse * 0.45) / nPdf) * alpha,
          secPerMbParse: prev.secPerMbParse * (1 - alpha) + Math.max(0.3, (actualParse * 0.55) / totalMb) * alpha,
          embedSecPerPdf: prev.embedSecPerPdf * (1 - alpha) + Math.max(0.25, actualEmbed / nPdf) * alpha,
          llmRestoreSec: prev.llmRestoreSec * (1 - alpha) + Math.max(4.0, actualRestore) * alpha,
        });
      }

      // Smooth online recalibration of equal-slot pace
      const nominalRate = 1 / Math.max(8, activeEtaSec);
      let rate = nominalRate;
      const aliveCountNow = balloons.filter((b) => !b.popped).length;

      if (isFullyReady) {
        const rem = Math.max(0.01, 1 - timelineProgress);
        const drainDur =
          aliveCountNow <= 1 ? 0.35 : Math.min(1.4, Math.max(0.5, aliveCountNow * 0.28));
        rate = rem / drainDur;
      } else if (st.phase === "llm_restore" && restoreStartSec !== null) {
        const remRestore = Math.max(2.0, etaInit.restoreSec - (elapsedSinceStart - restoreStartSec));
        const remP = Math.max(0.005, 0.985 - timelineProgress);
        rate = Math.min(2.0 * nominalRate, Math.max(0.25 * nominalRate, remP / remRestore));
        if (timelineProgress > 0.96) rate *= 0.35;
      } else if (st.phase === "embed_index" && embedStartSec !== null) {
        const embedRem = Math.max(1.5, etaInit.embedSec - (elapsedSinceStart - embedStartSec));
        const estRemTotal = embedRem + etaInit.restoreSec;
        const remP = Math.max(0.02, 0.95 - timelineProgress);
        rate = Math.min(2.2 * nominalRate, Math.max(0.45 * nominalRate, remP / estRemTotal));
      } else if (completedParseIds.size >= 2 && elapsedSinceStart > 2.0) {
        const projParse = (elapsedSinceStart / completedParseIds.size) * files.length;
        const nextTotal = Math.max(10, projParse + etaInit.embedSec + etaInit.restoreSec);
        activeEtaSec += (nextTotal - activeEtaSec) * Math.min(1, dt * 1.2);
        rate = 1 / activeEtaSec;
      }

      const capP = isFullyReady ? 1.0 : 0.988;
      timelineProgress = Math.min(capP, timelineProgress + rate * dt);

      if (now - lastEtaUiAt > 500) {
        lastEtaUiAt = now;
        const remSec = isFullyReady
          ? 0
          : Math.max(1, Math.round((1 - timelineProgress) / Math.max(0.004, rate)));
        setEtaRemainingSec(remSec);
      }

      // 1. Equal-width per-balloon choreography across slots 0 .. K-1
      archers.forEach((a, i) => {
        if (elapsedSinceStart > a.hopDelay && a.hopT < 1) {
          if (!a.hopSoundPlayed) {
            a.hopSoundPlayed = true;
            if (!hiddenBgRef.current) soundFX.playFigurineHop(a.slot);
          }
          const prev = a.hopT;
          a.hopT = Math.min(1, a.hopT + dt / 0.85);
          if (prev < 1 && a.hopT >= 1) {
            a.landSquash = 1;
            a.sloshAmp = 1.15;
          }
        }
        a.landSquash *= Math.pow(0.015, dt);

        if (a.popped && a.poppedAt !== null) {
          const sincePop = elapsedSinceStart - a.poppedAt;
          if (sincePop >= 0.35) {
            a.departT = Math.min(1, a.departT + dt / 1.1);
            if (a.departT >= 1) a.departed = true;
          }
          const exitDir = a.side === "left" ? -1 : 1;
          const exitEase = a.departT * a.departT;
          a.x = a.homeX + exitDir * exitEase * 128;
          a.y = a.homeY;
        } else {
          const ease = 1 - Math.pow(1 - a.hopT, 3);
          const arcY = Math.sin(a.hopT * Math.PI) * -64;
          a.x = a.originX + (a.homeX - a.originX) * ease;
          a.y = a.originY + (a.homeY - a.originY) * ease + arcY;
        }

        const matched = a.paperIds.map((pid) => st.papers[pid]).filter(Boolean);
        const allCached =
          matched.length === a.paperIds.length &&
          matched.length > 0 &&
          matched.every((m) => m.phase === "delta_skip");
        if (allCached) a.cached = true;

        const slotEval = evaluateEqualSlot(i, archers.length, timelineProgress, isFullyReady);
        if (!a.popped) {
          a.targetFill = Math.max(0.06, slotEval.fill);
        }

        const prevFill = a.fill;
        a.fill += (a.targetFill - a.fill) * Math.min(1, dt * (isFullyReady ? 6.5 : 4.2));
        if (a.fill - prevFill > 0.004) a.sloshAmp = Math.min(1.3, a.sloshAmp + 0.14);
        a.sloshPhase += dt * 4.8;
        a.sloshAmp = Math.max(0.2, a.sloshAmp * Math.pow(0.3, dt));
        a.tickleTimer = Math.max(0, a.tickleTimer - dt * 1.15);
        a.cheerTimer = Math.max(0, a.cheerTimer - dt);
        a.recoil = Math.max(0, a.recoil - dt * 3.8);
        a.blinkTimer -= dt;
        if (a.blinkTimer < -0.14) a.blinkTimer = 2.2 + Math.random() * 2.8;

        const targetDroop = a.tickleTimer > 0 && a.armed && !a.popped ? 1 : 0;
        a.bowDroop += (targetDroop - a.bowDroop) * Math.min(1, dt * (targetDroop ? 8 : 5.5));

        for (const bub of a.bubbles) {
          bub.y += bub.vy * dt;
          if (bub.y > a.fill * 42) {
            bub.y = 2;
            bub.x = (Math.random() - 0.5) * 20;
          }
        }

        if (
          a.hopT >= 0.85 &&
          (slotEval.stage === "trial" || slotEval.stage === "aim_hit" || slotEval.stage === "popped") &&
          !a.armed
        ) {
          a.armed = true;
          a.armedAt = elapsedSinceStart;
          a.bowEquip = 0.01;
          a.drawCharge = 0.25;
          if (!hiddenBgRef.current) soundFX.playSoftClick();
        } else if (a.armed && !a.popped) {
          a.bowEquip = Math.min(1, a.bowEquip + dt / 0.45);
          if (a.tickleTimer <= 0) {
            a.drawCharge = Math.min(1, a.drawCharge + dt / 0.55);
          }
        }

        const b = balloons[i];
        if (!b || b.popped) return;
        if (slotEval.stage === "trial" && !trialFired.has(a.id) && a.armed && a.tickleTimer <= 0) {
          trialFired.add(a.id);
          fireNearMissArrow(a, b);
        }
        const hasHoming = arrows.some((ar) => ar.kind === "homing" && ar.targetArcherId === a.id);
        if (slotEval.stage === "popped" && !hasHoming) {
          fireHomingArrow(a, i === archers.length - 1);
        }
      });

      const aliveBalloons = balloons.filter((b) => !b.popped);
      balloons.forEach((b, i) => {
        const slotEval = evaluateEqualSlot(i, archers.length, timelineProgress, isFullyReady);
        b.isKeystone = i === archers.length - 1 && !b.popped;
        b.readyToPop = !b.popped && slotEval.stage === "aim_hit" && (!b.isKeystone || isFullyReady);
      });

      const keystoneBalloon = aliveBalloons.length === 1 ? aliveBalloons[0] : null;
      const keystoneArcher = keystoneBalloon
        ? archers.find((u) => u.id === keystoneBalloon.archerId) ?? null
        : null;
      const keystoneWaiting = Boolean(keystoneBalloon && !isFullyReady);
      if (keystoneWaiting) {
        keystoneCharge = 0.5 + 0.5 * Math.sin(elapsedSinceStart * 2.8);
      }

      // 3. Bold higher lift (~45% viewport) clamped so balloons never clip the top bar
      const topSafeMargin = 155;
      const composerRestTop = H - 108;
      const maxAllowedLift = Math.max(180, composerRestTop - topSafeMargin - 120);
      const maxLift = Math.min(430, H * 0.46, maxAllowedLift);
      const aliveRatio = balloons.length > 0 ? aliveBalloons.length / balloons.length : 0;

      if (aliveBalloons.length > 0) {
        const targetLift = -maxLift * Math.pow(aliveRatio, 0.9);
        liftY += (targetLift - liftY) * Math.min(1, dt * 4.2);
        boxTilt *= Math.pow(0.08, dt);
      } else if (!landed) {
        liftVy += 1950 * dt;
        liftY += liftVy * dt;
        boxTilt *= Math.pow(0.02, dt);
        if (liftY >= 0) {
          liftY = 0;
          if (Math.abs(liftVy) > 130) {
            liftVy = -liftVy * 0.28;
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

      if (composerShellRef.current) {
        composerShellRef.current.style.transform =
          landed && liftY === 0
            ? ""
            : `translate3d(0, ${liftY.toFixed(1)}px, 0) rotate(${boxTilt.toFixed(2)}deg)`;
      }

      // Anchor balloon Y directly to lifted composer top edge with short taut strings (74..102px)
      const anchor = getComposerAnchor();
      const spreadW = Math.min(anchor.w * 0.84, Math.max(180, aliveBalloons.length * 46));
      let cursorPointer = false;
      aliveBalloons.forEach((b, idx) => {
        const frac = aliveBalloons.length > 1 ? idx / (aliveBalloons.length - 1) - 0.5 : 0;
        const tx = anchor.cx + frac * spreadW + Math.sin(now * 0.002 + idx) * 5;
        const stringLen = 74 + (idx % 3) * 14;
        const ty = anchor.top - stringLen - b.r + Math.cos(now * 0.0025 + idx * 1.3) * 4;
        b.x += (tx - b.x) * Math.min(1, dt * 6.5);
        b.y += (ty - b.y) * Math.min(1, dt * 6.5);
        b.wobble *= Math.pow(0.05, dt);
        b.bounceY *= Math.pow(0.04, dt);
        if (Math.hypot(mouseX - b.x, mouseY - (b.y + b.bounceY)) <= b.r + 12) {
          cursorPointer = true;
        }
      });
      if (!cursorPointer) {
        cursorPointer = archers.some((a) => Math.hypot(mouseX - a.x, mouseY - a.y) < 38);
      }
      canvas.style.cursor = cursorPointer ? "pointer" : "default";

      // 4. Update Arrows & Particles
      for (let i = arrows.length - 1; i >= 0; i--) {
        const ar = arrows[i];
        if (ar.kind === "homing") {
          const targetB = balloons.find((bl) => bl.archerId === ar.targetArcherId && !bl.popped);
          if (!targetB) {
            arrows.splice(i, 1);
            continue;
          }
          const prevX = ar.x;
          const prevY = ar.y;
          ar.t = Math.min(1, ar.t + dt / ar.dur);
          const u = ar.t;
          const inv = 1 - u;
          const cx = (ar.startX + targetB.x) * 0.5;
          const cy = Math.min(ar.startY, targetB.y) - ar.arcLift;
          ar.x = inv * inv * ar.startX + 2 * inv * u * cx + u * u * targetB.x;
          ar.y = inv * inv * ar.startY + 2 * inv * u * cy + u * u * targetB.y;
          ar.angle = Math.atan2(ar.y - prevY, ar.x - prevX);
          if (ar.t >= 0.98) {
            popBalloon(targetB, false);
            arrows.splice(i, 1);
          }
        } else {
          ar.life += dt;
          ar.vy += 580 * dt;
          ar.x += ar.vx * dt;
          ar.y += ar.vy * dt;
          ar.angle = Math.atan2(ar.vy, ar.vx);
          if (ar.life > 1.6 || ar.y > H + 60) arrows.splice(i, 1);
        }
      }

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vy += 260 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.alpha -= dt * 1.4;
        if (p.alpha <= 0) particles.splice(i, 1);
      }

      for (let i = rings.length - 1; i >= 0; i--) {
        const rg = rings[i];
        rg.r += (rg.maxR - rg.r) * Math.min(1, dt * 10);
        rg.alpha -= dt * 2.2;
        if (rg.alpha <= 0) rings.splice(i, 1);
      }

      // ================== RENDER FOREGROUND ==================
      ctx.clearRect(0, 0, W, H);

      for (const b of aliveBalloons) {
        const by = b.y + b.bounceY;
        const knotX = b.x;
        const knotY = by + b.r * 1.3;
        const anchorX = anchor.cx + (b.x - anchor.cx) * 0.42;
        const anchorY = anchor.top + 2;
        ctx.strokeStyle = "rgba(222, 220, 255, 0.34)";
        ctx.lineWidth = 1.15;
        ctx.beginPath();
        ctx.moveTo(knotX, knotY);
        ctx.quadraticCurveTo(
          (knotX + anchorX) * 0.5 + Math.sin(now * 0.003 + b.x) * 4,
          (knotY + anchorY) * 0.5 + 14,
          anchorX,
          anchorY
        );
        ctx.stroke();

        ctx.fillStyle = "rgba(241,240,255,0.65)";
        ctx.beginPath();
        ctx.arc(anchorX, anchorY, 2.2, 0, Math.PI * 2);
        ctx.fill();

        const hovered = Math.hypot(mouseX - b.x, mouseY - by) <= b.r + 12;
        drawGlossyTeardrop(
          ctx,
          b.x,
          by,
          b.r,
          b.isKeystone ? KEYSTONE_GOLD : b.color,
          b.wobble,
          b.readyToPop,
          b.isKeystone,
          hovered,
          now
        );
      }

      for (const a of archers) {
        draw3DPlatformAndArcher(a, now, keystoneArcher?.id === a.id, keystoneWaiting);
      }

      for (const rg of rings) {
        ctx.globalAlpha = Math.max(0, rg.alpha);
        ctx.strokeStyle = rg.color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(rg.x, rg.y, rg.r, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      for (const ar of arrows) {
        ctx.save();
        ctx.translate(ar.x, ar.y);
        ctx.rotate(ar.angle);
        ctx.strokeStyle = ar.color;
        ctx.lineWidth = ar.kind === "homing" && ar.golden ? 3 : 2.4;
        ctx.beginPath();
        ctx.moveTo(-17, 0);
        ctx.lineTo(9, 0);
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.moveTo(11, 0);
        ctx.lineTo(4, -3.5);
        ctx.lineTo(4, 3.5);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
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
      pendingTimers.forEach((id) => window.clearTimeout(id));
      pendingTimers.length = 0;
      parentRo?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("resize", resize);
      canvas.removeEventListener("pointermove", handlePointerHover);
      canvas.removeEventListener("pointerdown", handlePointerDown);
      if (composerShellRef.current) composerShellRef.current.style.transform = "";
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
    let liftY = 0;
    let liftVy = 0;
    let tilt = 0;
    let wakeRequested = false;
    let dropped = false;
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
      tilt += b.side * -3.6;
      rings.push({ x: b.x, y: b.y, r: b.r * 0.5, maxR: b.r * 2.8, color: b.color, alpha: 0.9 });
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
        });
      }
    };

    const onWindowClick = (e: MouseEvent) => {
      const mx = e.clientX;
      const my = e.clientY;
      for (const b of sBalloons) {
        if (!b.popped && Math.hypot(mx - b.x, my - b.y) <= b.r + 12) {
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
      const over = sBalloons.some(
        (b) => !b.popped && Math.hypot(mouseX - b.x, mouseY - b.y) <= b.r + 12
      );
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
      // Keep composer firmly docked at bottom during standby too — never lift or glide midway
      if (composerShellRef.current) {
        composerShellRef.current.style.transform = "";
      }
      if (alive.length === 0) {
        dropped = true;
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

            ctx.fillStyle = "rgba(241,240,255,0.65)";
            ctx.beginPath();
            ctx.arc(anchorX, anchorY, 2, 0, Math.PI * 2);
            ctx.fill();

            const hovered = Math.hypot(mouseX - b.x, mouseY - b.y) <= b.r + 12;
            drawGlossyTeardrop(
              ctx,
              b.x,
              b.y,
              b.r,
              b.color,
              b.wobble,
              !wakeRequested,
              alive.length === 1 && wakeRequested,
              hovered,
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
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(rg.x, rg.y, rg.r, 0, Math.PI * 2);
        ctx.stroke();
      }

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vy += 240 * dt;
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
    const etaSuffix =
      etaRemainingSec !== null && etaRemainingSec > 0 && ingest.phase !== "complete"
        ? ` · ~${etaRemainingSec}s left`
        : "";
    const stageStatusLabel =
      ingest.phase === "embed_index"
        ? `Embedding & indexing ${totalFiles} file${totalFiles === 1 ? "" : "s"} into SQLite & Graph…${etaSuffix}`
        : ingest.phase === "llm_restore"
          ? `Restoring local LLM… (${doneFiles}/${totalFiles} indexed)${etaSuffix}`
          : ingest.phase === "complete"
            ? `Indexed ${totalFiles}/${totalFiles} file${totalFiles === 1 ? "" : "s"}`
            : `Parsing ${Math.min(doneFiles, totalFiles)}/${totalFiles}${latestActivePaper ? ` — ${latestActivePaper}` : "…"}${etaSuffix}`;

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
        <div
          className={`pointer-events-none absolute left-1/2 top-4 z-40 -translate-x-1/2 rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/82 px-4 py-1.5 font-mono text-[11px] tracking-wide text-[#e8e7ff] shadow-lg backdrop-blur-md transition-opacity duration-300 ${
            !stageEntered || fadingOut ? "opacity-0" : "opacity-100"
          }`}
        >
          {stageStatusLabel}
        </div>
        {!ingest.active && !fadingOut && !isHiddenBg && (
          <button
            type="button"
            onClick={() => {
              if (composerShellRef.current) composerShellRef.current.style.transform = "";
              setStageVisible(false);
              onClearBackground?.();
              onComposerDockedChange(llmOnline);
            }}
            className="absolute right-4 top-3 z-40 cursor-pointer rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/85 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-[#f1f0ff] backdrop-blur-md hover:border-[#949cfe]/60"
          >
            Skip Drop
          </button>
        )}
        {ingest.active && !fadingOut && !isHiddenBg && (
          <button
            type="button"
            onClick={() => {
              onBackground?.();
            }}
            className="absolute right-4 top-3 z-40 cursor-pointer rounded-full border border-[#949cfe]/35 bg-[#0b0a1b]/88 px-3.5 py-1.5 font-mono text-[10.5px] tracking-wider text-[#cedffc] shadow-lg backdrop-blur-md transition-colors hover:border-[#cedffc]/60 hover:bg-[#1a1838]"
          >
            Continue in background
          </button>
        )}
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