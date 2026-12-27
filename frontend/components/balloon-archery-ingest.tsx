"use client";

import React, { useEffect, useRef, useState } from "react";
import { soundFX } from "@/lib/sound";
import type { IngestTelemetryState } from "@/lib/ui-types";

export interface BalloonArcheryIngestProps {
  ingest: IngestTelemetryState;
  backgrounded?: boolean;
  onBackground?: () => void;
  llmOnline: boolean;
  statusLoaded: boolean;
  workbenchActive: boolean;
  composerShellRef: React.RefObject<HTMLDivElement | null>;
  onComposerDockedChange: (docked: boolean) => void;
  onStageActiveChange?: (active: boolean) => void;
  onStartLlm: () => void;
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
  onBackground,
  llmOnline,
  statusLoaded,
  workbenchActive,
  composerShellRef,
  onComposerDockedChange,
  onStageActiveChange,
  onStartLlm,
}: BalloonArcheryIngestProps) {
  const ingestCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const standbyCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [stageVisible, setStageVisible] = useState(false);
  const [stageEntered, setStageEntered] = useState(false);
  const [fadingOut, setFadingOut] = useState(false);
  const [standbyActive, setStandbyActive] = useState(false);

  const ingestRef = useRef(ingest);
  ingestRef.current = ingest;
  const llmRef = useRef(llmOnline);
  llmRef.current = llmOnline;
  const onDockedRef = useRef(onComposerDockedChange);
  onDockedRef.current = onComposerDockedChange;
  const onStageRef = useRef(onStageActiveChange);
  onStageRef.current = onStageActiveChange;
  const onStartLlmRef = useRef(onStartLlm);
  onStartLlmRef.current = onStartLlm;

  useEffect(() => {
    onStageRef.current?.(stageVisible);
  }, [stageVisible]);

  useEffect(() => {
    if (ingest.active && !backgrounded) {
      setStandbyActive(false);
      setFadingOut(false);
      setStageEntered(false);
      setStageVisible(true);
      onDockedRef.current(false);
      requestAnimationFrame(() => requestAnimationFrame(() => setStageEntered(true)));
    } else if (ingest.active && backgrounded) {
      if (composerShellRef.current) composerShellRef.current.style.transform = "";
      setStageVisible(false);
      onDockedRef.current(true);
    }
  }, [ingest.active, backgrounded, composerShellRef]);

  useEffect(() => {
    if (stageVisible || !statusLoaded) return;
    if (!llmOnline && workbenchActive) {
      onDockedRef.current(false);
      setStandbyActive(true);
    } else if (llmOnline && !standbyActive) {
      onDockedRef.current(true);
      if (composerShellRef.current) composerShellRef.current.style.transform = "";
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

    const unitCount = Math.min(10, Math.max(1, files.length));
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

    const archers: ArcherUnit[] = buckets.map((b, i) => {
      const side: "left" | "right" = i % 2 === 0 ? "left" : "right";
      const slot = Math.floor(i / 2);
      const color = BALLOON_COLORS[i % BALLOON_COLORS.length];
      const home = computeHome(side, slot);
      const originX = b.origin ? b.origin.x : side === "left" ? 36 : W - 36;
      const originY = b.origin ? b.origin.y : home.y;
      const rawName = b.paperIds[0].replace(/\.pdf$/i, "");
      const label = b.paperIds.length > 1 ? `Squad ×${b.paperIds.length}` : rawName.slice(0, 14);
      const orderRank = armOrder.indexOf(i);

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
        x: originX,
        y: originY,
        hopDelay: 0.08 + i * 0.18,
        hopT: 0,
        hopSoundPlayed: false,
        landSquash: 0,
        armedAt: 0,
        unlockAt: null,
        missedOnce: false,
        willMissFirst: Math.random() < 0.45,
        fill: 0.06,
        targetFill: 0.06,
        fillSpeed: 1.8,
        armDelay: 0,
        cached: false,
        blinkTimer: 1.2 + Math.random() * 2.4,
        tickleTimer: 0,
        cheerTimer: 0,
        sloshAmp: 0.35,
        sloshPhase: Math.random() * Math.PI * 2,
        armed: false,
        popped: false,
        drawCharge: 0,
        recoil: 0,
        bowEquip: 0,
        bowDroop: 0,
        fillDuration: 5.0 + Math.random() * 1.0,
        waveIdx: Math.floor(orderRank / 2),
        inWaveSlot: orderRank % 2,
        fillStartedAt: null,
        poppedAt: null,
        departT: 0,
        departed: false,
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
        y: initAnchor.top - 108,
        r: 24,
        wobble: 0,
        bounceY: 0,
        popped: false,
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

    // Interactive Co-op Click: Pop Ready Balloons, Wobble Busy Balloons, or Tickle Archers!
    const onClick = (e: MouseEvent) => {
      const mx = e.clientX;
      const my = e.clientY;

      // 1. Check balloons first so users can take initiative!
      for (const b of balloons) {
        if (!b.popped && Math.hypot(mx - b.x, my - (b.y + b.bounceY)) <= b.r + 12) {
          if (b.readyToPop) {
            popBalloon(b, true);
          } else {
            // Tactile elastic feedback: still indexing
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

      // Check archers for gentle tickle physics (pauses shot & droops bow if aiming)
      for (const a of archers) {
        if (!a.departed && Math.hypot(mx - a.x, my - a.y) < 42) {
          a.tickleTimer = 0.85;
          a.sloshAmp = 1.35;
          soundFX.playTickle();
          for (let k = 0; k < 6; k++) {
            particles.push({
              x: a.x + (Math.random() - 0.5) * 24,
              y: a.y - 12,
              vx: (Math.random() - 0.5) * 65,
              vy: -42 - Math.random() * 48,
              color: k % 2 === 0 ? KEYSTONE_GLOW : a.color,
              r: 2.1,
              alpha: 0.9,
            });
          }
          return;
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    canvas.addEventListener("click", onClick);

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

      if (a.hopT > 0.2) {
        ctx.fillStyle = "rgba(206, 204, 248, 0.7)";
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

    // Native 60 FPS loop for silky-smooth ingest theatre choreography
    const frame = (now: number) => {
      raf = 0;
      if (!pageVisible) return;
      const dt = Math.min(0.033, Math.max(0.001, (now - last) / 1000));
      last = now;
      elapsedSinceStart += dt;

      const st = ingestRef.current;
      const ingestFinished = !st.active || st.phase === "complete";
      if (ingestFinished && ingestDoneAt === null) {
        ingestDoneAt = elapsedSinceStart;
      }
      const readyToDrop = ingestFinished && llmRef.current;

      // Active wave pointer: advance immediately once all archers in the current wave have popped
      let activeWave = 0;
      const maxWave = Math.max(0, ...archers.map((u) => u.waveIdx));
      while (
        activeWave < maxWave &&
        archers.filter((u) => u.waveIdx === activeWave).every((u) => u.popped)
      ) {
        activeWave += 1;
      }

      // 1. Slow Weighty Platform Landing (1.1s-1.35s) + Wave-Based Liquid Fill (5-6s) + Walk-Off Exit
      for (const a of archers) {
        if (elapsedSinceStart > a.hopDelay && a.hopT < 1) {
          if (!a.hopSoundPlayed) {
            a.hopSoundPlayed = true;
            soundFX.playFigurineHop(a.slot);
          }
          const prev = a.hopT;
          a.hopT = Math.min(1, a.hopT + dt / 1.22);
          if (prev < 1 && a.hopT >= 1) {
            a.landSquash = 1;
            a.sloshAmp = 1.15;
          }
        }
        a.landSquash *= Math.pow(0.015, dt);

        if (a.popped && a.poppedAt !== null) {
          // Wait ~0.35s beat, then walk smoothly off the platform toward the screen edge (~1.3s)
          const sincePop = elapsedSinceStart - a.poppedAt;
          if (sincePop >= 0.35) {
            a.departT = Math.min(1, a.departT + dt / 1.3);
            if (a.departT >= 1) a.departed = true;
          }
          const exitDir = a.side === "left" ? -1 : 1;
          const exitEase = a.departT * a.departT;
          a.x = a.homeX + exitDir * exitEase * 128;
          a.y = a.homeY;
        } else {
          // Smooth parabolic landing arc from dormant sidebar position to platform
          const ease = 1 - Math.pow(1 - a.hopT, 3);
          const arcY = Math.sin(a.hopT * Math.PI) * -72;
          a.x = a.originX + (a.homeX - a.originX) * ease;
          a.y = a.originY + (a.homeY - a.originY) * ease + arcY;
        }

        const matched = a.paperIds.map((pid) => st.papers[pid]).filter(Boolean);
        const allCached =
          matched.length === a.paperIds.length &&
          matched.length > 0 &&
          matched.every((m) => m.phase === "delta_skip");
        if (allCached) a.cached = true;

        // Wave-based fill: 1-2 concurrent PDFs, starting immediately on land, 5-6s smooth fill
        const inActiveWave = a.waveIdx <= activeWave;
        if (a.hopT >= 1 && !a.popped && inActiveWave && a.fillStartedAt === null) {
          a.fillStartedAt = elapsedSinceStart + a.inWaveSlot * 1.4;
        }
        if (a.fillStartedAt !== null && !a.popped) {
          const fillElapsed = elapsedSinceStart - a.fillStartedAt;
          if (fillElapsed > 0) {
            const dur = readyToDrop ? 0.55 : a.fillDuration;
            const prog = Math.min(1, fillElapsed / dur);
            const eased = 1 - Math.pow(1 - prog, 2);
            a.targetFill = Math.max(a.targetFill, 0.06 + eased * 0.94);
          }
        }
        if (readyToDrop && !a.popped) {
          a.targetFill = Math.min(1, a.targetFill + dt * 2.4);
        }

        const prevFill = a.fill;
        a.fill += (a.targetFill - a.fill) * Math.min(1, dt * (readyToDrop ? 6.5 : 3.4));
        if (a.fill - prevFill > 0.004) a.sloshAmp = Math.min(1.3, a.sloshAmp + 0.14);
        a.sloshPhase += dt * 4.8;
        a.sloshAmp = Math.max(0.2, a.sloshAmp * Math.pow(0.3, dt));
        a.tickleTimer = Math.max(0, a.tickleTimer - dt);
        a.cheerTimer = Math.max(0, a.cheerTimer - dt);
        a.recoil = Math.max(0, a.recoil - dt * 3.8);
        a.blinkTimer -= dt;
        if (a.blinkTimer < -0.14) a.blinkTimer = 2.2 + Math.random() * 2.8;

        // Smooth bow droop when tickled while armed, raising back over ~0.4s
        const targetDroop = a.tickleTimer > 0 && a.armed && !a.popped ? 1 : 0;
        a.bowDroop += (targetDroop - a.bowDroop) * Math.min(1, dt * (targetDroop ? 8 : 5.5));

        for (const bub of a.bubbles) {
          bub.y += bub.vy * dt;
          if (bub.y > a.fill * 42) {
            bub.y = 2;
            bub.x = (Math.random() - 0.5) * 20;
          }
        }

        if (a.hopT >= 1 && a.fill >= 0.96 && !a.armed) {
          a.armed = true;
          a.armedAt = elapsedSinceStart;
          a.bowEquip = 0.01;
          a.drawCharge = 0.15;
          soundFX.playSoftClick();
        } else if (a.armed && !a.popped) {
          a.bowEquip = Math.min(1, a.bowEquip + dt / 0.75);
          if (a.tickleTimer <= 0) {
            a.drawCharge = Math.min(1, a.drawCharge + dt / 0.85);
          }
        }
      }

      // 2. Co-op Director + Charged Keystone Finale (Zero Awkward Misses!)
      const aliveBalloons = balloons.filter((b) => !b.popped);
      const hasHomingInFlight = (archerId: string) =>
        arrows.some((ar) => ar.kind === "homing" && ar.targetArcherId === archerId);

      // Keep golden Keystone balloon distinctly colored
      balloons.forEach((b) => {
        const owner = archers.find((u) => u.id === b.archerId);
        b.isKeystone = !b.popped && aliveBalloons.length === 1;
        b.readyToPop = Boolean(
          !b.popped &&
            owner &&
            owner.armed &&
            (!b.isKeystone || readyToDrop)
        );
      });

      const inFlightHomingCount = arrows.filter((ar) => ar.kind === "homing").length;
      const unallocatedAlive = aliveBalloons.length - inFlightHomingCount;
      const keystoneBalloon = aliveBalloons.length === 1 ? aliveBalloons[0] : null;
      const keystoneArcher = keystoneBalloon
        ? archers.find((u) => u.id === keystoneBalloon.archerId) ?? null
        : null;
      const keystoneWaiting = Boolean(keystoneBalloon && keystoneArcher?.armed && !readyToDrop);

      if (unallocatedAlive > 1) {
        nextAutoShotTimer -= dt;
        if (nextAutoShotTimer <= 0) {
          const candidates = archers.filter(
            (a) =>
              a.armed &&
              !a.popped &&
              a.tickleTimer <= 0 &&
              a.bowEquip >= 0.85 &&
              !hasHomingInFlight(a.id) &&
              elapsedSinceStart - a.armedAt >= (readyToDrop ? 0.15 : 0.72)
          );
          if (candidates.length > 0 && inFlightHomingCount === 0) {
            const preferred = candidates.find((c) => c.side === preferSide) ?? candidates[0];
            const targetB = balloons.find((bl) => bl.archerId === preferred.id && !bl.popped);
            if (!readyToDrop && preferred.willMissFirst && !preferred.missedOnce && targetB) {
              preferred.missedOnce = true;
              preferred.armedAt = elapsedSinceStart;
              fireNearMissArrow(preferred, targetB);
              nextAutoShotTimer = 0.72 + Math.random() * 0.25;
            } else {
              fireHomingArrow(preferred, false);
              preferSide = preferred.side === "left" ? "right" : "left";
              nextAutoShotTimer = readyToDrop ? 0.25 : 0.75 + Math.random() * 0.3;
            }
          }
        }
      } else if (keystoneBalloon && keystoneArcher) {
        if (readyToDrop) {
          // Pop the final Keystone balloon within <= 1.0s of LLM becoming active
          keystoneArcher.targetFill = 1.0;
          keystoneArcher.fill = Math.min(1, keystoneArcher.fill + dt * 4.5);
          if (!keystoneArcher.armed && keystoneArcher.hopT >= 0.85) {
            keystoneArcher.armed = true;
            keystoneArcher.armedAt = elapsedSinceStart;
            keystoneArcher.bowEquip = 1;
            keystoneArcher.drawCharge = 0.85;
          }
          keystoneSinceReady += dt;
          if (
            keystoneArcher.armed &&
            keystoneSinceReady >= 0.18 &&
            !hasHomingInFlight(keystoneArcher.id)
          ) {
            fireHomingArrow(keystoneArcher, true);
          }
        } else {
          // Never stall on an idle golden balloon: keep Keystone archer standing, armed, and firing playful sparks every ~2.2s
          if (!keystoneArcher.armed && keystoneArcher.hopT >= 0.85) {
            keystoneArcher.fill = Math.min(1, keystoneArcher.fill + dt * 0.65);
            if (keystoneArcher.fill >= 0.99) {
              keystoneArcher.armed = true;
              keystoneArcher.armedAt = elapsedSinceStart;
              keystoneArcher.bowEquip = 1;
              keystoneArcher.drawCharge = 0.85;
            }
          }
          if (keystoneArcher.armed) {
            keystoneSinceReady = 0;
            keystoneArcher.bowEquip = 1;
            keystoneArcher.drawCharge = 0.65 + 0.35 * Math.sin(elapsedSinceStart * 3.0);
            keystoneCharge = 0.5 + 0.5 * Math.sin(elapsedSinceStart * 2.8);
            nextAutoShotTimer -= dt;
            if (nextAutoShotTimer <= 0 && keystoneArcher.tickleTimer <= 0) {
              fireNearMissArrow(keystoneArcher, keystoneBalloon);
              nextAutoShotTimer = 2.0 + Math.random() * 0.45;
            }
          }
        }
      }

      // 3. Gradual Composer Lift (~2.0s smooth cubic ease-out drift upward)
      const maxLift = -(H * 0.38);
      const aliveRatio = aliveBalloons.length / balloons.length;
      if (aliveBalloons.length > 0) {
        const entranceEase = 1 - Math.pow(1 - Math.min(1, elapsedSinceStart / 2.0), 3);
        const targetLift = Math.min(-56, maxLift * (0.28 + 0.72 * aliveRatio)) * entranceEase;
        liftY += (targetLift - liftY) * Math.min(1, dt * 3.8);
        boxTilt *= Math.pow(0.08, dt);
      } else if (!landed) {
        liftVy += 2250 * dt;
        liftY += liftVy * dt;
        boxTilt *= Math.pow(0.02, dt);
        if (liftY >= 0) {
          liftY = 0;
          if (Math.abs(liftVy) > 150) {
            liftVy = -liftVy * 0.32;
          } else {
            liftVy = 0;
            boxTilt = 0;
            landed = true;
            soundFX.playDockLand();
            onDockedRef.current(true);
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

      const anchor = getComposerAnchor();
      const spreadW = Math.min(anchor.w * 0.78, Math.max(170, aliveBalloons.length * 46));
      let cursorPointer = false;
      aliveBalloons.forEach((b, idx) => {
        const frac = aliveBalloons.length > 1 ? idx / (aliveBalloons.length - 1) - 0.5 : 0;
        const tx = anchor.cx + frac * spreadW + Math.sin(now * 0.002 + idx) * 6;
        const arch = Math.cos(frac * Math.PI) * 32;
        const ty = anchor.top - 108 - arch + Math.cos(now * 0.0025 + idx * 1.3) * 5;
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
      window.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("click", onClick);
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
      if (alive.length > 0) {
        const baseLift = alive.length === 2 ? -70 : -46;
        const bob = Math.sin(now * 0.0022) * 5;
        liftY += (baseLift + bob - liftY) * Math.min(1, dt * 4.2);
        tilt *= Math.pow(0.08, dt);
      } else {
        dropped = true;
        liftVy += 2100 * dt;
        liftY += liftVy * dt;
        tilt *= Math.pow(0.03, dt);
        if (liftY >= 0) {
          liftY = 0;
          if (Math.abs(liftVy) > 120) {
            liftVy = -liftVy * 0.3;
          } else {
            liftVy = 0;
            if (composerShellRef.current) composerShellRef.current.style.transform = "";
            soundFX.playDockLand();
            onDockedRef.current(true);
            setStandbyActive(false);
            return;
          }
        }
      }

      const el = composerShellRef.current;
      if (el) {
        el.style.transform =
          dropped && liftY === 0
            ? ""
            : `translate3d(0, ${liftY.toFixed(1)}px, 0) rotate(${tilt.toFixed(2)}deg)`;
      }

      ctx.clearRect(0, 0, W, H);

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
    return (
      <>
        <div
          className={`pointer-events-none absolute inset-0 z-[30] thermal-canvas transition-opacity duration-500 ease-out ${
            !stageEntered || fadingOut ? "opacity-0" : "opacity-96"
          }`}
        />
        <canvas
          ref={ingestCanvasRef}
          className={`absolute inset-0 z-[35] block h-full w-full transition-opacity duration-500 ease-out ${
            !stageEntered || fadingOut ? "pointer-events-none opacity-0" : "opacity-100"
          }`}
        />
        {!ingest.active && !fadingOut && (
          <button
            type="button"
            onClick={() => {
              if (composerShellRef.current) composerShellRef.current.style.transform = "";
              setStageVisible(false);
              onComposerDockedChange(llmOnline);
            }}
            className="absolute right-4 top-3 z-40 cursor-pointer rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/85 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-[#f1f0ff] backdrop-blur-md hover:border-[#949cfe]/60"
          >
            Skip Drop
          </button>
        )}
        {ingest.active &&
          !fadingOut &&
          (ingest.phase === "llm_restore" ||
            (ingest.startedAt !== null && Date.now() - ingest.startedAt > 4000)) && (
            <button
              type="button"
              onClick={() => {
                if (composerShellRef.current) composerShellRef.current.style.transform = "";
                setStageVisible(false);
                onComposerDockedChange(true);
                onBackground?.();
              }}
              className="absolute right-4 top-3 z-40 cursor-pointer rounded-full border border-[#949cfe]/35 bg-[#0b0a1b]/88 px-3.5 py-1.5 font-mono text-[10.5px] tracking-wider text-[#cedffc] shadow-lg backdrop-blur-md transition-colors hover:border-[#cedffc]/60 hover:bg-[#1a1838]"
            >
              Continue in background
            </button>
          )}
      </>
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