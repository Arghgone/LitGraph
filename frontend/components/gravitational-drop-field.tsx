"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { FileText, Upload } from "lucide-react";

interface DroppedCard {
  id: string;
  name: string;
  sizeMb: string;
  x: number;
  y: number;
  fanX: number;
  fanY: number;
  rot: number;
}

interface GravitationalDropFieldProps {
  onDropFiles: (files: File[]) => void;
}

export function GravitationalDropField({ onDropFiles }: GravitationalDropFieldProps) {
  const [dragging, setDragging] = useState(false);
  const [compressing, setCompressing] = useState(false);
  const [cards, setCards] = useState<DroppedCard[]>([]);
  const [shockwave, setShockwave] = useState<{ x: number; y: number; key: number } | null>(null);

  const depthRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetPtrRef = useRef({ x: 0, y: 0 });
  const ptrRef = useRef({ x: 0, y: 0, vx: 0, vy: 0 });

  const dismiss = useCallback(() => {
    depthRef.current = 0;
    setDragging(false);
  }, []);

  const triggerDropAnimation = useCallback(
    (files: File[], dropX: number, dropY: number) => {
      const cx = dropX || window.innerWidth / 2;
      const cy = dropY || window.innerHeight / 2;
      const visible = files.slice(0, 6);
      const count = visible.length;
      const nextCards: DroppedCard[] = visible.map((f, idx) => {
        const spread = count === 1 ? 0 : (idx / (count - 1) - 0.5) * 1.1;
        const arcR = count === 1 ? 0 : 72;
        return {
          id: `${f.name}-${idx}-${Date.now()}`,
          name: f.name,
          sizeMb: (f.size / (1024 * 1024)).toFixed(2),
          x: cx,
          y: cy,
          fanX: Math.sin(spread) * arcR,
          fanY: -Math.cos(spread) * (count === 1 ? 0 : 28),
          rot: spread * 14,
        };
      });

      setCards(nextCards);
      setCompressing(false);
      setShockwave({ x: cx, y: cy, key: Date.now() });

      // Fan out briefly (~180ms), then compress & launch toward conduit (~220ms)
      window.setTimeout(() => {
        setCompressing(true);
      }, 180);

      window.setTimeout(() => {
        onDropFiles(files);
        setCards([]);
        setCompressing(false);
        setShockwave(null);
      }, 420);
    },
    [onDropFiles]
  );

  // Clean window-level drag-and-drop listeners with full failsafes
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depthRef.current += 1;
      targetPtrRef.current = { x: e.clientX, y: e.clientY };
      if (depthRef.current === 1) {
        ptrRef.current = { x: e.clientX, y: e.clientY, vx: 0, vy: 0 };
      }
      setDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      targetPtrRef.current = { x: e.clientX, y: e.clientY };
      setDragging(true);
    };

    const onDragLeave = (e: DragEvent) => {
      depthRef.current = Math.max(0, depthRef.current - 1);
      if (!e.relatedTarget || depthRef.current === 0) {
        dismiss();
      }
    };

    const onDrop = (e: DragEvent) => {
      const dropX = e.clientX;
      const dropY = e.clientY;
      dismiss();
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      const pdfs = Array.from(e.dataTransfer.files).filter((f) =>
        f.name.toLowerCase().endsWith(".pdf")
      );
      if (pdfs.length > 0) {
        triggerDropAnimation(pdfs, dropX, dropY);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const onVisibility = () => {
      if (document.hidden) dismiss();
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", dismiss);
    window.addEventListener("blur", dismiss);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", dismiss);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [dismiss, triggerDropAnimation]);

  // 144fps Gravitational Refraction Field Canvas
  useEffect(() => {
    if (!dragging) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    let phase = 0;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = window.innerWidth * dpr;
      canvas.height = window.innerHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const draw = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      phase += 0.025;

      // Spring-damped cursor tracking
      const ptr = ptrRef.current;
      const tgt = targetPtrRef.current;
      const ax = (tgt.x - ptr.x) * 0.14;
      const ay = (tgt.y - ptr.y) * 0.14;
      ptr.vx = (ptr.vx + ax) * 0.72;
      ptr.vy = (ptr.vy + ay) * 0.72;
      ptr.x += ptr.vx;
      ptr.y += ptr.vy;

      ctx.clearRect(0, 0, w, h);

      // Magnetic dashed frame whose edges physically bow toward cursor
      const pad = 42;
      const left = pad;
      const right = w - pad;
      const top = pad;
      const bottom = h - pad;
      const pull = (edgeCoord: number, cursorCoord: number, dir: number) => {
        const dist = Math.abs(cursorCoord - edgeCoord);
        const strength = Math.max(0, 1 - dist / 420);
        return strength * strength * 48 * dir;
      };

      ctx.save();
      ctx.setLineDash([8, 8]);
      ctx.lineDashOffset = -phase * 14;
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = "rgba(103, 232, 249, 0.42)";
      ctx.beginPath();
      ctx.moveTo(left, top);
      ctx.quadraticCurveTo(
        Math.max(left, Math.min(right, ptr.x)),
        top + pull(top, ptr.y, ptr.y > top ? 1 : -1),
        right,
        top
      );
      ctx.quadraticCurveTo(
        right + pull(right, ptr.x, ptr.x < right ? -1 : 1),
        Math.max(top, Math.min(bottom, ptr.y)),
        right,
        bottom
      );
      ctx.quadraticCurveTo(
        Math.max(left, Math.min(right, ptr.x)),
        bottom + pull(bottom, ptr.y, ptr.y < bottom ? -1 : 1),
        left,
        bottom
      );
      ctx.quadraticCurveTo(
        left + pull(left, ptr.x, ptr.x > left ? 1 : -1),
        Math.max(top, Math.min(bottom, ptr.y)),
        left,
        top
      );
      ctx.stroke();
      ctx.restore();

      // Pointer-tracked optical refraction ring (cyan / white / indigo micro-dispersion)
      const rBase = 96 + Math.sin(phase * 1.4) * 5;
      const grad = ctx.createRadialGradient(ptr.x, ptr.y, 12, ptr.x, ptr.y, rBase * 1.35);
      grad.addColorStop(0, "rgba(103, 232, 249, 0.14)");
      grad.addColorStop(0.55, "rgba(129, 140, 248, 0.06)");
      grad.addColorStop(1, "rgba(5, 6, 9, 0)");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(ptr.x, ptr.y, rBase * 1.35, 0, Math.PI * 2);
      ctx.fill();

      const rings: [number, string, number][] = [
        [-2.4, "rgba(103, 232, 249, 0.52)", 1.3],
        [0, "rgba(255, 255, 255, 0.24)", 1.0],
        [2.4, "rgba(129, 140, 248, 0.45)", 1.2],
      ];
      for (const [dr, color, lw] of rings) {
        ctx.beginPath();
        ctx.arc(ptr.x, ptr.y, rBase + dr, 0, Math.PI * 2);
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.stroke();
      }

      // Specular caustic glint orbiting the refraction lens
      const gx = ptr.x + Math.cos(phase) * rBase;
      const gy = ptr.y + Math.sin(phase) * rBase;
      const glint = ctx.createRadialGradient(gx, gy, 0, gx, gy, 24);
      glint.addColorStop(0, "rgba(255, 255, 255, 0.65)");
      glint.addColorStop(1, "rgba(103, 232, 249, 0)");
      ctx.fillStyle = glint;
      ctx.beginPath();
      ctx.arc(gx, gy, 24, 0, Math.PI * 2);
      ctx.fill();

      raf = window.requestAnimationFrame(draw);
    };
    raf = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [dragging]);

  return (
    <>
      <AnimatePresence>
        {dragging && (
          <motion.div
            key="grav-field"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={dismiss}
            className="fixed inset-0 z-[85] flex items-center justify-center bg-[#050609]/82"
          >
            <canvas
              ref={canvasRef}
              className="pointer-events-none absolute inset-0 h-full w-full"
            />
            <div className="glass-surface pointer-events-none relative z-10 rounded-2xl px-8 py-6 text-center">
              <Upload className="mx-auto mb-2 h-7 w-7 text-cyan-300" />
              <p className="text-sm font-medium text-white">
                Release PDF(s) into the ingestion conduit
              </p>
              <p className="mt-1 font-mono text-[10px] uppercase tracking-wider text-zinc-400">
                SHA-256 delta-aware · Esc to cancel
              </p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Kinetic Stack Compression burst on drop */}
      <AnimatePresence>
        {shockwave && (
          <motion.div
            key={shockwave.key}
            initial={{ opacity: 0.75, scale: 0.2 }}
            animate={{ opacity: 0, scale: 2.6 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
            style={{
              left: shockwave.x - 64,
              top: shockwave.y - 64,
              width: 128,
              height: 128,
            }}
            className="pointer-events-none fixed z-[95] rounded-full border border-cyan-300/70"
          />
        )}
      </AnimatePresence>

      <div className="pointer-events-none fixed inset-0 z-[96]">
        <AnimatePresence>
          {cards.map((card) => (
            <motion.div
              key={card.id}
              initial={{
                opacity: 0,
                x: card.x - 86,
                y: card.y - 24,
                scale: 0.8,
                rotate: 0,
              }}
              animate={
                compressing
                  ? {
                      opacity: 0,
                      x: typeof window !== "undefined" ? window.innerWidth / 2 - 86 : card.x,
                      y: typeof window !== "undefined" ? window.innerHeight - 100 : card.y,
                      scale: 0.28,
                      rotate: 0,
                    }
                  : {
                      opacity: 1,
                      x: card.x - 86 + card.fanX,
                      y: card.y - 24 + card.fanY,
                      scale: 1,
                      rotate: card.rot,
                    }
              }
              exit={{ opacity: 0, scale: 0.2 }}
              transition={{ type: "spring", stiffness: 360, damping: 26 }}
              className="glass-surface absolute flex w-[172px] items-center gap-2 rounded-xl px-3 py-2"
            >
              <FileText className="h-4 w-4 shrink-0 text-cyan-300" />
              <div className="min-w-0">
                <div className="truncate text-[11px] font-medium text-white">{card.name}</div>
                <div className="font-mono text-[9px] text-zinc-400">{card.sizeMb} MB</div>
              </div>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </>
  );
}
