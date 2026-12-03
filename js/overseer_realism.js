// =============================================================================
// overseer_realism.js — the Overseer as a building-management / security
// terminal (SCADA/BMS), not an omniscient game map. Mixed into Overseer.
//
//   * The blueprint is static. It shows SENSOR NODES — door contacts, motion,
//     tripwires, decibel meters, badge readers, HVAC readings, camera alarms —
//     never a dot for the Thief. A confirmed sighting lights up the camera node
//     and the room it covers; a guard's report names a room, after radio lag.
//   * CCTV: only TWO picture-in-picture feeds at once (bandwidth). Only a
//     watched feed can identify a person; unwatched cameras only raise a
//     video-motion (VMD) alarm. Feeds are grainy, low frame rate, ghost on
//     motion, flare on lamps and torches, and have a blind spot under the mount.
//     People who behave like staff take a long look to identify.
//   * Radio: guards acknowledge orders after a delay, walk there, report back.
//     Locked doors cost them time (keys).
//   * Routine noise: a late worker, a delivery, the shift change, the janitor,
//     a stray cat, AC drafts swinging doors, sensor faults, backups, badge
//     swipes. They trip the same sensors the Thief does.
//   * Evidence: footprints, open doors, missing documents — found by guards and
//     watched cameras, reported over the radio.
//   * Trade-offs: a sector lockdown kills the other wing's cameras; every
//     locked maglock drains power; breakers also feed sensors.
//   * A command line (HELP) next to the click-through menus.
// =============================================================================
import { TUNE } from './tune.js';
import * as THREE from 'three';
import { layout, roomAt, roomById, doorById, losBlocked, segmentBlocked, sensorById, entranceById, DOOR_W, doorHinge, doorDir } from './world.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, toast } from './state.js';
import { SWEEP_ROOMS } from './guard.js';
import { speak } from './barks.js';
import {
  rollSchedule, timeAtClock, clockText, clockMinutes, conspicuous, restrictedDoors, SECTORS, otherSector, LOCK_DRAIN,
  SENSOR_DOORS, BREAKER_SENSORS, DB_METERS, DB_AMBIENT, DB_ALERT, dbAt, HVAC_BASE, HVAC_OPENINGS, HVAC_ALERT, LOOP_TIME, SWITCHES,
  RADIOS, RADIO_RANGE, RADIO_EVERY,
} from './realism.js';
import { NPC_DEFS, CivilianBrain, NpcViews, civilianSees } from './npcs.js';

const rnd = (a, b) => a + Math.random() * (b - a);
const pick = a => a[(Math.random() * a.length) | 0];
const HEADING = yaw => {           // thief yaw (0 = -Z / north) → compass word
  const a = ((-yaw * 180 / Math.PI) % 360 + 360) % 360;
  return ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(a / 45) % 8];
};
const ROOM_NAME = id => roomById[id]?.name || '?';
const PIP_SLOTS = 2;

