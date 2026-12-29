"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUp, BookOpen, Bookmark, Check, ChevronDown, ChevronUp, Copy, EyeOff, FileCheck2, Loader2, Mic, Network, Paperclip, Pencil, Sparkles, Square, SquarePen, Volume2 } from "lucide-react";

import { exportAudit, getVoiceStatus, synthesizeSpeechOffline, transcribeAudioOffline, warmupOfflineStt, type CorpusItem, type EvidenceRecord, type VoiceStatus } from "@/lib/api";
import {
  preloadTinyAsr,
  splitSpeechChunks,
  stabilizePartialTranscript,
  startOfflineMicRecorder,
  startTinyAsrRecorder,
  startWebSocketStreamingRecorder,
  type OfflineRecorderHandle,
  type TinyAsrRecorderHandle,
  type WebSocketStreamingRecorderHandle,
} from "@/lib/offline-audio";
import { soundFX } from "@/lib/sound";
import { buildDynamicGreeting } from "@/lib/profile-store";
import type { ChatMessage } from "@/lib/ui-types";
import { ThermalOrb } from "@/components/thermal-orb";
import GlyphMoundVoiceInput from "@/components/ui/glyph-mound-voice-input";
import { ConversationMinimap } from "@/components/conversation-minimap";
import {
  CITATION_REGEX,
  CitationPill,
  cleanPaperFilename,
  extractCitationMatch,
  GuardrailBanner,
  normalizeMarkdownForDisplay,
  usePacedReveal,
} from "@/components/ink-stream-text";

export interface ChatPanelProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  liveMessageIds?: Set<string>;
  libraryMessageIds?: Set<string>;
  corpusCount: number;
  corpus?: CorpusItem[];
  bootPhase?: "load" | "unify" | "reveal" | "handoff" | "done";
  activePdfPaperId?: string | null;
  activePdfPage?: number | null;
  composerDocked: boolean;
  composerAirborne?: boolean;
  composerStandby?: boolean;
  hideComposerForBgIngest?: boolean;
  composerShellRef?: React.RefObject<HTMLDivElement | null>;
  llmActive: boolean;
  wakingLlm?: boolean;
  backendReady?: boolean;
  hideEmptyState?: boolean;
  ingestBackgrounded?: boolean;
  hideTopRightPill?: boolean;
  hideOrb?: boolean;
  orbFromRectRef?: React.MutableRefObject<DOMRect | null>;
  incognito?: boolean;
  profileName?: string;
  activeWorkspace?: string;
  ttsVoice?: string;
  sttModel?: string;
  autoReadReplies?: boolean;
  onNewChat?: () => void;
  onToggleIncognito?: () => void;
  pinnedFindingIds?: Set<string>;
  onTogglePinFinding?: (msg: ChatMessage, userQuery: string) => void;
  onStageFiles?: (files: File[]) => void;
  onSend: (query: string) => void;
  onStop: () => void;
  onWakeLlm?: () => void;
  draftQuote?: { id: number; text: string } | null;
  onAskFromSelection?: (formattedQuote: string) => void;
  onEditLastPrompt?: (userMsgId: string, updatedQuery: string) => void;
  onCitationClick: (
    paperId: string,
    page: number,
    fromRect: DOMRect,
    quote?: string,
    record?: EvidenceRecord
  ) => void;
}

export const REFUSAL_TEXT_RE =
  /do not contain enough evidence|cannot provide a reliable response|no grounded evidence matched|not enough evidence in the (?:provided|loaded) documents|does not (?:mention|contain|address)/i;

const PLACEHOLDERS = [
  "Compare methodologies across loaded papers…",
  "Extract key metrics with exact page citations…",
  "Trace shared references between two papers…",
  "Verify a formula or claim against the corpus…",
];

const STARTER_CHIPS = [
  "Summarize the core contribution of each loaded paper with page citations.",
  "Compare experimental results and evaluation metrics across the corpus.",
  "Which papers share common references or foundational mechanisms?",
];

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];

function formatSourcePaperLabel(rawId: string): string {
  const clean = (rawId || "").replace(/\.pdf$/i, "").trim();
  if (!clean) return "paper";
  return clean.length > 18 ? `${clean.slice(0, 17)}…` : clean;
}

