"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";

export type GlyphMoundVariant = "glyph" | "dots";

export interface GlyphMoundVoiceInputProps {
  /** "glyph": the mound is drawn in shimmering monospace characters. "dots": a dot matrix whose dot size follows the level. */
  variant?: GlyphMoundVariant;
  /** The words the input "hears". Split on ordinary spaces only, so a no-break space keeps two words together. */
  phrase?: string;
  /** Shown while the field is empty. */
  placeholder?: string;
  /** Shown from the tap until the first word lands. */
  listeningLabel?: string;
  /** Loop the whole take (tap, dictate, think, clear) without interaction (demo mode). */
  autoPlay?: boolean;
  /** Height of the stage the card is centred in (ignored when compact=true). */
  height?: string | number;
  className?: string;
  /** Called once a demo take finishes, with the full transcript. */
  onTranscript?: (text: string) => void;
  /** Live dictation integration mode (used by LitGraph ChatPanel). */
  liveMode?: boolean;
  livePhase?: "idle" | "listening" | "thinking" | "polishing" | "settling" | "done";
  liveTranscript?: string;
  /** Polished final transcript to morph into in-place during livePhase="settling". */
  polishedTranscript?: string | null;
  /** Called once the in-place settling morph completes (or immediately when reduced motion / unchanged). */
  onSettleComplete?: () => void;
  liveAudioLevel?: number;
  liveAudioLevelRef?: React.MutableRefObject<number>;
  onLiveButtonPress?: () => void;
  /** When true, renders only the 440x136 card without a fullscreen wrapper. */
  compact?: boolean;
  /** When true, renders transparently as an absolute overlay inside the parent composer box. */
  embedded?: boolean;
}

type Phase = "idle" | "listening" | "thinking" | "polishing" | "settling" | "done" | "clearing";

export const T = {
  firstWord: 1.4,
  perWord: 0.3,
  flight: 0.62,
  resolve: 0.5,
  thinkAfter: 0.3,
  think: 2.3,
  hold: 3.1,
  clearStagger: 0.02,
  clearDur: 0.4,
  emptyGap: 0.45,
  restBeforeTap: 1.0,
};

export interface Timeline {
  preClear: boolean;
  tap: number;
  spawns: number[];
  fall: number;
  think: number;
  done: number;
  clear: number;
  placeholder: number;
  next: number;
}

export function clearSpan(words: number) {
  return (words - 1) * T.clearStagger + T.clearDur;
}

export function makeTimeline(words: number, tap: number, preClear: boolean, loop: boolean): Timeline {
  const spawns = Array.from({ length: words }, (_, i) => tap + T.firstWord + i * T.perWord);
  const last = spawns[spawns.length - 1] ?? tap + T.firstWord;
  const think = last + T.thinkAfter;
  const done = think + T.think;
  const clear = loop ? done + T.hold : Infinity;
  const placeholder = clear + clearSpan(words) + T.emptyGap;
  return { preClear, tap, spawns, fall: think - 0.9, think, done, clear, placeholder, next: placeholder + T.restBeforeTap };
}

export function phaseAt(tl: Timeline, t: number): Phase {
  if (t < tl.tap) return tl.preClear ? "clearing" : "idle";
  if (t < tl.think) return "listening";
  if (t < tl.done) return "thinking";
  if (t < tl.clear) return "done";
  if (t < tl.placeholder) return "clearing";
  return "idle";
}

export function stopEarly(tl: Timeline, t: number, loop: boolean): Timeline {
  if (t < tl.tap || t >= tl.think) return tl;
  const spawns = tl.spawns.map((s, i) => {
    if (s <= t) return s;
    const k = tl.spawns.slice(0, i).filter((x) => x > t).length;
    return t + 0.05 + k * 0.07;
  });
  const last = spawns[spawns.length - 1];
  const think = Math.max(t + 0.05, last + 0.15);
  const done = think + T.think;
  const clear = loop ? done + T.hold : Infinity;
  const placeholder = clear + clearSpan(spawns.length) + T.emptyGap;
  return { ...tl, spawns, fall: Math.min(tl.fall, t), think, done, clear, placeholder, next: placeholder + T.restBeforeTap };
}

const hn = (a: number, b: number, c: number) => {
  const s = Math.sin(a * 12.9898 + b * 78.233 + c * 37.719) * 43758.5453;
  return s - Math.floor(s);
};
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (v: number) => {
  const x = clamp01(v);
  return x * x * (3 - 2 * x);
};
const easeOutCubic = (v: number) => {
  const x = clamp01(v);
  return 1 - (1 - x) ** 3;
};
const easeInOutCubic = (v: number) => {
  const x = clamp01(v);
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
};

const TIER_FAINT = ".,:;~-=+'";
const TIER_LOW = "()/|1?ijltfrxvnuczj";
const TIER_MID = "JUYXCLQ0Zmwqpdbkhao";
const TIER_HIGH = "*#%&8$BMW@";

function pickChar(v: number) {
  const tier = v < 0.12 ? TIER_FAINT : v < 0.38 ? TIER_LOW : v < 0.62 ? TIER_MID : TIER_HIGH;
  return tier[(Math.random() * tier.length) | 0];
}

const SCRAMBLE_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789.,:;~-+=*/#";

interface Particle {
  word: number;
  born: number;
  dur: number;
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  size: number;
}

interface WordSpan {
  word: string;
  startChar: number;
  endChar: number;
}

interface CharBox {
  ch: string;
  x: number;
  y: number; // baseline-aligned center y relative to card
  w: number;
  h: number;
}

type MorphKind = "glide" | "punct_in" | "dissolve" | "replace";

interface MorphGlyph {
  kind: MorphKind;
  ch: string;
  fromCh: string;
  delay: number;
  dur: number;
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  ox: number; // local swirl origin for dissolve
  oy: number;
  angle: number;
  radius: number;
  seed: number;
}

interface MorphState {
  active: boolean;
  startClock: number;
  totalDur: number;
  unchanged: boolean;
  font: string;
  clipTop: number;
  clipBottom: number;
  clipLeft: number;
  clipRight: number;
  glyphs: MorphGlyph[];
  reported: boolean;
  forText: string;
}

function tokenizeSpans(text: string): WordSpan[] {
  const spans: WordSpan[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    spans.push({ word: m[0], startChar: m.index, endChar: m.index + m[0].length });
  }
  return spans;
}

function normWordToken(w: string): string {
  return w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
}

