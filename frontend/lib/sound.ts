"use client";

const MUTE_KEY = "litgraph_sound_muted";

class LitgraphSoundEngine {
  private ctx: AudioContext | null = null;
  private muted = false;
  private unlocked = false;
  private lastStageAt = 0;
  private lastHopAt = 0;
  private lastGlyphAt = 0;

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

  private softTone(
    freq: number,
    endFreq: number,
    dur: number,
    gainPeak: number,
    cutoffHz = 1400,
    delay = 0
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, endFreq), now + dur);
    }

    filter.type = "lowpass";
    filter.frequency.setValueAtTime(cutoffHz, now);
    filter.Q.value = 0.7;

    const attack = Math.min(0.022, dur * 0.28);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur + 0.03);
  }

  private softNoise(
    dur: number,
    gainPeak: number,
    filterType: BiquadFilterType,
    freqStart: number,
    freqEnd: number,
    q = 0.9,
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
      filter.frequency.exponentialRampToValueAtTime(Math.max(60, freqEnd), now + dur);
    }

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + Math.min(0.016, dur * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
    src.stop(now + dur + 0.03);
  }

  playSoftClick() {
    this.softTone(420, 460, 0.075, 0.022, 1100);
  }

  playTileTick(index: number) {
    // Muted warm glass pentatonic pulse (never shrill 8-bit)
    const scale = [261.63, 293.66, 329.63, 392.0, 440.0];
    const f = scale[index % scale.length];
    this.softTone(f, f * 1.004, 0.22, 0.02, 950);
  }

  playOrbUnify() {
    this.softTone(196, 220, 0.72, 0.028, 850, 0);
    this.softTone(293.66, 329.63, 0.78, 0.022, 1100, 0.08);
    this.softTone(440, 523.25, 0.85, 0.016, 1300, 0.16);
  }

  playStagePlop(count = 1) {
    // Throttled gentle chord — prevents 10-file drop distortion
    const now = performance.now();
    if (now - this.lastStageAt < 120) return;
    this.lastStageAt = now;
    const notes = count > 2 ? [293.66, 369.99, 440] : [329.63, 440];
    notes.forEach((f, idx) => {
      this.softTone(f * 0.92, f, 0.16, 0.022, 1050, idx * 0.055);
    });
  }

  playFigurineHop(index = 0) {
    const now = performance.now();
    if (now - this.lastHopAt < 115) return;
    this.lastHopAt = now;
    const scale = [246.94, 293.66, 329.63, 369.99, 392.0];
    const f = scale[index % scale.length];
    this.softTone(f, f * 1.18, 0.13, 0.018, 900);
  }

  playTickle() {
    this.softTone(440, 587.33, 0.09, 0.022, 1200, 0);
    this.softTone(523.25, 659.25, 0.1, 0.018, 1300, 0.075);
  }

  playArrowRelease(golden = false) {
    if (golden) {
      this.softTone(392, 587.33, 0.32, 0.03, 1500, 0);
      this.softTone(587.33, 783.99, 0.36, 0.022, 1800, 0.04);
      this.softNoise(0.14, 0.018, "bandpass", 1500, 700, 1.1);
    } else {
      this.softTone(260, 165, 0.1, 0.02, 900, 0);
      this.softNoise(0.09, 0.016, "bandpass", 1350, 560, 1.0);
    }
  }

  playBalloonPop(pitchBoost = 0) {
    const f = 920 + Math.min(6, pitchBoost) * 60;
    this.softNoise(0.065, 0.055, "bandpass", f, 240, 0.95);
    this.softTone(195 + Math.min(6, pitchBoost) * 14, 72, 0.085, 0.038, 650);
  }

  playBalloonBoing() {
    this.softTone(165, 220, 0.12, 0.024, 720, 0);
    this.softTone(220, 180, 0.14, 0.018, 680, 0.09);
  }

  playDockLand() {
    this.softTone(118, 54, 0.2, 0.05, 420, 0);
    this.softTone(293.66, 293.66, 0.45, 0.02, 1050, 0.06);
    this.softTone(440, 440, 0.52, 0.016, 1200, 0.12);
  }

  playPromptSend() {
    this.softTone(293.66, 392, 0.16, 0.022, 1100, 0);
    this.softNoise(0.11, 0.012, "bandpass", 1100, 2100, 0.8);
  }

  playMicStart() {
    this.softTone(329.63, 440, 0.13, 0.024, 1100, 0);
    this.softTone(440, 523.25, 0.16, 0.02, 1250, 0.07);
  }

  playMicStop() {
    this.softTone(440, 329.63, 0.14, 0.022, 1050, 0);
  }

  playGlyphTick() {
    // Heavily throttled whisper-soft pulse (max ~2.5/sec, zero machine-gun clicking)
    const now = performance.now();
    if (now - this.lastGlyphAt < 390) return;
    this.lastGlyphAt = now;
    const f = 460 + Math.random() * 140;
    this.softTone(f, f * 1.03, 0.05, 0.01, 880);
  }

  playSparkLaunch() {
    // Pitch-neutral airy shimmer (no cartoon upward slide)
    this.softNoise(0.16, 0.014, "bandpass", 1900, 2600, 1.2);
    this.softTone(329.63, 336, 0.14, 0.012, 950, 0);
  }

  playSparkLand() {
    // Quiet muted glass tap
    this.softTone(523.25, 493.88, 0.14, 0.018, 1050, 0);
  }

  playPageTurn() {
    // Soft paper brush with gentle swell instead of percussive snap
    this.softNoise(0.24, 0.02, "bandpass", 620, 1350, 0.55);
  }

  private lastStretchAt = 0;

  playEquip(pitchOffset = 0) {
    const freqs = [523.25, 659.25, 783.99];
    freqs.forEach((f, idx) => {
      this.softTone(f * (1 + pitchOffset * 0.04), f * (1 + pitchOffset * 0.04), 0.2, 0.026, 1600, idx * 0.045);
    });
  }

  playStretch(ratio: number) {
    const now = performance.now();
    if (now - this.lastStretchAt < 85) return;
    this.lastStretchAt = now;
    this.softTone(140 + ratio * 180, 170 + ratio * 210, 0.055, 0.016, 950);
  }

  playSlowMoDrop() {
    this.softTone(115, 34, 0.85, 0.085, 380, 0);
    this.softNoise(0.65, 0.028, "bandpass", 850, 220, 1.5, 0.02);
  }

  playGiggle() {
    const notes = [660, 880, 784, 988, 1175];
    notes.forEach((f, i) => {
      this.softTone(f, f * 1.07, 0.075, 0.02, 1600, i * 0.048);
    });
  }

  playVictory() {
    const chord = [523.25, 659.25, 783.99, 1046.5];
    chord.forEach((f, i) => {
      this.softTone(f, f, 0.32, 0.022, 1500, i * 0.055);
    });
  }

  playThud() {
    this.softTone(135, 42, 0.17, 0.06, 420);
  }
}

export const soundFX = new LitgraphSoundEngine();