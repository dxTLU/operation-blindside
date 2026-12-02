// =============================================================================
// music.js — adaptive score. Everything is synthesized, so it works with no
// files; recorded loops (music_calm / music_tension / music_chase in
// audio/manifest.json) replace the synth layers if present.
//
// Two numbers drive it, smoothed so it never lurches:
//   tension 0..1  something is near / looking for you
//   danger  0..1  you are being chased / watched right now
//
//   LAYER     what                                         driven by
//   pad       slow minor drone, filter breathes             always (fades with danger)
//   pulse     low muted bass ticks, tempo 70 → 132 bpm       tension
//   cluster   high dissonant tremolo (a semitone rub)        danger
//   stings    one-shots: 'spotted', 'caught', 'win'
//
// Usage: music.start(); every frame music.update(dt, { tension, danger });
//        music.sting('spotted'); music.stop();
// =============================================================================
import { clamp } from './state.js';

const D2 = 73.42;                                 // root
const hz = semis => D2 * Math.pow(2, semis / 12);

export class Music {
  constructor(engine) {
    this.a = engine;           // AudioEngine
    this.on = false;
    this.t = 0; this.d = 0;    // smoothed tension / danger
    this.nextBeat = 0; this.beat = 0;
  }

  get ctx() { return this.a.ctx; }

  start() {
    if (this.on || !this.a.ready) return;
    this.on = true;
    if (!this.built) this._build();
    const now = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(now);
    this.out.gain.setTargetAtTime(1, now, 1.5);
    this.nextBeat = now + 0.3;
  }

  stop(fade = 1.2) {
    if (!this.on) return;
    this.on = false;
    const now = this.ctx.currentTime;
    this.out.gain.cancelScheduledValues(now);
    this.out.gain.setTargetAtTime(0, now, fade / 3);
  }

  _build() {
    const ctx = this.ctx, A = this.a;
    this.built = true;
    this.out = ctx.createGain(); this.out.gain.value = 0;
    this.out.connect(A.musicBus);
    // A little room on everything so the synths sit "in" the building.
    const send = ctx.createGain(); send.gain.value = 0.35;
    this.out.connect(send).connect(A.verbIn);

    // ---- Pad: root + minor third + fifth, two detuned saws each ----
    this.padG = ctx.createGain(); this.padG.gain.value = 0.05;
    this.padLP = ctx.createBiquadFilter(); this.padLP.type = 'lowpass'; this.padLP.frequency.value = 380; this.padLP.Q.value = 2;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
    const lfoG = ctx.createGain(); lfoG.gain.value = 140;
    lfo.connect(lfoG).connect(this.padLP.frequency); lfo.start();
    this.padOsc = [];
    for (const s of [0, 3, 7, 12]) {
      for (const det of [-7, 6]) {
        const o = ctx.createOscillator(); o.type = 'sawtooth';
        o.frequency.value = hz(s); o.detune.value = det;
        const g = ctx.createGain(); g.gain.value = s === 12 ? 0.08 : 0.14;
        o.connect(g).connect(this.padLP); o.start();
        this.padOsc.push(o);
      }
    }
    this.padLP.connect(this.padG).connect(this.out);

    // ---- Pulse: scheduled bass notes go through this ----
    this.pulseG = ctx.createGain(); this.pulseG.gain.value = 0;
    this.pulseLP = ctx.createBiquadFilter(); this.pulseLP.type = 'lowpass'; this.pulseLP.frequency.value = 600;
    this.pulseLP.connect(this.pulseG).connect(this.out);

    // ---- Cluster: D5 / Eb5 / A5 with tremolo ----
    this.clusterG = ctx.createGain(); this.clusterG.gain.value = 0;
    const trem = ctx.createOscillator(); trem.frequency.value = 7.5;
    const tremG = ctx.createGain(); tremG.gain.value = 0.5;
    const tremBias = ctx.createGain(); tremBias.gain.value = 0.5;
    trem.connect(tremG).connect(tremBias.gain); trem.start();
    for (const s of [36, 37, 43]) {
      const o = ctx.createOscillator(); o.type = s === 37 ? 'triangle' : 'sine';
      o.frequency.value = hz(s);
      const g = ctx.createGain(); g.gain.value = 0.25;
      o.connect(g).connect(tremBias); o.start();
    }
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 400;
    tremBias.connect(hp).connect(this.clusterG).connect(this.out);

    // ---- Recorded loops (optional) ----
    this.loops = null;
    A.samples.loading?.then(() => {
      const keys = ['music_calm', 'music_tension', 'music_chase'].filter(k => A.samples.has(k));
      if (!keys.length) return;
      this.loops = {};
      for (const k of keys) {
        const g = ctx.createGain(); g.gain.value = 0; g.connect(this.out);
        const src = ctx.createBufferSource(); src.buffer = A.samples.pick(k); src.loop = true;
        src.connect(g); src.start();
        this.loops[k] = g;
      }
    });
  }

