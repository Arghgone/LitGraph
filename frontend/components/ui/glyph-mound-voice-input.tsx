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
  livePhase?: "idle" | "listening" | "thinking" | "done";
  liveTranscript?: string;
  liveAudioLevel?: number;
  liveAudioLevelRef?: React.MutableRefObject<number>;
  onLiveButtonPress?: () => void;
  /** When true, renders only the 440x136 card without a fullscreen wrapper. */
  compact?: boolean;
  /** When true, renders transparently as an absolute overlay inside the parent composer box. */
  embedded?: boolean;
}

type Phase = "idle" | "listening" | "thinking" | "done" | "clearing";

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

const TIER_FAINT = ".,:;~-=+'";
const TIER_LOW = "()/|1?ijltfrxvnuczj";
const TIER_MID = "JUYXCLQ0Zmwqpdbkhao";
const TIER_HIGH = "*#%&8$BMW@";

function pickChar(v: number) {
  const tier = v < 0.12 ? TIER_FAINT : v < 0.38 ? TIER_LOW : v < 0.62 ? TIER_MID : TIER_HIGH;
  return tier[(Math.random() * tier.length) | 0];
}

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
  liveAudioLevel = 0,
  liveAudioLevelRef,
  onLiveButtonPress,
  compact = false,
  embedded = false,
}: GlyphMoundVoiceInputProps) {
  const activeText = liveMode ? liveTranscript : phrase;
  const words = useMemo(() => activeText.trim().split(/[ \t\r\n]+/).filter(Boolean), [activeText]);
  const [isDark, setIsDark] = useState(true);

  const cardRef = useRef<HTMLDivElement>(null);
  const textWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wordRefs = useRef<(HTMLSpanElement | null)[]>([]);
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
  });

  const propsRef = useRef({
    autoPlay,
    onTranscript,
    words,
    variant,
    liveMode,
    livePhase,
    liveAudioLevel,
    liveAudioLevelRef,
  });
  propsRef.current = { autoPlay, onTranscript, words, variant, liveMode, livePhase, liveAudioLevel, liveAudioLevelRef };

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
    if (words.length < eng.current.liveWordBorn.length) {
      eng.current.liveWordBorn = eng.current.liveWordBorn.slice(0, words.length);
      eng.current.liveWordTexts = eng.current.liveWordTexts.slice(0, words.length);
      eng.current.spawned = Math.min(eng.current.spawned, words.length);
    }
    if (textWrapRef.current && words.length > 0) {
      textWrapRef.current.scrollTop = textWrapRef.current.scrollHeight;
    }
  }, [liveMode, words.length]);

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
      if (now - lastPaint < 32) return; // ~30 FPS cap: leaves CPU headroom for Whisper partials
      lastPaint = now;
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!visible || document.hidden) return;
      e.clock += dt;

      const {
        autoPlay: loop,
        words: ws,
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
        if (lPhase !== e.prevLivePhase) {
          if (lPhase === "listening") {
            e.liveStartClock = e.clock;
            e.spawned = 0;
            e.liveWordBorn = [];
            e.particles = [];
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

        const targetEnv = lPhase === "listening" ? 1 : lPhase === "thinking" ? 0.24 : 0;
        const rate = targetEnv > e.liveEnv ? 1.8 : 2.6;
        e.liveEnv += (targetEnv - e.liveEnv) * Math.min(1, dt * rate * 2.5);
        env = e.liveEnv;

        const hasWords = ws.length > 0;
        if (idlePhRef.current) idlePhRef.current.style.opacity = lPhase === "idle" && !hasWords ? "1" : "0";
        if (listenPhRef.current) {
          if (!hasWords && lPhase === "thinking") {
            listenPhRef.current.textContent = "Transcribing locally…";
            listenPhRef.current.style.opacity = "1";
          } else if (!hasWords && lPhase === "listening") {
            listenPhRef.current.textContent = listenLabelRef.current;
            listenPhRef.current.style.opacity = "1";
          } else {
            listenPhRef.current.style.opacity = "0";
          }
        }

        // Longest-common-prefix (LCP) diff so Whisper revising an earlier word never breaks crystallization
        let lcp = 0;
        const maxLcp = Math.min(e.liveWordTexts.length, ws.length);
        while (lcp < maxLcp && e.liveWordTexts[lcp] === ws[lcp]) lcp++;
        if (lcp < e.liveWordTexts.length) {
          e.spawned = Math.min(e.spawned, lcp);
          e.liveWordTexts = e.liveWordTexts.slice(0, lcp);
          e.liveWordBorn = e.liveWordBorn.slice(0, lcp);
        }

        // Spawn particles only for genuinely new suffix words (wait until word span is laid out!)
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

        // Resolve each live word as its particles arrive; if an interim word updates in-place, show immediately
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
      } else {
        // Standalone ditto demo timeline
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

      // ---- Particles ----
      if (!reduced && e.particles.length > 0) {
        const at = (p: Particle, u: number) => {
          const q = u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2;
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

      // Software ctx.filter blur removed; GPU drop-shadow on <canvas> handles glow cleanly at <10% CPU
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

  const live = phase === "listening" || phase === "thinking";
  const statusRef = useRef("0:00");
  if (phase === "thinking") statusRef.current = "thinking";
  else if (phase === "listening") {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    statusRef.current = `${mins}:${String(secs).padStart(2, "0")}`;
  }
  const status = statusRef.current;
  const label = phase === "listening" ? "Stop dictation" : phase === "thinking" ? "Transcribing" : "Start dictation";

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
        className="no-scrollbar absolute overflow-y-auto select-none"
        style={{ left: 18, top: 15, right: 92, fontSize: 14, lineHeight: "19.5px", maxHeight: 78 }}
        aria-live="polite"
      >
        {liveMode ? (
          words.length === 0 ? (
            <span
              className="pointer-events-none block whitespace-nowrap"
              style={{ color: mutedColor, opacity: 1 }}
            >
              {phase === "thinking" ? "Transcribing locally…" : listeningLabel}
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
                    style={{ opacity: 0 }}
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
      </div>

      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-4 bottom-0 h-14 rounded-full opacity-55"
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

      <div
        className={`absolute flex items-center gap-[5px] transition-opacity duration-300 motion-reduce:transition-none ${
          live ? "opacity-100" : "opacity-0"
        }`}
        style={{ right: 19, top: 15, height: 19.5, fontSize: 11, fontVariantNumeric: "tabular-nums", color: mutedColor }}
        aria-hidden={!live}
      >
        <span
          className={`block rounded-full ${status === "thinking" ? "gmv-pulse motion-reduce:animate-none" : ""}`}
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
        <span className={icon(phase === "thinking")}>
          <span className="flex gap-[3px]">
            {[0, 1, 2].map((d) => (
              <span key={d} className="block rounded-full" style={{ background: fgColor, width: 3.5, height: 3.5 }} />
            ))}
          </span>
        </span>
      </button>

      <style>{`
        @keyframes gmv-pulse { 0%, 100% { opacity: 1 } 50% { opacity: 0.3 } }
        .gmv-pulse { animation: gmv-pulse 1.1s ease-in-out infinite; }
        @media (prefers-reduced-motion: reduce) { .gmv-pulse { animation: none; } }
      `}</style>
    </div>
  );

  if (embedded) {
    return cardEl;
  }

  if (compact) {
    return <div className={`w-full max-w-[440px] ${className}`}>{cardEl}</div>;
  }

  return (
    <div
      className={`relative flex w-full items-center justify-center px-4 ${className}`}
      style={{ ...tokenStyle, width: "100%", height, minHeight: 200, background: "var(--color-background)" }}
    >
      {cardEl}
    </div>
  );
}
