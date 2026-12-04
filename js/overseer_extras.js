// =============================================================================
// overseer_extras.js — the round structure and the "oh no" systems, mixed
// into the Overseer (Object.assign(Overseer.prototype, OverseerExtras)):
//
//   phases      LOADOUT (both pick 2 items) → PREP (45 s) → LIVE → over
//   prep        free tripwires, one reinforced door, camera angles, guard
//               ROAM / HOLD a room, the mobile sensor. The Thief's scout
//               drone is out: cameras can spot it and a click destroys it.
//   live        guard sweeps every ~60 s (or early, for power), BLACKOUT once,
//               SILENT ALARM when the gold is lifted, BACKUP GUARD, jammed
//               cameras (Thief item), floor hazards heard on the intercept.
//   scoring     style bonuses (rules.js) sent with the END message.
// Everything here uses `this` = the Overseer instance (host).
// =============================================================================
import * as THREE from 'three';
import { layout, roomAt, roomById, doorById, canReinforce, losBlocked, entranceById, sensorById } from './world.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, toast } from './state.js';
import { GuardBrain, buildGuardModel, SWEEP_ROOMS } from './guard.js';
import { cleanLoadout, scoreRound, DEFAULT_LOADOUT, OVERSEER_ITEMS } from './rules.js';
import { showLoadout, hideLoadout } from './match.js';
import { pickBark, speak } from './barks.js';
import { ROUTINES } from './guard.js';
import { playerFor } from './match.js';

const mmss = s => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, '0')}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
const rnd = (a, b) => a + Math.random() * (b - a);

