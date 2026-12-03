// =============================================================================
// thief_realism.js — the Thief's physical footprint on the building. Mixed
// into Thief.
//
//   * Footsteps carry by floor (gravel, metal, hardwood, linoleum, tile,
//     concrete, carpet) × speed × shoes × load. The host hears the radius.
//   * Load (kg) slows you, tires you, makes you breathe harder (the bug hears
//     it) and land heavier. SPACE vaults low furniture (not above 8 kg).
//     Running into furniture thumps; bottles clink when you run and can slip
//     out when you land.
//   * Traces: mud from outside for the first few dozen steps, scuffs in dusty
//     rooms. The host keeps them; guards and cameras find them.
//   * Hands on the building: wall light switches, the breaker panel, and the
//     CCTV junction boxes (hold E to splice a loop into a camera's line).
//   * A behaviour readout: BLENDING IN, or what makes you look wrong.
//   * NPCs (late worker, driver, janitor, cat) drawn from the host's snapshots.
//   * The bodycam timestamp follows the building clock; the night's schedule.
// =============================================================================
import * as THREE from 'three';
import { layout, roomAt, roomById, resolveCircle, segmentBlocked, losBlocked } from './world.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp } from './state.js';
import {
  stepRadius, loadOf, loadEffort, loadSpeed, loadStamina, VAULT_MAX_KG, clockMinutes, timeAtClock, clockText, conspicuous,
  RADIOS, RADIO_EVERY, restrictedDoors, DUSTY, MUD_STEPS, SWITCHES, SPLICE_TIME, LOOP_TIME, SURFACES, rollSchedule,
} from './realism.js';
import { NpcViews } from './npcs.js';

const $ = id => document.getElementById(id);
const PROP_NAMES = { crate: 'crate', desk: 'desk', partition: 'partition', cabinet: 'cabinet', rack: 'server rack', shelf: 'shelving',
  deposit: 'deposit boxes', pallet: 'pallet', boiler: 'boiler', lockerbank: 'lockers', bench: 'bench' };

