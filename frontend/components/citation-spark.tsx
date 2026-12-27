"use client";

import React, { useEffect, useRef } from "react";
import { soundFX } from "@/lib/sound";
import type { CitationSparkFlight } from "@/lib/ui-types";

interface CitationSparkProps {
  flight: CitationSparkFlight | null;
  onLand: (flightId: number) => void;
  onDone: (flightId: number) => void;
}

export function CitationSpark({ flight, onLand, onDone }: CitationSparkProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const onLandRef = useRef(onLand);
  onLandRef.current = onLand;
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    if (!flight) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = window.innerWidth;
    const H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const resolveTarget = () => {
      const exact = document.querySelector<HTMLElement>('[data-pdf-spark-target="active"]');
      if (exact) {
        const r = exact.getBoundingClientRect();
        if (r.width > 4 && r.height > 4) {
          return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
        }
      }
      const pane = document.querySelector<HTMLElement>("[data-pdf-pane-anchor]");
      if (pane) {
        const r = pane.getBoundingClientRect();
        if (r.width > 40) {
          return { x: r.left + r.width * 0.5, y: r.top + Math.min(r.height * 0.42, 320) };
        }
      }
      return { x: W * 0.74, y: H * 0.44 };
    };

    soundFX.playSparkLaunch();
    const startX = flight.fromX;
    const startY = flight.fromY;
    const trail: Array<{ x: number; y: number }> = [];
    const burst: Array<{ x: number; y: number; vx: number; vy: number; r: number; a: number }> = [];

    const flightDur = 0.46;
    const rippleDur = 0.42;
    let t = 0;
    let landed = false;
    let rippleT = 0;
    let impactX = startX;
    let impactY = startY;
    let raf = 0;
    let last = performance.now();

    const frame = (now: number) => {
      const dt = Math.min(0.04, (now - last) / 1000);
      last = now;
      ctx.clearRect(0, 0, W, H);

      if (!landed) {
        t = Math.min(1, t + dt / flightDur);
        // Cubic ease-in-out glide
        const u = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const tgt = resolveTarget();
        const cx = (startX + tgt.x) * 0.5;
        const cy = Math.min(startY, tgt.y) - Math.min(140, Math.abs(tgt.x - startX) * 0.24 + 48);

        const inv = 1 - u;
        const px = inv * inv * startX + 2 * inv * u * cx + u * u * tgt.x;
        const py = inv * inv * startY + 2 * inv * u * cy + u * u * tgt.y;

        trail.push({ x: px, y: py });
        if (trail.length > 16) trail.shift();

        // Luminous tapered comet tail (cool sapphire-white particle)
        for (let i = 1; i < trail.length; i++) {
          const frac = i / trail.length;
          ctx.strokeStyle = `rgba(186, 206, 255, ${(frac * 0.65).toFixed(3)})`;
          ctx.lineWidth = frac * 3.2;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(trail[i - 1].x, trail[i - 1].y);
          ctx.lineTo(trail[i].x, trail[i].y);
          ctx.stroke();
        }

        // Crisp glowing spark head
        const glow = ctx.createRadialGradient(px, py, 0, px, py, 16);
        glow.addColorStop(0, "rgba(255, 255, 255, 1)");
        glow.addColorStop(0.32, "rgba(148, 156, 254, 0.85)");
        glow.addColorStop(1, "rgba(73, 73, 254, 0)");
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(px, py, 16, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#ffffff";
        ctx.beginPath();
        ctx.arc(px, py, 3.2, 0, Math.PI * 2);
        ctx.fill();

        if (t >= 1) {
          landed = true;
          impactX = tgt.x;
          impactY = tgt.y;
          soundFX.playSparkLand();
          onLandRef.current(flight.id);
          for (let k = 0; k < 12; k++) {
            const ang = (Math.PI * 2 * k) / 12 + Math.random() * 0.3;
            const spd = 48 + Math.random() * 105;
            burst.push({
              x: impactX,
              y: impactY,
              vx: Math.cos(ang) * spd,
              vy: Math.sin(ang) * spd,
              r: 1.4 + Math.random() * 1.4,
              a: 0.9,
            });
          }
        }
      } else {
        rippleT += dt / rippleDur;
        const ease = 1 - Math.pow(1 - Math.min(1, rippleT), 3);
        const alpha = Math.max(0, 1 - rippleT);

        // Expanding soft impact ring triggering the spotlight
        ctx.strokeStyle = `rgba(148, 156, 254, ${(alpha * 0.85).toFixed(3)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(impactX, impactY, 8 + ease * 58, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.55).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(impactX, impactY, 4 + ease * 34, 0, Math.PI * 2);
        ctx.stroke();

        for (const p of burst) {
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.vx *= 0.92;
          p.vy *= 0.92;
          p.a = Math.max(0, p.a - dt * 2.5);
          ctx.fillStyle = `rgba(219, 234, 254, ${p.a.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }

        if (rippleT >= 1) {
          ctx.clearRect(0, 0, W, H);
          onDoneRef.current(flight.id);
          return;
        }
      }

      raf = requestAnimationFrame(frame);
    };

    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [flight]);

  if (!flight) return null;

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-[105] block h-screen w-screen"
      aria-hidden="true"
    />
  );
}