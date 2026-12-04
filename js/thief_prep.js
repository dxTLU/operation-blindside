// =============================================================================
// thief_prep.js — the Thief's round structure, mixed into the Thief class:
//
//   LOADOUT  pick 2 items + the way in (one of the two open entrances)
//   PREP     45 s: the body waits at the entrance, you drive the scout drone.
//            Spot the KEYCARD and the LOOT ROOM's red reader to mark them.
//            ENTER = ready.
//   LIVE     the heist. Items: bottles, camera jammer (Q), fast lockpick,
//            spare NV battery, soft shoes.
// Also: floor hazards (glass, loose panels), blackout, guard radio sweeps,
// several guards, the mobile sensor. `this` = the Thief instance.
// =============================================================================
import * as THREE from 'three';
import { layout, roomById, entranceById, segmentBlocked } from './world.js';
import { SWITCHES, RADIOS, RADIO_RANGE, RADIO_EVERY } from './realism.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, lerp, requestLock } from './state.js';
import { pickBark, speak } from './barks.js';
import { buildGuardModel, GuardBrain, NavGrid } from './guard.js';
import { Drone, DRONE_EYE } from './drone.js';
import { cleanLoadout, scoreRound } from './rules.js';
import { showLoadout, hideLoadout } from './match.js';

const $ = id => document.getElementById(id);
const mmss = s => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, '0')}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;

/** A floating label that shows through walls (drone intel). */
function makeMarker(text, color) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  g.font = 'bold 30px monospace'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 6; g.strokeStyle = 'rgba(0,0,0,0.8)'; g.strokeText(text, 128, 32);
  g.fillStyle = color; g.fillText(text, 128, 32);
  const tex = new THREE.CanvasTexture(c);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, opacity: 0.85 }));
  s.scale.set(1.2, 0.3, 1); s.renderOrder = 10;
  return s;
}