export const ThiefRealism = {
  _initRealism() {
    this.kg = 0;
    this.mud = 0;
    this.stepSide = 1;
    this.lastStepR = 0;
    this.vaulting = null;
    this.touching = null;
    this.splicing = null;
    this.loiter = 0;
    this.consp = [];
    this.observed = false;
    this.circuit = { A: true, B: true };
    if (!this.npcViews) this.npcViews = new NpcViews(this.scene, { shadows: false });
    this.npcViews.reset();
    this.world.clearTraces?.();
    if (!this.world._switchesBuilt) { this.world.addSwitches(SWITCHES); this.world._switchesBuilt = true; }
    if (!this.world._radiosBuilt) { this.world.addRadios(RADIOS); this.world._radiosBuilt = true; }
    this.radioOn = {};
    for (const r of RADIOS) this.world.setRadio(r.id, false);
    for (const j of layout.junctions) this.world.setJunctionOpen(j.cam, false);
    for (const b of layout.breakers) this.world.setCircuit(b.id, true);
    if (!this._realismKeys) {
      this._realismKeys = true;
      window.addEventListener('keyup', e => { if (e.code === 'KeyE' && this.splicing) this._stopSplice('Stopped splicing.'); });
    }
    $('splice')?.classList.add('hidden');
  },

  /** Round went live from this entrance: muddy boots from outside? */
  _realismLive() {
    this.mud = this.entrance === 'vent' ? 0 : MUD_STEPS;
  },

  get schedule() { return this.world.setup?.schedule || (this._soloSched ||= rollSchedule()); },
  get roundT() { return this.phase === 'live' ? this.time - (this.time0 || 0) : 0; },

  // ---------------------------------------------------------------------------
  // Footsteps
  // ---------------------------------------------------------------------------
  /** One footstep landed (called from the movement code). Returns its radius. */
  _footstep(here) {
    const surface = here?.floor || 'concrete';
    const gait = this.crouching ? 'crouch' : this.sprinting ? 'sprint' : 'walk';
    const r = stepRadius(surface, gait, { soft: this.has('shoes'), kg: this.kg });
    this.lastStepR = r;
    this.noiseEvents.push({ x: this.pos.x, z: this.pos.z, t: this.time, r });
    // Loud steps are heard: the host decides who (guards, decibel meters).
    if (r >= 8) this._noise(this.pos.x, this.pos.z, 'steps', 2, true, r);
    // Gear: bottles knock together when you run
    if (this.sprinting && this.bottles > 0 && Math.random() < 0.35) {
      audio.clink(0.05 + this.bottles * 0.02);
      this.noiseEvents.push({ x: this.pos.x, z: this.pos.z, t: this.time, r: 4 });
    }
    // Traces: mud from outside, scuffs in dust
    const dusty = DUSTY.includes(here?.id);
    if ((this.mud > 0 || dusty) && !roomById[here?.id]?.crawl && !this.hidden) {
      this.stepSide = -this.stepSide;
      const muddy = this.mud > 0;
      const a = muddy ? this.mud / MUD_STEPS : this.crouching ? 0.45 : 0.8;
      if (muddy) this.mud--;
      if (!muddy && this.crouching && this.stepSide > 0) return r;   // careful steps: fewer scuffs
      const t = { k: muddy ? 'print' : 'scuff', x: +this.pos.x.toFixed(2), z: +this.pos.z.toFixed(2), yaw: +this.yaw.toFixed(2), a: +a.toFixed(2), side: this.stepSide };
      this.world.addTrace(t);
      this._send({ t: MSG.TRACE, ...t });
      if (muddy && !this.hintsShown.mud) { this.hintsShown.mud = true; this._hint('Wet night — your boots are leaving muddy prints. They’ll dry out in a few dozen steps.', 4000); }
      if (!muddy && !this.hintsShown.dust) { this.hintsShown.dust = true; this._hint('Dust on the floor — every step leaves a scuff. Guards and cameras notice.', 3500); }
    }
    return r;
  },

  // ---------------------------------------------------------------------------
  // Per frame
  // ---------------------------------------------------------------------------
  _updateRealism(dt) {
    this.npcViews.update(dt);
    // Radios playing: a burst of garbled speech from the set every few seconds.
    this._radioSnd = (this._radioSnd ?? 0) - dt;
    if (this._radioSnd <= 0) {
      this._radioSnd = RADIO_EVERY;
      for (const r of RADIOS) if (this.radioOn?.[r.id] && this.phase === 'live') audio.radio({ x: r.x, y: r.y, z: r.z });
    }
    // Load
    this.kg = loadOf({ bottles: this.bottles || 0, jammer: this.has('jammer'), pick: this.has('pick'), battery: !!this.spareBatt, held: this.held });
    if (this.phase !== 'live') { this._hudRealism(); return; }
    // Vault animation
    if (this.vaulting) {
      const V = this.vaulting;
      V.t += dt;
      const k = Math.min(1, V.t / V.dur);
      this.pos.x = V.from.x + (V.to.x - V.from.x) * k;
      this.pos.z = V.from.z + (V.to.z - V.from.z) * k;
      this.eye = CFG.EYE_STAND - 0.25 + Math.sin(k * Math.PI) * 0.45;
      if (k >= 1) this._land();
    }
    // Bumping furniture at speed
    const sp = this.vel.length();
    let touch = null;
    for (const p of layout.props) {
      if (p.solid === false || p.h < 0.4) continue;
      const dx = Math.max(Math.abs(this.pos.x - p.x) - p.w / 2, 0), dz = Math.max(Math.abs(this.pos.z - p.z) - p.d / 2, 0);
      if (Math.hypot(dx, dz) < CFG.PLAYER_RADIUS + 0.08) { touch = p; break; }
    }
    if (touch && touch !== this.touching && sp > 2.2 && !this.vaulting) {
      const r = 6 + this.kg * 0.2;
      audio.thud(0.5, 120, { x: this.pos.x, y: 0.6, z: this.pos.z });
      if (touch.k === 'desk' || touch.k === 'shelf' || touch.k === 'rack') audio.clatter({ x: touch.x, y: 1, z: touch.z }, 0.25);
      this._noise(this.pos.x, this.pos.z, 'bump', 1.2, true, r);
      this.kick += 0.03;
      this.panic = Math.min(1, this.panic + 0.04);
      if (!this.hintsShown.bump) { this.hintsShown.bump = true; this._hint(`You slammed into the ${PROP_NAMES[touch.k] || 'furniture'}. That carried.`, 2500); }
    }
    this.touching = touch;
    // Splicing a junction box (hold E)
    if (this.splicing) {
      const S = this.splicing, J = this.world.junctions[S.cam];
      const k = this.keys;
      if (k.KeyW || k.KeyA || k.KeyS || k.KeyD || Math.hypot(J.def.x - this.pos.x, J.def.z - this.pos.z) > 1.8) this._stopSplice('Stopped splicing.');
      else {
        S.t += dt;
        if (Math.random() < dt * 5) audio.click(0.06, 1800 + Math.random() * 1200);   // screwdriver, crimp
        $('splice-fill').style.width = (S.t / SPLICE_TIME * 100).toFixed(0) + '%';
        if (S.t >= SPLICE_TIME) this._spliceDone();
      }
    }
    // Loitering at secure doors (for the behaviour readout)
    const near = restrictedDoors(this.world.setup).some(d => Math.hypot(d.x - this.pos.x, d.z - this.pos.z) < 2.6);
    this.loiter = near ? this.loiter + dt * (this.moving ? 0.5 : 1) : 0;
    const room = roomAt(this.pos.x, this.pos.z);
    const lit = !this.blackout && room && layout.lights.some(l => l.room === room.id && this.world.lights[l.id].on);
    this.consp = conspicuous({ sprinting: this.sprinting, moving: this.moving, crouch: this.crouching, fl: this.flashOn && !this.heavy,
      gold: this.held === 'gold', room: room?.id, lit, loiter: this.loiter });
    // Is a civilian looking at me?
    this.observed = false;
    for (const n of this.npcViews.list()) {
      if (n.k === 'cat') continue;
      const dx = this.pos.x - n.x, dz = this.pos.z - n.z, d = Math.hypot(dx, dz);
      if (d > (lit ? 12 : 5)) continue;
      let diff = Math.atan2(dz, dx) - n.yaw; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      if (Math.abs(diff) < 0.87 && !losBlocked(n.x, n.z, this.pos.x, this.pos.z, this._doorAngles(), this.crouching)) { this.observed = true; break; }
    }
    this._hudRealism();
  },

  _hudRealism() {
    this._hudRT = (this._hudRT || 0) - 1;
    if (this._hudRT > 0) return;
    this._hudRT = 12;   // ~5x/sec
    const live = this.phase === 'live';
    // Load
    const lf = $('hud-load-fill');
    if (lf) {
      $('hud-load-txt').textContent = `LOAD ${this.kg.toFixed(1)} kg${this.kg > VAULT_MAX_KG ? ' · CAN’T VAULT' : ''}`;
      lf.style.width = Math.min(100, this.kg / 14 * 100).toFixed(0) + '%';
      $('hud-load').classList.toggle('heavy', this.kg > 5);
    }
    // Behaviour
    const bl = $('hud-blend');
    if (bl) {
      const watched = this.inCamView || this.observed;
      bl.textContent = !live ? '' : (watched ? 'OBSERVED · ' : '') + (this.consp.length ? 'CONSPICUOUS: ' + this.consp.join(' · ') : 'BLENDING IN');
      bl.classList.toggle('warn', live && this.consp.length > 0);
      bl.classList.toggle('observed', live && watched && this.consp.length > 0);
    }
    // Schedule
    const sc = $('hud-sched');
    if (sc) {
      const now = clockMinutes(this.roundT);
      const next = this.schedule.filter(r => (r.until ?? r.at) >= now).slice(0, 3)
        .map(r => `${clockText(timeAtClock(r.at))}${r.until && r.at <= now ? '–' + clockText(timeAtClock(r.until)) : ''}  ${r.label.toUpperCase()}`);
      const txt = this.net ? next.join('\n') : '';
      if (sc.textContent !== txt) sc.textContent = txt;
    }
  },

  /** Bodycam timestamp = the building's clock. */
  _clockStamp() {
    const m = clockMinutes(this.roundT);
    const secs = Math.floor(m * 60) % 86400;
    const pad = n => String(n).padStart(2, '0');
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}  ${pad(Math.floor(secs / 3600))}:${pad(Math.floor(secs / 60) % 60)}:${pad(secs % 60)}`;
  },

  get speedMult() { return loadSpeed(this.kg); },
  get staminaMult() { return loadStamina(this.kg); },
  get effort() { return loadEffort(this.kg) * (this.moving ? 1 : 0.3); },

  // ---------------------------------------------------------------------------
  // Vaulting (SPACE)
  // ---------------------------------------------------------------------------
  tryVault() {
    if (this.phase !== 'live' || this.hidden || this.picking || this.vaulting || this.grab || this.splicing) return false;
    const target = this._vaultTarget();
    if (!target) return false;
    if (this.kg > VAULT_MAX_KG) { this._hint(`Too heavy to vault (${this.kg.toFixed(1)} kg).`, 1800); return true; }
    this.vaulting = { from: { x: this.pos.x, z: this.pos.z }, to: target.to, t: 0, dur: 0.55 + this.kg * 0.04 };
    this.vel.set(0, 0);
    audio.click(0.12, 400);
    return true;
  },

  /** A low prop right ahead with free floor behind it? */
  _vaultTarget() {
    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    let best = null;
    for (const p of layout.props) {
      if (p.solid === false || p.h < 0.4 || p.h > 1.25) continue;
      const x0 = p.x - p.w / 2, x1 = p.x + p.w / 2, z0 = p.z - p.d / 2, z1 = p.z + p.d / 2;
      let t0 = -Infinity, t1 = Infinity;
      for (const [o, d, lo, hi] of [[this.pos.x, fx, x0, x1], [this.pos.z, fz, z0, z1]]) {
        if (Math.abs(d) < 1e-6) { if (o < lo || o > hi) { t0 = Infinity; } continue; }
        const a = (lo - o) / d, b = (hi - o) / d;
        t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
      }
      if (!(t0 <= t1) || t0 < 0 || t0 > 0.9 || t1 - t0 > 2.2) continue;
      const to = { x: this.pos.x + fx * (t1 + 0.42), z: this.pos.z + fz * (t1 + 0.42) };
      if (!roomAt(to.x, to.z) || segmentBlocked(this.pos.x, this.pos.z, to.x, to.z, this._doorAngles())) continue;
      const q = { ...to };
      resolveCircle(q, CFG.PLAYER_RADIUS, this.world.colliders);
      if (Math.hypot(q.x - to.x, q.z - to.z) > 0.06) continue;
      if (!best || t0 < best.t0) best = { p, t0, to };
    }
    return best;
  },

  _land() {
    this.vaulting = null;
    const pos = { x: this.pos.x, y: 0.1, z: this.pos.z };
    const r = 3 + this.kg * 0.6;
    audio.thud(0.35 + this.kg * 0.04, 70, pos);
    this.kick += 0.02 + this.kg * 0.003;
    this.noiseEvents.push({ x: pos.x, z: pos.z, t: this.time, r });
    if (r >= 5) this._noise(pos.x, pos.z, 'vault', 1, true, r);
    // A bottle works loose and smashes
    if (this.bottles >= 2 && Math.random() < 0.25) {
      this.bottles--;
      this._updateInv();
      audio.shatter(pos);
      this._noise(pos.x, pos.z, 'bottle', 0.5, true, 16);
      this.panic = Math.min(1, this.panic + 0.08);
      this._hint('A bottle slipped out of your bag and smashed.', 2500);
    }
  },

  // ---------------------------------------------------------------------------
  // E: switches, breakers, junction boxes
  // ---------------------------------------------------------------------------
  _realismTarget() {
    for (const s of SWITCHES) if (Math.hypot(s.x - this.pos.x, s.z - this.pos.z) < 1.7 && this._lookingAt({ x: s.x, y: 1.3, z: s.z }, 1.9, 0.85)) return { kind: 'switch', s };
    for (const b of layout.breakers) if (Math.hypot(24.2 - this.pos.x, b.z - this.pos.z) < 1.8 && this._lookingAt({ x: 24.21, y: 1.45, z: b.z }, 2, 0.88)) return { kind: 'breaker', b };
    for (const r of RADIOS) if (Math.hypot(r.x - this.pos.x, r.z - this.pos.z) < 1.8 && this._lookingAt({ x: r.x, y: r.y + 0.07, z: r.z }, 2, 0.88)) return { kind: 'radio', r };
    for (const j of layout.junctions) if (Math.hypot(j.x - this.pos.x, j.z - this.pos.z) < 1.7 && this._lookingAt({ x: j.x, y: 1.25, z: j.z }, 1.9, 0.85)) return { kind: 'junction', j };
    return null;
  },

  _interactRealism() {
    if (this.held === 'gold') return false;
    const T = this._realismTarget();
    if (!T) return false;
    if (T.kind === 'switch') {
      if (this.blackout || !this.circuitOf(T.s.light)) { audio.click(0.1, 600); this._hint('Nothing happens — no power on that circuit.', 1500); return true; }
      const on = !this.world.lights[T.s.light].on;
      this.world.setLight(T.s.light, on);
      if (!this.net) { this.lightTamperSolo ||= {}; if (on) delete this.lightTamperSolo[T.s.light]; else this.lightTamperSolo[T.s.light] = true; }
      audio.click(0.2, 1400);
      this._send({ t: MSG.TAMPER, kind: 'switch', id: T.s.light, on });
      if (!this.hintsShown.switch) { this.hintsShown.switch = true; this._hint('Lights flipped. The building system logs a local switch change…', 3000); }
      return true;
    }
    if (T.kind === 'breaker') {
      const id = T.b.id, on = !this.circuit[id];
      this._applyCircuit(id, on);
      audio.thud(0.5, 140, { x: 24.2, y: 1.45, z: T.b.z });
      this._send({ t: MSG.TAMPER, kind: 'breaker', id, on });
      this._hint(`${T.b.name} ${on ? 'ON' : 'OFF'}. Its lights${on ? '' : ' and its motion/sound sensors'} ${on ? 'are back' : 'are dead'} — and the terminal saw the panel trip.`, 3500);
      return true;
    }
    if (T.kind === 'radio') {
      const on = !this.radioOn[T.r.id];
      this._setRadioLocal(T.r.id, on);
      this._send({ t: MSG.TAMPER, kind: 'radio', id: T.r.id, on });
      audio.click(0.2, 900);
      if (on) this._hint('Radio on. Someone will come to switch it off — use the time.', 3000);
      return true;
    }
    if (T.kind === 'junction') {
      const cam = T.j.cam;
      if (this._camJammed(cam)) { this._hint('That line is already looped.', 1500); return true; }
      this.splicing = { cam, t: 0 };
      $('splice')?.classList.remove('hidden');
      $('splice-title').textContent = `SPLICING ${cam} LINE — unscrew, strip, clip the loop`;
      this._send({ t: MSG.SPLICE, id: cam, phase: 'open' });
      this.world.setJunctionOpen(cam, true);
      return true;
    }
    return false;
  },

  circuitOf(lightId) { const l = layout.lights.find(x => x.id === lightId); return !l || this.circuit[l.breaker] !== false; },

  _applyCircuit(id, on) {
    this.circuit[id] = on;
    this.world.setCircuit(id, on);
    for (const l of layout.lights) if (l.breaker === id) this.world.setLight(l.id, on);
  },

  _stopSplice(msg) {
    if (!this.splicing) return;
    const cam = this.splicing.cam;
    this.splicing = null;
    $('splice')?.classList.add('hidden');
    if (!this._camJammed(cam)) this.world.setJunctionOpen(cam, false);
    if (msg) this._hint(msg, 1200);
  },

  _spliceDone() {
    const cam = this.splicing.cam;
    this.splicing = null;
    $('splice')?.classList.add('hidden');
    this.camJam[cam] = this.time + LOOP_TIME;
    this._send({ t: MSG.SPLICE, id: cam, phase: 'loop' });
    audio.click(0.25, 900);
    this._hint(`LOOP SPLICED — ${cam} replays an empty picture for ${LOOP_TIME} s. The lid is off: that’s evidence.`, 4000);
    this.events.push({ t: this.time, type: 'jam', x: this.pos.x, z: this.pos.z });
  },

  _promptRealism() {
    if (this.splicing || this.vaulting) return '';
    const T = this._realismTarget();
    if (T?.kind === 'switch') return `E — light switch (${this.world.lights[T.s.light].on ? 'turn OFF' : 'turn ON'})`;
    if (T?.kind === 'breaker') return `E — ${T.b.name} (${this.circuit[T.b.id] ? 'trip' : 'restore'})`;
    if (T?.kind === 'radio') return `E — desk radio (${this.radioOn[T.r.id] ? 'turn OFF' : 'turn ON — a lure'})`;
    if (T?.kind === 'junction') return this._camJammed(T.j.cam) ? `${T.j.cam} junction box — looped` : `HOLD E — splice a loop into ${T.j.cam}`;
    return null;
  },

  /** Lowest-priority prompt: something low to vault over. */
  _vaultPrompt() {
    if (this.phase !== 'live' || this.hidden || this.vaulting || !this._vaultTarget()) return '';
    return this.kg > VAULT_MAX_KG ? 'Too heavy to vault' : 'SPACE — vault over';
  },

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------
  /** A radio's state here (a guard switched it off, or I did): glow + the garbled voice. */
  _setRadioLocal(id, on) {
    this.radioOn ||= {};
    this.radioOn[id] = on;
    this.world.setRadio(id, on);
  },

  _handleRealism(m) {
    switch (m.t) {
      case MSG.TAMPER:
        if (m.kind === 'radio') { this._setRadioLocal(m.id, !!m.on); return true; }
        return false;
      case MSG.NPC:
        if (m.ev === 'clatter') audio.clatter({ x: m.x, y: 0.5, z: m.z }, 0.45);
        else if (m.ev === 'meow') audio.meow({ x: m.x, y: 0.3, z: m.z });
        else this.npcViews.snap(m);
        return true;
      case MSG.DRAFT: {
        const door = this.world.doors[m.id];
        if (!door || this.grab?.id === m.id) return true;
        if (m.angle > 0 && door.angle > 3) return true;      // already open: a draft won't move it
        this.world.setDoorAngle(m.id, m.angle);
        if (m.angle > 0) audio.draftCreak({ x: door.def.x, y: 1.2, z: door.def.z });
        else audio.thud(0.15, 90, { x: door.def.x, y: 1.2, z: door.def.z });
        return true;
      }
      case MSG.ROUTINE:
        if (m.id === 'delivery') {
          const base = this.world.setup?.entrances || ['main'];
          this.world.setEntrances(m.on ? [...new Set([...base, 'dock'])] : base);
          audio.thud(0.4, 60, { x: 47.5, y: 1.5, z: 25 });
          if (Math.hypot(this.pos.x - 45, this.pos.z - 25) < 25) this._hint(m.on ? 'The dock shutter rattles up — a delivery.' : 'The dock shutter rolls down.', 3000);
        } else if (m.id === 'hvac' && Number.isFinite(m.x)) {
          audio.hiss(2.5, 0.12, { x: m.x, y: 3, z: m.z });
          if (roomAt(this.pos.x, this.pos.z)?.id === m.room) this._hint('Air rushes through the vents.', 1800);
        }
        return true;
      case MSG.CIRCUIT:
        this.circuit[m.id] = !!m.on;
        this.world.setCircuit(m.id, !!m.on);
        return true;
    }
    return false;
  },

  /** WELCOME / reconnect: restore traces, circuits, watched cameras. */
  _applyRealism(m) {
    if (m.circuit) for (const id in m.circuit) { this.circuit[id] = m.circuit[id]; this.world.setCircuit(id, m.circuit[id]); }
    if (m.watch) for (const c of layout.cameras) this.world.setCameraWatched(c.id, m.watch.includes(c.id));
    if (m.traces && !this.world.traces.length) for (const t of m.traces) this.world.addTrace(t);
  },
};

export { SURFACES };
