"use client";

import React, { useEffect, useRef, useState } from "react";
import type { IngestTelemetryState } from "@/lib/ui-types";

export interface BalloonArcheryIngestProps {
  ingest: IngestTelemetryState;
  llmOnline: boolean;
  statusLoaded: boolean;
  composerShellRef: React.RefObject<HTMLDivElement | null>;
  onComposerDockedChange: (docked: boolean) => void;
  onStageActiveChange?: (active: boolean) => void;
  onStartLlm: () => void;
}

// Louis Studios Thermal Balloon Spectrum
const BALLOON_COLORS = [
  "#4949fe",
  "#fe5f14",
  "#949cfe",
  "#e11802",
  "#fffe71",
  "#6b6fff",
  "#ff3604",
  "#cedffc",
  "#fe9826",
  "#b0b9fe",
];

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
  x: number;
  y: number;
  fill: number;
  targetFill: number;
  cached: boolean;
  blinkTimer: number;
  tickleTimer: number;
  sloshAmp: number;
  sloshPhase: number;
  armed: boolean;
  popped: boolean;
  drawCharge: number;
  warmupFired: boolean;
  recoil: number;
  bubbles: Bubble[];
}

interface BalloonUnit {
  archerId: string;
  color: string;
  x: number;
  y: number;
  r: number;
  wobble: number;
  popped: boolean;
  isKeystone: boolean;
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
  targetArcherId: string;
}

interface MissArrow {
  kind: "miss";
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  color: string;
  targetArcherId: string;
  life: number;
}

type ArrowProj = HomingArrow | MissArrow;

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

