"use client";

const MUTE_KEY = "litgraph_sound_muted";

class LitgraphSoundEngine {
  private ctx: AudioContext | null = null;
  private muted = false;
  private unlocked = false;

  constructor() {
    if (typeof window !== "undefined") {
      try {
        this.muted = window.localStorage.getItem(MUTE_KEY) === "1";
      } catch {
        this.muted = false;
      }
      const unlock = () => {
        this.ensureContext();
        if (this.ctx && this.ctx.state === "suspended") {
          this.ctx.resume().catch(() => {});
        }
        this.unlocked = true;
      };
      window.addEventListener("pointerdown", unlock, { passive: true });
      window.addEventListener("keydown", unlock, { passive: true });
    }
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined" || this.muted) return null;
    if (!this.ctx) {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      try {
        this.ctx = new AC();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === "suspended" && this.unlocked) {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx.state === "running" ? this.ctx : null;
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(next: boolean): void {
    this.muted = next;
    try {
      window.localStorage.setItem(MUTE_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
    if (!next) {
      this.unlocked = true;
      this.ensureContext();
      this.playSoftClick();
    }
  }

  private tone(
    freq: number,
    endFreq: number,
    dur: number,
    gainPeak: number,
    type: OscillatorType = "sine",
    delay = 0
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + dur);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + Math.min(0.014, dur * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  private noiseBurst(
    dur: number,
    gainPeak: number,
    filterType: BiquadFilterType,
    freqStart: number,
    freqEnd: number,
    q = 1.2,
    delay = 0
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const len = Math.max(256, Math.floor(ctx.sampleRate * dur));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

    const src = ctx.createBufferSource();
    src.buffer = buf;

    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(freqStart, now);
    if (freqEnd !== freqStart) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + dur);
    }

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + Math.min(0.01, dur * 0.2));
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
    src.stop(now + dur + 0.02);
  }

  playSoftClick() {
    this.tone(540, 680, 0.06, 0.045, "sine");
  }

  playTileTick(index: number) {
    const scale = [392, 440, 523.25, 587.33, 659.25];
    const f = scale[index % scale.length];
    this.tone(f, f * 1.01, 0.14, 0.04, "triangle");
  }

  playOrbUnify() {
    this.tone(196, 293.66, 0.55, 0.055, "sine", 0);
    this.tone(392, 587.33, 0.65, 0.04, "sine", 0.06);
    this.tone(587.33, 880, 0.55, 0.028, "triangle", 0.14);
  }

  playStagePlop(index = 0) {
    const base = 360 + (index % 5) * 42;
    this.tone(base * 0.72, base * 1.15, 0.11, 0.055, "sine");
  }

  playFigurineHop(index = 0) {
    const base = 280 + (index % 6) * 34;
    this.tone(base, base * 1.55, 0.14, 0.042, "sine");
  }

  playTickle() {
    this.tone(620, 920, 0.07, 0.05, "sine", 0);
    this.tone(760, 1140, 0.08, 0.045, "sine", 0.07);
    this.tone(860, 1080, 0.06, 0.035, "triangle", 0.14);
  }

  playArrowRelease(golden = false) {
    if (golden) {
      this.tone(523.25, 1046.5, 0.24, 0.06, "triangle", 0);
      this.tone(783.99, 1567.98, 0.28, 0.04, "sine", 0.03);
      this.noiseBurst(0.14, 0.035, "bandpass", 2400, 900, 1.5);
    } else {
      this.tone(340, 175, 0.09, 0.04, "triangle", 0);
      this.noiseBurst(0.09, 0.028, "bandpass", 1800, 680, 1.4);
    }
  }

  playBalloonPop(pitchBoost = 0) {
    const f = 1350 + pitchBoost * 85 + Math.random() * 180;
    this.noiseBurst(0.075, 0.12, "bandpass", f, 260, 1.1);
    this.tone(240 + pitchBoost * 18, 72, 0.08, 0.07, "sine");
  }

  playBalloonBoing() {
    this.tone(190, 295, 0.11, 0.05, "sine", 0);
    this.tone(295, 220, 0.12, 0.04, "sine", 0.09);
  }

  playDockLand() {
    // Soft cushioned thud + awakening harmonic shimmer
    this.tone(135, 52, 0.18, 0.09, "sine", 0);
    this.tone(392, 392, 0.42, 0.035, "sine", 0.07);
    this.tone(587.33, 587.33, 0.48, 0.03, "sine", 0.12);
    this.tone(783.99, 783.99, 0.52, 0.022, "triangle", 0.17);
  }

  playPromptSend() {
    this.tone(360, 560, 0.12, 0.045, "sine", 0);
    this.noiseBurst(0.08, 0.022, "highpass", 1600, 3200, 0.9);
  }

  playMicStart() {
    this.tone(440, 587.33, 0.11, 0.05, "sine", 0);
    this.tone(587.33, 783.99, 0.14, 0.045, "sine", 0.07);
  }

  playMicStop() {
    this.tone(660, 440, 0.12, 0.045, "sine", 0);
  }

  playGlyphTick() {
    const f = 780 + Math.random() * 340;
    this.tone(f, f * 1.06, 0.035, 0.018, "sine");
  }

  playSparkLaunch() {
    this.tone(520, 1180, 0.26, 0.04, "sine", 0);
    this.noiseBurst(0.18, 0.02, "bandpass", 2200, 4200, 2.0);
  }

  playSparkLand() {
    this.tone(880, 880, 0.34, 0.045, "sine", 0);
    this.tone(1318.5, 1318.5, 0.38, 0.026, "triangle", 0.03);
  }

  playPageTurn() {
    this.noiseBurst(0.16, 0.045, "bandpass", 900, 2200, 0.85);
  }
}

export const soundFX = new LitgraphSoundEngine();