export const ThiefPrep = {
  _initPrep() {
    this.phase = null;
    this.phaseLeft = 0;
    this.loadout = [];
    this.entrance = 'main';
    this.drone ||= new Drone(this.world);
    this.drone.alive = false;
    this.droneSend = 0;
    this.intel = { key: null, loot: null };
    for (const m of this.markers || []) m.removeFromParent();
    this.markers = [];
    this.prepReady = false;
    this.jams = 0; this.camJam = {};
    this.spareBatt = false;
    this.blackout = false;
    this.msensor = { x: 0, z: 0, on: false };
    this.onPanel = null;
    this.guardsT ||= {};
    for (const gi in this.guardsT) this.guardsT[gi].model.group.visible = false;
    this.guardsT = {};
    this.guardView = null;
    this.soloGuard = null;
    $('hud-intel').textContent = '';
    audio.droneUpdate(null);
  },

  has(id) { return this.loadout.includes(id); },

  // ---------------------------------------------------------------------------
  // Phases
  // ---------------------------------------------------------------------------
  _setPhase(p, left, m = {}) {
    if (p === this.phase) { if (left !== undefined) this.phaseLeft = left; return; }
    const from = this.phase;
    this.phase = p;
    this.phaseLeft = left ?? (p === 'loadout' ? CFG.LOADOUT_TIME : p === 'prep' ? CFG.PREP_TIME : 0);
    if (p === 'loadout') {
      this._placeAtSpawn('main');
      if (document.pointerLockElement) document.exitPointerLock();
      $('lock-overlay').classList.add('hidden');
      const ents = this.world.setup?.entrances || ['main'];
      this.loPanel = showLoadout({
        role: 'thief', entrances: ents,
        initial: { items: this.loadoutPref, entrance: ents.includes(this.entrance) ? this.entrance : ents[0] },
        onConfirm: ({ items, entrance }) => {
          this.loadoutPref = items;
          this.loadout = cleanLoadout('thief', items);
          this.entrance = entrance || 'main';
          this._send({ t: MSG.LOADOUT, items: this.loadout, entrance: this.entrance });
          this._applyLoadout();
          this._placeAtSpawn(this.entrance);
          if (!this.net) this._setPhase('prep');
        },
      });
      this.loPanel.setStatus(this.net ? 'The Overseer is choosing too.' : 'Solo practice: one AI guard patrols. Stay quiet and out of sight.');
    } else if (p === 'prep') {
      hideLoadout();
      if (m.loadout) { this.loadout = cleanLoadout('thief', m.loadout); this._applyLoadout(); }
      if (m.entrance) this.entrance = m.entrance;
      this._placeAtSpawn(this.entrance);
      this.mode = 0; this.staticFx = 1;
      if (!m.droneDead) {
        const s = entranceById[this.entrance].spawn;
        const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
        this.drone.start(s.x + fx * 0.5, s.z + fz * 0.5, this.yaw);
      }
      this._hint('SCOUT DRONE — WASD drive · mouse look · SHIFT boost.\nFind the KEYCARD and the LOOT ROOM (red card reader). Cameras can spot you. ENTER = ready.', 8000);
      this._askLock();
    } else if (p === 'live') {
      hideLoadout();
      if (from === 'loadout') { this._applyLoadout(); this._placeAtSpawn(this.entrance); }
      this.drone.alive = false;
      audio.droneUpdate(null);
      this.staticFx = 1;
      this.time0 = this.time;
      if (!this.net) this._soloGuardStart();
      this._realismLive();
      if (from) this._hint(`GO. In through the ${entranceById[this.entrance].name.toLowerCase()}. Out through any open exit.`, 4000);
      this._askLock();
    }
    this._updateInv();
  },

  /** Capture the mouse if we can; otherwise show CLICK TO RESUME. */
  _askLock() {
    if (document.pointerLockElement !== this.canvas) {
      requestLock(this.canvas);
      $('lock-overlay').classList.toggle('hidden', document.pointerLockElement === this.canvas);
    }
  },

  _placeAtSpawn(id) {
    const s = (entranceById[id] || entranceById.main).spawn;
    this.pos.set(s.x, 0, s.z);
    this.yaw = this.viewYaw = this.lightYaw = s.yaw;
    this.pitch = this.viewPitch = this.lightPitch = 0;
    this.vel.set(0, 0);
  },

  _applyLoadout() {
    this.bottles = this.has('bottles') ? CFG.BOTTLES : 0;
    this.jams = this.has('jammer') ? 2 : 0;
    this.mirrors = this.has('mirror') ? CFG.MIRRORS : 0;
    this.spareBatt = this.has('battery');
  },

  /** ENTER during prep. */
  _prepDone() {
    if (this.phase !== 'prep' || this.prepReady) return;
    this.prepReady = true;
    if (!this.net) { this._setPhase('live'); return; }
    this._send({ t: MSG.PREP_READY });
    this._hint('READY. Waiting for the Overseer (or the prep clock)…', 4000);
  },

  _updatePrep(dt) {
    if (this.phase === 'loadout') {
      this.phaseLeft -= dt;
      if (!this.net) this.loPanel?.setTimer(null);
      else this.loPanel?.setTimer(this.phaseLeft);
      if (this.phaseLeft <= 0 && !this.loPanel?.locked) this.loPanel?.force();
      $('hud-timer').textContent = 'LOADOUT';
      return;
    }
    if (this.phase !== 'prep') {      // no phase yet: waiting for the Overseer's WELCOME / RESTART
      $('hud-timer').textContent = 'WAITING FOR THE OVERSEER…';
      $('hud-timer').classList.remove('urgent');
      return;
    }
    // ---- PREP ----
    this.phaseLeft -= dt;
    if (!this.net && this.phaseLeft <= 0) { this._setPhase('live'); return; }
    const el = $('hud-timer');
    el.textContent = `PREP ${mmss(this.phaseLeft)} · ${this.prepReady ? 'READY' : 'ENTER = READY'}`;
    el.classList.toggle('urgent', this.phaseLeft < 10);
    const D = this.drone;
    if (D.alive) {
      const locked = document.pointerLockElement === this.canvas;
      D.update(dt, locked ? this.keys : {});
      audio.droneUpdate({ x: D.x, y: 0.1, z: D.z }, Math.min(1, D.speed / CFG.DRONE_SPEED));
      this.droneSend -= dt;
      if (this.droneSend <= 0) {
        this.droneSend = 0.1;
        this._send({ t: MSG.DRONE, x: +D.x.toFixed(2), z: +D.z.toFixed(2), yaw: +D.mapYaw.toFixed(2), m: D.moving ? 1 : 0 });
      }
      this._scanIntel();
    }
    this._updateGuardView(dt);
    this.world.setHazardVisibility(true);
    this.world.setTripwireVisibility(true, !this.blackout);
    $('prompt').textContent = '';
  },

  _droneLost(reason = 'DRONE LOST') {
    if (!this.drone.alive) return;
    this.drone.alive = false;
    audio.droneUpdate(null);
    audio.glitch();
    this.staticFx = 1.5;
    this._hint(`${reason}. You’re back at the entrance — ENTER when you’re ready.`, 5000);
  },

  /** Drone camera: mark the keycard and the loot room when you see them. */
  _scanIntel() {
    if (this.time - (this._intelT || -1) < 0.15) return;
    this._intelT = this.time;
    const D = this.drone, eye = new THREE.Vector3(D.x, DRONE_EYE, D.z);
    const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
    const angles = this._doorAngles();
    const seen = (p, range, dot) => {
      const to = new THREE.Vector3(p.x - eye.x, p.y - eye.y, p.z - eye.z);
      const d = to.length();
      return d < range && to.normalize().dot(fwd) > dot && !segmentBlocked(D.x, D.z, p.x, p.z, angles);
    };
    const su = this.world.setup;
    const k = this.world.keycard;
    if (!this.intel.key && k.visible && seen(k.position, 7, 0.75)) {
      this.intel.key = { x: k.position.x, y: k.position.y, z: k.position.z, room: su.keyRoom };
      this._addMarker('KEYCARD', '#3dff7a', k.position.x, k.position.y + 0.5, k.position.z);
      this._hint(`INTEL: KEYCARD — ${roomById[su.keyRoom].name}`, 3500);
      audio.blip?.(1500, 0.05, 0.1);
    }
    if (!this.intel.loot) {
      let hit = null;
      for (const id of su.doors || []) {
        const rp = this.world.readerPos[id];
        if (rp && seen({ x: rp.x, y: 1.3, z: rp.z }, 8, 0.7)) hit = { x: rp.x, z: rp.z };
      }
      for (const id in this.world.loot) {
        const L = this.world.loot[id];
        if (L.state === 'home' && seen(L.mesh.position, 9, 0.7)) hit = { x: L.mesh.position.x, z: L.mesh.position.z };
      }
      if (hit) {
        const r = roomById[su.lootRoom];
        this.intel.loot = { room: su.lootRoom };
        this._addMarker('LOOT', '#ffd34d', (r.x0 + r.x1) / 2, 2.4, (r.z0 + r.z1) / 2);
        this._hint(`INTEL: LOOT ROOM — ${r.name} (doors ${su.doors.join(', ')})`, 3500);
        audio.blip?.(1200, 0.05, 0.1);
      }
    }
    const parts = [];
    if (this.intel.key) parts.push(`KEYCARD: ${roomById[this.intel.key.room].name}`);
    if (this.intel.loot) parts.push(`LOOT: ${roomById[this.intel.loot.room].name}`);
    $('hud-intel').textContent = parts.length ? 'INTEL · ' + parts.join(' · ') : '';
  },

  _addMarker(text, color, x, y, z) {
    const m = makeMarker(text, color);
    m.position.set(x, y, z);
    this.scene.add(m);
    this.markers.push(m);
  },

  /** Drone POV: called from _render when the drone is out. */
  _droneCamera() {
    const D = this.drone;
    this.camera.position.set(D.x, DRONE_EYE + Math.sin(this.time * 30) * 0.002 * Math.min(1, D.speed), D.z);
    this.camera.rotation.set(D.pitch, D.yaw, 0);
    this.camera.updateMatrixWorld();
  },

  // ---------------------------------------------------------------------------
  // Live: items, hazards, guards, blackout
  // ---------------------------------------------------------------------------
  /** Q: jam the camera under the crosshair for JAM_TIME seconds. */
  useJammer() {
    if (this.phase !== 'live' || this.hidden) return;
    if (!this.has('jammer')) return;
    if (this.jams <= 0) { this._hint('Jammer is out of charge.', 1500); return; }
    const eye = this.camera.position;
    const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
    let best = null, bestDot = 0.97;
    for (const c of layout.cameras) {
      const to = new THREE.Vector3(c.x - eye.x, c.y - eye.y, c.z - eye.z);
      const d = to.length();
      if (d > 20) continue;
      const dot = to.normalize().dot(fwd);
      if (dot > bestDot && !segmentBlocked(this.pos.x, this.pos.z, c.x, c.z, this._doorAngles())) { best = c; bestDot = dot; }
    }
    if (!best) { this._hint('Aim the jammer at a camera (Q).', 1500); return; }
    this.jams--;
    this.camJam[best.id] = this.time + CFG.JAM_TIME;
    this._send({ t: MSG.JAM, id: best.id });
    audio.glitch();
    this._hint(`${best.name.split('//')[0].trim()} JAMMED — ${CFG.JAM_TIME} s of NO SIGNAL.`, 2500);
    this._updateInv();
    this.events.push({ t: this.time, type: 'jam', x: best.x, z: best.z });
  },

  _camJammed(id) { return (this.camJam[id] || 0) > this.time; },

  /** A footstep landed: glass crunches, loose panels clank. */
  _hazardStep() {
    const su = this.world.setup || {};
    const soft = this.crouching || this.has('shoes');
    for (const d of layout.debris) {
      if (!su.debris?.includes(d.id) || Math.hypot(this.pos.x - d.x, this.pos.z - d.z) > d.r) continue;
      audio.crunch({ x: this.pos.x, y: 0.05, z: this.pos.z }, soft);
      this._noise(this.pos.x, this.pos.z, 'glass', 1.0, !soft);
      if (!this.hintsShown.glass) { this.hintsShown.glass = true; this._hint('Broken glass! It glints in night vision. Crouch or go round.', 3500); }
      if (!soft) this.panic = Math.min(1, this.panic + 0.03);
      break;
    }
  },

  _updateHazards() {
    const su = this.world.setup || {};
    let on = null;
    for (const p of layout.panels) {
      if (su.panels?.includes(p.id) && Math.abs(this.pos.x - p.x) < 0.5 && Math.abs(this.pos.z - p.z) < 0.5) on = p.id;
    }
    if (on && on !== this.onPanel && !this.hidden) {
      const p = layout.panels.find(x => x.id === on);
      audio.clank({ x: p.x, y: 0.05, z: p.z });
      this._noise(p.x, p.z, 'panel', 0.8);
      this.panic = Math.min(1, this.panic + 0.06);
      this.kick += 0.02;
      if (!this.hintsShown.panel) { this.hintsShown.panel = true; this._hint('CLANK — a loose floor panel. Everyone heard that.', 3000); }
    }
    this.onPanel = on;
    this.world.setHazardVisibility(this.mode === 0);
  },

  _setBlackout(on, lights) {
    this.blackout = on;
    this.world.setBlackout(on);
    audio.powerDown(on);
    if (on) {
      this.panic = Math.min(1, this.panic + 0.15);
      this.staticFx = Math.max(this.staticFx, 0.5);
      this._hint('POWER CUT — every light and camera is dead. Not for long.', 3000);
    } else if (lights) for (const id in lights) this.world.setLight(id, lights[id]);
  },

  /** Every guard the host reports (snapshot keyed by gi). */
  _guardSnap(m) {
    const gi = m.gi || 0;
    let G = this.guardsT[gi];
    if (!G) {
      const model = buildGuardModel({ light: true });
      this.scene.add(model.group);
      G = this.guardsT[gi] = { model, snaps: [], view: null, step: 0, lastStep: 0 };
    }
    G.snaps.push({ ...m, t: performance.now() });
    if (G.snaps.length > 20) G.snaps.shift();
    G.model.group.visible = m.on !== 0;
  },

  /** Solo practice: an AI guard patrols the building (online, the Overseer runs it). */
  _soloGuardStart() {
    this.nav ||= new NavGrid(this.world.colliders);
    const caught = why => { if (!this.over) this._soloEnd(false, why); };
    const g = this.soloGuard = new GuardBrain(this.nav, {
      onDoor: id => {
        const door = this.world.doors[id];
        if (door && door.angle < 60) { this.world.setDoorAngle(id, 95); this.doorDirty.add(id); }
      },
      onNotice: gg => { const l = pickBark('challenge'); if (l) speak(l, { who: 'GUARD', volume: 0.8 }); },
      onSpotted: () => { this.stats.spotted++; this._hint('SPOTTED — RUN OR HIDE!', 2500); },
      onFixDone: (gg, f) => {
        if (f.type === 'light') { this.world.setLight(f.id, true); delete this.lightTamperSolo[f.id]; }
        else this._setRadioLocal(f.id, false);
      },
      onCaught: () => caught('The guard caught you.'),
      onCheckHide: id => {
        if (this.hidden && this.hidden.id === id && !this.over) { caught('A guard sweeping the room opened your hiding spot.'); return true; }
        return false;
      },
    }, { id: 0, start: 'sec', name: 'GUARD' });
    this._soloGuardSend = 0;
    this._soloHear = 0;
    this._soloRadioT = RADIO_EVERY;
    this.lightTamperSolo = {};
  },

  _updateSoloGuard(dt) {
    const g = this.soloGuard;
    if (!g || this.net || this.over) return;
    const T = { x: this.pos.x, z: this.pos.z, y: this.eye, fl: this.flashOn, hidden: !!this.hidden,
      moving: this.moving, sprinting: this.sprinting };
    this._soloHear -= dt;
    if (this._soloHear <= 0) {
      this._soloHear = 0.5;
      const soft = this.has('shoes') ? 0.55 : 1;
      if (T.sprinting && T.moving) g.hear(T.x, T.z, 9 * soft);
      else if (T.moving && T.y > 1.3) g.hear(T.x, T.z, 3.2 * soft);
    }
    // Desk radios playing carry to the guard; lights I switched off get noticed.
    this._soloRadioT -= dt;
    if (this._soloRadioT <= 0) {
      this._soloRadioT = RADIO_EVERY;
      for (const r of RADIOS) if (this.radioOn?.[r.id]) g.hear(r.x, r.z, RADIO_RANGE);
    }
    const obs = {
      now: this.time, doorGuardT: {}, loot: [], prints: [],
      tampered: Object.keys(this.lightTamperSolo || {}).filter(id => this.world.lights[id] && !this.world.lights[id].on).map(id => {
        const l = layout.lights.find(x => x.id === id), sw = SWITCHES.find(s => s && s.light === id);
        return l && sw ? { light: id, room: l.room, sw } : null;
      }).filter(Boolean),
      radios: RADIOS.filter(r => this.radioOn?.[r.id]),
    };
    g.update(dt, T, {
      obs,
      doorAngles: this._doorAngles(),
      litRoom: id => !this.blackout && layout.lights.some(l => l.room === id && this.world.lights[l.id]?.on),
    });
    this._soloGuardSend -= dt;
    if (this._soloGuardSend <= 0) { this._soloGuardSend = 0.1; this._guardSnap(g.snapshot()); }
  },

  _updateGuardView(dt) {
    let closest = null, best = Infinity;
    for (const gi in this.guardsT) {
      const G = this.guardsT[gi], s = G.snaps;
      if (!s.length || !G.model.group.visible) { G.view = null; continue; }
      const rt = performance.now() - 100;
      let i = s.length - 1;
      while (i > 0 && s[i - 1].t > rt) i--;
      const a = s[Math.max(0, i - 1)], b = s[i];
      const k = clamp((rt - a.t) / Math.max(1, b.t - a.t), 0, 1);
      let dy = b.yaw - a.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      const V = G.view = { x: lerp(a.x, b.x, k), z: lerp(a.z, b.z, k), yaw: a.yaw + dy * k, st: b.st, m: b.m };
      if (V.m) G.step += dt * (V.st === 'chase' ? 3.2 : V.st === 'dispatched' || V.st === 'hunt' ? 2.4 : 1.7);
      G.model.setPose(V.x, V.z, V.yaw, G.step, !!V.m, V.st);
      if (V.m && Math.floor(G.step) !== G.lastStep) {
        G.lastStep = Math.floor(G.step);
        const fl = (layout.rooms.find(r => V.x >= r.x0 && V.x <= r.x1 && V.z >= r.z0 && V.z <= r.z1))?.floor || 'concrete';
        audio.footstep({ surface: fl, sprint: V.st === 'chase', pos: { x: V.x, y: 0.1, z: V.z }, vol: 1.6 });
      }
      const d = Math.hypot(V.x - this.pos.x, V.z - this.pos.z);
      if (d < best) { best = d; closest = V; }
    }
    this.guardView = closest;
  },

  _guardViews() { return Object.values(this.guardsT).map(G => G.view).filter(Boolean); },

  /** Extra panic from the guards: seeing one, and much more when one is chasing. */
  _guardFear() {
    let f = 0;
    for (const G of this._guardViews()) {
      const d = Math.hypot(G.x - this.pos.x, G.z - this.pos.z);
      if (this.hidden) { if (d < 4) f = Math.max(f, 0.1); continue; }
      if (G.st === 'chase') { f = Math.max(f, 0.35); continue; }
      if (d > 12 || segmentBlocked(this.pos.x, this.pos.z, G.x, G.z, this._doorAngles())) continue;
      f = Math.max(f, d < 6 ? 0.18 : 0.1);
    }
    return f;
  },

  /** Guard radio: "sweeping the server room". */
  _onSweep(m) {
    audio.radio({ x: m.x, y: 1.6, z: m.z });
    if (Math.hypot(m.x - this.pos.x, m.z - this.pos.z) < 22) {
      this._hint(`GUARD RADIO: “Sweeping the ${roomById[m.room].name.toLowerCase()}… checking the lockers.”`, 3500);
    }
  },

  _onMSensor(m) {
    this.msensor = { x: m.x, z: m.z, on: !!m.on };
    this.world.setSensor('S5', m.x, m.z, !!m.on);
  },

  /** Sensors as they are right now (the mobile one moves; nothing works in a blackout). */
  _liveSensors() {
    if (this.blackout) return [];
    return layout.sensors.filter(s => !s.mobile || this.msensor.on)
      .map(s => s.mobile ? { ...s, x: this.msensor.x, z: this.msensor.z } : s);
  },

  /** Solo score (multiplayer scores come from the host). */
  _soloScore(won) {
    return won ? scoreRound('thief', { spotted: this.stats.spotted, item: this.extractItem, timeLeft: this.timeLeft }) : null;
  },

  _invText() {
    const parts = [];
    if (this.hasKey) parts.push('▣ KEYCARD');
    if (this.has('bottles')) parts.push(`BOTTLES ×${this.bottles} [G]`);
    if (this.has('jammer')) parts.push(`JAMMER ×${this.jams} [Q]`);
    if (this.has('pick')) parts.push('FAST PICK');
    if (this.has('battery')) parts.push(this.spareBatt ? 'SPARE BATT' : 'SPARE BATT (USED)');
    if (this.has('shoes')) parts.push('SOFT SHOES');
    if (this.has('mirror')) parts.push(`MIRRORS ×${this.mirrors} [hold E]`);
    return parts.join('  ·  ');
  },
};
