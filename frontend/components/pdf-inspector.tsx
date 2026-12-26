"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Hand,
  Maximize2,
  Minimize2,
  Scan,
  Sparkles,
  Type,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { pdfUrl } from "@/lib/api";
import { soundFX } from "@/lib/sound";
import type { ActivePdfTarget } from "@/lib/ui-types";

export interface PdfInspectorProps {
  target: ActivePdfTarget | null;
  openTabs?: ActivePdfTarget[];
  sparkLandedId: number;
  expanded: boolean;
  onToggleExpand: () => void;
  onSelectTab?: (paperId: string) => void;
  onCloseTab?: (paperId: string) => void;
  onAskFromSelection?: (formattedQuote: string) => void;
  onPageChange: (page: number) => void;
  onTargetReady?: (triggerId: number) => void;
  onClose: () => void;
  hideHeader?: boolean;
}

interface NormRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface RenderTaskLike {
  promise: Promise<void>;
  cancel: () => void;
}

interface PdfTextSpanItem {
  str: string;
  left: number;
  top: number;
  fontSize: number;
  width: number;
}

interface PdfPageLike {
  getViewport: (opts: { scale: number }) => { width: number; height: number; transform: number[] };
  getTextContent: () => Promise<{
    items: Array<{ str?: string; transform?: number[]; width?: number; height?: number }>;
  }>;
  render: (opts: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }) => RenderTaskLike;
}

interface PdfDocLike {
  numPages: number;
  getPage: (n: number) => Promise<PdfPageLike>;
  destroy?: () => Promise<void>;
}

const DEFAULT_FIT_ZOOM = 1.0;

function computeFitZoom(wrapW: number, wrapH: number, ptW: number, ptH: number): number {
  if (wrapW > 40 && wrapH > 40 && ptW > 0 && ptH > 0) {
    return +Math.min((wrapW - 20) / ptW, (wrapH - 20) / ptH).toFixed(4);
  }
  return DEFAULT_FIT_ZOOM;
}

