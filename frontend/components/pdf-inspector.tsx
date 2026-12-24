"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileText, Focus, Hand, Maximize2, Minus, Plus, Search, X } from "lucide-react";
import { pdfUrl, type EvidenceRecord } from "@/lib/api";

interface PdfInspectorProps {
  paperId: string | null;
  pageNo: number;
  activeBbox: number[] | null;
  activeBboxes?: number[][];
  subBboxesNorm?: number[][];
  matchedText?: string;
  matchScore?: number;
  hoveredCitation?: { paperId: string; page: number } | null;
  activeSection: string;
  pageHits: EvidenceRecord[];
  onPageChange: (page: number) => void;
  onFocusHit: (hit: EvidenceRecord) => void;
  onClose?: () => void;
}

type PdfDocProxy = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<{
    getViewport: (opts: { scale: number }) => { width: number; height: number };
    render: (opts: {
      canvasContext: CanvasRenderingContext2D;
      viewport: { width: number; height: number };
      transform?: number[];
    }) => { promise: Promise<void>; cancel?: () => void };
  }>;
};

export function PdfInspector({
  paperId,
  pageNo,
  activeBbox,
  activeBboxes,
  subBboxesNorm,
  matchedText,
  matchScore,
  hoveredCitation,
  activeSection,
  pageHits,
  onPageChange,
  onFocusHit,
  onClose,
}: PdfInspectorProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeBoxRef = useRef<HTMLDivElement | null>(null);
  const docCacheRef = useRef<Map<string, PdfDocProxy>>(new Map());
  const autoFitPaperRef = useRef<string | null>(null);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.0);
  const [wheelMode, setWheelMode] = useState<"zoom" | "pan">("zoom");
  const [spotlight, setSpotlight] = useState(true);
  const [isPanning, setIsPanning] = useState(false);
  const [pageDragX, setPageDragX] = useState(0);
  const swipeStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const [cssSize, setCssSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeDoc, setActiveDoc] = useState<PdfDocProxy | null>(null);

  // Load PDF document via dynamic import (SSR/static-export safe)
  useEffect(() => {
    if (!paperId || !paperId.toLowerCase().endsWith(".pdf")) {
      setActiveDoc(null);
      setNumPages(0);
      setError(null);
      return;
    }

    let cancelled = false;
    const loadDoc = async () => {
      setLoading(true);
      setError(null);
      try {
        const cached = docCacheRef.current.get(paperId);
        if (cached) {
          if (!cancelled) {
            setActiveDoc(cached);
            setNumPages(cached.numPages);
          }
          return;
        }
        const pdfjsLib = await import("pdfjs-dist");
        pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const loadingTask = pdfjsLib.getDocument(pdfUrl(paperId));
        const pdf = (await loadingTask.promise) as unknown as PdfDocProxy;
        docCacheRef.current.set(paperId, pdf);
        if (!cancelled) {
          setActiveDoc(pdf);
          setNumPages(pdf.numPages);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load PDF.");
          setActiveDoc(null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadDoc();
    return () => {
      cancelled = true;
    };
  }, [paperId]);

  // Auto Fit-Width when a new document loads
  useEffect(() => {
    if (!activeDoc || !paperId || !scrollRef.current) return;
    if (autoFitPaperRef.current === paperId) return;
    autoFitPaperRef.current = paperId;

    let cancelled = false;
    const fit = async () => {
      try {
        const safePage = Math.max(1, Math.min(pageNo, activeDoc.numPages));
        const page = await activeDoc.getPage(safePage);
        if (cancelled || !scrollRef.current) return;
        const baseVp = page.getViewport({ scale: 1.0 });
        const avail = Math.max(300, scrollRef.current.clientWidth - 40);
        const fitted = Math.max(0.6, Math.min(2.2, Number((avail / baseVp.width).toFixed(2))));
        setScale(fitted);
      } catch {
        // Keep current scale
      }
    };
    void fit();
    return () => {
      cancelled = true;
    };
  }, [activeDoc, paperId, pageNo]);

  // Non-passive wheel listener for smooth zoom inside PDF viewport without scrolling outer page
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (wheelMode === "zoom" || e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
        setScale((prev) => Math.max(0.5, Math.min(3.5, Number((prev * factor).toFixed(2)))));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [wheelMode]);

  // Render current page on HiDPI canvas
  useEffect(() => {
    if (!activeDoc || !canvasRef.current) return;
    const safePage = Math.max(1, Math.min(pageNo, activeDoc.numPages));
    let cancelled = false;
    let renderTask: { promise: Promise<void>; cancel?: () => void } | null = null;

    const renderPage = async () => {
      try {
        const page = await activeDoc.getPage(safePage);
        if (cancelled || !canvasRef.current) return;
        const viewport = page.getViewport({ scale });
        const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        const canvas = canvasRef.current;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        setCssSize({ w: viewport.width, h: viewport.height });

        renderTask = page.render({
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        await renderTask.promise;

        if (!cancelled && activeBoxRef.current) {
          activeBoxRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes("cancelled")) setError(msg);
        }
      }
    };

    void renderPage();
    return () => {
      cancelled = true;
      renderTask?.cancel?.();
    };
  }, [activeDoc, pageNo, scale]);

  const handleFitWidth = async () => {
    if (!activeDoc || !scrollRef.current) return;
    const safePage = Math.max(1, Math.min(pageNo, activeDoc.numPages));
    const page = await activeDoc.getPage(safePage);
    const vp = page.getViewport({ scale: 1.0 });
    const avail = Math.max(300, scrollRef.current.clientWidth - 40);
    setScale(Math.max(0.6, Math.min(2.2, Number((avail / vp.width).toFixed(2)))));
  };

  const toRect = (bbox: number[]) => {
    const [x0, y0, x1, y1] = bbox;
    return {
      left: Math.min(x0, x1) * scale,
      top: Math.min(y0, y1) * scale,
      width: Math.abs(x1 - x0) * scale,
      height: Math.abs(y1 - y0) * scale,
    };
  };

  if (!paperId) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center text-zinc-500">
        <FileText className="mb-2 h-8 w-8 text-zinc-600" />
        <p className="text-sm font-medium text-zinc-300">No document selected</p>
        <p className="mt-1 max-w-xs text-xs text-zinc-500">
          Click a paper in the Library or any citation pill in chat to inspect the exact page and bounding-box highlight.
        </p>
      </div>
    );
  }

  const primaryBoxes: number[][] =
    activeBboxes && activeBboxes.length > 0
      ? activeBboxes.filter((b) => Array.isArray(b) && b.length === 4)
      : Array.isArray(activeBbox) && activeBbox.length === 4
      ? [activeBbox]
      : [];
  const hasValidActive = primaryBoxes.length > 0;
  const activeRects =
    subBboxesNorm && subBboxesNorm.length > 0 && cssSize.w > 0 && cssSize.h > 0
      ? subBboxesNorm
          .filter((b) => Array.isArray(b) && b.length === 4)
          .map(([x0, y0, x1, y1]) => ({
            left: Math.min(x0, x1) * cssSize.w,
            top: Math.min(y0, y1) * cssSize.h,
            width: Math.abs(x1 - x0) * cssSize.w,
            height: Math.abs(y1 - y0) * cssSize.h,
          }))
      : primaryBoxes.map((b) => toRect(b));
  const matchesHovered =
    Boolean(hoveredCitation) &&
    Boolean(paperId) &&
    hoveredCitation?.paperId.toLowerCase() === paperId?.toLowerCase() &&
    hoveredCitation?.page === pageNo;
  const samePageOthers = pageHits.filter(
    (h) =>
      h.paper_id === paperId &&
      h.page_no === pageNo &&
      Array.isArray(h.bbox) &&
      h.bbox.length === 4 &&
      (!hasValidActive || !primaryBoxes.some((pb) => pb.join(",") === h.bbox.join(",")))
  );

  return (
    <div data-pdf-pane-anchor="true" className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-black/25 px-3 py-2">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-zinc-100">{paperId}</div>
          <div className="flex items-center gap-1.5 text-[10px] text-zinc-400">
            <span className={activeRects.length > 0 ? "text-cyan-300" : "text-zinc-500"}>
              {activeRects.length > 0 ? "Spotlight Highlight Active" : "Page View"}
            </span>
            {typeof matchScore === "number" && matchScore > 0 && (
              <span
                className="rounded-full bg-cyan-400/15 px-1.5 py-0.5 font-mono text-[9px] text-cyan-200 ring-1 ring-cyan-300/30"
                title={matchedText || undefined}
              >
                Exact Match · {Math.round(matchScore * 100)}%
              </span>
            )}
            {activeSection && <span className="truncate">· {activeSection}</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <button
            onClick={() => onPageChange(Math.max(1, pageNo - 1))}
            disabled={pageNo <= 1}
            className="rounded-md bg-white/5 p-1 text-zinc-300 hover:bg-white/10 disabled:opacity-30"
            title="Previous page"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
          <span className="px-1.5 font-mono text-[11px] text-zinc-300">
            {pageNo} / {numPages || "—"}
          </span>
          <button
            onClick={() => onPageChange(Math.min(numPages || pageNo, pageNo + 1))}
            disabled={numPages > 0 && pageNo >= numPages}
            className="rounded-md bg-white/5 p-1 text-zinc-300 hover:bg-white/10 disabled:opacity-30"
            title="Next page"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>

          <span className="mx-1 h-4 w-px bg-white/10" />

          <button
            onClick={() => setScale((s) => Math.max(0.5, Number((s - 0.15).toFixed(2))))}
            className="rounded-md bg-white/5 p-1 text-zinc-300 hover:bg-white/10"
            title="Zoom out"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span className="w-10 text-center font-mono text-[11px] text-zinc-300">
            {Math.round(scale * 100)}%
          </span>
          <button
            onClick={() => setScale((s) => Math.min(3.5, Number((s + 0.15).toFixed(2))))}
            className="rounded-md bg-white/5 p-1 text-zinc-300 hover:bg-white/10"
            title="Zoom in"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={() => void handleFitWidth()}
            className="inline-flex items-center gap-1 rounded-md bg-white/5 px-1.5 py-1 text-[10px] font-medium text-zinc-300 hover:bg-white/10"
            title="Fit width"
          >
            <Maximize2 className="h-3 w-3" />
            Fit
          </button>
          <button
            onClick={() => setSpotlight((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[10px] font-medium ring-1 transition ${
              spotlight
                ? "bg-cyan-400/15 text-cyan-200 ring-cyan-300/35"
                : "bg-white/5 text-zinc-400 ring-white/10 hover:text-zinc-200"
            }`}
            title="Toggle Spotlight cutout vignette"
          >
            <Focus className="h-3 w-3" />
            Spotlight
          </button>
          <button
            onClick={() => setWheelMode((m) => (m === "zoom" ? "pan" : "zoom"))}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[10px] font-medium ring-1 transition ${
              wheelMode === "zoom"
                ? "bg-cyan-500/15 text-cyan-200 ring-cyan-400/30"
                : "bg-white/5 text-zinc-300 ring-white/10"
            }`}
            title="Toggle mouse wheel behavior"
          >
            {wheelMode === "zoom" ? <Search className="h-3 w-3" /> : <Hand className="h-3 w-3" />}
            {wheelMode === "zoom" ? "Wheel: Zoom" : "Wheel: Pan"}
          </button>
          {onClose && (
            <button
              onClick={onClose}
              className="ml-1 rounded-md p-1 text-zinc-400 hover:bg-white/10 hover:text-white"
              title="Close inspector"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Canvas Container with wheel zoom + click-drag pan */}
      <div
        ref={scrollRef}
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest("button")) return;
          const el = scrollRef.current;
          if (!el) return;
          swipeStartRef.current = { x: e.clientX, y: e.clientY, time: e.timeStamp };
          panDragRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop,
          };
          setIsPanning(true);
        }}
        onPointerMove={(e) => {
          const drag = panDragRef.current;
          const el = scrollRef.current;
          if (!drag || !el) return;
          const dx = e.clientX - drag.startX;
          const dy = e.clientY - drag.startY;
          // Horizontal liquid-drag page turn when predominantly horizontal & un-scrolled
          if (numPages > 1 && Math.abs(dx) > Math.abs(dy) * 1.4 && el.scrollWidth <= el.clientWidth + 8) {
            setPageDragX(Math.max(-140, Math.min(140, dx * 0.45)));
          } else {
            el.scrollLeft = drag.scrollLeft - dx;
            el.scrollTop = drag.scrollTop - dy;
          }
        }}
        onPointerUp={(e) => {
          const sw = swipeStartRef.current;
          if (sw && numPages > 1) {
            const dx = e.clientX - sw.x;
            const dy = e.clientY - sw.y;
            const dt = Math.max(16, e.timeStamp - sw.time);
            const speed = Math.abs(dx) / dt;
            if (Math.abs(dx) > Math.abs(dy) * 1.5 && (Math.abs(dx) > 90 || (speed > 0.55 && Math.abs(dx) > 36))) {
              if (dx < 0 && pageNo < numPages) onPageChange(pageNo + 1);
              else if (dx > 0 && pageNo > 1) onPageChange(pageNo - 1);
            }
          }
          swipeStartRef.current = null;
          setPageDragX(0);
          panDragRef.current = null;
          setIsPanning(false);
        }}
        onPointerLeave={() => {
          swipeStartRef.current = null;
          setPageDragX(0);
          panDragRef.current = null;
          setIsPanning(false);
        }}
        className={`relative flex-1 select-none overflow-auto bg-[#07090e] p-4 ${
          isPanning ? "cursor-grabbing" : "cursor-grab"
        }`}
      >
        {loading && <div className="mb-3 text-center text-xs text-cyan-300">Loading PDF...</div>}
        {error && (
          <div className="rounded-lg border border-rose-400/30 bg-rose-500/10 p-3 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="mx-auto flex w-fit justify-center">
          <div
            className="relative shadow-2xl ring-1 ring-white/10 transition-transform duration-200 ease-out"
            style={{
              width: cssSize.w || undefined,
              height: cssSize.h || undefined,
              transform: pageDragX ? `translate3d(${pageDragX}px, 0, 0) skewY(${(-pageDragX * 0.018).toFixed(2)}deg)` : undefined,
            }}
          >
            <canvas ref={canvasRef} className="block rounded-sm bg-white" />

            {/* Secondary amber outlines for other hits on same page */}
            {samePageOthers.map((hit) => {
              const r = toRect(hit.bbox);
              return (
                <button
                  key={hit.cid}
                  type="button"
                  onClick={() => onFocusHit(hit)}
                  style={{ left: r.left, top: r.top, width: r.width, height: r.height }}
                  className="absolute rounded-[2px] border border-amber-400/70 bg-amber-400/10 transition hover:bg-amber-400/25"
                  title={hit.section || "Focus hit"}
                />
              );
            })}

            {/* Spotlight Cutout Vignette SVG Mask */}
            {spotlight && activeRects.length > 0 && cssSize.w > 0 && cssSize.h > 0 && (
              <svg
                className="pointer-events-none absolute inset-0 h-full w-full"
                viewBox={`0 0 ${cssSize.w} ${cssSize.h}`}
              >
                <defs>
                  <mask id={`lg-spotlight-${pageNo}`}>
                    <rect x="0" y="0" width={cssSize.w} height={cssSize.h} fill="white" />
                    {activeRects.map((rect, idx) => (
                      <rect
                        key={idx}
                        x={Math.max(0, rect.left - 3)}
                        y={Math.max(0, rect.top - 2)}
                        width={rect.width + 6}
                        height={rect.height + 4}
                        rx="4"
                        fill="black"
                      />
                    ))}
                  </mask>
                </defs>
                <rect
                  x="0"
                  y="0"
                  width={cssSize.w}
                  height={cssSize.h}
                  fill="rgba(5, 6, 9, 0.56)"
                  mask={`url(#lg-spotlight-${pageNo})`}
                />
              </svg>
            )}

            {/* Primary glowing specular focus bounding box(es) + reticle ticks */}
            {activeRects.map((rect, idx) => (
              <div
                key={`active-bb-${idx}`}
                ref={idx === 0 ? activeBoxRef : undefined}
                data-pdf-tether-target={idx === 0 && matchesHovered ? "active" : undefined}
                style={{
                  left: rect.left - 2,
                  top: rect.top - 1,
                  width: rect.width + 4,
                  height: rect.height + 2,
                }}
                className="pointer-events-none absolute rounded-[4px] border border-cyan-300/90 bg-cyan-300/[0.06] shadow-[0_0_22px_rgba(103,232,249,0.38)]"
              >
                <span className="absolute -left-[2px] -top-[2px] h-2 w-2 border-l-2 border-t-2 border-white/90" />
                <span className="absolute -right-[2px] -top-[2px] h-2 w-2 border-r-2 border-t-2 border-white/90" />
                <span className="absolute -bottom-[2px] -left-[2px] h-2 w-2 border-b-2 border-l-2 border-white/90" />
                <span className="absolute -bottom-[2px] -right-[2px] h-2 w-2 border-b-2 border-r-2 border-white/90" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
