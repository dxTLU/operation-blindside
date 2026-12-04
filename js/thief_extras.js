// =============================================================================
// thief_extras.js — the Thief's deeper systems, mixed into the Thief class
// (Object.assign(Thief.prototype, ThiefExtras)) to keep thief.js readable:
//
//   hiding spots · bottles (G) · keycard · lockpicking · the guard (seen
//   through the Thief's eyes) · tripwires · rotating cameras · aimed gas ·
//   security timer · panic collapse · "juice" (camera glitch, heartbeat shake)
//   · round end / lobby messages.
// Everything here uses `this` = the Thief instance.
// =============================================================================
import * as THREE from 'three';
import { layout, roomAt, roomById, doorById, resolveCircle, WALL_H, segmentBlocked, beamHeight } from './world.js';
import { speak, hush } from './barks.js';
import { directionOf } from './captions.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, lerp, damp } from './state.js';
import { Lockpick } from './lockpick.js';
import { showRoundEnd, setLobby, hideRoundEnd, saveMatch, hideLoadout } from './match.js';
import { Footprints } from './evidence.js';

const $ = id => document.getElementById(id);
const mmss = s => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, '0')}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
/** Thief camera yaw that looks along map direction `face` (radians). */
const yawForFace = f => Math.atan2(-Math.cos(f), -Math.sin(f));