function lcsWordMatches(oldSpans: WordSpan[], newSpans: WordSpan[]): Array<[number, number]> {
  const n = oldSpans.length;
  const m = newSpans.length;
  const oldNorm = oldSpans.map((s) => normWordToken(s.word));
  const newNorm = newSpans.map((s) => normWordToken(s.word));

  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (oldNorm[i] && oldNorm[i] === newNorm[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldNorm[i] && oldNorm[i] === newNorm[j]) {
      matches.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matches;
}

function measureWordCharBoxes(
  wordEls: (HTMLSpanElement | null)[],
  spans: WordSpan[],
  cardRect: DOMRect
): CharBox[][] {
  const result: CharBox[][] = [];
  for (let wi = 0; wi < spans.length; wi++) {
    const word = spans[wi].word;
    const el = wordEls[wi];
    const boxes: CharBox[] = [];
    if (!el) {
      result.push(boxes);
      continue;
    }
    const wordRect = el.getBoundingClientRect();
    const textNode = el.firstChild;
    const canUseRange = textNode && textNode.nodeType === Node.TEXT_NODE && word.length > 0;
    const range = canUseRange ? document.createRange() : null;

    for (let ci = 0; ci < word.length; ci++) {
      let rect: DOMRect | null = null;
      if (range && textNode) {
        try {
          range.setStart(textNode, ci);
          range.setEnd(textNode, Math.min(textNode.textContent?.length ?? ci + 1, ci + 1));
          const rects = range.getClientRects();
          if (rects.length > 0 && rects[0].width > 0) rect = rects[0];
        } catch {
          rect = null;
        }
      }
      if (rect) {
        boxes.push({
          ch: word[ci],
          x: rect.left - cardRect.left,
          y: rect.top - cardRect.top + rect.height / 2,
          w: rect.width,
          h: rect.height,
        });
      } else {
        const approxW = wordRect.width / Math.max(1, word.length);
        boxes.push({
          ch: word[ci],
          x: wordRect.left - cardRect.left + ci * approxW,
          y: wordRect.top - cardRect.top + wordRect.height / 2,
          w: approxW,
          h: wordRect.height,
        });
      }
    }
    result.push(boxes);
  }
  return result;
}

function buildInPlaceMorph(
  oldText: string,
  newText: string,
  oldEls: (HTMLSpanElement | null)[],
  newEls: (HTMLSpanElement | null)[],
  cardRect: DOMRect
): MorphGlyph[] {
  const oldSpans = tokenizeSpans(oldText);
  const newSpans = tokenizeSpans(newText);
  const oldBoxes = measureWordCharBoxes(oldEls, oldSpans, cardRect);
  const newBoxes = measureWordCharBoxes(newEls, newSpans, cardRect);

  const matches = lcsWordMatches(oldSpans, newSpans);
  // Sentinel end match to flush trailing edit hunk
  const sentinels: Array<[number, number]> = [...matches, [oldSpans.length, newSpans.length]];

  const glyphs: MorphGlyph[] = [];
  let prevO = 0;
  let prevN = 0;
  let seedIdx = 0;

  for (const [oi, ni] of sentinels) {
    // 1. Handle unmatched replaced/corrected word hunk: [prevO, oi) -> [prevN, ni)
    const oldRunChars: CharBox[] = [];
    for (let k = prevO; k < oi; k++) oldRunChars.push(...(oldBoxes[k] ?? []));
    const newRunChars: CharBox[] = [];
    for (let k = prevN; k < ni; k++) newRunChars.push(...(newBoxes[k] ?? []));

    if (oldRunChars.length > 0 || newRunChars.length > 0) {
      // Local mould origin = centroid of the old misheard span RIGHT ON THE TEXT LINE
      const refChars = oldRunChars.length > 0 ? oldRunChars : newRunChars;
      let ox = 0;
      let oy = 0;
      for (const b of refChars) {
        ox += b.x + b.w / 2;
        oy += b.y;
      }
      ox /= Math.max(1, refChars.length);
      oy /= Math.max(1, refChars.length);

      // Old discarded glyphs swirl tight locally (±10..18px) and dissolve over first ~180ms
      for (let k = 0; k < oldRunChars.length; k++) {
        const b = oldRunChars[k];
        const s = hn(seedIdx++, k, 1.3);
        const angle = s * Math.PI * 2;
        const radius = 10 + hn(seedIdx, k, 2.7) * 8;
        glyphs.push({
          kind: "dissolve",
          ch: b.ch,
          fromCh: b.ch,
          delay: (k / Math.max(1, oldRunChars.length)) * 0.03,
          dur: 0.16 + hn(seedIdx, k, 3.1) * 0.04,
          x0: b.x,
          y0: b.y,
          cx: b.x,
          cy: b.y,
          x1: b.x,
          y1: b.y,
          ox,
          oy,
          angle,
          radius,
          seed: seedIdx * 13 + k,
        });
      }

      // Corrected replacement glyphs emerge directly from old span glyph coordinates
      // along a tight local curved bezier arc (±12..22px vertically — NEVER from bottom mound)
      for (let k = 0; k < newRunChars.length; k++) {
        const target = newRunChars[k];
        const src =
          oldRunChars.length > 0
            ? oldRunChars[Math.min(oldRunChars.length - 1, Math.floor((k / Math.max(1, newRunChars.length)) * oldRunChars.length))]
            : null;
        const x0 = src ? src.x : ox + (hn(seedIdx++, k, 4.1) - 0.5) * 14;
        const y0 = src ? src.y : oy + (hn(seedIdx, k, 5.2) - 0.5) * 8;
        const dir = k % 2 === 0 ? -1 : 1;
        const arcOffset = dir * (12 + hn(seedIdx, k, 6.4) * 10);
        const cx = (x0 + target.x) / 2 + (hn(seedIdx, k, 7.2) - 0.5) * 10;
        const cy = (y0 + target.y) / 2 + arcOffset;
        glyphs.push({
          kind: "replace",
          ch: target.ch,
          fromCh: src ? src.ch : target.ch,
          delay: 0.02 + Math.min(0.06, k * 0.008),
          dur: 0.34 + hn(seedIdx, k, 8.9) * 0.04,
          x0,
          y0,
          cx,
          cy,
          x1: target.x,
          y1: target.y,
          ox,
          oy,
          angle: 0,
          radius: 0,
          seed: seedIdx * 17 + k,
        });
      }
    }

    // 2. Handle matched unchanged word: glide smoothly in-place over ~260ms
    if (oi < oldSpans.length && ni < newSpans.length) {
      const oWord = oldSpans[oi].word;
      const nWord = newSpans[ni].word;
      const oChars = oldBoxes[oi] ?? [];
      const nChars = newBoxes[ni] ?? [];

      // Locate normalized alphanumeric core within both words so added/removed punctuation aligns cleanly
      const findCore = (w: string) => {
        const m = w.match(/[a-z0-9]+(?:['’-][a-z0-9]+)*/i);
        return m && m.index !== undefined ? { start: m.index, end: m.index + m[0].length } : { start: 0, end: w.length };
      };
      const oc = findCore(oWord);
      const nc = findCore(nWord);
      const oLead = oc.start;
      const nLead = nc.start;
      const coreLen = Math.min(oc.end - oc.start, nc.end - nc.start);

      // Matched core letters glide cleanly in-place
      for (let k = 0; k < coreLen; k++) {
        const ob = oChars[oLead + k];
        const nb = nChars[nLead + k];
        if (!nb) continue;
        glyphs.push({
          kind: "glide",
          ch: nb.ch,
          fromCh: ob ? ob.ch : nb.ch,
          delay: 0,
          dur: 0.26,
          x0: ob ? ob.x : nb.x,
          y0: ob ? ob.y : nb.y,
          cx: ob ? (ob.x + nb.x) / 2 : nb.x,
          cy: ob ? (ob.y + nb.y) / 2 : nb.y,
          x1: nb.x,
          y1: nb.y,
          ox: nb.x,
          oy: nb.y,
          angle: 0,
          radius: 0,
          seed: seedIdx++,
        });
      }

      // Extra leading/trailing chars in new word (e.g. added punctuation ".") materialize with tiny 6px micro-swirl
      for (let k = 0; k < nChars.length; k++) {
        if (k >= nLead && k < nLead + coreLen) continue;
        const nb = nChars[k];
        const angle = hn(seedIdx++, k, 9.1) * Math.PI * 2;
        glyphs.push({
          kind: "punct_in",
          ch: nb.ch,
          fromCh: nb.ch,
          delay: 0.05,
          dur: 0.22,
          x0: nb.x + Math.cos(angle) * 6,
          y0: nb.y + Math.sin(angle) * 6,
          cx: nb.x,
          cy: nb.y,
          x1: nb.x,
          y1: nb.y,
          ox: nb.x,
          oy: nb.y,
          angle,
          radius: 6,
          seed: seedIdx * 7 + k,
        });
      }

      // Extra leading/trailing chars in old word that were removed dissolve locally
      for (let k = 0; k < oChars.length; k++) {
        if (k >= oLead && k < oLead + coreLen) continue;
        const ob = oChars[k];
        glyphs.push({
          kind: "dissolve",
          ch: ob.ch,
          fromCh: ob.ch,
          delay: 0,
          dur: 0.16,
          x0: ob.x,
          y0: ob.y,
          cx: ob.x,
          cy: ob.y,
          x1: ob.x,
          y1: ob.y,
          ox: ob.x + ob.w / 2,
          oy: ob.y,
          angle: hn(seedIdx++, k, 11.4) * Math.PI * 2,
          radius: 7,
          seed: seedIdx * 5 + k,
        });
      }
    }

    prevO = oi + 1;
    prevN = ni + 1;
  }

  return glyphs;
}

export default function GlyphMoundVoiceInput({
  variant = "glyph",
  phrase = "Remind me to send Client\u00a01 the case study, then book a quiet call with Client\u00a02 on Friday.",
  placeholder = "Tap the key and speak",
  listeningLabel = "Listening…",
  autoPlay = true,
  height = "100svh",
  className = "",
  onTranscript,
  liveMode = false,
  livePhase = "idle",
  liveTranscript = "",
  polishedTranscript = null,
  onSettleComplete,
  liveAudioLevel = 0,
  liveAudioLevelRef,
  onLiveButtonPress,
  compact = false,
  embedded = false,
}: GlyphMoundVoiceInputProps) {
  const activeText = liveMode ? liveTranscript : phrase;
  const words = useMemo(() => activeText.trim().split(/[ \t\r\n]+/).filter(Boolean), [activeText]);
  const polishedWords = useMemo(
    () => (polishedTranscript ? polishedTranscript.trim().split(/[ \t\r\n]+/).filter(Boolean) : []),
    [polishedTranscript]
  );
  const [isDark, setIsDark] = useState(true);

  const cardRef = useRef<HTMLDivElement>(null);
  const textWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wordRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const polishedWordRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const idlePhRef = useRef<HTMLSpanElement>(null);
  const listenPhRef = useRef<HTMLSpanElement>(null);
  const listenLabelRef = useRef(listeningLabel);
  listenLabelRef.current = listeningLabel;
  const buttonRef = useRef<HTMLButtonElement>(null);

  const [phase, setPhase] = useState<Phase>(liveMode ? livePhase : "idle");
  const [seconds, setSeconds] = useState(0);

  const eng = useRef({
    clock: 0,
    tl: null as Timeline | null,
    t0: 0,
    spawned: 0,
    particles: [] as Particle[],
    chars: [] as string[],
    color: "244,244,244",
    dark: true,
    phase: "idle" as Phase,
    seconds: -1,
    reported: false,
    reduced: false,
    // Live dictation tracking
    prevLivePhase: "idle" as Phase,
    liveStartClock: 0,
    liveEnv: 0,
    liveWordBorn: [] as number[],
    liveWordTexts: [] as string[],
    // In-place morph state for settling phase
    morph: null as MorphState | null,
  });

  const propsRef = useRef({
    autoPlay,
    onTranscript,
    words,
    activeText,
    polishedTranscript,
    polishedWords,
    onSettleComplete,
    variant,
    liveMode,
    livePhase,
    liveAudioLevel,
    liveAudioLevelRef,
  });
  propsRef.current = {
    autoPlay,
    onTranscript,
    words,
    activeText,
    polishedTranscript,
    polishedWords,
    onSettleComplete,
    variant,
    liveMode,
    livePhase,
    liveAudioLevel,
    liveAudioLevelRef,
  };

  const begin = useCallback((preClear: boolean, tap: number) => {
    const e = eng.current;
    e.t0 = e.clock;
    e.tl = makeTimeline(propsRef.current.words.length, tap, preClear, propsRef.current.autoPlay);
    e.spawned = 0;
    e.particles = [];
    e.reported = false;
  }, []);

  useEffect(() => {
    if (liveMode) {
      eng.current.tl = null;
      return;
    }
    if (autoPlay) begin(false, 0.55);
    else eng.current.tl = null;
  }, [autoPlay, words, begin, liveMode]);

  // Reset live word tracker if transcript is cleared & keep wordRefs trimmed
  useEffect(() => {
    wordRefs.current.length = words.length;
    if (!liveMode) return;
    if (words.length < eng.current.liveWordBorn.length && propsRef.current.livePhase === "listening") {
      eng.current.liveWordBorn = eng.current.liveWordBorn.slice(0, words.length);
      eng.current.liveWordTexts = eng.current.liveWordTexts.slice(0, words.length);
      eng.current.spawned = Math.min(eng.current.spawned, words.length);
    }
    if (textWrapRef.current && words.length > 0 && propsRef.current.livePhase === "listening") {
      textWrapRef.current.scrollTop = textWrapRef.current.scrollHeight;
    }
  }, [liveMode, words.length]);

  useEffect(() => {
    polishedWordRefs.current.length = polishedWords.length;
  }, [polishedWords.length]);

  const onPress = () => {
    if (liveMode) {
      onLiveButtonPress?.();
      return;
    }
    const e = eng.current;
    const t = e.clock - e.t0;
    const p = e.tl ? phaseAt(e.tl, t) : "idle";
    if (p === "listening" && e.tl) {
      e.tl = stopEarly(e.tl, t, propsRef.current.autoPlay);
      return;
    }
    if (p === "thinking") return;
    const hasText = p === "done" || p === "clearing";
    begin(hasText, hasText ? clearSpan(propsRef.current.words.length) + 0.25 : 0.12);
  };

  useEffect(() => {
    const card = cardRef.current;
    const canvas = canvasRef.current;
    if (!card || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const e = eng.current;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    e.reduced = mq.matches;
    const onMq = () => (e.reduced = mq.matches);
    mq.addEventListener?.("change", onMq);

    let w = 0;
    let h = 0;
    let dpr = 1;
    const resize = () => {
      const r = card.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      w = r.width;
      h = r.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = w + "px";
      canvas.style.height = h + "px";
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(card);

    const syncTheme = () => {
      const dark = document.documentElement.classList.contains("dark");
      setIsDark(dark);
      e.dark = dark;
      e.color = dark ? "236,242,255" : "45,56,148";
    };
    syncTheme();
    const themeObs = new MutationObserver(syncTheme);
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    let visible = true;
    const io = new IntersectionObserver(([en]) => (visible = en.isIntersecting));
    io.observe(card);

    let raf = 0;
    let last = performance.now();
    let lastPaint = 0;

    const moundCentre = (t: number) => w * (0.52 + 0.035 * Math.sin(t * 0.9) + 0.02 * Math.sin(t * 2.3 + 1));

    const shape = (x: number, t: number, still: boolean, boost = 0, isLiveMode = false) => {
      const c = still ? w * 0.52 : moundCentre(t);
      const dx = Math.abs(x - c) / (w * 0.33);
      const tri = dx < 1 ? (1 - dx) ** 1.15 : 0;
      const gau = Math.exp(-(((x - c) / (w * 0.15)) ** 2));
      const so = still ? w * 0.08 : w * 0.1 * Math.sin(t * 1.3 + 1);
      const sec = 0.3 * Math.exp(-(((x - c - so) / (w * 0.06)) ** 2));
      const so2 = still ? -w * 0.12 : -w * 0.14 * Math.sin(t * 0.7 + 2);
      const third = still ? 0 : 0.22 * Math.max(0, Math.sin(t * 1.9)) * Math.exp(-(((x - c - so2) / (w * 0.05)) ** 2));
      const loud = still
        ? 1
        : isLiveMode
          ? 0.34 + Math.min(0.96, boost * 1.1) + 0.07 * Math.sin(t * 7.5 + x * 0.03)
          : Math.min(
              1.32,
              0.7 +
                0.22 * (0.5 + 0.5 * Math.sin(t * 8.3)) * (0.5 + 0.5 * Math.sin(t * 2.9 + 1)) +
                0.08 * Math.sin(t * 11.3 + x * 0.035) +
                boost * 0.45
            );
      return ((0.6 * tri + 0.4 * gau + sec + third) / 1.05) * loud;
    };

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - lastPaint < 16) return; // Smooth 60 FPS during active morph, lightweight otherwise
      const minGap = e.morph?.active ? 16 : 32;
      if (now - lastPaint < minGap) return;
      lastPaint = now;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!visible || document.hidden) return;
      e.clock += dt;

      const {
        autoPlay: loop,
        words: ws,
        activeText: currLiveText,
        polishedTranscript: targetPolished,
        polishedWords: targetWords,
        onSettleComplete: finishSettle,
        variant: v,
        onTranscript: report,
        liveMode: isLive,
        livePhase: lPhase,
        liveAudioLevel: audioLvProp,
        liveAudioLevelRef: audioLvRef,
      } = propsRef.current;
      const audioLv = audioLvRef ? audioLvRef.current : audioLvProp;

      const reduced = e.reduced;
      let t = 0;
      let env = 0;

      if (isLive) {
        t = e.clock;
        const isPolishing = lPhase === "thinking" || lPhase === "polishing";
        const isSettling = lPhase === "settling";

        if (lPhase !== e.prevLivePhase) {
          if (lPhase === "listening" && e.prevLivePhase !== "listening") {
            e.liveStartClock = e.clock;
            e.spawned = 0;
            e.liveWordBorn = [];
            e.liveWordTexts = [];
            e.particles = [];
            e.morph = null;
          }
          // NOTE: Do NOT wipe landed glyph state on transition to thinking/polishing or settling!
          if (!isSettling) {
            e.morph = null;
          }
          e.prevLivePhase = lPhase;
        }
        if (lPhase !== e.phase) {
          e.phase = lPhase;
          setPhase(lPhase);
        }
        const secs = lPhase === "listening" ? Math.floor(Math.max(0, e.clock - e.liveStartClock)) : 0;
        if (secs !== e.seconds) {
          e.seconds = secs;
          setSeconds(secs);
        }

        // Calmly relax bottom mound down to a quiet flat baseline during polishing/settling
        const targetEnv = lPhase === "listening" ? 1 : isPolishing ? 0.04 : 0;
        const rate = targetEnv > e.liveEnv ? 1.8 : 3.2;
        e.liveEnv += (targetEnv - e.liveEnv) * Math.min(1, dt * rate * 2.5);
        env = e.liveEnv;

        const hasWords = ws.length > 0;
        if (idlePhRef.current) idlePhRef.current.style.opacity = lPhase === "idle" && !hasWords ? "1" : "0";
        if (listenPhRef.current) {
          if (!hasWords && isPolishing) {
            listenPhRef.current.textContent = "Polishing…";
            listenPhRef.current.style.opacity = "1";
          } else if (!hasWords && lPhase === "listening") {
            listenPhRef.current.textContent = listenLabelRef.current;
            listenPhRef.current.style.opacity = "1";
          } else {
            listenPhRef.current.style.opacity = "0";
          }
        }

        if (lPhase === "listening") {
          // Longest-common-prefix (LCP) diff so revisions never break crystallization
          let lcp = 0;
          const maxLcp = Math.min(e.liveWordTexts.length, ws.length);
          while (lcp < maxLcp && e.liveWordTexts[lcp] === ws[lcp]) lcp++;
          if (lcp < e.liveWordTexts.length) {
            e.spawned = Math.min(e.spawned, lcp);
            e.liveWordTexts = e.liveWordTexts.slice(0, lcp);
            e.liveWordBorn = e.liveWordBorn.slice(0, lcp);
          }

          // Spawn bottom-to-top particles ONLY during active listening
          const cr = card.getBoundingClientRect();
          const base = h - 6;
          while (e.spawned < ws.length) {
            const i = e.spawned;
            const el = wordRefs.current[i];
            if (!el) break;
            const r = el.getBoundingClientRect();
            if (r.width <= 0) break;
            e.spawned++;
            e.liveWordBorn[i] = t;
            e.liveWordTexts[i] = ws[i];
            if (!reduced && w > 0) {
              const tx = r.left - cr.left;
              const ty = r.top - cr.top + r.height / 2;
              const n = Math.min(26, 12 + Math.round(ws[i].length * 1.8));
              const c = moundCentre(t);
              for (let k = 0; k < n; k++) {
                const sx = c + (Math.random() - 0.5) * w * 0.13;
                const sy = base - Math.max(0.25, env) * 62 * shape(sx, t, false, audioLv, true) + 4;
                const x1 = tx + Math.random() * Math.max(8, r.width);
                const y1 = ty + (Math.random() - 0.5) * Math.max(8, r.height) * 0.7;
                e.particles.push({
                  word: i,
                  born: t + Math.random() * 0.14,
                  dur: 0.34 + Math.random() * 0.18,
                  x0: sx,
                  y0: sy,
                  cx: (sx + x1) / 2 + (Math.random() - 0.3) * 44,
                  cy: Math.min(sy, y1) - 6 - Math.random() * 22,
                  x1,
                  y1,
                  size: v === "glyph" ? 1.5 + Math.random() * 1.1 : 0.9 + Math.random() * 0.8,
                });
              }
            }
          }

          for (let i = 0; i < ws.length; i++) {
            const el = wordRefs.current[i];
            if (!el) continue;
            if (e.liveWordTexts[i] !== undefined && e.liveWordTexts[i] !== ws[i]) {
              e.liveWordTexts[i] = ws[i];
              e.liveWordBorn[i] = t - 10;
              el.style.opacity = "1";
              el.style.filter = "none";
              el.style.transform = "";
              continue;
            }
            const born = e.liveWordBorn[i] ?? 0;
            const p = reduced ? 1 : clamp01((t - born - 0.18) / 0.36);
            const op = p <= 0 ? 0.15 : 0.3 + 0.7 * smooth(p);
            const blur = reduced ? 0 : 6 * (1 - smooth(p));
            el.style.opacity = op.toFixed(3);
            el.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : "none";
            el.style.transform = "";
          }
        } else if (isPolishing) {
          // Keep all landed glyphs cleanly parked at opacity 1 with zero re-eruption
          for (let i = 0; i < ws.length; i++) {
            const el = wordRefs.current[i];
            if (!el) continue;
            el.style.opacity = "1";
            el.style.filter = "none";
            el.style.transform = "";
          }
        } else if (isSettling && targetPolished !== null) {
          const finalStr = targetPolished.trim();
          const oldStr = currLiveText.trim();

          if (!e.morph || e.morph.forText !== finalStr) {
            if (reduced) {
              e.morph = {
                active: false,
                startClock: t,
                totalDur: 0,
                unchanged: true,
                font: "",
                clipTop: 0,
                clipBottom: h,
                clipLeft: 0,
                clipRight: w,
                glyphs: [],
                reported: true,
                forText: finalStr,
              };
              finishSettle?.();
            } else if (!oldStr || oldStr === finalStr) {
              // Unchanged text: brief 120ms settle glow with parked words visible
              e.morph = {
                active: true,
                startClock: t,
                totalDur: 0.12,
                unchanged: true,
                font: "",
                clipTop: 0,
                clipBottom: h,
                clipLeft: 0,
                clipRight: w,
                glyphs: [],
                reported: false,
                forText: finalStr,
              };
            } else {
              // Ensure polished measurement spans are laid out before starting morph
              const readyNew = targetWords.length === 0 || Boolean(polishedWordRefs.current[0]);
              if (readyNew && textWrapRef.current) {
                const cr = card.getBoundingClientRect();
                const tr = textWrapRef.current.getBoundingClientRect();
                const cs = window.getComputedStyle(textWrapRef.current);
                const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
                const glyphs = buildInPlaceMorph(
                  oldStr,
                  finalStr,
                  wordRefs.current,
                  polishedWordRefs.current,
                  cr
                );
                e.morph = {
                  active: true,
                  startClock: t,
                  totalDur: 0.40,
                  unchanged: false,
                  font,
                  clipLeft: tr.left - cr.left - 12,
                  clipTop: tr.top - cr.top - 18,
                  clipRight: tr.right - cr.left + 12,
                  clipBottom: tr.bottom - cr.top + 18,
                  glyphs,
                  reported: false,
                  forText: finalStr,
                };
              }
            }
          }

          if (e.morph) {
            // Hide DOM text during active diff morph so canvas glyphs render with zero double-vision
            const hideDom = e.morph.active && !e.morph.unchanged;
            for (let i = 0; i < ws.length; i++) {
              const el = wordRefs.current[i];
              if (!el) continue;
              el.style.opacity = hideDom ? "0" : "1";
              el.style.filter = "none";
              el.style.transform = "";
            }
            const elapsed = t - e.morph.startClock;
            if (elapsed >= e.morph.totalDur && !e.morph.reported) {
              e.morph.reported = true;
              e.morph.active = false;
              finishSettle?.();
            }
          }
        }
      } else {
        // Standalone demo timeline
        let tl = e.tl;
        t = e.clock - e.t0;
        if (tl && loop && t >= tl.next) {
          begin(false, 0);
          tl = e.tl;
          t = 0;
        }
        const ph: Phase = tl ? phaseAt(tl, t) : "idle";
        if (ph !== e.phase) {
          e.phase = ph;
          setPhase(ph);
          if (ph === "done" && !e.reported) {
            e.reported = true;
            report?.(ws.join(" "));
          }
        }
        const secs = tl && ph === "listening" ? Math.floor(Math.max(0, t - tl.tap)) : 0;
        if (secs !== e.seconds) {
          e.seconds = secs;
          setSeconds(secs);
        }

        const idleOp = !tl
          ? 1
          : t < tl.tap
            ? tl.preClear
              ? 0
              : 1 - smooth((t - (tl.tap - 0.12)) / 0.12)
            : smooth((t - tl.placeholder) / 0.4);
        const firstSpawn = tl ? tl.spawns[0] ?? tl.think : 0;
        const listenOp =
          tl && t >= tl.tap && t < tl.think + 0.3
            ? smooth((t - tl.tap - 0.12) / 0.15) * (1 - smooth((t - firstSpawn - 0.05) / 0.3))
            : 0;
        if (idlePhRef.current) idlePhRef.current.style.opacity = String(idleOp);
        if (listenPhRef.current) listenPhRef.current.style.opacity = String(listenOp);

        for (let i = 0; i < ws.length; i++) {
          const el = wordRefs.current[i];
          if (!el) continue;
          let op = 0;
          let blur = 0;
          let lift = 0;
          if (tl) {
            if (t < tl.tap) {
              if (tl.preClear) {
                const c = clamp01((t - i * T.clearStagger) / T.clearDur);
                op = 1 - c;
                blur = 6 * c;
              }
            } else if (t >= tl.clear) {
              const c = clamp01((t - tl.clear - i * T.clearStagger) / T.clearDur);
              op = 1 - smooth(c);
              blur = 6 * c;
              lift = -3 * smooth(c);
            } else {
              const land = tl.spawns[i] + (reduced ? 0 : T.flight);
              const p = clamp01((t - land + 0.1) / T.resolve);
              op = reduced ? smooth(p * 2) : p <= 0 ? 0 : 0.3 + 0.7 * smooth(p);
              blur = reduced ? 0 : 7 * (1 - smooth(p));
            }
          }
          el.style.opacity = op.toFixed(3);
          el.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : "none";
          el.style.transform = lift < -0.05 ? `translateY(${lift.toFixed(2)}px)` : "";
        }

        if (buttonRef.current && tl && !reduced) {
          const k = Math.exp(-(((t - tl.tap) / 0.07) ** 2));
          buttonRef.current.style.transform = k > 0.01 ? `scale(${(1 - 0.08 * k).toFixed(3)})` : "";
        }

        if (tl) {
          if (t >= tl.tap && t < tl.done) {
            env = smooth((t - tl.tap - 0.05) / 1.0) * (1 - 0.76 * smooth((t - tl.fall) / 1.1));
          } else if (t >= tl.done) {
            env = 0.24 * (1 - smooth((t - tl.done) / 0.6));
          }

          if (!reduced) {
            const base = h - 6;
            while (e.spawned < ws.length && t >= tl.spawns[e.spawned]) {
              const i = e.spawned++;
              const el = wordRefs.current[i];
              if (!el) continue;
              const cr = card.getBoundingClientRect();
              const r = el.getBoundingClientRect();
              const tx = r.left - cr.left;
              const ty = r.top - cr.top + r.height / 2;
              const n = Math.min(30, 14 + Math.round(ws[i].length * 2));
              const c = moundCentre(t);
              for (let k = 0; k < n; k++) {
                const sx = c + (Math.random() - 0.5) * w * 0.13;
                const sy = base - env * 62 * shape(sx, t, false) + 4;
                const x1 = tx + Math.random() * r.width;
                const y1 = ty + (Math.random() - 0.5) * r.height * 0.7;
                e.particles.push({
                  word: i,
                  born: tl.spawns[i] + Math.random() * 0.3,
                  dur: 0.42 + Math.random() * 0.22,
                  x0: sx,
                  y0: sy,
                  cx: (sx + x1) / 2 + (Math.random() - 0.3) * 50,
                  cy: Math.min(sy, y1) - 6 - Math.random() * 26,
                  x1,
                  y1,
                  size: v === "glyph" ? 1.5 + Math.random() * 1.1 : 0.9 + Math.random() * 0.8,
                });
              }
            }
          }
        }
      }

      // ---- Canvas ----
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (w === 0) return;

      const col = e.color;
      const still = reduced;
      const base = h - 6;
      const boost = isLive ? audioLv : 0;

      if (env > 0.005) {
        if (v === "glyph") {
          const cw = 5.0;
          const rh = 7.6;
          const cols = Math.floor((w - 8) / cw);
          const x0 = (w - cols * cw) / 2;
          const rows = 12;
          if (e.chars.length !== cols * rows) e.chars = new Array(cols * rows).fill("");
          ctx.font = `500 7.8px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          const c = still ? w * 0.52 : moundCentre(t);
          for (let ci = 0; ci < cols; ci++) {
            const x = x0 + (ci + 0.5) * cw;
            const hp = env * 62 * shape(x, t, still, boost, isLive);
            const floor = env * Math.exp(-(((x - c) / (w * 0.33)) ** 8));
            for (let r = 0; r < rows; r++) {
              const yc = r * rh + rh / 2;
              const d = hp - yc;
              let lv = d > 0 ? clamp01(d / (30 * Math.max(0.45, env)) + 0.3) : -1;
              if (r === 0 && floor > 0.2) lv = Math.max(lv, 0.18 + 0.3 * floor);
              let alpha: number;
              if (lv < 0) {
                if (d < -14 || still || Math.abs(x - c) > w * 0.34) continue;
                const idx = ci * rows + r;
                const seed = Math.sin(idx * 12.9898 + Math.floor(t * 9) * 78.233) * 43758.5453;
                if (seed - Math.floor(seed) > 0.1 * env) continue;
                lv = 0.05;
                alpha = 0.32 * env;
              } else {
                const n = still ? 0.7 : hn(ci, r, Math.floor(t * 12));
                if (r > 0 && n < 0.1 * (1 - lv)) continue;
                lv = clamp01(lv * (0.75 + 0.4 * n));
                alpha = (0.22 + 0.78 * lv) * Math.min(1, env * 3);
              }
              const idx = ci * rows + r;
              if (!e.chars[idx] || (!still && Math.random() < 0.32)) e.chars[idx] = pickChar(lv);
              ctx.fillStyle = `rgba(${col},${alpha.toFixed(3)})`;
              ctx.fillText(e.chars[idx], x, base - yc + 2);
            }
          }
        } else {
          const pitch = 4.8;
          const cols = Math.floor((w - 8) / pitch);
          const x0 = (w - cols * pitch) / 2;
          const rows = 18;
          const c = still ? w * 0.52 : moundCentre(t);
          for (let ci = 0; ci < cols; ci++) {
            const x = x0 + (ci + 0.5) * pitch;
            const hp = env * 62 * shape(x, t, still, boost, isLive);
            const floor = env * Math.exp(-(((x - c) / (w * 0.33)) ** 8));
            for (let r = 0; r < rows; r++) {
              const yc = r * pitch + pitch / 2;
              const d = hp - yc;
              let lv = d > 0 ? clamp01(d / (30 * Math.max(0.45, env)) + 0.12) : -1;
              if (r === 0 && floor > 0.2) lv = Math.max(lv, 0.1 + 0.35 * floor * (0.6 + 0.4 * Math.sin(ci * 1.7 + t * 6)));
              let rad: number;
              let alpha: number;
              if (lv < 0) {
                if (d < -10 || still || Math.abs(x - c) > w * 0.34) continue;
                const seed = Math.sin((ci * rows + r) * 12.9898 + Math.floor(t * 9) * 78.233) * 43758.5453;
                if (seed - Math.floor(seed) > 0.12 * env) continue;
                rad = 0.5;
                alpha = 0.35 * env;
              } else {
                const n = still ? 0.7 : hn(ci, r, Math.floor(t * 12));
                if (r > 0 && n < 0.34 * (1 - lv)) continue;
                const q = clamp01(lv * (0.3 + 0.95 * n));
                rad = 0.45 + 1.75 * q ** 1.25;
                alpha = (0.3 + 0.7 * q) * Math.min(1, env * 3);
              }
              ctx.fillStyle = `rgba(${col},${alpha.toFixed(3)})`;
              ctx.beginPath();
              ctx.arc(x, base - yc + 2, rad, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
      }

      // ---- In-flight bottom-to-top particles (active listening / demo) ----
      if (!reduced && e.particles.length > 0) {
        const at = (p: Particle, u: number) => {
          const q = easeInOutCubic(u);
          const a = 1 - q;
          return [a * a * p.x0 + 2 * a * q * p.cx + q * q * p.x1, a * a * p.y0 + 2 * a * q * p.cy + q * q * p.y1];
        };
        const keep: Particle[] = [];
        for (const p of e.particles) {
          const age = t - p.born;
          if (age < 0) {
            keep.push(p);
            continue;
          }
          const u = age / p.dur;
          if (u > 1.45) continue;
          keep.push(p);
          const fade = u <= 1 ? 1 : 1 - (u - 1) / 0.45;
          const [x, y] = at(p, Math.min(1, u));
          const jx = u > 1 ? (Math.random() - 0.5) * 1.6 : 0;
          const jy = u > 1 ? (Math.random() - 0.5) * 1.6 : 0;
          if (u > 0.04 && u < 1) {
            const [bx, by] = at(p, Math.max(0, u - 0.07));
            const g = ctx.createLinearGradient(bx, by, x, y);
            g.addColorStop(0, `rgba(${col},0)`);
            g.addColorStop(1, `rgba(${col},${(0.4 * fade).toFixed(3)})`);
            ctx.strokeStyle = g;
            ctx.lineWidth = p.size * 0.7;
            ctx.beginPath();
            ctx.moveTo(bx, by);
            ctx.lineTo(x, y);
            ctx.stroke();
          }
          ctx.fillStyle = `rgba(${col},${(0.95 * fade).toFixed(3)})`;
          if (v === "glyph") ctx.fillRect(x + jx - p.size / 2, y + jy - p.size / 2, p.size, p.size);
          else {
            ctx.beginPath();
            ctx.arc(x + jx, y + jy, p.size, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        e.particles = keep;
      }

      // ---- In-place settling morph glyphs (NO bottom mound re-launch!) ----
      if (!reduced && e.morph && e.morph.active && !e.morph.unchanged && e.morph.glyphs.length > 0) {
        const m = e.morph;
        const elapsed = Math.max(0, t - m.startClock);
        ctx.save();
        ctx.beginPath();
        ctx.rect(m.clipLeft, m.clipTop, m.clipRight - m.clipLeft, m.clipBottom - m.clipTop);
        ctx.clip();
        ctx.font = m.font || `14px sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";

        for (const g of m.glyphs) {
          const localAge = elapsed - g.delay;
          if (g.kind === "glide") {
            const u = easeOutCubic(localAge / g.dur);
            const x = g.x0 + (g.x1 - g.x0) * u;
            const y = g.y0 + (g.y1 - g.y0) * u;
            const drawChar = u < 0.45 ? g.fromCh : g.ch;
            ctx.fillStyle = `rgba(${col},1)`;
            ctx.fillText(drawChar, x, y);
          } else if (g.kind === "punct_in") {
            if (localAge <= 0) continue;
            const u = easeOutCubic(localAge / g.dur);
            const inv = 1 - u;
            const x = g.x1 + Math.cos(g.angle + u * 2.2) * g.radius * inv;
            const y = g.y1 + Math.sin(g.angle + u * 2.2) * g.radius * inv;
            ctx.fillStyle = `rgba(${col},${u.toFixed(3)})`;
            ctx.fillText(g.ch, x, y);
          } else if (g.kind === "dissolve") {
            const u = clamp01(localAge / g.dur);
            if (u >= 1) continue;
            const ease = smooth(u);
            const swirlX = g.ox + (g.x0 - g.ox) * (1 - ease * 0.55) + Math.cos(g.angle + ease * 2.6) * g.radius * ease;
            const swirlY = g.oy + (g.y0 - g.oy) * (1 - ease * 0.55) + Math.sin(g.angle + ease * 2.6) * g.radius * ease;
            const alpha = (1 - ease) * 0.92;
            ctx.fillStyle = `rgba(${col},${alpha.toFixed(3)})`;
            if (ease > 0.42) {
              ctx.fillRect(swirlX, swirlY - 1, 2.2, 2.2);
            } else {
              ctx.fillText(g.ch, swirlX, swirlY);
            }
          } else if (g.kind === "replace") {
            if (localAge < 0) continue;
            const u = clamp01(localAge / g.dur);
            const q = easeInOutCubic(u);
            const a = 1 - q;
            const x = a * a * g.x0 + 2 * a * q * g.cx + q * q * g.x1;
            const y = a * a * g.y0 + 2 * a * q * g.cy + q * q * g.y1;
            const alpha = 0.25 + 0.75 * smooth(Math.min(1, u * 1.4));

            // Brief glyph-scramble / ink-settle locking cleanly onto the final letter
            let drawChar = g.ch;
            if (u < 0.56) {
              const step = Math.floor(elapsed * 26);
              const idx = Math.floor(hn(g.seed, step, 3.7) * SCRAMBLE_CHARS.length);
              drawChar = SCRAMBLE_CHARS[idx];
            }
            if (u > 0.06 && u < 0.85) {
              const glowAlpha = Math.sin(u * Math.PI) * 0.35;
              ctx.fillStyle = `rgba(${col},${glowAlpha.toFixed(3)})`;
              ctx.fillRect(x, y - 0.8, 2.4, 2.4);
            }
            ctx.fillStyle = `rgba(${col},${alpha.toFixed(3)})`;
            ctx.fillText(drawChar, x, y);
          }
        }
        ctx.restore();
      }
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      themeObs.disconnect();
      mq.removeEventListener?.("change", onMq);
    };
  }, [begin]);

  const isPolishingPhase = phase === "thinking" || phase === "polishing";
  const live = phase === "listening" || isPolishingPhase;
  const statusRef = useRef("0:00");
  if (isPolishingPhase) statusRef.current = "Polishing…";
  else if (phase === "listening") {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    statusRef.current = `${mins}:${String(secs).padStart(2, "0")}`;
  }
  const status = statusRef.current;
  const label =
    phase === "listening"
      ? "Stop dictation"
      : isPolishingPhase
        ? "Polishing"
        : phase === "settling"
          ? "Settling"
          : "Start dictation";

  const icon = (on: boolean) =>
    `absolute inset-0 grid place-items-center transition-[opacity,transform] motion-reduce:transition-none ${
      on ? "opacity-100 scale-100 duration-200 delay-[120ms]" : "opacity-0 scale-75 duration-[140ms] delay-0"
    }`;

  const tokenStyle: CSSProperties = isDark
    ? ({
        "--color-background": "#0b0b0b",
        "--color-foreground": "#f4f4f8",
        "--color-muted-foreground": "#9a9cb4",
        colorScheme: "dark",
      } as CSSProperties)
    : ({
        "--color-background": "#f5f6ff",
        "--color-foreground": "#14162e",
        "--color-muted-foreground": "#525880",
        colorScheme: "light",
      } as CSSProperties);

  const fgColor = isDark ? "#f4f6ff" : "#14162e";
  const mutedColor = isDark ? "rgba(182, 194, 232, 0.72)" : "rgba(56, 66, 118, 0.72)";

  const cardEl = (
    <div
      ref={cardRef}
      className={embedded ? `relative h-full w-full overflow-hidden ${className}` : "relative w-full overflow-hidden"}
      style={
        embedded
          ? {
              ...tokenStyle,
              color: fgColor,
              background: "transparent",
            }
          : {
              ...tokenStyle,
              maxWidth: 440,
              height: 136,
              color: fgColor,
              borderRadius: 22,
              background: "color-mix(in oklab, var(--color-foreground) 7%, var(--color-background))",
              boxShadow:
                "inset 0 1px 0 color-mix(in oklab, var(--color-foreground) 6%, transparent), 0 0 0 1px rgba(180, 204, 255, 0.20), 0 24px 48px -16px color-mix(in oklab, black 45%, transparent)",
            }
      }
    >
      <div
        ref={textWrapRef}
        className={`no-scrollbar absolute overflow-y-auto select-none ${
          liveMode && isPolishingPhase && words.length > 0 ? "gmv-polish-sheen motion-reduce:animate-none" : ""
        }`}
        style={{ left: 18, top: 15, right: 92, fontSize: 14, lineHeight: "19.5px", maxHeight: 78 }}
        aria-live="polite"
      >
        {liveMode ? (
          words.length === 0 ? (
            <span
              className="pointer-events-none block whitespace-nowrap"
              style={{ color: mutedColor, opacity: 1 }}
            >
              {isPolishingPhase ? "Polishing…" : listeningLabel}
            </span>
          ) : (
            <p className="relative m-0" style={{ color: fgColor }}>
              {words.map((wd, i) => (
                <Fragment key={i}>
                  <span
                    ref={(el) => {
                      wordRefs.current[i] = el;
                    }}
                    className="inline-block"
                    style={{ opacity: phase === "listening" ? 0 : 1 }}
                  >
                    {wd}
                  </span>
                  {i < words.length - 1 ? " " : null}
                </Fragment>
              ))}
            </p>
          )
        ) : (
          <>
            <span
              ref={idlePhRef}
              aria-hidden={phase !== "idle"}
              className="pointer-events-none absolute left-0 top-0 whitespace-nowrap"
              style={{ opacity: 1, color: mutedColor }}
            >
              {placeholder}
            </span>
            <span
              ref={listenPhRef}
              aria-hidden
              className="pointer-events-none absolute left-0 top-0 whitespace-nowrap"
              style={{ opacity: 0, color: mutedColor }}
            >
              {listeningLabel}
            </span>
            <p className="relative m-0" style={{ color: fgColor }}>
              {words.map((wd, i) => (
                <Fragment key={i}>
                  <span
                    ref={(el) => {
                      wordRefs.current[i] = el;
                    }}
                    className="inline-block"
                    style={{ opacity: 0 }}
                  >
                    {wd}
                  </span>
                  {i < words.length - 1 ? " " : null}
                </Fragment>
              ))}
            </p>
          </>
        )}

        {/* Hidden exact-geometry layout mirror for measuring final polished character positions */}
        {liveMode && polishedTranscript !== null && polishedWords.length > 0 && (
          <p
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 m-0 opacity-0"
            style={{ color: fgColor }}
          >
            {polishedWords.map((wd, i) => (
              <Fragment key={i}>
                <span
                  ref={(el) => {
                    polishedWordRefs.current[i] = el;
                  }}
                  className="inline-block"
                >
                  {wd}
                </span>
                {i < polishedWords.length - 1 ? " " : null}
              </Fragment>
            ))}
          </p>
        )}
      </div>

      <div
        aria-hidden
        className={`pointer-events-none absolute inset-x-4 bottom-0 h-14 rounded-full transition-opacity duration-300 ${
          isPolishingPhase || phase === "settling" ? "opacity-15" : "opacity-55"
        }`}
        style={{
          background: isDark
            ? "radial-gradient(ellipse at center bottom, rgba(175, 200, 255, 0.22), transparent 72%)"
            : "radial-gradient(ellipse at center bottom, rgba(59, 82, 254, 0.14), transparent 72%)",
        }}
      />
      <canvas
        ref={canvasRef}
        aria-hidden
        className="pointer-events-none absolute left-0 top-0"
      />

      {/* Single crisp status badge (timer during listening, "Polishing…" during polish) */}
      <div
        className={`absolute flex items-center gap-[5px] transition-opacity duration-300 motion-reduce:transition-none ${
          live ? "opacity-100" : "opacity-0"
        }`}
        style={{ right: 19, top: 15, height: 19.5, fontSize: 11, fontVariantNumeric: "tabular-nums", color: mutedColor }}
        aria-hidden={!live}
      >
        <span
          className={`block rounded-full ${isPolishingPhase ? "gmv-pulse motion-reduce:animate-none" : ""}`}
          style={{ background: fgColor, width: 5, height: 5 }}
        />
        <span>{status}</span>
      </div>

      <button
        ref={buttonRef}
        type="button"
        onClick={onPress}
        aria-label={label}
        className="absolute grid place-items-center rounded-full outline-none transition-[background-color] duration-200 focus-visible:ring-2 focus-visible:ring-white/40 active:scale-95 motion-reduce:transition-none"
        style={{
          right: 14,
          bottom: 21,
          width: 41,
          height: 41,
          background: isDark
            ? "rgba(244, 246, 255, 0.14)"
            : "rgba(45,56,148,0.12)",
          color: fgColor,
        }}
      >
        <span className={icon(!live)}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="9" y="2.5" width="6" height="12" rx="3" />
            <path d="M5 11a7 7 0 0 0 14 0" />
            <path d="M12 18v3.5" />
          </svg>
        </span>
        <span className={icon(phase === "listening")}>
          <span className="block" style={{ background: fgColor, width: 11, height: 11, borderRadius: 2.5 }} />
        </span>
        <span className={icon(isPolishingPhase)}>
          <span className="flex gap-[3px]">
            {[0, 1, 2].map((d) => (
              <span key={d} className="block rounded-full" style={{ background: fgColor, width: 3.5, height: 3.5 }} />
            ))}
          </span>
        </span>
      </button>

      <style>{`
        @keyframes gmv-pulse { 0%, 100% { opacity: 1 } 50% { opacity: 0.3 } }
        @keyframes gmv-polish-sheen {
          0%, 100% { opacity: 1; filter: brightness(1); }
          50% { opacity: 0.78; filter: brightness(1.16); }
        }
        .gmv-pulse { animation: gmv-pulse 1.1s ease-in-out infinite; }
        .gmv-polish-sheen { animation: gmv-polish-sheen 1.45s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) {
          .gmv-pulse, .gmv-polish-sheen { animation: none; }
        }
      `}</style>
    </div>
  );

  if (embedded) {
    return cardEl;
  }

  if (compact) {
    return <div className={`inline-block w-full max-w-[440px] ${className}`}>{cardEl}</div>;
  }

  return (
    <div
      className={`flex w-full items-center justify-center p-6 ${className}`}
      style={{
        minHeight: height,
        background: isDark ? "#050410" : "#eef0ff",
      }}
    >
      {cardEl}
    </div>
  );
}
