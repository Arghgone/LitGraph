"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns2,
  Copy,
  Eye,
  EyeOff,
  FileText,
  Hand,
  Maximize2,
  Minimize2,
  Network,
  Scan,
  Search,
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
  availablePapers?: string[];
  paperTitleMap?: Record<string, string>;
  sparkLandedId: number;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenPaper?: (paperId: string, page?: number) => void;
  onSelectTab?: (paperId: string) => void;
  onCloseTab?: (paperId: string) => void;
  onAskFromSelection?: (formattedQuote: string) => void;
  onPageChange: (page: number) => void;
  onTargetReady?: (triggerId: number) => void;
  onClose: () => void;
  onSwitchToGraph?: () => void;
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
    return +Math.min((wrapW - 12) / ptW, (wrapH - 12) / ptH).toFixed(4);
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

const MAX_CACHED_PDF_DOCS = 8;
const pdfDocCache = new Map<string, PdfDocLike>();
const inflightPdfDocs = new Map<string, Promise<PdfDocLike>>();

function isPdfDocAlive(doc: PdfDocLike | null | undefined): doc is PdfDocLike {
  if (!doc) return false;
  const raw = doc as unknown as { destroyed?: boolean; _transport?: unknown };
  if (raw.destroyed) return false;
  if ("_transport" in raw && !raw._transport) return false;
  return true;
}

function isTransportError(err: unknown): boolean {
  const msg = String(err ?? "");
  return (
    msg.includes("sendWithPromise") ||
    msg.includes("destroyed") ||
    msg.includes("Transport")
  );
}

function getCachedPdfDoc(key: string): PdfDocLike | undefined {
  const hit = pdfDocCache.get(key);
  if (!hit) return undefined;
  if (!isPdfDocAlive(hit)) {
    pdfDocCache.delete(key);
    return undefined;
  }
  // Refresh LRU order
  pdfDocCache.delete(key);
  pdfDocCache.set(key, hit);
  return hit;
}

function setCachedPdfDoc(key: string, doc: PdfDocLike): void {
  if (!isPdfDocAlive(doc)) return;
  if (pdfDocCache.has(key)) pdfDocCache.delete(key);
  pdfDocCache.set(key, doc);
  while (pdfDocCache.size > MAX_CACHED_PDF_DOCS) {
    const oldestKey = pdfDocCache.keys().next().value;
    if (!oldestKey) break;
    // Drop from cache without calling destroy() on a proxy that an active render task may still hold
    pdfDocCache.delete(oldestKey);
  }
}

async function loadPdfDocument(
  pdfjs: { getDocument: (opts: Record<string, unknown>) => { promise: Promise<unknown> } },
  url: string
): Promise<PdfDocLike> {
  const cached = getCachedPdfDoc(url);
  if (cached) return cached;

  const existing = inflightPdfDocs.get(url);
  if (existing) return existing;

  const promise = (async () => {
    const res = await fetch(url, { cache: "force-cache" });
    if (!res.ok) throw new Error(`PDF fetch failed (${res.status})`);
    const buf = await res.arrayBuffer();
    const task = pdfjs.getDocument({
      data: new Uint8Array(buf),
      verbosity: 0,
      disableAutoFetch: false,
      disableStream: true,
    });
    const doc = (await task.promise) as unknown as PdfDocLike;
    if (!isPdfDocAlive(doc)) {
      throw new Error("PDF transport closed");
    }
    setCachedPdfDoc(url, doc);
    return doc;
  })().finally(() => {
    inflightPdfDocs.delete(url);
  });

  inflightPdfDocs.set(url, promise);
  return promise;
}

let workerWarmed = false;
export async function warmupPdfWorker(): Promise<void> {
  if (workerWarmed || typeof window === "undefined") return;
  workerWarmed = true;
  try {
    const pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  } catch {
    /* ignore */
  }
}

export function prefetchPdfUrl(url: string): void {
  if (!url || typeof window === "undefined") return;
  if (getCachedPdfDoc(url) || inflightPdfDocs.has(url)) return;
  void (async () => {
    try {
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      await loadPdfDocument(
        pdfjs as unknown as {
          getDocument: (opts: Record<string, unknown>) => { promise: Promise<unknown> };
        },
        url
      );
    } catch {
      /* best-effort prefetch */
    }
  })();
}

