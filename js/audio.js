// =============================================================================
// audio.js — every sound is synthesized with the Web Audio API (no files).
//   Thief side : footsteps, door creak, thud/rattle, breathing, heartbeat,
//                teeth chatter, ambience drone + metallic echoes, alarm, gas.
//                Also builds the OUTGOING "bug" stream (mic + breathing).
//   Overseer   : AUDIO INTERCEPT chain for the incoming stream:
//                gain -> low-pass 4 kHz -> bit-crush/distortion -> speakers,
//                plus a noise bed and an analyser for the level meter.
// The AudioContext is only created from a click (browsers require a gesture).
// =============================================================================
import { clamp } from './state.js';

class AudioEngine {
  constructor() {
    this.ctx = null;
    this.ready = false;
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
    this.master.connect(comp).connect(ctx.destination);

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

    this.ready = true;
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
  footstep({ sprint = false, crouch = false } = {}) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    const src = this.noise();
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = (crouch ? 350 : sprint ? 1600 : 900) * (0.85 + Math.random() * 0.3);
    const g = ctx.createGain();
    const vol = (crouch ? 0.08 : sprint ? 0.4 : 0.2) * (0.8 + Math.random() * 0.4);
    this.env(g, vol, 0.005, 0.09);
    src.connect(lp).connect(g).connect(this.master);
    src.start(t, Math.random() * 1.5, 0.15);
    // Thump
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(90 + Math.random() * 20, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.08);
    const og = ctx.createGain(); this.env(og, vol * 0.8, 0.003, 0.08);
    o.connect(og).connect(this.master); o.start(t); o.stop(t + 0.12);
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
    out.connect(this.master);
    out.connect(this.echoIn);
    osc.start(); lfo.start(); n.start();
    this.creak = { osc, bp, out };
  }

  /** speed in degrees/second, angle in degrees (sweeps the filter). */
  creakUpdate(speed, angle, threshold) {
    if (!this.ready) return;
    this._ensureCreak();
    const t = this.now;
    const over = clamp((speed - threshold) / 220, 0, 1);
    const vol = speed > threshold ? 0.08 + over * 0.45 : 0;
    this.creak.out.gain.setTargetAtTime(vol, t, 0.03);
    this.creak.osc.frequency.setTargetAtTime(80 + over * 90 + angle * 0.4, t, 0.05);
    this.creak.bp.frequency.setTargetAtTime(500 + angle * 18, t, 0.05);
  }

  /** Short heavy thud (locked door, dropped gold). */
  thud(vol = 0.6, freq = 70) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(freq * 1.6, t);
    o.frequency.exponentialRampToValueAtTime(freq * 0.6, t + 0.25);
    const g = ctx.createGain(); this.env(g, vol, 0.004, 0.3);
    o.connect(g).connect(this.master); o.start(t); o.stop(t + 0.4);
    const n = this.noise(); const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 700;
    const ng = ctx.createGain(); this.env(ng, vol * 0.6, 0.002, 0.12);
    n.connect(lp).connect(ng).connect(this.master); n.start(t, 0, 0.2);
    ng.connect(this.echoIn);
  }

  /** Metal rattle of a locked handle. */
  rattle() {
    if (!this.ready) return;
    for (let i = 0; i < 4; i++) {
      const t = this.now + i * 0.045;
      const n = this.noise(); const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 3000 + Math.random() * 1500; bp.Q.value = 6;
      const g = this.ctx.createGain(); this.env(g, 0.25, 0.001, 0.04, t);
      n.connect(bp).connect(g).connect(this.master); n.start(t, Math.random(), 0.06);
    }
    this.thud(0.35, 90);
  }

  /** Loot pickup chime-ish click. */
  click(vol = 0.15, freq = 2500) {
    if (!this.ready) return;
    const t = this.now;
    const n = this.noise(); const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = 4;
    const g = this.ctx.createGain(); this.env(g, vol, 0.001, 0.025);
    n.connect(bp).connect(g).connect(this.master);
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
    b.phase += dt * rate;
    const ph = b.phase % 1;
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
    this.amb = { g };
    const ping = () => {
      this.metalPing();
      this.ambTimer = setTimeout(ping, 7000 + Math.random() * 14000);
    };
    this.ambTimer = setTimeout(ping, 4000);
  }

  metalPing() {
    const ctx = this.ctx, t = this.now;
    // Two inharmonic partials = clangy metal.
    const base = 180 + Math.random() * 300;
    [1, 2.76, 5.4].forEach((m, i) => {
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = base * m;
      const g = ctx.createGain(); this.env(g, 0.03 / (i + 1), 0.002, 1.2, t);
      o.connect(g); g.connect(this.echoIn); g.connect(this.master);
      o.start(t); o.stop(t + 1.4);
    });
  }

  /** Siren for `dur` seconds. */
  alarm(dur = 5) {
    if (!this.ready) return;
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
    o.connect(lp).connect(g).connect(this.master);
    g.connect(this.echoIn);
    o.start(t); lfo.start(t); o.stop(t + dur); lfo.stop(t + dur);
  }

  /** Gas vent hiss for `dur` seconds (+ coughing via cough()). */
  hiss(dur = 6, vol = 0.25) {
    if (!this.ready) return;
    const ctx = this.ctx, t = this.now;
    const n = this.noise(true);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1800;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.3);
    g.gain.setValueAtTime(vol, t + dur - 1);
    g.gain.linearRampToValueAtTime(0.0001, t + dur);
    n.connect(hp).connect(g).connect(this.master);
    n.start(t); n.stop(t + dur);
  }

  cough() {
    if (!this.ready) return;
    for (let i = 0; i < 2 + (Math.random() * 2 | 0); i++) {
      const t = this.now + i * 0.28;
      const n = this.noise(); const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 450 + Math.random() * 200; bp.Q.value = 1.5;
      const g = this.ctx.createGain(); this.env(g, 0.5, 0.01, 0.2, t);
      n.connect(bp).connect(g).connect(this.master);
      if (this.breathSend) g.connect(this.breathSend);
      n.start(t, Math.random(), 0.3);
    }
  }

  /** Heavy shutter slam for the lockdown. */
  slam() { this.thud(0.9, 50); setTimeout(() => this.thud(0.6, 60), 180); }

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
  setInterceptLevel(panic, sprinting) {
    const ic = this._ensureIntercept();
    const g = 0.6 + panic * 2.4 + (sprinting ? 0.6 : 0);
    ic.inGain.gain.setTargetAtTime(g, this.now, 0.15);
  }

  /** Overseer fallback (local test mode, no media): synthesize the breathing
   *  we would hear through the bug so the mechanic still reads. */
  interceptFallbackBreath(dt, panic, sprinting) {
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
    const drive = Math.max(panic, sprinting ? 0.6 : 0);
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
