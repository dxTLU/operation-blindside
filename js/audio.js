// =============================================================================
// audio.js — every sound is synthesized with the Web Audio API (no files).
//   Thief side : footsteps, door creak, thud/rattle, breathing, heartbeat,
//                teeth chatter, ambience drone + metallic echoes, alarm, gas.
//                Also builds the OUTGOING "bug" stream (mic + breathing).
//   Overseer   : AUDIO INTERCEPT chain for the incoming stream:
//                gain -> low-pass 4 kHz -> bit-crush/distortion -> speakers,
//                plus a noise bed and an analyser for the level meter.
// Realism: sounds that come FROM somewhere (doors, alarm, vent, drops, light
// relays, distant metal) go through HRTF PannerNodes, so with headphones you
// hear direction and distance. Everything is also sent into per-room
// convolution reverb (corridor, small room, big vault, dead server room) that
// crossfades as the Thief walks between rooms.
// The AudioContext is only created from a click (browsers require a gesture).
// =============================================================================

// Reverb presets: decay time (s), damping (low-pass Hz), wet level, pre-delay (s)
export const REVERBS = {
  small:    { time: 0.8, damp: 5000, wet: 0.22, pre: 0.008 },
  corridor: { time: 1.8, damp: 6500, wet: 0.34, pre: 0.015 },
  large:    { time: 2.9, damp: 3500, wet: 0.40, pre: 0.030 },
  dead:     { time: 0.4, damp: 2500, wet: 0.12, pre: 0.004 },
};
import { clamp } from './state.js';
import { SampleBank } from './samples.js';
import { Music } from './music.js';

class AudioEngine {
  constructor() {
    this.ctx = null;
    this.ready = false;
    this.samples = new SampleBank();
  }