export function BalloonArcheryIngest({
  ingest,
  llmOnline,
  statusLoaded,
  composerShellRef,
  onComposerDockedChange,
  onStageActiveChange,
  onStartLlm,
}: BalloonArcheryIngestProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageVisible, setStageVisible] = useState(false);
  const [fadingOut, setFadingOut] = useState(false);
  const [standbyWakePending, setStandbyWakePending] = useState(false);

  const ingestRef = useRef(ingest);
  ingestRef.current = ingest;
  const llmRef = useRef(llmOnline);
  llmRef.current = llmOnline;
  const onDockedRef = useRef(onComposerDockedChange);
  onDockedRef.current = onComposerDockedChange;
  const onStageRef = useRef(onStageActiveChange);
  onStageRef.current = onStageActiveChange;

  useEffect(() => {
    onStageRef.current?.(stageVisible);
  }, [stageVisible]);

  useEffect(() => {
    if (ingest.active) {
      setFadingOut(false);
      setStageVisible(true);
      onDockedRef.current(false);
    }
  }, [ingest.active]);

  useEffect(() => {
    if (stageVisible) return;
    if (!statusLoaded) return;
    onDockedRef.current(llmOnline);
    if (llmOnline) {
      setStandbyWakePending(false);
      if (composerShellRef.current) {
        composerShellRef.current.style.transform = "";
      }
    }
  }, [stageVisible, llmOnline, statusLoaded, composerShellRef]);

  // Continuous 144Hz Physics Driving the ACTUAL Composer Bar
  useEffect(() => {
    if (!stageVisible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const files =
      ingestRef.current.files.length > 0
        ? ingestRef.current.files
        : [{ name: "document.pdf", size: 1200000 }];

    const unitCount = Math.min(10, Math.max(1, files.length));
    const buckets: { paperIds: string[]; totalSize: number }[] = Array.from(
      { length: unitCount },
      () => ({ paperIds: [], totalSize: 0 })
    );
    files.forEach((f, idx) => {
      const b = buckets[idx % unitCount];
      b.paperIds.push(f.name);
      b.totalSize += Math.max(50000, f.size || 500000);
    });

    const archers: ArcherUnit[] = buckets.map((b, i) => {
      const side: "left" | "right" = i % 2 === 0 ? "left" : "right";
      const slot = Math.floor(i / 2);
      const color = BALLOON_COLORS[i % BALLOON_COLORS.length];
      const rawName = b.paperIds[0].replace(/\.pdf$/i, "");
      const label = b.paperIds.length > 1 ? `Squad ×${b.paperIds.length}` : rawName.slice(0, 14);
      return {
        id: `archer-${i}`,
        side,
        slot,
        count: b.paperIds.length,
        label,
        paperIds: b.paperIds,
        totalSize: b.totalSize,
        color,
        x: side === "left" ? 84 : window.innerWidth - 84,
        y: 160 + slot * 100,
        fill: 0.1,
        targetFill: 0.2,
        cached: false,
        blinkTimer: 1.4 + Math.random() * 2.5,
        tickleTimer: 0,
        sloshAmp: 0.3,
        sloshPhase: Math.random() * Math.PI * 2,
        armed: false,
        popped: false,
        drawCharge: 0,
        warmupFired: false,
        recoil: 0,
        bubbles: Array.from({ length: 4 }, () => ({
          x: (Math.random() - 0.5) * 18,
          y: Math.random() * 22,
          r: 1.2 + Math.random() * 1.4,
          vy: 14 + Math.random() * 16,
        })),
      };
    });

    let W = window.innerWidth;
    let H = window.innerHeight;

    // Start smoothly from the real composer's resting docked offset (liftY = 0 -> hoists up smoothly)
    let liftY = 0; // negative = lifted up from bottom dock
    let liftVy = 0;
    let boxTilt = 0;
    let landed = false;
    let fadeTriggered = false;
    let nextShotTimer = 0.55;
    let preferSide: "left" | "right" = "left";
    let keystoneMissTimer = 0.9;
    let mouseX = W * 0.5;
    let mouseY = H * 0.5;

    const getComposerAnchor = () => {
      const el = composerShellRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 40) {
          return { cx: r.left + r.width * 0.5, top: r.top, w: r.width };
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
        y: initAnchor.top - 110,
        r: 24,
        wobble: 0,
        popped: false,
        isKeystone: false,
      };
    });

    const arrows: ArrowProj[] = [];
    const particles: PopParticle[] = [];
    const rings: ShockRing[] = [];

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const perSide = Math.ceil(archers.length / 2);
      const topPad = 104;
      const botPad = 108;
      const availH = Math.max(240, H - topPad - botPad);
      const stepY = availH / Math.max(1, perSide);
      archers.forEach((a) => {
        a.x = a.side === "left" ? 84 : W - 84;
        a.y = topPad + a.slot * stepY + stepY * 0.5;
      });
    };
    resize();
    window.addEventListener("resize", resize);

    const onMove = (e: PointerEvent) => {
      mouseX = e.clientX;
      mouseY = e.clientY;
    };

    const fireHomingArrow = (a: ArcherUnit) => {
      const dir = a.side === "left" ? 1 : -1;
      const startX = a.x + dir * 24;
      const startY = a.y - 4;
      arrows.push({
        kind: "homing",
        startX,
        startY,
        x: startX,
        y: startY,
        angle: dir > 0 ? -0.35 : Math.PI + 0.35,
        t: 0,
        dur: 0.42,
        arcLift: 95 + Math.random() * 55,
        color: a.color,
        targetArcherId: a.id,
      });
      a.recoil = 1;
      a.drawCharge = 0;
    };

    const fireMissArrow = (a: ArcherUnit, b: BalloonUnit, silly = false) => {
      const dir = a.side === "left" ? 1 : -1;
      const startX = a.x + dir * 24;
      const startY = a.y - 4;
      const aimX = b.x + (Math.random() > 0.5 ? 54 : -54);
      const aimY = silly ? 24 : b.y - 42;
      const flight = silly ? 0.85 : 0.46;
      const grav = 560;
      const vx = (aimX - startX) / flight;
      const vy = (aimY - startY - 0.5 * grav * flight * flight) / flight;
      arrows.push({
        kind: "miss",
        x: startX,
        y: startY,
        vx,
        vy,
        angle: Math.atan2(vy, vx),
        color: a.color,
        targetArcherId: a.id,
        life: 0,
      });
      a.recoil = 1;
      a.drawCharge = 0;
    };

    const popBalloon = (targetB: BalloonUnit) => {
      if (targetB.popped) return;
      targetB.popped = true;
      const owner = archers.find((u) => u.id === targetB.archerId);
      if (owner) owner.popped = true;
      const anc = getComposerAnchor();
      boxTilt += (targetB.x < anc.cx ? -1 : 1) * 3.2;
      rings.push({
        x: targetB.x,
        y: targetB.y,
        r: targetB.r * 0.6,
        maxR: targetB.r * 2.9,
        color: targetB.color,
        alpha: 0.9,
      });
      for (let k = 0; k < 20; k++) {
        const ang = (Math.PI * 2 * k) / 20 + Math.random() * 0.25;
        const spd = 90 + Math.random() * 210;
        particles.push({
          x: targetB.x,
          y: targetB.y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          color: k % 3 === 0 ? "#ffffff" : targetB.color,
          r: 2.2 + Math.random() * 2.6,
          alpha: 1,
        });
      }
    };

    const onClick = (e: MouseEvent) => {
      const mx = e.clientX;
      const my = e.clientY;
      for (const a of archers) {
        if (Math.hypot(mx - a.x, my - a.y) < 42) {
          a.tickleTimer = 0.78;
          a.sloshAmp = 1.85;
          if (a.drawCharge > 0.2 && !a.popped) {
            const b = balloons.find((bl) => bl.archerId === a.id && !bl.popped);
            if (b) fireMissArrow(a, b, true);
          }
          for (let k = 0; k < 8; k++) {
            particles.push({
              x: a.x + (Math.random() - 0.5) * 28,
              y: a.y - 12,
              vx: (Math.random() - 0.5) * 85,
              vy: -55 - Math.random() * 65,
              color: k % 2 === 0 ? "#fffe71" : "#949cfe",
              r: 2.3,
              alpha: 0.95,
            });
          }
          break;
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    canvas.addEventListener("click", onClick);

    const drawTeardropBalloon = (b: BalloonUnit, now: number) => {
      ctx.save();
      ctx.translate(b.x, b.y);
      const wScale = 1 + Math.sin(now * 0.032) * b.wobble * 0.14;
      ctx.scale(wScale, 1 / wScale);

      if (b.isKeystone) {
        ctx.strokeStyle = "rgba(255, 254, 113, 0.82)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, b.r + 8 + Math.sin(now * 0.008) * 3.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      const r = b.r;
      ctx.beginPath();
      ctx.moveTo(0, r * 1.18);
      ctx.bezierCurveTo(-r * 1.18, r * 0.65, -r * 1.12, -r * 0.95, 0, -r * 1.05);
      ctx.bezierCurveTo(r * 1.12, -r * 0.95, r * 1.18, r * 0.65, 0, r * 1.18);
      ctx.closePath();

      const grad = ctx.createRadialGradient(-r * 0.34, -r * 0.38, r * 0.1, 0, 0, r * 1.35);
      grad.addColorStop(0, "#ffffff");
      grad.addColorStop(0.24, b.color);
      grad.addColorStop(0.82, b.color);
      grad.addColorStop(1, "rgba(10, 8, 24, 0.92)");
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
      ctx.beginPath();
      ctx.ellipse(-r * 0.34, -r * 0.32, r * 0.18, r * 0.34, -0.45, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = b.color;
      ctx.beginPath();
      ctx.moveTo(-3.5, r * 1.16);
      ctx.lineTo(3.5, r * 1.16);
      ctx.lineTo(0, r * 1.32);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };

    const drawPaperArcher = (a: ArcherUnit, now: number) => {
      const dir = a.side === "left" ? 1 : -1;
      const bw = 34;
      const bh = 44;

      const platGrad = ctx.createLinearGradient(a.x - 34, a.y + 32, a.x + 34, a.y + 32);
      platGrad.addColorStop(0, "rgba(170,160,255,0.03)");
      platGrad.addColorStop(0.5, "rgba(190,185,255,0.20)");
      platGrad.addColorStop(1, "rgba(170,160,255,0.03)");
      ctx.fillStyle = platGrad;
      ctx.beginPath();
      ctx.roundRect(a.x - 34, a.y + 32, 68, 5, 2.5);
      ctx.fill();

      ctx.fillStyle = a.color;
      ctx.globalAlpha = 0.28;
      ctx.beginPath();
      ctx.ellipse(a.x, a.y + 37, 24, 3, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.fillStyle = "rgba(206, 204, 248, 0.72)";
      ctx.font = "500 9.5px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(a.label, a.x, a.y + 50);

      const tickle = a.tickleTimer > 0;
      const wiggle = tickle ? Math.sin(now * 0.065) * 5.5 : 0;
      const bounce = tickle ? Math.abs(Math.sin(now * 0.032)) * -5 : Math.sin(now * 0.004 + a.slot) * 1.6;
      const prox = Math.max(0, 1 - Math.hypot(mouseX - a.x, mouseY - a.y) / 190);
      const lean = prox * (mouseX > a.x ? 4.2 : -4.2) + (tickle ? Math.sin(now * 0.05) * 9 : 0);

      ctx.save();
      ctx.translate(a.x + wiggle - dir * a.recoil * 6, a.y + bounce);
      ctx.rotate((lean * Math.PI) / 180);

      const legKick = tickle ? Math.sin(now * 0.07) * 5 : 0;
      ctx.strokeStyle = "rgba(241, 240, 255, 0.88)";
      ctx.lineWidth = 2.4;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-7, bh / 2 - 1);
      ctx.lineTo(-9, bh / 2 + 10 - legKick);
      ctx.lineTo(-5, bh / 2 + 10 - legKick);
      ctx.moveTo(7, bh / 2 - 1);
      ctx.lineTo(9, bh / 2 + 10 + legKick);
      ctx.lineTo(13, bh / 2 + 10 + legKick);
      ctx.stroke();

      const fold = 9;
      const traceBody = () => {
        ctx.beginPath();
        ctx.moveTo(-bw / 2 + 6, -bh / 2);
        ctx.lineTo(bw / 2 - fold, -bh / 2);
        ctx.lineTo(bw / 2, -bh / 2 + fold);
        ctx.lineTo(bw / 2, bh / 2 - 6);
        ctx.quadraticCurveTo(bw / 2, bh / 2, bw / 2 - 6, bh / 2);
        ctx.lineTo(-bw / 2 + 6, bh / 2);
        ctx.quadraticCurveTo(-bw / 2, bh / 2, -bw / 2, bh / 2 - 6);
        ctx.lineTo(-bw / 2, -bh / 2 + 6);
        ctx.quadraticCurveTo(-bw / 2, -bh / 2, -bw / 2 + 6, -bh / 2);
        ctx.closePath();
      };

      ctx.save();
      traceBody();
      ctx.clip();

      ctx.fillStyle = "rgba(18, 16, 40, 0.94)";
      ctx.fillRect(-bw / 2, -bh / 2, bw, bh);

      const liqTop = bh / 2 - a.fill * bh;
      const liqGrad = ctx.createLinearGradient(0, liqTop, 0, bh / 2);
      liqGrad.addColorStop(0, a.cached ? "#cedffc" : a.color);
      liqGrad.addColorStop(1, a.cached ? "#4949fe" : "rgba(15, 12, 38, 0.92)");
      ctx.fillStyle = liqGrad;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      ctx.moveTo(-bw / 2, bh / 2);
      for (let lx = -bw / 2; lx <= bw / 2; lx += 3) {
        const wy =
          liqTop +
          Math.sin(lx * 0.24 + a.sloshPhase) * 2.6 * a.sloshAmp +
          Math.cos(lx * 0.42 - a.sloshPhase * 1.4) * 1.1 * a.sloshAmp;
        ctx.lineTo(lx, wy);
      }
      ctx.lineTo(bw / 2, bh / 2);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = "rgba(255,255,255,0.55)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let lx = -bw / 2; lx <= bw / 2; lx += 4) {
        const wy = liqTop + Math.sin(lx * 0.24 + a.sloshPhase) * 2.6 * a.sloshAmp;
        if (lx === -bw / 2) ctx.moveTo(lx, wy);
        else ctx.lineTo(lx, wy);
      }
      ctx.stroke();

      ctx.fillStyle = "rgba(255,255,255,0.58)";
      for (const bub of a.bubbles) {
        const by = bh / 2 - bub.y;
        if (by > liqTop + 3) {
          ctx.beginPath();
          ctx.arc(bub.x, by, bub.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
      ctx.restore();

      traceBody();
      ctx.strokeStyle = a.armed ? "#ffffff" : "rgba(190,185,255,0.34)";
      ctx.lineWidth = a.armed ? 1.6 : 1.1;
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(bw / 2 - fold, -bh / 2);
      ctx.lineTo(bw / 2 - fold, -bh / 2 + fold);
      ctx.lineTo(bw / 2, -bh / 2 + fold);
      ctx.fillStyle = "rgba(190,185,255,0.16)";
      ctx.fill();
      ctx.strokeStyle = "rgba(190,185,255,0.3)";
      ctx.lineWidth = 0.9;
      ctx.stroke();

      const eyeY = -7;
      if (tickle) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.8;
        [-6, 6].forEach((ex) => {
          ctx.beginPath();
          ctx.arc(ex, eyeY + 2, 3.4, Math.PI, 0);
          ctx.stroke();
        });
        ctx.fillStyle = "rgba(254, 95, 20, 0.85)";
        ctx.beginPath();
        ctx.arc(-10.5, eyeY + 4, 2.6, 0, Math.PI * 2);
        ctx.arc(10.5, eyeY + 4, 2.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(0, eyeY + 7, 3.2, 0, Math.PI);
        ctx.fill();
      } else if (a.blinkTimer < 0) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(-9, eyeY);
        ctx.lineTo(-3, eyeY);
        ctx.moveTo(3, eyeY);
        ctx.lineTo(9, eyeY);
        ctx.stroke();
      } else {
        const ang = Math.atan2(mouseY - a.y, mouseX - a.x);
        const px = Math.cos(ang) * 1.6;
        const py = Math.sin(ang) * 1.6;
        [-6, 6].forEach((ex) => {
          ctx.fillStyle = "#ffffff";
          ctx.beginPath();
          ctx.arc(ex, eyeY, 3.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#050410";
          ctx.beginPath();
          ctx.arc(ex + px, eyeY + py, 1.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#fff";
          ctx.beginPath();
          ctx.arc(ex + px - 0.6, eyeY + py - 0.6, 0.65, 0, Math.PI * 2);
          ctx.fill();
        });
      }

      ctx.strokeStyle = "rgba(241, 240, 255, 0.9)";
      ctx.lineWidth = 2.2;
      ctx.lineCap = "round";
      if (tickle) {
        const flap = Math.sin(now * 0.08) * 10;
        ctx.beginPath();
        ctx.moveTo(-bw / 2, 0);
        ctx.lineTo(-bw / 2 - 11, -8 + flap);
        ctx.moveTo(bw / 2, 0);
        ctx.lineTo(bw / 2 + 11, -8 - flap);
        ctx.stroke();
      } else if (a.armed && !a.popped) {
        const pull = 4 + a.drawCharge * 7;
        ctx.beginPath();
        ctx.moveTo(dir * (bw / 2 - 2), 2);
        ctx.lineTo(dir * (bw / 2 + 11), -2);
        ctx.moveTo(dir * 4, 3);
        ctx.lineTo(dir * (bw / 2 + 4 - pull), -2);
        ctx.stroke();

        const bowX = dir * (bw / 2 + 11);
        ctx.strokeStyle = "#fffe71";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(bowX - dir * 5, -2, 13, dir > 0 ? -1.1 : Math.PI - 1.1, dir > 0 ? 1.1 : Math.PI + 1.1);
        ctx.stroke();

        ctx.strokeStyle = "rgba(255,255,255,0.75)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(bowX + dir * 1, -13);
        ctx.lineTo(bowX - dir * pull, -2);
        ctx.lineTo(bowX + dir * 1, 9);
        ctx.stroke();

        ctx.strokeStyle = a.color;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(bowX - dir * pull, -2);
        ctx.lineTo(bowX + dir * 10, -2);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(-bw / 2, 2);
        ctx.lineTo(-bw / 2 - 6, 9);
        ctx.moveTo(bw / 2, 2);
        ctx.lineTo(bw / 2 + 6, 9);
        ctx.stroke();
      }

      if (a.count > 1) {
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
      } else if (a.cached) {
        ctx.fillStyle = "#cedffc";
        ctx.font = "600 8.5px JetBrains Mono, monospace";
        ctx.textAlign = "center";
        ctx.fillText("✦ CACHED", 0, -bh / 2 - 8);
      }

      ctx.restore();
    };

    let raf = 0;
    let last = performance.now();

    const frame = (now: number) => {
      const dt = Math.min(0.04, (now - last) / 1000);
      last = now;
      const st = ingestRef.current;
      const ingestFinished = !st.active || st.phase === "complete";
      const readyToDrop = ingestFinished && llmRef.current;

      // 1. Update Liquid Fill + Arming
      for (const a of archers) {
        const matched = a.paperIds.map((pid) => st.papers[pid]).filter(Boolean);
        const allCached =
          matched.length === a.paperIds.length &&
          matched.length > 0 &&
          matched.every((m) => m.phase === "delta_skip");

        if (allCached) {
          a.cached = true;
          a.targetFill = 1.0;
        } else if (ingestFinished || st.phase === "embed_index" || st.phase === "llm_restore") {
          a.targetFill = 1.0;
        } else if (matched.length > 0) {
          const frac = matched.length / a.paperIds.length;
          a.targetFill = Math.max(a.targetFill, 0.58 + frac * 0.34);
        } else if (st.phase === "odl_parse" || st.phase === "ast_build") {
          const weightRate = 0.095 / Math.sqrt(Math.max(0.4, a.totalSize / 1200000));
          a.targetFill = Math.min(0.56, a.targetFill + dt * weightRate);
        } else {
          a.targetFill = Math.max(a.targetFill, 0.2);
        }

        const prevFill = a.fill;
        a.fill += (a.targetFill - a.fill) * Math.min(1, dt * (a.cached || ingestFinished ? 8.5 : 4.2));
        if (a.fill - prevFill > 0.008) a.sloshAmp = Math.min(1.5, a.sloshAmp + 0.28);
        a.sloshPhase += dt * 6.5;
        a.sloshAmp = Math.max(0.22, a.sloshAmp * Math.pow(0.25, dt));
        a.tickleTimer = Math.max(0, a.tickleTimer - dt);
        a.recoil = Math.max(0, a.recoil - dt * 4.5);
        a.blinkTimer -= dt;
        if (a.blinkTimer < -0.14) a.blinkTimer = 2.0 + Math.random() * 2.6;

        for (const bub of a.bubbles) {
          bub.y += bub.vy * dt;
          if (bub.y > a.fill * 42) {
            bub.y = 2;
            bub.x = (Math.random() - 0.5) * 20;
          }
        }

        if (a.fill > 0.62 && a.fill < 0.94 && !a.warmupFired && !a.popped) {
          a.warmupFired = true;
          const b = balloons.find((bl) => bl.archerId === a.id && !bl.popped);
          if (b && Math.random() < 0.55) fireMissArrow(a, b, false);
        }

        if (a.fill >= 0.96 && !a.armed) {
          a.armed = true;
          a.drawCharge = 0.65;
        } else if (a.armed && !a.popped) {
          a.drawCharge = Math.min(1, a.drawCharge + dt * 1.4);
        }
      }

      // 2. Deadlock-Proof Choreography Director
      const aliveBalloons = balloons.filter((b) => !b.popped);
      balloons.forEach((b) => {
        b.isKeystone = !b.popped && aliveBalloons.length === 1;
      });

      const hasHomingInFlight = (archerId: string) =>
        arrows.some((ar) => ar.kind === "homing" && ar.targetArcherId === archerId);

      const inFlightHomingCount = arrows.filter((ar) => ar.kind === "homing").length;
      const unallocatedAlive = aliveBalloons.length - inFlightHomingCount;

      if (unallocatedAlive > 1) {
        nextShotTimer -= dt;
        if (nextShotTimer <= 0) {
          const candidates = archers.filter(
            (a) => a.armed && !a.popped && !hasHomingInFlight(a.id)
          );
          if (candidates.length > 0) {
            const preferred = candidates.find((c) => c.side === preferSide) ?? candidates[0];
            fireHomingArrow(preferred);
            preferSide = preferred.side === "left" ? "right" : "left";
            nextShotTimer = 0.22 + Math.random() * 0.2;
          }
        }
      } else if (aliveBalloons.length === 1) {
        const keyBalloon = aliveBalloons[0];
        const keyArcher = archers.find((u) => u.id === keyBalloon.archerId);
        if (keyArcher && keyArcher.armed) {
          if (readyToDrop) {
            if (!hasHomingInFlight(keyArcher.id)) fireHomingArrow(keyArcher);
          } else {
            keyArcher.drawCharge = 0.5 + 0.5 * Math.sin(now * 0.007);
            keystoneMissTimer -= dt;
            if (keystoneMissTimer <= 0) {
              fireMissArrow(keyArcher, keyBalloon, false);
              keystoneMissTimer = 1.4 + Math.random() * 0.6;
            }
          }
        }
      }

      // 3. Drive the ACTUAL Real Composer DOM Element Continuously (liftY <= 0)
      const maxLift = -(H * 0.42);
      const aliveRatio = aliveBalloons.length / balloons.length;
      if (aliveBalloons.length > 0) {
        const targetLift = Math.min(-64, maxLift * (0.28 + 0.72 * aliveRatio));
        liftY += (targetLift - liftY) * Math.min(1, dt * 5.2);
        boxTilt *= Math.pow(0.05, dt);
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
            // Ignite real composer Border Beam immediately upon landing, then dissolve stage
            onDockedRef.current(true);
            if (!fadeTriggered) {
              fadeTriggered = true;
              setFadingOut(true);
              setTimeout(() => {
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

      // Measure REAL composer top edge so strings lock pixel-perfectly onto it
      const anchor = getComposerAnchor();
      const spreadW = Math.min(anchor.w * 0.78, Math.max(170, aliveBalloons.length * 46));
      aliveBalloons.forEach((b, idx) => {
        const frac = aliveBalloons.length > 1 ? idx / (aliveBalloons.length - 1) - 0.5 : 0;
        const tx = anchor.cx + frac * spreadW + Math.sin(now * 0.002 + idx) * 6;
        const arch = Math.cos(frac * Math.PI) * 32;
        const ty = anchor.top - 108 - arch + Math.cos(now * 0.0025 + idx * 1.3) * 5;
        b.x += (tx - b.x) * Math.min(1, dt * 6.5);
        b.y += (ty - b.y) * Math.min(1, dt * 6.5);
        b.wobble *= Math.pow(0.06, dt);
      });

      // 4. Update Arrows & Particles
      for (let i = arrows.length - 1; i >= 0; i--) {
        const ar = arrows[i];
        const targetB = balloons.find((bl) => bl.archerId === ar.targetArcherId && !bl.popped);

        if (ar.kind === "homing") {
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
            popBalloon(targetB);
            arrows.splice(i, 1);
          }
        } else {
          ar.life += dt;
          ar.vy += 560 * dt;
          ar.x += ar.vx * dt;
          ar.y += ar.vy * dt;
          ar.angle = Math.atan2(ar.vy, ar.vx);
          if (targetB && Math.hypot(ar.x - targetB.x, ar.y - targetB.y) < targetB.r + 36) {
            targetB.wobble = 1.0;
          }
          if (ar.life > 1.6 || ar.y > H + 60 || ar.x < -60 || ar.x > W + 60) {
            arrows.splice(i, 1);
          }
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

      // ================== RENDER FOREGROUND (TRANSPARENT OVER REAL COMPOSER) ==================
      ctx.clearRect(0, 0, W, H);

      // Strings anchored directly to the real composer's live top bezel
      for (const b of aliveBalloons) {
        const knotX = b.x;
        const knotY = b.y + b.r * 1.3;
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

        drawTeardropBalloon(b, now);
      }

      for (const a of archers) drawPaperArcher(a, now);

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
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(-16, 0);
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
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("click", onClick);
      if (composerShellRef.current) composerShellRef.current.style.transform = "";
    };
  }, [stageVisible, composerShellRef]);

  // 2-Layer Continuous Stage:
  // z-[80] cosmic backdrop sits BEHIND real composer (z-[90]), while z-[95] transparent canvas draws strings/balloons/archers!
  if (stageVisible) {
    return (
      <>
        <div
          className={`pointer-events-none fixed inset-0 z-[80] thermal-canvas transition-opacity duration-350 ${
            fadingOut ? "opacity-0" : "opacity-96"
          }`}
        />
        <canvas
          ref={canvasRef}
          className={`fixed inset-0 z-[95] block h-full w-full transition-opacity duration-350 ${
            fadingOut ? "pointer-events-none opacity-0" : "opacity-100"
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
            className="fixed right-5 top-5 z-[96] cursor-pointer rounded-full border border-[var(--border-strong)] bg-[#0b0a1b]/85 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-[#f1f0ff] backdrop-blur-md hover:border-[#fe5f14]/60"
          >
            Skip Drop
          </button>
        )}
      </>
    );
  }

  // Standby Float (LLM stopped while idle — floats 2 Louis-thermal balloons right above the docked area)
  if (statusLoaded && !llmOnline) {
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-14 z-40 flex flex-col items-center">
        <div className="pointer-events-auto mb-1 flex items-end gap-12">
          {[0, 1].map((idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => {
                if (standbyWakePending) return;
                setStandbyWakePending(true);
                onStartLlm();
              }}
              className="group relative flex cursor-pointer flex-col items-center transition-transform hover:scale-110"
              title="Click balloon to wake local engine"
            >
              <span
                className={`block h-11 w-9 rounded-full border border-white/25 bg-gradient-to-b shadow-lg backdrop-blur-md ${
                  idx === 0
                    ? "from-[#cedffc]/85 via-[#4949fe]/70 to-[#170816]/85"
                    : "from-[#fffe71]/85 via-[#fe5f14]/70 to-[#5c0a03]/85"
                }`}
              />
              <span className="block h-7 w-px bg-[#cedffc]/30" />
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => {
            if (standbyWakePending) return;
            setStandbyWakePending(true);
            onStartLlm();
          }}
          className="pointer-events-auto cursor-pointer rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 px-5 py-2.5 text-xs text-[var(--text-secondary)] shadow-2xl backdrop-blur-xl transition-colors hover:border-[#fe5f14]/55 hover:text-[var(--text-primary)]"
        >
          {standbyWakePending
            ? "Waking local engine…"
            : "Engine in standby · Pop a balloon to dock & activate"}
        </button>
      </div>
    );
  }

  return null;
}