export const OverseerExtras = {
  // ---------------------------------------------------------------------------
  // Guards
  // ---------------------------------------------------------------------------
  _makeGuard(i) {
    const g = new GuardBrain(this.nav, {
      onDoor: id => { this.doorGuardT[id] = this.time; this._guardOpensDoor(id); },
      onSpotted: gg => this._radio(1.2, () => this._spotted(gg.name)),   // radio lag
      onClear: (gg, kind, room) => this._guardClear(gg, kind, room),
      onCaught: gg => { if (this.over) return; this._guardBark(gg, 'caught'); this._endRound('overseer', 'The guard caught the thief.', 'guard', gg); },
      onCheckHide: (hideId, gg) => {
        const V = this.view;
        if (V && V.hidden === hideId && !this.over) {
          this._guardBark(gg, 'caught');
          this._endRound('overseer', 'A guard sweeping the room opened their hiding spot.', 'guard', gg);
          return true;
        }
        return false;
      },
      onNotice: gg => { if (this.live) this._guardBark(gg, 'challenge'); },
      onFixStart: (gg, f) => { if (this.live) this._guardBark(gg, f.type === 'light' ? 'lightsoff' : 'radioon'); },
      onFixDone: (gg, f) => {
        if (!this.live) return;
        if (f.type === 'light') {
          this.setLight(f.id, true, { free: true, quiet: true });
          delete this.lightTamper[f.id];
          this.log(`${gg.name} switched the ${roomById[f.room].name.toLowerCase()} lights back on.`);
        } else {
          this._setRadio(f.id, false, 'guard');
          this.log(`${gg.name} switched off the radio in the ${roomById[f.room].name.toLowerCase()}.`);
        }
      },
      onGiveUp: gg => { if (this.live) this._guardBark(gg, 'giveup'); },
      onGone: gg => { this.log(`${gg.name} has left the building.`); },
      onReport: (gg, r) => { if (this.live) this._guardReport(gg, r); },
      onRoutine: (gg, kind) => {
        if (!this.live) return;
        this.log(`${gg.name}: ${{ coffee: 'off for a coffee in the security office', toilet: 'popping to the toilet (locker room)', phone: 'taking a phone call' }[kind]}.`);
        this._guardBark(gg, kind);
      },
      onRoutineEnd: (gg, kind) => { if (this.live) this.log(`${gg.name}: back on patrol (${ROUTINES[kind].label.toLowerCase()} over).`); },
      log: t => this.log(t),
    }, { id: i, start: i ? 'sec' : 'sec', name: i ? 'BACKUP GUARD' : 'GUARD' });
    if (i) g.noBreaks = true;
    const model = buildGuardModel({ light: true });
    this.scene.add(model.group);
    g.model = model;
    if (i) { g.reset('sec'); g.active = false; model.group.visible = false; }
    return g;
  },

  /** A guard says something: the host speaks it on the radio and sends it to the Thief. */
  _guardBark(g, event, vars = {}) {
    if (!this.live && event !== 'caught') return;
    const urgent = event === 'chase' || event === 'challenge' || event === 'caught' || event.startsWith('report') || ['sorry', 'shiftout', 'shiftin', 'truck'].includes(event);
    if (!urgent && this.time - (g.lastBark ?? -99) < 5) return;
    const line = pickBark(event, vars);
    if (!line) return;
    g.lastBark = this.time;
    this.send({ t: MSG.BARK, gi: g.id, line, x: +g.x.toFixed(1), z: +g.z.toFixed(1), ev: event });
    speak(line, { who: g.name, radio: true, volume: 0.5 });
    this.log(`${g.name}: “${line}”`);
  },

  /** Watch each guard's behaviour and give it a voice when it changes. */
  _guardChatter(dt) {
    for (const g of this.guards) {
      if (!g.active) { g._st = null; continue; }
      const prev = g._st, next = g.state;
      if (prev !== next) {
        g._st = next;
        if (prev == null) continue;
        if (next === 'chase') this._guardBark(g, 'chase');
        else if (next === 'investigate') this._guardBark(g, prev === 'chase' ? 'lost' : 'investigate');
        else if (next === 'search' && (prev === 'dispatched' || prev === 'hunt')) this._guardBark(g, 'search');
        else if (next === 'hunt') this._guardBark(g, 'hunt');
      }
      // Now and then, a bored remark on patrol (so you can hear where they are).
      g.idleBarkT = (g.idleBarkT ?? 30 + Math.random() * 30) - dt;
      if (g.idleBarkT <= 0) {
        g.idleBarkT = 45 + Math.random() * 40;
        if (next === 'patrol') this._guardBark(g, 'idle');
      }
    }
  },

  /** Every guard that is on the map right now. */
  _activeGuards() { return this.guards.filter(g => g.active); },

  // ---------------------------------------------------------------------------
  // Per-round extra state
  // ---------------------------------------------------------------------------
  _initExtras() {
    this.phase = 'loadout';
    this.phaseLeft = CFG.LOADOUT_TIME;
    this.loadout = { overseer: null, thief: null };
    this.thiefEntrance = null;
    this.thiefPrepReady = false;
    this.overseerPrepReady = false;
    this.prepTrips = 0;
    this.reinforced = null;
    this.blackoutUsed = false; this.blackoutT = 0;
    this.sweepT = rnd(CFG.SWEEP_EVERY - 10, CFG.SWEEP_EVERY + 10);
    this.responded = false;
    this.silentDone = false;
    this.backupUsed = false; this.backupT = 0;
    this.msensor = { x: sensorById.S5.x, z: sensorById.S5.z, on: false };
    this.camJam = {};
    this.drone = null;              // { x, z, yaw, m, seen, dead, snaps }
    this.extractItem = null;
    this.lastClick = null;
    this.sensorHit = {};
    for (const g of this.guards.slice(1)) { g.active = false; g.model.group.visible = false; }
    this.guards[0].holdRoom = null;
  },

  _thiefPlayer() { return playerFor(this.match, 'thief'); },
  _hasItem(id) { return (this.loadout.overseer || []).includes(id); },
  _thiefHas(id) { return (this.loadout.thief || []).includes(id); },
  get _tripMax() { return CFG.TRIPWIRES_MAX + (this._hasItem('tripwire') ? 1 : 0); },
  get _prepTripMax() { return CFG.PREP_TRIPWIRES + (this._hasItem('tripwire') ? 1 : 0); },
  get live() { return this.phase === 'live' && !this.over; },

  // ---------------------------------------------------------------------------
  // Phases
  // ---------------------------------------------------------------------------
  /** Show the Overseer's loadout picker (start of every round). */
  _openLoadout() {
    this.loPanel = showLoadout({
      role: 'overseer',
      onConfirm: ({ items }) => {
        this.loadout.overseer = cleanLoadout('overseer', items);
        this.log(`LOADOUT: ${this.loadout.overseer.map(id => OVERSEER_ITEMS.find(i => i.id === id).name).join(' + ')}`);
        this._checkLoadouts();
      },
    });
    this.loPanel.setStatus('Waiting for the Thief to connect…');
  },

  _checkLoadouts() {
    if (this.phase !== 'loadout') return;
    const o = !!this.loadout.overseer, t = !!this.loadout.thief;
    this.loPanel?.setStatus(o && !t ? 'Locked in. Waiting for the Thief…' : !o && t ? 'The Thief is ready.' : this.connected ? 'The Thief is choosing…' : 'Waiting for the Thief to connect…');
    if (o && t) this._enterPhase('prep');
  },

  _enterPhase(p) {
    this.phase = p;
    if (p === 'prep') {
      hideLoadout();
      this.phaseLeft = CFG.PREP_TIME;
      this.thiefPrepReady = false;
      this.drone = null;
      if (this._hasItem('sensor')) {
        this.msensor.on = true;
        this.world.setSensor('S5', this.msensor.x, this.msensor.z, true);
        this.send({ t: MSG.MSENSOR, ...this.msensor });
      }
      this.log(`PREP — ${CFG.PREP_TIME} s. Place ${this._prepTripMax} free tripwires, REINFORCE one door, aim cameras, set the guard to ROAM or HOLD.`, 'warn');
      this.log(`Their scout drone is out. A camera that sees it lets you click it on the map to destroy it.`);
      this.log(`Entrances open tonight: ${this.setup.entrances.map(id => entranceById[id].name).join(' + ')}.`);
    } else if (p === 'live') {
      this.phaseLeft = 0;
      this.placing = false;
      this.time = 0; this.pings = []; this.lastNoiseT = -99; this.lastSpot = -99;
      if (this.drone && !this.drone.dead) this.drone.dead = true;
      this.log(`ROUND START. Intruder inside the perimeter. Security ETA ${mmss(this.timeLeft)}`, 'warn');
      audio.blip(500, 0.08, 0.3);
    }
    this.send({ t: MSG.PHASE, phase: p, left: Math.round(this.phaseLeft), loadout: this.loadout.thief, entrance: this.thiefEntrance });
    this.select(this.selected);
  },

  _updatePhase(dt) {
    if (this.over) return;
    if (this.phase === 'loadout') {
      if (!this.connected) return;      // the clock waits for the Thief
      this.phaseLeft -= dt;
      this.loPanel?.setTimer(this.phaseLeft);
      if (this.phaseLeft <= 0 && !this.loadout.overseer) this.loPanel?.force();
      // The Thief's own clock locks in their picks at 0 too: give that message
      // a moment to arrive before falling back to the default kit.
      if (this.phaseLeft <= -2) {
        if (!this.loadout.thief) {     // the Thief never answered: defaults
          this.loadout.thief = DEFAULT_LOADOUT.thief.slice();
          this.thiefEntrance = 'main';
        }
        this._checkLoadouts();
      }
    } else if (this.phase === 'prep') {
      this.phaseLeft -= dt;
      if (this.phaseLeft <= 0) this._enterPhase('live');
    }
  },

  /** Overseer: done planning. */
  _prepReady() {
    if (this.phase !== 'prep') return;
    if (this.thiefPrepReady) { this._enterPhase('live'); return; }
    this.overseerPrepReady = !this.overseerPrepReady;
    if (this.overseerPrepReady) {
      this.phaseLeft = Math.min(this.phaseLeft, 10);
      this.log('Ready. The round starts in 10 s (or as soon as the Thief is ready).');
    }
  },

  // ---------------------------------------------------------------------------
  // Prep actions
  // ---------------------------------------------------------------------------
  reinforce(id, on = true) {
    if (this.phase !== 'prep') return;
    if (on) {
      if (this.reinforced || !canReinforce(id)) return;
      this.reinforced = id;
      this.locks[id] = true;
      this.world.setDoorLocked(id, true);
      this.world.setDoorReinforced(id, true);
      this.send({ t: MSG.LOCK, id, locked: true, reinforced: true });
      this.log(`Door ${id} REINFORCED — locked, can’t be picked.`);
      audio.blip(180, 0.08, 0.2);
    } else if (this.reinforced === id) {
      this.reinforced = null;
      this.locks[id] = false;
      this.world.setDoorLocked(id, false);
      this.world.setDoorReinforced(id, false);
      this.send({ t: MSG.LOCK, id, locked: false, reinforced: false });
    }
  },

  setHold(room) {
    const G = this.guards[0];
    G.holdRoom = room;
    this.log(room ? `GUARD will HOLD the ${roomById[room].name}.` : 'GUARD will ROAM the building.');
    if (room && G.state === 'patrol') G.dispatch(room);
  },

  moveSensor(x, z) {
    if (!this._hasItem('sensor')) return;
    const room = roomAt(x, z);
    if (!room || room.crawl) { toast('Put the sensor inside a room or corridor.', 1500); return; }
    if (this.phase === 'live' && !this.spend(CFG.COST.sensorMove)) return;
    if (this.phase === 'loadout') return;
    Object.assign(this.msensor, { x: +x.toFixed(2), z: +z.toFixed(2), on: true });
    this.world.setSensor('S5', this.msensor.x, this.msensor.z, true);
    this.send({ t: MSG.MSENSOR, ...this.msensor });
    this.log(`MOBILE SENSOR moved to the ${room.name}.`);
    audio.blip(1000, 0.05, 0.08);
  },

  // ---------------------------------------------------------------------------
  // Live "oh no" actions
  // ---------------------------------------------------------------------------
  sweepNow(room) {
    if (!this.live || !this.spend(CFG.COST.sweep)) return;
    this._startSweep(room, true);
  },

  _startSweep(room, forced = false) {
    const G = this.guards[0];
    if (!G.active || G.state === 'chase') return false;
    room ||= SWEEP_ROOMS[(Math.random() * SWEEP_ROOMS.length) | 0];
    G.sweep(room);
    this.sweepT = rnd(CFG.SWEEP_EVERY - 10, CFG.SWEEP_EVERY + 10);
    this.sweepRoom = room;
    this.log(`${G.name}: ${forced ? 'ordered to sweep' : 'routine sweep of'} the ${roomById[room].name} — hiding spots included.`, 'warn');
    this.send({ t: MSG.SWEEP, room, x: +G.x.toFixed(1), z: +G.z.toFixed(1) });
    G.lastBark = -99;
    this._guardBark(G, 'sweep', { room: roomById[room].name.toLowerCase() });
    this.events.push({ t: this.time, type: 'sweep', x: G.x, z: G.z });
    return true;
  },

  blackout() {
    if (!this.live || this.blackoutUsed || !this.spend(CFG.COST.blackout)) return;
    this.blackoutUsed = true;
    this.blackoutT = CFG.BLACKOUT_TIME;
    this._signal('mains power lost (tamper)', 0.25, { fromOverseer: true });
    this.world.setBlackout(true);
    this.send({ t: MSG.BLACKOUT, on: true });
    this.log(`BLACKOUT — all power cut for ${CFG.BLACKOUT_TIME} s. Your cameras are blind; the alarm panel and its sensors run on battery.`, 'warn');
    audio.powerDown(true);
    if (this.thief) this.events.push({ t: this.time, type: 'blackout', x: this.thief.x, z: this.thief.z });
  },

  _endBlackout() {
    this.blackoutT = 0;
    this.world.setBlackout(false);
    this.send({ t: MSG.BLACKOUT, on: false, lights: { ...this.lights } });
    this.log('Power restored.');
    audio.powerDown(false);
  },

  callBackup() {
    if (!this.live || this.backupUsed || !this._hasItem('backup') || !this.spend(CFG.COST.backup)) return;
    this.backupUsed = true;
    const B = this.guards[1];
    B.reset('sec');
    B.active = true;
    B.model.group.visible = true;
    this.backupT = CFG.BACKUP_TIME;
    const L = this.lastSeen && this.time - this.lastSeen.t < 20 ? this.lastSeen : null;
    if (L) B.hunt(L.x, L.z); else B.dispatch(this.selected?.type === 'room' ? this.selected.id : 'corrE');
    this.log(`BACKUP GUARD on site for ${CFG.BACKUP_TIME} s.`, 'warn');
    this._guardBark(B, 'backup');
    audio.blip(700, 0.06, 0.2);
  },

  /** Thief picked up the gold: the vault reports it silently. */
  _silentAlarm() {
    if (this.responded || this.silentDone) return;
    this.silentDone = true;
    this.log(`SILENT ALARM — GOLD LIFTED in the ${roomById[this.setup.lootRoom].name}. The monitoring centre has it.`, 'warn');
    this._signal('vault plinth: gold lifted (silent alarm)', 1);
    audio.klaxon();
    this.banner = 3;
  },

  _securityResponds() {
    this.responded = true;
    this.warned60 = this.timeLeft <= 60;
    this.send({ t: MSG.TIMER, left: Math.round(this.timeLeft), warn: true, response: true });
    this.log(`POLICE ON THE WAY — on site in ${mmss(this.timeLeft)}. Every guard is hunting.`, 'warn');
    const L = this.lastSeen || (this.thief && { x: this.thief.x, z: this.thief.z });
    for (const g of this._activeGuards()) if (L && g.state !== 'chase') g.hunt(L.x, L.z);
  },

  // ---------------------------------------------------------------------------
  // Messages from the Thief (new types). Returns true if handled.
  // ---------------------------------------------------------------------------
  _handleExtra(m) {
    switch (m.t) {
      case MSG.LOADOUT: {
        if (this.phase !== 'loadout') return true;
        this.loadout.thief = cleanLoadout('thief', m.items);
        this.thiefEntrance = this.setup.entrances.includes(m.entrance) ? m.entrance : 'main';
        this.log('The Thief has chosen their kit.');
        this._checkLoadouts();
        return true;
      }
      case MSG.PREP_READY:
        if (this.phase !== 'prep') return true;
        this.thiefPrepReady = true;
        this.log('The Thief is ready to go in.');
        if (this.overseerPrepReady) this._enterPhase('live');
        else this.phaseLeft = Math.min(this.phaseLeft, 15);
        return true;
      case MSG.DRONE: {
        if (this.phase !== 'prep') return true;
        if (m.dead) { if (this.drone) this.drone.dead = true; return true; }
        const D = this.drone ||= { x: m.x, z: m.z, yaw: m.yaw, m: 0, seen: false, dead: false, snaps: [] };
        if (D.dead) return true;
        Object.assign(D, { x: m.x, z: m.z, yaw: m.yaw, m: m.m });
        return true;
      }
      case MSG.JAM: {
        const c = layout.cameras.find(x => x.id === m.id);
        if (!c) return true;
        this.camJam[m.id] = CFG.JAM_TIME;
        this.log(`${c.name}: NO SIGNAL — interference`, 'warn');
        this.events.push({ t: this.time, type: 'jam', x: c.x, z: c.z });
        return true;
      }
    }
    return false;
  },

  // ---------------------------------------------------------------------------
  // Per-frame extras (host)
  // ---------------------------------------------------------------------------
  _updateExtras(dt) {
    this._updatePhase(dt);
    for (const id in this.camJam) { this.camJam[id] -= dt; if (this.camJam[id] <= 0) { delete this.camJam[id]; this.log(`CAM ${id} signal restored.`); } }
    if (this.blackoutT > 0) { this.blackoutT -= dt; if (this.blackoutT <= 0) this._endBlackout(); }

    if (this.live) {
      // Routine sweeps
      this.sweepT -= dt;
      if (this.sweepT <= 0 && !this._startSweep(null)) this.sweepT = 8;
      // Silent alarm countdown
      // Backup guard leaves after its time
      if (this.backupT > 0) {
        this.backupT -= dt;
        if (this.backupT <= 0) { this.guards[1].leave(); this.log('BACKUP GUARD is heading out.'); }
      }
    }
    // Hidden models for guards that left
    for (const g of this.guards) g.model.group.visible = g.active;

    // Scout drone (prep): cameras / guards can see it; it's noisy
    const D = this.drone;
    this.droneProxy.visible = !!(D && !D.dead && this.phase === 'prep');
    if (D && !D.dead && this.phase === 'prep') {
      this.droneProxy.position.set(D.x, 0.12, D.z);
      this.droneProxy.rotation.y = -D.yaw - Math.PI / 2;
      const was = D.seen;
      D.seen = this._droneSeen(D);
      if (D.seen && !was) {
        this.log(`DRONE SPOTTED by ${D.seenBy}. Click it on the map to destroy it.`, 'warn');
        audio.blip(1500, 0.06, 0.15);
      }
      // A buzzing drone near a guard: it goes to look
      this._droneHear = (this._droneHear || 0) - dt;
      if (D.m && this._droneHear <= 0) {
        this._droneHear = 1;
        for (const g of this._activeGuards()) g.hear(D.x, D.z, 4.5);
        for (const s of layout.sensors) {
          if (s.kind !== 'sound' || (this.sensorHit[s.id] || 0) > this.time) continue;
          if (Math.hypot(D.x - s.x, D.z - s.z) < s.r) {
            this.sensorHit[s.id] = this.time + 4;
            this.pings.push({ x: s.x, z: s.z, t: this.time, label: 'BUZZING', color: '#ffb84d' });
            this.log(`${s.name.replace(':', ' tripped:')} — a motor whine`, 'warn');
          }
        }
      }
    }
  },

  /** Camera / guard line of sight to the drone (it sits on the floor, LED on). */
  _droneSeen(D) {
    if (this.blackoutT > 0) return false;
    const room = roomAt(D.x, D.z);
    const lit = room && layout.lights.some(l => l.room === room.id && this.lights[l.id]);
    for (const c of layout.cameras) {
      if (!this.camOn[c.id] || this.camJam[c.id]) continue;
      const dx = D.x - c.x, dz = D.z - c.z, d = Math.hypot(dx, dz);
      if (d > c.range) continue;
      let diff = Math.atan2(dz, dx) - this.camYaw[c.id];
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      if (Math.abs(diff) > THREE.MathUtils.degToRad(c.fov / 2)) continue;
      if (losBlocked(c.x, c.z, D.x, D.z, this.doorAngle, true)) continue;
      if (lit || d < 5 || (c.nv && d < (c.nvRange || 6) * 1.6)) { D.seenBy = c.id; return true; }
    }
    for (const g of this._activeGuards()) {
      if (g.seesPoint(D.x, D.z, lit ? 10 : 5, this.doorAngle)) { D.seenBy = g.name; return true; }
    }
    return false;
  },

  killDrone() {
    const D = this.drone;
    if (!D || D.dead || !D.seen) return;
    D.dead = true;
    this.send({ t: MSG.DRONE, dead: true });
    this.log('DRONE DESTROYED. They’re going in blind.', 'warn');
    this.pings.push({ x: D.x, z: D.z, t: this.time, label: 'DRONE DOWN', color: '#ff5a5a' });
    audio.blip(200, 0.08, 0.3);
  },

  // ---------------------------------------------------------------------------
  // Scoring
  // ---------------------------------------------------------------------------
  _score(winner, cause) {
    return scoreRound(winner, {
      spotted: this.stats.spotted, item: this.extractItem, timeLeft: this.timeLeft,
      powerLeft: this.power, cause, identified: this.identified, evidence: this.stats.evidence,
    });
  },

  // ---------------------------------------------------------------------------
  // Blueprint additions
  // ---------------------------------------------------------------------------
  _drawExtrasUnder(g, X, Z, s) {
    // Furniture (faint): what blocks the cameras' and guards' view
    g.fillStyle = 'rgba(95,225,255,0.10)'; g.strokeStyle = 'rgba(95,225,255,0.22)'; g.lineWidth = 1;
    for (const p of layout.props) {
      g.fillRect(X(p.x - p.w / 2), Z(p.z - p.d / 2), p.w * s, p.d * s);
      if (p.h >= 1.6) g.strokeRect(X(p.x - p.w / 2), Z(p.z - p.d / 2), p.w * s, p.d * s);
    }
    // Floor hazards this round (the Overseer knows where the building is noisy)
    const su = this.setup;
    g.fillStyle = 'rgba(160,255,200,0.16)';
    for (const d of layout.debris) if (su.debris?.includes(d.id)) { g.beginPath(); g.arc(X(d.x), Z(d.z), d.r * s, 0, Math.PI * 2); g.fill(); }
    g.strokeStyle = 'rgba(200,200,220,0.35)';
    for (const p of layout.panels) if (su.panels?.includes(p.id)) g.strokeRect(X(p.x - 0.45), Z(p.z - 0.45), 0.9 * s, 0.9 * s);
    // Entrances: open ones in green, closed ones crossed out
    g.font = `${Math.max(9, s * 0.28)}px monospace`;
    for (const e of layout.entrances) {
      const ex = e.exit, open = su.entrances?.includes(e.id);
      g.setLineDash([4, 4]); g.strokeStyle = open ? '#3dff7a' : 'rgba(255,90,90,0.35)';
      g.strokeRect(X(ex.x0), Z(ex.z0), (ex.x1 - ex.x0) * s, (ex.z1 - ex.z0) * s); g.setLineDash([]);
      g.fillStyle = open ? '#3dff7a' : 'rgba(255,90,90,0.5)';
      g.fillText(open ? e.name : `${e.name} ✕`, X((ex.x0 + ex.x1) / 2), Z(ex.z0 - 0.35));
    }
    // Held room
    const hr = this.guards[0].holdRoom && roomById[this.guards[0].holdRoom];
    if (hr) {
      g.strokeStyle = 'rgba(255,138,61,0.5)'; g.setLineDash([2, 3]);
      g.strokeRect(X(hr.x0) + 2, Z(hr.z0) + 2, (hr.x1 - hr.x0) * s - 4, (hr.z1 - hr.z0) * s - 4); g.setLineDash([]);
      g.fillStyle = 'rgba(255,138,61,0.7)'; g.fillText('GUARD HOLDS', X((hr.x0 + hr.x1) / 2), Z(hr.z0 + 0.6));
    }
  },

  _drawExtrasOver(g, X, Z, s) {
    // Drone
    const D = this.drone;
    if (D && !D.dead && D.seen && this.phase === 'prep') {
      const p = 0.5 + 0.5 * Math.sin(this.time * 12);
      g.strokeStyle = `rgba(255,90,90,${0.5 + p * 0.5})`; g.lineWidth = 2;
      g.beginPath(); g.arc(X(D.x), Z(D.z), 0.45 * s, 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.moveTo(X(D.x - 0.7), Z(D.z)); g.lineTo(X(D.x + 0.7), Z(D.z));
      g.moveTo(X(D.x), Z(D.z - 0.7)); g.lineTo(X(D.x), Z(D.z + 0.7)); g.stroke();
      g.fillStyle = '#ff5a5a'; g.font = `bold ${Math.max(9, s * 0.3)}px monospace`;
      g.fillText('DRONE — CLICK TO KILL', X(D.x), Z(D.z - 0.9));
      g.lineWidth = 1;
    }
    // Mobile sensor (drawn by the sensor loop when active); label it
    if (this.msensor.on) {
      g.fillStyle = '#ffb84d'; g.font = `${Math.max(9, s * 0.26)}px monospace`;
      g.fillText('MOBILE', X(this.msensor.x), Z(this.msensor.z - 0.5));
    }
    // Placement preview for the mobile sensor
    if (this.placing === 'sensor' && this.mouse) {
      g.strokeStyle = 'rgba(255,184,77,0.8)'; g.setLineDash([2, 4]);
      g.beginPath(); g.arc(X(this.mouse.x), Z(this.mouse.z), sensorById.S5.r * s, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
    }
    // Blackout: everything dims
    if (this.blackoutT > 0) {
      g.fillStyle = 'rgba(0,0,10,0.45)'; g.fillRect(0, 0, this.cssW, this.cssH);
      g.fillStyle = '#8888ff'; g.font = `bold ${Math.max(14, s * 0.8)}px monospace`;
      g.fillText(`BLACKOUT ${Math.ceil(this.blackoutT)}s`, this.cssW / 2, 28);
    }
    // Big phase / alarm banners
    const banner = (text, color) => {
      g.font = `bold ${Math.max(14, s * 0.7)}px monospace`;
      const w = g.measureText(text).width + 24;
      g.fillStyle = 'rgba(0,0,0,0.7)'; g.fillRect(this.cssW / 2 - w / 2, this.cssH - 44, w, 32);
      g.fillStyle = color; g.fillText(text, this.cssW / 2, this.cssH - 28);
    };
    if (this.phase === 'prep') banner(`PREP ${Math.ceil(this.phaseLeft)}s — TRIPWIRES ${Math.min(this.prepTrips, this._prepTripMax)}/${this._prepTripMax} FREE · REINFORCE ${this.reinforced ? '✔ ' + this.reinforced : '1 DOOR'}${this.thiefPrepReady ? ' · THIEF READY' : ''}`, '#7dd3ff');
    else if (this.mc && this.live) {
      const flash = Math.sin(this.time * 10) > 0;
      const st = this.mc.stage === 'received' ? 'SIGNAL RECEIVED' : 'CALLING KEYHOLDER';
      banner(`MONITORING CENTRE: ${st} ${Math.ceil(this.mc.t)}s · CONFIDENCE ${Math.min(100, Math.round(this.mc.weight * 100))}%`, flash ? '#ff3b3b' : '#ffd34d');
    } else if (this.responded && this.live) banner(`POLICE EN ROUTE ${mmss(this.timeLeft)}`, '#ff3b3b');
    else if (this.live) {
      g.font = `${Math.max(9, s * 0.28)}px monospace`; g.fillStyle = 'rgba(255,138,61,0.6)';
      g.fillText(`NEXT SWEEP ~${Math.max(0, Math.ceil(this.sweepT))}s`, this.cssW - 90, this.cssH - 16);
    }
  },
};