  /** Create the AudioContext. Call this from a click handler. */
  init() {
    if (this.ctx) { this.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    const ctx = this.ctx;

    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    // Gentle limiter so stacked sounds never clip harshly.
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.ratio.value = 8;
    // "Deafen" low-pass (wide open normally; sweeps down after an alarm blast)
    this.deafLp = ctx.createBiquadFilter();
    this.deafLp.type = 'lowpass'; this.deafLp.frequency.value = 20000;
    this.master.connect(this.deafLp).connect(comp).connect(ctx.destination);

    // 2 s of white noise, reused by every noisy sound.
    const len = ctx.sampleRate * 2;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

    // Shared echo bus: feedback delay + low-pass (metallic corridor echoes).
    this.echoIn = ctx.createGain();
    const delay = ctx.createDelay(1.0); delay.delayTime.value = 0.37;
    const fb = ctx.createGain(); fb.gain.value = 0.45;
    const fbLp = ctx.createBiquadFilter(); fbLp.type = 'lowpass'; fbLp.frequency.value = 2200;
    this.echoIn.connect(delay); delay.connect(fbLp); fbLp.connect(fb); fb.connect(delay);
    fbLp.connect(this.master);

    // ---- Per-room reverb: one convolver per preset, crossfaded by room ----
    this.verbIn = ctx.createGain();
    this.verbs = {};
    for (const name in REVERBS) {
      const p = REVERBS[name];
      const conv = ctx.createConvolver();
      conv.buffer = this._impulse(p.time, p.damp, p.pre);
      const wet = ctx.createGain(); wet.gain.value = 0;
      this.verbIn.connect(conv).connect(wet).connect(this.master);
      this.verbs[name] = { wet, level: p.wet };
    }
    this.room = null;
    this.setRoom('small');
    this.lpos = { x: 0, y: 1.6, z: 0 };

    // Music has its own bus so it has its own volume slider.
    this.musicBus = ctx.createGain(); this.musicBus.gain.value = 0.7;
    this.musicBus.connect(this.master);
    this.music = new Music(this);

    this.ready = true;
    this.samples.load(ctx);     // optional recorded sounds (audio/manifest.json)
  }

  /**
   * Play a recorded sound if one was loaded for `key`. Returns true if it
   * played (the caller then skips its synthesized version).
   * o: { pos, vol, rate, jitter (random pitch ±), send, opts, loop, dur, at }
   */
  sample(key, { pos = null, vol = 1, rate = 1, jitter = 0.06, send = 0.4, opts, loop = false, dur = 0, at = 0, bus = null } = {}) {
    if (!this.ready) return false;
    const buf = this.samples.pick(key);
    if (!buf) return false;
    const t = this.now + at;
    const src = this.ctx.createBufferSource();
    src.buffer = buf; src.loop = loop;
    src.playbackRate.value = rate * (1 + (Math.random() * 2 - 1) * jitter);
    const g = this.ctx.createGain(); g.gain.value = vol;
    src.connect(g).connect(bus || this.out(pos, send, opts));
    if (dur > 0) {   // fade a loop out at the end of `dur`
      g.gain.setValueAtTime(vol, t + Math.max(0, dur - 0.4));
      g.gain.linearRampToValueAtTime(0.0001, t + dur);
      src.start(t); src.stop(t + dur + 0.05);
    } else src.start(t);
    return src;
  }

  /** Music volume 0..1 (from settings). */
  setMusicVolume(v) { if (this.musicBus) this.musicBus.gain.setTargetAtTime(v, this.now, 0.1); }

  /** Synthesize a stereo impulse response: decaying, darkening noise + early reflections. */
  _impulse(seconds, dampHz, pre) {
    const ctx = this.ctx, sr = ctx.sampleRate;
    const len = Math.floor(sr * (seconds + pre));
    const buf = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = Math.floor(pre * sr); i < len; i++) {
        const t = i / sr - pre;
        const env = Math.exp(-6.9 * t / seconds);            // -60 dB at `seconds`
        // The tail gets darker as it decays (air + soft surfaces absorb highs).
        const fc = dampHz * (1 - 0.7 * Math.min(1, t / seconds));
        const a = Math.exp(-2 * Math.PI * fc / sr);
        lp = (1 - a) * (Math.random() * 2 - 1) + a * lp;
        d[i] = lp * env;
      }
      // A few discrete early reflections (walls close by)
      for (let k = 0; k < 6; k++) {
        const i = Math.floor((pre + 0.004 + Math.random() * 0.05) * sr);
        if (i < len) d[i] += (Math.random() < 0.5 ? -1 : 1) * (0.6 - k * 0.08);
      }
    }
    return buf;
  }

  /** Crossfade to a room's reverb ('small' | 'corridor' | 'large' | 'dead'). */
  setRoom(name) {
    if (!this.ctx || !REVERBS[name] || this.room === name) return;
    this.room = name;
    for (const n in this.verbs) {
      this.verbs[n].wet.gain.setTargetAtTime(n === name ? this.verbs[n].level : 0, this.now, 0.35);
    }
  }

  /** Master volume 0..1 (from settings). */
  setVolume(v) { if (this.master) this.master.gain.setTargetAtTime(v, this.now, 0.05); }

  /** Move the ears: position + forward/up vectors (call every frame from the camera). */
  setListener(p, f, u) {
    if (!this.ready) return;
    const L = this.ctx.listener, t = this.now;
    this.lpos = { x: p.x, y: p.y, z: p.z };
    if (L.positionX) {
      L.positionX.setTargetAtTime(p.x, t, 0.02); L.positionY.setTargetAtTime(p.y, t, 0.02); L.positionZ.setTargetAtTime(p.z, t, 0.02);
      L.forwardX.setTargetAtTime(f.x, t, 0.02); L.forwardY.setTargetAtTime(f.y, t, 0.02); L.forwardZ.setTargetAtTime(f.z, t, 0.02);
      L.upX.setTargetAtTime(u.x, t, 0.02); L.upY.setTargetAtTime(u.y, t, 0.02); L.upZ.setTargetAtTime(u.z, t, 0.02);
    } else { // Firefox/Safari fallback
      L.setPosition(p.x, p.y, p.z); L.setOrientation(f.x, f.y, f.z, u.x, u.y, u.z);
    }
  }

  /** An HRTF panner placed in the world. */
  panner(pos, { ref = 1.5, rolloff = 1.2, max = 60 } = {}) {
    const pn = this.ctx.createPanner();
    pn.panningModel = 'HRTF';
    pn.distanceModel = 'inverse';
    pn.refDistance = ref; pn.rolloffFactor = rolloff; pn.maxDistance = max;
    if (pos) this.placePanner(pn, pos);
    return pn;
  }

  placePanner(pn, pos) {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return;   // never feed NaN to Web Audio
    if (pn.positionX) {
      pn.positionX.value = pos.x; pn.positionY.value = pos.y ?? 1.2; pn.positionZ.value = pos.z;
    } else pn.setPosition(pos.x, pos.y ?? 1.2, pos.z);
  }

  /**
   * Output bus for a one-shot sound. With `pos` it is positional (HRTF);
   * without, it plays "in your head". `send` = how much goes into room reverb.
   */
  out(pos = null, send = 0.4, opts) {
    const node = pos ? this.panner(pos, opts) : this.ctx.createGain();
    node.connect(this.master);
    if (send > 0) {
      const s = this.ctx.createGain(); s.gain.value = send;
      node.connect(s).connect(this.verbIn);
    }
    return node;
  }

  get now() { return this.ctx.currentTime; }

  /** A looping/one-shot noise source. */
  noise(loop = false) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noiseBuf;
    s.loop = loop;
    if (!loop) s.playbackRate.value = 0.8 + Math.random() * 0.4;
    return s;
  }

  /** Simple envelope helper: attack then exponential decay. */
  env(gainNode, peak, attack, decay, t = this.now) {
    const g = gainNode.gain;
    g.setValueAtTime(0.0001, t);
    g.linearRampToValueAtTime(peak, t + attack);
    g.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  // ---------------------------------------------------------------------------
  // THIEF SOUNDS
  // ---------------------------------------------------------------------------

  /** Footstep: short filtered noise burst + a soft low thump. */
  /**
   * Footstep. surface: 'concrete' | 'metal' (grating rings) | 'tile' (sharp
   * click) | 'carpet'. `pos` makes it positional (e.g. the guard's steps).
   */
  footstep({ sprint = false, crouch = false, surface = 'concrete', pos = null, vol: vScale = 1 } = {}) {
    if (!this.ready) return;
    if (this.sample('footstep_' + surface, { pos, vol: (crouch ? 0.3 : sprint ? 1 : 0.6) * vScale, send: crouch ? 0.25 : 0.6,
      rate: crouch ? 0.9 : 1, opts: pos ? { ref: 1.5, rolloff: 1.4 } : undefined })) return;
    const ctx = this.ctx, t = this.now;
    const S = {
      concrete: { lp: 900, thump: 1, ring: 0 },
      metal:    { lp: 2600, thump: 0.6, ring: 1 },
      tile:     { lp: 3200, thump: 0.5, ring: 0 },
      carpet:   { lp: 450, thump: 0.8, ring: 0 },
      gravel:   { lp: 5200, thump: 0.7, ring: 0, crunch: 1 },
      hardwood: { lp: 1500, thump: 1.3, ring: 0, knock: 1 },
      linoleum: { lp: 2200, thump: 0.6, ring: 0, squeak: 1 },
    }[surface] || { lp: 900, thump: 1, ring: 0 };
    const src = this.noise();
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = S.lp * (crouch ? 0.4 : sprint ? 1.6 : 1) * (0.85 + Math.random() * 0.3);
    const g = ctx.createGain();
    const vol = (crouch ? 0.08 : sprint ? 0.4 : 0.2) * (0.8 + Math.random() * 0.4) * vScale;
    this.env(g, vol, 0.004, surface === 'tile' ? 0.05 : 0.09);
    const bus = this.out(pos, crouch ? 0.25 : 0.6, pos ? { ref: 1.5, rolloff: 1.4 } : undefined);
    src.connect(lp).connect(g).connect(bus);
    src.start(t, Math.random() * 1.5, 0.15);
    // Thump (body weight)
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(90 + Math.random() * 20, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.08);
    const og = ctx.createGain(); this.env(og, vol * 0.8 * S.thump, 0.003, 0.08);
    o.connect(og).connect(bus); o.start(t); o.stop(t + 0.12);
    // Gravel / grit: a few extra granular crackles
    if (S.crunch) {
      for (let i = 0; i < 4; i++) {
        const c = this.noise(), bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2500 + Math.random() * 3000; bp.Q.value = 3;
        const cg = ctx.createGain(); this.env(cg, vol * 0.7, 0.002, 0.03, t + i * 0.018 + Math.random() * 0.01);
        c.connect(bp).connect(cg).connect(bus); c.start(t + i * 0.018, Math.random(), 0.05);
      }
    }
    // Hardwood: a hollow knock under the heel
    if (S.knock) {
      const k = ctx.createOscillator(); k.type = 'triangle'; k.frequency.value = 180 + Math.random() * 40;
      const kg = ctx.createGain(); this.env(kg, vol * 0.5, 0.002, 0.06);
      k.connect(kg).connect(bus); k.start(t); k.stop(t + 0.1);
    }
    // Linoleum: rubber soles squeal when you run
    if (S.squeak && sprint && Math.random() < 0.6) {
      const q = ctx.createOscillator(); q.type = 'sine';
      const f0 = 1900 + Math.random() * 900;
      q.frequency.setValueAtTime(f0, t); q.frequency.linearRampToValueAtTime(f0 * 1.25, t + 0.07);
      const qg = ctx.createGain(); this.env(qg, vol * 0.35, 0.01, 0.07);
      q.connect(qg).connect(bus); q.start(t); q.stop(t + 0.1);
    }
    // Metal grating: a short inharmonic ring
    if (S.ring) {
      const base = 420 + Math.random() * 160;
      [1, 2.71, 4.13].forEach((m, i) => {
        const r = ctx.createOscillator(); r.type = 'sine'; r.frequency.value = base * m;
        const rg = ctx.createGain(); this.env(rg, vol * 0.22 / (i + 1), 0.002, 0.25);
        r.connect(rg).connect(bus); r.start(t); r.stop(t + 0.3);
      });
    }
  }

  /** A door shifting on its own (an AC draft): a short, low hinge groan. */
  draftCreak(pos) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    const o = ctx.createOscillator(); o.type = 'sawtooth';
    o.frequency.setValueAtTime(70 + Math.random() * 30, t);
    o.frequency.linearRampToValueAtTime(110 + Math.random() * 60, t + 0.5);
    o.frequency.linearRampToValueAtTime(80, t + 0.9);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 600; bp.Q.value = 6;
    const g = ctx.createGain(); this.env(g, 0.12, 0.08, 0.9);
    o.connect(bp).connect(g).connect(this.out(pos, 0.5));
    o.start(t); o.stop(t + 1.1);
  }

  /** Something small and hard falls over (a tool, a box, the cat's doing). */
  clatter(pos, vol = 0.5) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    for (let i = 0; i < 5; i++) {
      const at = t + i * (0.05 + Math.random() * 0.07);
      const n = this.noise(), bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1500 + Math.random() * 2500; bp.Q.value = 4;
      const g = ctx.createGain(); this.env(g, vol * (1 - i * 0.15), 0.002, 0.06, at);
      n.connect(bp).connect(g).connect(this.out(pos, 0.5)); n.start(at, Math.random(), 0.1);
    }
  }

  /** Bottles knocking together in the bag. */
  clink(vol = 0.08) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    [1, 1.47].forEach((m, i) => {
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = (2600 + Math.random() * 400) * m;
      const g = ctx.createGain(); this.env(g, vol / (i + 1), 0.001, 0.12, t + i * 0.03);
      o.connect(g).connect(this.out(null, 0.3)); o.start(t + i * 0.03); o.stop(t + 0.2);
    });
  }

  /** The stray cat. */
  meow(pos) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    const o = ctx.createOscillator(); o.type = 'sawtooth';
    o.frequency.setValueAtTime(520, t); o.frequency.linearRampToValueAtTime(780, t + 0.18); o.frequency.linearRampToValueAtTime(430, t + 0.55);
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 5;
    f.frequency.setValueAtTime(900, t); f.frequency.linearRampToValueAtTime(1700, t + 0.2); f.frequency.linearRampToValueAtTime(800, t + 0.55);
    const g = ctx.createGain(); this.env(g, 0.15, 0.05, 0.55);
    o.connect(f).connect(g).connect(this.out(pos, 0.4)); o.start(t); o.stop(t + 0.65);
  }

  /** Persistent creak voice; call creakUpdate(speed) every frame while dragging. */
  _ensureCreak() {
    if (this.creak) return;
    const ctx = this.ctx;
    const osc = ctx.createOscillator(); osc.type = 'sawtooth'; osc.frequency.value = 110;
    // Wobble the pitch so it sounds like a rusty hinge, not a synth.
    const lfo = ctx.createOscillator(); lfo.frequency.value = 23;
    const lfoGain = ctx.createGain(); lfoGain.gain.value = 18;
    lfo.connect(lfoGain).connect(osc.frequency);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 9; bp.frequency.value = 900;
    const n = this.noise(true);
    const nbp = ctx.createBiquadFilter(); nbp.type = 'bandpass'; nbp.Q.value = 3; nbp.frequency.value = 2400;
    const ng = ctx.createGain(); ng.gain.value = 0.25;
    const out = ctx.createGain(); out.gain.value = 0;
    osc.connect(bp).connect(out);
    n.connect(nbp).connect(ng).connect(out);
    const pan = this.panner(null, { ref: 1.2 });
    out.connect(pan).connect(this.master);
    const send = ctx.createGain(); send.gain.value = 0.7;
    pan.connect(send).connect(this.verbIn);
    osc.start(); lfo.start(); n.start();
    this.creak = { osc, bp, out, pan };
  }

  /** speed in degrees/second, angle in degrees (sweeps the filter). */
  creakUpdate(speed, angle, threshold, pos) {
    if (!this.ready) return;
    this._ensureCreak();
    if (pos) this.placePanner(this.creak.pan, { x: pos.x, y: 1.9, z: pos.z });
    const t = this.now;
    const over = clamp((speed - threshold) / 220, 0, 1);
    const vol = speed > threshold ? 0.08 + over * 0.45 : 0;
    // A recorded creak loop, if there is one, replaces the synth voice;
    // its pitch follows how hard the door is pushed.
    const C = this.creak;
    if (!C.smp && this.samples.has('door_creak')) {
      const src = this.ctx.createBufferSource(); src.buffer = this.samples.pick('door_creak'); src.loop = true;
      const g = this.ctx.createGain(); g.gain.value = 0;
      src.connect(g).connect(C.pan); src.start();
      C.smp = { src, g };
    }
    if (C.smp) {
      C.smp.g.gain.setTargetAtTime(vol * 2, t, 0.03);
      C.smp.src.playbackRate.setTargetAtTime(0.8 + over * 0.5, t, 0.05);
      C.out.gain.setTargetAtTime(0, t, 0.03);
      return;
    }
    this.creak.out.gain.setTargetAtTime(vol, t, 0.03);
    this.creak.osc.frequency.setTargetAtTime(80 + over * 90 + angle * 0.4, t, 0.05);
    this.creak.bp.frequency.setTargetAtTime(500 + angle * 18, t, 0.05);
  }

  /** Short heavy thud (locked door, dropped gold). */
  thud(vol = 0.6, freq = 70, pos = null) {
    if (!this.ready) return;
    if (this.sample(freq < 60 ? 'drop_heavy' : 'door_thud', { pos, vol: vol * 1.4, send: 0.7, rate: clamp(freq / 70, 0.7, 1.4) })) return;
    const ctx = this.ctx, t = this.now;
    const bus = this.out(pos, 0.7);
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(freq * 1.6, t);
    o.frequency.exponentialRampToValueAtTime(freq * 0.6, t + 0.25);
    const g = ctx.createGain(); this.env(g, vol, 0.004, 0.3);
    o.connect(g).connect(bus); o.start(t); o.stop(t + 0.4);
    const n = this.noise(); const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 700;
    const ng = ctx.createGain(); this.env(ng, vol * 0.6, 0.002, 0.12);
    n.connect(lp).connect(ng).connect(bus); n.start(t, 0, 0.2);
  }

  /** Metal rattle of a locked handle. */
  rattle(pos = null) {
    if (!this.ready) return;
    if (this.sample('lock_rattle', { pos, vol: 0.9, send: 0.5 })) return;
    const bus = this.out(pos, 0.5);
    for (let i = 0; i < 4; i++) {
      const t = this.now + i * 0.045;
      const n = this.noise(); const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 3000 + Math.random() * 1500; bp.Q.value = 6;
      const g = this.ctx.createGain(); this.env(g, 0.25, 0.001, 0.04, t);
      n.connect(bp).connect(g).connect(bus); n.start(t, Math.random(), 0.06);
    }
    this.thud(0.35, 90, pos);
  }

  /** Loot pickup chime-ish click. */
  click(vol = 0.15, freq = 2500) {
    if (!this.ready) return;
    const t = this.now;
    const n = this.noise(); const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = 4;
    const g = this.ctx.createGain(); this.env(g, vol, 0.001, 0.025);
    n.connect(bp).connect(g).connect(this.out(null, 0.2));
    if (this.breathSend) g.connect(this.breathSend);
    n.start(t, Math.random(), 0.04);
  }

  /** Breathing + heartbeat + chatter. Call breathUpdate(dt, panic, exertion) each frame. */
  _ensureBreath() {
    if (this.breath) return;
    const ctx = this.ctx;
    const n = this.noise(true);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 900; bp.Q.value = 0.8;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 250;
    const g = ctx.createGain(); g.gain.value = 0;
    n.connect(bp).connect(hp).connect(g);
    g.connect(this.master);
    const send = ctx.createGain(); send.gain.value = 0.15;
    g.connect(send).connect(this.verbIn);
    n.start();
    this.breath = { g, bp, phase: 0 };
    // If the outgoing "bug" stream exists, breathing leaks into it too.
    if (this.breathSend) g.connect(this.breathSend);
  }

  breathUpdate(dt, panic, exertion) {
    if (!this.ready) return;
    this._ensureBreath();
    const b = this.breath;
    const drive = clamp(Math.max(panic, exertion * 0.8), 0, 1);
    const rate = 0.25 + drive * 0.9;              // breaths per second
    const prev = b.phase;
    b.phase += dt * rate;
    const ph = b.phase % 1;
    // Recorded breaths: one sample per breath cycle, calm or panicked.
    const bkey = drive > 0.5 ? 'breath_panic' : 'breath_calm';
    if (this.samples.has(bkey)) {
      b.g.gain.setTargetAtTime(0, this.now, 0.05);
      if (Math.floor(prev) !== Math.floor(b.phase)) {
        const src = this.sample(bkey, { vol: 0.25 + drive * 0.6, send: 0.15, rate: 0.9 + drive * 0.25 });
        if (src && this.breathSend) src.connect(this.breathSend);
      }
      return;
    }
    // Inhale (0..0.4) is quieter and brighter, exhale (0.45..0.9) louder.
    let shape = 0;
    if (ph < 0.4) shape = Math.sin(ph / 0.4 * Math.PI) * 0.6;
    else if (ph > 0.45 && ph < 0.9) shape = Math.sin((ph - 0.45) / 0.45 * Math.PI);
    const vol = (0.015 + drive * 0.22) * shape;
    b.g.gain.setTargetAtTime(vol, this.now, 0.04);
    b.bp.frequency.setTargetAtTime(ph < 0.4 ? 1400 : 800, this.now, 0.08);
    // Teeth chatter when terrified
    if (panic > 0.8 && Math.random() < dt * 2.5) {
      for (let i = 0; i < 6; i++) setTimeout(() => this.click(0.06, 3500), i * 45);
    }
  }

  /** One heartbeat (lub-dub). */
  heartbeat(vol) {
    if (!this.ready || vol < 0.01) return;
    if (this.sample('heartbeat', { vol: vol * 2, send: 0, jitter: 0.02 })) return;
    const ctx = this.ctx;
    [0, 0.16].forEach((off, i) => {
      const t = this.now + off;
      const o = ctx.createOscillator(); o.type = 'sine';
      o.frequency.setValueAtTime(i ? 48 : 58, t);
      o.frequency.exponentialRampToValueAtTime(30, t + 0.12);
      const g = ctx.createGain(); this.env(g, vol * (i ? 0.7 : 1), 0.01, 0.14, t);
      o.connect(g).connect(this.master); o.start(t); o.stop(t + 0.2);
    });
  }

  /** Low drone + occasional distant metal echo. */
  startAmbience() {
    if (!this.ready || this.amb) return;
    const ctx = this.ctx;
    const g = ctx.createGain(); g.gain.value = 0.05;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 300;
    const o1 = ctx.createOscillator(); o1.type = 'sine'; o1.frequency.value = 46;
    const o2 = ctx.createOscillator(); o2.type = 'triangle'; o2.frequency.value = 46.6;
    const o3 = ctx.createOscillator(); o3.type = 'sine'; o3.frequency.value = 92.9;
    const g3 = ctx.createGain(); g3.gain.value = 0.3;
    o1.connect(lp); o2.connect(lp); o3.connect(g3).connect(lp);
    lp.connect(g).connect(this.master);
    [o1, o2, o3].forEach(o => o.start());
    // Air-handling hiss
    const n = this.noise(true); const nlp = ctx.createBiquadFilter();
    nlp.type = 'lowpass'; nlp.frequency.value = 500;
    const ng = ctx.createGain(); ng.gain.value = 0.02;
    n.connect(nlp).connect(ng).connect(this.master); n.start();
    this.amb = { g, ng };
    // A recorded ambience bed replaces the drone once it has loaded.
    this.samples.loading?.then(() => {
      if (!this.samples.has('ambience_loop')) return;
      g.gain.setTargetAtTime(0.0001, this.now, 1.5); ng.gain.setTargetAtTime(0.0001, this.now, 1.5);
      const src = this.sample('ambience_loop', { vol: 0.5, loop: true, send: 0.2, jitter: 0 });
      if (src) this.amb.smp = src;
    });
    const ping = () => {
      this.metalPing();
      this.ambTimer = setTimeout(ping, 7000 + Math.random() * 14000);
    };
    this.ambTimer = setTimeout(ping, 4000);
  }

  metalPing() {
    const ctx = this.ctx, t = this.now;
    // Somewhere in the building, 6-15 m away, in a random direction.
    const a = Math.random() * Math.PI * 2, d = 6 + Math.random() * 9;
    const where = { x: this.lpos.x + Math.cos(a) * d, y: 2.6, z: this.lpos.z + Math.sin(a) * d };
    if (this.sample('distant_metal', { pos: where, vol: 0.5, send: 1.0, opts: { ref: 3, rolloff: 0.8 } })) return;
    const bus = this.out({ x: this.lpos.x + Math.cos(a) * d, y: 2.6, z: this.lpos.z + Math.sin(a) * d }, 1.0, { ref: 3, rolloff: 0.8 });
    // Two inharmonic partials = clangy metal.
    const base = 180 + Math.random() * 300;
    [1, 2.76, 5.4].forEach((m, i) => {
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = base * m;
      const g = ctx.createGain(); this.env(g, 0.03 / (i + 1), 0.002, 1.2, t);
      o.connect(g); g.connect(this.echoIn); g.connect(bus);
      o.start(t); o.stop(t + 1.4);
    });
  }

  /** Siren for `dur` seconds. */
  alarm(dur = 5, pos = null) {
    if (!this.ready) return;
    if (this.sample('alarm_loop', { pos, vol: 0.9, loop: true, dur, send: 0.8, jitter: 0, opts: { ref: 5, rolloff: 0.6 } })) return;
    const ctx = this.ctx, t = this.now;
    const o = ctx.createOscillator(); o.type = 'square';
    const lfo = ctx.createOscillator(); lfo.frequency.value = 1.6;
    const lg = ctx.createGain(); lg.gain.value = 260;
    o.frequency.value = 760;
    lfo.connect(lg).connect(o.frequency);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2500;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.22, t + 0.1);
    g.gain.setValueAtTime(0.22, t + dur - 0.3);
    g.gain.linearRampToValueAtTime(0.0001, t + dur);
    // Loud everywhere (low rolloff) but clearly coming from the beacon.
    o.connect(lp).connect(g).connect(this.out(pos, 0.8, { ref: 5, rolloff: 0.6 }));
    o.start(t); lfo.start(t); o.stop(t + dur); lfo.stop(t + dur);
  }

  /** Gas vent hiss for `dur` seconds (+ coughing via cough()). */
  hiss(dur = 6, vol = 0.25, pos = null) {
    if (!this.ready) return;
    if (this.sample('gas_hiss', { pos, vol: vol * 3, loop: true, dur, send: 0.5, opts: { ref: 2.5, rolloff: 1 } })) return;
    const ctx = this.ctx, t = this.now;
    const n = this.noise(true);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1800;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.3);
    g.gain.setValueAtTime(vol, t + dur - 1);
    g.gain.linearRampToValueAtTime(0.0001, t + dur);
    n.connect(hp).connect(g).connect(this.out(pos, 0.5, { ref: 2.5, rolloff: 1 }));
    n.start(t); n.stop(t + dur);
  }

  cough() {
    if (!this.ready) return;
    const cs = this.sample('cough', { vol: 0.8 });
    if (cs) { if (this.breathSend) { const g = this.ctx.createGain(); g.gain.value = 0.8; cs.connect(g).connect(this.breathSend); } return; }
    for (let i = 0; i < 2 + (Math.random() * 2 | 0); i++) {
      const t = this.now + i * 0.28;
      const n = this.noise(); const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 450 + Math.random() * 200; bp.Q.value = 1.5;
      const g = this.ctx.createGain(); this.env(g, 0.5, 0.01, 0.2, t);
      n.connect(bp).connect(g).connect(this.out(null, 0.4));
      if (this.breathSend) g.connect(this.breathSend);
      n.start(t, Math.random(), 0.3);
    }
  }

  /** Heavy shutter slam for the lockdown. */
  slam(pos = null) { this.thud(0.9, 50, pos); setTimeout(() => this.thud(0.6, 60, pos), 180); }

  /** Relay clunk + brief buzz when a light is switched (positional, at the lamp). */
  clunk(pos, on) {
    if (!this.ready) return;
    const t = this.now, bus = this.out(pos, 0.5, { ref: 1.5 });
    const n = this.noise(); const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 1800; bp.Q.value = 2;
    const g = this.ctx.createGain(); this.env(g, 0.35, 0.001, 0.05, t);
    n.connect(bp).connect(g).connect(bus); n.start(t, Math.random(), 0.08);
    // Mains buzz (100 Hz) that dies or starts with the light
    const o = this.ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = 100;
    const lp = this.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 600;
    const og = this.ctx.createGain();
    og.gain.setValueAtTime(on ? 0.0001 : 0.05, t);
    og.gain.exponentialRampToValueAtTime(on ? 0.04 : 0.0001, t + (on ? 0.15 : 0.4));
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    o.connect(lp).connect(og).connect(bus); o.start(t); o.stop(t + 0.65);
  }

  /** Glass bottle smashing (positional). */
  shatter(pos) {
    if (!this.ready) return;
    if (this.sample('glass_shatter', { pos, vol: 1, send: 0.9, opts: { ref: 2, rolloff: 0.9 } })) return;
    const t = this.now, bus = this.out(pos, 0.9, { ref: 2, rolloff: 0.9 });
    for (let i = 0; i < 9; i++) {
      const tt = t + Math.random() * 0.12 + (i > 5 ? 0.15 : 0);
      const n = this.noise(); const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 3000 + Math.random() * 6000; bp.Q.value = 8;
      const g = this.ctx.createGain(); this.env(g, 0.35, 0.001, 0.05 + Math.random() * 0.08, tt);
      n.connect(bp).connect(g).connect(bus); n.start(tt, Math.random(), 0.15);
    }
    this.thud(0.25, 140, pos);
  }

  /** Radar / sonar sweep the Overseer fires into a room (positional). */
  sonar(pos) {
    if (!this.ready) return;
    const t = this.now, bus = this.out(pos, 1.0, { ref: 3, rolloff: 0.7 });
    const o = this.ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(1400, t); o.frequency.exponentialRampToValueAtTime(900, t + 0.6);
    const g = this.ctx.createGain(); this.env(g, 0.12, 0.005, 0.9, t);
    o.connect(g).connect(bus); o.start(t); o.stop(t + 1);
  }

  /** Ringing ears + muffled hearing after something loud. */
  tinnitus(sec = 6) {
    if (!this.ready) return;
    const t = this.now;
    const o = this.ctx.createOscillator(); o.type = 'sine'; o.frequency.value = 5200 + Math.random() * 600;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.035, t + 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, t + sec);
    o.connect(g).connect(this.ctx.destination);          // inside your head: bypasses the muffle
    o.start(t); o.stop(t + sec + 0.1);
    const f = this.deafLp.frequency;
    f.cancelScheduledValues(t);
    f.setValueAtTime(700, t + 0.05);
    f.exponentialRampToValueAtTime(20000, t + sec * 0.8);
  }

  /** Digital "glitch" chirp (bodycam interference when a camera locks on). */
  glitch() {
    if (!this.ready) return;
    const t = this.now;
    for (let i = 0; i < 5; i++) {
      const o = this.ctx.createOscillator(); o.type = 'square';
      o.frequency.value = 800 + Math.random() * 3000;
      const g = this.ctx.createGain(); this.env(g, 0.025, 0.001, 0.03, t + i * 0.035);
      o.connect(g).connect(this.master); o.start(t + i * 0.035); o.stop(t + i * 0.035 + 0.05);
    }
  }

  /** Keycard reader beeps: ok = two rising tones, else one low buzz. */
  beep(ok = true, pos = null) {
    if (!this.ready) return;
    if (this.sample(ok ? 'keycard_ok' : 'keycard_no', { pos, vol: 0.8, send: 0.3, jitter: 0 })) return;
    const t = this.now, bus = this.out(pos, 0.3);
    (ok ? [1200, 1800] : [300]).forEach((f, i) => {
      const o = this.ctx.createOscillator(); o.type = ok ? 'sine' : 'square'; o.frequency.value = f;
      const g = this.ctx.createGain(); this.env(g, 0.08, 0.003, ok ? 0.09 : 0.25, t + i * 0.12);
      o.connect(g).connect(bus); o.start(t + i * 0.12); o.stop(t + i * 0.12 + 0.3);
    });
  }

  /** Lockpick: tick while working, clunk when a pin sets, scrape on failure. */
  pick(kind = 'tick', pos = null) {
    if (!this.ready) return;
    if (kind !== 'tick' && this.sample(kind === 'set' ? 'pick_set' : 'pick_fail', { pos, vol: 0.9, send: 0.3, opts: { ref: 1 } })) return;
    if (kind === 'tick' && this.sample('lock_click', { pos, vol: 0.4, send: 0.2, opts: { ref: 1 } })) return;
    const t = this.now, bus = this.out(pos, 0.3, { ref: 1 });
    const n = this.noise(); const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = kind === 'set' ? 1800 : kind === 'fail' ? 900 : 4500; bp.Q.value = kind === 'fail' ? 1 : 6;
    const g = this.ctx.createGain(); this.env(g, kind === 'fail' ? 0.4 : 0.15, 0.001, kind === 'fail' ? 0.25 : 0.03, t);
    n.connect(bp).connect(g).connect(bus); n.start(t, Math.random(), 0.3);
    if (kind === 'set') this.thud(0.15, 220, pos);
    if (kind === 'fail') this.rattle(pos);
  }

  /** Camera pan motor (positional, short). */
  whir(pos) {
    if (!this.ready) return;
    const t = this.now, bus = this.out(pos, 0.2, { ref: 1.5 });
    const o = this.ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = 180;
    const lp = this.ctx.createBiquadFilter(); lp.type = 'bandpass'; lp.frequency.value = 900; lp.Q.value = 3;
    const g = this.ctx.createGain(); this.env(g, 0.05, 0.02, 0.25, t);
    o.connect(lp).connect(g).connect(bus); o.start(t); o.stop(t + 0.3);
  }

  /** Overseer UI klaxon (intruder confirmed). */
  klaxon() {
    if (!this.ready) return;
    const t = this.now;
    for (let i = 0; i < 3; i++) {
      const o = this.ctx.createOscillator(); o.type = 'sawtooth';
      o.frequency.setValueAtTime(520, t + i * 0.32); o.frequency.linearRampToValueAtTime(380, t + i * 0.32 + 0.28);
      const g = this.ctx.createGain(); this.env(g, 0.07, 0.01, 0.27, t + i * 0.32);
      o.connect(g).connect(this.master); o.start(t + i * 0.32); o.stop(t + i * 0.32 + 0.3);
    }
  }

  /** Electronic chirp/whine of the night-vision tube switching on/off. */
  nvSwitch(on) {
    if (!this.ready) return;
    const t = this.now;
    const o = this.ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(on ? 3000 : 9000, t);
    o.frequency.exponentialRampToValueAtTime(on ? 9500 : 2500, t + 0.35);
    const g = this.ctx.createGain(); this.env(g, 0.03, 0.01, 0.35, t);
    o.connect(g).connect(this.master); o.start(t); o.stop(t + 0.4);
    this.click(0.2, 1500);
  }

  /** Glass crunching underfoot (positional). soft = crouched / soft shoes. */
  crunch(pos, soft = false) {
    if (!this.ready) return;
    if (this.sample('glass_crunch', { pos, vol: soft ? 0.35 : 1, send: 0.5, opts: { ref: 1.5, rolloff: 1.1 } })) return;
    const t = this.now, bus = this.out(pos, 0.5, { ref: 1.5, rolloff: 1.1 });
    for (let i = 0; i < (soft ? 3 : 7); i++) {
      const tt = t + Math.random() * 0.09;
      const n = this.noise(); const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 2500 + Math.random() * 5000; bp.Q.value = 6;
      const g = this.ctx.createGain(); this.env(g, soft ? 0.08 : 0.25, 0.001, 0.03 + Math.random() * 0.04, tt);
      n.connect(bp).connect(g).connect(bus); n.start(tt, Math.random(), 0.1);
    }
  }

  /** A loose floor panel clanking (positional, loud, metallic). */
  clank(pos) {
    if (!this.ready) return;
    if (this.sample('metal_clank', { pos, vol: 1, send: 0.9, opts: { ref: 2.5, rolloff: 0.9 } })) return;
    const t = this.now, bus = this.out(pos, 0.9, { ref: 2.5, rolloff: 0.9 });
    const base = 160 + Math.random() * 60;
    [1, 2.3, 3.9, 6.1].forEach((m, i) => {
      const o = this.ctx.createOscillator(); o.type = i ? 'sine' : 'triangle'; o.frequency.value = base * m;
      const g = this.ctx.createGain(); this.env(g, 0.22 / (i + 1), 0.001, 0.5 - i * 0.08, t);
      o.connect(g).connect(bus); g.connect(this.echoIn); o.start(t); o.stop(t + 0.6);
    });
    this.thud(0.5, 90, pos);
  }

  /**
   * Bodycam electrical hum: faint mains harmonics + a little hiss that the
   * Thief always hears "in the headset". Gets a bit louder and grittier with
   * `stress` (0..1). Call once to start, humUpdate() every frame.
   */
  startHum() {
    if (!this.ready || this.hum) return;
    const ctx = this.ctx;
    const out = ctx.createGain(); out.gain.value = 0.0;
    out.connect(this.master);
    const smp = this.sample('bodycam_hum', { vol: 1, loop: true, send: 0, jitter: 0, bus: out });
    if (!smp) {
      [50, 100, 150, 250].forEach((f, i) => {
        const o = ctx.createOscillator(); o.type = i ? 'sine' : 'triangle'; o.frequency.value = f;
        const g = ctx.createGain(); g.gain.value = [0.5, 0.35, 0.18, 0.08][i];
        o.connect(g).connect(out); o.start();
      });
      const n = this.noise(true); const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 6000;
      const ng = ctx.createGain(); ng.gain.value = 0.25;
      n.connect(hp).connect(ng).connect(out); n.start();
    }
    out.gain.setTargetAtTime(0.012, this.now, 1.0);
    this.hum = { out };
  }
  humUpdate(stress = 0) {
    if (!this.hum) return;
    this.hum.out.gain.setTargetAtTime(0.012 + clamp(stress, 0, 1) * 0.02, this.now, 0.3);
  }
  stopHum() {
    if (!this.hum) return;
    this.hum.out.gain.setTargetAtTime(0, this.now, 0.2);
  }

  /** Scout drone motor whine: call every frame with its position (null = off). */
  droneUpdate(pos, speed = 0) {
    if (!this.ready) return;
    if (!this.drone) {
      const o = this.ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = 140;
      const o2 = this.ctx.createOscillator(); o2.type = 'square'; o2.frequency.value = 283;
      const bp = this.ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1400; bp.Q.value = 1.2;
      const g = this.ctx.createGain(); g.gain.value = 0;
      const pn = this.panner({ x: 0, y: 0.2, z: 0 }, { ref: 1, rolloff: 1.3 });
      o.connect(bp); o2.connect(bp); bp.connect(g).connect(pn).connect(this.master);
      o.start(); o2.start();
      this.drone = { o, o2, g, pn };
    }
    const D = this.drone, t = this.now;
    if (!pos) { D.g.gain.setTargetAtTime(0, t, 0.05); return; }
    this.placePanner(D.pn, pos);
    D.o.frequency.setTargetAtTime(140 + speed * 60, t, 0.08);
    D.o2.frequency.setTargetAtTime(283 + speed * 130, t, 0.08);
    D.g.gain.setTargetAtTime(0.025 + speed * 0.035, t, 0.08);
  }

  /** Guard's radio: squelch + garbled voice burst (positional). */
  radio(pos) {
    if (!this.ready) return;
    if (this.sample('radio_squelch', { pos, vol: 0.7, send: 0.3, opts: { ref: 2, rolloff: 1 } })) return;
    const t = this.now, bus = this.out(pos, 0.3, { ref: 2, rolloff: 1 });
    const n = this.noise(); const hp = this.ctx.createBiquadFilter(); hp.type = 'bandpass'; hp.frequency.value = 2200; hp.Q.value = 0.8;
    const g = this.ctx.createGain(); this.env(g, 0.12, 0.005, 0.15, t);
    n.connect(hp).connect(g).connect(bus); n.start(t, Math.random(), 0.2);
    for (let i = 0; i < 8; i++) {
      const tt = t + 0.2 + i * 0.11;
      const o = this.ctx.createOscillator(); o.type = 'square'; o.frequency.value = 180 + Math.random() * 160;
      const bp = this.ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1100; bp.Q.value = 2;
      const og = this.ctx.createGain(); this.env(og, 0.05, 0.01, 0.08, tt);
      o.connect(bp).connect(og).connect(bus); o.start(tt); o.stop(tt + 0.12);
    }
    const n2 = this.noise(); const g2 = this.ctx.createGain(); this.env(g2, 0.1, 0.002, 0.1, t + 1.15);
    n2.connect(hp); hp.connect(g2).connect(bus); n2.start(t + 1.15, Math.random(), 0.15);
  }

  /** The whole building powering down (or back up). */
  powerDown(on = false) {
    if (!this.ready) return;
    const t = this.now;
    const o = this.ctx.createOscillator(); o.type = 'sawtooth';
    o.frequency.setValueAtTime(on ? 40 : 120, t); o.frequency.exponentialRampToValueAtTime(on ? 120 : 30, t + 1.2);
    const lp = this.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 500;
    const g = this.ctx.createGain(); this.env(g, 0.18, 0.02, 1.2, t);
    o.connect(lp).connect(g).connect(this.out(null, 0.8)); o.start(t); o.stop(t + 1.3);
    this.thud(0.7, 45);
  }

  /** UI blip for the Overseer terminal. */
  blip(freq = 880, vol = 0.06, dur = 0.08) {
    if (!this.ready) return;
    const t = this.now;
    const o = this.ctx.createOscillator(); o.type = 'square'; o.frequency.value = freq;
    const g = this.ctx.createGain(); this.env(g, vol, 0.002, dur, t);
    o.connect(g).connect(this.master); o.start(t); o.stop(t + dur + 0.05);
  }

  // ---------------------------------------------------------------------------
  // THIEF: outgoing "bug" stream = mic (gain driven by panic) + breathing leak
  // ---------------------------------------------------------------------------
  /** Ask for the microphone. Returns true if granted. Never throws. */
  async startMic() {
    const ctx = this.ctx;
    this.sendDest = ctx.createMediaStreamDestination();
    this.micGain = ctx.createGain(); this.micGain.gain.value = 1;
    this.micGain.connect(this.sendDest);
    // Breathing leaks into the bug quietly even without a microphone.
    this.breathSend = ctx.createGain(); this.breathSend.gain.value = 0.8;
    this.breathSend.connect(this.sendDest);
    if (this.breath) this.breath.g.connect(this.breathSend);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('no mediaDevices');
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
      });
      ctx.createMediaStreamSource(this.micStream).connect(this.micGain);
      return true;
    } catch (e) {
      console.warn('Mic unavailable:', e);
      return false;
    }
  }

  /** The MediaStream to send to the Overseer (mic + breathing). */
  get sendStream() { return this.sendDest ? this.sendDest.stream : null; }

  /** Thief: louder mic when panicked. */
  setMicPanic(panic) {
    if (this.micGain) this.micGain.gain.setTargetAtTime(1 + panic * 1.5, this.now, 0.2);
  }

  // ---------------------------------------------------------------------------
  // OVERSEER: AUDIO INTERCEPT
  // ---------------------------------------------------------------------------
  _ensureIntercept() {
    if (this.icpt) return this.icpt;
    const ctx = this.ctx;
    const inGain = ctx.createGain(); inGain.gain.value = 0.6;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 4000;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 180;
    // Distortion + 'bit-crush' via a stepped waveshaper curve.
    const shaper = ctx.createWaveShaper();
    const N = 2048, curve = new Float32Array(N), steps = 24;
    for (let i = 0; i < N; i++) {
      const x = i / (N - 1) * 2 - 1;
      const soft = Math.tanh(x * 2.2);
      curve[i] = Math.round(soft * steps) / steps;
    }
    shaper.curve = curve;
    const out = ctx.createGain(); out.gain.value = 0.9;
    const analyser = ctx.createAnalyser(); analyser.fftSize = 1024;
    inGain.connect(hp).connect(lp).connect(shaper).connect(out);
    out.connect(analyser);
    out.connect(this.master);
    // Noise bed: constant faint transmitter hiss.
    const n = this.noise(true);
    const nbp = ctx.createBiquadFilter(); nbp.type = 'bandpass'; nbp.frequency.value = 2500; nbp.Q.value = 0.6;
    const ng = ctx.createGain(); ng.gain.value = 0.012;
    n.connect(nbp).connect(ng).connect(out);
    n.start();
    this.icpt = { inGain, analyser, data: new Uint8Array(analyser.fftSize), level: 0, hasStream: false };
    return this.icpt;
  }

  /** Overseer: plug the Thief's incoming MediaStream into the intercept chain. */
  attachIntercept(stream) {
    const ic = this._ensureIntercept();
    // Chrome quirk: a remote WebRTC stream must also be attached to a (muted)
    // media element or Web Audio receives silence.
    const el = new Audio(); el.muted = true; el.srcObject = stream;
    el.play().catch(() => {});
    this._icptEl = el;
    if (this._icptSrc) this._icptSrc.disconnect();
    this._icptSrc = this.ctx.createMediaStreamSource(stream);
    this._icptSrc.connect(ic.inGain);
    ic.hasStream = true;
  }

  /** Overseer: louder/clearer with panic & sprinting; never fully silent. */
  setInterceptLevel(panic, sprinting, effort = 0) {
    const ic = this._ensureIntercept();
    const g = 0.6 + panic * 2.4 + (sprinting ? 0.6 : 0) + effort * 1.2;   // heavy load = heavy breathing
    ic.inGain.gain.setTargetAtTime(g, this.now, 0.15);
  }

  /** Overseer fallback (local test mode, no media): synthesize the breathing
   *  we would hear through the bug so the mechanic still reads. */
  interceptFallbackBreath(dt, panic, sprinting, effort = 0) {
    const ic = this._ensureIntercept();
    if (ic.hasStream) {
      // Real mic arrived: silence the stand-in breathing for good.
      if (this._fbBreath) { this._fbBreath.g.gain.setTargetAtTime(0, this.now, 0.05); }
      return;
    }
    if (!this._fbBreath) {
      const n = this.noise(true);
      const bp = this.ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 900;
      const g = this.ctx.createGain(); g.gain.value = 0;
      n.connect(bp).connect(g).connect(ic.inGain); n.start();
      this._fbBreath = { g, phase: 0 };
    }
    const drive = Math.max(panic, sprinting ? 0.6 : 0, effort * 0.8);
    this._fbBreath.phase += dt * (0.25 + drive * 0.9);
    const ph = this._fbBreath.phase % 1;
    const shape = ph > 0.45 && ph < 0.9 ? Math.sin((ph - 0.45) / 0.45 * Math.PI) : ph < 0.4 ? Math.sin(ph / 0.4 * Math.PI) * 0.5 : 0;
    this._fbBreath.g.gain.setTargetAtTime((0.03 + drive * 0.25) * shape, this.now, 0.04);
  }

  /** Returns { level 0..1, wave Uint8Array } for the meter. */
  interceptReadout() {
    const ic = this._ensureIntercept();
    ic.analyser.getByteTimeDomainData(ic.data);
    let sum = 0;
    for (let i = 0; i < ic.data.length; i++) { const v = (ic.data[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / ic.data.length);
    ic.level = Math.max(rms * 2.2, ic.level * 0.9);
    return { level: clamp(ic.level, 0, 1), wave: ic.data };
  }
}

// One shared engine for the whole page.
export const audio = new AudioEngine();