export const ThiefExtras = {
  _initExtras() {
    this.hasKey = false;
    this.keyUsed = {};
    this.bottles = CFG.BOTTLES;
    this.hidden = null;
    this.projectiles = [];
    this.shards = [];
    this.picking = null;
    this.pickTick = 0;
    this.collapse = 0;
    this.inCamView = false;
    this.kick = 0;
    this.camYaw = {}; this.camOn = {};
    for (const c of layout.cameras) { this.camYaw[c.id] = c.yaw; this.camOn[c.id] = true; }
    this.lastWhir = {};
    this.twSide = {}; this.twCool = {};
    this.mirroring = null;          // { id, t, x, z } fitting a beam mirror
    this.gasRoom = null; this.gasPhase = null;
    this.timeLeft = this.net ? null : CFG.ROUND_TIME;   // solo keeps its own clock
    this.stats = { time: 0, noise: 0, spotted: 0, power: 0, picks: 0, peakPanic: 0 };
    this.path = []; this.events = []; this.pathTimer = 0;
    this.nightT = 0;
    this.policeComing = false;
    if (!this.prints) this.prints = new Footprints(this.scene, this.world.puddles || []);
    this.prints.clear();
    this.lockpick = new Lockpick({
      onSet: () => audio.pick('set', this._pickPos()),
      onFail: () => {
        const p = this._pickPos();
        audio.pick('fail', p);
        this._noise(p.x, p.z, 'pick:' + this.picking, 0.5);
        this.panic = Math.min(1, this.panic + 0.05);
      },
      onDone: () => this._pickDone(),
    });
  },

  _resetExtras() {
    this.lockpick.stop();
    if (this.hidden) this._exitHide(true);
    for (const p of this.projectiles) p.mesh.removeFromParent();
    for (const s of this.shards) s.mesh.removeFromParent();
    for (const id in this.world.tripwires) this.world.removeTripwire(id);
    for (const r in this.world.gasClouds) this.world.setGas(r, 0);
    this._initExtras();
    this._updateInv();
    clearTimeout(this._caughtTimer); this.caughtSeq = null; this._endShown = false;
    $('collapse-warn').classList.add('hidden');
  },

  /** Bodycam during the grab: snap to the guard, a jolt, static, black. */
  _caughtCamera(dt) {
    const C = this.caughtSeq;
    if (!C) return 0;
    C.t += dt;
    const want = Math.atan2(-(C.gx - this.pos.x), -(C.gz - this.pos.z));   // Thief yaw that looks at the guard
    let d = want - this.viewYaw; d = Math.atan2(Math.sin(d), Math.cos(d));
    this.viewYaw += d * Math.min(1, dt * 9);
    this.viewPitch = lerp(this.viewPitch, C.t < 0.6 ? 0.12 : -0.5, Math.min(1, dt * 6));
    this.yaw = this.viewYaw; this.pitch = this.viewPitch;
    if (C.t > 0.55 && !C.hit) {
      C.hit = true;
      this.kick += 0.35;
      this.staticFx = 1.6;
      audio.thud(1.0, 50, { x: this.pos.x, y: 1.2, z: this.pos.z });
      audio.glitch();
    }
    this.eye = lerp(this.eye, C.t > 0.6 ? 0.55 : this.eye, Math.min(1, dt * 4));   // knocked to the floor
    if (C.t > 0.6) this.staticFx = Math.max(this.staticFx, 0.5 + Math.random() * 0.6);
    if (C.t >= 2.3) { C.finish(); return 1; }
    return clamp((C.t - 1.1) / 1.0, 0, 1);          // fade to black
  },

  // ---------------------------------------------------------------------------
  // Messages from the Overseer (new types)
  // ---------------------------------------------------------------------------
  /** Returns true if the message was handled here. */
  _handleExtra(m) {
    if (this._handleRealism(m)) return true;
    switch (m.t) {
      case MSG.CAM: {
        const old = this.camYaw[m.id];
        this.camYaw[m.id] = m.yaw; this.camOn[m.id] = m.on !== false;
        this.world.setCameraYaw(m.id, m.yaw);
        if (m.w !== undefined) this.world.setCameraWatched(m.id, !!m.w);   // status LED: someone is watching
        const c = layout.cameras.find(x => x.id === m.id);
        if (c && Math.abs(old - m.yaw) > 0.01 && Math.hypot(c.x - this.pos.x, c.z - this.pos.z) < 12 && this.time - (this.lastWhir[m.id] || 0) > 0.6) {
          this.lastWhir[m.id] = this.time;
          audio.whir({ x: c.x, y: c.y, z: c.z });
        }
        return true;
      }
      case MSG.TRIP:
        if (m.remove) { this.world.removeTripwire(m.id); delete this.twSide[m.id]; }
        else { this.world.addTripwire(m); this.twSide[m.id] = undefined; }
        return true;
      case MSG.GUARD:
        this._guardSnap(m);
        return true;
      case MSG.PHASE:
        this._setPhase(m.phase, m.left, m);
        return true;
      case MSG.DRONE:
        if (m.dead) this._droneLost('DRONE DESTROYED BY THE OVERSEER');
        return true;
      case MSG.SWEEP:
        this._onSweep(m);
        return true;
      case MSG.BLACKOUT:
        this._setBlackout(!!m.on, m.lights);
        return true;
      case MSG.MSENSOR:
        this._onMSensor(m);
        return true;
      case MSG.GDOOR: {
        const door = this.world.doors[m.id];
        if (door && door.angle < 60) {
          this.world.setDoorAngle(m.id, 95);
          this.doorDirty.add(m.id);
          audio.thud(0.3, 140, { x: door.def.x, y: 1.2, z: door.def.z });
        }
        return true;
      }
      case MSG.GAS: {
        const v = layout.vents.find(x => x.room === m.room);
        const here = roomAt(this.pos.x, this.pos.z)?.id === m.room;
        this.gasRoom = m.phase === 'off' ? null : m.room;
        this.gasPhase = m.phase;
        if (m.phase === 'warn') {
          if (v) audio.hiss(CFG.GAS_WARN, 0.18, { x: v.x, y: WALL_H, z: v.z });
          if (here) { this._hint('HISSING FROM THE VENT — GET OUT OF THIS ROOM', 3000); this.panic = Math.min(1, this.panic + 0.1); }
        } else if (m.phase === 'on') {
          if (v) audio.hiss(CFG.GAS_TIME, 0.5, { x: v.x, y: WALL_H, z: v.z });
          this.gasT = 0;
        } else if (m.phase === 'off') {
          this.world.setGas(m.room, 0);
        }
        return true;
      }
      case MSG.SONAR: {
        const r = roomById[m.room];
        if (r) audio.sonar({ x: (r.x0 + r.x1) / 2, y: 2.5, z: (r.z0 + r.z1) / 2 });
        if (roomAt(this.pos.x, this.pos.z)?.id === m.room) this._hint('PING — hold still…', 1500);
        return true;
      }
      case MSG.NIGHT:
        if (m.ev === 'clock' && Number.isFinite(m.nt)) this.nightT = m.nt;
        else if (m.ev === 'truck') {
          audio.thud(0.5, 45, { x: m.x, y: 1, z: m.z });
          audio.clank({ x: m.x, y: 1, z: m.z });
          this._hint('04:00 — a truck is backing up to the loading dock.', 3000);
        } else if (m.ev === 'ident') {
          this._hint(`${m.by} got a clear look at your face.`, 3000);
          this.staticFx = Math.max(this.staticFx, 0.5);
        }
        return true;
      case MSG.TIMER:
        this.timeLeft = m.left;
        if (m.response) this.policeComing = true;
        if (m.warn) {
          this._hint(m.response ? `POLICE DISPATCHED — on site in ${mmss(m.left)}. GET OUT.` : 'ONE MINUTE TO 05:00 — THE CLEANERS ARE COMING', 3500);
          audio.alarm(2, { x: 0, y: 2, z: -6 });
          if (m.response) this.panic = Math.min(1, this.panic + 0.2);
        }
        return true;
      case MSG.BARK: {
        // Loud enough to hear? Falls off with distance; walls muffle it.
        const d = Math.hypot(m.x - this.pos.x, m.z - this.pos.z);
        let vol = Math.pow(clamp(1 - d / 22, 0, 1), 1.4);
        if (segmentBlocked(this.pos.x, this.pos.z, m.x, m.z, this._doorAngles())) vol *= 0.55;
        if (m.ev === 'caught') vol = 1;
        if (vol < 0.06) return true;
        audio.radio({ x: m.x, y: 1.6, z: m.z });
        speak(m.line, { who: m.who || 'GUARD', volume: vol, dir: directionOf(m.x, m.z, this.pos.x, this.pos.z, this.yaw) });
        if (m.ev === 'witness') { this.panic = Math.min(1, this.panic + 0.15); this._hint(`${m.who || 'Someone'} saw you — they’re calling it in.`, 3000); }
        if (m.ev === 'chase') { this.panic = Math.min(1, this.panic + 0.1); if (vol > 0.25) audio.music?.sting('spotted'); }
        return true;
      }
      case MSG.LOBBY:
        setLobby(m);
        return true;
      case MSG.END:
        this._roundEnd(m);
        return true;
    }
    return false;
  },

  /** Round setup from WELCOME / RESTART. */
  _applySetup(m) {
    if (m.setup) this.world.setRound(m.setup);
    if (m.match) { this.match = m.match; saveMatch(m.match); }
    if (m.timeLeft !== undefined) this.timeLeft = m.timeLeft;
    if (m.cams) for (const c of m.cams) this._handleExtra({ t: MSG.CAM, ...c });
    if (m.trips) for (const t of m.trips) this._handleExtra({ t: MSG.TRIP, ...t });
    if (m.gas) { this.gasRoom = m.gas.room; this.gasPhase = m.gas.phase; }
    if (m.lobby) setLobby(m.lobby);
    if (m.reinforced) this.world.setDoorReinforced(m.reinforced, true);
    if (m.msensor) this._onMSensor(m.msensor);
    if (m.blackout !== undefined && !!m.blackout !== this.blackout) this._setBlackout(!!m.blackout);
    this._applyRealism(m);
    if (m.phase && !m.over) this._setPhase(m.phase, m.left, m);
  },

  _roundEnd(m) {
    const first = !this.over || !this._endShown;
    this.over = true;
    this._releaseDoor?.();
    this.lockpick.stop();
    hideLoadout();
    this.drone.alive = false;
    audio.droneUpdate(null);
    if (m.match) { this.match = m.match; saveMatch(m.match); }
    if (document.pointerLockElement) document.exitPointerLock();
    $('collapse-warn').classList.add('hidden');
    if (first) {
      audio.music?.stop(0.6); audio.stopHum();
      audio.music?.sting(m.winner === 'thief' ? 'win' : 'caught');
    }
    // Caught by a guard: play the grab on the bodycam first (~2 s).
    if (first && m.cause === 'guard' && !this.caughtSeq && this.phase === 'live') {
      const G = this.guardView || (m.guard && { x: m.guard.x, z: m.guard.z });
      const finish = () => { if (!this.caughtSeq) return; clearTimeout(this._caughtTimer); this.caughtSeq = null; this._showEnd(m); };
      this.caughtSeq = { t: 0, gx: G ? G.x : this.pos.x + 1, gz: G ? G.z : this.pos.z, hit: false, finish };
      this.hidden && this._exitHide(true);
      this._caughtTimer = setTimeout(finish, 6000);   // safety net if frames stall
      return;
    }
    this._showEnd(m);
  },

  _showEnd(m) {
    this._endShown = true;
    hush();
    showRoundEnd({
      ...m, myRole: 'thief', isHost: false, solo: !this.net,
      onReady: r => this._send({ t: MSG.READY, ready: r }),
      onMenu: () => this.onMenu?.(),
    });
  },

  // ---------------------------------------------------------------------------
  // Interaction (E): hide / pick / keycard — loot is handled in thief.js
  // ---------------------------------------------------------------------------
  /** Returns true if E did something here. */
  _interactExtra() {
    if (this.hidden) { this._exitHide(); return true; }
    if (this.picking) { this._cancelPick('Stopped picking.'); return true; }
    // A beam in front of us (night vision only: it's infrared) + mirrors left?
    const beam = this._beamUnderAim();
    if (beam && (this.mirrors || 0) > 0 && !this.heavy) {
      this.mirroring = { ...beam, t: 0 };
      audio.click(0.12, 1800);
      return true;
    }
    if (this.held) return false;
    // A locked door in front of us?
    const doorId = this._doorUnderCrosshair();
    if (doorId) {
      const door = this.world.doors[doorId];
      if (door.locked && door.reinforced) { this._hint('REINFORCED — steel bars. This one can’t be picked. Go round.', 2500); audio.rattle({ x: door.def.x, y: 1.1, z: door.def.z }); return true; }
      if (door.locked) { this._startPick(doorId); return true; }
      if (door.keycard && !this.hasKey) { this._hint('KEYCARD REQUIRED — find the card.', 2500); audio.beep(false, { x: door.def.x, y: 1.3, z: door.def.z }); return true; }
    }
    // The keycard?
    const k = this.world.keycard;
    if (k.visible && this._lookingAt(k.position, 2.2, 0.8)) {
      k.visible = false;
      this.hasKey = true;
      this._updateInv();
      audio.click(0.3, 2200);
      this._hint('KEYCARD. It opens the door with the red reader light.', 4000);
      this.events.push({ t: this.time, type: 'key', x: this.pos.x, z: this.pos.z });
      return true;
    }
    // A hiding spot?
    for (const h of layout.hides) {
      const front = { x: h.x + Math.cos(h.face) * 0.6, y: 1.0, z: h.z + Math.sin(h.face) * 0.6 };
      if (Math.hypot(front.x - this.pos.x, front.z - this.pos.z) < 1.3 && this._lookingAt({ x: h.x, y: h.type === 'desk' ? 0.4 : 1.0, z: h.z }, 2, 0.45)) {
        this._enterHide(h); return true;
      }
    }
    return false;
  },

  /**
   * The armed beam we're looking at, within reach ({id, h, x, z} = the point
   * on the beam nearest to us), or null. Only in night vision: the beam is
   * infrared, so without NV you can't aim at it (or tell its height).
   */
  _beamUnderAim() {
    if (this.mode !== 0 || this.blackout || this.hidden) return null;
    let best = null, bd = 1.6;
    for (const id in this.world.tripwires) {
      const t = this.world.tripwires[id].def;
      if (t.bypassed) continue;
      const ex = t.x1 - t.x0, ez = t.z1 - t.z0, len2 = ex * ex + ez * ez || 1e-9;
      const u = Math.max(0.05, Math.min(0.95, ((this.pos.x - t.x0) * ex + (this.pos.z - t.z0) * ez) / len2));
      const x = t.x0 + ex * u, z = t.z0 + ez * u, d = Math.hypot(x - this.pos.x, z - this.pos.z);
      if (d < bd && this._lookingAt({ x, y: beamHeight(t.h), z }, 2.2, 0.75)) { bd = d; best = { id, h: t.h, x, z }; }
    }
    return best;
  },

  /** Did crossing beam `t` just now get past it without breaking it? */
  _beamPassed(t) {
    if (t.h === 'high') return this.crouching;                                   // ducked under
    return !this.crouching && !this.sprinting && this.vel.length() < CFG.BEAM_STEP_MAX;   // stepped over, slowly
  },

  /** Holding E on a beam: fit the mirrors (3 s, standing still). */
  _updateMirroring(dt) {
    const M = this.mirroring;
    if (!M) return;
    const t = this.world.tripwires[M.id];
    const k = this.keys;
    let why = null;
    if (!t || t.def.bypassed) why = '';
    else if (!k.KeyE) why = 'Let go — the mirrors aren’t fitted.';
    else if (k.KeyW || k.KeyA || k.KeyS || k.KeyD || this.moving) why = 'You moved — start again.';
    else if (this.mode !== 0 || this.blackout) why = 'You can’t see the beam any more.';
    if (why !== null) { this.mirroring = null; if (why) this._hint(why, 1500); return; }
    M.t += dt;
    if (M.t < CFG.MIRROR_TIME) return;
    this.mirroring = null;
    this.mirrors--;
    this._updateInv();
    const at = { x: +M.x.toFixed(2), z: +M.z.toFixed(2) };
    this.world.setTripwireBypassed(M.id, at);
    this._send({ t: MSG.SENSOR, id: M.id, kind: 'mirror', ...at });
    audio.click(0.2, 2600);
    this._hint(`Beam mirrored. ${this.mirrors} mirror${this.mirrors === 1 ? '' : 's'} left. It flickered on their panel.`, 2500);
    this.events.push({ t: this.time, type: 'mirror', x: M.x, z: M.z });
  },

  /** Is the camera looking at point p (within `dist` m, dot > `minDot`)? */
  _lookingAt(p, dist, minDot) {
    const eye = this.camera.position;
    const to = new THREE.Vector3(p.x - eye.x, p.y - eye.y, p.z - eye.z);
    const d = to.length();
    if (d > dist) return false;
    const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
    return to.normalize().dot(fwd) > minDot;
  },

  /** What would E do right now? (shown under the crosshair) */
  _promptText() {
    if (this.hidden) return 'E — leave hiding spot';
    if (this.picking) return '';
    if (this.mirroring) {
      const k = Math.min(1, this.mirroring.t / CFG.MIRROR_TIME), n = 10;
      return `FITTING MIRRORS ${'▮'.repeat(Math.round(k * n))}${'▯'.repeat(n - Math.round(k * n))} — keep holding E, don’t move`;
    }
    const beam = this._beamUnderAim();
    if (beam) {
      const how = beam.h === 'high' ? 'HIGH BEAM — crouch to pass under' : 'LOW BEAM — hold X to step over slowly';
      return (this.mirrors || 0) > 0 && !this.heavy ? `${how} · hold E — mirror it (${this.mirrors} left)` : how;
    }
    const rp = this._promptRealism();
    if (rp !== null) return rp;
    const doorId = this._doorUnderCrosshair();
    if (doorId) {
      const door = this.world.doors[doorId];
      if (door.locked && door.reinforced) return 'REINFORCED — can’t pick';
      if (door.locked) return 'E — pick the lock';
      if (door.keycard && !this.hasKey) return 'KEYCARD REQUIRED';
      return '';
    }
    if (this.held) return '';
    if (this.world.keycard.visible && this._lookingAt(this.world.keycard.position, 2.2, 0.8)) return 'E — take keycard';
    for (const id in this.world.loot) {
      const L = this.world.loot[id];
      if ((L.state === 'home' || L.state === 'dropped') && this._lookingAt(L.mesh.position, 2.3, 0.75)) return `E — take ${L.def.name.toLowerCase()}`;
    }
    for (const h of layout.hides) {
      const front = { x: h.x + Math.cos(h.face) * 0.6, z: h.z + Math.sin(h.face) * 0.6 };
      if (Math.hypot(front.x - this.pos.x, front.z - this.pos.z) < 1.3 && this._lookingAt({ x: h.x, y: h.type === 'desk' ? 0.4 : 1.0, z: h.z }, 2, 0.45)) return `E — hide (${h.name.toLowerCase()})`;
    }
    return this._vaultPrompt();
  },

  // ---------------------------------------------------------------------------
  // Hiding
  // ---------------------------------------------------------------------------
  _enterHide(h) {
    if (this.heavy) { this._hint('Not with the gold in your arms.', 2000); return; }
    this.hidden = h;
    this.hideFlash = this.flashOn;
    this.flashOn = false;
    this.crouchToggle = false;
    this._releaseDoor();
    this.preHidePos = this.pos.clone();
    this.pos.set(h.x, 0, h.z);
    this.vel.set(0, 0);
    this.yaw = this.viewYaw = this.lightYaw = yawForFace(h.face);
    this.pitch = this.viewPitch = this.lightPitch = h.type === 'desk' ? 0.05 : -0.05;
    $('hide-overlay').className = h.type;
    audio.thud(0.15, 200, { x: h.x, y: 1, z: h.z });
    this.events.push({ t: this.time, type: 'hide', x: h.x, z: h.z });
    this._hint(h.type === 'desk' ? 'Under the desk. Breathe. (E to leave)' : 'In the locker. Breathe. (E to leave)', 2500);
  },

  _exitHide(silent = false) {
    const h = this.hidden;
    if (!h) return;
    this.hidden = null;
    $('hide-overlay').className = 'hidden';
    const p = { x: h.x + Math.cos(h.face) * 0.75, z: h.z + Math.sin(h.face) * 0.75 };
    resolveCircle(p, CFG.PLAYER_RADIUS, this.world.colliders);
    this.pos.x = p.x; this.pos.z = p.z;
    this.flashOn = this.hideFlash;
    if (!silent) audio.thud(0.15, 200, { x: h.x, y: 1, z: h.z });
  },

  // ---------------------------------------------------------------------------
  // Lockpicking
  // ---------------------------------------------------------------------------
  _startPick(doorId) {
    const door = this.world.doors[doorId];
    this.picking = doorId;
    this.vel.set(0, 0);
    this.lockpick.start(`${door.def.id} ${door.def.name}`, this.has('pick') ? { pins: 2, bonus: 0.08 } : {});
    audio.pick('tick', this._pickPos());
  },
  _pickPos() {
    const d = this.world.doors[this.picking]?.def;
    return d ? { x: d.x, y: 1.0, z: d.z } : { x: this.pos.x, y: 1, z: this.pos.z };
  },
  _cancelPick(msg) {
    this.lockpick.stop();
    this.picking = null;
    if (msg) this._hint(msg, 1500);
  },
  _pickDone() {
    const id = this.picking;
    this.picking = null;
    this.world.setDoorLocked(id, false);
    this._send({ t: MSG.PICK, id });
    this.stats.picks++;
    audio.thud(0.4, 160, this._pickPosFor(id));
    this._hint('LOCK PICKED. They’ll know.', 2500);
    this.events.push({ t: this.time, type: 'pick', x: doorById[id].x, z: doorById[id].z });
  },
  _pickPosFor(id) { const d = doorById[id]; return { x: d.x, y: 1, z: d.z }; },

  // ---------------------------------------------------------------------------
  // Bottles (G)
  // ---------------------------------------------------------------------------
  throwBottle() {
    if (this.hidden || this.picking) return;
    if (this.heavy) { this._hint('Hands full.', 1500); return; }
    if (!this.has('bottles')) { this._hint('No bottles in this loadout.', 1500); return; }
    if (this.bottles <= 0) { this._hint('No bottles left.', 1500); return; }
    this.bottles--;
    this._updateInv();
    const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
    const mesh = new THREE.Group();
    const glass = new THREE.MeshStandardMaterial({ color: 0x2f6b3a, roughness: 0.15, metalness: 0.1, transparent: true, opacity: 0.8 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.18, 8), glass);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.03, 0.09, 8), glass);
    neck.position.y = 0.13; mesh.add(body, neck);
    mesh.position.copy(this.camera.position).addScaledVector(fwd, 0.4).add(new THREE.Vector3(0, -0.1, 0));
    this.scene.add(mesh);
    const vel = fwd.clone().multiplyScalar(10).add(new THREE.Vector3(0, 2.4, 0));
    this.projectiles.push({ mesh, vel, spin: new THREE.Vector3(Math.random() * 12, 0, Math.random() * 12) });
    audio.click(0.15, 700);
  },

  _updateProjectiles(dt) {
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      let hit = null;
      for (let s = 0; s < 4 && !hit; s++) {       // substeps so fast bottles don't tunnel
        const h = dt / 4;
        p.vel.y -= 9.8 * h;
        const prev = p.mesh.position.clone();
        p.mesh.position.addScaledVector(p.vel, h);
        const q = p.mesh.position;
        if (q.y <= 0.04) hit = prev.setY(0.05);
        else if (q.y >= WALL_H - 0.05) { p.vel.y = -Math.abs(p.vel.y) * 0.4; q.y = WALL_H - 0.06; }
        else {
          const t = { x: q.x, z: q.z };
          resolveCircle(t, 0.04, this.world.colliders);
          if (Math.hypot(t.x - q.x, t.z - q.z) > 0.001) hit = prev;
        }
      }
      p.mesh.rotation.x += p.spin.x * dt; p.mesh.rotation.z += p.spin.z * dt;
      if (hit) {
        p.mesh.removeFromParent();
        this.projectiles.splice(i, 1);
        this._smash(hit);
      }
    }
    // Shards
    for (let i = this.shards.length - 1; i >= 0; i--) {
      const s = this.shards[i];
      s.life -= dt;
      s.vel.y -= 9.8 * dt;
      s.mesh.position.addScaledVector(s.vel, dt);
      if (s.mesh.position.y < 0.01) { s.mesh.position.y = 0.01; s.vel.set(0, 0, 0); }
      if (s.life <= 0) { s.mesh.removeFromParent(); this.shards.splice(i, 1); }
    }
  },

  _smash(p) {
    audio.shatter({ x: p.x, y: p.y, z: p.z });
    this._noise(p.x, p.z, 'bottle', 0.2);
    this.events.push({ t: this.time, type: 'noise', x: p.x, z: p.z });
    const mat = new THREE.MeshStandardMaterial({ color: 0x3f8a4a, roughness: 0.1, metalness: 0.2 });
    for (let k = 0; k < 10; k++) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.02 + Math.random() * 0.03, 0.005, 0.02 + Math.random() * 0.03), mat);
      m.position.copy(p);
      this.scene.add(m);
      this.shards.push({ mesh: m, life: 6, vel: new THREE.Vector3((Math.random() - 0.5) * 3, Math.random() * 2, (Math.random() - 0.5) * 3) });
    }
  },

  _updateInv() {
    $('hud-inv').textContent = this._invText ? this._invText() : '';
  },

  // ---------------------------------------------------------------------------
  // Per-frame extras
  // ---------------------------------------------------------------------------
  /**
   * Adaptive music + bodycam hum. Tension: a guard nearby and looking (more if
   * he's hunting/searching), being on a camera, panic. Danger: being chased.
   */
  _updateMusic(dt) {
    const M = audio.music;
    if (!M) return;
    if (this.phase !== 'live' || this.over) { if (this.phase !== 'live') M.update(dt, { tension: 0, danger: 0 }); return; }
    M.start(); audio.startHum();
    let tension = this.panic * 0.55, danger = 0;
    for (const G of this._guardViews()) {
      const d = Math.hypot(G.x - this.pos.x, G.z - this.pos.z);
      if (G.st === 'chase') { danger = Math.max(danger, d < 20 ? 1 : 0.6); continue; }
      const alerted = G.st === 'investigate' || G.st === 'search' || G.st === 'hunt' || G.st === 'dispatched';
      tension = Math.max(tension, clamp(1 - d / 16, 0, 1) * (alerted ? 0.95 : 0.6));
    }
    if (this.inCamView) tension = Math.max(tension, 0.55);
    if (this.alarmTime > 0) tension = Math.max(tension, 0.7);
    M.update(dt, { tension, danger });
    audio.humUpdate(this.panic);
  },

  _updateExtras(dt) {
    this.lockpick.update(dt);
    this._updateMusic(dt);
    if (this.picking) {
      const door = this.world.doors[this.picking];
      const k = this.keys;
      if (k.KeyW || k.KeyA || k.KeyS || k.KeyD) this._cancelPick('Stopped picking.');
      else if (!door.locked) this._cancelPick('The lock opened.');
      else if (Math.hypot(door.def.x - this.pos.x, door.def.z - this.pos.z) > 3) this._cancelPick();
      else if ((this.pickTick -= dt) <= 0) { this.pickTick = 0.35; audio.pick('tick', this._pickPos()); }
    }
    this._updateProjectiles(dt);

    this._updateMirroring(dt);

    // Tripwires: crossing the beam line trips it, unless hidden, the power is
    // out, it's mirrored, or you got past it the right way: under a HIGH beam
    // crouching, over a LOW beam upright and slowly (not sprinting, not
    // crouch-shuffling through it).
    for (const id in this.world.tripwires) {
      if (this.blackout) { this.twSide[id] = undefined; continue; }
      const t = this.world.tripwires[id].def;
      if (t.bypassed) { this.twSide[id] = undefined; continue; }
      const ex = t.x1 - t.x0, ez = t.z1 - t.z0, len2 = ex * ex + ez * ez;
      const side = Math.sign(ex * (this.pos.z - t.z0) - ez * (this.pos.x - t.x0));
      const u = ((this.pos.x - t.x0) * ex + (this.pos.z - t.z0) * ez) / len2;
      const prev = this.twSide[id];
      this.twSide[id] = side;
      if (prev !== undefined && side !== prev && side !== 0 && u > -0.05 && u < 1.05 && !this.hidden) {
        if (this._beamPassed(t)) {
          if (this.mode === 0) this._hint(t.h === 'high' ? 'Under the beam.' : 'Over the beam.', 1000);
        } else if ((this.twCool[id] || 0) < this.time) {
          this.twCool[id] = this.time + 3;
          this._send({ t: MSG.SENSOR, id });
          if (this.mode === 0) this._hint(t.h === 'high' ? 'You walked into a HIGH beam — should have crouched.' : 'You broke a LOW beam — step over it slowly (hold X).', 2000);
        }
      }
    }

    // Wet soles leave footprints (evidence the guards can find)
    if (this.phase === 'live' && !this.over) {
      this.nightT += dt;
      if (this.prints.step(this.pos.x, this.pos.z, this.time, { hidden: !!this.hidden, y: this.pos.y + 1.6 })) {
        this._hint('Wet shoes — you’re leaving footprints.', 2500);
      }
      this.prints.update(this.time);
    }

    // Gas in my room
    if (this.gasRoom && this.gasPhase === 'on') {
      this.gasT = (this.gasT || 0) + dt;
      this.world.setGas(this.gasRoom, Math.min(1, this.gasT / 1.5));
      if (roomAt(this.pos.x, this.pos.z)?.id === this.gasRoom) this.gasTime = Math.max(this.gasTime, 0.6);
    }

    // Guard: (solo AI) + interpolate + footsteps
    this._updateSoloGuard(dt);
    this._updateGuardView(dt);

    // Cameras watching me: glitch on entry
    const inView = this._inCameraView();
    if (inView && !this.inCamView) {
      this.staticFx = Math.max(this.staticFx, 0.6);
      audio.glitch();
      this.stats.spotted++;
    }
    this.inCamView = inView;
    if (inView) this.staticFx = Math.max(this.staticFx, 0.07);

    // Collapse (the host decides in multiplayer; solo decides here)
    if (this.panic >= CFG.COLLAPSE_LEVEL) this.collapse += dt;
    else this.collapse = Math.max(0, this.collapse - dt * 0.5);
    $('collapse-warn').classList.toggle('hidden', this.collapse < 1.5);
    if (!this.net && this.collapse >= CFG.COLLAPSE_TIME) this._soloEnd(false, 'You collapsed in panic.');

    // Timer
    if (this.timeLeft !== null) {
      this.timeLeft -= dt;
      const el = $('hud-timer');
      el.textContent = this.policeComing ? `POLICE ETA ${mmss(this.timeLeft)}` : `CLEANERS 05:00 · ${mmss(this.timeLeft)}`;
      el.classList.toggle('urgent', this.timeLeft < 60);
      if (!this.net && this.timeLeft <= 0) this._soloEnd(false, 'The cleaners arrived at 05:00.');
    }

    // Stats + replay path
    this.stats.peakPanic = Math.max(this.stats.peakPanic, this.panic);
    this.pathTimer -= dt;
    if (this.pathTimer <= 0) {
      this.pathTimer = 0.5;
      this.path.push([+this.pos.x.toFixed(1), +this.pos.z.toFixed(1), +this.time.toFixed(1), (inView ? 1 : 0) | (this.hidden ? 2 : 0)]);
    }

    // Prompt under the crosshair (~5x/sec)
    this._promptT = (this._promptT || 0) - dt;
    if (this._promptT <= 0) { this._promptT = 0.2; $('prompt').textContent = this._promptText(); }

    this.world.setTripwireVisibility(this.mode === 0, !this.blackout);
  },

  _soloEnd(won, reason) {
    if (this.over) return;
    const t0 = this.time0 || 0;
    this.stats.time = Math.round(this.time - t0);
    // The replay clock starts when the round went LIVE (like the host's).
    const path = this.path.map(p => [p[0], p[1], +(p[2] - t0).toFixed(1), p[3]]);
    const events = this.events.map(e => ({ ...e, t: e.t - t0 }));
    this._roundEnd({ winner: won ? 'thief' : 'overseer', reason, stats: this.stats, path, events,
      score: this._soloScore(won), entrances: this.world.openEntrances });
  },

  _doorAngles() {
    const a = {};
    for (const id in this.world.doors) a[id] = this.world.doors[id].angle;
    return a;
  },

  /** Still / crouched in the dark, unseen: panic drains faster. */
  _isCalm() {
    const room = roomAt(this.pos.x, this.pos.z);
    const lit = !this.blackout && room && layout.lights.some(l => l.room === room.id && this.world.lights[l.id].on);
    return !lit && !this.flashOn && (!this.moving || this.crouching) && !this.inCamView;
  },
};