export const OverseerRealism = {
  // ---------------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------------
  _initRealism() {
    if (!this.setup.schedule) this.setup.schedule = rollSchedule();
    this.sched = this.setup.schedule.map(r => ({ ...r, started: false, ended: false }));
    this.radioQ = [];
    this.radios = {}; this.lightTamper = {}; this.radioT = RADIO_EVERY;   // desk radios playing / lights the Thief switched off
    if (!this.world._radiosBuilt) { this.world.addRadios(RADIOS); this.world._radiosBuilt = true; }
    for (const r of RADIOS) this.world.setRadio(r.id, false);
    this.watch ||= ['C1', 'C3'];
    this.camYawTarget = {};
    for (const c of layout.cameras) this.camYawTarget[c.id] = this.camYaw[c.id];
    this.camSusp = 0; this.identifiedUntil = -99;
    this.figures = {};                 // camId -> [labels]
    this.camAlarm = {};                // camId -> time of last VMD alarm
    this.motionT = {};
    this.camDown = {};                 // camId -> reason (sector lockdown)
    this.camLoop = {};                 // camId -> seconds of looped recording left
    this.circuit = { A: true, B: true };
    this.lockSector = null;
    this.traces = [];
    this.clues = [];                   // [{x,z,label,t,color}]
    this.roomAlert = null;             // { room, t, by }
    this.doorKnown = {}; this.doorOpener = {}; this.doorReported = {};
    for (const d of layout.doors) { this.doorKnown[d.id] = { angle: 0, t: 0 }; this.doorOpener[d.id] = null; }
    this.missing = null;
    this.reportedRooms = {};
    this.draftT = rnd(25, 45); this.draft = null;
    this.diagT = rnd(10, 20); this.backupJob = null;
    this.db = {}; for (const m of DB_METERS) this.db[m.id] = { lvl: DB_AMBIENT, peak: DB_AMBIENT, logged: -99 };
    this.hvac = {}; for (const r of layout.rooms) if (!r.crawl) this.hvac[r.id] = { temp: HVAC_BASE.temp + rnd(-0.3, 0.3), dp: 0, src: null, alerted: false };
    this.hvacOpen = [];                // [{room, temp, dp, left, what}]
    this.shiftDelayed = false; this.deliveryCancelled = false;
    this.guardSaw = -99;
    this.consp = [];
    this.loiter = 0;
    this.npcSendT = 0; this.npcCool = {}; this.npcTw = {};
    // NPC brains (host) + their models in the feed scene
    if (!this.npcs) {
      this.npcViews = new NpcViews(this.scene);
      this.npcs = NPC_DEFS.map(def => new CivilianBrain(this.nav, def, {
        onDoor: (id, n) => this._npcDoor(id, n),
        onGone: n => { if (n.kind === 'worker' && !n.reported) this.log(`BADGE OUT: ${n.name} — ${doorById.D1.name}`, 'sys'); },
      }));
    }
    for (const n of this.npcs) { n.reset(); this.npcViews.direct(n); }
    for (const c of layout.cameras) this.world.setCameraWatched?.(c.id, this.watch.includes(c.id));
    this.world.clearTraces();
    for (const b of layout.breakers) this.world.setCircuit(b.id, true);
    this._refreshPip?.();
  },

  _breakerSensors(id) { return BREAKER_SENSORS[id] || []; },

  _realismWelcome() {
    return { circuit: this.circuit, watch: this.watch, traces: this.traces.slice(-80) };
  },

  /** Queue something to happen after radio / phone lag. */
  _radio(delay, fn) { this.radioQ.push({ at: this.time + delay * TUNE.radioLag, fn }); },

  // ---------------------------------------------------------------------------
  // Per frame (host)
  // ---------------------------------------------------------------------------
  /** A desk radio on/off (host state + its glow + tell the Thief when a guard did it). */
  _setRadio(id, on, by) {
    if (!!this.radios[id] === on) return;
    this.radios[id] = on;
    this.world.setRadio(id, on);
    if (by !== 'thief') this.send({ t: MSG.TAMPER, kind: 'radio', id, on });
  },

  _updateRealism(dt) {
    // A radio left playing is heard by the building (and by any guard in earshot) every few seconds.
    this.radioT -= dt;
    if (this.radioT <= 0) {
      this.radioT = RADIO_EVERY;
      for (const R of RADIOS) {
        if (!this.radios[R.id] || !this.live) continue;
        this._acoustic(R.x, R.z, RADIO_RANGE, 'speech / radio');
        for (const g of this._activeGuards()) g.hear(R.x, R.z, RADIO_RANGE);
      }
    }
    // Radio queue
    if (this.radioQ.length) {
      const due = this.radioQ.filter(q => q.at <= this.time);
      this.radioQ = this.radioQ.filter(q => q.at > this.time);
      for (const q of due) if (!this.over) q.fn();
    }
    // Cameras slew towards their target (servo speed limit)
    for (const c of layout.cameras) {
      if (this.camSweep[c.id]) { this.camYawTarget[c.id] = this.camYaw[c.id]; continue; }
      const d = this.camYawTarget[c.id] - this.camYaw[c.id];
      this.camYaw[c.id] += clamp(d, -0.45 * dt, 0.45 * dt);
    }
    for (const id in this.camLoop) { this.camLoop[id] -= dt; if (this.camLoop[id] <= 0) delete this.camLoop[id]; }
    // Sector lockdown over: cameras come back
    if (this.lockSector && !(this.lockdownTime > 0)) {
      this.log(`${SECTORS[otherSector(this.lockSector)].name} CCTV switch back online.`, 'sys');
      for (const id in this.camDown) { delete this.camDown[id]; this._sendCam(id, true); }
      this.lockSector = null;
    }
    // Clock in the header
    const live = this.live;
    const el = document.getElementById('ov-time');
    if (el) {
      const next = this.sched.find(r => !r.started);
      const t = this.phase === 'live' ? this.time : 0;
      const txt = `${clockText(t)}${next ? ` · NEXT ${clockText(timeAtClock(next.at))} ${next.label.toUpperCase()}` : ''}`;
      if (el.textContent !== txt) el.textContent = txt;
    }
    if (live) {
      // Maglocks draw current
      const nLocked = layout.doors.filter(d => this.locks[d.id]).length;
      if (this.blackoutT <= 0) this.power = Math.max(0, this.power - LOCK_DRAIN * nLocked * dt);
      this._routines();
      this._drafts(dt);
      this._diagnostics(dt);
    }
    if (this.phase !== 'loadout') this._npcTick(dt);
    this._doorKT = (this._doorKT || 0) - dt;
    if (this._doorKT <= 0) { this._doorKT = 0.25; this._updateDoorKnowledge(); }
    this._pipT = (this._pipT || 0) - dt;
    if (this._pipT <= 0) { this._pipT = 0.5; this._refreshPip(); }
    if (live) {
      this._hvacTick(dt);
      this._dbTick(dt);
      this._evidenceT = (this._evidenceT || 0) - dt;
      if (this._evidenceT <= 0) { this._evidenceT = 0.5; this._scanEvidence(); }
    }
    this.clues = this.clues.filter(c => this.time - c.t < (c.dur || 45));
  },

  // ---------------------------------------------------------------------------
  // The night's routines
  // ---------------------------------------------------------------------------
  _routines() {
    for (const r of this.sched) {
      if (!r.started && this.time >= timeAtClock(r.at)) { r.started = true; this._routineStart(r); }
      if (r.started && !r.ended && r.until !== undefined && this.time >= timeAtClock(r.until)) { r.ended = true; this._routineEnd(r); }
    }
  },

  _routineStart(r) {
    const N = k => this.npcs.find(n => n.kind === k);
    switch (r.id) {
      case 'officeLights':
        this.log(`TIMER ${clockText(this.time)} — OFFICES lighting schedule: OFF`, 'sys');
        if (this.lights.L8) this.setLight('L8', false, { free: true, quiet: true });
        break;
      case 'worker': {
        const w = N('worker');
        if (w.active && w.mode !== 'flee') { w.leave(2.4, 2.4); this.log(`${w.name} is heading home.`, 'sys'); }
        break;
      }
      case 'delivery': {
        if (this.deliveryCancelled) { this.log('DOCK: delivery turned away at the gate (as ordered).', 'sys'); r.ended = true; break; }
        const d = N('driver');
        d.spawn({ x: 46.4, z: 25.2 });
        const st = this.nav.randomIn('storage');
        d.route([{ x: 43, z: 25, wait: 1 }, { ...st, wait: 7 }, { x: 44.5, z: 25.5, wait: 999 }]);
        this.log(`DOCK: shutter UP — scheduled delivery (FASTFREIGHT #${4400 + ((Math.random() * 99) | 0)}).`, 'sys');
        this.send({ t: MSG.ROUTINE, id: 'delivery', on: true });
        this._hvacOpen('dock', true);
        this.deliveryOn = true;
        break;
      }
      case 'shift':
        this.guards[0].handover?.(timeAtClock(r.until) - timeAtClock(r.at));
        this.log('SHIFT CHANGE — GUARD to the security office for handover.', 'sys');
        this._guardBark(this.guards[0], 'idle');
        break;
      case 'janitor': {
        const j = N('janitor');
        j.spawn({ x: 4.2, z: 22.5 });
        this.log(`BADGE IN: ${j.name} — ${doorById.D15.id} JANITOR`, 'sys');
        break;
      }
    }
  },

  _routineEnd(r) {
    if (r.id === 'delivery' && this.deliveryOn) {
      const d = this.npcs.find(n => n.kind === 'driver');
      if (d.active) d.leave(47.4, 25.2);
      this.deliveryOn = false;
      this.send({ t: MSG.ROUTINE, id: 'delivery', on: false });
      this.log('DOCK: shutter DOWN.', 'sys');
    }
    if (r.id === 'shift') this.log('Shift change complete. GUARD back on patrol.', 'sys');
  },

  /** Push the shift change back 15 minutes (once). */
  delayShift() {
    const r = this.sched.find(x => x.id === 'shift');
    if (!this.live || !r || r.started || r.delayed || !this.spend(15)) return;
    r.at += 15; r.until += 15;
    r.delayed = true;           // once
    this.log(`Shift change moved to ${clockText(timeAtClock(r.at))}.`);
  },
  cancelDelivery() {
    const r = this.sched.find(x => x.id === 'delivery');
    if (!this.live || !r || r.started || this.deliveryCancelled || !this.spend(10)) return;
    this.deliveryCancelled = true;
    this.log('DOCK: tonight’s delivery will be turned away.');
  },

  // ---------------------------------------------------------------------------
  // NPCs: walk, trip sensors, see the Thief
  // ---------------------------------------------------------------------------
  _npcDoor(id, n) {
    this._guardOpensDoor(id);
    this.doorOpener[id] = 'staff';
    const d = doorById[id];
    if (this.world.doors[id]?.keycard || SENSOR_DOORS.includes(id) || id === 'D15' || id === 'D14')
      if (this.time - (this._badgeT?.[id + n.ni] || -99) > 20) {
        (this._badgeT ||= {})[id + n.ni] = this.time;
        this.log(`BADGE: ${n.name} — ${id} ${d.name}`, 'sys');
      }
  },

  _npcTick(dt) {
    const ctx = { doorAngles: this.doorAngle, locks: this.locks };
    const live = this.live;
    for (const n of this.npcs) {
      if (live || n.kind === 'cat' || n.kind === 'worker') n.update(live ? dt : dt * 0.5, ctx);
      this.npcViews.direct(n);
      if (!live || !n.active) continue;
      // Motion sensors and tripwires can't tell a cat from a burglar.
      if (n.moving) {
        for (const s of this._liveSensorDefs()) {
          if (s.kind !== 'motion' || Math.hypot(n.x - s.x, n.z - s.z) > s.r) continue;
          if ((this.npcCool[s.id] || 0) > this.time) continue;
          this.npcCool[s.id] = this.time + (n.kind === 'cat' ? 12 : 8);
          this._sensorEvent({ id: s.id });
        }
      }
      for (const id in this.tripwires) {
        const t = this.tripwires[id];
        const ex = t.x1 - t.x0, ez = t.z1 - t.z0;
        const side = Math.sign(ex * (n.z - t.z0) - ez * (n.x - t.x0));
        const u = ((n.x - t.x0) * ex + (n.z - t.z0) * ez) / (ex * ex + ez * ez);
        const key = id + ':' + n.ni, prev = this.npcTw[key];
        this.npcTw[key] = side;
        if (prev !== undefined && side !== prev && side !== 0 && u > -0.05 && u < 1.05) this._sensorEvent({ id });
      }
      if (n.kind === 'cat') {
        n.knock -= dt;
        if (n.knock <= 0) {
          n.knock = rnd(50, 95);
          this.send({ t: MSG.NPC, ev: 'clatter', x: +n.x.toFixed(1), z: +n.z.toFixed(1) });
          this._acoustic(n.x, n.z, 9, 'impact (something fell)');
          for (const g of this._activeGuards()) g.hear(n.x, n.z, 10);
        }
        if (Math.random() < dt / 40) this.send({ t: MSG.NPC, ev: 'meow', x: +n.x.toFixed(1), z: +n.z.toFixed(1) });
      } else this._witness(n, dt);
    }
    // 5 Hz snapshots to the Thief
    this.npcSendT -= dt;
    if (this.npcSendT <= 0) {
      this.npcSendT = 0.2;
      for (const n of this.npcs) if (n.active || n.wasOn) { this.send({ t: MSG.NPC, ...n.snapshot() }); n.wasOn = n.active; }
    }
  },

  /** A civilian sees the Thief behaving oddly: "Hey!" — then they call it in. */
  _witness(n, dt) {
    const V = this.view, T = this.thief;
    if (!V || V.hidden || n.reported || n.mode === 'flee' || n.mode === 'leave') return;
    const room = roomAt(V.x, V.z);
    const lit = this._lit(room?.id);
    if (!civilianSees(n, V.x, V.z, lit || T.fl, losBlocked, this.doorAngle)) { n.witness = Math.max(0, n.witness - dt * 0.2); return; }
    const d = Math.hypot(V.x - n.x, V.z - n.z);
    const reasons = this.consp.filter(r => r !== 'IN THE DARK' || d < 3);
    n.witness += dt * (reasons.length ? 0.9 + 0.3 * reasons.length : d < 2.5 ? 0.6 : 0.08);
    if (n.witness < 1) return;
    n.reported = true;
    const line = pick(['Hey! Who the hell are you?!', 'Hey — you’re not supposed to be in here!', 'Oh my god. Security!']);
    this.send({ t: MSG.BARK, gi: -1, who: n.name, line, x: +n.x.toFixed(1), z: +n.z.toFixed(1), ev: 'witness' });
    n.leave(2.4, 2.4); n.mode = 'flee';
    const at = { x: V.x, z: V.z, room: room?.id };
    this._radio(rnd(3, 5), () => {
      this.log(`PHONE — ${n.name}: “There’s someone in the ${ROOM_NAME(at.room).toLowerCase()}!”`, 'warn');
      speak(`There's someone in the ${ROOM_NAME(at.room).toLowerCase()}!`, { who: n.name, radio: true, volume: 0.5 });
      this.roomAlert = { room: at.room, t: this.time, by: 'WITNESS' };
      for (const g of this._activeGuards()) g.hear(at.x, at.z, 60);
      this._spotted('WITNESS');
    });
  },

  // ---------------------------------------------------------------------------
  // Guards: radio lag, reports
  // ---------------------------------------------------------------------------
  dispatchGuard(room) {
    if (!this.live || !this.spend(CFG.COST.guard)) return;
    this.log(`RADIO → GUARD: check the ${ROOM_NAME(room).toLowerCase()}.`);
    this._radio(rnd(1.5, 3), () => {
      this.guard.dispatch(room);
      this.log(`GUARD: “Copy, heading to the ${ROOM_NAME(room).toLowerCase()}.”`);
      this.guard.reportRoom = room;
    });
  },

  _guardClear(g, kind, room) {
    if (kind === 'clear' && room) this._radio(1, () => this.log(`${g.name}: “${ROOM_NAME(room)} — nothing here.”`));
  },

  // ---------------------------------------------------------------------------
  // Cameras: watched PiP feeds identify; the rest only raise motion alarms
  // ---------------------------------------------------------------------------
  watchFeed(id) {
    if (this.watch.includes(id)) return;
    this.watch.push(id);
    while (this.watch.length > PIP_SLOTS) this.watch.shift();
    for (const c of layout.cameras) { this.world.setCameraWatched?.(c.id, this.watch.includes(c.id)); this._sendCam(c.id, true); }
    this._refreshPip();
    audio.blip(1000, 0.03, 0.04);
  },

  _lit(roomId) { return this.blackoutT <= 0 && !!roomId && layout.lights.some(l => l.room === roomId && this.lights[l.id]); },

  /** Is the thief's torch pointing into this lens? (a flare: nothing to identify) */
  _glare(c, V) {
    if (!this.thief?.fl) return false;
    const dx = c.x - V.x, dz = c.z - V.z, d = Math.hypot(dx, dz);
    if (d > 12) return false;
    const fx = -Math.sin(V.yaw), fz = -Math.cos(V.yaw);
    return (dx * fx + dz * fz) / d > 0.93;
  },

  /** Can camera c see a point-sized figure at (x,z)? Same rules as the Thief, simplified. */
  _camSeesPoint(c, x, z, crouch = false) {
    const dx = x - c.x, dz = z - c.z, d = Math.hypot(dx, dz);
    if (d > c.range || d < 1.6) return false;
    let diff = Math.atan2(dz, dx) - this.camYaw[c.id]; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    if (Math.abs(diff) > THREE.MathUtils.degToRad(c.fov / 2)) return false;
    if (losBlocked(c.x, c.z, x, z, this.doorAngle, crouch)) return false;
    return this._lit(roomAt(x, z)?.id) || (c.nv && d < (c.nvRange || 6));
  },

  /** Returns the cameras that have IDENTIFIED the Thief (+ 'G' if a guard sees them). */
  _cameraWatch(dt, V, T) {
    const confirmed = [], seeCams = [];
    this.figures = {};
    const live = this.live;
    let far = true;
    if (V && live) {
      const room = roomAt(V.x, V.z);
      const gold = this.lootState.gold === 'held';
      // Loitering near restricted doors
      const near = restrictedDoors(this.setup).some(d => Math.hypot(d.x - V.x, d.z - V.z) < 2.6);
      this.loiter = near && !T.moving ? this.loiter + dt : near ? this.loiter + dt * 0.5 : 0;
      this.consp = conspicuous({ sprinting: T.sprinting, moving: T.moving, crouch: T.y < 1.3, fl: !!T.fl, gold, room: room?.id, lit: this._lit(room?.id), loiter: this.loiter });
    }
    for (const c of layout.cameras) {
      if (!this._camLive(c.id)) { this.motionT[c.id] = 0; continue; }
      const watched = this.watch.includes(c.id);
      let movers = 0;
      if (V && live && !V.hidden && this._camSees(c, V)) {
        if (watched && !this._glare(c, V)) { seeCams.push(c.id); if (Math.hypot(V.x - c.x, V.z - c.z) < c.range * 0.7) far = false; }
        else if (watched) { (this.figures[c.id] ||= []).push('GLARE'); if (this.time - (this._glareLog?.[c.id] || -99) > 10) { (this._glareLog ||= {})[c.id] = this.time; this.log(`${c.id}: lens flare — image washed out`, 'sys'); } }
        if (T.moving) movers++;
      }
      for (const n of this.npcs) {
        if (!n.active || !this._camSeesPoint(c, n.x, n.z, n.kind === 'cat')) continue;
        if (watched) (this.figures[c.id] ||= []).push(n.kind === 'cat' ? 'ANIMAL' : 'PERSON');
        if (n.moving) movers++;
      }
      // Video motion detection on cameras nobody is looking at
      if (!watched && movers) {
        this.motionT[c.id] = (this.motionT[c.id] || 0) + dt;
        if (this.motionT[c.id] > 0.8 && this.time - (this.camAlarm[c.id] ?? -99) > 8) {
          this.camAlarm[c.id] = this.time;
          this.log(`VMD ALARM — ${c.id} ${c.name.split('//')[1]?.trim() || ''} (video motion)`, 'warn');
          audio.blip(1300, 0.04, 0.05);
          this.lastNoiseT = this.time;
          this.events.push({ t: this.time, type: 'sensor', x: c.x, z: c.z });
        }
      } else this.motionT[c.id] = 0;
    }
    // Identification needs a human watching: behaviour decides how long it takes.
    if (seeCams.length) {
      let rate = this.consp.length ? 0.8 + 0.35 * (this.consp.length - 1) : 0.12;
      if (far) rate *= 0.6;
      this.camSusp = Math.min(1, this.camSusp + rate * dt);
      if (this.time < this.identifiedUntil) this.camSusp = 1;
      if (this.camSusp >= 1) {
        this.identifiedUntil = this.time + 20;
        confirmed.push(...seeCams);
        const room = roomAt(V.x, V.z)?.id;
        this.roomAlert = { room, t: this.time, by: seeCams.join(',') };
      } else for (const id of seeCams) (this.figures[id] ||= []).push('PERSON');
    } else this.camSusp = Math.max(0, this.camSusp - 0.05 * dt);
    // Guards: what they see reaches you over the radio, a beat late.
    if (this.guards.some(g => g.active && g.sees)) {
      confirmed.push('G');
      if (this.time - this.guardSaw > 6) {
        this.guardSaw = this.time;
        const room = roomAt(V.x, V.z)?.id;
        this._radio(1.2, () => { this.roomAlert = { room, t: this.time, by: 'GUARD' }; this.log(`GUARD: “Contact — ${ROOM_NAME(room).toLowerCase()}!”`, 'warn'); });
      }
    }
    return confirmed;
  },

  /** Lamp flares and torch glare on a rendered feed (watched feeds only). */
  _feedGlare(f) {
    const c = f.def, ctx = f.ctx, V = this.view;
    const v = new THREE.Vector3();
    const flare = (x, y, size, a) => {
      const g = ctx.createRadialGradient(x, y, 0, x, y, size);
      g.addColorStop(0, `rgba(255,255,255,${a})`); g.addColorStop(0.3, `rgba(255,255,255,${a * 0.35})`); g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g; ctx.fillRect(x - size, y - size, size * 2, size * 2);
      ctx.fillStyle = `rgba(255,255,255,${a * 0.25})`; ctx.fillRect(x - 0.5, 0, 1, f.ctx.canvas.height);    // CCD smear
    };
    if (this.blackoutT <= 0) for (const l of layout.lights) {
      if (!this.lights[l.id]) continue;
      v.set(l.x, 3.0, l.z).project(f.cam);
      if (v.z > 1 || Math.abs(v.x) > 1 || Math.abs(v.y) > 1) continue;
      if (segmentBlocked(c.x, c.z, l.x, l.z, this.doorAngle)) continue;
      const d = Math.hypot(l.x - c.x, l.z - c.z);
      flare((v.x * 0.5 + 0.5) * 160, (-v.y * 0.5 + 0.5) * 120, 26 - Math.min(16, d), 0.55);
    }
    if (V && !V.hidden && this.thief?.fl && this._glare(c, V) && this._camSees(c, V)) {
      v.set(V.x, 1.4, V.z).project(f.cam);
      flare((v.x * 0.5 + 0.5) * 160, (-v.y * 0.5 + 0.5) * 120, 90, 0.95);
    }
  },

  /** PiP: only watched feeds are shown; a selector picks them. */
  _refreshPip() {
    if (!this.feeds) return;
    for (const f of this.feeds) f.box.classList.toggle('standby', !this.watch.includes(f.def.guard ? 'G' : f.def.id));
    const sel = document.getElementById('ov-camsel');
    if (!sel) return;
    const ids = [...layout.cameras.map(c => c.id), 'G'];
    const key = ids.map(id => [this.watch.includes(id), id !== 'G' && !this._camLive(id), id !== 'G' && this.time - (this.camAlarm[id] ?? -99) < 6].join()).join('|');
    if (key === this._pipKey) return;
    this._pipKey = key;
    sel.innerHTML = '<span class="dim">CCTV ▸</span>' + ids.map(id => {
      const on = this.watch.includes(id), down = id !== 'G' && !this._camLive(id);
      const alarm = id !== 'G' && this.time - (this.camAlarm[id] ?? -99) < 6;
      return `<button class="btn camsel${on ? ' on' : ''}${down ? ' down' : ''}${alarm ? ' alarm' : ''}" data-id="${id}">${id === 'G' ? 'BODYCAM' : id}</button>`;
    }).join('') + `<span class="dim small">${PIP_SLOTS} feeds max (bandwidth)</span>`;
    sel.querySelectorAll('button').forEach(b => { b.onclick = () => { this.watchFeed(b.dataset.id); if (b.dataset.id !== 'G') this.select({ type: 'camera', id: b.dataset.id }); }; });
  },

  // ---------------------------------------------------------------------------
  // Sensors that aren't the Thief's fault
  // ---------------------------------------------------------------------------
  _liveSensorDefs() {
    if (this.blackoutT > 0) return [];
    return layout.sensors.filter(s => (!s.mobile || this.msensor.on) && this._sensorPowered(s.id))
      .map(s => (s.mobile ? { ...s, x: this.msensor.x, z: this.msensor.z } : s));
  },
  _sensorPowered(id) {
    for (const b in BREAKER_SENSORS) if (BREAKER_SENSORS[b].includes(id) && !this.circuit[b]) return false;
    return true;
  },

  /** AC draft: an unlocked door drifts open a little, creaks, settles back. */
  _drafts(dt) {
    if (this.draft) {
      this.draft.t -= dt;
      const id = this.draft.id;
      if (this.draft.t <= 0) {
        if (this.doorOpener[id] === 'draft' && !this.locks[id]) {
          this.doorTarget[id] = 0;
          this.send({ t: MSG.DRAFT, id, angle: 0 });
          if (SENSOR_DOORS.includes(id)) this.log(`CONTACT: ${id} ${doorById[id].name} closed`, 'sys');
          this.doorOpener[id] = null;
        }
        this.draft = null;
      }
      return;
    }
    this.draftT -= dt;
    if (this.draftT > 0) return;
    this.draftT = rnd(35, 65);
    const cands = layout.doors.filter(d => !d.bars && !this.locks[d.id] && (this.doorAngle[d.id] || 0) < 3);
    if (!cands.length) return;
    const d = pick(cands), angle = rnd(10, 26);
    this.doorTarget[d.id] = angle;
    this.doorOpener[d.id] = 'draft';
    this.draft = { id: d.id, t: rnd(6, 10) };
    this.send({ t: MSG.DRAFT, id: d.id, angle: +angle.toFixed(1) });
    if (SENSOR_DOORS.includes(d.id)) this.log(`CONTACT: ${d.id} ${d.name} opened`, 'warn');
    this._acoustic(d.x, d.z, 7, 'creak');
    for (const g of this._activeGuards()) g.hear(d.x, d.z, 7);
  },

  /** Building-system clutter: backups, self-tests, flaky sensors. */
  _diagnostics(dt) {
    this.diagT -= dt;
    if (this.backupJob && this.time > this.backupJob) { this.log('BACKUP: SRV-02 nightly snapshot complete (41.7 GB).', 'sys'); this.backupJob = null; }
    if (this.diagT > 0) return;
    this.diagT = rnd(22, 40);
    const r = Math.random();
    if (r < 0.2 && !this.backupJob) { this.log('BACKUP: SRV-02 nightly snapshot started (est. 3 min).', 'sys'); this.backupJob = this.time + 60; }
    else if (r < 0.45) {
      // A flaky sensor: a real-looking blip with nothing behind it.
      const s = pick(this._liveSensorDefs().filter(x => !x.mobile));
      if (s) { this.log(`SENSOR FAULT: ${s.id} self-test intermittent — 1 spurious event`, 'sys'); this.pings.push({ x: s.x, z: s.z, t: this.time, label: 'FAULT?', color: '#8a8a6a' }); }
    } else if (r < 0.6) this.log(`UPS-1 self-test OK (battery ${90 + ((Math.random() * 9) | 0)}%).`, 'sys');
    else if (r < 0.72) this.log(`HVAC: AHU-${1 + ((Math.random() * 2) | 0)} economiser cycle.`, 'sys');
    else if (r < 0.82) this.log('NTP: clock drift corrected (+0.03 s).', 'sys');
    else if (r < 0.9) this.log('PRINTER OFF-3: toner low.', 'sys');
    else {
      const m = pick(DB_METERS);
      this.log(`${m.id}: calibration tone (self-test).`, 'sys');
      this.db[m.id].lvl = 58;
    }
  },

  // ---------------------------------------------------------------------------
  // Acoustics: decibel meters in the high-security rooms
  // ---------------------------------------------------------------------------
  /** A sound that carries r metres happened at (x,z). Meters register it; the log names the METER, not the source. */
  _acoustic(x, z, r, what = 'impact') {
    for (const m of DB_METERS) {
      const d = Math.hypot(m.x - x, m.z - z);
      const lvl = dbAt(d, r, segmentBlocked(m.x, m.z, x, z, this.doorAngle));
      const M = this.db[m.id];
      M.lvl = Math.max(M.lvl, lvl);
      if (lvl > DB_ALERT && this.time - M.logged > 4) {
        M.logged = this.time;
        this.log(`${m.id} ${ROOM_NAME(m.room)}: ${Math.round(lvl)} dB peak — ${what}`, 'warn');
        this.pings.push({ x: m.x, z: m.z, t: this.time, label: `${Math.round(lvl)} dB`, color: '#ffb84d' });
        this.lastNoiseT = this.time;
      }
    }
  },

  _dbTick(dt) {
    const T = this.thief, V = this.view;
    for (const m of DB_METERS) {
      const M = this.db[m.id];
      let lvl = DB_AMBIENT + (Math.random() - 0.5) * 2.5;
      // Footsteps: the Thief (radius from their last step), guards, staff, the cat.
      const add = (x, z, r) => { lvl = Math.max(lvl, dbAt(Math.hypot(m.x - x, m.z - z), r, segmentBlocked(m.x, m.z, x, z, this.doorAngle))); };
      if (V && T.moving && !V.hidden) add(V.x, V.z, T.nr || 3);
      for (const g of this._activeGuards()) if (g.moving) add(g.x, g.z, g.state === 'chase' ? 8 : 3.5);
      for (const n of this.npcs) if (n.active && n.moving) add(n.x, n.z, n.kind === 'cat' ? 0.5 : 3);
      M.lvl += (lvl - M.lvl) * Math.min(1, dt * (lvl > M.lvl ? 12 : 2));
      M.peak = Math.max(M.lvl, M.peak - dt * 6);
      if (M.lvl > DB_ALERT + 2 && this.time - M.logged > 6) {
        M.logged = this.time;
        this.log(`${m.id} ${ROOM_NAME(m.room)}: sustained ${Math.round(M.lvl)} dB — footfall?`, 'warn');
        this.lastNoiseT = this.time;
      }
    }
  },

  // ---------------------------------------------------------------------------
  // HVAC telemetry
  // ---------------------------------------------------------------------------
  _hvacOpen(entrance, legit = false) {
    const o = HVAC_OPENINGS[entrance];
    if (!o) return;
    this.hvacOpen.push({ ...o, left: o.secs, legit });
  },

  _hvacTick(dt) {
    const T = this.view;
    for (const id in this.hvac) {
      const H = this.hvac[id];
      let tTemp = HVAC_BASE.temp, tDp = HVAC_BASE.dp;
      for (const o of this.hvacOpen) if (o.room === id) { tTemp = Math.min(tTemp, o.temp); tDp = Math.min(tDp, o.dp); }
      // Someone crawling in the duct rattles the janitor return
      if (id === 'janitor' && T && roomById.duct && roomAt(T.x, T.z)?.id === 'duct') tDp = Math.min(tDp, -0.9 + Math.sin(this.time * 7) * 0.3);
      // Doors to a cold room let it bleed into the next one
      H.temp += (tTemp - H.temp) * dt * 0.08 + (Math.random() - 0.5) * 0.02;
      H.dp += (tDp - H.dp) * dt * 0.8 + (Math.random() - 0.5) * 0.03;
      const off = Math.abs(H.temp - HVAC_BASE.temp) > HVAC_ALERT.temp || Math.abs(H.dp) > HVAC_ALERT.dp;
      if (off && !H.alerted) {
        H.alerted = true;
        this.log(`HVAC: ${ROOM_NAME(id)} ${H.temp.toFixed(1)} °C · ΔP ${H.dp.toFixed(1)} Pa — out of band`, 'sys');
      } else if (!off && Math.abs(H.temp - HVAC_BASE.temp) < 0.4) H.alerted = false;
    }
    for (const o of this.hvacOpen) o.left -= dt;
    this.hvacOpen = this.hvacOpen.filter(o => o.left > 0);
  },

  /** Cycle a room's air handling: re-baselines the readings, the Thief hears the vents rush. */
  hvacCycle(room) {
    if (!this.live || !this.hvac[room] || !this.spend(5)) return;
    const v = layout.vents.find(x => x.room === room);
    this.log(`HVAC: cycling ${ROOM_NAME(room)} air handler.`);
    this.hvac[room].alerted = false;
    this.send({ t: MSG.ROUTINE, id: 'hvac', on: true, room, x: v?.x, z: v?.z });
  },

  // ---------------------------------------------------------------------------
  // Evidence: footprints, open doors, missing documents
  // ---------------------------------------------------------------------------
  _onTrace(m) {
    if (!Number.isFinite(m.x)) return;
    const t = { k: m.k === 'scuff' ? 'scuff' : 'print', x: m.x, z: m.z, yaw: m.yaw || 0, a: clamp(+m.a || 0.5, 0, 1), side: m.side || 1, t: this.time, room: roomAt(m.x, m.z)?.id, found: false };
    this.traces.push(t);
    if (this.traces.length > 200) this.traces.shift();
    this.world.addTrace(t);
  },

  /** Who notices what. Reports go over the radio, a beat late. */
  _scanEvidence() {
    const eyes = [];
    for (const g of this._activeGuards()) eyes.push({ who: g.name, guard: g, sees: (x, z, r) => g.seesPoint(x, z, r, this.doorAngle) });
    for (const id of this.watch) {
      const c = layout.cameras.find(x => x.id === id);
      if (c && this._camLive(id)) eyes.push({ who: id, sees: (x, z, r) => Math.hypot(x - c.x, z - c.z) < r * 1.3 && this._camSeesPoint(c, x, z, true) });
    }
    // Footprints
    for (const t of this.traces) {
      if (t.found || this.time - t.t < 1) continue;
      const vis = t.k === 'print' ? t.a > 0.25 : true;
      if (!vis) continue;
      const eye = eyes.find(e => e.sees(t.x, t.z, e.guard ? 4.5 : 5));
      if (!eye) continue;
      for (const o of this.traces) if (Math.hypot(o.x - t.x, o.z - t.z) < 3.5) o.found = true;
      const key = t.room + t.k;
      if (this.time - (this.reportedRooms[key] || -99) < 25) continue;
      this.reportedRooms[key] = this.time;
      const what = t.k === 'print' ? 'muddy footprints' : 'scuffs in the dust';
      const dir = HEADING(t.yaw);
      this._radio(eye.guard ? 1.5 : 0.2, () => {
        this.log(`${eye.guard ? eye.who + ': “' : eye.who + ': '}Fresh ${what} in the ${ROOM_NAME(t.room).toLowerCase()}, heading ${dir}.${eye.guard ? '”' : ''}`, 'warn');
        this.clues.push({ x: t.x, z: t.z, label: t.k === 'print' ? `PRINTS → ${dir.toUpperCase()}` : 'DUST SCUFFS', t: this.time, color: '#c8a070' });
        this.events.push({ t: this.time, type: 'noise', x: t.x, z: t.z });
      });
    }
    // Doors left open (not by staff, the guard, or one with its own contact)
    for (const d of layout.doors) {
      const ang = this.doorAngle[d.id] || 0, by = this.doorOpener[d.id];
      if (ang < 10 || SENSOR_DOORS.includes(d.id) || by === 'staff' || this.doorReported[d.id]) continue;
      const eye = eyes.find(e => e.sees(d.x, d.z, e.guard ? 7 : 10));
      if (!eye) continue;
      this.doorReported[d.id] = true;
      this._radio(eye.guard ? 1.2 : 0.2, () => {
        this.log(`${eye.who}: ${eye.guard ? '“' : ''}Door ${d.id} (${d.name}) is standing open.${eye.guard ? '”' : ''}`);
        this.clues.push({ x: d.x, z: d.z, label: `${d.id} OPEN`, t: this.time, color: '#9fd8ff', dur: 30 });
      });
    }
    // Missing documents (no weight sensor on a desk)
    const M = this.missing;
    if (M && !M.found) {
      const eye = eyes.find(e => e.sees(M.x, M.z, e.guard ? 6 : 8));
      if (eye) {
        M.found = true;
        this._radio(eye.guard ? 1.5 : 0.2, () => {
          this.log(`${eye.who}: ${eye.guard ? '“' : ''}The documents are gone from the ${ROOM_NAME(M.room).toLowerCase()}!${eye.guard ? '”' : ''}`, 'warn');
          this.clues.push({ x: M.x, z: M.z, label: 'DOCS MISSING', t: this.time, color: '#ffd34d', dur: 90 });
        });
      }
    }
  },

  /** Door state as the terminal knows it (contact sensor, camera or guard). */
  _updateDoorKnowledge() {
    // The door itself never blocks the view of the door.
    const angles = id => ({ ...this.doorAngle, [id]: 90 });
    const viewers = [];
    for (const c of layout.cameras) if (this._camLive(c.id)) viewers.push((x, z, id) => {
      const dx = x - c.x, dz = z - c.z, d = Math.hypot(dx, dz);
      if (d > c.range) return false;
      let diff = Math.atan2(dz, dx) - this.camYaw[c.id]; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      return Math.abs(diff) < THREE.MathUtils.degToRad(c.fov / 2) + 0.1 && !segmentBlocked(c.x, c.z, x, z, angles(id));
    });
    for (const g of this._activeGuards()) viewers.push((x, z, id) => Math.hypot(x - g.x, z - g.z) < 8 && !segmentBlocked(g.x, g.z, x, z, angles(id)));
    for (const d of layout.doors) {
      const known = SENSOR_DOORS.includes(d.id) || this.world.doors[d.id]?.keycard || viewers.some(v => v(d.x, d.z, d.id));
      if (known) this.doorKnown[d.id] = { angle: this.doorAngle[d.id] || 0, t: this.time };
    }
  },

  // ---------------------------------------------------------------------------
  // The Thief's hands on the building
  // ---------------------------------------------------------------------------
  _onTamper(m) {
    if (!this.live) return;
    if (m.kind === 'switch') {
      const l = layout.lights.find(x => x.id === m.id);
      if (!l || this.blackoutT > 0) return;
      const sw = SWITCHES.find(s => s.light === l.id);
      this.setLight(l.id, !!m.on, { free: true, quiet: true });
      if (m.on) delete this.lightTamper[l.id]; else this.lightTamper[l.id] = this.time;   // a guard may notice and put it right
      // A local switch on a timed circuit: the BMS notices the state change.
      this.log(`LIGHTING: ${l.id} ${ROOM_NAME(l.room)} switched ${m.on ? 'ON' : 'OFF'} at the wall panel (local override)`, 'warn');
      this.pings.push({ x: sw?.x ?? l.x, z: sw?.z ?? l.z, t: this.time, label: 'LOCAL SWITCH', color: '#ffe27a' });
      this.events.push({ t: this.time, type: 'sensor', x: l.x, z: l.z });
      this.lastNoiseT = this.time;
    } else if (m.kind === 'radio') {
      const R = RADIOS.find(x => x.id === m.id);
      if (!R) return;
      this._setRadio(R.id, !!m.on, 'thief');
      if (m.on) {
        this.log(`ACOUSTIC: continuous speech source — ${ROOM_NAME(R.room)} (unscheduled)`, 'warn');
        this.pings.push({ x: R.x, z: R.z, t: this.time, label: 'AUDIO SOURCE', color: '#ffb347' });
        this.events.push({ t: this.time, type: 'sensor', x: R.x, z: R.z, label: 'A radio was switched on' });
        this.lastNoiseT = this.time;
      }
    } else if (m.kind === 'breaker') {
      const b = layout.breakers.find(x => x.id === m.id);
      if (!b) return;
      this.setCircuit(b.id, !!m.on, { by: 'panel' });
    }
  },

  /** A whole circuit: its lights and the sensors on it. */
  setCircuit(id, on, { by = 'terminal' } = {}) {
    const b = layout.breakers.find(x => x.id === id);
    this.circuit[id] = on;
    layout.lights.filter(l => l.breaker === id).forEach(l => this.setLight(l.id, on, { free: true, quiet: true }));
    this.world.setCircuit(id, on);
    this.send({ t: MSG.CIRCUIT, id, on });
    const sensors = BREAKER_SENSORS[id].join(', ');
    if (by === 'panel') {
      this.log(`POWER: ${b.name} ${on ? 'RESTORED' : 'TRIPPED'} at the distribution panel — SECURITY OFFICE${on ? '' : ` · sensors ${sensors} offline`}`, 'warn');
      this.pings.push({ x: b.x, z: b.z, t: this.time, label: 'PANEL', color: '#ffe27a', dur: 5 });
      this.events.push({ t: this.time, type: 'sensor', x: b.x, z: b.z });
      for (const g of this._activeGuards()) g.hear(b.x, b.z, 14);
      this.lastNoiseT = this.time;
    } else this.log(`${b.name} ${on ? 'RESTORED' : 'KILLED'}${on ? '' : ` — sensors ${sensors} offline too`}`, on ? '' : 'warn');
  },

  /** Junction box: lid off (tamper pulse), then a looped recording on the line. */
  _onSplice(m) {
    const c = layout.cameras.find(x => x.id === m.id);
    if (!c || !this.live) return;
    if (m.phase === 'open') {
      if (Math.random() < 0.5) this.log(`CCTV BUS: ${c.id} line impedance fluctuation`, 'sys');
      return;
    }
    // The loop: a moment of signal loss, then yesterday's empty corridor.
    const f = this.feeds.find(x => x.def.id === c.id);
    if (f) {
      const hidden = this.proxy.body.visible;
      this.proxy.body.visible = false;
      delete this.camLoop[c.id];              // render a clean frame first
      this._renderFeed(f, { clean: true });
      this.proxy.body.visible = hidden;
      const img = document.createElement('canvas'); img.width = f.ctx.canvas.width; img.height = f.ctx.canvas.height;
      img.getContext('2d').drawImage(f.ctx.canvas, 0, 0);
      f.loopImg = img;
      f.lossT = 0.8;
    }
    this.camLoop[c.id] = LOOP_TIME;
    this.log(`CCTV BUS: VOLTAGE DROP on ${c.id} line (0.4 s) — signal recovered`, 'sys');
    this.events.push({ t: this.time, type: 'jam', x: c.x, z: c.z });
  },

  // ---------------------------------------------------------------------------
  // Sector lockdown (replaces the building-wide one)
  // ---------------------------------------------------------------------------
  lockdown(sector = 'west') {
    if (!this.live || this.lockdownUsed || !this.spend(CFG.COST.lockdown)) return;
    const S = SECTORS[sector];
    this.lockdownUsed = true;
    this.lockdownTime = CFG.LOCKDOWN_DURATION;
    this.lockSector = sector;
    this.lockdownDoors = S.doors.filter(id => !this.locks[id]);
    this.lockdownDoors.forEach(d => this.setLock(d, true, { force: true }));
    this.send({ t: MSG.TRAP, id: 'lockdown', sector });
    const other = SECTORS[otherSector(sector)];
    for (const id of other.cams) { this.camDown[id] = 'lockdown'; this._sendCam(id, true); }
    this.log(`LOCKDOWN — ${S.name} sealed for ${CFG.LOCKDOWN_DURATION} s. Maglock bus overload: ${other.name} CCTV (${other.cams.join(', ')}) OFFLINE.`, 'warn');
    audio.blip(120, 0.08, 0.4);
  },

  // ---------------------------------------------------------------------------
  // Command line
  // ---------------------------------------------------------------------------
  _bindCommandLine() {
    const input = document.getElementById('ov-cmd');
    if (!input || input._bound) return;
    input._bound = true;
    this.cmdHist = [];
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        const v = input.value.trim();
        input.value = '';
        if (v) { this.cmdHist.push(v); this._histI = this.cmdHist.length; this.runCommand(v); }
      } else if (e.key === 'ArrowUp' && this.cmdHist.length) { this._histI = Math.max(0, (this._histI ?? this.cmdHist.length) - 1); input.value = this.cmdHist[this._histI]; e.preventDefault(); }
      else if (e.key === 'ArrowDown' && this.cmdHist.length) { this._histI = Math.min(this.cmdHist.length, (this._histI ?? 0) + 1); input.value = this.cmdHist[this._histI] || ''; e.preventDefault(); }
      else if (e.key === 'Escape') input.blur();
    });
  },

  _findRoom(word) {
    if (!word) return null;
    const w = word.toUpperCase();
    return layout.rooms.find(r => r.id.toUpperCase() === w) || layout.rooms.find(r => r.name.toUpperCase().startsWith(w))
      || layout.rooms.find(r => r.name.toUpperCase().includes(w));
  },

  /** Parse and run one terminal command. Returns the reply text. */
  runCommand(text) {
    const words = text.toUpperCase().split(/\s+/).filter(Boolean);
    const [cmd, a, b, c] = words;
    const rest = words.slice(1).join(' ');
    const out = msg => { this.log(`> ${text.toUpperCase()}`, 'cmd'); if (msg) this.log(msg, 'sys'); return msg; };
    const room = w => this._findRoom(w);
    const door = w => doorById[w];
    const live = this.live;
    switch (cmd) {
      case 'HELP': case '?':
        return out('LOCK|UNLOCK <door> · LIGHT <Lx|room> ON|OFF · BREAKER A|B ON|OFF · CAM <Cx> LEFT|RIGHT|SWEEP|STOP|ON|OFF · VIEW <Cx|G> · PAGE GUARD <room> · SWEEP <room> · HOLD <room>|ROAM · PING <room> · GAS <room> · HVAC CYCLE <room> · LOCKDOWN WEST|EAST · ALARM · BLACKOUT · BACKUP · DELAY SHIFT · CANCEL DELIVERY · STATUS · SCHEDULE');
      case 'LOCK': case 'UNLOCK': {
        const d = door(a); if (!d) return out(`ERR: no door "${a || ''}"`);
        out(); this.setLock(d.id, cmd === 'LOCK'); return '';
      }
      case 'LIGHT': case 'LIGHTS': {
        const l = layout.lights.find(x => x.id === a) || layout.lights.find(x => x.room === room(a)?.id);
        if (!l) return out(`ERR: no light "${a || ''}"`);
        const on = b ? b === 'ON' : !this.lights[l.id];
        out(); this.setLight(l.id, on); return '';
      }
      case 'BREAKER': {
        const br = layout.breakers.find(x => x.id === a); if (!br) return out('ERR: BREAKER A|B ON|OFF');
        if (!live || this.blackoutT > 0) return out('ERR: not now');
        out(); if (this.spend(CFG.COST.breaker)) this.setCircuit(br.id, b ? b === 'ON' : !this.circuit[br.id]); return '';
      }
      case 'CAM': {
        const cam = layout.cameras.find(x => x.id === a); if (!cam) return out(`ERR: no camera "${a || ''}"`);
        out();
        if (b === 'LEFT') this.turnCamera(cam.id, -0.22); else if (b === 'RIGHT') this.turnCamera(cam.id, 0.22);
        else if (b === 'SWEEP') this.setSweep(cam.id, true); else if (b === 'STOP') this.setSweep(cam.id, false);
        else if (b === 'ON' || b === 'OFF') { this.camOn[cam.id] = b === 'ON'; this._sendCam(cam.id, true); }
        else this.watchFeed(cam.id);
        return '';
      }
      case 'VIEW': case 'WATCH': {
        const id = a === 'G' || a === 'BODYCAM' || a === 'GUARD' ? 'G' : layout.cameras.find(x => x.id === a)?.id;
        if (!id) return out('ERR: VIEW <C1..C5|G>');
        out(); this.watchFeed(id); return '';
      }
      case 'PAGE': case 'SEND': {
        const r = room(a === 'GUARD' ? b : a); if (!r || r.crawl) return out('ERR: PAGE GUARD <room>');
        out(); this.dispatchGuard(r.id); return '';
      }
      case 'SWEEP': { const r = room(a); if (!r || !SWEEP_ROOMS.includes(r.id)) return out('ERR: SWEEP <room>'); out(); this.sweepNow(r.id); return ''; }
      case 'HOLD': { const r = room(a); if (!r || r.crawl) return out('ERR: HOLD <room>'); out(); this.setHold(r.id); return ''; }
      case 'ROAM': out(); this.setHold(null); return '';
      case 'PING': { const r = room(a); if (!r) return out('ERR: PING <room>'); out(); this.ping(r.id); return ''; }
      case 'GAS': { const r = room(a); if (!r || !layout.vents.some(v => v.room === r.id)) return out('ERR: GAS <room>'); out(); this.gasRoom(r.id); return ''; }
      case 'HVAC': { const r = room(a === 'CYCLE' ? b : a); if (!r || !this.hvac[r.id]) return out('ERR: HVAC CYCLE <room>'); out(); this.hvacCycle(r.id); return ''; }
      case 'LOCKDOWN': { const s = a === 'EAST' ? 'east' : a === 'WEST' ? 'west' : null; if (!s) return out('ERR: LOCKDOWN WEST|EAST'); out(); this.lockdown(s); return ''; }
      case 'ALARM': out(); this.alarm(); return '';
      case 'BLACKOUT': out(); this.blackout(); return '';
      case 'BACKUP': out(); this.callBackup(); return '';
      case 'DELAY': out(); this.delayShift(); return '';
      case 'CANCEL': out(); this.cancelDelivery(); return '';
      case 'SCHEDULE': case 'SCHED':
        return out(this.sched.map(r => `${clockText(timeAtClock(r.at))} ${r.label}${r.started ? ' ✔' : ''}`).join(' · '));
      case 'STATUS': {
        const locked = layout.doors.filter(d => this.locks[d.id]).map(d => d.id).join(',') || 'none';
        const cams = layout.cameras.map(c => `${c.id}:${this._camLive(c.id) ? 'OK' : 'DOWN'}`).join(' ');
        return out(`POWER ${Math.floor(this.power)} · CIRCUIT A ${this.circuit.A ? 'ON' : 'OFF'} B ${this.circuit.B ? 'ON' : 'OFF'} · LOCKED ${locked} · ${cams} · GUARD ${this.guard.state.toUpperCase()} (${ROOM_NAME(this.guard.room)})`);
      }
      default:
        return out(`ERR: unknown command "${cmd}". Type HELP.${rest ? '' : ''}`);
    }
  },

  // ---------------------------------------------------------------------------
  // Blueprint: sensor nodes, readings, clues, alerts (no Thief marker)
  // ---------------------------------------------------------------------------
  _drawRealism(g, X, Z, s) {
    const fs = Math.max(8, s * 0.24);
    g.font = `${fs}px monospace`;
    // HVAC readings per room (dim; amber when out of band)
    for (const id in this.hvac) {
      const r = roomById[id], H = this.hvac[id];
      const off = Math.abs(H.temp - HVAC_BASE.temp) > HVAC_ALERT.temp || Math.abs(H.dp) > HVAC_ALERT.dp;
      g.fillStyle = off ? 'rgba(255,184,77,0.9)' : 'rgba(140,235,255,0.28)';
      g.textAlign = 'left';
      g.fillText(`${H.temp.toFixed(1)}° ${H.dp >= 0 ? '+' : ''}${H.dp.toFixed(1)}Pa`, X(r.x0) + 4, Z(r.z0) + fs);
    }
    g.textAlign = 'center';
    // Decibel meters
    for (const m of DB_METERS) {
      const M = this.db[m.id];
      const k = clamp((M.lvl - 30) / 50, 0, 1), hot = M.lvl > DB_ALERT;
      g.fillStyle = 'rgba(0,0,0,0.6)'; g.fillRect(X(m.x) - 0.9 * s, Z(m.z) - 0.22 * s, 1.8 * s, 0.44 * s);
      g.fillStyle = hot ? '#ff5a5a' : k > 0.35 ? '#ffd34d' : '#3dff7a';
      g.fillRect(X(m.x) - 0.88 * s, Z(m.z) - 0.2 * s, 1.76 * s * k, 0.4 * s);
      g.fillStyle = '#fff'; g.fillText(`${m.id} ${Math.round(M.lvl)}dB`, X(m.x), Z(m.z - 0.45));
    }
    // Junction boxes (CCTV line) — a looped line looks perfectly healthy here.
    g.fillStyle = 'rgba(160,180,190,0.6)';
    for (const j of layout.junctions) g.fillRect(X(j.x) - 2, Z(j.z) - 2, 4, 4);
    // Camera node alarms + what the watched feeds show
    for (const c of layout.cameras) {
      const lx = X(c.x - (c.x > 30 ? 1.6 : -1.6)), lz = Z(c.z + (c.z < 7 ? 1.4 : -1.4));
      if (this.seenBy.includes(c.id)) {
        g.fillStyle = Math.sin(this.time * 10) > 0 ? '#ff4040' : '#ffd0d0';
        g.font = `bold ${fs}px monospace`; g.fillText(`${c.id}: INTRUDER`, lx, lz); g.font = `${fs}px monospace`;
      } else if (this.figures[c.id]?.length) {
        const f = this.figures[c.id], n = f.filter(x => x === 'PERSON').length;
        g.fillStyle = '#ffffff';
        g.fillText(`${c.id}: ${n ? n + ' PERSON' + (n > 1 ? 'S' : '') : ''}${f.includes('ANIMAL') ? (n ? ' + ' : '') + 'ANIMAL' : ''}${f.includes('GLARE') ? ' GLARE' : ''}`, lx, lz);
      } else if (this.time - (this.camAlarm[c.id] ?? -99) < 6) {
        g.fillStyle = Math.sin(this.time * 8) > 0 ? '#ffb84d' : '#a06010';
        g.fillText(`${c.id}: VMD`, lx, lz);
      } else if (this.camDown[c.id]) { g.fillStyle = '#ff6a6a'; g.fillText(`${c.id}: SWITCH OFFLINE`, lx, lz); }
    }
    // Room alert: an identified intruder / a report names a ROOM, not a position
    const A = this.roomAlert;
    if (A && A.room && this.time - A.t < 20) {
      const r = roomById[A.room], k = (this.time - A.t) / 20;
      const fresh = this.time - A.t < 1.5;
      g.strokeStyle = `rgba(255,70,70,${fresh ? 0.6 + 0.4 * Math.sin(this.time * 12) : 0.7 * (1 - k)})`; g.lineWidth = 3;
      g.strokeRect(X(r.x0) + 2, Z(r.z0) + 2, (r.x1 - r.x0) * s - 4, (r.z1 - r.z0) * s - 4); g.lineWidth = 1;
      g.fillStyle = `rgba(255,90,90,${1 - k * 0.7})`; g.font = `bold ${fs * 1.1}px monospace`;
      g.fillText(`${fresh ? 'INTRUDER' : 'LAST REPORT'} · ${A.by} · ${Math.floor(this.time - A.t)}s`, X((r.x0 + r.x1) / 2), Z((r.z0 + r.z1) / 2));
      g.font = `${fs}px monospace`;
    }
    // Clues reported by guards / cameras
    for (const c of this.clues) {
      const k = (this.time - c.t) / (c.dur || 45);
      g.globalAlpha = 1 - k * 0.8; g.fillStyle = c.color;
      g.beginPath(); g.arc(X(c.x), Z(c.z), 0.18 * s, 0, Math.PI * 2); g.fill();
      g.fillText(c.label, X(c.x), Z(c.z - 0.45));
      g.globalAlpha = 1;
    }
    // Delivery: the dock is open
    if (this.deliveryOn) { const e = entranceById.dock.exit; g.fillStyle = '#ffd34d'; g.fillText('DELIVERY · SHUTTER UP', X((e.x0 + e.x1) / 2), Z(e.z1 + 0.6)); }
    // Sector lockdown shading
    if (this.lockSector && this.lockdownTime > 0) {
      g.fillStyle = 'rgba(255,60,60,0.07)';
      const west = this.lockSector === 'west';
      g.fillRect(X(west ? 0 : 24), Z(0), 24 * s, 30 * s);
    }
  },

  /** Door drawn from what the terminal knows. */
  _drawDoorKnown(g, d, X, Z, s, color) {
    const K = this.doorKnown[d.id] || { angle: 0, t: -99 };
    const stale = this.time - K.t > 2.5 && !SENSOR_DOORS.includes(d.id);
    const h = doorHinge(d), dir = doorDir(d, K.angle);
    g.globalAlpha = stale ? 0.45 : 1;
    g.strokeStyle = color;
    g.beginPath(); g.moveTo(X(h.x), Z(h.z)); g.lineTo(X(h.x + dir.x * DOOR_W), Z(h.z + dir.z * DOOR_W)); g.stroke();
    g.globalAlpha = 1;
    // Contact sensor dot
    if (SENSOR_DOORS.includes(d.id)) { g.fillStyle = K.angle > 3 ? '#ff9a3d' : '#3dff7a'; g.beginPath(); g.arc(X(d.x), Z(d.z), 0.12 * s, 0, Math.PI * 2); g.fill(); }
    return stale;
  },
};