function mergeContiguousRects(rects: NormRect[]): NormRect[] {
  if (rects.length <= 1) return rects;
  const sorted = [...rects].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const merged: NormRect[] = [{ ...sorted[0] }];

  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    const vGap = cur.y0 - prev.y1;
    const hOverlap = Math.min(prev.x1, cur.x1) - Math.max(prev.x0, cur.x0);
    if (vGap <= 0.014 && hOverlap > -0.04) {
      prev.x0 = Math.min(prev.x0, cur.x0);
      prev.y0 = Math.min(prev.y0, cur.y0);
      prev.x1 = Math.max(prev.x1, cur.x1);
      prev.y1 = Math.max(prev.y1, cur.y1);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

const MAX_CACHED_PDF_DOCS = 6;
const pdfDocCache = new Map<string, PdfDocLike>();

function getCachedPdfDoc(key: string): PdfDocLike | undefined {
  const hit = pdfDocCache.get(key);
  if (!hit) return undefined;
  // Refresh LRU order
  pdfDocCache.delete(key);
  pdfDocCache.set(key, hit);
  return hit;
}

function setCachedPdfDoc(key: string, doc: PdfDocLike): void {
  if (pdfDocCache.has(key)) pdfDocCache.delete(key);
  pdfDocCache.set(key, doc);
  while (pdfDocCache.size > MAX_CACHED_PDF_DOCS) {
    const oldestKey = pdfDocCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = pdfDocCache.get(oldestKey);
    pdfDocCache.delete(oldestKey);
    evicted?.destroy?.().catch(() => {});
  }
}

export function PdfInspector({
  target,
  openTabs = [],
  sparkLandedId,
  expanded,
  onToggleExpand,
  onSelectTab,
  onCloseTab,
  onAskFromSelection,
  onPageChange,
  onTargetReady,
  onClose,
  hideHeader = false,
}: PdfInspectorProps) {
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const pageWrapRef = useRef<HTMLDivElement | null>(null);
  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const underCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<PdfDocLike | null>(null);
  const loadingTaskRef = useRef<{ destroy?: () => Promise<void> } | null>(null);

  const topTaskRef = useRef<RenderTaskLike | null>(null);
  const underTaskRef = useRef<RenderTaskLike | null>(null);
  const topSeqRef = useRef(0);
  const underSeqRef = useRef(0);

  // Cursor-anchored zoom state (keeps exact PDF coordinate glued under mouse cursor)
  const zoomAnchorRef = useRef<{
    fracX: number;
    fracY: number;
    clientX: number;
    clientY: number;
  } | null>(null);

  const [numPages, setNumPages] = useState(0);
  const [zoom, setZoom] = useState(DEFAULT_FIT_ZOOM);
  const [debouncedZoom, setDebouncedZoom] = useState(DEFAULT_FIT_ZOOM);
  const [renderedZoom, setRenderedZoom] = useState(DEFAULT_FIT_ZOOM);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [spotlightPhase, setSpotlightPhase] = useState<"idle" | "in" | "out">("idle");
  const [spotlightPinned, setSpotlightPinned] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  const [textItems, setTextItems] = useState<PdfTextSpanItem[]>([]);
  const [pdfSel, setPdfSel] = useState<{ text: string; x: number; y: number } | null>(null);
  const readyFiredRef = useRef(0);
  const textSelectActive = selectMode || altHeld;

  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(true);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltHeld(false);
    };
    const onBlur = () => setAltHeld(false);
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const [pageDims, setPageDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [renderedPageKey, setRenderedPageKey] = useState<string>("");
  const [pagePtSize, setPagePtSize] = useState<{ w: number; h: number }>({ w: 612, h: 792 });

  const dragRef = useRef<{
    active: boolean;
    axis: "undecided" | "turn" | "pan";
    startX: number;
    startY: number;
    scrollTopStart: number;
    scrollLeftStart: number;
    startTime: number;
    previewedPage: number | null;
  }>({
    active: false,
    axis: "undecided",
    startX: 0,
    startY: 0,
    scrollTopStart: 0,
    scrollLeftStart: 0,
    startTime: 0,
    previewedPage: null,
  });

  const [curlProgress, setCurlProgress] = useState(0);
  const [animatingTurn, setAnimatingTurn] = useState(false);
  const [snapInstant, setSnapInstant] = useState(false);

  const paperId = target?.paperId ?? null;
  const pdfUrlOverride = target?.pdfUrlOverride;
  const page = target?.page ?? 1;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  // Observe outer non-scrolling container via offsetWidth/offsetHeight so scrollbars never alter fitZoom
  useEffect(() => {
    const aside = asideRef.current;
    const el = scrollWrapRef.current;
    if (!aside || !el) return;
    const update = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      setViewportSize((prev) =>
        Math.abs(prev.w - w) <= 2 && Math.abs(prev.h - h) <= 2 ? prev : { w, h }
      );
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(aside);
    return () => ro.disconnect();
  }, [paperId]);

  const fitZoom = useMemo(
    () => computeFitZoom(viewportSize.w, viewportSize.h, pagePtSize.w, pagePtSize.h),
    [viewportSize.w, viewportSize.h, pagePtSize.w, pagePtSize.h]
  );
  const maxZoom = Math.max(3.0, fitZoom * 3);
  const prevFitZoomRef = useRef(fitZoom);

  // Only snap zoom to fitZoom when below the new floor or when user was genuinely at 100% fit
  useEffect(() => {
    const prevFit = prevFitZoomRef.current;
    const curZoom = zoomRef.current;
    if (curZoom < fitZoom - 0.005) {
      setZoom(fitZoom);
    } else if (Math.abs(curZoom - prevFit) < 0.025 && Math.abs(curZoom - fitZoom) > 0.001) {
      setZoom(fitZoom);
    }
    prevFitZoomRef.current = fitZoom;
  }, [fitZoom, expanded]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedZoom(zoom), 130);
    return () => clearTimeout(t);
  }, [zoom]);

  const renderPageToCanvas = useCallback(
    async (
      doc: PdfDocLike,
      pageNo: number,
      canvas: HTMLCanvasElement,
      scale: number,
      slot: "top" | "under"
    ): Promise<{ w: number; h: number; ptW: number; ptH: number } | null> => {
      const taskRef = slot === "top" ? topTaskRef : underTaskRef;
      const seqRef = slot === "top" ? topSeqRef : underSeqRef;
      const mySeq = ++seqRef.current;

      if (taskRef.current) {
        try {
          taskRef.current.cancel();
          await taskRef.current.promise.catch(() => {});
        } catch {
          /* ignore */
        }
        taskRef.current = null;
      }
      if (mySeq !== seqRef.current) return null;

      const safe = Math.max(1, Math.min(doc.numPages, pageNo));
      const pdfPage = await doc.getPage(safe);
      if (mySeq !== seqRef.current) return null;

      const ptVp = pdfPage.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssVp = pdfPage.getViewport({ scale });
      const hiVp = pdfPage.getViewport({ scale: scale * dpr });

      canvas.width = Math.floor(hiVp.width);
      canvas.height = Math.floor(hiVp.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;

      const task = pdfPage.render({ canvasContext: ctx, viewport: hiVp });
      taskRef.current = task;
      try {
        await task.promise;
      } catch (err) {
        const msg = String(err ?? "");
        if (msg.includes("RenderingCancelled") || msg.includes("same canvas")) {
          return null;
        }
        throw err;
      } finally {
        if (taskRef.current === task) taskRef.current = null;
      }

      if (mySeq !== seqRef.current) return null;
      return {
        w: Math.floor(cssVp.width),
        h: Math.floor(cssVp.height),
        ptW: ptVp.width,
        ptH: ptVp.height,
      };
    },
    []
  );

  // Cursor-Anchored Mouse Wheel Zoom (floor locked to dynamic fitZoom)
  useEffect(() => {
    const el = scrollWrapRef.current;
    if (!el || !paperId) return;
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey) return;
      e.preventDefault();
      const pageEl = pageWrapRef.current;
      if (pageEl) {
        const pr = pageEl.getBoundingClientRect();
        if (pr.width > 10 && pr.height > 10) {
          zoomAnchorRef.current = {
            fracX: Math.max(0, Math.min(1, (e.clientX - pr.left) / pr.width)),
            fracY: Math.max(0, Math.min(1, (e.clientY - pr.top) / pr.height)),
            clientX: e.clientX,
            clientY: e.clientY,
          };
        }
      }
      const mag = Math.abs(e.deltaY);
      const rawStep = mag >= 50 ? 0.055 : Math.max(0.015, mag * 0.00075);
      const delta = e.deltaY < 0 ? rawStep : -rawStep;
      setZoom((z) => Math.max(fitZoom, Math.min(maxZoom, +(z + delta).toFixed(3))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [paperId, fitZoom, maxZoom]);

  const liveScale = renderedZoom > 0 ? zoom / renderedZoom : 1;
  const displayW = pageDims.w ? Math.round(pageDims.w * liveScale) : undefined;
  const displayH = pageDims.h ? Math.round(pageDims.h * liveScale) : undefined;

  // Apply scroll correction synchronously right after zoom changes so the point under the cursor stays pinned!
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const wrap = scrollWrapRef.current;
    const pageEl = pageWrapRef.current;
    if (!anchor || !wrap || !pageEl) return;
    zoomAnchorRef.current = null;

    const pr = pageEl.getBoundingClientRect();
    if (pr.width < 10 || pr.height < 10) return;

    const targetX = pr.left + anchor.fracX * pr.width;
    const targetY = pr.top + anchor.fracY * pr.height;
    const dx = targetX - anchor.clientX;
    const dy = targetY - anchor.clientY;
    wrap.scrollLeft += dx;
    wrap.scrollTop += dy;
  }, [zoom, displayW, displayH]);

  // Load PDF document (with module-level LRU cache for instant tab switching)
  useEffect(() => {
    if (!paperId) {
      if (loadingTaskRef.current) {
        loadingTaskRef.current.destroy?.().catch(() => {});
        loadingTaskRef.current = null;
      }
      setPageDims({ w: 0, h: 0 });
      setRenderedPageKey("");
      pdfDocRef.current = null;
      setNumPages(0);
      return;
    }

    const resolvedUrl = pdfUrlOverride ?? pdfUrl(paperId);
    const cached = getCachedPdfDoc(resolvedUrl);
    if (cached) {
      let cancelled = false;
      setError(null);
      setLoadingDoc(false);
      pdfDocRef.current = cached;
      setNumPages(cached.numPages);
      cached
        .getPage(Math.max(1, Math.min(cached.numPages, page)))
        .then((p) => {
          if (cancelled) return;
          const ptVp = p.getViewport({ scale: 1 });
          const nextPt = { w: ptVp.width, h: ptVp.height };
          setPagePtSize((prev) =>
            Math.abs(prev.w - nextPt.w) > 0.5 || Math.abs(prev.h - nextPt.h) > 0.5 ? nextPt : prev
          );
          const wrap = scrollWrapRef.current;
          const nextFit = computeFitZoom(
            wrap?.offsetWidth ?? 0,
            wrap?.offsetHeight ?? 0,
            nextPt.w,
            nextPt.h
          );
          prevFitZoomRef.current = nextFit;
          setZoom(nextFit);
          setDebouncedZoom(nextFit);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }

    setPageDims({ w: 0, h: 0 });
    setRenderedPageKey("");

    let cancelled = false;
    setLoadingDoc(true);
    setError(null);

    if (loadingTaskRef.current) {
      loadingTaskRef.current.destroy?.().catch(() => {});
      loadingTaskRef.current = null;
    }

    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const loadingTask = pdfjs.getDocument(resolvedUrl);
        loadingTaskRef.current = loadingTask as unknown as { destroy?: () => Promise<void> };
        const doc = (await loadingTask.promise) as unknown as PdfDocLike;
        if (cancelled) {
          doc.destroy?.().catch(() => {});
          return;
        }
        setCachedPdfDoc(resolvedUrl, doc);
        const firstPage = await doc.getPage(1);
        if (cancelled) return;
        const ptVp = firstPage.getViewport({ scale: 1 });
        const nextPt = { w: ptVp.width, h: ptVp.height };
        setPagePtSize((prev) =>
          Math.abs(prev.w - nextPt.w) > 0.5 || Math.abs(prev.h - nextPt.h) > 0.5 ? nextPt : prev
        );
        const wrap = scrollWrapRef.current;
        const wrapW = wrap?.offsetWidth ?? 0;
        const wrapH = wrap?.offsetHeight ?? 0;
        const nextFit = computeFitZoom(wrapW, wrapH, nextPt.w, nextPt.h);
        prevFitZoomRef.current = nextFit;
        setZoom(nextFit);
        setDebouncedZoom(nextFit);
        setViewportSize((prev) =>
          prev.w === wrapW && prev.h === wrapH ? prev : { w: wrapW, h: wrapH }
        );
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
      if (loadingTaskRef.current) {
        loadingTaskRef.current.destroy?.().catch(() => {});
        loadingTaskRef.current = null;
      }
    };
  }, [paperId, pdfUrlOverride]);

  // Keep the active PDF tab scrolled into view
  useEffect(() => {
    if (!paperId || !tabStripRef.current) return;
    const activeEl = tabStripRef.current.querySelector<HTMLElement>('[data-active-pdf-tab="true"]');
    activeEl?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [paperId, openTabs.length]);

  // Crisp HiDPI render whenever page or debouncedZoom settles
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || numPages === 0) return;

    let cancelled = false;
    (async () => {
      try {
        const dims = await renderPageToCanvas(doc, page, canvas, debouncedZoom, "top");
        if (cancelled || !dims) return;
        setError(null);
        setPageDims({ w: dims.w, h: dims.h });
        setPagePtSize((prev) =>
          Math.abs(prev.w - dims.ptW) > 0.5 || Math.abs(prev.h - dims.ptH) > 0.5
            ? { w: dims.ptW, h: dims.ptH }
            : prev
        );
        setRenderedZoom(debouncedZoom);
        setRenderedPageKey(String(paperId) + ":" + String(page));

        // Extract transparent aligned text layer for Select & Ask in Chat
        try {
          const pdfjs = await import("pdfjs-dist");
          const safePage = Math.max(1, Math.min(doc.numPages, page));
          const pdfPage = await doc.getPage(safePage);
          const cssVp = pdfPage.getViewport({ scale: debouncedZoom });
          const tc = await pdfPage.getTextContent();
          if (!cancelled) {
            const nextItems: PdfTextSpanItem[] = [];
            for (const item of tc.items) {
              if (!item.str || !item.transform) continue;
              const tx = pdfjs.Util.transform(cssVp.transform, item.transform);
              const fontSize = Math.max(6, Math.hypot(tx[2], tx[3]) || (item.height ?? 10) * debouncedZoom);
              nextItems.push({
                str: item.str,
                left: tx[4],
                top: tx[5] - fontSize,
                fontSize,
                width: (item.width ?? 0) * debouncedZoom,
              });
            }
            setTextItems(nextItems);
          }
        } catch {
          if (!cancelled) setTextItems([]);
        }

        const under = underCanvasRef.current;
        if (under && page < numPages) {
          renderPageToCanvas(doc, page + 1, under, debouncedZoom, "under").catch(() => {});
        }
      } catch (err) {
        const msg = String(err ?? "");
        if (!cancelled && !msg.includes("RenderingCancelled") && !msg.includes("same canvas")) {
          setError("Could not render PDF page");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [paperId, page, debouncedZoom, numPages, renderPageToCanvas]);

  const finalizeTurn = useCallback(
    (nextPage: number) => {
      const top = canvasRef.current;
      const under = underCanvasRef.current;
      if (top && under && under.width > 0 && under.height > 0) {
        top.width = under.width;
        top.height = under.height;
        const tctx = top.getContext("2d");
        tctx?.drawImage(under, 0, 0);
      }
      setSnapInstant(true);
      setCurlProgress(0);
      onPageChange(nextPage);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setSnapInstant(false);
          setAnimatingTurn(false);
        });
      });
    },
    [onPageChange]
  );

  const triggerPageTurn = useCallback(
    (delta: -1 | 1) => {
      const doc = pdfDocRef.current;
      if (!doc || !numPages || animatingTurn) return;
      const next = Math.max(1, Math.min(numPages, page + delta));
      if (next === page) return;

      setAnimatingTurn(true);
      soundFX.playPageTurn();
      const under = underCanvasRef.current;
      const startFlip = () => {
        setCurlProgress(delta > 0 ? -1 : 1);
        setTimeout(() => finalizeTurn(next), 270);
      };
      if (under) {
        renderPageToCanvas(doc, next, under, debouncedZoom, "under").then(startFlip).catch(startFlip);
      } else {
        startFlip();
      }
    },
    [numPages, page, debouncedZoom, animatingTurn, renderPageToCanvas, finalizeTurn]
  );

  // Keyboard ArrowLeft / ArrowRight turn pages when not typing in an input/textarea
  useEffect(() => {
    if (!paperId || numPages <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const active = document.activeElement as HTMLElement | null;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      if (e.key === "ArrowRight") triggerPageTurn(1);
      else triggerPageTurn(-1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paperId, numPages, triggerPageTurn]);

  const fitWidth = useCallback(() => {
    setZoom(fitZoom);
  }, [fitZoom]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || animatingTurn || textSelectActive) return;
    const wrap = scrollWrapRef.current;
    dragRef.current = {
      active: true,
      axis: "undecided",
      startX: e.clientX,
      startY: e.clientY,
      scrollTopStart: wrap?.scrollTop ?? 0,
      scrollLeftStart: wrap?.scrollLeft ?? 0,
      startTime: performance.now(),
      previewedPage: null,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;

    if (d.axis === "undecided" && Math.hypot(dx, dy) > 8) {
      const wrap = scrollWrapRef.current;
      const overflows = wrap
        ? wrap.scrollWidth > wrap.clientWidth + 2 || wrap.scrollHeight > wrap.clientHeight + 2
        : false;
      const isZoomedIn = zoom > fitZoom + 0.02;
      if (!isZoomedIn && Math.abs(dx) > Math.abs(dy) * 1.15 && numPages > 1) {
        d.axis = "turn";
      } else if (isZoomedIn && overflows) {
        d.axis = "pan";
      } else {
        d.axis = Math.abs(dx) > Math.abs(dy) * 1.15 && numPages > 1 ? "turn" : "pan";
      }
    }

    if (d.axis === "pan") {
      const wrap = scrollWrapRef.current;
      if (wrap) {
        wrap.scrollTop = d.scrollTopStart - dy;
        wrap.scrollLeft = d.scrollLeftStart - dx;
      }
      return;
    }

    if (d.axis === "turn") {
      const wantPage = dx < 0 ? page + 1 : page - 1;
      const valid = wantPage >= 1 && wantPage <= numPages;
      if (valid && d.previewedPage !== wantPage && pdfDocRef.current && underCanvasRef.current) {
        d.previewedPage = wantPage;
        renderPageToCanvas(pdfDocRef.current, wantPage, underCanvasRef.current, debouncedZoom, "under").catch(
          () => {}
        );
      }
      const span = Math.max(220, pageDims.w * 0.65);
      const norm = valid
        ? Math.max(-1, Math.min(1, dx / span))
        : Math.max(-0.14, Math.min(0.14, dx / (span * 2.6)));
      setCurlProgress(norm);
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    d.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (d.axis !== "turn") return;

    const dx = e.clientX - d.startX;
    const dt = Math.max(16, performance.now() - d.startTime);
    const vel = Math.abs(dx) / dt;

    if ((dx < -55 || (dx < -25 && vel > 0.45)) && page < numPages) {
      setAnimatingTurn(true);
      soundFX.playPageTurn();
      setCurlProgress(-1);
      setTimeout(() => finalizeTurn(page + 1), 230);
    } else if ((dx > 55 || (dx > 25 && vel > 0.45)) && page > 1) {
      setAnimatingTurn(true);
      soundFX.playPageTurn();
      setCurlProgress(1);
      setTimeout(() => finalizeTurn(page - 1), 230);
    } else {
      setCurlProgress(0);
    }
  };

  const onHighlightedPage =
    target?.highlightPage === undefined || target.highlightPage === page;

  const spotlightRects = useMemo(() => {
    if (!onHighlightedPage) return [];
    const normalizeBox = (b: number[]): NormRect | null => {
      if (!b || b.length !== 4) return null;
      let [x0, y0, x1, y1] = b;
      const maxVal = Math.max(Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1));
      if (maxVal > 1.05) {
        x0 /= pagePtSize.w;
        x1 /= pagePtSize.w;
        y0 /= pagePtSize.h;
        y1 /= pagePtSize.h;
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

    const raw: NormRect[] = [];
    if (target?.subBboxesNorm && target.subBboxesNorm.length > 0) {
      for (const b of target.subBboxesNorm) {
        const r = normalizeBox(b);
        if (r) raw.push(r);
      }
    }
    if (raw.length === 0 && target?.bbox) {
      const r = normalizeBox(target.bbox);
      if (r) raw.push(r);
    }
    return mergeContiguousRects(raw);
  }, [onHighlightedPage, target?.subBboxesNorm, target?.bbox, pagePtSize.w, pagePtSize.h]);

  const hasBbox = spotlightRects.length > 0 && pageDims.w > 0;
  const needsSparkLand = Boolean(target?.spotlightTriggerId);
  const bboxVisible =
    hasBbox && (!needsSparkLand || sparkLandedId === target?.spotlightTriggerId);

  // Signal parent once target page is loaded, located, and scrolled into view
  useEffect(() => {
    const triggerId = target?.spotlightTriggerId;
    if (!triggerId || readyFiredRef.current === triggerId) return;
    if (renderedPageKey !== String(paperId) + ":" + String(page)) return;
    if (pageDims.w <= 0) return;
    if (target?.locateDone === false) return;
    const wrap = scrollWrapRef.current;
    if (!wrap || wrap.clientWidth <= 220) return;

    readyFiredRef.current = triggerId;

    if (spotlightRects.length > 0 && pageDims.h > 0) {
      const first = spotlightRects[0];
      const targetY = first.y0 * pageDims.h - wrap.clientHeight * 0.32;
      wrap.scrollTo({ top: Math.max(0, targetY), behavior: "auto" });
    }

    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        onTargetReady?.(triggerId);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [
    target?.spotlightTriggerId,
    target?.locateDone,
    renderedPageKey,
    paperId,
    page,
    pageDims.w,
    pageDims.h,
    spotlightRects,
    onTargetReady,
  ]);

  // Two-speed spotlight: smooth fade-in (500ms) -> hold (1400ms) -> gradual fade-out (1600ms)
  useEffect(() => {
    if (
      !bboxVisible ||
      !target?.spotlightTriggerId ||
      sparkLandedId !== target.spotlightTriggerId
    ) {
      setSpotlightPhase("idle");
      return;
    }
    setSpotlightPhase("idle");
    let fadeOutTimer: ReturnType<typeof setTimeout> | undefined;
    const raf = requestAnimationFrame(() => {
      setSpotlightPhase("in");
      fadeOutTimer = setTimeout(() => setSpotlightPhase("out"), 1400);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (fadeOutTimer) clearTimeout(fadeOutTimer);
    };
  }, [bboxVisible, sparkLandedId, target?.spotlightTriggerId]);

  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (!wrap || !spotlightRects.length || !pageDims.h) return;
    const first = spotlightRects[0];
    const targetY = first.y0 * pageDims.h - wrap.clientHeight * 0.32;
    wrap.scrollTo({ top: Math.max(0, targetY), behavior: "smooth" });
  }, [paperId, page, spotlightRects, pageDims.h]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleExpand();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded, onToggleExpand]);

  const showScrim = hasBbox && (spotlightPhase === "in" || spotlightPinned);
  const scrimTransition =
    spotlightPhase === "out" && !spotlightPinned
      ? "transition-opacity duration-[1600ms] ease-in-out"
      : "transition-opacity duration-500 ease-out";
  const absCurl = Math.abs(curlProgress);
  const peelingForward = curlProgress < 0;
  const rotateYDeg = curlProgress * 124;
  const skewYDeg = curlProgress * 3.8;

  return (
    <aside
      ref={asideRef}
      data-pdf-pane-anchor="true"
      className="flex h-full w-full flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-xl"
    >
      {/* Opened PDF Tabs Strip */}
      {openTabs.length > 0 && (
        <div
          ref={tabStripRef}
          className="no-scrollbar flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 pt-1"
        >
          {openTabs.map((tab) => {
            const isActive = paperId?.toLowerCase() === tab.paperId.toLowerCase();
            const shortName = tab.paperId.replace(/\.pdf$/i, "");
            return (
              <div
                key={tab.paperId}
                data-active-pdf-tab={isActive ? "true" : undefined}
                onClick={() => onSelectTab?.(tab.paperId)}
                className={`group flex max-w-[155px] shrink-0 cursor-pointer items-center gap-1.5 rounded-t-md border-b-2 px-2.5 py-1.5 font-mono text-[11px] transition-colors ${
                  isActive
                    ? "border-[#949cfe] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-surface)]/60 hover:text-[var(--text-secondary)]"
                }`}
                title={`${tab.paperId} · Page ${tab.page}`}
              >
                <span className="truncate">{shortName}</span>
                <span className="shrink-0 text-[10px] opacity-70">p.{tab.page}</span>
                {onCloseTab && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.paperId);
                    }}
                    className="ml-0.5 rounded p-0.5 opacity-60 hover:bg-white/10 hover:opacity-100"
                    title="Close tab"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
          <span className="truncate font-mono text-xs text-[var(--text-primary)]">
            {paperId ? paperId.replace(/\.pdf$/i, "") : "PDF Reader"}
          </span>
          {onHighlightedPage && target?.matchScore !== undefined && target.matchScore > 0 && (
            <span className="hidden shrink-0 items-center gap-1 rounded-full border border-blue-500/35 bg-blue-500/12 px-2 py-0.5 font-mono text-xs text-blue-200 xl:inline-flex">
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
                className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30"
                title="Previous page (← key)"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="min-w-[46px] text-center font-mono text-xs text-[var(--text-secondary)]">
                {page} / {numPages}
              </span>
              <button
                type="button"
                onClick={() => triggerPageTurn(1)}
                disabled={page >= numPages || animatingTurn}
                className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30"
                title="Next page (→ key)"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>

              <div className="mx-1 h-3.5 w-px bg-[var(--border-subtle)]" />

              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(fitZoom, +(z - 0.1).toFixed(3)))}
                className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Zoom out (min 100%)"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={fitWidth}
                className="cursor-pointer rounded-md px-1.5 py-0.5 font-mono text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Fit page (100%)"
              >
                {Math.round((zoom / fitZoom) * 100)}%
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(maxZoom, +(z + 0.1).toFixed(3)))}
                className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Zoom in (Mouse Wheel at cursor)"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={fitWidth}
                className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Fit page"
              >
                <Scan className="h-3.5 w-3.5" />
              </button>

              <div className="mx-0.5 h-3.5 w-px bg-[var(--border-subtle)]" />

              <button
                type="button"
                onClick={() => {
                  setSelectMode((s) => !s);
                  setPdfSel(null);
                }}
                className={`cursor-pointer rounded-md p-1 transition-colors ${
                  textSelectActive
                    ? "bg-[#4949fe]/25 text-[#cedffc]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                }`}
                title={textSelectActive ? "Text Select mode (switch to Hand/Pan)" : "Hand mode (switch to Text Select, or hold Alt)"}
              >
                {textSelectActive ? <Type className="h-3.5 w-3.5" /> : <Hand className="h-3.5 w-3.5" />}
              </button>

              {hasBbox && (
                <button
                  type="button"
                  onClick={() => setSpotlightPinned((s) => !s)}
                  className={`ml-1 inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs transition-colors ${
                    spotlightPinned
                      ? "border-blue-400/50 bg-blue-500/15 text-blue-200"
                      : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                  title={spotlightPinned ? "Unpin dark spotlight" : "Pin dark spotlight"}
                >
                  {spotlightPinned ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                  Spotlight
                </button>
              )}
            </>
          )}

          {!hideHeader && (
            <>
              <button
                type="button"
                onClick={onToggleExpand}
                className="ml-1 cursor-pointer rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title={expanded ? "Restore split pane (Esc)" : "Expand PDF in same window"}
              >
                {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </button>

              <button
                type="button"
                onClick={onClose}
                className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                title="Close PDF pane"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* PDF Text Selection Floating Pill */}
      {pdfSel && (
        <div
          style={{ left: pdfSel.x, top: pdfSel.y }}
          onMouseDown={(e) => e.preventDefault()}
          className="fixed z-[85] flex -translate-x-1/2 -translate-y-full items-center gap-1 rounded-full border border-[#949cfe]/45 bg-[#0b0a1b]/95 px-2 py-1 font-mono text-[11px] text-[#f1f0ff] shadow-[0_8px_24px_rgba(5,4,16,0.65)] backdrop-blur-xl"
        >
          {onAskFromSelection && (
            <button
              type="button"
              onClick={() => {
                onAskFromSelection(`Regarding [${paperId}, Page ${page}]: "${pdfSel.text}"\n\n`);
                window.getSelection()?.removeAllRanges();
                setPdfSel(null);
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 hover:bg-white/10"
            >
              <Sparkles className="h-3 w-3 text-[#949cfe]" />
              Ask in chat
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(pdfSel.text).catch(() => {});
              window.getSelection()?.removeAllRanges();
              setPdfSel(null);
            }}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[var(--text-secondary)] hover:bg-white/10 hover:text-white"
          >
            <Copy className="h-3 w-3" />
            Copy
          </button>
        </div>
      )}

      {/* PDF Stage */}
      <div
        ref={scrollWrapRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => {
          onPointerUp(e);
          if (!textSelectActive) {
            if (pdfSel) setPdfSel(null);
            return;
          }
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed) {
            setPdfSel(null);
            return;
          }
          const txt = sel.toString().trim();
          if (txt.length < 4) {
            setPdfSel(null);
            return;
          }
          const rect = sel.getRangeAt(0).getBoundingClientRect();
          setPdfSel({
            text: txt,
            x: Math.max(90, Math.min(window.innerWidth - 90, rect.left + rect.width * 0.5)),
            y: Math.max(40, rect.top - 10),
          });
        }}
        onPointerCancel={onPointerUp}
        onScroll={() => {
          if (pdfSel) setPdfSel(null);
        }}
        className={`pdf-turn-stage relative flex flex-1 overflow-auto bg-[var(--bg-subtle)] p-2.5 ${
          textSelectActive ? "cursor-text select-text" : "cursor-grab select-none active:cursor-grabbing"
        }`}
      >
        {!paperId ? (
          <div className="m-auto max-w-xs text-center">
            <FileText className="mx-auto mb-3 h-8 w-8 text-[var(--text-muted)] opacity-50" />
            <p className="text-xs font-medium text-[var(--text-secondary)]">
              Click any citation pill, source chip, or paper in the rail
            </p>
            <p className="mt-1 font-mono text-xs text-[var(--text-muted)]">
              Wheel to zoom at cursor · ← / → keys to turn page
            </p>
          </div>
        ) : error ? (
          <div className="m-auto rounded-xl border border-[#949cfe]/35 bg-[#4949fe]/12 px-4 py-3 text-xs text-[#cedffc]">
            {error}
          </div>
        ) : (
          <div
            ref={pageWrapRef}
            style={{
              width: displayW,
              height: displayH,
            }}
            className="relative mx-auto shrink-0"
          >
            {(loadingDoc || pageDims.w === 0) && (
              <div className="mx-auto flex aspect-[210/297] h-[min(78vh,820px)] max-w-full flex-col items-center justify-center gap-3 rounded-lg border border-white/10 bg-white/[0.06] px-6 text-center shadow-[0_24px_60px_rgba(0,0,0,0.45)] backdrop-blur-md">
                <div className="w-full max-w-[260px] space-y-2.5 animate-pulse">
                  <div className="mx-auto h-3 w-2/3 rounded bg-white/15" />
                  <div className="h-2.5 w-full rounded bg-white/10" />
                  <div className="h-2.5 w-5/6 rounded bg-white/10" />
                  <div className="h-2.5 w-full rounded bg-white/10" />
                  <div className="h-2.5 w-3/4 rounded bg-white/10" />
                </div>
                <span className="mt-2 truncate font-mono text-xs text-[var(--text-secondary)]">
                  Loading {paperId.replace(/\.pdf$/i, "")}…
                </span>
              </div>
            )}
            <canvas
              ref={underCanvasRef}
              style={{
                width: displayW ?? "auto",
                height: displayH ?? "auto",
                opacity: !loadingDoc && pageDims.w > 0 && absCurl > 0.01 ? 1 : 0,
              }}
              className="pointer-events-none absolute inset-0 block rounded-lg bg-white shadow-xl"
            />

            <div
              style={{
                width: displayW,
                height: displayH,
                transformOrigin: peelingForward ? "left center" : "right center",
                transform: `rotateY(${rotateYDeg}deg) skewY(${skewYDeg}deg)`,
                transition:
                  dragRef.current.active || snapInstant
                    ? "none"
                    : "transform 260ms cubic-bezier(0.22, 1, 0.36, 1)",
                backfaceVisibility: "hidden",
              }}
              className={`relative overflow-hidden rounded-lg shadow-[0_24px_60px_rgba(0,0,0,0.65)] ring-1 ring-white/10 ${
                loadingDoc || pageDims.w === 0 ? "pointer-events-none absolute opacity-0" : ""
              }`}
            >
              <canvas
                ref={canvasRef}
                style={{
                  width: displayW ?? "auto",
                  height: displayH ?? "auto",
                }}
                className="block bg-white"
              />

              {absCurl > 0.015 && (
                <div
                  style={{
                    opacity: Math.min(0.85, absCurl * 1.15),
                    background: peelingForward
                      ? "linear-gradient(270deg, rgba(5,4,16,0.46) 0%, rgba(255,255,255,0.26) 11%, rgba(148,156,254,0.16) 24%, transparent 60%)"
                      : "linear-gradient(90deg, rgba(5,4,16,0.46) 0%, rgba(255,255,255,0.26) 11%, rgba(148,156,254,0.16) 24%, transparent 60%)",
                  }}
                  className="pointer-events-none absolute inset-0"
                />
              )}

              {/* 1. Two-Speed Spotlight Vignette (smooth fade-in -> gradual fade-out) */}
              {hasBbox && (
                <svg
                  className={`pointer-events-none absolute inset-0 h-full w-full ${scrimTransition} ${
                    showScrim ? "opacity-100" : "opacity-0"
                  }`}
                  viewBox={`0 0 ${pageDims.w} ${pageDims.h}`}
                >
                  <defs>
                    <mask id="pdf-spotlight-mask">
                      <rect x="0" y="0" width={pageDims.w} height={pageDims.h} fill="white" />
                      {spotlightRects.map((r, i) => {
                        const padX = 5;
                        const padTop = 4;
                        const padBot = 7;
                        const rx = Math.max(0, r.x0 * pageDims.w - padX);
                        const ry = Math.max(0, r.y0 * pageDims.h - padTop);
                        const rw = Math.max(10, (r.x1 - r.x0) * pageDims.w + padX * 2);
                        const rh = Math.max(10, (r.y1 - r.y0) * pageDims.h + padTop + padBot);
                        return (
                          <rect key={i} x={rx} y={ry} width={rw} height={rh} rx="5" fill="black" />
                        );
                      })}
                    </mask>
                  </defs>
                  <rect
                    x="0"
                    y="0"
                    width={pageDims.w}
                    height={pageDims.h}
                    fill="rgba(5, 4, 16, 0.58)"
                    mask="url(#pdf-spotlight-mask)"
                  />
                </svg>
              )}

              {/* 2. Persistent Clean NON-THERMAL Academic Paper Highlight BBox Frame (gated on spark landing) */}
              {bboxVisible && (
                <svg
                  className="pointer-events-none absolute inset-0 h-full w-full transition-opacity duration-300 ease-out"
                  viewBox={`0 0 ${pageDims.w} ${pageDims.h}`}
                >
                  {spotlightRects.map((r, i) => {
                    const padX = 4;
                    const padTop = 3;
                    const padBot = 6;
                    const rx = Math.max(0, r.x0 * pageDims.w - padX);
                    const ry = Math.max(0, r.y0 * pageDims.h - padTop);
                    const rw = Math.max(10, (r.x1 - r.x0) * pageDims.w + padX * 2);
                    const rh = Math.max(10, (r.y1 - r.y0) * pageDims.h + padTop + padBot);
                    return (
                      <rect
                        key={i}
                        x={rx}
                        y={ry}
                        width={rw}
                        height={rh}
                        rx="4"
                        fill={showScrim ? "rgba(59, 130, 246, 0.06)" : "rgba(59, 130, 246, 0.14)"}
                        stroke="rgba(37, 99, 235, 0.78)"
                        strokeWidth="1.25"
                      />
                    );
                  })}
                </svg>
              )}

              {hasBbox && spotlightRects[0] && (
                <div
                  data-pdf-spark-target="active"
                  style={{
                    left: `${spotlightRects[0].x0 * 100}%`,
                    top: `${spotlightRects[0].y0 * 100}%`,
                    width: `${(spotlightRects[0].x1 - spotlightRects[0].x0) * 100}%`,
                    height: `${(spotlightRects[0].y1 - spotlightRects[0].y0) * 100}%`,
                  }}
                  className="pointer-events-none absolute"
                />
              )}

              {/* Aligned Transparent PDF Text Selection Layer */}
              {textItems.length > 0 && (
                <div
                  className={`absolute inset-0 overflow-hidden ${
                    textSelectActive
                      ? "pointer-events-auto cursor-text select-text"
                      : "pointer-events-none select-none"
                  }`}
                >
                  {textItems.map((it, idx) => (
                    <span
                      key={idx}
                      style={{
                        position: "absolute",
                        left: it.left * liveScale,
                        top: it.top * liveScale,
                        fontSize: it.fontSize * liveScale,
                        width: it.width > 0 ? it.width * liveScale : undefined,
                        lineHeight: 1,
                        whiteSpace: "pre",
                        color: "transparent",
                      }}
                    >
                      {it.str}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {paperId && numPages > 0 && (
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] px-3 py-1.5 font-mono text-xs text-[var(--text-muted)]">
          <span>Wheel to zoom at cursor · Drag to pan · ← / → keys to turn page</span>
          {onHighlightedPage && target?.matchedText && (
            <span className="max-w-[240px] truncate text-[var(--text-secondary)]">
              “{target.matchedText}”
            </span>
          )}
        </div>
      )}
    </aside>
  );
}