"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileText,
  Maximize2,
  Minimize2,
  Scan,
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
  expanded: boolean;
  onToggleExpand: () => void;
  onPageChange: (page: number) => void;
  onClose: () => void;
}

interface NormRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface PdfPageLike {
  getViewport: (opts: { scale: number }) => { width: number; height: number };
  render: (opts: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }) => { promise: Promise<void>; cancel: () => void };
}

interface PdfDocLike {
  numPages: number;
  getPage: (n: number) => Promise<PdfPageLike>;
  destroy?: () => Promise<void>;
}

export function PdfInspector({
  target,
  hoveredCitation,
  expanded,
  onToggleExpand,
  onPageChange,
  onClose,
}: PdfInspectorProps) {
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const underCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<PdfDocLike | null>(null);

  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(1.1);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [spotlightOn, setSpotlightOn] = useState(true);
  const [pageDims, setPageDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [pagePtSize, setPagePtSize] = useState<{ w: number; h: number }>({ w: 612, h: 792 });

  // 3D Page-Curl + Liquid Drag State
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startTime: number;
    previewedPage: number | null;
  }>({ active: false, startX: 0, startTime: 0, previewedPage: null });
  const [curlProgress, setCurlProgress] = useState(0); // -1..1 (negative = peeling forward to next page)
  const [animatingTurn, setAnimatingTurn] = useState(false);

  const paperId = target?.paperId ?? null;
  const page = target?.page ?? 1;

  // Render any page onto a given canvas
  const renderPageToCanvas = useCallback(
    async (
      doc: PdfDocLike,
      pageNo: number,
      canvas: HTMLCanvasElement,
      scale: number
    ): Promise<{ w: number; h: number; ptW: number; ptH: number } | null> => {
      const safe = Math.max(1, Math.min(doc.numPages, pageNo));
      const pdfPage = await doc.getPage(safe);
      const ptVp = pdfPage.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssVp = pdfPage.getViewport({ scale });
      const hiVp = pdfPage.getViewport({ scale: scale * dpr });

      canvas.width = Math.floor(hiVp.width);
      canvas.height = Math.floor(hiVp.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      const task = pdfPage.render({ canvasContext: ctx, viewport: hiVp });
      await task.promise;
      return {
        w: Math.floor(cssVp.width),
        h: Math.floor(cssVp.height),
        ptW: ptVp.width,
        ptH: ptVp.height,
      };
    },
    []
  );

  // Load PDF Document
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
        const doc = (await loadingTask.promise) as unknown as PdfDocLike;
        if (cancelled) {
          doc.destroy?.().catch(() => {});
          return;
        }
        pdfDocRef.current = doc;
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

  // Render Active Page + Pre-render Next Page into underCanvas
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || numPages === 0) return;

    let cancelled = false;
    (async () => {
      try {
        const dims = await renderPageToCanvas(doc, page, canvas, zoom);
        if (cancelled || !dims) return;
        setPageDims({ w: dims.w, h: dims.h });
        setPagePtSize({ w: dims.ptW, h: dims.ptH });

        // Pre-render next page underneath so 3D page-peel reveals real content immediately
        const under = underCanvasRef.current;
        if (under && page < numPages) {
          renderPageToCanvas(doc, page + 1, under, zoom).catch(() => {});
        }
      } catch (err) {
        const msg = String(err ?? "");
        if (!cancelled && !msg.includes("RenderingCancelled")) {
          setError("Could not render PDF page");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [paperId, page, zoom, numPages, renderPageToCanvas]);

  // Animated 3D Page Turn helper (used by arrows & drag release)
  const triggerPageTurn = useCallback(
    (delta: -1 | 1) => {
      const doc = pdfDocRef.current;
      if (!doc || !numPages || animatingTurn) return;
      const next = Math.max(1, Math.min(numPages, page + delta));
      if (next === page) return;

      const under = underCanvasRef.current;
      if (under) {
        renderPageToCanvas(doc, next, under, zoom).catch(() => {});
      }
      setAnimatingTurn(true);
      setCurlProgress(delta > 0 ? -1 : 1);
      setTimeout(() => {
        onPageChange(next);
        setCurlProgress(0);
        setAnimatingTurn(false);
      }, 290);
    },
    [numPages, page, zoom, animatingTurn, onPageChange, renderPageToCanvas]
  );

  // Fit-to-pane width zoom
  const fitWidth = useCallback(() => {
    const wrap = scrollWrapRef.current;
    if (!wrap || !pagePtSize.w) return;
    const avail = Math.max(260, wrap.clientWidth - 48);
    const nextZoom = Math.max(0.65, Math.min(2.4, +(avail / pagePtSize.w).toFixed(2)));
    setZoom(nextZoom);
  }, [pagePtSize.w]);

  // Same-window Ctrl+Wheel smooth zoom
  const onWheelZoom = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.14 : -0.14;
    setZoom((z) => Math.max(0.6, Math.min(2.6, +(z + step).toFixed(2))));
  };

  // Interactive 3D Page-Curl Drag
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || numPages <= 1 || animatingTurn) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startTime: performance.now(),
      previewedPage: null,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    const rawDx = e.clientX - dragRef.current.startX;
    const wantPage = rawDx < 0 ? page + 1 : page - 1;
    const valid = wantPage >= 1 && wantPage <= numPages;

    if (valid && dragRef.current.previewedPage !== wantPage && pdfDocRef.current && underCanvasRef.current) {
      dragRef.current.previewedPage = wantPage;
      renderPageToCanvas(pdfDocRef.current, wantPage, underCanvasRef.current, zoom).catch(() => {});
    }

    const span = Math.max(220, pageDims.w * 0.65);
    const norm = valid ? Math.max(-1, Math.min(1, rawDx / span)) : Math.max(-0.18, Math.min(0.18, rawDx / (span * 2.5)));
    setCurlProgress(norm);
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
    const vel = Math.abs(dx) / dt;

    if ((dx < -55 || (dx < -25 && vel > 0.45)) && page < numPages) {
      setAnimatingTurn(true);
      setCurlProgress(-1);
      setTimeout(() => {
        onPageChange(page + 1);
        setCurlProgress(0);
        setAnimatingTurn(false);
      }, 240);
    } else if ((dx > 55 || (dx > 25 && vel > 0.45)) && page > 1) {
      setAnimatingTurn(true);
      setCurlProgress(1);
      setTimeout(() => {
        onPageChange(page - 1);
        setCurlProgress(0);
        setAnimatingTurn(false);
      }, 240);
    } else {
      setCurlProgress(0);
    }
  };

  // Normalize BOTH sentence-level sub_bboxes_norm (0..1) AND chunk bbox (0..1 OR PDF points)
  const normalizeBox = (b: number[]): NormRect | null => {
    if (!b || b.length !== 4) return null;
    let [x0, y0, x1, y1] = b;
    const maxVal = Math.max(Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1));
    if (maxVal > 1.05) {
      // Convert PDF point coordinates using live pagePtSize
      x0 = x0 / pagePtSize.w;
      x1 = x1 / pagePtSize.w;
      y0 = y0 / pagePtSize.h;
      y1 = y1 / pagePtSize.h;
    }
    if (x0 > x1) [x0, x1] = [x1, x0];
    if (y0 > y1) [y0, y1] = [y1, y0];
    x0 = Math.max(0, Math.min(1, x0));
    x1 = Math.max(0, Math.min(1, x1));
    y0 = Math.max(0, Math.min(1, y0));
    y1 = Math.max(0, Math.min(1, y1));
    if (x1 - x0 < 0.005 || y1 - y0 < 0.005) return null;
    return { x0, y0, x1, y1 };
  };

  const spotlightRects: NormRect[] = [];
  if (target?.subBboxesNorm && target.subBboxesNorm.length > 0) {
    for (const b of target.subBboxesNorm) {
      const r = normalizeBox(b);
      if (r) spotlightRects.push(r);
    }
  }
  if (spotlightRects.length === 0 && target?.bbox) {
    const r = normalizeBox(target.bbox);
    if (r) spotlightRects.push(r);
  }

  // Auto-scroll PDF container smoothly to the highlighted BBox when target updates
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (!wrap || !spotlightRects.length || !pageDims.h) return;
    const first = spotlightRects[0];
    const targetY = first.y0 * pageDims.h - wrap.clientHeight * 0.32;
    wrap.scrollTo({ top: Math.max(0, targetY), behavior: "smooth" });
  }, [paperId, page, target?.bbox, target?.subBboxesNorm, pageDims.h]);

  // Esc collapses same-window expanded reader
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleExpand();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, onToggleExpand]);

  const hasSpotlight = spotlightRects.length > 0 && pageDims.w > 0;
  const citationMatchesOpen =
    hoveredCitation &&
    paperId &&
    hoveredCitation.paperId.toLowerCase() === paperId.toLowerCase() &&
    hoveredCitation.page === page;

  // 3D Page-Curl math
  const absCurl = Math.abs(curlProgress);
  const peelingForward = curlProgress < 0;
  const rotateYDeg = curlProgress * 128; // negative = flips left like turning a real book page
  const skewYDeg = curlProgress * 4.5;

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
                onClick={() => triggerPageTurn(-1)}
                disabled={page <= 1 || animatingTurn}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                title="Previous page (drag right)"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="min-w-[46px] text-center font-mono text-[11px] text-[var(--text-secondary)]">
                {page} / {numPages}
              </span>
              <button
                type="button"
                onClick={() => triggerPageTurn(1)}
                disabled={page >= numPages || animatingTurn}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                title="Next page (drag left)"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>

              <div className="mx-1 h-3.5 w-px bg-[var(--border-subtle)]" />

              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Zoom out (Ctrl + Scroll)"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={fitWidth}
                className="rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Fit page width"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(2.6, +(z + 0.15).toFixed(2)))}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Zoom in (Ctrl + Scroll)"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={fitWidth}
                className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Fit width"
              >
                <Scan className="h-3.5 w-3.5" />
              </button>

              {hasSpotlight && (
                <button
                  type="button"
                  onClick={() => setSpotlightOn((s) => !s)}
                  className={`ml-1 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] transition-colors cursor-pointer ${
                    spotlightOn
                      ? "border-orange-500/45 bg-orange-500/15 text-orange-300"
                      : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                  title="Toggle dark spotlight cutout"
                >
                  {spotlightOn ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                  Spotlight
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={onToggleExpand}
            className="ml-1 rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            title={expanded ? "Restore split pane (Esc)" : "Expand PDF in same window"}
          >
            {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Close PDF pane"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* PDF Stage with 3D Page-Curl Peel + Ctrl-Wheel Same-Window Zoom */}
      <div
        ref={scrollWrapRef}
        onWheel={onWheelZoom}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="pdf-turn-stage relative flex flex-1 select-none items-start justify-center overflow-auto bg-black/30 p-5 cursor-grab active:cursor-grabbing"
      >
        {!paperId ? (
          <div className="my-auto max-w-xs text-center">
            <FileText className="mx-auto mb-3 h-8 w-8 text-[var(--text-muted)] opacity-50" />
            <p className="text-xs font-medium text-[var(--text-secondary)]">
              Click any citation pill, source chip, or paper in the rail
            </p>
            <p className="mt-1 font-mono text-[10px] text-[var(--text-muted)]">
              Drag across pages to 3D page-turn · Ctrl+Scroll to zoom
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
            }}
            className="relative shrink-0"
          >
            {/* Underlying Destination Page (revealed seamlessly as top page curls away) */}
            <canvas
              ref={underCanvasRef}
              style={{
                width: pageDims.w || "auto",
                height: pageDims.h || "auto",
                opacity: absCurl > 0.01 ? 1 : 0,
              }}
              className="pointer-events-none absolute inset-0 block rounded-lg bg-white shadow-xl"
            />

            {/* Active Top Page with 3D Book-Curl & Specular Fold Shading */}
            <div
              style={{
                width: pageDims.w || undefined,
                height: pageDims.h || undefined,
                transformOrigin: peelingForward ? "left center" : "right center",
                transform: `rotateY(${rotateYDeg}deg) skewY(${skewYDeg}deg)`,
                transition: dragRef.current.active
                  ? "none"
                  : "transform 290ms cubic-bezier(0.22, 1, 0.36, 1)",
                backfaceVisibility: "hidden",
              }}
              className="relative overflow-hidden rounded-lg shadow-[0_24px_60px_rgba(0,0,0,0.6)] ring-1 ring-white/10"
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

              {/* Dynamic Paper-Curl Spine Shadow & Liquid Sheen */}
              {absCurl > 0.015 && (
                <div
                  style={{
                    opacity: Math.min(0.85, absCurl * 1.15),
                    background: peelingForward
                      ? "linear-gradient(270deg, rgba(0,0,0,0.45) 0%, rgba(255,253,245,0.28) 12%, rgba(249,115,22,0.16) 24%, transparent 60%)"
                      : "linear-gradient(90deg, rgba(0,0,0,0.45) 0%, rgba(255,253,245,0.28) 12%, rgba(34,211,238,0.16) 24%, transparent 60%)",
                  }}
                  className="pointer-events-none absolute inset-0"
                />
              )}

              {/* Precision BBox Highlight + Optional Dark Spotlight Cutout Vignette */}
              {hasSpotlight && (
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full"
                  viewBox={`0 0 ${pageDims.w} ${pageDims.h}`}
                >
                  {spotlightOn && (
                    <>
                      <defs>
                        <mask id="pdf-spotlight-mask">
                          <rect x="0" y="0" width={pageDims.w} height={pageDims.h} fill="white" />
                          {spotlightRects.map((r, i) => {
                            const pad = 4;
                            const rx = Math.max(0, r.x0 * pageDims.w - pad);
                            const ry = Math.max(0, r.y0 * pageDims.h - pad);
                            const rw = Math.max(10, (r.x1 - r.x0) * pageDims.w + pad * 2);
                            const rh = Math.max(10, (r.y1 - r.y0) * pageDims.h + pad * 2);
                            return (
                              <rect key={i} x={rx} y={ry} width={rw} height={rh} rx="4" fill="black" />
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
                    </>
                  )}

                  {spotlightRects.map((r, i) => {
                    const pad = 4;
                    const rx = Math.max(0, r.x0 * pageDims.w - pad);
                    const ry = Math.max(0, r.y0 * pageDims.h - pad);
                    const rw = Math.max(10, (r.x1 - r.x0) * pageDims.w + pad * 2);
                    const rh = Math.max(10, (r.y1 - r.y0) * pageDims.h + pad * 2);
                    return (
                      <rect
                        key={i}
                        x={rx}
                        y={ry}
                        width={rw}
                        height={rh}
                        rx="4"
                        fill={spotlightOn ? "rgba(249, 115, 22, 0.08)" : "rgba(249, 115, 22, 0.22)"}
                        stroke="#f97316"
                        strokeWidth="1.8"
                        opacity="0.95"
                      />
                    );
                  })}
                </svg>
              )}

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
          </div>
        )}
      </div>

      {paperId && numPages > 0 && (
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-1.5 font-mono text-[10px] text-[var(--text-muted)]">
          <span>Drag to peel page · Ctrl+Scroll to zoom</span>
          {target?.matchedText && (
            <span className="max-w-[240px] truncate text-[var(--text-secondary)]">
              “{target.matchedText}”
            </span>
          )}
        </div>
      )}
    </aside>
  );
}