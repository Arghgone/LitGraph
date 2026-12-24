"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { pdfUrl } from "@/lib/api";
import type { ActivePdfTarget, HoveredCitation } from "@/lib/ui-types";

export interface PdfInspectorProps {
  target: ActivePdfTarget | null;
  hoveredCitation: HoveredCitation | null;
  onPageChange: (page: number) => void;
  onClose: () => void;
}

interface NormRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function PdfInspector({
  target,
  hoveredCitation,
  onPageChange,
  onClose,
}: PdfInspectorProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<{
    numPages: number;
    getPage: (n: number) => Promise<{
      getViewport: (opts: { scale: number }) => { width: number; height: number };
      render: (opts: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }) => {
        promise: Promise<void>;
        cancel: () => void;
      };
    }>;
    destroy?: () => Promise<void>;
  } | null>(null);

  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(1.15);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spotlightOn, setSpotlightOn] = useState(true);
  const [pageDims, setPageDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  // Liquid-drag horizontal page turn state
  const dragRef = useRef<{ active: boolean; startX: number; lastX: number; startTime: number }>({
    active: false,
    startX: 0,
    lastX: 0,
    startTime: 0,
  });
  const [dragOffset, setDragOffset] = useState(0);
  const [turningDir, setTurningDir] = useState<-1 | 0 | 1>(0);

  const paperId = target?.paperId ?? null;
  const page = target?.page ?? 1;

  // Load PDF document when paperId changes (client-only dynamic import for Next.js static export)
  useEffect(() => {
    if (!paperId) {
      pdfDocRef.current = null;
      setNumPages(0);
      return;
    }

    let cancelled = false;
    setLoadingDoc(true);
    setError(null);

    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const loadingTask = pdfjs.getDocument(pdfUrl(paperId));
        const doc = await loadingTask.promise;
        if (cancelled) {
          doc.destroy?.().catch(() => {});
          return;
        }
        pdfDocRef.current = doc as unknown as typeof pdfDocRef.current;
        setNumPages(doc.numPages);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load PDF");
        }
      } finally {
        if (!cancelled) setLoadingDoc(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [paperId]);

  // Render active page
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || numPages === 0) return;

    const safePage = Math.max(1, Math.min(numPages, page));
    let cancelled = false;
    let renderTask: { promise: Promise<void>; cancel: () => void } | null = null;

    (async () => {
      try {
        const pdfPage = await doc.getPage(safePage);
        if (cancelled) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssViewport = pdfPage.getViewport({ scale: zoom });
        const hiViewport = pdfPage.getViewport({ scale: zoom * dpr });

        canvas.width = Math.floor(hiViewport.width);
        canvas.height = Math.floor(hiViewport.height);
        setPageDims({ w: Math.floor(cssViewport.width), h: Math.floor(cssViewport.height) });

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        renderTask = pdfPage.render({ canvasContext: ctx, viewport: hiViewport });
        await renderTask.promise;
      } catch (err) {
        const msg = String(err ?? "");
        if (!cancelled && !msg.includes("RenderingCancelled")) {
          setError("Could not render PDF page");
        }
      }
    })();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        /* ignore */
      }
    };
  }, [paperId, page, zoom, numPages]);

  // Turn page with quick liquid impulse
  const turnPage = useCallback(
    (delta: -1 | 1) => {
      if (!numPages) return;
      const next = Math.max(1, Math.min(numPages, page + delta));
      if (next === page) return;
      setTurningDir(delta);
      onPageChange(next);
      setTimeout(() => setTurningDir(0), 220);
    },
    [numPages, page, onPageChange]
  );

  // Horizontal Liquid Drag handlers on PDF canvas container
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || numPages <= 1) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      lastX: e.clientX,
      startTime: performance.now(),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    dragRef.current.lastX = e.clientX;
    const raw = e.clientX - dragRef.current.startX;
    // Rubber-band damping at page boundaries
    const atStart = page <= 1 && raw > 0;
    const atEnd = page >= numPages && raw < 0;
    const damped = (atStart || atEnd ? raw * 0.22 : raw * 0.55);
    setDragOffset(Math.max(-130, Math.min(130, damped)));
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const dx = e.clientX - dragRef.current.startX;
    const dt = Math.max(16, performance.now() - dragRef.current.startTime);
    const velocity = Math.abs(dx) / dt;
    setDragOffset(0);

    if (Math.abs(dx) > 64 || (Math.abs(dx) > 28 && velocity > 0.45)) {
      if (dx < 0 && page < numPages) turnPage(1);
      else if (dx > 0 && page > 1) turnPage(-1);
    }
  };

  // Compute normalized spotlight rects (prefer sentence-level subBboxesNorm, fallback to chunk bbox)
  const spotlightRects: NormRect[] = [];
  if (target?.subBboxesNorm && target.subBboxesNorm.length > 0) {
    for (const b of target.subBboxesNorm) {
      if (b.length === 4) {
        spotlightRects.push({
          x0: Math.max(0, Math.min(1, b[0])),
          y0: Math.max(0, Math.min(1, b[1])),
          x1: Math.max(0, Math.min(1, b[2])),
          y1: Math.max(0, Math.min(1, b[3])),
        });
      }
    }
  } else if (target?.bbox && target.bbox.length === 4) {
    const [x0, y0, x1, y1] = target.bbox;
    // Detect normalized vs PDF-point fallback gracefully
    if (x1 <= 1.05 && y1 <= 1.05) {
      spotlightRects.push({ x0, y0, x1, y1 });
    }
  }

  const hasSpotlight = spotlightOn && spotlightRects.length > 0 && pageDims.w > 0;
  const citationMatchesOpen =
    hoveredCitation &&
    paperId &&
    hoveredCitation.paperId.toLowerCase() === paperId.toLowerCase() &&
    hoveredCitation.page === page;

  const dragProgress = Math.min(1, Math.abs(dragOffset) / 110);
  const liquidSkew = (dragOffset / 130) * -2.6;
  const liquidScale = 1 - dragProgress * 0.025;

  return (
    <aside
      data-pdf-pane-anchor="true"
      className="flex h-full w-full flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-xl"
    >
      {/* Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
          <span className="truncate font-mono text-xs text-[var(--text-primary)]">
            {paperId ? paperId.replace(/\.pdf$/i, "") : "PDF Reader"}
          </span>
          {target?.matchScore !== undefined && target.matchScore > 0 && (
            <span className="hidden shrink-0 items-center gap-1 rounded-full border border-orange-500/35 bg-orange-500/12 px-2 py-0.5 font-mono text-[10px] text-orange-300 xl:inline-flex">
              <Sparkles className="h-2.5 w-2.5" />
              Exact · {Math.round(target.matchScore * 100)}%
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {paperId && numPages > 0 && (
            <>
              <button
                type="button"
                onClick={() => turnPage(-1)}
                disabled={page <= 1}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                title="Previous page (or drag right)"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="min-w-[48px] text-center font-mono text-[11px] text-[var(--text-secondary)]">
                {page} / {numPages}
              </span>
              <button
                type="button"
                onClick={() => turnPage(1)}
                disabled={page >= numPages}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                title="Next page (or drag left)"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>

              <div className="mx-1 h-3.5 w-px bg-[var(--border-subtle)]" />

              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.7, +(z - 0.15).toFixed(2)))}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Zoom out"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(2.2, +(z + 0.15).toFixed(2)))}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Zoom in"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>

              {spotlightRects.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSpotlightOn((s) => !s)}
                  className={`ml-1 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] transition-colors cursor-pointer ${
                    spotlightOn
                      ? "border-orange-500/45 bg-orange-500/15 text-orange-300"
                      : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                  title="Toggle sentence spotlight cutout"
                >
                  {spotlightOn ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                  Spotlight
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={onClose}
            className="ml-1 rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Close PDF pane"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* PDF Stage with Liquid-Drag Horizontal Turn */}
      <div
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="relative flex flex-1 select-none items-start justify-center overflow-auto bg-black/25 p-5 cursor-grab active:cursor-grabbing"
      >
        {!paperId ? (
          <div className="my-auto max-w-xs text-center">
            <FileText className="mx-auto mb-3 h-8 w-8 text-[var(--text-muted)] opacity-50" />
            <p className="text-xs font-medium text-[var(--text-secondary)]">
              Click any citation pill or paper in the sidebar
            </p>
            <p className="mt-1 font-mono text-[10px] text-[var(--text-muted)]">
              Drag horizontally on a page to liquid-turn pages
            </p>
          </div>
        ) : error ? (
          <div className="my-auto rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
            {error}
          </div>
        ) : (
          <div
            style={{
              width: pageDims.w || undefined,
              height: pageDims.h || undefined,
              transform: `translate3d(${dragOffset + turningDir * -14}px, 0, 0) skewY(${liquidSkew}deg) scale(${liquidScale})`,
              transition: dragRef.current.active
                ? "none"
                : "transform 280ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
            className="relative shrink-0 overflow-hidden rounded-lg shadow-[0_24px_60px_rgba(0,0,0,0.55)] ring-1 ring-white/10"
          >
            <canvas
              ref={canvasRef}
              style={{
                width: pageDims.w || "auto",
                height: pageDims.h || "auto",
              }}
              className={`block bg-white transition-opacity duration-200 ${
                loadingDoc ? "opacity-50" : "opacity-100"
              }`}
            />

            {/* Liquid-drag refractive edge sheen while pulling */}
            {dragProgress > 0.04 && (
              <div
                style={{
                  opacity: dragProgress * 0.55,
                  background:
                    dragOffset < 0
                      ? "linear-gradient(270deg, rgba(249,115,22,0.28), rgba(225,29,116,0.14) 24%, transparent 65%)"
                      : "linear-gradient(90deg, rgba(34,211,238,0.28), rgba(225,29,116,0.14) 24%, transparent 65%)",
                }}
                className="pointer-events-none absolute inset-0"
              />
            )}

            {/* Precision SVG <mask> Spotlight Cutout Vignette */}
            {hasSpotlight && (
              <svg
                className="pointer-events-none absolute inset-0 h-full w-full"
                viewBox={`0 0 ${pageDims.w} ${pageDims.h}`}
              >
                <defs>
                  <mask id="pdf-spotlight-mask">
                    <rect x="0" y="0" width={pageDims.w} height={pageDims.h} fill="white" />
                    {spotlightRects.map((r, i) => {
                      const pad = 4;
                      const rx = Math.max(0, r.x0 * pageDims.w - pad);
                      const ry = Math.max(0, r.y0 * pageDims.h - pad);
                      const rw = Math.max(8, (r.x1 - r.x0) * pageDims.w + pad * 2);
                      const rh = Math.max(8, (r.y1 - r.y0) * pageDims.h + pad * 2);
                      return (
                        <rect
                          key={i}
                          x={rx}
                          y={ry}
                          width={rw}
                          height={rh}
                          rx="4"
                          fill="black"
                        />
                      );
                    })}
                  </mask>
                </defs>

                <rect
                  x="0"
                  y="0"
                  width={pageDims.w}
                  height={pageDims.h}
                  fill="rgba(5, 5, 10, 0.56)"
                  mask="url(#pdf-spotlight-mask)"
                />

                {spotlightRects.map((r, i) => {
                  const pad = 4;
                  const rx = Math.max(0, r.x0 * pageDims.w - pad);
                  const ry = Math.max(0, r.y0 * pageDims.h - pad);
                  const rw = Math.max(8, (r.x1 - r.x0) * pageDims.w + pad * 2);
                  const rh = Math.max(8, (r.y1 - r.y0) * pageDims.h + pad * 2);
                  return (
                    <rect
                      key={i}
                      x={rx}
                      y={ry}
                      width={rw}
                      height={rh}
                      rx="4"
                      fill="none"
                      stroke="#f97316"
                      strokeWidth="1.5"
                      opacity="0.92"
                    />
                  );
                })}
              </svg>
            )}

            {/* DOM anchor for CitationTether to snap directly onto the illuminated sentence */}
            {hasSpotlight && spotlightRects[0] && (
              <div
                data-pdf-tether-target={citationMatchesOpen ? "active" : undefined}
                style={{
                  left: `${spotlightRects[0].x0 * 100}%`,
                  top: `${spotlightRects[0].y0 * 100}%`,
                  width: `${(spotlightRects[0].x1 - spotlightRects[0].x0) * 100}%`,
                  height: `${(spotlightRects[0].y1 - spotlightRects[0].y0) * 100}%`,
                }}
                className="pointer-events-none absolute"
              />
            )}
          </div>
        )}
      </div>

      {/* Bottom drag hint when multi-page PDF is open */}
      {paperId && numPages > 1 && (
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-1.5 font-mono text-[10px] text-[var(--text-muted)]">
          <span>Drag horizontally to turn pages</span>
          {target?.matchedText && (
            <span className="max-w-[220px] truncate text-[var(--text-secondary)]">
              “{target.matchedText}”
            </span>
          )}
        </div>
      )}
    </aside>
  );
}