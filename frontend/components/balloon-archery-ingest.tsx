"use client";

import React, { useEffect, useRef, useState } from "react";
import type { IngestTelemetryState } from "@/lib/ui-types";

export interface BalloonArcheryIngestProps {
  ingest: IngestTelemetryState;
  llmOnline: boolean;
  statusLoaded: boolean;
  onComposerDockedChange: (docked: boolean) => void;
  onStartLlm: () => void;
}

const BALLOON_COLORS = [
  "#22d3ee",
  "#e11d74",
  "#f97316",
  "#fde047",
  "#38bdf8",
  "#fb7185",
  "#fb923c",
  "#a78bfa",
  "#34d399",
  "#f472b6",
];

interface ArcherUnit {
  id: string;
  side: "left" | "right";
  slot: number;
  count: number;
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
  queued: boolean;
  popped: boolean;
  drawCharge: number;
  warmupFired: boolean;
  recoil: number;
}

interface BalloonUnit {
  archerId: string;
  color: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  wobble: number;
  popped: boolean;
  isKeystone: boolean;
}

interface ArrowProj {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  targetArcherId: string;
  willHit: boolean;
  silly: boolean;
  life: number;
}

interface PopParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  color: string;
  r: number;
  alpha: number;
}

export function BalloonArcheryIngest({
  ingest,
  llmOnline,
  statusLoaded,
  onComposerDockedChange,
  onStartLlm,
}: BalloonArcheryIngestProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageVisible, setStageVisible] = useState(false);
  const [standbyWakePending, setStandbyWakePending] = useState(false);

  const ingestRef = useRef(ingest);
  ingestRef.current = ingest;
  const llmRef = useRef(llmOnline);
  llmRef.current = llmOnline;
  const onDockedRef = useRef(onComposerDockedChange);
  onDockedRef.current = onComposerDockedChange;

  // Trigger full theater whenever ingest becomes active
  useEffect(() => {
    if (ingest.active) {
      setStageVisible(true);
      onDockedRef.current(false);
    }
  }, [ingest.active]);

  // Dock/undock when idle based on LLM readiness
  useEffect(() => {
    if (stageVisible) return;
    if (!statusLoaded) return;
    onDockedRef.current(llmOnline);
    if (llmOnline) setStandbyWakePending(false);
  }, [stageVisible, llmOnline, statusLoaded]);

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

    // Squad Captain Scaling: 1..10 = 1:1; 11+ grouped evenly into 10 squads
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
      return {
        id: `archer-${i}`,
        side,
        slot,
        count: b.paperIds.length,
        paperIds: b.paperIds,
        totalSize: b.totalSize,
        color,
        x: side === "left" ? 86 : window.innerWidth - 86,
        y: 160 + slot * 92,
        fill: 0.08,
        targetFill: 0.16,
        cached: false,
        blinkTimer: 1.5 + Math.random() * 2.5,
        tickleTimer: 0,
        sloshAmp: 0.25,
        sloshPhase: Math.random() * Math.PI * 2,
        armed: false,
        queued: false,
        popped: false,
        drawCharge: 0,
        warmupFired: false,
        recoil: 0,
      };
    });

    const balloons: BalloonUnit[] = archers.map((a) => ({
      archerId: a.id,
      color: a.color,
      x: window.innerWidth * 0.5,
      y: 120,
      vx: 0,
      vy: 0,
      r: 23,
      wobble: 0,
      popped: false,
      isKeystone: false,
    }));

    const arrows: ArrowProj[] = [];
    const particles: PopParticle[] = [];
    const armedQueue: string[] = [];

    let W = window.innerWidth;
    let H = window.innerHeight;
    let boxY = H * 0.44;
    let boxVy = 0;
    let boxTilt = 0;
    let dropped = false;
    let landedTimer = 0;
    let nextShotTimer = 0.35;
    let keystoneMissTimer = 0.85;
    let mouseX = W * 0.5;
    let mouseY = H * 0.5;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const perSide = Math.ceil(archers.length / 2);
      const availH = Math.max(260, H - 230);
      const stepY = availH / Math.max(1, perSide);
      archers.forEach((a) => {
        a.x = a.side === "left" ? 74 : W - 74;
        a.y = 128 + a.slot * stepY + stepY * 0.42;
      });
    };
    resize();
    window.addEventListener("resize", resize);

    const onMove = (e: PointerEvent) => {
      mouseX = e.clientX;
      mouseY = e.clientY;
    };

    const spawnArrow = (a: ArcherUnit, b: BalloonUnit, willHit: boolean, silly = false) => {
      const startX = a.x + (a.side === "left" ? 20 : -20);
      const startY = a.y - 6;
      const aimX = b.x + (willHit ? 0 : (Math.random() > 0.5 ? 42 : -42));
      const aimY = silly ? 30 : b.y + (willHit ? 0 : -34);
      const flight = silly ? 0.85 : 0.44;
      const grav = 540;
      const vx = (aimX - startX) / flight;
      const vy = (aimY - startY - 0.5 * grav * flight * flight) / flight;
      arrows.push({
        x: startX,
        y: startY,
        vx,
        vy,
        color: a.color,
        targetArcherId: a.id,
        willHit,
        silly,
        life: 0,
      });
      a.recoil = 1;
    };

    const onClick = (e: MouseEvent) => {
      const mx = e.clientX;
      const my = e.clientY;
      for (const a of archers) {
        if (Math.hypot(mx - a.x, my - a.y) < 34) {
          a.tickleTimer = 0.72;
          a.sloshAmp = 1.65;
          if (a.drawCharge > 0.25) {
            const b = balloons.find((bl) => bl.archerId === a.id && !bl.popped);
            if (b) spawnArrow(a, b, false, true);
            a.drawCharge = 0;
          }
          for (let k = 0; k < 7; k++) {
            particles.push({
              x: a.x + (Math.random() - 0.5) * 24,
              y: a.y - 10,
              vx: (Math.random() - 0.5) * 70,
              vy: -40 - Math.random() * 60,
              color: "#fde047",
              r: 2.2,
              alpha: 0.9,
            });
          }
          break;
        }
      }
    };

    window.addEventListener("pointermove", onMove);
    canvas.addEventListener("click", onClick);

    let raf = 0;
    let last = performance.now();

    const frame = (now: number) => {
      const dt = Math.min(0.04, (now - last) / 1000);
      last = now;
      const st = ingestRef.current;
      const ingestFinished = !st.active || st.phase === "complete";
      const readyToDrop = ingestFinished && llmRef.current;

      // 1. Sync real Batch 3 SSE -> Liquid Tummy Fill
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
          a.targetFill = Math.max(a.targetFill, 0.56 + frac * 0.34);
        } else if (st.phase === "odl_parse" || st.phase === "ast_build") {
          const weightRate = 0.085 / Math.sqrt(Math.max(0.4, a.totalSize / 1200000));
          a.targetFill = Math.min(0.55, a.targetFill + dt * weightRate);
        } else {
          a.targetFill = Math.max(a.targetFill, 0.16);
        }

        const prevFill = a.fill;
        a.fill += (a.targetFill - a.fill) * Math.min(1, dt * (a.cached ? 12 : 4.2));
        if (a.fill - prevFill > 0.008) a.sloshAmp = Math.min(1.4, a.sloshAmp + 0.25);
        a.sloshPhase += dt * 6.4;
        a.sloshAmp = Math.max(0.18, a.sloshAmp * Math.pow(0.25, dt));
        a.tickleTimer = Math.max(0, a.tickleTimer - dt);
        a.recoil = Math.max(0, a.recoil - dt * 4.5);
        a.blinkTimer -= dt;
        if (a.blinkTimer < -0.14) a.blinkTimer = 2.0 + Math.random() * 2.8;

        // Warm-up miss between 60% and 95%
        if (a.fill > 0.62 && a.fill < 0.96 && !a.warmupFired && !a.popped) {
          a.warmupFired = true;
          const b = balloons.find((bl) => bl.archerId === a.id && !bl.popped);
          if (b && Math.random() < 0.55) spawnArrow(a, b, false, false);
        }

        // Arm & enqueue staggered shot at >= 98%
        if (a.fill >= 0.98 && !a.armed) {
          a.armed = true;
          if (!a.queued) {
            a.queued = true;
            armedQueue.push(a.id);
          }
        }
      }

      // 2. Choreography Director + Keystone Balloon Gate
      const aliveBalloons = balloons.filter((b) => !b.popped);
      balloons.forEach((b) => {
        b.isKeystone = !b.popped && aliveBalloons.length === 1;
      });

      if (aliveBalloons.length > 1) {
        nextShotTimer -= dt;
        if (nextShotTimer <= 0 && armedQueue.length > 0) {
          const nextId = armedQueue.shift()!;
          const a = archers.find((u) => u.id === nextId);
          const b = balloons.find((bl) => bl.archerId === nextId && !bl.popped);
          if (a && b) {
            spawnArrow(a, b, true, false);
            nextShotTimer = 0.24 + Math.random() * 0.22;
          }
        }
      } else if (aliveBalloons.length === 1) {
        const keyBalloon = aliveBalloons[0];
        const keyArcher = archers.find((u) => u.id === keyBalloon.archerId);
        if (keyArcher) {
          if (readyToDrop && keyArcher.armed) {
            if (!arrows.some((ar) => ar.willHit && ar.targetArcherId === keyArcher.id)) {
              spawnArrow(keyArcher, keyBalloon, true, false);
            }
          } else if (keyArcher.armed) {
            // Keep final archer visibly alive while waiting for LLM restore
            keyArcher.drawCharge = 0.5 + 0.5 * Math.sin(now * 0.006);
            keystoneMissTimer -= dt;
            if (keystoneMissTimer <= 0) {
              spawnArrow(keyArcher, keyBalloon, false, false);
              keystoneMissTimer = 1.45 + Math.random() * 0.8;
            }
          }
        }
      }

      // 3. Suspended Input Capsule Physics
      const dockY = H - 54;
      const aliveRatio = aliveBalloons.length / balloons.length;
      if (aliveBalloons.length > 0) {
        const targetY = H * 0.38 + (1 - aliveRatio) * (dockY - H * 0.38 - 76);
        boxY += (targetY - boxY) * Math.min(1, dt * 4.5);
        boxTilt *= Math.pow(0.08, dt);
      } else {
        dropped = true;
        boxVy += 1950 * dt;
        boxY += boxVy * dt;
        if (boxY >= dockY) {
          boxY = dockY;
          if (Math.abs(boxVy) > 140) {
            boxVy = -boxVy * 0.34;
          } else {
            boxVy = 0;
            landedTimer += dt;
            if (landedTimer > 0.32) {
              onDockedRef.current(true);
              setStageVisible(false);
              return;
            }
          }
        }
      }

      // 4. Position Balloons Above Suspended Capsule
      const spreadW = Math.min(440, Math.max(180, aliveBalloons.length * 44));
      aliveBalloons.forEach((b, idx) => {
        const frac = aliveBalloons.length > 1 ? idx / (aliveBalloons.length - 1) - 0.5 : 0;
        const tx = W * 0.5 + frac * spreadW + Math.sin(now * 0.002 + idx) * 6;
        const arch = Math.cos(frac * Math.PI) * 32;
        const ty = boxY - 118 - arch + Math.cos(now * 0.0026 + idx * 1.4) * 5;
        b.x += (tx - b.x) * Math.min(1, dt * 6);
        b.y += (ty - b.y) * Math.min(1, dt * 6);
        b.wobble *= Math.pow(0.06, dt);
      });

      // 5. Update Arrows & Pop Collisions
      for (let i = arrows.length - 1; i >= 0; i--) {
        const ar = arrows[i];
        ar.life += dt;
        ar.vy += 540 * dt;
        ar.x += ar.vx * dt;
        ar.y += ar.vy * dt;

        const targetB = balloons.find((bl) => bl.archerId === ar.targetArcherId && !bl.popped);
        if (targetB && Math.hypot(ar.x - targetB.x, ar.y - targetB.y) < targetB.r + 10) {
          if (ar.willHit) {
            targetB.popped = true;
            const owner = archers.find((u) => u.id === targetB.archerId);
            if (owner) owner.popped = true;
            boxTilt += (targetB.x < W * 0.5 ? -1 : 1) * 0.09;
            for (let k = 0; k < 18; k++) {
              const ang = (Math.PI * 2 * k) / 18 + Math.random() * 0.3;
              const spd = 80 + Math.random() * 190;
              particles.push({
                x: targetB.x,
                y: targetB.y,
                vx: Math.cos(ang) * spd,
                vy: Math.sin(ang) * spd,
                color: k % 3 === 0 ? "#fffdf5" : targetB.color,
                r: 2.2 + Math.random() * 2.5,
                alpha: 1,
              });
            }
            arrows.splice(i, 1);
            continue;
          } else {
            targetB.wobble = 1.0;
          }
        }
        if (ar.life > 1.8 || ar.y > H + 60 || ar.x < -60 || ar.x > W + 60) {
          arrows.splice(i, 1);
        }
      }

      // 6. Update Particles
      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vy += 260 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.alpha -= dt * 1.45;
        if (p.alpha <= 0) particles.splice(i, 1);
      }

      // ================== RENDER ==================
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = "rgba(5, 5, 9, 0.72)";
      ctx.fillRect(0, 0, W, H);

      // Draw Balloon Strings & Glossy Thermal Balloons
      for (const b of aliveBalloons) {
        ctx.strokeStyle = "rgba(244, 244, 246, 0.25)";
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(b.x, b.y + b.r);
        ctx.quadraticCurveTo(
          (b.x + W * 0.5) * 0.5,
          (b.y + boxY) * 0.5 + 14,
          W * 0.5 + (b.x - W * 0.5) * 0.32,
          boxY - 22
        );
        ctx.stroke();

        ctx.save();
        ctx.translate(b.x, b.y);
        const wScale = 1 + Math.sin(now * 0.03) * b.wobble * 0.14;
        ctx.scale(wScale, 1 / wScale);

        if (b.isKeystone) {
          ctx.strokeStyle = "rgba(253, 224, 71, 0.7)";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(0, 0, b.r + 7 + Math.sin(now * 0.008) * 3, 0, Math.PI * 2);
          ctx.stroke();
        }

        const g = ctx.createRadialGradient(-7, -8, 3, 0, 0, b.r * 1.1);
        g.addColorStop(0, "#fffdf5");
        g.addColorStop(0.28, b.color);
        g.addColorStop(1, "rgba(10, 10, 18, 0.92)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(0, 0, b.r * 0.92, b.r * 1.08, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Draw Suspended Input Box Capsule
      ctx.save();
      ctx.translate(W * 0.5, boxY);
      ctx.rotate(boxTilt);
      const bw = Math.min(540, W - 260);
      const bh = 46;
      ctx.fillStyle = "rgba(14, 16, 23, 0.95)";
      ctx.strokeStyle = dropped
        ? "rgba(249, 115, 22, 0.9)"
        : "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = dropped ? 2 : 1.2;
      ctx.beginPath();
      ctx.roundRect(-bw / 2, -bh / 2, bw, bh, 23);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "rgba(244, 244, 246, 0.65)";
      ctx.font = "12.5px Inter, system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        dropped
          ? "Ready."
          : aliveBalloons.length === 1 && !llmRef.current
            ? "Holding final balloon…"
            : `Indexing ${files.length} PDF${files.length === 1 ? "" : "s"}… click any archer to tickle`,
        0,
        4
      );
      ctx.restore();

      // Draw Platforms & Paper-Sheet Archers with Sloshing Liquid Tummies
      for (const a of archers) {
        const dir = a.side === "left" ? 1 : -1;
        // Dark-glass platform ledge
        ctx.fillStyle = "rgba(255,255,255,0.06)";
        ctx.strokeStyle = "rgba(255,255,255,0.14)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(a.x - 28, a.y + 24, 56, 6, 3);
        ctx.fill();
        ctx.stroke();

        const tickleShake = a.tickleTimer > 0 ? Math.sin(now * 0.06) * 4.5 : 0;
        const prox = Math.max(0, 1 - Math.hypot(mouseX - a.x, mouseY - a.y) / 180);
        const lean = prox * (mouseX > a.x ? 2.5 : -2.5);

        ctx.save();
        ctx.translate(a.x + tickleShake - dir * a.recoil * 5, a.y);
        ctx.rotate((lean * Math.PI) / 180);

        // Paper-sheet translucent body with sloshing liquid tummy
        const bwA = 28;
        const bhA = 36;
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(-bwA / 2, -bhA / 2, bwA, bhA, 8);
        ctx.clip();

        ctx.fillStyle = "rgba(22, 25, 36, 0.88)";
        ctx.fillRect(-bwA / 2, -bhA / 2, bwA, bhA);

        const liqTop = bhA / 2 - a.fill * bhA;
        ctx.fillStyle = a.cached ? "#34d399" : a.color;
        ctx.globalAlpha = 0.82;
        ctx.beginPath();
        ctx.moveTo(-bwA / 2, bhA / 2);
        for (let lx = -bwA / 2; lx <= bwA / 2; lx += 4) {
          const wy = liqTop + Math.sin(lx * 0.25 + a.sloshPhase) * 2.5 * a.sloshAmp;
          ctx.lineTo(lx, wy);
        }
        ctx.lineTo(bwA / 2, bhA / 2);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.restore();

        // Body outline
        ctx.strokeStyle = a.armed ? "#fffdf5" : "rgba(255,255,255,0.28)";
        ctx.lineWidth = a.armed ? 1.5 : 1;
        ctx.beginPath();
        ctx.roundRect(-bwA / 2, -bhA / 2, bwA, bhA, 8);
        ctx.stroke();

        // Eyes (tracking cursor, blinking, or happy ^ ^ when tickled)
        const eyeY = -6;
        if (a.tickleTimer > 0) {
          ctx.strokeStyle = "#fffdf5";
          ctx.lineWidth = 1.6;
          [-5, 5].forEach((ex) => {
            ctx.beginPath();
            ctx.arc(ex, eyeY + 2, 3, Math.PI, 0);
            ctx.stroke();
          });
          // Blush cheeks
          ctx.fillStyle = "rgba(244, 114, 182, 0.7)";
          ctx.beginPath();
          ctx.arc(-9, eyeY + 4, 2.2, 0, Math.PI * 2);
          ctx.arc(9, eyeY + 4, 2.2, 0, Math.PI * 2);
          ctx.fill();
        } else if (a.blinkTimer < 0) {
          ctx.strokeStyle = "#fffdf5";
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(-8, eyeY);
          ctx.lineTo(-2, eyeY);
          ctx.moveTo(2, eyeY);
          ctx.lineTo(8, eyeY);
          ctx.stroke();
        } else {
          const ang = Math.atan2(mouseY - a.y, mouseX - a.x);
          const px = Math.cos(ang) * 1.4;
          const py = Math.sin(ang) * 1.4;
          [-5, 5].forEach((ex) => {
            ctx.fillStyle = "#fffdf5";
            ctx.beginPath();
            ctx.arc(ex, eyeY, 3.1, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = "#050508";
            ctx.beginPath();
            ctx.arc(ex + px, eyeY + py, 1.5, 0, Math.PI * 2);
            ctx.fill();
          });
        }

        // Mini bow when armed
        if (a.armed && !a.popped) {
          ctx.strokeStyle = "#fde047";
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(dir * 16, -2, 10, dir > 0 ? -1.1 : Math.PI - 1.1, dir > 0 ? 1.1 : Math.PI + 1.1);
          ctx.stroke();
        }

        // Squad Captain count pill (11+ PDFs) or CACHED spark
        if (a.count > 1) {
          ctx.fillStyle = "rgba(14, 16, 23, 0.9)";
          ctx.strokeStyle = "rgba(255,255,255,0.22)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(-14, -32, 28, 13, 6);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = "#fffdf5";
          ctx.font = "600 9px JetBrains Mono, monospace";
          ctx.textAlign = "center";
          ctx.fillText(`×${a.count}`, 0, -23);
        } else if (a.cached) {
          ctx.fillStyle = "#34d399";
          ctx.font = "600 8.5px JetBrains Mono, monospace";
          ctx.textAlign = "center";
          ctx.fillText("✦ CACHED", 0, -23);
        }

        ctx.restore();
      }

      // Draw Glowing Arrows
      for (const ar of arrows) {
        const ang = Math.atan2(ar.vy, ar.vx);
        ctx.save();
        ctx.translate(ar.x, ar.y);
        ctx.rotate(ang);
        ctx.strokeStyle = ar.color;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(-14, 0);
        ctx.lineTo(8, 0);
        ctx.stroke();
        ctx.fillStyle = "#fffdf5";
        ctx.beginPath();
        ctx.moveTo(10, 0);
        ctx.lineTo(4, -3.2);
        ctx.lineTo(4, 3.2);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      // Draw Pop Confetti Particles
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
    };
  }, [stageVisible]);

  // 1. Full Balloon-Archery Ingest Theater
  if (stageVisible) {
    return (
      <div className="fixed inset-0 z-[90]">
        <canvas ref={canvasRef} className="block h-full w-full" />
        {!ingest.active && (
          <button
            type="button"
            onClick={() => {
              setStageVisible(false);
              onComposerDockedChange(llmOnline);
            }}
            className="fixed right-5 top-5 z-[95] rounded-full border border-white/15 bg-black/60 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-zinc-300 backdrop-blur-md hover:border-orange-400/50 hover:text-white cursor-pointer"
          >
            Skip Drop
          </button>
        )}
      </div>
    );
  }

  // 2. Standby Float (LLM inactive while idle — click either frosted balloon to pop & wake)
  if (statusLoaded && !llmOnline) {
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-14 z-40 flex flex-col items-center">
        <div className="pointer-events-auto flex items-end gap-12 mb-1">
          {[0, 1].map((idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => {
                if (standbyWakePending) return;
                setStandbyWakePending(true);
                onStartLlm();
              }}
              className="group relative flex flex-col items-center cursor-pointer transition-transform hover:scale-110"
              title="Click balloon to wake local engine"
            >
              <span
                className={`block h-11 w-9 rounded-full border border-white/25 bg-gradient-to-b shadow-lg backdrop-blur-md ${
                  idx === 0
                    ? "from-cyan-300/70 via-cyan-500/40 to-indigo-900/60"
                    : "from-amber-200/70 via-orange-500/45 to-pink-900/60"
                }`}
              />
              <span className="block h-7 w-px bg-white/25" />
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
          className="pointer-events-auto rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 px-5 py-2.5 text-xs text-[var(--text-secondary)] shadow-2xl backdrop-blur-xl transition-colors hover:border-orange-500/50 hover:text-[var(--text-primary)] cursor-pointer"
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