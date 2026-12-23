// Synthesized WebAudio SFX for the spectator UI. No audio files, no network.
// Every public method is failure-tolerant: audio must never break the UI.

export class SoundFX {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.noiseBuffer = null;
    this.muted = false;
    this.volume = 0.3;
    this.lastPlayed = new Map();
    this.enabled = false;
  }

  /** Must only be called from a user gesture (or after one). */
  init() {
    if (this.ctx) return;
    try {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return;
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : this.volume;
      this.master.connect(this.ctx.destination);

      const rate = this.ctx.sampleRate || 44100;
      const len = Math.max(1, Math.floor(rate * 0.8));
      const buf = this.ctx.createBuffer(1, len, rate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      this.noiseBuffer = buf;
      this.enabled = true;
    } catch {
      this.ctx = null;
      this.master = null;
      this.enabled = false;
    }
  }

  unlock() {
    try {
      this.init();
      if (!this.ctx) return;
      if (this.ctx.state === 'suspended') {
        const p = this.ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }

  setMuted(muted) {
    this.muted = !!muted;
    try {
      if (this.ctx && this.master) {
        const now = this.ctx.currentTime;
        this.master.gain.cancelScheduledValues(now);
        this.master.gain.setTargetAtTime(this.muted ? 0 : this.volume, now, 0.02);
      }
    } catch {
      /* ignore */
    }
  }

  _ready() {
    if (!this.ctx || !this.master || this.muted) return false;
    try {
      if (this.ctx.state === 'suspended') {
        const p = this.ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  _gate(key, gapMs) {
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const prev = this.lastPlayed.get(key) || 0;
    if (now - prev < gapMs) return false;
    this.lastPlayed.set(key, now);
    return true;
  }

  _tone({ freq, endFreq, dur, type = 'square', gain = 0.1, delay = 0 }) {
    const ctx = this.ctx;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    const f0 = Math.max(20, freq);
    const f1 = Math.max(20, endFreq == null ? freq : endFreq);
    osc.frequency.setValueAtTime(f0, t0);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(f1, t0 + Math.max(0.01, dur));
    const peak = Math.max(0.0002, gain);
    const attack = Math.min(0.012, dur * 0.25);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(this.master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  _noise({ dur, filter = 'lowpass', f0 = 1000, f1 = null, gain = 0.12, delay = 0, q = 1 }) {
    const ctx = this.ctx;
    if (!this.noiseBuffer) return;
    const t0 = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    const flt = ctx.createBiquadFilter();
    flt.type = filter;
    flt.Q.value = q;
    flt.frequency.setValueAtTime(Math.max(40, f0), t0);
    if (f1 != null) flt.frequency.exponentialRampToValueAtTime(Math.max(40, f1), t0 + Math.max(0.01, dur));
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t0 + Math.min(0.01, dur * 0.25));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(flt);
    flt.connect(g);
    g.connect(this.master);
    src.start(t0);
    src.stop(t0 + dur + 0.03);
  }

  _safe(fn) {
    try {
      if (!this._ready()) return;
      fn();
    } catch {
      /* never let audio break the UI */
    }
  }

  shoot() {
    this._safe(() => {
      if (!this._gate('shoot', 45)) return;
      this._tone({ freq: 240, endFreq: 70, dur: 0.09, type: 'sawtooth', gain: 0.09 });
      this._noise({ dur: 0.07, filter: 'bandpass', f0: 1900, f1: 500, gain: 0.08, q: 0.9 });
    });
  }

  bounce() {
    this._safe(() => {
      if (!this._gate('bounce', 35)) return;
      this._tone({ freq: 1500, endFreq: 980, dur: 0.085, type: 'triangle', gain: 0.06 });
      this._noise({ dur: 0.035, filter: 'highpass', f0: 2800, f1: 4200, gain: 0.035 });
    });
  }

  brickHit() {
    this._safe(() => {
      if (!this._gate('brickHit', 45)) return;
      this._noise({ dur: 0.1, filter: 'lowpass', f0: 1100, f1: 300, gain: 0.1 });
      this._tone({ freq: 140, endFreq: 72, dur: 0.09, type: 'square', gain: 0.05 });
    });
  }

  brickBreak() {
    this._safe(() => {
      if (!this._gate('brickBreak', 55)) return;
      this._noise({ dur: 0.22, filter: 'lowpass', f0: 900, f1: 160, gain: 0.16 });
      this._noise({ dur: 0.08, filter: 'highpass', f0: 2200, gain: 0.05 });
      this._tone({ freq: 105, endFreq: 42, dur: 0.2, type: 'sawtooth', gain: 0.07 });
    });
  }

  hit() {
    this._safe(() => {
      if (!this._gate('hit', 35)) return;
      this._tone({ freq: 880, endFreq: 260, dur: 0.08, type: 'square', gain: 0.08 });
      this._noise({ dur: 0.06, filter: 'bandpass', f0: 1500, f1: 700, gain: 0.07 });
    });
  }

  explode() {
    this._safe(() => {
      if (!this._gate('explode', 75)) return;
      this._noise({ dur: 0.55, filter: 'lowpass', f0: 1400, f1: 70, gain: 0.22, q: 0.7 });
      this._tone({ freq: 130, endFreq: 28, dur: 0.5, type: 'sine', gain: 0.2 });
      this._noise({ dur: 0.09, filter: 'highpass', f0: 1800, gain: 0.08 });
    });
  }

  forfeit() {
    this._safe(() => {
      if (!this._gate('forfeit', 150)) return;
      this._tone({ freq: 420, endFreq: 170, dur: 0.28, type: 'triangle', gain: 0.07 });
    });
  }

  tick() {
    this._safe(() => {
      if (!this._gate('tick', 120)) return;
      this._tone({ freq: 760, dur: 0.08, type: 'square', gain: 0.055 });
      this._tone({ freq: 1520, dur: 0.04, type: 'triangle', gain: 0.03 });
    });
  }

  go() {
    this._safe(() => {
      this._tone({ freq: 880, endFreq: 1320, dur: 0.32, type: 'triangle', gain: 0.11 });
      this._tone({ freq: 1320, endFreq: 1760, dur: 0.28, type: 'square', gain: 0.04, delay: 0.04 });
    });
  }

  victory() {
    this._safe(() => {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((n, i) => {
        this._tone({ freq: n, dur: 0.44, type: 'triangle', gain: 0.09, delay: i * 0.12 });
        this._tone({ freq: n * 2, dur: 0.24, type: 'sine', gain: 0.03, delay: i * 0.12 + 0.02 });
      });
      this._tone({ freq: 130.81, dur: 0.9, type: 'sine', gain: 0.07, delay: 0 });
    });
  }
}