export function PdfInspector({
  target,
  openTabs = [],
  availablePapers = [],
  paperTitleMap,
  sparkLandedId,
  expanded,
  onToggleExpand,
  onOpenPaper,
  onSelectTab,
  onCloseTab,
  onAskFromSelection,
  onPageChange,
  onTargetReady,
  onClose,
  onSwitchToGraph,
  hideHeader = false,
}: PdfInspectorProps) {
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const pageWrapRef = useRef<HTMLDivElement | null>(null);
  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const flipCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const flipShadowRef = useRef<HTMLDivElement | null>(null);
  const rightCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const underCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const spreadUnderRef = useRef<HTMLCanvasElement | null>(null);
  const spreadLeafFrontRef = useRef<HTMLCanvasElement | null>(null);
  const spreadLeafBackRef = useRef<HTMLCanvasElement | null>(null);
  const skipSpreadRenderKeyRef = useRef<string | null>(null);
  const flipLockRef = useRef(false);
  const renderedPageRef = useRef<number | null>(null);
  const renderedUrlRef = useRef<string>("");
  const latestTargetRef = useRef(target);
  latestTargetRef.current = target;
  const pdfDocRef = useRef<PdfDocLike | null>(null);
  const dragTurnRef = useRef<{
    active: boolean;
    dir: 0 | 1 | -1;
    startX: number;
    startTime: number;
    progress: number;
    ready: boolean;
    basePage: number;
    targetPage: number;
  }>({
    active: false,
    dir: 0,
    startX: 0,
    startTime: 0,
    progress: 0,
    ready: false,
    basePage: 1,
    targetPage: 1,
  });

  const topTaskRef = useRef<RenderTaskLike | null>(null);
  const rightTaskRef = useRef<RenderTaskLike | null>(null);
  const underTaskRef = useRef<RenderTaskLike | null>(null);
  const topSeqRef = useRef(0);
  const rightSeqRef = useRef(0);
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
  const [spotlightVisible, setSpotlightVisible] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  const [textItems, setTextItems] = useState<PdfTextSpanItem[]>([]);
  const [pdfSel, setPdfSel] = useState<{ text: string; x: number; y: number } | null>(null);
  const readyFiredRef = useRef(0);
  const textSelectActive = selectMode || altHeld;

  // In-PDF Find state (Ctrl+F)
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatches, setFindMatches] = useState<Array<{ page: number; count: number }>>([]);
  const [findIdx, setFindIdx] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const pageTextCacheRef = useRef<Map<string, Map<number, string>>>(new Map());

  // Two-Paper Side-by-Side Compare Mode (when expanded)
  const [compareMode, setCompareMode] = useState(false);
  const [comparePaperId, setComparePaperId] = useState<string | null>(null);
  const [comparePage, setComparePage] = useState(1);
  const [comparePtSize, setComparePtSize] = useState<{ w: number; h: number }>({ w: 612, h: 792 });
  const [compareNumPages, setCompareNumPages] = useState(0);
  const [activeCompareSide, setActiveCompareSide] = useState<"left" | "right">("left");
  const activeCompareSideRef = useRef<"left" | "right">("left");
  const compareNumPagesRef = useRef(0);
  compareNumPagesRef.current = compareNumPages;
  const leftComparePaneRef = useRef<HTMLDivElement | null>(null);
  const rightComparePaneRef = useRef<HTMLDivElement | null>(null);
  const leftWheelCooldownRef = useRef(0);
  const rightWheelCooldownRef = useRef(0);
  const leftWheelAccumRef = useRef(0);
  const rightWheelAccumRef = useRef(0);
  const compareDocRef = useRef<PdfDocLike | null>(null);
  const compareCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const compareTaskRef = useRef<RenderTaskLike | null>(null);
  const compareSeqRef = useRef(0);

  const focusCompareSide = useCallback((side: "left" | "right") => {
    activeCompareSideRef.current = side;
    setActiveCompareSide((prev) => (prev === side ? prev : side));
  }, []);

  const stepCompareRightPage = useCallback((delta: -1 | 1) => {
    setComparePage((p) => {
      const max = Math.max(1, compareNumPagesRef.current || 1);
      const next = Math.max(1, Math.min(max, p + delta));
      if (next !== p) soundFX.playPageTurn();
      return next;
    });
  }, []);

  // Two-sided 3D book spread page-turn overlay state
  const [spreadFlip, setSpreadFlip] = useState<{
    dir: "next" | "prev";
    oldLeft: number;
    oldRight: number | null;
    newLeft: number;
    newRight: number | null;
    phase: "ready" | "turning";
  } | null>(null);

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
    compareSide: "left" | "right";
    inCanvasBody: boolean;
    startX: number;
    startY: number;
    scrollTopStart: number;
    scrollLeftStart: number;
    startTime: number;
    previewedPage: number | null;
  }>({
    active: false,
    axis: "undecided",
    compareSide: "left",
    inCanvasBody: false,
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
  const resolvedUrl = paperId ? (pdfUrlOverride ?? pdfUrl(paperId)) : "";
  const page = target?.page ?? 1;
  const compareChoices = useMemo(() => {
    const set = new Set<string>();
    for (const t of openTabs) set.add(t.paperId);
    for (const p of availablePapers) set.add(p);
    return Array.from(set);
  }, [openTabs, availablePapers]);

  const formatPaperShortTitle = useCallback(
    (id: string, maxLen = 38) => {
      const cleanKey = id.trim().toLowerCase();
      const rawTitle = paperTitleMap?.[cleanKey]?.trim();
      const base = rawTitle || id.replace(/\.pdf$/i, "");
      return base.length > maxLen ? `${base.slice(0, maxLen - 1)}…` : base;
    },
    [paperTitleMap]
  );

  const getPaperFullTooltip = useCallback(
    (id: string) => {
      const cleanKey = id.trim().toLowerCase();
      const rawTitle = paperTitleMap?.[cleanKey]?.trim();
      return rawTitle ? `${rawTitle} · ${id}` : id;
    },
    [paperTitleMap]
  );

  const openPaperInReader = useCallback(
    (id: string, pg = 1) => {
      if (!id) return;
      if (onOpenPaper) {
        onOpenPaper(id, pg);
      } else if (onSelectTab) {
        onSelectTab(id);
      }
    },
    [onOpenPaper, onSelectTab]
  );

  const canCompare = compareChoices.length >= 1;
  const activeCompare = expanded && compareMode && canCompare && Boolean(paperId);
  const isSpreadMode = expanded && !activeCompare && numPages > 1;
  const leftPage = isSpreadMode ? (page % 2 === 1 ? page : page - 1) : page;
  const rightPage = isSpreadMode && leftPage + 1 <= numPages ? leftPage + 1 : null;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const COMPARE_HEADER_H = 36;

  const enterOrToggleCompare = useCallback(() => {
    if (!canCompare) return;
    if (activeCompare) {
      setCompareMode(false);
      return;
    }
    const leftId = paperId ?? compareChoices[0];
    const rightId =
      comparePaperId && compareChoices.includes(comparePaperId) && (compareChoices.length < 2 || comparePaperId !== leftId)
        ? comparePaperId
        : (compareChoices.find((id) => id !== leftId) ?? leftId);
    if (!paperId) {
      openPaperInReader(leftId, 1);
    }
    setComparePaperId(rightId);
    setComparePage(1);
    setCompareMode(true);
    focusCompareSide("left");
    if (!expanded) onToggleExpand();
  }, [canCompare, activeCompare, paperId, compareChoices, comparePaperId, openPaperInReader, focusCompareSide, expanded, onToggleExpand]);

  // Auto-pick default comparison paper only when unset (allow user to deliberately compare same paper)
  useEffect(() => {
    if (!activeCompare) return;
    if (!comparePaperId || !compareChoices.includes(comparePaperId)) {
      const next = compareChoices.find((id) => id !== paperId) ?? compareChoices[0] ?? null;
      if (next) {
        setComparePaperId(next);
        setComparePage(1);
      }
    }
  }, [activeCompare, comparePaperId, paperId, compareChoices]);

  // Ctrl+F / Cmd+F opens In-PDF Find only when focus or pointer hover is inside the PDF Inspector pane
  useEffect(() => {
    if (!paperId) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        const pane = asideRef.current;
        if (!pane) return;
        const focusedInside = pane.contains(document.activeElement);
        const hoveredInside = pane.matches(":hover");
        if (!focusedInside && !hoveredInside) return;
        e.preventDefault();
        setFindOpen(true);
        setTimeout(() => findInputRef.current?.focus(), 40);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paperId]);

  // Run cached full-document search when findQuery changes
  useEffect(() => {
    const q = findQuery.trim().toLowerCase();
    const doc = pdfDocRef.current;
    if (!findOpen || !q || !doc || !isPdfDocAlive(doc) || !paperId) {
      setFindMatches([]);
      setFindIdx(0);
      return;
    }
    const cacheKey = pdfUrlOverride ?? pdfUrl(paperId);
    let cancelled = false;
    (async () => {
      let pageMap = pageTextCacheRef.current.get(cacheKey);
      if (!pageMap) {
        pageMap = new Map<number, string>();
        pageTextCacheRef.current.set(cacheKey, pageMap);
      }
      const hits: Array<{ page: number; count: number }> = [];
      for (let p = 1; p <= doc.numPages; p++) {
        if (cancelled) return;
        let text = pageMap.get(p);
        if (text === undefined) {
          try {
            const pdfPage = await doc.getPage(p);
            const tc = await pdfPage.getTextContent();
            text = tc.items.map((it) => it.str || "").join(" ").toLowerCase();
            pageMap.set(p, text);
          } catch (err) {
            if (isTransportError(err)) return;
            text = "";
          }
        }
        if (text.includes(q)) {
          let count = 0;
          let pos = 0;
          while ((pos = text.indexOf(q, pos)) !== -1) {
            count++;
            pos += q.length;
          }
          hits.push({ page: p, count });
        }
      }
      if (!cancelled) {
        setFindMatches(hits);
        setFindIdx(0);
        if (hits.length > 0 && hits[0].page !== page) {
          onPageChange(hits[0].page);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [findOpen, findQuery, paperId, pdfUrlOverride, numPages]);

  const jumpToMatch = useCallback(
    (delta: -1 | 1) => {
      if (findMatches.length === 0) return;
      const next = (findIdx + delta + findMatches.length) % findMatches.length;
      setFindIdx(next);
      onPageChange(findMatches[next].page);
    },
    [findMatches, findIdx, onPageChange]
  );

  // Load & render right-side comparison paper using LRU cache
  useEffect(() => {
    if (!activeCompare || !comparePaperId) {
      compareDocRef.current = null;
      setCompareNumPages(0);
      return;
    }
    const url = pdfUrl(comparePaperId);
    const cached = getCachedPdfDoc(url);
    let cancelled = false;

    const renderSide = async (doc: PdfDocLike, pg: number) => {
      const canvas = compareCanvasRef.current;
      if (!canvas || !isPdfDocAlive(doc)) return;
      const mySeq = ++compareSeqRef.current;
      if (compareTaskRef.current) {
        try {
          compareTaskRef.current.cancel();
          await compareTaskRef.current.promise.catch(() => {});
        } catch {
          /* ignore */
        }
        compareTaskRef.current = null;
      }
      if (mySeq !== compareSeqRef.current || cancelled) return;
      try {
        const safe = Math.max(1, Math.min(doc.numPages, pg));
        const pdfPage = await doc.getPage(safe);
        if (mySeq !== compareSeqRef.current || cancelled) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssVp = pdfPage.getViewport({ scale: 1 });
        setComparePtSize((prev) =>
          Math.abs(prev.w - cssVp.width) > 0.5 || Math.abs(prev.h - cssVp.height) > 0.5
            ? { w: cssVp.width, h: cssVp.height }
            : prev
        );
        // Scale comparison PDF to the exact same visual height as the primary left PDF
        const targetH = pagePtSize.h * debouncedZoom;
        const rightScale = targetH / Math.max(1, cssVp.height);
        const hiVp = pdfPage.getViewport({ scale: rightScale * dpr });
        canvas.width = Math.floor(hiVp.width);
        canvas.height = Math.floor(hiVp.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const task = pdfPage.render({ canvasContext: ctx, viewport: hiVp });
        compareTaskRef.current = task;
        await task.promise.catch(() => {});
      } catch {
        /* ignore */
      }
    };

    if (cached) {
      compareDocRef.current = cached;
      setCompareNumPages(cached.numPages);
      renderSide(cached, comparePage);
      return () => {
        cancelled = true;
      };
    }

    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const doc = await loadPdfDocument(pdfjs, url);
        if (cancelled || !doc || !isPdfDocAlive(doc)) return;
        setCachedPdfDoc(url, doc);
        compareDocRef.current = doc;
        setCompareNumPages(doc.numPages);
        renderSide(doc, comparePage);
      } catch {
        /* ignore */
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeCompare, comparePaperId, comparePage, debouncedZoom, pagePtSize.h]);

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
  }, [paperId, expanded]);

  const fitZoom = useMemo(() => {
    if (activeCompare && viewportSize.w > 40 && viewportSize.h > 40) {
      const leftAspect = pagePtSize.w / Math.max(1, pagePtSize.h);
      const rightAspect = comparePtSize.w / Math.max(1, comparePtSize.h);
      const availW = Math.max(100, viewportSize.w - 32);
      const availH = Math.max(100, viewportSize.h - COMPARE_HEADER_H - 20);
      const maxHByWidth = availW / Math.max(0.2, leftAspect + rightAspect);
      const fitTargetH = Math.min(availH, maxHByWidth);
      return +(fitTargetH / Math.max(1, pagePtSize.h)).toFixed(4);
    }
    if (isSpreadMode && rightPage !== null && viewportSize.w > 40 && viewportSize.h > 40) {
      return +Math.min(
        (viewportSize.w - 32) / (pagePtSize.w * 2 + 8),
        (viewportSize.h - 20) / pagePtSize.h
      ).toFixed(4);
    }
    return computeFitZoom(viewportSize.w, viewportSize.h, pagePtSize.w, pagePtSize.h);
  }, [isSpreadMode, rightPage, activeCompare, viewportSize.w, viewportSize.h, pagePtSize.w, pagePtSize.h, comparePtSize.w, comparePtSize.h]);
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
      slot: "top" | "right" | "under"
    ): Promise<{ w: number; h: number; ptW: number; ptH: number } | null> => {
      const taskRef =
        slot === "top" ? topTaskRef : slot === "right" ? rightTaskRef : underTaskRef;
      const seqRef =
        slot === "top" ? topSeqRef : slot === "right" ? rightSeqRef : underSeqRef;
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

      if (!isPdfDocAlive(doc)) return null;
      const safe = Math.max(1, Math.min(doc.numPages, pageNo));
      let pdfPage: PdfPageLike;
      try {
        pdfPage = await doc.getPage(safe);
      } catch (err) {
        if (isTransportError(err)) {
          // Evict any dead cache entry silently
          for (const [k, v] of pdfDocCache.entries()) {
            if (v === doc) pdfDocCache.delete(k);
          }
          return null;
        }
        throw err;
      }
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

  // Cursor-Anchored Mouse Wheel Zoom (or independent per-pane page turn in Compare mode)
  useEffect(() => {
    const el = scrollWrapRef.current;
    if (!el || !paperId) return;
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey) return;

      if (activeCompare && !(e.ctrlKey || e.metaKey)) {
        const targetNode = e.target as Node | null;
        const inRight = Boolean(targetNode && rightComparePaneRef.current?.contains(targetNode));
        const inLeft = Boolean(targetNode && leftComparePaneRef.current?.contains(targetNode));
        const side: "left" | "right" = inRight
          ? "right"
          : inLeft
            ? "left"
            : activeCompareSideRef.current;
        focusCompareSide(side);

        // Always prevent leaking right-pane wheel gestures onto the left PDF or outer scroll
        const rawDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        if (Math.abs(rawDelta) < 0.5) return;
        e.preventDefault();
        e.stopPropagation();

        const now = performance.now();
        if (side === "right") {
          if (now < rightWheelCooldownRef.current) return;
          rightWheelAccumRef.current += rawDelta;
          if (Math.abs(rightWheelAccumRef.current) >= 28) {
            const dir: -1 | 1 = rightWheelAccumRef.current > 0 ? 1 : -1;
            rightWheelAccumRef.current = 0;
            rightWheelCooldownRef.current = now + 260;
            stepCompareRightPage(dir);
          }
        } else {
          if (now < leftWheelCooldownRef.current) return;
          leftWheelAccumRef.current += rawDelta;
          if (Math.abs(leftWheelAccumRef.current) >= 28) {
            const dir: -1 | 1 = leftWheelAccumRef.current > 0 ? 1 : -1;
            leftWheelAccumRef.current = 0;
            leftWheelCooldownRef.current = now + 260;
            const maxLeft = Math.max(1, numPages || 1);
            const nextLeft = Math.max(1, Math.min(maxLeft, page + dir));
            if (nextLeft !== page) {
              soundFX.playPageTurn();
              onPageChange(nextLeft);
            }
          }
        }
        return;
      }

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
  }, [paperId, fitZoom, maxZoom, activeCompare, focusCompareSide, stepCompareRightPage, numPages, page, onPageChange]);

  const liveScale = renderedZoom > 0 ? zoom / renderedZoom : 1;
  const displayW = pageDims.w ? Math.round(pageDims.w * liveScale) : undefined;
  const displayH = pageDims.h ? Math.round(pageDims.h * liveScale) : undefined;
  const compareDisplayW = displayH
    ? Math.round(displayH * (comparePtSize.w / Math.max(1, comparePtSize.h)))
    : displayW;
  const compareDisplayH = displayH;

  const activeMatchRects = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!findOpen || !q || textItems.length === 0) return [];
    const out: Array<{ left: number; top: number; width: number; height: number }> = [];
    for (const it of textItems) {
      if (it.str.toLowerCase().includes(q)) {
        out.push({
          left: it.left * liveScale,
          top: it.top * liveScale,
          width: Math.max(10, (it.width || it.fontSize * it.str.length * 0.5) * liveScale),
          height: Math.max(10, it.fontSize * liveScale * 1.15),
        });
      }
    }
    return out.slice(0, 60);
  }, [findOpen, findQuery, textItems, liveScale]);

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

  // Load PDF document strictly keyed on resolvedUrl (deduplicated fetch + ArrayBuffer + LRU cache)
  useEffect(() => {
    if (!resolvedUrl) {
      setPageDims({ w: 0, h: 0 });
      setRenderedPageKey("");
      renderedUrlRef.current = "";
      renderedPageRef.current = null;
      pdfDocRef.current = null;
      setNumPages(0);
      setLoadingDoc(false);
      return;
    }

    const cached = getCachedPdfDoc(resolvedUrl);
    if (cached) {
      let cancelled = false;
      setError(null);
      pdfDocRef.current = cached;
      setNumPages(cached.numPages);
      const desiredPage = Math.min(Math.max(1, latestTargetRef.current?.page ?? 1), cached.numPages);
      if (desiredPage !== (latestTargetRef.current?.page ?? 1)) {
        onPageChange(desiredPage);
      }
      if (renderedUrlRef.current !== resolvedUrl || pageDims.w === 0) {
        setLoadingDoc(true);
      }
      if (isPdfDocAlive(cached)) {
        Promise.resolve()
          .then(() => cached.getPage(desiredPage))
          .then((p) => {
            if (cancelled) return;
            const ptVp = p.getViewport({ scale: 1 });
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
            setLoadingDoc(false);
          })
          .catch((err) => {
            if (isTransportError(err)) {
              pdfDocCache.delete(resolvedUrl);
            }
            if (!cancelled) setLoadingDoc(false);
          });
      }
      return () => {
        cancelled = true;
      };
    }

    setPageDims({ w: 0, h: 0 });
    setRenderedPageKey("");
    renderedUrlRef.current = "";
    renderedPageRef.current = null;

    let cancelled = false;
    setLoadingDoc(true);
    setError(null);

    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        const doc = await loadPdfDocument(
          pdfjs as unknown as { getDocument: (opts: Record<string, unknown>) => { promise: Promise<unknown> } },
          resolvedUrl
        );
        if (cancelled) return;

        const desiredPage = Math.min(Math.max(1, latestTargetRef.current?.page ?? 1), doc.numPages);
        let targetPageObj: PdfPageLike;
        try {
          targetPageObj = await doc.getPage(desiredPage);
        } catch (err) {
          if (isTransportError(err)) {
            pdfDocCache.delete(resolvedUrl);
            return;
          }
          throw err;
        }
        if (cancelled) return;
        const ptVp = targetPageObj.getViewport({ scale: 1 });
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
        if (desiredPage !== (latestTargetRef.current?.page ?? 1)) {
          onPageChange(desiredPage);
        }
      } catch (err) {
        if (!cancelled) {
          if (isTransportError(err)) {
            pdfDocCache.delete(resolvedUrl);
          } else {
            setError(err instanceof Error ? err.message : "Failed to load PDF");
          }
          setLoadingDoc(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedUrl]);

  // Keep the active PDF tab scrolled into view
  useEffect(() => {
    if (!paperId || !tabStripRef.current) return;
    const activeEl = tabStripRef.current.querySelector<HTMLElement>('[data-active-pdf-tab="true"]');
    activeEl?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [paperId, openTabs.length]);

  // Crisp HiDPI render whenever page, spread mode, or debouncedZoom settles
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || numPages === 0) return;

    const currentUrl = pdfUrlOverride ?? (paperId ? pdfUrl(paperId) : "");
    const spreadKey = `${currentUrl}:${leftPage}:${rightPage ?? "blank"}:${debouncedZoom}`;
    // Skip redundant double-paint if a flipCanvas or spreadFlip turn already blitted the exact target canvases
    if (
      isSpreadMode &&
      skipSpreadRenderKeyRef.current === spreadKey &&
      canvas.width > 0
    ) {
      skipSpreadRenderKeyRef.current = null;
      return;
    }
    if (
      !isSpreadMode &&
      renderedPageRef.current === leftPage &&
      renderedUrlRef.current === currentUrl &&
      renderedZoom === debouncedZoom &&
      canvas.width > 0
    ) {
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const dims = await renderPageToCanvas(doc, leftPage, canvas, debouncedZoom, "top");
        if (cancelled || !dims) return;
        renderedPageRef.current = leftPage;
        renderedUrlRef.current = currentUrl;
        setError(null);
        setLoadingDoc(false);
        setPageDims({ w: dims.w, h: dims.h });
        if (latestTargetRef.current?.bbox || latestTargetRef.current?.subBboxesNorm?.length) {
          requestAnimationFrame(() => setSpotlightVisible(true));
        }
        setPagePtSize((prev) =>
          Math.abs(prev.w - dims.ptW) > 0.5 || Math.abs(prev.h - dims.ptH) > 0.5
            ? { w: dims.ptW, h: dims.ptH }
            : prev
        );
        setRenderedZoom(debouncedZoom);
        setRenderedPageKey(String(paperId) + ":" + String(leftPage));

        if (isSpreadMode && rightPage !== null && rightCanvasRef.current) {
          await renderPageToCanvas(doc, rightPage, rightCanvasRef.current, debouncedZoom, "right").catch(() => {});
          if (cancelled) return;
        }

        // Extract transparent aligned text layer for Select & Ask in Chat (active page)
        if (isPdfDocAlive(doc)) {
          try {
            const pdfjs = await import("pdfjs-dist");
            const safePage = Math.max(1, Math.min(doc.numPages, leftPage));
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
          } catch (err) {
            if (isTransportError(err)) {
              for (const [k, v] of pdfDocCache.entries()) {
                if (v === doc) pdfDocCache.delete(k);
              }
            }
            if (!cancelled) setTextItems([]);
          }
        }

        const under = underCanvasRef.current;
        const preloadPage = isSpreadMode ? leftPage + 2 : leftPage + 1;
        if (under && preloadPage <= numPages && !isSpreadMode) {
          renderPageToCanvas(doc, preloadPage, under, debouncedZoom, "under").catch(() => {});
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
  }, [paperId, leftPage, rightPage, isSpreadMode, debouncedZoom, numPages, renderPageToCanvas]);

  const finalizeTurn = useCallback(
    (nextPage: number) => {
      if (!isSpreadMode) {
        const top = canvasRef.current;
        const under = underCanvasRef.current;
        if (top && under && under.width > 0 && under.height > 0) {
          top.width = under.width;
          top.height = under.height;
          const tctx = top.getContext("2d");
          tctx?.drawImage(under, 0, 0);
        }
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
    [onPageChange, isSpreadMode]
  );

  const triggerPageTurn = useCallback(
    async (delta: -1 | 1) => {
      const doc = pdfDocRef.current;
      if (!doc || !numPages || animatingTurn || flipLockRef.current) return;
      const step = isSpreadMode ? delta * 2 : delta;
      const basePage = isSpreadMode ? leftPage : page;
      const next = Math.max(1, Math.min(numPages, basePage + step));
      if (next === basePage) return;

      // Dedicated zero-flash flipCanvas turn for collapsed single-page mode
      if (!isSpreadMode && isPdfDocAlive(doc)) {
        const baseCanvas = canvasRef.current;
        const flipCanvas = flipCanvasRef.current;
        const flipShadow = flipShadowRef.current;
        if (!baseCanvas || !flipCanvas || baseCanvas.width === 0) {
          onPageChange(next);
          return;
        }
        flipLockRef.current = true;
        setAnimatingTurn(true);
        soundFX.playPageTurn();
        const currentUrl = pdfUrlOverride ?? (paperId ? pdfUrl(paperId) : "");

        const syncFlipSize = () => {
          flipCanvas.width = baseCanvas.width;
          flipCanvas.height = baseCanvas.height;
          flipCanvas.style.width = baseCanvas.style.width;
          flipCanvas.style.height = baseCanvas.style.height;
        };

        try {
          if (delta > 0) {
            // Forward turn (cur -> next): copy cur to flipCanvas, render next behind it, peel flipCanvas left
            syncFlipSize();
            const fctx = flipCanvas.getContext("2d");
            fctx?.clearRect(0, 0, flipCanvas.width, flipCanvas.height);
            fctx?.drawImage(baseCanvas, 0, 0);
            flipCanvas.style.transformOrigin = "left center";
            flipCanvas.style.transform = "rotateY(0deg)";
            flipCanvas.style.opacity = "1";
            flipCanvas.style.visibility = "visible";

            await renderPageToCanvas(doc, next, baseCanvas, debouncedZoom, "top").catch(() => null);
            renderedPageRef.current = next;
            renderedUrlRef.current = currentUrl;

            const anim = flipCanvas.animate(
              [
                { transform: "rotateY(0deg)", opacity: 1, filter: "brightness(1)" },
                { transform: "rotateY(-62deg)", opacity: 1, filter: "brightness(0.84)", offset: 0.55 },
                { transform: "rotateY(-92deg)", opacity: 0.92, filter: "brightness(0.72)", offset: 0.82 },
                { transform: "rotateY(-108deg)", opacity: 0.18, filter: "brightness(0.62)" },
              ],
              { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            const shadowAnim = flipShadow?.animate(
              [
                { opacity: 0 },
                { opacity: 0.55, offset: 0.5 },
                { opacity: 0 },
              ],
              { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            await anim.finished.catch(() => {});
            flipCanvas.style.visibility = "hidden";
            if (flipShadow) flipShadow.style.opacity = "0";
            anim.cancel();
            shadowAnim?.cancel();
            onPageChange(next);
          } else {
            // Backward turn (cur -> prev): render prev to hidden flipCanvas, swing it left-to-right onto baseCanvas
            flipCanvas.style.visibility = "hidden";
            syncFlipSize();
            await renderPageToCanvas(doc, next, flipCanvas, debouncedZoom, "under").catch(() => null);
            flipCanvas.style.transformOrigin = "left center";
            flipCanvas.style.transform = "rotateY(-108deg)";
            flipCanvas.style.opacity = "0.2";
            flipCanvas.style.visibility = "visible";

            const anim = flipCanvas.animate(
              [
                { transform: "rotateY(-108deg)", opacity: 0.2, filter: "brightness(0.62)" },
                { transform: "rotateY(-92deg)", opacity: 0.92, filter: "brightness(0.72)", offset: 0.18 },
                { transform: "rotateY(-52deg)", opacity: 1, filter: "brightness(0.86)", offset: 0.52 },
                { transform: "rotateY(0deg)", opacity: 1, filter: "brightness(1)" },
              ],
              { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            const shadowAnim = flipShadow?.animate(
              [
                { opacity: 0 },
                { opacity: 0.55, offset: 0.5 },
                { opacity: 0 },
              ],
              { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            await anim.finished.catch(() => {});

            const bctx = baseCanvas.getContext("2d");
            if (bctx && flipCanvas.width > 0 && flipCanvas.height > 0) {
              baseCanvas.width = flipCanvas.width;
              baseCanvas.height = flipCanvas.height;
              bctx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
              bctx.drawImage(flipCanvas, 0, 0);
            }
            renderedPageRef.current = next;
            renderedUrlRef.current = currentUrl;
            flipCanvas.style.visibility = "hidden";
            if (flipShadow) flipShadow.style.opacity = "0";
            anim.cancel();
            shadowAnim?.cancel();
            onPageChange(next);
          }
        } finally {
          flipCanvas.style.visibility = "hidden";
          if (flipShadow) flipShadow.style.opacity = "0";
          flipLockRef.current = false;
          setAnimatingTurn(false);
        }
        return;
      }

      // True 2-sided 3D book spread turn with pre-rendered targets and zero-snap handoff
      if (isSpreadMode && isPdfDocAlive(doc)) {
        const oldLeft = leftPage;
        const oldRight = rightPage;
        const newLeft = next % 2 === 1 ? next : next - 1;
        const newRight = newLeft + 1 <= numPages ? newLeft + 1 : null;
        if (newLeft === oldLeft) return;

        const dir: "next" | "prev" = delta > 0 ? "next" : "prev";
        const currentUrl = pdfUrlOverride ?? (paperId ? pdfUrl(paperId) : "");
        const leftCanvas = canvasRef.current;
        const rightCanvas = rightCanvasRef.current;
        const underCanvas = spreadUnderRef.current;
        const frontCanvas = spreadLeafFrontRef.current;
        const backCanvas = spreadLeafBackRef.current;
        if (!leftCanvas || !underCanvas || !frontCanvas || !backCanvas || leftCanvas.width === 0) {
          onPageChange(newLeft);
          return;
        }

        flipLockRef.current = true;
        setAnimatingTurn(true);
        soundFX.playPageTurn();

        const paintBlankSheet = (c: HTMLCanvasElement, refW: number, refH: number) => {
          c.width = refW;
          c.height = refH;
          const ctx = c.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, refW, refH);
          }
        };

        const copyCanvas = (src: HTMLCanvasElement | null, dst: HTMLCanvasElement, refW: number, refH: number) => {
          if (src && src.width > 0 && src.height > 0) {
            dst.width = src.width;
            dst.height = src.height;
            const dctx = dst.getContext("2d");
            dctx?.clearRect(0, 0, dst.width, dst.height);
            dctx?.drawImage(src, 0, 0);
          } else {
            paintBlankSheet(dst, refW, refH);
          }
        };

        const refW = leftCanvas.width;
        const refH = leftCanvas.height;

        try {
          if (dir === "next") {
            // Forward: Static Left = oldLeft | Static Right (under) = newRight
            // Leaf (right side, origin left center, 0 -> -180deg): Front = oldRight | Back = newLeft
            copyCanvas(rightCanvas, frontCanvas, refW, refH);
            await Promise.all([
              renderPageToCanvas(doc, newLeft, backCanvas, debouncedZoom, "under").catch(() => null),
              newRight !== null
                ? renderPageToCanvas(doc, newRight, underCanvas, debouncedZoom, "right").catch(() => null)
                : Promise.resolve().then(() => paintBlankSheet(underCanvas, refW, refH)),
            ]);
          } else {
            // Backward: Static Left (under) = newLeft | Static Right = oldRight
            // Leaf (left side, origin right center, 0 -> +180deg): Front = oldLeft | Back = newRight
            copyCanvas(leftCanvas, frontCanvas, refW, refH);
            await Promise.all([
              renderPageToCanvas(doc, newLeft, underCanvas, debouncedZoom, "under").catch(() => null),
              newRight !== null
                ? renderPageToCanvas(doc, newRight, backCanvas, debouncedZoom, "right").catch(() => null)
                : Promise.resolve().then(() => paintBlankSheet(backCanvas, refW, refH)),
            ]);
          }

          setSpreadFlip({ dir, oldLeft, oldRight, newLeft, newRight, phase: "ready" });
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          );
          setSpreadFlip({ dir, oldLeft, oldRight, newLeft, newRight, phase: "turning" });
          await new Promise<void>((resolve) => setTimeout(resolve, 370));

          // Zero-snap handoff: blit pre-rendered target pages directly onto the real static canvases
          if (dir === "next") {
            copyCanvas(backCanvas, leftCanvas, refW, refH);
            if (rightCanvas && newRight !== null) {
              copyCanvas(underCanvas, rightCanvas, refW, refH);
            }
          } else {
            copyCanvas(underCanvas, leftCanvas, refW, refH);
            if (rightCanvas && newRight !== null) {
              copyCanvas(backCanvas, rightCanvas, refW, refH);
            }
          }
          renderedPageRef.current = newLeft;
          renderedUrlRef.current = currentUrl;
          skipSpreadRenderKeyRef.current = `${currentUrl}:${newLeft}:${newRight ?? "blank"}:${debouncedZoom}`;
          onPageChange(newLeft);
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          );
        } finally {
          setSpreadFlip(null);
          flipLockRef.current = false;
          setAnimatingTurn(false);
        }
        return;
      }

      setAnimatingTurn(true);
      soundFX.playPageTurn();
      const under = underCanvasRef.current;
      const revealPage = next;
      const startFlip = () => {
        setCurlProgress(delta > 0 ? -1 : 1);
        setTimeout(() => finalizeTurn(next), 270);
      };
      if (under && isPdfDocAlive(doc)) {
        renderPageToCanvas(doc, revealPage, under, debouncedZoom, "under").then(startFlip).catch(startFlip);
      } else {
        startFlip();
      }
    },
    [numPages, page, leftPage, isSpreadMode, debouncedZoom, animatingTurn, paperId, pdfUrlOverride, onPageChange, renderPageToCanvas, finalizeTurn]
  );

  // Keyboard ArrowLeft / ArrowRight / PageUp / PageDown turn the active page (per-pane in Compare mode)
  useEffect(() => {
    if (!paperId || (numPages <= 1 && (!activeCompare || compareNumPages <= 1))) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        e.key !== "ArrowLeft" &&
        e.key !== "ArrowRight" &&
        e.key !== "PageUp" &&
        e.key !== "PageDown"
      ) {
        return;
      }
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
      const delta: -1 | 1 = e.key === "ArrowRight" || e.key === "PageDown" ? 1 : -1;
      if (activeCompare) {
        if (activeCompareSideRef.current === "right") {
          stepCompareRightPage(delta);
        } else {
          triggerPageTurn(delta);
        }
        return;
      }
      triggerPageTurn(delta);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paperId, numPages, activeCompare, compareNumPages, stepCompareRightPage, triggerPageTurn]);

  const fitWidth = useCallback(() => {
    setZoom(fitZoom);
  }, [fitZoom]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || animatingTurn || flipLockRef.current || textSelectActive) return;
    const targetEl = e.target as HTMLElement | null;
    // Never capture clicks meant for interactive header dropdowns or stepper buttons
    if (
      targetEl?.closest("select, option, button, input, textarea, [data-compare-header='true']")
    ) {
      return;
    }
    const targetNode = e.target as Node | null;
    const inRight = Boolean(activeCompare && targetNode && rightComparePaneRef.current?.contains(targetNode));
    const inLeft = Boolean(activeCompare && targetNode && leftComparePaneRef.current?.contains(targetNode));
    const side: "left" | "right" = inRight
      ? "right"
      : inLeft
        ? "left"
        : activeCompareSideRef.current;
    if (activeCompare) focusCompareSide(side);

    const wrap = scrollWrapRef.current;
    dragRef.current = {
      active: true,
      axis: "undecided",
      compareSide: side,
      inCanvasBody: inRight || inLeft,
      startX: e.clientX,
      startY: e.clientY,
      scrollTopStart: wrap?.scrollTop ?? 0,
      scrollLeftStart: wrap?.scrollLeft ?? 0,
      startTime: performance.now(),
      previewedPage: null,
    };
    dragTurnRef.current = {
      active: true,
      dir: 0,
      startX: e.clientX,
      startTime: performance.now(),
      progress: 0,
      ready: false,
      basePage: page,
      targetPage: page,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const atFitZoom = zoom <= fitZoom * 1.03;

    if (d.axis === "undecided" && Math.hypot(dx, dy) > 8) {
      const wrap = scrollWrapRef.current;
      const overflows = wrap
        ? wrap.scrollWidth > wrap.clientWidth + 2 || wrap.scrollHeight > wrap.clientHeight + 2
        : false;
      const canTurnThisSide = activeCompare
        ? d.compareSide === "right"
          ? compareNumPages > 1
          : numPages > 1
        : numPages > 1;
      if (atFitZoom && !textSelectActive && Math.abs(dx) > Math.abs(dy) * 1.1 && canTurnThisSide) {
        d.axis = "turn";
      } else if (!atFitZoom && overflows) {
        d.axis = "pan";
      } else {
        d.axis = Math.abs(dx) > Math.abs(dy) * 1.15 && canTurnThisSide ? "turn" : "pan";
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
      // In Compare mode, keep drag turns isolated to their own pane without curling the left PDF
      if (activeCompare) {
        return;
      }
      // Interactive flipCanvas drag-turn in collapsed single-page mode
      if (!isSpreadMode && !expanded && atFitZoom) {
        const dt = dragTurnRef.current;
        const baseCanvas = canvasRef.current;
        const flipCanvas = flipCanvasRef.current;
        const flipShadow = flipShadowRef.current;
        const doc = pdfDocRef.current;
        if (!baseCanvas || !flipCanvas || !doc || !isPdfDocAlive(doc) || baseCanvas.width === 0) return;

        if (dt.dir === 0 && Math.abs(dx) > 10) {
          const dir: 1 | -1 = dx < 0 ? 1 : -1;
          const targetPage = dir === 1 ? page + 1 : page - 1;
          if (targetPage < 1 || targetPage > numPages) return;
          dt.dir = dir;
          dt.basePage = page;
          dt.targetPage = targetPage;
          dt.ready = false;

          flipCanvas.width = baseCanvas.width;
          flipCanvas.height = baseCanvas.height;
          flipCanvas.style.width = baseCanvas.style.width;
          flipCanvas.style.height = baseCanvas.style.height;
          flipCanvas.style.transformOrigin = "left center";

          if (dir === 1) {
            const fctx = flipCanvas.getContext("2d");
            fctx?.clearRect(0, 0, flipCanvas.width, flipCanvas.height);
            fctx?.drawImage(baseCanvas, 0, 0);
            flipCanvas.style.transform = "rotateY(0deg)";
            flipCanvas.style.opacity = "1";
            flipCanvas.style.visibility = "visible";
            dt.ready = true;
            // Render incoming next page behind flipCanvas
            renderPageToCanvas(doc, targetPage, baseCanvas, debouncedZoom, "top").catch(() => {});
          } else {
            flipCanvas.style.visibility = "hidden";
            renderPageToCanvas(doc, targetPage, flipCanvas, debouncedZoom, "under")
              .then(() => {
                if (!dragTurnRef.current.active || dragTurnRef.current.dir !== -1) return;
                dragTurnRef.current.ready = true;
                flipCanvas.style.visibility = "visible";
              })
              .catch(() => {});
          }
        }

        if (dt.dir !== 0) {
          const span = Math.max(180, (displayW || pageDims.w || 320) * 0.72);
          const p = Math.max(0, Math.min(1, Math.abs(dx) / span));
          dt.progress = p;
          if (dt.ready) {
            const deg = dt.dir === 1 ? -108 * p : -108 * (1 - p);
            const absDeg = Math.abs(deg);
            const opacity = absDeg > 92 ? Math.max(0.18, 1 - (absDeg - 92) / 16) : 1;
            const brightness = 1 - (absDeg / 108) * 0.36;
            flipCanvas.style.transform = `rotateY(${deg}deg)`;
            flipCanvas.style.opacity = String(opacity);
            flipCanvas.style.filter = `brightness(${brightness})`;
            flipCanvas.style.visibility = "visible";
          }
          if (flipShadow) {
            flipShadow.style.opacity = String(Math.sin(p * Math.PI) * 0.55);
          }
        }
        return;
      }

      // Expanded 2-page spread drag preview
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
    const dt = dragTurnRef.current;
    if (!d.active) return;
    d.active = false;
    dt.active = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const elapsed = Math.max(16, performance.now() - d.startTime);
    const vel = Math.abs(dx) / elapsed;

    // In Compare mode, handle isolated per-pane edge-clicks and horizontal drag/swipe turns
    if (activeCompare) {
      if (d.axis === "undecided" && d.inCanvasBody && Math.hypot(dx, dy) < 8 && elapsed < 350) {
        const paneEl =
          d.compareSide === "right" ? rightComparePaneRef.current : leftComparePaneRef.current;
        if (paneEl) {
          const r = paneEl.getBoundingClientRect();
          const frac = (e.clientX - r.left) / Math.max(1, r.width);
          if (frac <= 0.28) {
            if (d.compareSide === "right") stepCompareRightPage(-1);
            else triggerPageTurn(-1);
          } else if (frac >= 0.72) {
            if (d.compareSide === "right") stepCompareRightPage(1);
            else triggerPageTurn(1);
          }
        }
        return;
      }
      if (d.axis !== "turn") return;
      if (dx < -45 || (dx < -22 && vel > 0.4)) {
        if (d.compareSide === "right") stepCompareRightPage(1);
        else triggerPageTurn(1);
      } else if (dx > 45 || (dx > 22 && vel > 0.4)) {
        if (d.compareSide === "right") stepCompareRightPage(-1);
        else triggerPageTurn(-1);
      }
      return;
    }

    if (d.axis !== "turn") return;

    // Complete or spring back interactive single-page flipCanvas drag-turn
    if (!isSpreadMode && !expanded && dt.dir !== 0) {
      const baseCanvas = canvasRef.current;
      const flipCanvas = flipCanvasRef.current;
      const flipShadow = flipShadowRef.current;
      const doc = pdfDocRef.current;
      const currentUrl = pdfUrlOverride ?? (paperId ? pdfUrl(paperId) : "");
      const shouldCommit = dt.progress >= 0.16 || (Math.abs(dx) > 24 && vel > 0.42);
      const dir = dt.dir;
      const targetPage = dt.targetPage;
      const basePage = dt.basePage;
      const startDeg = dir === 1 ? -108 * dt.progress : -108 * (1 - dt.progress);
      dt.dir = 0;

      if (!baseCanvas || !flipCanvas) return;
      flipLockRef.current = true;
      setAnimatingTurn(true);

      const finish = async () => {
        try {
          if (shouldCommit) {
            soundFX.playPageTurn();
            const endDeg = dir === 1 ? -108 : 0;
            const endOpacity = dir === 1 ? 0.18 : 1;
            const endBrightness = dir === 1 ? 0.64 : 1;
            const anim = flipCanvas.animate(
              [
                {
                  transform: `rotateY(${startDeg}deg)`,
                  opacity: Number(flipCanvas.style.opacity || 1),
                  filter: flipCanvas.style.filter || "brightness(1)",
                },
                {
                  transform: `rotateY(${endDeg}deg)`,
                  opacity: endOpacity,
                  filter: `brightness(${endBrightness})`,
                },
              ],
              { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            const shadowAnim = flipShadow?.animate(
              [{ opacity: Math.sin(dt.progress * Math.PI) * 0.55 }, { opacity: 0 }],
              { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            await anim.finished.catch(() => {});
            if (dir === -1 && flipCanvas.width > 0 && flipCanvas.height > 0) {
              const bctx = baseCanvas.getContext("2d");
              baseCanvas.width = flipCanvas.width;
              baseCanvas.height = flipCanvas.height;
              bctx?.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
              bctx?.drawImage(flipCanvas, 0, 0);
            }
            renderedPageRef.current = targetPage;
            renderedUrlRef.current = currentUrl;
            flipCanvas.style.visibility = "hidden";
            if (flipShadow) flipShadow.style.opacity = "0";
            anim.cancel();
            shadowAnim?.cancel();
            onPageChange(targetPage);
          } else {
            // Spring back to base page
            const endDeg = dir === 1 ? 0 : -108;
            const anim = flipCanvas.animate(
              [
                {
                  transform: `rotateY(${startDeg}deg)`,
                  opacity: Number(flipCanvas.style.opacity || 1),
                },
                {
                  transform: `rotateY(${endDeg}deg)`,
                  opacity: dir === 1 ? 1 : 0.18,
                },
              ],
              { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
            );
            await anim.finished.catch(() => {});
            if (dir === 1 && flipCanvas.width > 0 && flipCanvas.height > 0) {
              const bctx = baseCanvas.getContext("2d");
              baseCanvas.width = flipCanvas.width;
              baseCanvas.height = flipCanvas.height;
              bctx?.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
              bctx?.drawImage(flipCanvas, 0, 0);
            } else if (dir === 1 && doc && isPdfDocAlive(doc)) {
              await renderPageToCanvas(doc, basePage, baseCanvas, debouncedZoom, "top").catch(() => {});
            }
            flipCanvas.style.visibility = "hidden";
            if (flipShadow) flipShadow.style.opacity = "0";
            anim.cancel();
          }
        } finally {
          flipCanvas.style.visibility = "hidden";
          if (flipShadow) flipShadow.style.opacity = "0";
          flipLockRef.current = false;
          setAnimatingTurn(false);
        }
      };
      void finish();
      return;
    }

    if (isSpreadMode) {
      if ((dx < -55 || (dx < -25 && vel > 0.45)) && (rightPage ?? leftPage) < numPages) {
        setCurlProgress(0);
        void triggerPageTurn(1);
      } else if ((dx > 55 || (dx > 25 && vel > 0.45)) && leftPage > 1) {
        setCurlProgress(0);
        void triggerPageTurn(-1);
      } else {
        setCurlProgress(0);
      }
      return;
    }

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
    target?.highlightPage === undefined ||
    target.highlightPage === leftPage ||
    (isSpreadMode && rightPage !== null && target.highlightPage === rightPage);
  const highlightOnLeft = !isSpreadMode || target?.highlightPage !== rightPage;
  const highlightOnRight = isSpreadMode && rightPage !== null && target?.highlightPage === rightPage;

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

  // Smooth 200ms fade-in whenever spotlight target/page updates
  useEffect(() => {
    setSpotlightVisible(false);
    if (!hasBbox || pageDims.w <= 0) return;
    const raf = requestAnimationFrame(() => setSpotlightVisible(true));
    return () => cancelAnimationFrame(raf);
  }, [hasBbox, target?.page, target?.bbox, pageDims.w]);

  // Signal parent once target page is loaded, located, and scrolled into view
  useEffect(() => {
    const triggerId = target?.spotlightTriggerId;
    if (!triggerId || readyFiredRef.current === triggerId) return;
    const targetPageKey =
      isSpreadMode && rightPage !== null && target?.highlightPage === rightPage
        ? `${paperId}:${rightPage}`
        : `${paperId}:${page}`;
    if (renderedPageKey !== `${paperId}:${leftPage}` && renderedPageKey !== targetPageKey) return;
    if (pageDims.w <= 0) return;
    if (target?.locateDone === false) return;
    const wrap = scrollWrapRef.current;
    if (!wrap || wrap.clientWidth <= 220) return;

    readyFiredRef.current = triggerId;

    // Keep PDF centered at full fit (no off-center BBox auto-pan)
    wrap.scrollTo({ top: 0, left: 0, behavior: "auto" });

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

  // Keep PDF centered cleanly at top-left fit on page/citation load (no off-center auto-pan)
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    if (!wrap) return;
    wrap.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [paperId, page]);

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
  const singleTurnOpacity =
    !isSpreadMode && peelingForward && absCurl > 0.75
      ? Math.max(0, (1 - absCurl) / 0.25)
      : 1;

  return (
    <aside
      ref={asideRef}
      data-pdf-pane-anchor="true"
      className="flex h-full w-full flex-col border-l border-slate-900/[0.08] bg-white/75 backdrop-blur-xl dark:border-white/[0.08] dark:bg-[#090910]/88 dark:shadow-[0_12px_40px_rgba(0,0,0,0.55)] dark:backdrop-blur-2xl"
    >
      {/* Unified Slim Tabs + Expand / Graph / Close Strip */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5">
        <div
          ref={tabStripRef}
          className="no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto pt-0.5"
        >
          {openTabs.length > 0 ? (
            openTabs.map((tab) => {
              const isActive = paperId?.toLowerCase() === tab.paperId.toLowerCase();
              const cleanKey = tab.paperId.trim().toLowerCase();
              const fullTitle = paperTitleMap?.[cleanKey];
              const baseLabel = fullTitle && fullTitle.trim()
                ? fullTitle.trim()
                : tab.paperId.replace(/\.pdf$/i, "");
              const shortName = baseLabel.length > 26 ? `${baseLabel.slice(0, 24)}…` : baseLabel;
              return (
                <div
                  key={tab.paperId}
                  data-active-pdf-tab={isActive ? "true" : undefined}
                  onClick={() => onSelectTab?.(tab.paperId)}
                  className={`group flex max-w-[205px] shrink-0 cursor-pointer items-center gap-1.5 rounded-t-md border-b-2 px-2.5 py-1 font-mono text-[11px] transition-colors ${
                    isActive
                      ? "border-[#949cfe] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                      : "border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-surface)]/60 hover:text-[var(--text-secondary)]"
                  }`}
                  title={fullTitle ? `${fullTitle} · ${tab.paperId} · Page ${tab.page}` : `${tab.paperId} · Page ${tab.page}`}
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
            })
          ) : (
            <div className="flex items-center gap-1.5 px-2 font-mono text-[11px] text-[var(--text-muted)]">
              <FileText className="h-3.5 w-3.5 text-[#949cfe]" />
              <span>PDF Reader</span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {onSwitchToGraph && (
            <button
              type="button"
              onClick={onSwitchToGraph}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              title="Switch to Knowledge Graph"
            >
              <Network className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleExpand}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            title={expanded ? "Restore split pane (Esc)" : "Expand PDF fullscreen"}
          >
            {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            title="Close PDF pane"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Ultra-Slim Controls Bar (no duplicate paper title) */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {!activeCompare && onHighlightedPage && target?.matchScore !== undefined && target.matchScore > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-blue-500/35 bg-blue-500/12 px-2 py-0.5 font-mono text-[10.5px] text-blue-200">
              <Sparkles className="h-2.5 w-2.5" />
              Exact · {Math.round(target.matchScore * 100)}%
            </span>
          )}
          {compareChoices.length > 0 && !paperId && (
            <select
              aria-label="Open a PDF"
              value=""
              onChange={(e) => {
                if (e.target.value) openPaperInReader(e.target.value, 1);
              }}
              className="max-w-[210px] cursor-pointer truncate rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[#949cfe]/60"
            >
              <option value="">Open PDF…</option>
              {compareChoices.map((id) => (
                <option key={id} value={id}>
                  {formatPaperShortTitle(id, 44)}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {paperId && numPages > 0 && (
            <>
              {!activeCompare && (
                <>
                  <button
                    type="button"
                    onClick={() => triggerPageTurn(-1)}
                    disabled={leftPage <= 1 || animatingTurn}
                    className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30"
                    title="Previous page (← key)"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="min-w-[54px] text-center font-mono text-xs text-[var(--text-secondary)]">
                    {isSpreadMode && rightPage !== null ? `${leftPage}–${rightPage} / ${numPages}` : `${page} / ${numPages}`}
                  </span>
                  <button
                    type="button"
                    onClick={() => triggerPageTurn(1)}
                    disabled={(isSpreadMode ? (rightPage ?? leftPage) : page) >= numPages || animatingTurn}
                    className="cursor-pointer rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-30"
                    title="Next page (→ key)"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>

                  <div className="mx-1 h-3.5 w-px bg-[var(--border-subtle)]" />
                </>
              )}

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

              <button
                type="button"
                onClick={() => {
                  setFindOpen((v) => !v);
                  setTimeout(() => findInputRef.current?.focus(), 40);
                }}
                className={`cursor-pointer rounded-md p-1 transition-colors ${
                  findOpen
                    ? "bg-[#4949fe]/22 text-[#4949fe] dark:text-[#cedffc]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                }`}
                title="Find in PDF (Ctrl+F)"
              >
                <Search className="h-3.5 w-3.5" />
              </button>
            </>
          )}

          {canCompare && (
            <button
              type="button"
              onClick={enterOrToggleCompare}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                activeCompare
                  ? "border-[#949cfe]/65 bg-[#4949fe]/20 text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
              title="Compare two PDFs side by side"
            >
              <Columns2 className="h-3 w-3" />
              Compare
            </button>
          )}

          {paperId && hasBbox && !activeCompare && (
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

      {/* Floating In-PDF Find Bar (Ctrl+F) */}
      {findOpen && paperId && (
        <div className="absolute right-4 top-14 z-40 flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]/96 px-2.5 py-1.5 shadow-2xl backdrop-blur-xl">
          <Search className="h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
          <input
            ref={findInputRef}
            autoFocus
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setFindOpen(false);
                setFindQuery("");
              } else if (e.key === "Enter") {
                e.preventDefault();
                jumpToMatch(e.shiftKey ? -1 : 1);
              }
            }}
            placeholder="Find in PDF…"
            className="w-40 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <span className="min-w-[54px] text-center font-mono text-[10px] text-[var(--text-muted)]">
            {findMatches.length > 0 ? `${findIdx + 1} / ${findMatches.length}` : findQuery ? "0 / 0" : ""}
          </span>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => jumpToMatch(-1)}
            className="cursor-pointer rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-30"
            title="Previous match (Shift+Enter)"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={findMatches.length === 0}
            onClick={() => jumpToMatch(1)}
            className="cursor-pointer rounded p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-30"
            title="Next match (Enter)"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setFindOpen(false);
              setFindQuery("");
            }}
            className="cursor-pointer rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            title="Close find (Esc)"
          >
            <X className="h-3.5 w-3.5" />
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
        className={`pdf-turn-stage relative flex flex-1 overflow-auto bg-[var(--bg-subtle)] p-1.5 ${
          textSelectActive ? "cursor-text select-text" : "cursor-grab select-none active:cursor-grabbing"
        }`}
      >
        {!paperId ? (
          <div className="m-auto flex w-full max-w-sm flex-col items-center gap-4 px-4 py-6 text-center">
            <div className="flex flex-col items-center">
              <FileText className="mb-2.5 h-8 w-8 text-[#949cfe]/70" />
              <p className="text-sm font-medium text-[var(--text-primary)]">
                {compareChoices.length > 0 ? "Open a PDF" : "No PDFs loaded yet"}
              </p>
              <p className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
                {compareChoices.length > 0
                  ? "Pick any workspace paper below or compare two side by side"
                  : "Upload PDFs to browse, search, and compare them here"}
              </p>
            </div>

            {compareChoices.length > 0 && (
              <>
                <select
                  aria-label="Choose a workspace PDF"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) openPaperInReader(e.target.value, 1);
                  }}
                  className="w-full cursor-pointer rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-xs text-[var(--text-primary)] outline-none transition-colors focus:border-[#949cfe]/65"
                >
                  <option value="">Select a PDF to open…</option>
                  {compareChoices.map((id) => (
                    <option key={id} value={id}>
                      {formatPaperShortTitle(id, 52)}
                    </option>
                  ))}
                </select>

                <div className="max-h-56 w-full space-y-1.5 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 p-1.5 text-left">
                  {compareChoices.map((id) => {
                    const shortTitle = formatPaperShortTitle(id, 46);
                    const rawId = id.replace(/\.pdf$/i, "");
                    const showSub = shortTitle.toLowerCase() !== rawId.toLowerCase();
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => openPaperInReader(id, 1)}
                        title={getPaperFullTooltip(id)}
                        className="flex w-full cursor-pointer items-start gap-2 rounded-lg border border-transparent px-2.5 py-2 text-left transition-colors hover:border-[#949cfe]/45 hover:bg-[#4949fe]/12"
                      >
                        <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#949cfe]" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium text-[var(--text-primary)]">
                            {shortTitle}
                          </span>
                          {showSub && (
                            <span className="block truncate font-mono text-[10px] text-[var(--text-muted)]">
                              {rawId}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={enterOrToggleCompare}
                  className="inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-[#949cfe]/55 bg-[#4949fe]/18 px-3.5 py-2 font-mono text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[#4949fe]/28"
                >
                  <Columns2 className="h-3.5 w-3.5 text-[#949cfe]" />
                  Compare Two PDFs
                </button>
              </>
            )}
          </div>
        ) : error ? (
          <div className="m-auto rounded-xl border border-[#949cfe]/35 bg-[#4949fe]/12 px-4 py-3 text-xs text-[#cedffc]">
            {error}
          </div>
        ) : (
          <div
            ref={pageWrapRef}
            style={{
              width: activeCompare && displayW && compareDisplayW
                ? displayW + compareDisplayW + 12
                : isSpreadMode && displayW
                  ? displayW * 2 + 8
                  : displayW,
              height: activeCompare && displayH ? displayH + COMPARE_HEADER_H : displayH,
              perspective: isSpreadMode ? "1800px" : undefined,
            }}
            className={`relative mx-auto flex shrink-0 items-start justify-center ${
              activeCompare ? "gap-3" : "gap-2"
            }`}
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

            {/* Under-page revealed during 3D curl / book flip */}
            <canvas
              ref={underCanvasRef}
              style={{
                width: displayW ?? "auto",
                height: displayH ?? "auto",
                opacity: !loadingDoc && pageDims.w > 0 && absCurl > 0.01 ? 1 : 0,
                left: isSpreadMode && rightPage !== null && peelingForward ? (displayW ? displayW + 8 : undefined) : 0,
              }}
              className="pointer-events-none absolute top-0 block rounded-lg bg-white shadow-xl"
            />

            {/* Left Page (steady baseCanvas in single-page mode, with dedicated flipCanvas overlay) */}
            <div
              ref={leftComparePaneRef}
              onPointerEnter={activeCompare ? () => focusCompareSide("left") : undefined}
              onPointerDown={activeCompare ? () => focusCompareSide("left") : undefined}
              style={{
                width: displayW,
                height: activeCompare && displayH ? displayH + COMPARE_HEADER_H : displayH,
              }}
              className={`relative flex shrink-0 flex-col overflow-visible ${
                loadingDoc || pageDims.w === 0 ? "pointer-events-none absolute opacity-0" : "pointer-events-auto"
              }`}
            >
              {activeCompare && (
                <div
                  data-compare-header="true"
                  style={{ height: COMPARE_HEADER_H }}
                  className={`flex shrink-0 items-center justify-between gap-2 rounded-t-lg border border-b-0 border-t-2 bg-[var(--bg-elevated)]/95 px-2.5 transition-colors ${
                    activeCompareSide === "left"
                      ? "border-[#949cfe]/75 border-t-[#949cfe]"
                      : "border-[var(--border-subtle)] border-t-transparent"
                  }`}
                >
                  <select
                    aria-label="Left comparison PDF"
                    value={paperId ?? ""}
                    title={paperId ? getPaperFullTooltip(paperId) : undefined}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      if (nextId) {
                        focusCompareSide("left");
                        openPaperInReader(nextId, 1);
                      }
                    }}
                    className="min-w-0 flex-1 cursor-pointer truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[#949cfe]/60"
                  >
                    {compareChoices.map((id) => (
                      <option key={id} value={id} title={getPaperFullTooltip(id)}>
                        {formatPaperShortTitle(id, 42)}
                      </option>
                    ))}
                  </select>
                  {numPages > 0 && (
                    <div className="flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      <button
                        type="button"
                        disabled={page <= 1 || animatingTurn}
                        onClick={() => {
                          focusCompareSide("left");
                          triggerPageTurn(-1);
                        }}
                        className="cursor-pointer rounded p-0.5 hover:bg-[var(--bg-subtle)] disabled:opacity-30"
                        title="Previous page (left PDF)"
                      >
                        <ChevronLeft className="h-3 w-3" />
                      </button>
                      <span className="min-w-[34px] text-center">{page}/{numPages}</span>
                      <button
                        type="button"
                        disabled={page >= numPages || animatingTurn}
                        onClick={() => {
                          focusCompareSide("left");
                          triggerPageTurn(1);
                        }}
                        className="cursor-pointer rounded p-0.5 hover:bg-[var(--bg-subtle)] disabled:opacity-30"
                        title="Next page (left PDF)"
                      >
                        <ChevronRight className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
              )}
              <div
                style={{
                  width: displayW,
                  height: displayH,
                  perspective: "1400px",
                  backfaceVisibility: "hidden",
                }}
                className={`relative shrink-0 overflow-visible shadow-[0_24px_60px_rgba(0,0,0,0.45)] ring-1 ring-white/10 ${
                  activeCompare ? "rounded-b-lg" : "rounded-lg"
                }`}
              >
              <canvas
                ref={canvasRef}
                style={{
                  width: displayW ?? "auto",
                  height: displayH ?? "auto",
                }}
                className="block rounded-lg bg-white"
              />

              {/* Dedicated zero-flash single-page flip overlay */}
              <canvas
                ref={flipCanvasRef}
                style={{
                  width: displayW ?? "auto",
                  height: displayH ?? "auto",
                  visibility: "hidden",
                  transformOrigin: "left center",
                  backfaceVisibility: "visible",
                  willChange: "transform, opacity, filter",
                }}
                className="pointer-events-none absolute inset-0 z-30 block rounded-lg bg-white shadow-2xl"
              />
              <div
                ref={flipShadowRef}
                style={{
                  opacity: 0,
                  background:
                    "linear-gradient(90deg, rgba(4,5,14,0.48) 0%, rgba(4,5,14,0.18) 28%, rgba(255,255,255,0.16) 52%, transparent 78%)",
                }}
                className="pointer-events-none absolute inset-0 z-[35] rounded-lg"
              />

              {isSpreadMode && rightPage !== null && (
                <div
                  className="pointer-events-none absolute inset-y-0 right-0 w-10"
                  style={{
                    background:
                      "linear-gradient(270deg, rgba(5,4,16,0.22) 0%, rgba(5,4,16,0.06) 45%, transparent 100%)",
                  }}
                />
              )}

              {absCurl > 0.015 && (!isSpreadMode || !peelingForward) && (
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

              {/* Spotlight & BBox on Left/Single Page */}
              {hasBbox && highlightOnLeft && (
                <>
                  <svg
                    className={`pointer-events-none absolute inset-0 h-full w-full transition-opacity duration-200 ease-out ${
                      showScrim && spotlightVisible ? "opacity-100" : "opacity-0"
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

                  {spotlightRects[0] && (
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
                </>
              )}

              {/* In-PDF Find Match Highlights */}
              {activeMatchRects.length > 0 && (
                <div className="pointer-events-none absolute inset-0 overflow-hidden">
                  {activeMatchRects.map((mr, i) => (
                    <div
                      key={i}
                      style={{
                        position: "absolute",
                        left: mr.left,
                        top: mr.top,
                        width: mr.width,
                        height: mr.height,
                      }}
                      className="rounded-sm bg-amber-400/35 ring-1 ring-amber-400/70"
                    />
                  ))}
                </div>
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

            {/* Comparison Paper Pane (when Compare mode is active in expanded view) */}
            {activeCompare && (
              <div
                ref={rightComparePaneRef}
                onPointerEnter={() => focusCompareSide("right")}
                onPointerDown={() => focusCompareSide("right")}
                style={{
                  width: compareDisplayW,
                  height: compareDisplayH && compareDisplayH + COMPARE_HEADER_H,
                }}
                className="pointer-events-auto relative flex shrink-0 flex-col overflow-hidden"
              >
                <div
                  data-compare-header="true"
                  style={{ height: COMPARE_HEADER_H }}
                  className={`flex shrink-0 items-center justify-between gap-2 rounded-t-lg border border-b-0 border-t-2 bg-[var(--bg-elevated)]/95 px-2.5 transition-colors ${
                    activeCompareSide === "right"
                      ? "border-[#949cfe]/75 border-t-[#949cfe]"
                      : "border-[var(--border-subtle)] border-t-transparent"
                  }`}
                >
                  <select
                    aria-label="Right comparison PDF"
                    value={comparePaperId ?? ""}
                    title={comparePaperId ? getPaperFullTooltip(comparePaperId) : undefined}
                    onChange={(e) => {
                      focusCompareSide("right");
                      setComparePaperId(e.target.value);
                      setComparePage(1);
                    }}
                    className="min-w-0 flex-1 cursor-pointer truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[#949cfe]/60"
                  >
                    {compareChoices.map((id) => (
                      <option key={id} value={id} title={getPaperFullTooltip(id)}>
                        {formatPaperShortTitle(id, 42)}
                      </option>
                    ))}
                  </select>
                  {compareNumPages > 0 && (
                    <div className="flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      <button
                        type="button"
                        disabled={comparePage <= 1}
                        onClick={() => {
                          focusCompareSide("right");
                          stepCompareRightPage(-1);
                        }}
                        className="cursor-pointer rounded p-0.5 hover:bg-[var(--bg-subtle)] disabled:opacity-30"
                        title="Previous page (right PDF)"
                      >
                        <ChevronLeft className="h-3 w-3" />
                      </button>
                      <span className="min-w-[34px] text-center">{comparePage}/{compareNumPages}</span>
                      <button
                        type="button"
                        disabled={comparePage >= compareNumPages}
                        onClick={() => {
                          focusCompareSide("right");
                          stepCompareRightPage(1);
                        }}
                        className="cursor-pointer rounded p-0.5 hover:bg-[var(--bg-subtle)] disabled:opacity-30"
                        title="Next page (right PDF)"
                      >
                        <ChevronRight className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
                <div
                  style={{
                    width: compareDisplayW,
                    height: compareDisplayH,
                  }}
                  className="pointer-events-auto relative shrink-0 overflow-hidden rounded-b-lg bg-white shadow-[0_24px_60px_rgba(0,0,0,0.45)] ring-1 ring-white/10"
                >
                  <canvas
                    ref={compareCanvasRef}
                    style={{
                      width: compareDisplayW ?? "auto",
                      height: compareDisplayH ?? "auto",
                    }}
                    className="pointer-events-auto block bg-white"
                  />
                </div>
              </div>
            )}

            {/* Right Page (2-page book spread when expanded; blank sheet if odd last page) */}
            {isSpreadMode && (
              <div
                style={{
                  width: displayW,
                  height: displayH,
                }}
                className={`relative shrink-0 overflow-hidden rounded-lg bg-white shadow-[0_24px_60px_rgba(0,0,0,0.45)] ring-1 ring-white/10 ${
                  loadingDoc || pageDims.w === 0 ? "pointer-events-none absolute opacity-0" : ""
                }`}
              >
                <canvas
                  ref={rightCanvasRef}
                  style={{
                    width: displayW ?? "auto",
                    height: displayH ?? "auto",
                    opacity: rightPage !== null ? 1 : 0,
                  }}
                  className="block bg-white"
                />
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 w-10"
                  style={{
                    background:
                      "linear-gradient(90deg, rgba(5,4,16,0.22) 0%, rgba(5,4,16,0.06) 45%, transparent 100%)",
                  }}
                />
                {hasBbox && highlightOnRight && bboxVisible && rightPage !== null && (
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
              </div>
            )}

            {/* Physically accurate 2-sided 3D turning leaf overlay for book spread mode */}
            {isSpreadMode && (
              <div
                aria-hidden="true"
                className={`pointer-events-none absolute inset-0 ${
                  spreadFlip ? "z-30 opacity-100" : "-z-10 opacity-0"
                }`}
                style={{ perspective: "1800px" }}
              >
                {/* Static target page revealed underneath the turning leaf */}
                <canvas
                  ref={spreadUnderRef}
                  style={{
                    width: displayW ?? "auto",
                    height: displayH ?? "auto",
                    left: spreadFlip?.dir === "prev" ? 0 : (displayW ? displayW + 8 : 0),
                    top: 0,
                  }}
                  className="pointer-events-none absolute block rounded-lg bg-white shadow-[0_24px_60px_rgba(0,0,0,0.45)] ring-1 ring-white/10"
                />

                {/* Two-sided turning leaf hinged on the center spine */}
                <div
                  style={{
                    position: "absolute",
                    top: 0,
                    left: spreadFlip?.dir === "prev" ? 0 : (displayW ? displayW + 8 : 0),
                    width: displayW,
                    height: displayH,
                    transformStyle: "preserve-3d",
                    transformOrigin: spreadFlip?.dir === "prev" ? "right center" : "left center",
                    transform:
                      spreadFlip?.phase === "turning"
                        ? spreadFlip.dir === "prev"
                          ? "rotateY(180deg)"
                          : "rotateY(-180deg)"
                        : "rotateY(0deg)",
                    transition:
                      spreadFlip?.phase === "turning"
                        ? "transform 360ms cubic-bezier(0.22, 1, 0.36, 1)"
                        : "none",
                    willChange: "transform",
                  }}
                >
                  {/* Front face: oldRight (next) or oldLeft (prev) */}
                  <canvas
                    ref={spreadLeafFrontRef}
                    style={{
                      width: displayW ?? "auto",
                      height: displayH ?? "auto",
                      backfaceVisibility: "hidden",
                      WebkitBackfaceVisibility: "hidden",
                    }}
                    className="absolute inset-0 block rounded-lg bg-white shadow-2xl ring-1 ring-white/10"
                  />
                  {/* Back face: newLeft (next) or newRight (prev) */}
                  <canvas
                    ref={spreadLeafBackRef}
                    style={{
                      width: displayW ?? "auto",
                      height: displayH ?? "auto",
                      transform: "rotateY(180deg)",
                      backfaceVisibility: "hidden",
                      WebkitBackfaceVisibility: "hidden",
                    }}
                    className="absolute inset-0 block rounded-lg bg-white shadow-2xl ring-1 ring-white/10"
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}