function useLiveVoiceDictation(
  onCommit: (spoken: string) => void,
  disabled: boolean,
  sttModel = "tinyasr",
  activePaperId?: string | null,
  streamingAvailable = false,
  tinyAsrAvailable = false,
  activePaperAcronyms: string[] = []
) {
  const activePaperIdRef = useRef(activePaperId);
  activePaperIdRef.current = activePaperId;
  const streamingAvailableRef = useRef(streamingAvailable);
  streamingAvailableRef.current = streamingAvailable;
  const tinyAsrAvailableRef = useRef(tinyAsrAvailable);
  tinyAsrAvailableRef.current = tinyAsrAvailable;
  const activePaperAcronymsRef = useRef(activePaperAcronyms);
  activePaperAcronymsRef.current = activePaperAcronyms;
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [polishing, setPolishing] = useState(false);
  const [settling, setSettling] = useState(false);
  const [polishedTranscript, setPolishedTranscript] = useState<string | null>(null);
  const [transcript, setTranscript] = useState("");
  const audioLevelRef = useRef(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFinalCommitRef = useRef("");
  const isHybridSessionRef = useRef(false);

  const showTransientError = useCallback((msg: string) => {
    setErrorMsg(msg);
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    errorTimerRef.current = setTimeout(() => setErrorMsg(null), 4200);
  }, []);

  const recorderRef = useRef<OfflineRecorderHandle | null>(null);
  const wsRecorderRef = useRef<WebSocketStreamingRecorderHandle | null>(null);
  const tinyAsrRecorderRef = useRef<TinyAsrRecorderHandle | null>(null);
  const finalAbortRef = useRef<AbortController | null>(null);
  const stoppingVoiceRef = useRef(false);
  const stopGenRef = useRef(0);
  const latestPartialRef = useRef("");
  const prevRawPartialRef = useRef("");
  const prevDisplayedPartialRef = useRef("");
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const sttModelRef = useRef(sttModel);
  sttModelRef.current = sttModel;

  useEffect(() => {
    setSupported(Boolean(navigator.mediaDevices?.getUserMedia));
    return () => {
      if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      finalAbortRef.current?.abort();
      wsRecorderRef.current?.cancel();
      wsRecorderRef.current = null;
      tinyAsrRecorderRef.current?.cancel();
      tinyAsrRecorderRef.current = null;
      recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  const resetVoiceOverlay = useCallback(() => {
    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    stoppingVoiceRef.current = false;
    isHybridSessionRef.current = false;
    pendingFinalCommitRef.current = "";
    latestPartialRef.current = "";
    prevRawPartialRef.current = "";
    prevDisplayedPartialRef.current = "";
    audioLevelRef.current = 0;
    setTranscript("");
    setPolishedTranscript(null);
    setListening(false);
    setThinking(false);
    setPolishing(false);
    setSettling(false);
  }, []);

  const completeSettle = useCallback(() => {
    const finalText = pendingFinalCommitRef.current.trim();
    if (finalText) {
      pendingFinalCommitRef.current = "";
      onCommitRef.current(finalText);
      setErrorMsg(null);
    }
    resetVoiceOverlay();
  }, [resetVoiceOverlay]);

  const forceExitThinking = useCallback((commitPartial: boolean) => {
    stopGenRef.current += 1;
    finalAbortRef.current?.abort();
    finalAbortRef.current = null;
    if (wsRecorderRef.current) {
      wsRecorderRef.current.cancel();
      wsRecorderRef.current = null;
    }
    if (tinyAsrRecorderRef.current) {
      tinyAsrRecorderRef.current.cancel();
      tinyAsrRecorderRef.current = null;
    }
    if (recorderRef.current) {
      recorderRef.current.cancel();
      recorderRef.current = null;
    }
    const partial = (pendingFinalCommitRef.current || latestPartialRef.current).trim();
    pendingFinalCommitRef.current = "";
    if (commitPartial && partial) {
      onCommitRef.current(partial);
      setErrorMsg(null);
    }
    resetVoiceOverlay();
  }, [resetVoiceOverlay]);

  const stop = useCallback(async (discard = false) => {
    if (discard) {
      forceExitThinking(false);
      return;
    }
    if (stoppingVoiceRef.current) return;
    stoppingVoiceRef.current = true;
    const myGen = ++stopGenRef.current;

    // TinyASR WASM Worker path (continuous listening -> polishing -> settling morph)
    const taRec = tinyAsrRecorderRef.current;
    if (taRec) {
      audioLevelRef.current = 0;
      const currentDraft = (prevDisplayedPartialRef.current || latestPartialRef.current).trim();
      setListening(false);
      setPolishing(true);
      setThinking(true);
      try {
        const stopped = await taRec.stop();
        if (stopGenRef.current !== myGen) return;
        tinyAsrRecorderRef.current = null;
        const finalText = (stopped.text || latestPartialRef.current).trim();
        if (!finalText) {
          resetVoiceOverlay();
          showTransientError(
            stopped.peak < 0.0005 || stopped.durationSec < 0.15
              ? "No mic audio detected — check Settings → Voice → Microphone"
              : "Could not hear clear speech — try speaking closer to the mic"
          );
          return;
        }
        const reduced =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        const unchanged = !currentDraft || finalText === currentDraft;
        if (reduced || unchanged) {
          onCommitRef.current(finalText);
          setErrorMsg(null);
          resetVoiceOverlay();
          return;
        }
        pendingFinalCommitRef.current = finalText;
        setPolishing(false);
        setThinking(false);
        setPolishedTranscript(finalText);
        setSettling(true);
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = setTimeout(() => {
          if (stopGenRef.current === myGen) completeSettle();
        }, 650);
      } catch (err) {
        if (stopGenRef.current === myGen) {
          tinyAsrRecorderRef.current = null;
          const fallback = latestPartialRef.current.trim();
          if (fallback) {
            onCommitRef.current(fallback);
            setErrorMsg(null);
          } else {
            showTransientError(err instanceof Error ? err.message : "TinyASR transcription failed");
          }
          resetVoiceOverlay();
        }
      }
      return;
    }

    // WebSocket Zipformer path: 0ms commit in pure "zipformer" mode, or continuous
    // listening -> polishing -> settling in-place morph in Hybrid "auto" mode.
    const wsRec = wsRecorderRef.current;
    if (wsRec) {
      const hybrid = isHybridSessionRef.current;
      audioLevelRef.current = 0;
      setListening(false);
      if (hybrid) {
        // Keep GlyphMoundVoiceInput continuously mounted with zero gap frame!
        setPolishing(true);
        setThinking(true);
      }
      try {
        const stopped = await wsRec.stop();
        if (stopGenRef.current !== myGen) return;
        wsRecorderRef.current = null;
        const finalText = (stopped.text || latestPartialRef.current).trim();
        if (!finalText) {
          resetVoiceOverlay();
          showTransientError(
            stopped.peak < 0.0005 || stopped.durationSec < 0.15
              ? "No mic audio detected — check Settings → Voice → Microphone"
              : "Could not hear clear speech — try speaking closer to the mic"
          );
          return;
        }
        const reduced =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        if (!hybrid || reduced) {
          onCommitRef.current(finalText);
          setErrorMsg(null);
          resetVoiceOverlay();
          return;
        }
        // Enter brief in-place word/glyph morph settling phase (~380-420ms)
        pendingFinalCommitRef.current = finalText;
        setPolishing(false);
        setThinking(false);
        setPolishedTranscript(finalText);
        setSettling(true);
        if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = setTimeout(() => {
          if (stopGenRef.current === myGen) completeSettle();
        }, 650);
      } catch (err) {
        if (stopGenRef.current === myGen) {
          wsRecorderRef.current = null;
          const fallback = latestPartialRef.current.trim();
          if (fallback) {
            onCommitRef.current(fallback);
            setErrorMsg(null);
          } else {
            showTransientError(err instanceof Error ? err.message : "Voice transcription failed");
          }
          resetVoiceOverlay();
        }
      }
      return;
    }

    setListening(false);
    setPolishing(true);
    setThinking(true);
    const abortCtrl = new AbortController();
    finalAbortRef.current = abortCtrl;
    let enteredSettling = false;
    try {
      const rec = recorderRef.current;
      recorderRef.current = null;
      audioLevelRef.current = 0;

      const currentDraft = (prevDisplayedPartialRef.current || latestPartialRef.current).trim();
      let finalText = latestPartialRef.current.trim();
      let durationSec = 0;
      let peak = 0;

      if (rec) {
        const stopped = await rec.stop();
        if (stopGenRef.current !== myGen || abortCtrl.signal.aborted) return;
        durationSec = stopped.durationSec;
        peak = stopped.peak;
        const fallbackPreview = latestPartialRef.current.trim();
        finalText = "";
        if (stopped.wav.size > 44 && durationSec >= 0.15) {
          try {
            const res = await transcribeAudioOffline(stopped.wav, {
              model: sttModelRef.current === "tinyasr" ? "tiny.en" : sttModelRef.current,
              partial: false,
              signal: abortCtrl.signal,
              activePaperId: activePaperIdRef.current ?? undefined,
            });
            if (!abortCtrl.signal.aborted && !res?.skipped && res?.text?.trim()) {
              finalText = res.text.trim();
            }
          } catch (err) {
            if (!abortCtrl.signal.aborted) {
              const status = (err as Error & { status?: number })?.status;
              const msg = err instanceof Error ? err.message : String(err);
              console.error("[LitGraph STT final]", msg);
              if (!fallbackPreview) {
                if (status === 413) showTransientError("Audio exceeds 25 MB limit — please record a shorter clip.");
                else if (status === 400) showTransientError("Empty or invalid audio clip — please try again.");
                else showTransientError(`Offline STT failed: ${msg}`);
              }
            }
          }
        }
        // Only fall back to the live preview if the clean full-utterance final pass failed or returned empty
        if (!finalText) {
          finalText = fallbackPreview;
        }
      }

      if (stopGenRef.current !== myGen || abortCtrl.signal.aborted) return;

      if (finalText) {
        const reduced =
          typeof window !== "undefined" &&
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        const unchanged = !currentDraft || finalText.trim() === currentDraft;
        if (reduced || unchanged) {
          onCommitRef.current(finalText);
          setErrorMsg(null);
        } else {
          // Run the exact same in-place word/glyph morph as Hybrid mode
          enteredSettling = true;
          pendingFinalCommitRef.current = finalText;
          setPolishing(false);
          setThinking(false);
          setPolishedTranscript(finalText);
          setSettling(true);
          if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
          settleTimerRef.current = setTimeout(() => {
            if (stopGenRef.current === myGen) completeSettle();
          }, 650);
        }
      } else {
        showTransientError(
          peak < 0.0005 || durationSec < 0.15
            ? "No mic audio detected — check Settings → Voice → Microphone"
            : "Could not hear clear speech — try speaking closer to the mic"
        );
      }
    } finally {
      if (finalAbortRef.current === abortCtrl) finalAbortRef.current = null;
      if (!enteredSettling && stopGenRef.current === myGen) {
        resetVoiceOverlay();
      }
    }
  }, [completeSettle, forceExitThinking, resetVoiceOverlay, showTransientError]);

  const start = useCallback(async () => {
    if (disabled || listening || thinking || polishing || settling) return;
    pendingFinalCommitRef.current = "";
    latestPartialRef.current = "";
    prevRawPartialRef.current = "";
    prevDisplayedPartialRef.current = "";
    setTranscript("");
    setPolishedTranscript(null);
    setErrorMsg(null);
    setPolishing(false);
    setSettling(false);
    audioLevelRef.current = 0;
    let deviceId: string | undefined;
    try {
      const saved = window.localStorage.getItem("litgraph_stt_device_id");
      if (saved && saved !== "default") deviceId = saved;
    } catch {
      /* ignore */
    }

    if (sttModelRef.current === "tinyasr" && tinyAsrAvailableRef.current) {
      try {
        const taHandle = await startTinyAsrRecorder({
          deviceId,
          acronyms: activePaperAcronymsRef.current,
          maxDurationSec: 60,
          onLevel: (lv) => {
            audioLevelRef.current = lv;
          },
          onPartial: (text) => {
            if (!text) return;
            setErrorMsg(null);
            latestPartialRef.current = text;
            prevRawPartialRef.current = text;
            prevDisplayedPartialRef.current = text;
            setTranscript(text);
          },
          onError: (msg) => showTransientError(msg),
          onMaxDuration: () => {
            void stop(false);
          },
        });
        tinyAsrRecorderRef.current = taHandle;
        setListening(true);
        return;
      } catch (err) {
        console.warn("[LitGraph STT] TinyASR unavailable, falling back to tiny.en:", err);
        tinyAsrRecorderRef.current = null;
      }
    }

    const isHybridAuto = sttModelRef.current === "auto" && streamingAvailableRef.current;
    const isPureZipformer = sttModelRef.current === "zipformer";
    const wantStreaming = isHybridAuto || isPureZipformer;

    if (wantStreaming) {
      isHybridSessionRef.current = isHybridAuto;
      if (isHybridAuto) {
        warmupOfflineStt("base.en");
      }
      try {
        const wsHandle = await startWebSocketStreamingRecorder({
          activePaperId: activePaperIdRef.current ?? null,
          deviceId,
          finalPolishModel: isHybridAuto ? "base.en" : null,
          maxDurationSec: 60,
          onPolishing: (zipformerFinal) => {
            if (zipformerFinal) {
              latestPartialRef.current = zipformerFinal;
              prevRawPartialRef.current = zipformerFinal;
              prevDisplayedPartialRef.current = zipformerFinal;
              setTranscript(zipformerFinal);
            }
            setPolishing(true);
            setThinking(true);
          },
          onLevel: (lv) => {
            audioLevelRef.current = lv;
          },
          onPartial: (text) => {
            if (!text) return;
            setErrorMsg(null);
            latestPartialRef.current = text;
            prevRawPartialRef.current = text;
            prevDisplayedPartialRef.current = text;
            setTranscript(text);
          },
          onError: (msg) => showTransientError(msg),
          onMaxDuration: () => {
            void stop(false);
          },
        });
        wsRecorderRef.current = wsHandle;
        setListening(true);
        return;
      } catch (err) {
        console.warn("[LitGraph STT] WebSocket streaming unavailable, falling back to Whisper:", err);
        isHybridSessionRef.current = false;
        wsRecorderRef.current = null;
      }
    }

    const whisperModel = sttModelRef.current === "tinyasr" ? "tiny.en" : sttModelRef.current;
    warmupOfflineStt(whisperModel);
    try {
      const handle = await startOfflineMicRecorder({
        deviceId,
        onLevel: (lv) => {
          audioLevelRef.current = lv;
        },
        onError: (msg) => showTransientError(msg),
        partialIntervalMs: 1200,
        maxDurationSec: 60,
        onMaxDuration: () => {
          void stop(false);
        },
        onPartialAudio: async (wav, signal, meta) => {
          const res = await transcribeAudioOffline(wav, {
            model: whisperModel,
            partial: true,
            signal,
            activePaperId: activePaperIdRef.current ?? undefined,
          });
          if (res?.skipped) return;
          const tail = (res?.text ?? "").trim();
          const combined = meta.committedPrefix
            ? (tail ? `${meta.committedPrefix} ${tail}` : meta.committedPrefix)
            : tail;
          if (!signal.aborted && combined) {
            setErrorMsg(null);
            const stabilized = stabilizePartialTranscript(prevRawPartialRef.current, combined, {
              prevDisplayed: prevDisplayedPartialRef.current,
            });
            prevRawPartialRef.current = combined;
            latestPartialRef.current = combined;
            const nextDisplay = stabilized || combined;
            prevDisplayedPartialRef.current = nextDisplay;
            setTranscript(nextDisplay);
          }
          return tail;
        },
      });
      recorderRef.current = handle;
      setListening(true);
    } catch (err) {
      recorderRef.current = null;
      setListening(false);
      showTransientError(err instanceof Error ? err.message : "Microphone unavailable");
    }
  }, [disabled, listening, thinking, polishing, settling, showTransientError, stop]);

  const toggle = useCallback(() => {
    if (thinking || polishing || settling) forceExitThinking(true);
    else if (listening) void stop(false);
    else void start();
  }, [thinking, polishing, settling, listening, forceExitThinking, start, stop]);

  return {
    supported,
    listening,
    thinking,
    polishing,
    settling,
    polishedTranscript,
    completeSettle,
    transcript,
    audioLevelRef,
    errorMsg,
    toggle,
    stop,
    forceExitThinking,
  };
}

interface MemoizedAssistantMarkdownProps {
  content: string;
  isStreaming: boolean;
  shouldAnimate?: boolean;
  haltSignal?: number;
  records?: EvidenceRecord[];
  evidenceMap?: ChatMessage["evidence_map"];
  titleMap?: Record<string, string>;
  activePdfPaperId?: string | null;
  activePdfPage?: number | null;
  onRevealComplete?: () => void;
  onCitationClick: (
    paperId: string,
    page: number,
    fromRect: DOMRect,
    quote?: string,
    record?: EvidenceRecord
  ) => void;
}

const MemoizedAssistantMarkdown = React.memo(
  function MemoizedAssistantMarkdown({
    content,
    isStreaming,
    shouldAnimate = false,
    haltSignal = 0,
    records,
    evidenceMap,
    titleMap,
    activePdfPaperId,
    activePdfPage,
    onRevealComplete,
    onCitationClick,
  }: MemoizedAssistantMarkdownProps) {
    // Only newly generated live messages in the current session animate.
    // Historical messages loaded from DB or switched workspaces render immediately.
    const animateSessionRef = useRef(Boolean(shouldAnimate || isStreaming));
    if (shouldAnimate || isStreaming) animateSessionRef.current = true;

    const { visibleText, isRevealing, revealComplete } = usePacedReveal(
      content,
      isStreaming,
      animateSessionRef.current,
      haltSignal
    );

    const onRevealCompleteRef = useRef(onRevealComplete);
    onRevealCompleteRef.current = onRevealComplete;
    const notifiedRevealRef = useRef(false);
    useEffect(() => {
      if (revealComplete && !notifiedRevealRef.current) {
        notifiedRevealRef.current = true;
        onRevealCompleteRef.current?.();
      } else if (!revealComplete) {
        notifiedRevealRef.current = false;
      }
    }, [revealComplete]);

    const [crystalPhase, setCrystalPhase] = useState<"active" | "done">(
      animateSessionRef.current ? "active" : "done"
    );

    useEffect(() => {
      if (isRevealing) {
        setCrystalPhase("active");
        return;
      }
      if (!animateSessionRef.current) return;
      const t = setTimeout(() => setCrystalPhase("done"), 260);
      return () => clearTimeout(t);
    }, [isRevealing]);

    // Stable refs so ReactMarkdown's `components` object never changes identity between tokens
    const recordsRef = useRef(records);
    recordsRef.current = records;
    const evidenceMapRef = useRef(evidenceMap);
    evidenceMapRef.current = evidenceMap;
    const titleMapRef = useRef(titleMap);
    titleMapRef.current = titleMap;
    const activePdfPaperIdRef = useRef(activePdfPaperId);
    activePdfPaperIdRef.current = activePdfPaperId;
    const activePdfPageRef = useRef(activePdfPage);
    activePdfPageRef.current = activePdfPage;
    const onCitationClickRef = useRef(onCitationClick);
    onCitationClickRef.current = onCitationClick;
    const animateRef = useRef(false);
    animateRef.current = animateSessionRef.current && crystalPhase === "active";
    const keepSpanRef = useRef(false);
    keepSpanRef.current = animateSessionRef.current && crystalPhase === "active";

    const renderWithCitations = useCallback(
      (children: React.ReactNode, inTableCell = false): React.ReactNode => {
      const msgRecords = recordsRef.current;
      const activePid = activePdfPaperIdRef.current;
      const activePg = activePdfPageRef.current;
      const animateWords = animateRef.current;
      const keepSpan = keepSpanRef.current;

      const isOpen = (pid: string, pg: number) =>
        Boolean(
          activePid && activePg === pg && activePid.toLowerCase() === pid.toLowerCase()
        );

      const renderProseChunk = (slice: string, keyPrefix: string): React.ReactNode => {
        if (!slice) return slice;
        if (!keepSpan) return slice;
        // Split on whitespace runs and emit whitespace untouched as plain text nodes.
        // Parentheticals like (2018) and explanatory notes render at full contrast.
        const parts = slice.split(/(\s+)/);
        return parts.map((part, wi) => {
          if (!part) return null;
          if (/^\s+$/.test(part)) return part;
          return (
            <span
              key={`${keyPrefix}-w-${wi}`}
              className={animateWords ? "ink-crystallize" : undefined}
            >
              {part}
            </span>
          );
        });
      };

      const lookupPaperLabel = (pid: string): string | undefined => {
        const clean = cleanPaperFilename(pid).toLowerCase();
        const tmap = titleMapRef.current;
        if (tmap?.[clean]) return tmap[clean];
        const rec = msgRecords?.find((r) => cleanPaperFilename(r.paper_id).toLowerCase() === clean);
        return rec?.paper_id ? cleanPaperFilename(rec.paper_id).replace(/\.pdf$/i, "") : undefined;
      };

      const resolveEvidenceId = (eid: string): { paperId: string; page: number; rec?: EvidenceRecord } | null => {
        const key = eid.toUpperCase();
        const em = evidenceMapRef.current;
        const entry = em?.[key];
        if (entry?.paper_id) {
          const pid = cleanPaperFilename(entry.paper_id);
          const pg = Number(entry.page_no) || 1;
          const rec = msgRecords?.find(
            (r) => cleanPaperFilename(r.paper_id).toLowerCase() === pid.toLowerCase() && r.page_no === pg
          );
          return { paperId: pid, page: pg, rec };
        }
        const idx = parseInt(key.slice(1), 10) - 1;
        if (msgRecords && idx >= 0 && idx < msgRecords.length) {
          const rec = msgRecords[idx];
          return {
            paperId: cleanPaperFilename(rec.paper_id),
            page: Number(rec.page_no) || 1,
            rec,
          };
        }
        return null;
      };

      const renderEvidenceAndPdfMentions = (slice: string, keyPrefix: string): React.ReactNode => {
        if (!slice) return slice;
        const hasE = /\[E\d+/i.test(slice);
        const hasPdf = /\.pdf\b/i.test(slice);
        if (!hasE && !hasPdf) return renderProseChunk(slice, keyPrefix);

        // Match either an [E#] cluster (e.g. [E1], [E1, E2], [E1] [E2], [E3], [E6])
        // or a bare filename.pdf mention (which always opens Page 1).
        const tokenRe = /((?:\[E\d+(?:\s*,\s*E\d+)*\](?:\s*[,;]?\s*\[E\d+(?:\s*,\s*E\d+)*\])*))|\b([A-Za-z0-9._-]+\.pdf)\b/gi;
        const out: React.ReactNode[] = [];
        let last = 0;
        let tm: RegExpExecArray | null;
        let tIdx = 0;
        while ((tm = tokenRe.exec(slice)) !== null) {
          if (tm.index > last) {
            out.push(renderProseChunk(slice.slice(last, tm.index), `${keyPrefix}-pt-${tIdx++}`));
          }
          if (tm[1]) {
            const ids = tm[1].match(/E\d+/gi) ?? [];
            const seen = new Set<string>();
            const resolved: Array<{ paperId: string; page: number; rec?: EvidenceRecord }> = [];
            for (const eid of ids) {
              const hit = resolveEvidenceId(eid);
              if (!hit) continue;
              const dedupKey = `${hit.paperId.toLowerCase()}:${hit.page}`;
              if (seen.has(dedupKey)) continue;
              seen.add(dedupKey);
              resolved.push(hit);
            }
            if (resolved.length > 0) {
              resolved.forEach((hit, ri) => {
                out.push(
                  <CitationPill
                    key={`${keyPrefix}-ev-${tIdx++}-${ri}`}
                    paperId={hit.paperId}
                    page={hit.page}
                    label={lookupPaperLabel(hit.paperId)}
                    active={isOpen(hit.paperId, hit.page)}
                    onClick={(pid, pg, rect) =>
                      onCitationClickRef.current(
                        pid,
                        pg,
                        rect,
                        hit.rec?.text?.slice(0, 140),
                        hit.rec
                      )
                    }
                  />
                );
              });
            } else {
              // Keep raw text untouched only if no evidence entry exists at all
              out.push(renderProseChunk(tm[1], `${keyPrefix}-raw-${tIdx++}`));
            }
          } else if (tm[2]) {
            const pid = cleanPaperFilename(tm[2]);
            // Bare (filename.pdf) mentions with no page number always open Page 1
            const pg = 1;
            const matchedRec = msgRecords?.find(
              (r) => cleanPaperFilename(r.paper_id).toLowerCase() === pid.toLowerCase() && r.page_no === 1
            );
            const label = inTableCell ? pid : (lookupPaperLabel(pid) ?? pid);
            out.push(
              <button
                key={`${keyPrefix}-pdf-${tIdx++}`}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onCitationClickRef.current(
                    pid,
                    pg,
                    e.currentTarget.getBoundingClientRect(),
                    matchedRec?.text?.slice(0, 140),
                    matchedRec
                  );
                }}
                className={
                  inTableCell
                    ? `cursor-pointer text-left font-mono text-[12px] underline decoration-[#949cfe]/55 underline-offset-2 transition-colors ${
                        isOpen(pid, pg)
                          ? "text-white decoration-white"
                          : "text-[#949cfe] hover:text-[var(--text-primary)] hover:decoration-[#949cfe]"
                      }`
                    : `mx-0.5 inline-flex cursor-pointer items-center gap-1 rounded-md border px-1.5 py-0.5 align-baseline font-mono text-[11.5px] leading-tight transition-colors ${
                        isOpen(pid, pg)
                          ? "border-[#949cfe]/85 bg-[#4949fe]/22 text-white"
                          : "border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[#949cfe] hover:border-[#949cfe]/70 hover:bg-[#4949fe]/15 hover:text-[var(--text-primary)]"
                      }`
                }
                title={`Open ${pid} at Page 1`}
              >
                <span>{label}</span>
              </button>
            );
          }
          last = tm.index + tm[0].length;
        }
        if (last < slice.length) {
          out.push(renderProseChunk(slice.slice(last), `${keyPrefix}-pt-${tIdx++}`));
        }
        return out.length > 0 ? out : renderProseChunk(slice, keyPrefix);
      };

      const walk = (node: React.ReactNode, pathPrefix = "n"): React.ReactNode => {
        return React.Children.map(node, (child, ci) => {
          const nodeKey = `${pathPrefix}-${ci}`;
          if (typeof child === "string") {
            const cleaned = child.replace(/<paper\s+id=["']([^"']+)["']\s*>/gi, "$1");
            const re = new RegExp(CITATION_REGEX.source, "gi");
            const parts: React.ReactNode[] = [];
            let last = 0;
            let m: RegExpExecArray | null;
            let segIdx = 0;
            while ((m = re.exec(cleaned)) !== null) {
              if (m.index > last) {
                parts.push(
                  renderEvidenceAndPdfMentions(cleaned.slice(last, m.index), `${nodeKey}-s-${segIdx++}`)
                );
              }
              const { paperId, page } = extractCitationMatch(m);
              const nearbyQuote = cleaned
                .slice(Math.max(0, m.index - 120), m.index)
                .replace(/[*_`#]/g, "")
                .trim();
              const matchedRec = msgRecords?.find(
                (r) =>
                  cleanPaperFilename(r.paper_id).toLowerCase() === paperId.toLowerCase() &&
                  r.page_no === page
              );
              parts.push(
                <CitationPill
                  key={`${paperId}-${page}-${m.index}`}
                  paperId={paperId}
                  page={page}
                  label={lookupPaperLabel(paperId)}
                  active={isOpen(paperId, page)}
                  onClick={(pid, pg, rect) =>
                    onCitationClickRef.current(pid, pg, rect, nearbyQuote, matchedRec)
                  }
                />
              );
              last = m.index + m[0].length;
            }
            if (last < cleaned.length) {
              parts.push(renderEvidenceAndPdfMentions(cleaned.slice(last), `${nodeKey}-s-${segIdx++}`));
            }
            return parts.length > 0 ? parts : renderEvidenceAndPdfMentions(cleaned, nodeKey);
          }

          if (React.isValidElement<{ children?: React.ReactNode }>(child)) {
            if (child.type === "code" && typeof child.props.children === "string") {
              const codeStr = child.props.children.trim();
              const singleRe = new RegExp(CITATION_REGEX.source, "i");
              const hit = singleRe.exec(codeStr);
              if (hit && hit[0].length >= codeStr.length - 2) {
                const { paperId, page } = extractCitationMatch(hit);
                const matchedRec = msgRecords?.find(
                  (r) =>
                    cleanPaperFilename(r.paper_id).toLowerCase() === paperId.toLowerCase() &&
                    r.page_no === page
                );
                return (
                  <CitationPill
                    paperId={paperId}
                    page={page}
                    active={isOpen(paperId, page)}
                    onClick={(pid, pg, rect) =>
                      onCitationClickRef.current(
                        pid,
                        pg,
                        rect,
                        matchedRec?.text.slice(0, 140),
                        matchedRec
                      )
                    }
                  />
                );
              }
              if (/^[A-Za-z0-9._-]+\.pdf$/i.test(codeStr)) {
                const pid = cleanPaperFilename(codeStr);
                const matchedRec = msgRecords?.find(
                  (r) => cleanPaperFilename(r.paper_id).toLowerCase() === pid.toLowerCase() && r.page_no === 1
                );
                if (inTableCell) {
                  return (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCitationClickRef.current(
                          pid,
                          1,
                          e.currentTarget.getBoundingClientRect(),
                          matchedRec?.text?.slice(0, 140),
                          matchedRec
                        );
                      }}
                      className={`cursor-pointer text-left font-mono text-[12px] underline decoration-[#949cfe]/55 underline-offset-2 transition-colors ${
                        isOpen(pid, 1)
                          ? "text-white decoration-white"
                          : "text-[#949cfe] hover:text-[var(--text-primary)] hover:decoration-[#949cfe]"
                      }`}
                      title={`Open ${pid} at Page 1`}
                    >
                      {pid}
                    </button>
                  );
                }
                return (
                  <CitationPill
                    paperId={pid}
                    page={1}
                    label={lookupPaperLabel(pid)}
                    active={isOpen(pid, 1)}
                    onClick={(p, pageNum, rect) =>
                      onCitationClickRef.current(
                        p,
                        pageNum,
                        rect,
                        matchedRec?.text?.slice(0, 140),
                        matchedRec
                      )
                    }
                  />
                );
              }
            }
            if (child.props.children !== undefined) {
              return React.cloneElement(child, {}, walk(child.props.children, nodeKey));
            }
          }
          return child;
        });
      };

      return walk(children);
    }, []);

    const markdownComponents = useMemo(
      () => ({
        p: ({ children }: { children?: React.ReactNode }) => (
          <p>{renderWithCitations(children)}</p>
        ),
        li: ({ children }: { children?: React.ReactNode }) => (
          <li>{renderWithCitations(children)}</li>
        ),
        table: ({ children }: { children?: React.ReactNode }) => (
          <div className="my-5 overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
            <table className="m-0 w-full border-collapse text-left text-[13px]">{children}</table>
          </div>
        ),
        thead: ({ children }: { children?: React.ReactNode }) => (
          <thead className="border-b border-[var(--border-strong)] bg-white/[0.04]">{children}</thead>
        ),
        tr: ({ children }: { children?: React.ReactNode }) => (
          <tr className="border-b border-[var(--border-subtle)] last:border-b-0">{children}</tr>
        ),
        td: ({ children }: { children?: React.ReactNode }) => (
          <td className="px-3 py-2 align-top">{renderWithCitations(children, true)}</td>
        ),
        th: ({ children }: { children?: React.ReactNode }) => (
          <th className="px-3 py-2 font-medium text-[var(--text-primary)]">{renderWithCitations(children, true)}</th>
        ),
        h1: ({ children }: { children?: React.ReactNode }) => (
          <h1>{renderWithCitations(children)}</h1>
        ),
        h2: ({ children }: { children?: React.ReactNode }) => (
          <h2>{renderWithCitations(children)}</h2>
        ),
        h3: ({ children }: { children?: React.ReactNode }) => (
          <h3>{renderWithCitations(children)}</h3>
        ),
        h4: ({ children }: { children?: React.ReactNode }) => (
          <h4>{renderWithCitations(children)}</h4>
        ),
        blockquote: ({ children }: { children?: React.ReactNode }) => (
          <blockquote className="border-l-2 border-[#949cfe]/50 pl-3 text-[var(--text-secondary)]">
            {renderWithCitations(children)}
          </blockquote>
        ),
      }),
      [renderWithCitations]
    );

    const formattedMarkdown = useMemo(
      () => normalizeMarkdownForDisplay(visibleText),
      [visibleText]
    );

    return (
      <div className="lg-assistant-prose prose prose-sm max-w-none dark:prose-invert prose-p:my-3.5 prose-p:font-light dark:prose-p:font-normal prose-p:text-[15px] prose-p:leading-[1.82] prose-p:text-[var(--text-primary)] prose-ul:my-3.5 prose-ol:my-3.5 prose-li:my-1.5 prose-li:font-light dark:prose-li:font-normal prose-li:text-[15px] prose-li:leading-[1.72] prose-strong:font-medium prose-strong:text-[var(--text-primary)] dark:prose-strong:text-white prose-headings:font-serif prose-headings:font-normal prose-headings:tracking-[-0.015em] prose-headings:text-[var(--text-primary)] dark:prose-headings:text-[#f8f7ff] prose-headings:mt-6 prose-headings:mb-2.5 prose-h1:text-2xl prose-h2:text-xl prose-h3:text-lg prose-code:font-mono prose-code:text-[12.5px] prose-pre:border prose-pre:border-[var(--border-subtle)] prose-pre:bg-[var(--bg-subtle)] dark:prose-pre:bg-black/40 prose-table:my-0 prose-table:text-[13px]">
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={markdownComponents}
        >
          {formattedMarkdown}
        </ReactMarkdown>
      </div>
    );
  },
  (prev, next) =>
    prev.content === next.content &&
    prev.isStreaming === next.isStreaming &&
    prev.shouldAnimate === next.shouldAnimate &&
    prev.haltSignal === next.haltSignal &&
    prev.records === next.records &&
    prev.evidenceMap === next.evidenceMap &&
    prev.titleMap === next.titleMap &&
    prev.activePdfPaperId === next.activePdfPaperId &&
    prev.activePdfPage === next.activePdfPage
);

export function ChatPanel({
  messages,
  isStreaming,
  liveMessageIds,
  libraryMessageIds,
  corpusCount,
  corpus = [],
  bootPhase = "done",
  activePdfPaperId = null,
  activePdfPage = null,
  composerDocked,
  composerAirborne = false,
  composerStandby = false,
  hideComposerForBgIngest = false,
  composerShellRef,
  llmActive,
  wakingLlm = false,
  backendReady = true,
  hideEmptyState = false,
  ingestBackgrounded = false,
  hideTopRightPill = false,
  hideOrb = false,
  orbFromRectRef,
  incognito = false,
  profileName = "",
  activeWorkspace = "default",
  ttsVoice = "af_heart",
  sttModel = "tinyasr",
  autoReadReplies = false,
  onNewChat,
  onToggleIncognito,
  pinnedFindingIds,
  onTogglePinFinding,
  onStageFiles,
  onSend,
  onStop,
  onWakeLlm,
  draftQuote = null,
  onAskFromSelection,
  onEditLastPrompt,
  onCitationClick,
}: ChatPanelProps) {
  const [input, setInput] = useState("");
  const [placeholderIdx, setPlaceholderIdx] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [auditingId, setAuditingId] = useState<string | null>(null);
  const [waking, setWaking] = useState(false);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [selPopup, setSelPopup] = useState<{ text: string; x: number; y: number } | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionStart, setMentionStart] = useState<number>(-1);
  const [mentionIdx, setMentionIdx] = useState<number>(0);

  // Idle scroll Up / Down arrows state
  const [canScrollUp, setCanScrollUp] = useState(false);
  const [canScrollDown, setCanScrollDown] = useState(false);
  const [isScrollingNow, setIsScrollingNow] = useState(false);
  const [scrollArrowsIdleVisible, setScrollArrowsIdleVisible] = useState(false);
  const [scrollArrowsHovered, setScrollArrowsHovered] = useState(false);
  const scrollStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const orbAnchorRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const from = orbFromRectRef?.current;
    const el = orbAnchorRef.current;
    if (!from || !el || hideOrb) return;
    orbFromRectRef.current = null;
    el.style.transformOrigin = "center center";
    const to = el.getBoundingClientRect();
    if (to.width < 4 || from.width < 4) return;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    const scale = Math.max(0.2, Math.min(3.5, from.width / to.width));
    if (Math.hypot(dx, dy) < 2 && Math.abs(scale - 1) < 0.02) return;
    const anim = el.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${scale})` },
        { transform: "translate3d(0, 0, 0) scale(1)" },
      ],
      { duration: 600, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" }
    );
    return () => anim.cancel();
  }, [hideOrb, orbFromRectRef, messages.length]);

  const mentionMatches = useMemo(() => {
    if (mentionQuery === null || corpus.length === 0) return [];
    const q = mentionQuery.toLowerCase();
    return corpus
      .filter((p) => !q || p.paper_id.toLowerCase().includes(q))
      .slice(0, 6);
  }, [mentionQuery, corpus]);

  const updateMentionState = useCallback((value: string, cursor: number) => {
    const before = value.slice(0, cursor);
    const m = /(?:^|\s)@([A-Za-z0-9._-]*)$/.exec(before);
    if (m) {
      setMentionQuery(m[1] ?? "");
      setMentionStart(cursor - (m[1]?.length ?? 0) - 1);
      setMentionIdx(0);
    } else {
      setMentionQuery(null);
      setMentionStart(-1);
    }
  }, []);

  const insertMention = useCallback(
    (paperId: string) => {
      const el = textareaRef.current;
      const cur = inputRef.current;
      const end = el?.selectionStart ?? cur.length;
      const start = mentionStart >= 0 ? mentionStart : end;
      const token = `@${paperId} `;
      const next = `${cur.slice(0, start)}${token}${cur.slice(end)}`;
      inputRef.current = next;
      setInput(next);
      setMentionQuery(null);
      setMentionStart(-1);
      requestAnimationFrame(() => {
        if (el) {
          el.focus();
          const pos = start + token.length;
          el.setSelectionRange(pos, pos);
        }
      });
    },
    [mentionStart]
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const vanishCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const voiceBaseRef = useRef("");
  const inputRef = useRef("");
  inputRef.current = input;

  const pendingOriginRef = useRef<{
    text: string;
    rect: { left: number; top: number; width: number };
  } | null>(null);
  const flownIdsRef = useRef<Set<string>>(new Set());

  const composerDisabled = isStreaming || !composerDocked || composerAirborne;
  const commitVoiceText = useCallback((spoken: string) => {
    const clean = spoken.trim();
    if (!clean) return;
    const base = voiceBaseRef.current.trim();
    const next = base ? `${base} ${clean}` : clean;
    inputRef.current = next;
    setInput(next);
    voiceBaseRef.current = "";
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  }, []);
  // Offline Voice Readiness Gate (GET /api/voice/status)
  const [voiceGate, setVoiceGate] = useState<VoiceStatus | null>(null);
  useEffect(() => {
    let active = true;
    getVoiceStatus()
      .then((s) => {
        if (active) setVoiceGate(s);
      })
      .catch(() => {
        /* keep null if backend unreachable */
      });
    return () => {
      active = false;
    };
  }, []);
  const streamingSttAvailable = Boolean(voiceGate?.streaming_stt_available);
  const tinyAsrAvailable = Boolean(voiceGate?.tinyasr_available);
  const activePaperAcronyms = useMemo(() => {
    if (!activePdfPaperId) return [];
    const match = (corpus ?? []).find(
      (c) => c.paper_id.toLowerCase() === activePdfPaperId.toLowerCase()
    );
    const title = match?.title || "";
    return title ? (title.match(/\b[A-Z]{2,7}\b/g) ?? []) : [];
  }, [activePdfPaperId, corpus]);
  useEffect(() => {
    if ((sttModel === "zipformer" || sttModel === "auto") && streamingSttAvailable) {
      warmupOfflineStt("zipformer");
    }
  }, [sttModel, streamingSttAvailable]);
  const voice = useLiveVoiceDictation(
    commitVoiceText,
    composerDisabled,
    sttModel,
    activePdfPaperId,
    streamingSttAvailable,
    tinyAsrAvailable,
    activePaperAcronyms
  );
  const sttBlocked = voiceGate
    ? !(tinyAsrAvailable || streamingSttAvailable || Boolean(voiceGate.stt?.available ?? voiceGate.stt_ready))
    : false;
  const ttsBlocked = voiceGate ? !(voiceGate.tts?.available ?? voiceGate.tts_ready) : false;
  const sttBlockReason = voiceGate?.stt?.reason || "Offline STT model not available";
  const ttsBlockReason = voiceGate?.tts?.reason || "Offline TTS model not available";

  // Offline Read-Aloud TTS (Kokoro ONNX sentence-chunked with local speechSynthesis fallback)
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [haltRevealSignal, setHaltRevealSignal] = useState(0);
  const [revealedIds, setRevealedIds] = useState<Set<string>>(() => new Set());

  const paperTitleMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of corpus ?? []) {
      const pid = cleanPaperFilename(c.paper_id).toLowerCase();
      const title = (c.title || "").trim();
      if (pid && title && title.toLowerCase() !== pid && title.toLowerCase() !== pid.replace(/\.pdf$/i, "")) {
        map[pid] = title;
      }
    }
    return map;
  }, [corpus]);
  const [ttsLoadingId, setTtsLoadingId] = useState<string | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);
  const ttsSessionRef = useRef(0);
  const autoReadLastIdRef = useRef<string | null>(null);

  const stopSpeaking = useCallback(() => {
    ttsSessionRef.current += 1;
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause();
      ttsAudioRef.current.src = "";
      ttsAudioRef.current = null;
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* ignore */
    }
    setSpeakingMsgId(null);
    setTtsLoadingId(null);
  }, []);

  // Stop active TTS cleanly whenever the workspace or active thread changes
  const prevTtsWsRef = useRef(activeWorkspace);
  const prevTtsThreadRef = useRef(messages[0]?.id ?? "");
  useEffect(() => {
    const curThread = messages[0]?.id ?? "";
    if (prevTtsWsRef.current !== activeWorkspace || (prevTtsThreadRef.current && curThread !== prevTtsThreadRef.current)) {
      stopSpeaking();
    }
    prevTtsWsRef.current = activeWorkspace;
    prevTtsThreadRef.current = curThread;
  }, [activeWorkspace, messages, stopSpeaking]);

  useEffect(() => () => stopSpeaking(), [stopSpeaking]);

  const speakMessage = useCallback(
    async (msg: ChatMessage) => {
      if (speakingMsgId === msg.id || ttsLoadingId === msg.id) {
        stopSpeaking();
        return;
      }
      stopSpeaking();
      const chunks = splitSpeechChunks(msg.content);
      if (chunks.length === 0) return;

      const sessionId = ++ttsSessionRef.current;
      const ac = new AbortController();
      ttsAbortRef.current = ac;
      setTtsLoadingId(msg.id);
      setSpeakingMsgId(msg.id);

      const fallbackSpeak = () => {
        if (ttsSessionRef.current !== sessionId) return;
        setTtsLoadingId(null);
        try {
          if (!("speechSynthesis" in window)) {
            setSpeakingMsgId(null);
            return;
          }
          const utt = new SpeechSynthesisUtterance(chunks.join(" "));
          utt.rate = 1.04;
          utt.onend = () => {
            if (ttsSessionRef.current === sessionId) setSpeakingMsgId(null);
          };
          utt.onerror = () => {
            if (ttsSessionRef.current === sessionId) setSpeakingMsgId(null);
          };
          window.speechSynthesis.speak(utt);
        } catch {
          setSpeakingMsgId(null);
        }
      };

      try {
        let nextPromise: Promise<Blob> | null = synthesizeSpeechOffline(
          chunks[0],
          ttsVoice,
          1.05,
          ac.signal
        );
        for (let i = 0; i < chunks.length; i++) {
          if (ttsSessionRef.current !== sessionId) return;
          const blob = await nextPromise!;
          if (ttsSessionRef.current !== sessionId) return;
          nextPromise =
            i + 1 < chunks.length
              ? synthesizeSpeechOffline(chunks[i + 1], ttsVoice, 1.05, ac.signal)
              : null;
          setTtsLoadingId(null);
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          ttsAudioRef.current = audio;
          await new Promise<void>((resolve) => {
            audio.onended = () => {
              URL.revokeObjectURL(url);
              resolve();
            };
            audio.onerror = () => {
              URL.revokeObjectURL(url);
              resolve();
            };
            audio.play().catch(() => {
              URL.revokeObjectURL(url);
              resolve();
            });
          });
        }
        if (ttsSessionRef.current === sessionId) {
          setSpeakingMsgId(null);
          setTtsLoadingId(null);
        }
      } catch (err) {
        if (ac.signal.aborted || ttsSessionRef.current !== sessionId) return;
        const status = (err as { status?: number })?.status;
        if (status === 503 || status === 500 || status === undefined) {
          fallbackSpeak();
        } else {
          setSpeakingMsgId(null);
          setTtsLoadingId(null);
        }
      }
    },
    [speakingMsgId, ttsLoadingId, stopSpeaking, ttsVoice]
  );

  useEffect(() => {
    if (!autoReadReplies || isStreaming || messages.length === 0) return;
    const last = messages[messages.length - 1];
    if (last.role !== "assistant" || last.isStreaming || !last.content.trim()) return;
    if (autoReadLastIdRef.current === last.id) return;
    autoReadLastIdRef.current = last.id;
    void speakMessage(last);
  }, [autoReadReplies, isStreaming, messages, speakMessage]);

  useEffect(() => {
    if (llmActive) setWaking(false);
  }, [llmActive]);

  // Clear stale draft input and jump straight to bottom when opening/switching threads
  const prevWsRef = useRef(activeWorkspace);
  useEffect(() => {
    if (prevWsRef.current === activeWorkspace) return;
    prevWsRef.current = activeWorkspace;
    inputRef.current = "";
    setInput("");
    setMentionQuery(null);
    setMentionStart(-1);
  }, [activeWorkspace]);

  const hydratedThreadKeyRef = useRef<string>("");
  useLayoutEffect(() => {
    if (isStreaming || messages.length === 0) return;
    const key = `${activeWorkspace}:${messages[0]?.id ?? ""}`;
    if (hydratedThreadKeyRef.current === key) return;
    hydratedThreadKeyRef.current = key;
    if (scrollRef.current) {
      const el = scrollRef.current;
      const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
      if (isNearBottom) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [activeWorkspace, messages, isStreaming]);

  // Insert quoted selection text into composer and focus at end
  useEffect(() => {
    if (!draftQuote?.text) return;
    setInput((prev) => {
      const sep = prev && !prev.endsWith("\n") ? "\n" : "";
      const next = `${prev}${sep}${draftQuote.text}`;
      inputRef.current = next;
      return next;
    });
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, [draftQuote?.id, draftQuote?.text]);

  useEffect(() => {
    const iv = setInterval(() => {
      setPlaceholderIdx((i) => (i + 1) % PLACEHOLDERS.length);
    }, 3800);
    return () => clearInterval(iv);
  }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(148, Math.max(24, el.scrollHeight))}px`;
  }, [input, voice.listening]);

  useLayoutEffect(() => {
    const pending = pendingOriginRef.current;
    const latestUser = [...messages].reverse().find((m) => m.role === "user");
    if (!pending || !latestUser || flownIdsRef.current.has(latestUser.id)) {
      if (messages.length > 0 && !pending) {
        bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth", block: "end" });
      }
      return;
    }

    if (latestUser.content !== pending.text) return;
    flownIdsRef.current.add(latestUser.id);
    pendingOriginRef.current = null;

    const scroller = scrollRef.current;
    const bubbleEl = scroller?.querySelector<HTMLElement>(
      `[data-user-bubble-id="${latestUser.id}"]`
    );
    if (!scroller || !bubbleEl) return;

    const scrollerTop = scroller.getBoundingClientRect().top;
    const bubbleTop = bubbleEl.getBoundingClientRect().top;
    scroller.scrollTop = Math.max(0, bubbleTop - scrollerTop + scroller.scrollTop - 18);

    const toRect = bubbleEl.getBoundingClientRect();
    if (toRect.width < 10) return;

    const dx = pending.rect.left - toRect.left;
    const dy = pending.rect.top - toRect.top;
    const anim = bubbleEl.animate(
      [
        {
          transform: `translate3d(${dx}px, ${dy}px, 0) scale(0.985)`,
          opacity: 0.92,
        },
        {
          transform: "translate3d(0, 0, 0) scale(1)",
          opacity: 1,
        },
      ],
      {
        duration: 1150,
        easing: "cubic-bezier(0.19, 1, 0.22, 1)",
        fill: "both",
      }
    );
    anim.onfinish = () => anim.cancel();
    return () => anim.cancel();
  }, [messages, isStreaming]);

  const vanishRafRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (vanishRafRef.current) {
        cancelAnimationFrame(vanishRafRef.current);
        vanishRafRef.current = 0;
      }
    };
  }, []);

  const fireVanishBurst = useCallback(() => {
    const canvas = vanishCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(100, Math.round(r.width * dpr));
    canvas.height = Math.max(32, Math.round(r.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const colors = ["#4949fe", "#949cfe", "#cedffc", "#ffffff"];
    const pts = Array.from({ length: 24 }, (_, i) => ({
      x: 20 + Math.random() * Math.min(r.width - 40, 320),
      y: r.height * 0.5 + (Math.random() - 0.5) * 10,
      vx: -12 + Math.random() * 24,
      vy: -40 - Math.random() * 55,
      size: 1.4 + Math.random() * 1.2,
      alpha: 0.75,
      color: colors[i % colors.length],
    }));

    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(0.04, (now - last) / 1000);
      last = now;
      ctx.clearRect(0, 0, r.width, r.height);
      let alive = false;
      for (const p of pts) {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.alpha -= dt * 2.2;
        if (p.alpha > 0) {
          alive = true;
          ctx.globalAlpha = p.alpha;
          ctx.fillStyle = p.color;
          ctx.fillRect(p.x, p.y, p.size, p.size);
        }
      }
      ctx.globalAlpha = 1;
      if (alive) vanishRafRef.current = requestAnimationFrame(step);
      else {
        vanishRafRef.current = 0;
        ctx.clearRect(0, 0, r.width, r.height);
      }
    };
    if (vanishRafRef.current) cancelAnimationFrame(vanishRafRef.current);
    vanishRafRef.current = requestAnimationFrame(step);
  }, []);

  const launchPrompt = useCallback(
    (rawQuery: string) => {
      const q = rawQuery.trim();
      if (!q || composerDisabled) return;

      const shell = composerShellRef?.current;
      if (shell) {
        const sr = shell.getBoundingClientRect();
        pendingOriginRef.current = {
          text: q,
          rect: { left: sr.left + 14, top: sr.top + 6, width: Math.min(sr.width - 28, 560) },
        };
      }

      if (voice.listening || voice.thinking || voice.polishing || voice.settling) voice.forceExitThinking(false);
      voiceBaseRef.current = "";
      inputRef.current = "";
      setInput("");
      if (textareaRef.current) {
        textareaRef.current.value = "";
        textareaRef.current.style.height = "24px";
      }
      soundFX.playPromptSend();
      fireVanishBurst();
      onSend(q);
    },
    [composerDisabled, composerShellRef, voice, fireVanishBurst, onSend]
  );

  const submitQuery = useCallback(() => {
    launchPrompt(inputRef.current);
  }, [launchPrompt]);

  // Global mic shortcut (Win+H / Alt+H) and "/" focus composer shortcut
  useEffect(() => {
    const onShortcut = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if (!inField && e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!composerDisabled) {
          e.preventDefault();
          textareaRef.current?.focus();
        }
        return;
      }

      if (composerDisabled || !voice.supported) return;
      if ((e.metaKey || e.altKey) && !e.ctrlKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        e.stopPropagation();
        if (!voice.listening && !voice.thinking && !voice.polishing && !voice.settling) {
          textareaRef.current?.blur();
          voiceBaseRef.current = inputRef.current.trim();
        }
        voice.toggle();
      }
    };
    window.addEventListener("keydown", onShortcut, true);
    return () => window.removeEventListener("keydown", onShortcut, true);
  }, [composerDisabled, voice.supported, voice.listening, voice.thinking, voice.polishing, voice.settling, voice.toggle]);

  // Capture-phase Enter/Escape listener during BOTH listening AND thinking (never trap the user!)
  const stopVoiceRef = useRef(() => {});
  const cancelVoiceRef = useRef(() => {});
  const acceptThinkingRef = useRef(() => {});
  const cancelThinkingRef = useRef(() => {});
  stopVoiceRef.current = () => {
    void voice.stop(false).then(() => {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    });
  };
  cancelVoiceRef.current = () => {
    void voice.stop(true).then(() => {
      requestAnimationFrame(() => textareaRef.current?.focus());
    });
  };
  acceptThinkingRef.current = () => {
    voice.forceExitThinking(true);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  };
  cancelThinkingRef.current = () => {
    voice.forceExitThinking(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  useEffect(() => {
    const active = voice.listening || voice.thinking || voice.polishing || voice.settling;
    if (!active) return;
    const busyPostStop = voice.thinking || voice.polishing || voice.settling;
    const isSettlingNow = voice.settling;
    const onWinKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.altKey) && !e.ctrlKey && e.key.toLowerCase() === "h") {
        return; // Handled by global toggle above
      }
      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (busyPostStop) acceptThinkingRef.current();
        else stopVoiceRef.current();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (busyPostStop) cancelThinkingRef.current();
        else cancelVoiceRef.current();
        return;
      }
      if (isSettlingNow && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1) {
        // User started typing during settling morph — commit immediately without blocking the key
        acceptThinkingRef.current();
      }
    };
    window.addEventListener("keydown", onWinKey, { capture: true });
    return () => window.removeEventListener("keydown", onWinKey, { capture: true });
  }, [voice.listening, voice.thinking, voice.polishing, voice.settling]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionQuery !== null && mentionMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = mentionMatches[Math.min(mentionIdx, mentionMatches.length - 1)];
        if (chosen) insertMention(chosen.paper_id);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionQuery(null);
        setMentionStart(-1);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitQuery();
    }
  };

  const handleCopy = async (m: ChatMessage) => {
    try {
      await navigator.clipboard.writeText(m.content);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId((prev) => (prev === m.id ? null : prev)), 1500);
    } catch {
      /* ignore */
    }
  };

  const handleAuditDownload = async (m: ChatMessage, idx: number) => {
    const prevUser = [...messages.slice(0, idx)].reverse().find((x) => x.role === "user");
    setAuditingId(m.id);
    try {
      const res = await exportAudit({
        query: prevUser?.content ?? "",
        answer: m.content,
        records: m.records ?? [],
        format: "markdown",
      });
      const blob = new Blob([res.content ?? ""], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `litgraph-audit-${m.id.slice(0, 8)}.md`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    } finally {
      setAuditingId(null);
    }
  };

  const isSourceOpen = useCallback(
    (pid: string, pg: number) =>
      Boolean(
        activePdfPaperId &&
          activePdfPage === pg &&
          activePdfPaperId.toLowerCase() === pid.toLowerCase()
      ),
    [activePdfPaperId, activePdfPage]
  );

  const jumpToMessage = (id: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-chat-msg-id="${id}"]`);
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const beamActive =
    composerDocked && llmActive && !isStreaming && !composerAirborne;
  const isWaking = wakingLlm || waking;
  const activePlaceholder = composerAirborne
    ? "Indexing papers… pop glowing balloons or tickle archers"
    : !llmActive
      ? isWaking
        ? "Waking local engine…"
        : "Engine in standby — send or click top Standby pill to wake"
      : messages.length > 0
        ? "Ask a follow-up… (Shift+Enter for new line)"
        : PLACEHOLDERS[placeholderIdx];

  const preloaderCovering = bootPhase !== "done";
  const showHeroOrb = bootPhase === "handoff" || bootPhase === "done";
  const greeting = useMemo(
    () => buildDynamicGreeting(profileName, corpusCount),
    [profileName, corpusCount]
  );

  const handleThreadMouseUp = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelPopup(null);
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 4) {
      setSelPopup(null);
      return;
    }
    const anchor = sel.anchorNode;
    const el = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
    if (!el || !el.closest('[data-assistant-prose="true"]')) {
      setSelPopup(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (rect.width < 4 && rect.height < 4) {
      setSelPopup(null);
      return;
    }
    setSelPopup({
      text,
      x: Math.max(80, Math.min(window.innerWidth - 80, rect.left + rect.width * 0.5)),
      y: Math.max(40, rect.top - 10),
    });
  }, []);

  // Update scroll overflow flags whenever messages change
  const updateScrollEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setCanScrollUp(false);
      setCanScrollDown(false);
      return;
    }
    setCanScrollUp(el.scrollTop > 40);
    setCanScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 40);
  }, []);

  const revealScrollArrowsBriefly = useCallback(() => {
    updateScrollEdges();
    if (scrollFadeTimerRef.current) clearTimeout(scrollFadeTimerRef.current);
    setScrollArrowsIdleVisible(true);
    scrollFadeTimerRef.current = setTimeout(() => {
      setScrollArrowsIdleVisible(false);
    }, 2800);
  }, [updateScrollEdges]);

  const handleThreadScroll = useCallback(() => {
    if (selPopup) setSelPopup(null);
    updateScrollEdges();
    setIsScrollingNow(true);
    setScrollArrowsIdleVisible(false);
    if (scrollStopTimerRef.current) clearTimeout(scrollStopTimerRef.current);
    if (scrollFadeTimerRef.current) clearTimeout(scrollFadeTimerRef.current);
    scrollStopTimerRef.current = setTimeout(() => {
      setIsScrollingNow(false);
      revealScrollArrowsBriefly();
    }, 320);
  }, [selPopup, updateScrollEdges, revealScrollArrowsBriefly]);

  useEffect(() => {
    updateScrollEdges();
    return () => {
      if (scrollStopTimerRef.current) clearTimeout(scrollStopTimerRef.current);
      if (scrollFadeTimerRef.current) clearTimeout(scrollFadeTimerRef.current);
    };
  }, [messages, updateScrollEdges]);

  const scrollToAdjacentTurn = useCallback((dir: -1 | 1) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const bubbles = Array.from(
      scroller.querySelectorAll<HTMLElement>("[data-user-bubble-id]")
    );
    const scrollerTop = scroller.getBoundingClientRect().top;
    if (dir === -1) {
      const prev = [...bubbles]
        .reverse()
        .find((b) => b.getBoundingClientRect().top - scrollerTop < -20);
      if (prev) {
        const targetTop = prev.getBoundingClientRect().top - scrollerTop + scroller.scrollTop - 18;
        scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
      } else {
        scroller.scrollTo({ top: 0, behavior: "smooth" });
      }
    } else {
      const next = bubbles.find(
        (b) => b.getBoundingClientRect().top - scrollerTop > 60
      );
      if (next) {
        const targetTop = next.getBoundingClientRect().top - scrollerTop + scroller.scrollTop - 18;
        scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
      } else {
        scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
      }
    }
  }, []);

  const showScrollArrows =
    messages.length > 0 &&
    (canScrollUp || canScrollDown) &&
    !isScrollingNow &&
    (scrollArrowsIdleVisible || scrollArrowsHovered);

  return (
    <section
      onMouseMove={() => {
        if (!isScrollingNow && (canScrollUp || canScrollDown)) {
          revealScrollArrowsBriefly();
        }
      }}
      className={`relative flex h-full min-w-0 flex-1 flex-col ${
        composerAirborne ? "overflow-visible" : "overflow-hidden"
      }`}
    >
      {/* Subtle Top-Right Floating Pill: New Chat + Incognito */}
      {(onNewChat || onToggleIncognito) && (
        <div
          className={`absolute right-5 top-3 z-30 flex items-center gap-0.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/85 p-0.5 shadow-sm backdrop-blur-xl transition-opacity ${
            hideTopRightPill
              ? "pointer-events-none opacity-0"
              : "opacity-65 hover:opacity-100"
          }`}
        >
          {onNewChat && (
            <button
              type="button"
              onClick={onNewChat}
              title="New chat"
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <SquarePen className="h-3.5 w-3.5" />
            </button>
          )}
          {onToggleIncognito && (
            <button
              type="button"
              onClick={onToggleIncognito}
              title={incognito ? "Incognito active (chats not saved)" : "Enable Incognito mode"}
              className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors ${
                incognito
                  ? "bg-amber-500/20 text-amber-500 dark:bg-[#4949fe]/28 dark:text-[#cedffc]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <EyeOff className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Bottom-Right Idle Scroll Up / Down Arrows */}
      <div
        onMouseEnter={() => setScrollArrowsHovered(true)}
        onMouseLeave={() => setScrollArrowsHovered(false)}
        className={`absolute bottom-[96px] right-5 z-30 flex flex-col gap-1.5 transition-opacity duration-200 ${
          showScrollArrows ? "opacity-80 hover:opacity-100" : "pointer-events-none opacity-0"
        }`}
      >
        {canScrollUp && (
          <button
            type="button"
            onClick={() => scrollToAdjacentTurn(-1)}
            title="Scroll up"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)]/90 text-[var(--text-secondary)] shadow-md backdrop-blur-xl transition-colors hover:border-[#949cfe]/60 hover:text-[var(--text-primary)]"
          >
            <ChevronUp className="h-4 w-4" />
          </button>
        )}
        {canScrollDown && (
          <button
            type="button"
            onClick={() => scrollToAdjacentTurn(1)}
            title="Scroll down"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)]/90 text-[var(--text-secondary)] shadow-md backdrop-blur-xl transition-colors hover:border-[#949cfe]/60 hover:text-[var(--text-primary)]"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        )}
      </div>

      <ConversationMinimap
        messages={messages}
        scrollContainerRef={scrollRef}
        onSelectMessage={jumpToMessage}
      />

      {/* Floating glass pill for assistant prose selection */}
      <AnimatePresence>
        {selPopup && onAskFromSelection && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 4, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 3, scale: 0.96 }}
            transition={{ duration: 0.14 }}
            style={{ left: selPopup.x, top: selPopup.y }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onAskFromSelection(`Regarding: "${selPopup.text}"\n\n`);
              window.getSelection()?.removeAllRanges();
              setSelPopup(null);
            }}
            className="fixed z-[85] inline-flex -translate-x-1/2 -translate-y-full cursor-pointer items-center gap-1.5 rounded-full border border-[#949cfe]/45 bg-[#0b0a1b]/95 px-3 py-1.5 font-mono text-[11px] text-[#f1f0ff] shadow-[0_8px_24px_rgba(5,4,16,0.65)] backdrop-blur-xl transition-colors hover:border-[#cedffc] hover:bg-[#1a1838]"
          >
            <Sparkles className="h-3 w-3 text-[#949cfe]" />
            <span>Ask in chat</span>
          </motion.button>
        )}
      </AnimatePresence>

      <div
        ref={scrollRef}
        onMouseUp={handleThreadMouseUp}
        onScroll={handleThreadScroll}
        className={`relative flex-1 overflow-y-auto px-5 pb-6 pt-5 sm:px-10 ${
          messages.length > 0 ? "chat-scroll-mask" : ""
        }`}
      >
        <AnimatePresence>
          {messages.length === 0 ? (
            hideEmptyState && !ingestBackgrounded ? null : (
              <motion.div
                key="empty-hero"
                initial={{ opacity: 1, y: 0 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -18, scale: 0.96, position: "absolute", pointerEvents: "none" }}
                transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
                className="inset-0 mx-auto flex h-full max-w-2xl flex-col items-center justify-center gap-3 text-center"
              >
                <div
                  ref={orbAnchorRef}
                  data-orb-anchor="chat"
                  data-workbench-hero-orb="true"
                  style={{ width: 144, height: 144, transformOrigin: "center center", opacity: hideOrb ? 0 : 1 }}
                  className="relative inline-flex shrink-0 items-center justify-center will-change-transform"
                >
                  {showHeroOrb && <ThermalOrb size={144} active={isStreaming} />}
                </div>

                <div
                  className="space-y-1.5 transition-opacity duration-300"
                  style={{ opacity: preloaderCovering ? 0 : 1 }}
                >
                  <h1 className="max-w-full break-words px-4 text-center font-serif text-3xl font-normal tracking-[-0.02em] text-[var(--text-primary)]">
                    {greeting.headline}
                  </h1>
                  <p className="mx-auto max-w-md text-[13px] font-light leading-relaxed text-[var(--text-secondary)]">
                    {!backendReady ? "Connecting to local library…" : greeting.subline}
                  </p>
                </div>

                <AnimatePresence>
                  {backendReady && corpusCount > 0 && composerDocked && !composerStandby && (
                    <motion.div
                      key="starter-chips"
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 6 }}
                      transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
                      className="mt-3 flex flex-wrap justify-center gap-2"
                    >
                      {STARTER_CHIPS.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          onClick={() => launchPrompt(prompt)}
                          className="cursor-pointer rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5 text-left text-[13px] text-[var(--text-secondary)] transition-all hover:border-[#949cfe]/50 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                        >
                          {prompt}
                        </button>
                      ))}
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            )
          ) : (
            <motion.div
              key="chat-thread"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.25 }}
              className="mx-auto flex max-w-3xl flex-col gap-6 py-2"
            >
              {(() => {
                let lastAssistantIdx = -1;
                let lastUserIdx = -1;
                for (let i = messages.length - 1; i >= 0; i--) {
                  if (lastAssistantIdx < 0 && messages[i].role === "assistant") {
                    lastAssistantIdx = i;
                  }
                  if (lastUserIdx < 0 && messages[i].role === "user") {
                    lastUserIdx = i;
                  }
                  if (lastAssistantIdx >= 0 && lastUserIdx >= 0) break;
                }

                // Group messages into turn pairs so the latest turn spans the full viewport height
                const turns: Array<Array<{ m: ChatMessage; idx: number }>> = [];
                messages.forEach((m, idx) => {
                  if (m.role === "user" || turns.length === 0) {
                    turns.push([{ m, idx }]);
                  } else {
                    turns[turns.length - 1].push({ m, idx });
                  }
                });

                const renderMessage = (m: ChatMessage, idx: number) => {
                if (m.role === "user") {
                  const canEdit = idx === lastUserIdx && !isStreaming && Boolean(onEditLastPrompt);
                  const isEditing = editingMsgId === m.id;
                  return (
                    <div key={m.id} data-chat-msg-id={m.id} className="group flex items-start justify-end gap-1.5">
                      {!isEditing && (
                        <div className="mt-2 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            onClick={() => handleCopy(m)}
                            title={copiedId === m.id ? "Copied" : "Copy prompt"}
                            className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          >
                            {copiedId === m.id ? (
                              <Check className="h-3.5 w-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingMsgId(m.id);
                                setEditDraft(m.content);
                              }}
                              title="Edit & resend prompt"
                              className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                      {isEditing ? (
                        <div className="w-full max-w-[82%] rounded-2xl rounded-br-md border border-[#949cfe]/55 bg-[var(--bg-elevated)] p-3 shadow-sm">
                          <textarea
                            autoFocus
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingMsgId(null);
                              } else if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                const trimmed = editDraft.trim();
                                if (trimmed) {
                                  setEditingMsgId(null);
                                  onEditLastPrompt?.(m.id, trimmed);
                                }
                              }
                            }}
                            rows={Math.min(6, Math.max(2, editDraft.split("\n").length))}
                            className="w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
                          />
                          <div className="mt-2 flex items-center justify-end gap-2 font-mono text-[11px]">
                            <button
                              type="button"
                              onClick={() => setEditingMsgId(null)}
                              className="cursor-pointer rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const trimmed = editDraft.trim();
                                if (trimmed) {
                                  setEditingMsgId(null);
                                  onEditLastPrompt?.(m.id, trimmed);
                                }
                              }}
                              className="cursor-pointer rounded-md bg-[#f1f0ff] px-2.5 py-1 font-medium text-[#050410] hover:bg-white"
                            >
                              Save &amp; Resend
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div
                          data-user-bubble-id={m.id}
                          className="lg-glass-card max-w-[82%] whitespace-pre-wrap rounded-2xl rounded-br-md px-4 py-2.5 text-[14.5px] leading-relaxed text-[var(--text-primary)] will-change-transform"
                        >
                          {m.content}
                        </div>
                      )}
                    </div>
                  );
                }

                const hasInlinePdfCitation = new RegExp(CITATION_REGEX.source, "i").test(m.content);
                const mentionsAnyPdf = /[A-Za-z0-9._-]+\.pdf\b/i.test(m.content);
                const isRefusalText = REFUSAL_TEXT_RE.test(m.content);
                const looksGrounded =
                  !m.isStreaming &&
                  m.content.trim().length > 40 &&
                  !isRefusalText &&
                  (hasInlinePdfCitation || mentionsAnyPdf);
                const trueAbstain =
                  Boolean(m.telemetry?.abstain) && (m.isStreaming || !looksGrounded);
                const effectiveLowConf =
                  !trueAbstain && m.telemetry?.lowConfidence && !looksGrounded
                    ? m.telemetry.lowConfidence
                    : undefined;

                const pdfSources: EvidenceRecord[] = [];
                const seenSrc = new Set<string>();
                let hasGraphContext = false;
                for (const rec of m.records ?? []) {
                  const cleanPid = cleanPaperFilename(rec.paper_id);
                  if (!cleanPid.toLowerCase().endsWith(".pdf")) {
                    hasGraphContext = true;
                    continue;
                  }
                  const key = `${cleanPid.toLowerCase()}:${rec.page_no}`;
                  if (!seenSrc.has(key)) {
                    seenSrc.add(key);
                    pdfSources.push(rec);
                  }
                }

                const isLatestAssistant = idx === lastAssistantIdx;
                const isLiveTurn = Boolean(liveMessageIds?.has(m.id));
                const isLibraryTurn = Boolean(libraryMessageIds?.has(m.id));
                const showFooter =
                  !m.isStreaming && (!isLiveTurn || revealedIds.has(m.id));

                return (
                  <motion.div
                    key={m.id}
                    data-chat-msg-id={m.id}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
                    className="flex items-start gap-3.5"
                  >
                    {/* Dedicated left gutter outside the glass card for the Active Reply Companion Orb */}
                    <div className="flex w-[60px] shrink-0 justify-center pt-1">
                      {isLatestAssistant ? (
                        <div
                          ref={orbAnchorRef}
                          data-orb-anchor="chat"
                          style={{ width: 56, height: 56, transformOrigin: "center center", opacity: hideOrb ? 0 : 1 }}
                          className="relative inline-flex shrink-0 items-center justify-center will-change-transform"
                        >
                          <ThermalOrb size={56} active={Boolean(m.isStreaming)} />
                        </div>
                      ) : (
                        <span
                          aria-hidden="true"
                          className="mt-3 h-2 w-2 rounded-full bg-[#6366f1]/70"
                        />
                      )}
                    </div>

                    <div
                      className={`lg-glass-card min-w-0 flex-1 overflow-visible rounded-2xl px-5 py-4 ${
                        trueAbstain ? "guardrail-abstain-rim" : ""
                      }`}
                    >
                      <div className="min-w-0">
                        {/* Keep subtle searching state visible until first rendered character */}
                        {m.isStreaming && !m.content && !trueAbstain && (
                          <div className="flex min-h-[40px] items-center text-[13px] text-[var(--text-secondary)]">
                            <span>Searching loaded papers…</span>
                          </div>
                        )}

                        {/* Render abstain banner IMMEDIATELY on abstain SSE event — never gated on showFooter */}
                        {(m.telemetry?.abstain || (!m.isStreaming && effectiveLowConf)) && (
                          <GuardrailBanner
                            abstain={trueAbstain ? m.telemetry?.abstain : undefined}
                            lowConfidence={!trueAbstain && !m.isStreaming ? effectiveLowConf : undefined}
                          />
                        )}

                        {m.content && (
                          <div data-assistant-prose="true">
                            <MemoizedAssistantMarkdown
                              content={m.content}
                              isStreaming={Boolean(m.isStreaming)}
                              shouldAnimate={isLiveTurn}
                              haltSignal={isLatestAssistant ? haltRevealSignal : 0}
                              records={m.records}
                              evidenceMap={m.evidence_map}
                              titleMap={paperTitleMap}
                              activePdfPaperId={activePdfPaperId}
                              activePdfPage={activePdfPage}
                              onRevealComplete={() => {
                                setRevealedIds((prev) => {
                                  if (prev.has(m.id)) return prev;
                                  const next = new Set(prev);
                                  next.add(m.id);
                                  return next;
                                });
                              }}
                              onCitationClick={onCitationClick}
                            />
                          </div>
                        )}

                        {/* Show clickable Verified Sources ONLY once reveal completes on non-LIBRARY grounded answers */}
                        {showFooter && !isLibraryTurn && !trueAbstain && !isRefusalText && (pdfSources.length > 0 || hasGraphContext) && (
                          <div className="mt-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                            <div className="mb-2 flex items-center justify-between gap-2 font-mono text-[11px] uppercase tracking-wider text-[var(--text-secondary)]">
                              <span className="flex items-center gap-1.5">
                                <BookOpen className="h-3.5 w-3.5 text-[#949cfe]" />
                                <span>Sources ({pdfSources.length})</span>
                              </span>
                              {hasGraphContext && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] px-2.5 py-0.5 text-[11px] normal-case text-[#cedffc]">
                                  <Network className="h-3 w-3" /> Graph linked
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-2">
                              {pdfSources.slice(0, 8).map((rec) => {
                                const pid = cleanPaperFilename(rec.paper_id);
                                const openNow = isSourceOpen(pid, rec.page_no);
                                return (
                                  <button
                                    key={`${rec.cid}-${rec.page_no}`}
                                    type="button"
                                    onClick={(e) =>
                                      onCitationClick(
                                        pid,
                                        rec.page_no,
                                        e.currentTarget.getBoundingClientRect(),
                                        rec.text.slice(0, 160),
                                        rec
                                      )
                                    }
                                    className={`inline-flex max-w-[290px] cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-left font-mono text-xs transition-colors ${
                                      openNow
                                        ? "border-[#949cfe]/85 bg-[#4949fe]/22 text-white shadow-[0_0_12px_rgba(73,73,254,0.28)]"
                                        : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]/85 text-[var(--text-secondary)] hover:border-[#949cfe]/65 hover:text-[var(--text-primary)]"
                                    }`}
                                    title={
                                      rec.section
                                        ? `${pid} · p.${rec.page_no} · ${rec.section}`
                                        : `${pid} · p.${rec.page_no}`
                                    }
                                  >
                                    <span
                                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                        openNow ? "bg-white" : "bg-[#949cfe]"
                                      }`}
                                    />
                                    <span className="shrink-0 whitespace-nowrap font-mono text-[11px] font-medium">
                                      {(() => {
                                        const cleanKey = cleanPaperFilename(rec.paper_id).toLowerCase();
                                        const t = paperTitleMap[cleanKey];
                                        const shortTitle = t
                                          ? t.length > 30
                                            ? `${t.slice(0, 28)}…`
                                            : t
                                          : formatSourcePaperLabel(rec.paper_id);
                                        return `${shortTitle}${rec.page_no ? `, p.${rec.page_no}` : ""}`;
                                      })()}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {showFooter && m.content && (
                          <div className="mt-3 flex items-center gap-2 transition-opacity duration-200">
                            <button
                              type="button"
                              onClick={() => handleCopy(m)}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] px-2.5 py-1 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                            >
                              {copiedId === m.id ? (
                                <>
                                  <Check className="h-3.5 w-3.5 text-emerald-400" /> Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3.5 w-3.5" /> Copy
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              disabled={ttsBlocked && speakingMsgId !== m.id}
                              onClick={() => void speakMessage(m)}
                              title={
                                ttsBlocked && speakingMsgId !== m.id
                                  ? `Offline TTS unavailable: ${ttsBlockReason}`
                                  : speakingMsgId === m.id
                                    ? "Stop speaking"
                                    : "Read aloud (offline)"
                              }
                              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                                speakingMsgId === m.id
                                  ? "border-[#949cfe]/65 bg-[#4949fe]/18 text-[#4949fe] dark:text-[#cedffc]"
                                  : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[#949cfe]/55 hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {ttsLoadingId === m.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : speakingMsgId === m.id ? (
                                <Square className="h-3 w-3 fill-current" />
                              ) : (
                                <Volume2 className="h-3.5 w-3.5" />
                              )}
                              {speakingMsgId === m.id ? "Stop" : "Speak"}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleAuditDownload(m, idx)}
                              disabled={auditingId === m.id}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] px-2.5 py-1 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/55 hover:text-[var(--text-primary)] disabled:opacity-40"
                            >
                              <FileCheck2 className="h-3.5 w-3.5" />
                              {auditingId === m.id ? "Exporting…" : "Audit .md"}
                            </button>

                            {onTogglePinFinding && (() => {
                              const isPinned = Boolean(pinnedFindingIds?.has(m.id));
                              const prevUserQ =
                                [...messages.slice(0, idx)]
                                  .reverse()
                                  .find((x) => x.role === "user")?.content ?? "";
                              return (
                                <button
                                  type="button"
                                  onClick={() => onTogglePinFinding(m, prevUserQ)}
                                  title={isPinned ? "Remove from Findings" : "Pin to Findings"}
                                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors ${
                                    isPinned
                                      ? "border-[#949cfe]/65 bg-[#4949fe]/18 text-[#4949fe] dark:text-[#cedffc]"
                                      : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[#949cfe]/55 hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  <Bookmark className={`h-3.5 w-3.5 ${isPinned ? "fill-current" : ""}`} />
                                  {isPinned ? "Saved" : "Pin"}
                                </button>
                              );
                            })()}
                          </div>
                        )}

                        {isLatestAssistant &&
                          showFooter &&
                          !trueAbstain &&
                          !isRefusalText &&
                          m.followups &&
                          m.followups.length > 0 && (
                            <div className="mt-3.5 flex flex-wrap gap-2">
                              {m.followups.map((q, fi) => (
                                <motion.button
                                  key={`${m.id}-fu-${fi}`}
                                  type="button"
                                  initial={{ opacity: 0, y: 6 }}
                                  animate={{ opacity: 1, y: 0 }}
                                  transition={{
                                    duration: 0.28,
                                    delay: fi * 0.07,
                                    ease: [0.22, 1, 0.36, 1],
                                  }}
                                  onClick={() => launchPrompt(q)}
                                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1.5 text-left text-[12.5px] leading-snug tracking-[0.012em] [word-spacing:0.1em] text-[var(--text-secondary)] transition-colors hover:border-[#949cfe]/55 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                                >
                                  <Sparkles className="h-3 w-3 shrink-0 text-[#949cfe]" />
                                  <span>{q}</span>
                                </motion.button>
                              ))}
                            </div>
                          )}
                      </div>
                    </div>
                  </motion.div>
                );
                };

                return turns.map((turn, turnIdx) => {
                  const isLatestTurn = turnIdx === turns.length - 1;
                  return (
                    <div
                      key={turn[0].m.id}
                      className={`flex flex-col gap-5 ${
                        isLatestTurn ? "min-h-[calc(100vh-215px)]" : ""
                      }`}
                    >
                      {turn.map(({ m, idx }) => renderMessage(m, idx))}
                    </div>
                  );
                });
              })()}
              <div ref={bottomRef} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Bottom Docked / Continuously Airborne Composer Card */}
      <div className="relative shrink-0 px-4 pb-4 pt-2 sm:px-8">
        {incognito && (
          <div className="mx-auto mb-1.5 flex max-w-3xl justify-end">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#949cfe]/35 bg-[#4949fe]/12 px-2.5 py-0.5 font-mono text-[11px] text-[#cedffc]">
              <EyeOff className="h-3 w-3 text-[#949cfe]" />
              Incognito · not saved
            </span>
          </div>
        )}
        {/* @paper Quick-Scope Mentions Popover */}
        {mentionQuery !== null && mentionMatches.length > 0 && !composerDisabled && (
          <div className="absolute bottom-full left-4 right-4 z-[85] mx-auto mb-1.5 max-w-3xl px-0 sm:left-8 sm:right-8">
            <div className="w-full max-w-sm overflow-hidden rounded-xl border border-[#949cfe]/35 bg-[#0b0a1b]/95 p-1 shadow-2xl backdrop-blur-xl">
              {mentionMatches.map((p, i) => (
                <button
                  key={p.paper_id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insertMention(p.paper_id)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-xs transition-colors ${
                    i === mentionIdx
                      ? "bg-[#4949fe]/25 text-[#f1f0ff]"
                      : "text-[var(--text-secondary)] hover:bg-white/5 hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span className="truncate">{p.paper_id.replace(/\.pdf$/i, "")}</span>
                  <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                    {p.chunks}c{p.tables ? ` · ${p.tables}t` : ""}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div
          ref={composerShellRef}
          onClick={() => {
            if (composerStandby && !isWaking && onWakeLlm) {
              setWaking(true);
              onWakeLlm();
            }
          }}
          className={`relative mx-auto max-w-3xl rounded-[24px] will-change-transform ${
            hideComposerForBgIngest
              ? "invisible pointer-events-none h-0 overflow-hidden opacity-0"
              : composerAirborne
                ? "z-[90] pointer-events-none opacity-100"
                : "z-20 opacity-100"
          }`}
        >
          {beamActive && (
            <svg
              className="pointer-events-none absolute -inset-[1px] z-20 h-[calc(100%+2px)] w-[calc(100%+2px)] overflow-visible"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id="litgraph-beam-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="rgba(73, 73, 254, 0.42)" />
                  <stop offset="32%" stopColor="rgba(148, 156, 254, 0.70)" />
                  <stop offset="66%" stopColor="rgba(254, 95, 20, 0.65)" />
                  <stop offset="92%" stopColor="rgba(255, 254, 113, 0.58)" />
                  <stop offset="100%" stopColor="rgba(255, 255, 255, 0.52)" />
                </linearGradient>
              </defs>
              <rect
                x="1"
                y="1"
                width="calc(100% - 2px)"
                height="calc(100% - 2px)"
                rx="24"
                ry="24"
                fill="none"
                stroke="url(#litgraph-beam-grad)"
                strokeWidth="2.4"
                strokeLinecap="round"
                pathLength={100}
                className="svg-beam-glow opacity-25"
              />
              <rect
                x="1"
                y="1"
                width="calc(100% - 2px)"
                height="calc(100% - 2px)"
                rx="24"
                ry="24"
                fill="none"
                stroke="url(#litgraph-beam-grad)"
                strokeWidth="1.05"
                strokeLinecap="round"
                pathLength={100}
                className="svg-beam-path opacity-62"
              />
            </svg>
          )}

          <div
            className={`lg-glass-composer relative z-10 overflow-hidden transition-[min-height,height,border-radius] duration-300 ease-out ${
              voice.listening || voice.thinking || voice.polishing || voice.settling
                ? "h-[138px] rounded-[22px]"
                : "min-h-[52px] rounded-2xl"
            }`}
          >
            <canvas
              ref={vanishCanvasRef}
              className="pointer-events-none absolute inset-x-0 top-0 z-20 h-14 w-full"
              aria-hidden="true"
            />

            {(voice.listening || voice.thinking || voice.polishing || voice.settling) && (
              <div className="absolute inset-0 z-30">
                <GlyphMoundVoiceInput
                  variant="glyph"
                  embedded
                  liveMode
                  livePhase={
                    voice.listening
                      ? "listening"
                      : voice.settling
                        ? "settling"
                        : voice.polishing
                          ? "polishing"
                          : "thinking"
                  }
                  liveTranscript={voice.transcript}
                  polishedTranscript={voice.polishedTranscript}
                  onSettleComplete={voice.completeSettle}
                  liveAudioLevelRef={voice.audioLevelRef}
                  placeholder="Tap the key and speak"
                  listeningLabel={
                    voice.errorMsg
                      ? voice.errorMsg
                      : "Listening offline… Press Enter to stop"
                  }
                  onLiveButtonPress={voice.toggle}
                />
              </div>
            )}
            {voice.errorMsg && !(voice.listening || voice.thinking || voice.polishing || voice.settling) && (
              <div className="px-4 pt-1.5 font-mono text-[11px] text-amber-400">
                {voice.errorMsg}
              </div>
            )}

            <div
              className={`flex items-end gap-2 px-3 py-2.5 transition-opacity duration-200 ${
                voice.listening || voice.thinking || voice.polishing || voice.settling
                  ? "pointer-events-none opacity-0"
                  : "opacity-100"
              }`}
            >
              {onStageFiles && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const files = Array.from(e.target.files ?? []);
                      if (files.length > 0) onStageFiles(files);
                      e.currentTarget.value = "";
                    }}
                  />
                  <button
                    type="button"
                    disabled={composerDisabled}
                    onClick={() => fileInputRef.current?.click()}
                    title="Add PDFs to corpus"
                    className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-transparent text-[var(--text-secondary)] transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-35"
                  >
                    <Paperclip className="h-4 w-4" />
                  </button>
                </>
              )}
              <div className="relative min-w-0 flex-1">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={input}
                  disabled={composerDisabled}
                  readOnly={voice.listening || voice.thinking || voice.polishing || voice.settling}
                  onChange={(e) => {
                    setInput(e.target.value);
                    updateMentionState(e.target.value, e.target.selectionStart ?? e.target.value.length);
                  }}
                  onClick={(e) => {
                    const t = e.currentTarget;
                    updateMentionState(t.value, t.selectionStart ?? t.value.length);
                  }}
                  onKeyDown={handleKeyDown}
                  aria-label="Ask LitGraph (type @ to scope to a paper)"
                  className="block max-h-[148px] w-full resize-none bg-transparent py-0.5 text-[14px] leading-[1.55] text-[var(--text-primary)] outline-none disabled:cursor-pointer"
                />
                {!input && (
                  <div className="pointer-events-none absolute inset-0 flex items-center overflow-hidden">
                    <AnimatePresence mode="wait">
                      <motion.span
                        key={activePlaceholder}
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: 0.28 }}
                        className="truncate text-[14px] text-[var(--text-muted)]"
                      >
                        {activePlaceholder}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseEnter={() => {
                    if (sttBlocked) return;
                    if (sttModel === "tinyasr" && tinyAsrAvailable) {
                      preloadTinyAsr();
                    } else if (sttModel === "auto" && streamingSttAvailable) {
                      warmupOfflineStt("base.en");
                    } else {
                      warmupOfflineStt(sttModel === "tinyasr" ? "tiny.en" : sttModel);
                    }
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    e.currentTarget.blur();
                    if (sttBlocked && !voice.listening) return;
                    if (!voice.listening) {
                      textareaRef.current?.blur();
                      voiceBaseRef.current = inputRef.current.trim();
                    }
                    voice.toggle();
                    if (voice.listening) {
                      setTimeout(() => textareaRef.current?.focus(), 20);
                    }
                  }}
                  disabled={composerDisabled || !voice.supported || (sttBlocked && !voice.listening)}
                  title={
                    !voice.supported
                      ? "Voice dictation unavailable in this browser"
                      : sttBlocked && !voice.listening
                        ? `Offline STT unavailable: ${sttBlockReason}`
                        : voice.listening
                          ? "Stop dictation"
                          : "Dictate query (Win+H / Alt+H · Any key stops)"
                  }
                  className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border transition-colors disabled:opacity-35 ${
                    voice.listening
                      ? "border-[#949cfe]/75 bg-[#4949fe]/24 text-[#cedffc]"
                      : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {voice.listening ? (
                    <Square className="h-3 w-3 fill-current" />
                  ) : (
                    <Mic className="h-4 w-4" />
                  )}
                </button>

                {isStreaming ? (
                  <button
                    type="button"
                    onClick={() => {
                      setHaltRevealSignal((n) => n + 1);
                      onStop();
                    }}
                    className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-[#949cfe]/45 bg-[#4949fe]/18 px-3 font-mono text-xs text-[#cedffc] transition-colors hover:bg-[#4949fe]/30"
                  >
                    <Square className="h-3 w-3 fill-current" /> Stop
                  </button>
                ) : (
                  <button
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      submitQuery();
                    }}
                    disabled={composerDisabled || !input.trim()}
                    title="Send (Enter) · New line (Shift+Enter)"
                    className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#f1f0ff] text-[#050410] transition-all hover:opacity-90 disabled:bg-[var(--bg-subtle)] disabled:text-[var(--text-muted)] disabled:opacity-60"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}