  /** Per frame. tension / danger 0..1. */
  update(dt, { tension = 0, danger = 0 } = {}) {
    if (!this.built || !this.a.ready) return;
    // Rise fast, fall slow — music shouldn't flicker when a guard turns a corner.
    const follow = (cur, tgt, up, down) => cur + (tgt - cur) * Math.min(1, dt * (tgt > cur ? up : down));
    this.t = follow(this.t, clamp(tension, 0, 1), 1.5, 0.25);
    this.d = follow(this.d, clamp(danger, 0, 1), 4.0, 0.3);
    const now = this.ctx.currentTime, T = this.t, D = this.d;

    if (this.loops) {
      // Recorded score: crossfade the stems, mute the synths.
      const L = this.loops, set = (k, v) => L[k]?.gain.setTargetAtTime(v, now, 0.4);
      set('music_calm', (1 - T) * (1 - D) * 0.8);
      set('music_tension', T * (1 - D));
      set('music_chase', D);
      this.padG.gain.setTargetAtTime(0, now, 0.4);
      this.pulseG.gain.setTargetAtTime(0, now, 0.4);
      this.clusterG.gain.setTargetAtTime(0, now, 0.4);
      return;
    }

    this.padG.gain.setTargetAtTime(0.05 * (1 - D * 0.5) + T * 0.015, now, 0.3);
    this.padLP.Q.setTargetAtTime(2 + T * 6, now, 0.3);
    this.pulseG.gain.setTargetAtTime(Math.max(0, T - 0.12) * 0.55 + D * 0.25, now, 0.2);
    this.pulseLP.frequency.setTargetAtTime(500 + T * 900 + D * 1500, now, 0.2);
    this.clusterG.gain.setTargetAtTime(D * 0.045, now, 0.15);

    // Schedule pulse notes a little ahead (works even at low frame rates).
    if (!this.on) return;
    const bpm = 70 + T * 40 + D * 22;
    const step = 60 / bpm / 2;                          // eighth notes
    if (this.nextBeat < now - 0.5) this.nextBeat = now; // tab was asleep
    while (this.nextBeat < now + 0.25) {
      this._pulseNote(this.nextBeat, this.beat, T, D);
      this.nextBeat += step; this.beat++;
    }
  }

  /** One bass note of the pulse pattern. */
  _pulseNote(t, i, T, D) {
    const ctx = this.ctx;
    const bar = i % 16;
    // Calm: just the downbeats. Tense: the "heartbeat" figure. Chase: driving eighths.
    let play = bar % 8 === 0 || (T > 0.35 && bar % 8 === 3) || (T > 0.6 && bar % 4 === 0) || D > 0.5;
    if (!play) return;
    // Root, with a b6 (Bb) on the second half of the phrase for unease.
    const semis = (i % 32) >= 16 && bar % 8 === 0 ? 8 : 0;
    const accent = bar % 4 === 0 ? 1 : 0.6;
    const o = ctx.createOscillator(); o.type = 'square';
    o.frequency.value = hz(semis - 12) * 2;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25 * accent, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18 + (1 - D) * 0.1);
    o.connect(g).connect(this.pulseLP);
    o.start(t); o.stop(t + 0.35);
  }

  /** One-shot stingers. kind: 'spotted' | 'caught' | 'win' */
  sting(kind) {
    const A = this.a;
    if (!A.ready) return;
    if (!this.built) this._build();
    if (kind !== 'win' && A.sample('sting_' + kind, { vol: 0.9, send: 0.3, jitter: 0, bus: A.musicBus })) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const bus = ctx.createGain(); bus.gain.value = 1; bus.connect(A.musicBus);
    const send = ctx.createGain(); send.gain.value = 0.6; bus.connect(send).connect(A.verbIn);
    const voice = (f, type, peak, a, d, at = 0, lp = 2500, sweep = null) => {
      const o = ctx.createOscillator(); o.type = type; o.frequency.value = f;
      if (sweep) o.frequency.exponentialRampToValueAtTime(sweep, t + at + d);
      const fl = ctx.createBiquadFilter(); fl.type = 'lowpass'; fl.frequency.value = lp;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(peak, t + at + a);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + a + d);
      o.connect(fl).connect(g).connect(bus);
      o.start(t + at); o.stop(t + at + a + d + 0.05);
    };
    if (kind === 'spotted') {
      // Brassy cluster stab + sub hit.
      for (const s of [12, 13, 19, 24]) voice(hz(s), 'sawtooth', 0.06, 0.01, 0.9, 0, 1800);
      voice(hz(-12), 'sine', 0.35, 0.005, 0.6, 0, 400, hz(-12) * 0.6);
    } else if (kind === 'caught') {
      // Low boom, then a falling, detuned chord.
      voice(55, 'sine', 0.5, 0.005, 1.8, 0, 300, 28);
      for (const [s, det] of [[0, 0], [3, 9], [7, -11], [12, 5]]) {
        voice(hz(s + 12) * Math.pow(2, det / 1200), 'sawtooth', 0.05, 0.05, 2.6, 0.08, 1400, hz(s) * 0.85);
      }
    } else if (kind === 'win') {
      // Rising major resolution.
      [0, 4, 7, 12, 16].forEach((s, i) => voice(hz(s + 12), 'triangle', 0.08, 0.02, 1.8, i * 0.09, 3000));
    }
  }
}
