// =============================================================================
// security.js — how the building behaves like a real site at night.
//
//   soundDistance()  how far a noise "really" is: it travels round through
//                    doorways (closed doors muffle it) or straight through
//                    walls (which muffle it a lot more). Replaces a plain radius.
//   floorLoudness()  carpet swallows footsteps, metal grating rings, big rooms echo.
//   nightClock()     one clock for the whole night: 01:30 → 05:00 (cleaners).
//   SecuritySystem   Overseer mixin (HOST):
//     * building ALERT LEVEL (ROUTINE → WARY → ALERT → MANHUNT). It only ever
//       goes up during a round. Guards are sharper, take no breaks and sweep
//       more often as it rises.
//     * radio CHECK-INS on a schedule. A guard on the phone or in the toilet
//       may miss one; two misses and control raises the level and rings them.
//     * guard REPORTS: a door that has changed since they last saw it, an
//       empty plinth, wet footprints.
//     * the MONITORING CENTRE: signals → verify → call the keyholder → police
//       dispatched with a realistic delay. The Overseer stands in for the
//       centre and can VERIFY a signal on camera to skip the phone call.
//     * the NIGHT: a shift change at 03:00 (a fresh, sharp guard; a gap while
//       they swap), a delivery truck at the dock at 04:00, cleaners at 05:00.
//     * IDENTIFICATION: a clear look on camera (or a guard up close in light)
//       captures the Thief's face. Used by the debrief and the score.
// =============================================================================
import { layout, roomAt, roomById, wallSegments, DOOR_W, doorById } from './world.js';
import { CFG, MSG } from './state.js';
import { audio } from './audio.js';
import { Footprints } from './evidence.js';
import { SWITCHES, RADIOS } from './realism.js';

// ---- Sound ------------------------------------------------------------------
const WALL_PENALTY = 9;      // metres added per wall a sound goes straight through
const CLOSED_DOOR = 4;       // metres added per closed door it passes

let _portals = null;
/** Doorways + open corridor corners, as points joining two rooms. */
function portals() {
  if (_portals) return _portals;
  const out = [];
  for (const d of layout.doors) if (d.rooms[0] !== d.rooms[1]) out.push({ x: d.x, z: d.z, rooms: d.rooms, door: d.id });
  for (const o of layout.openings) {
    const mid = (o.from + o.to) / 2;
    const x = o.axis === 'x' ? mid : o.at, z = o.axis === 'x' ? o.at : mid;
    const a = o.axis === 'x' ? roomAt(x, z - 0.3) : roomAt(x - 0.3, z);
    const b = o.axis === 'x' ? roomAt(x, z + 0.3) : roomAt(x + 0.3, z);
    if (a && b && a !== b) out.push({ x, z, rooms: [a.id, b.id] });
  }
  return (_portals = out);
}

function crosses(ax, az, bx, bz, cx, cz, dx, dz) {
  const d = (bx - ax) * (dz - cz) - (bz - az) * (dx - cx);
  if (Math.abs(d) < 1e-9) return false;
  const t = ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) / d;
  const u = ((cx - ax) * (bz - az) - (cz - az) * (bx - ax)) / d;
  return t > 0 && t < 1 && u > 0 && u < 1;
}

/**
 * Effective distance a sound travels from A to B, in metres. Inside one room
 * it's the straight line. Otherwise the cheaper of: round through doorways
 * (each closed door adds CLOSED_DOOR) or straight through walls (each adds
 * WALL_PENALTY).
 */
export function soundDistance(ax, az, bx, bz, doorAngles = {}) {
  const direct = Math.hypot(bx - ax, bz - az);
  const ra = roomAt(ax, az), rb = roomAt(bx, bz);
  if (ra && rb && ra === rb) return direct;
  // Straight through walls / closed doors
  let walls = 0;
  for (const s of wallSegments()) if (crosses(ax, az, bx, bz, s.x0, s.z0, s.x1, s.z1)) walls++;
  let doors = 0;
  for (const d of layout.doors) {
    if (d.bars || (doorAngles[d.id] || 0) >= 20) continue;
    const h = DOOR_W / 2;
    const hit = d.axis === 'x' ? crosses(ax, az, bx, bz, d.x - h, d.z, d.x + h, d.z) : crosses(ax, az, bx, bz, d.x, d.z - h, d.x, d.z + h);
    if (hit) doors++;
  }
  const through = direct + walls * WALL_PENALTY + doors * CLOSED_DOOR;
  if (!ra || !rb) return through;
  // Round through the doorways (Dijkstra over portals)
  const P = portals();
  const pen = p => (p.door && !doorById[p.door].bars && (doorAngles[p.door] || 0) < 20 ? CLOSED_DOOR : 0);
  const cost = P.map(p => (p.rooms.includes(ra.id) ? Math.hypot(p.x - ax, p.z - az) + pen(p) : Infinity));
  const done = new Uint8Array(P.length);
  let best = through;
  for (;;) {
    let k = -1;
    for (let i = 0; i < P.length; i++) if (!done[i] && cost[i] < (k < 0 ? Infinity : cost[k])) k = i;
    if (k < 0 || cost[k] >= best) break;
    done[k] = 1;
    const p = P[k];
    if (p.rooms.includes(rb.id)) best = Math.min(best, cost[k] + Math.hypot(bx - p.x, bz - p.z));
    for (let i = 0; i < P.length; i++) {
      if (done[i] || !P[i].rooms.some(r => p.rooms.includes(r))) continue;
      const c = cost[k] + Math.hypot(P[i].x - p.x, P[i].z - p.z) + pen(P[i]);
      if (c < cost[i]) cost[i] = c;
    }
  }
  return best;
}

/** How loud footsteps are on this spot's floor (1 = concrete). Big rooms carry further. */
export function floorLoudness(x, z) {
  const r = roomAt(x, z);
  if (!r) return 1;
  const f = { carpet: 0.55, concrete: 1, tile: 1.1, metal: 1.35 }[r.floor] ?? 1;
  return f * (r.reverb === 'large' ? 1.15 : r.reverb === 'dead' ? 0.85 : 1);
}

// ---- The night ---------------------------------------------------------------
export const NIGHT = {
  START: 1.5 * 3600,          // 01:30 when the round goes live
  RATE: 35,                   // game seconds per real second (6:00 → 3.5 h)
  SHIFT: 3 * 3600,            // 03:00 shift change
  TRUCK: 4 * 3600,            // 04:00 delivery at the loading dock
  CLEANERS: 5 * 3600,         // 05:00 the cleaners arrive
};
/** Clock time (seconds after midnight) at `t` seconds into the live round. */
export const nightSeconds = t => NIGHT.START + Math.max(0, t) * NIGHT.RATE;
/** Live-round seconds at which the clock reads `clock`. */
export const nightAt = clock => (clock - NIGHT.START) / NIGHT.RATE;
/** "03:12" (or with seconds). */
export function nightClock(t, secs = false) {
  const s = Math.floor(nightSeconds(t)), p = n => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600) % 24)}:${p(Math.floor(s / 60) % 60)}${secs ? ':' + p(s % 60) : ''}`;
}

export const ALERT_NAMES = ['ROUTINE', 'WARY', 'ALERT', 'MANHUNT'];
const CHECKIN_EVERY = [50, 40, 30, 25];
export const SWEEP_SCALE = [1, 0.85, 0.7, 0.55];

// Monitoring centre timings (seconds)
const MC_RECEIVE = 6;        // signal → operator looks at it
const MC_CALL = 14;          // phoning the keyholder
const POLICE_ETA = [70, 90]; // dispatch → police on site
const MC_DISPATCH_WEIGHT = 1;
const OVERSEER_SIGNAL_CAP = 0.5;   // the Overseer's own alarms can't prove a break-in alone
const VERIFY_WINDOW = 20;    // seconds: a visual sighting this recent lets the Overseer verify

const rnd = (a, b) => a + Math.random() * (b - a);

export const SecuritySystem = {
  // ---------------------------------------------------------------------------
  _initSecurity() {
    const m = this.match;
    this.heat = (m?.heat && m.heat[this._thiefPlayer?.() ?? 'A']) || 0;
    this.alertLvl = this.heat >= 3 ? 1 : 0;
    this.mc = null;                  // monitoring-centre call in progress
    this.dispatched = false;
    this.checkinT = CHECKIN_EVERY[this.alertLvl];
    this.checkin = null;             // { t, guards: [{g, answerT, result}] }
    this.nightDone = {};             // which night events already happened
    this.reliefT = 0;
    this.identified = false; this.camExposure = 0; this.identBy = null;
    this.reports = [];
    this.doorGuardT = {};            // last time a guard opened each door
    if (!this.prints) this.prints = new Footprints(this.scene, this.world.puddles || []);
    this.prints.clear();
    for (const g of this.guards) { g.alertLevel = this.alertLvl; g.heat = this.heat; g.shiftStart = 0; g.offShift = false; g.missed = 0; }
    if (this.heat) this.log(`HEAT ${this.heat}: recent break-ins in the area. Guards have been briefed${this.alertLvl ? ' — building starts WARY' : ''}.`, 'warn');
  },

  /** Raise the building's alert level (never lowers during a round). */
  _raiseAlert(level, reason) {
    level = Math.min(3, level);
    if (level <= this.alertLvl) return;
    this.alertLvl = level;
    for (const g of this.guards) { g.alertLevel = level; g.startle = 1; if (level >= 2) g.endActivity?.(); }
    this.log(`BUILDING STATUS: ${ALERT_NAMES[level]} — ${reason}`, 'warn');
    this.checkinT = Math.min(this.checkinT, CHECKIN_EVERY[level]);
    this.sweepT = Math.min(this.sweepT, CFG.SWEEP_EVERY * SWEEP_SCALE[level]);
    this.events.push({ t: this.time, type: 'alert', label: `Building status raised to ${ALERT_NAMES[level]}: ${reason}` });
    audio.blip(600 + level * 200, 0.05, 0.12);
  },

  // ---------------------------------------------------------------------------
  // Monitoring centre
  // ---------------------------------------------------------------------------
  /**
   * An alarm signal reaches the monitoring centre. `weight` is how convincing
   * it is; together the signals in one call need weight 1 for police dispatch.
   */
  _signal(reason, weight, { fromOverseer = false } = {}) {
    if (!this.live || this.dispatched) return;
    if (this.mc?.reasons.includes(reason)) return;   // the same thing again adds nothing
    if (!this.mc) {
      if (weight < 0.25) return;      // a lone sensor blip doesn't start a call
      this.mc = { stage: 'received', t: MC_RECEIVE, weight: 0, own: 0, reasons: [] };
      this.log(`MONITORING CENTRE: signal received — ${reason}.`, 'warn');
      this.events.push({ t: this.time, type: 'signal', label: `Monitoring centre received: ${reason}` });
    } else this.log(`MONITORING CENTRE: further signal — ${reason}.`);
    if (fromOverseer) {
      const add = Math.min(weight, OVERSEER_SIGNAL_CAP - this.mc.own);
      this.mc.own += Math.max(0, add); weight = Math.max(0, add);
    }
    this.mc.weight += weight;
    this.mc.reasons.push(reason);
  },

  /** Overseer button: confirm on camera, skip the phone call. */
  verifyAlarm() {
    const M = this.mc;
    if (!this.live || !M || this.dispatched) return;
    if (!this.lastSeen || this.time - this.lastSeen.t > VERIFY_WINDOW) { this.log('VERIFY needs a sighting in the last 20 s (camera or guard).'); return; }
    if (!this.spend(CFG.COST.verify)) return;
    this.log('MONITORING CENTRE: intrusion verified on video. Skipping the keyholder.', 'warn');
    this._dispatchPolice('visually verified');
  },

  _dispatchPolice(why) {
    if (this.dispatched) return;
    this.dispatched = true;
    this.mc = null;
    const eta = Math.round(rnd(...POLICE_ETA));
    this.log(`POLICE DISPATCHED (${why}). ETA ${eta} s.`, 'warn');
    this.events.push({ t: this.time, type: 'dispatch', label: `Police dispatched (${why}), ETA ${eta} s` });
    this._raiseAlert(3, 'police on the way');
    this.timeLeft = Math.min(this.timeLeft, eta);
    this._securityResponds();
  },

  _updateMonitoring(dt) {
    const M = this.mc;
    if (!M || !this.live) return;
    M.t -= dt;
    if (M.t > 0) return;
    if (M.stage === 'received') {
      M.stage = 'calling'; M.t = MC_CALL;
      this.log('MONITORING CENTRE: calling the keyholder…');
    } else if (M.stage === 'calling') {
      if (M.weight >= MC_DISPATCH_WEIGHT) {
        this.log('KEYHOLDER: “That’s not right. Send someone.”', 'warn');
        this._dispatchPolice(M.reasons[0]);
      } else {
        this.log(`KEYHOLDER: “Probably a fault again.” Stood down (${Math.round(M.weight * 100)}% confidence).`);
        this.events.push({ t: this.time, type: 'signal', label: 'Keyholder stood the alarm down' });
        this.mc = null;
        this._raiseAlert(1, 'alarm stood down, guards told to keep an eye out');
      }
    }
  },

  // ---------------------------------------------------------------------------
  // Radio check-ins
  // ---------------------------------------------------------------------------
  _updateCheckins(dt) {
    if (!this.live) return;
    if (!this.checkin) {
      this.checkinT -= dt;
      if (this.checkinT > 0) return;
      const gs = this._activeGuards();
      if (!gs.length) { this.checkinT = 10; return; }
      this.checkin = { t: 0, retry: false, list: gs.map(g => ({ g, at: rnd(1.2, 3.2), done: false })) };
      this.log('CONTROL: “Radio check, all units.”');
      return;
    }
    const C = this.checkin;
    C.t += dt;
    for (const e of C.list) {
      if (e.done || C.t < e.at) continue;
      e.done = true;
      const g = e.g;
      if (!g.active) continue;
      const res = g.answerRadio();
      if (res === 'ok') {
        g.missed = 0;
        this._guardBark(g, g.state === 'chase' ? 'chase' : 'checkin');
      } else {
        g.missed = (g.missed || 0) + 1;
        this.log(`CONTROL: no answer from ${g.name}${g.missed > 1 ? ' — AGAIN' : ''}.`, 'warn');
        this.events.push({ t: this.time, type: 'checkin', label: `${g.name} missed a radio check-in` });
        if (g.missed >= 2) {
          g.endActivity();
          g.missed = 0;
          this._guardBark(g, 'sorry');
          this._raiseAlert(1, `${g.name} unresponsive on the radio`);
          this._signal(`${g.name} not answering`, 0.3);
        }
      }
    }
    if (C.list.every(e => e.done)) {
      const missed = C.list.some(e => e.g.missed > 0);
      this.checkin = null;
      this.checkinT = missed ? 12 : CHECKIN_EVERY[this.alertLvl];   // missed: control tries again soon
    }
  },

  // ---------------------------------------------------------------------------
  // The night's schedule
  // ---------------------------------------------------------------------------
  _updateNight(dt) {
    if (!this.live) return;
    const t = this.time, G = this.guards[0];
    // 03:00 shift change: the night guard walks out; a fresh one comes in.
    if (!this.nightDone.shift && t >= nightAt(NIGHT.SHIFT) && !this.dispatched && G.active && !['chase', 'hunt'].includes(G.state)) {
      this.nightDone.shift = true;
      this._guardBark(G, 'shiftout');
      this.log(`03:00 SHIFT CHANGE — ${G.name} is clocking off. Relief guard due in ~15 s.`, 'warn');
      this.events.push({ t, type: 'shift', label: 'Shift change: the night guard left' });
      G.endActivity(); G.leave(); G.offShift = true;
    }
    if (G.offShift && !G.active) {
      this.reliefT += dt;
      if (this.reliefT > 15 || this.dispatched) {
        G.offShift = false; this.reliefT = 0;
        const hold = G.holdRoom;
        G.reset('entry');
        G.holdRoom = hold;
        G.name = 'RELIEF GUARD';
        G.active = true; G.startle = 1; G.shiftStart = t; G.alertLevel = this.alertLvl; G.heat = this.heat;
        this._guardBark(G, 'shiftin');
        this.log('RELIEF GUARD on duty — fresh and alert. They don’t know what the last guard saw.', 'warn');
        this.events.push({ t, type: 'shift', label: 'Relief guard came on shift' });
      }
    }
    // 04:00 delivery truck at the dock
    if (!this.nightDone.truck && t >= nightAt(NIGHT.TRUCK)) {
      this.nightDone.truck = true;
      this.log('04:00 DELIVERY — a truck is backing up to the loading dock.', 'warn');
      this.events.push({ t, type: 'truck', label: 'Delivery truck arrived at the dock' });
      this.send({ t: MSG.NIGHT, ev: 'truck', x: 46, z: 29 });
      this.setLight('L13', true, { free: true, quiet: true });
      const g = this._activeGuards().find(x => !['chase', 'hunt'].includes(x.state));
      if (g && !this.dispatched) {
        g.endActivity();
        g.dispatch('dock');
        this.log(`CONTROL: “${g.name}, delivery at the dock. Go and sign for it.”`);
        this._guardBark(g, 'truck');
      }
    }
    // Time sync for the Thief's clock
    this.nightSend = (this.nightSend || 0) - dt;
    if (this.nightSend <= 0) { this.nightSend = 5; this.send({ t: MSG.NIGHT, ev: 'clock', nt: +t.toFixed(1) }); }
  },

  // ---------------------------------------------------------------------------
  // Guard reports + evidence
  // ---------------------------------------------------------------------------
  /** Something a guard noticed: a changed door, an empty plinth, footprints. */
  _guardReport(g, r) {
    const key = r.kind + ':' + (r.id ?? '');
    if (this.reports.some(x => x.key === key && this.time - x.t < 25)) return;
    this.reports.push({ key, t: this.time });
    this.events.push({ t: this.time, type: 'report', x: r.x, z: r.z, label: `${g.name}: ${r.text}` });
    this.pings.push({ x: r.x, z: r.z, t: this.time, label: r.kind === 'prints' ? 'PRINTS' : 'REPORT', color: '#ff8a3d', dur: 6 });
    this.log(`${g.name} REPORTS: ${r.text}`, 'warn');
    this._guardBark(g, 'report_' + r.kind);
    if (r.kind === 'loot') {
      this._raiseAlert(3, 'loot missing');
      this._signal(`${g.name} reports the ${r.name} missing`, 1);
    } else {
      this._raiseAlert(Math.min(2, this.alertLvl + 1), r.kind === 'prints' ? 'wet footprints found' : 'a door has been moved');
      this._signal(`${g.name} reports ${r.kind === 'prints' ? 'footprints' : 'a door disturbed'}`, 0.3);
    }
    if (g.state !== 'chase') g.investigateAt(r.x, r.z);
  },

  /** Context the guards use to notice things (host). */
  _observeCtx() {
    const su = this.setup, spot = su && layout.lootRooms.find(l => l.room === su.lootRoom);
    return {
      now: this.time,
      doorGuardT: this.doorGuardT,
      loot: spot ? layout.loot.map(L => ({ id: L.id, name: L.name, x: spot[L.id][0], z: spot[L.id][2], gone: this.lootState[L.id] !== 'home' })) : [],
      prints: this.prints.list(),
      // lights the Thief switched off, and radios left playing
      tampered: Object.keys(this.lightTamper || {}).filter(id => this.lights[id] === false).map(id => {
        const l = layout.lights.find(x => x.id === id), sw = SWITCHES.find(s => s && s.light === id);
        return l && sw ? { light: id, room: l.room, sw } : null;
      }).filter(Boolean),
      radios: RADIOS.filter(r => this.radios?.[r.id]),
    };
  },

  /** Thief seen clearly on a camera (or by a guard up close in light) → face captured. */
  _updateIdentification(dt, V) {
    if (!V || !this.live || this.identified) return;
    let clear = false, by = null;
    for (const id of this.seenBy) {
      if (id === 'G') continue;
      const c = layout.cameras.find(x => x.id === id);
      const d = Math.hypot(V.x - c.x, V.z - c.z);
      const room = roomAt(V.x, V.z);
      const lit = this.blackoutT <= 0 && room && layout.lights.some(l => l.room === room.id && this.lights[l.id]);
      if ((lit && d < 8) || (c.nv && d < (c.nvRange || 6))) { clear = true; by = c.name || ('CAM ' + id); }
    }
    for (const g of this._activeGuards()) {
      if (!g.sees) continue;
      const room = roomAt(V.x, V.z);
      const lit = this.blackoutT <= 0 && room && layout.lights.some(l => l.room === room.id && this.lights[l.id]);
      if (Math.hypot(V.x - g.x, V.z - g.z) < (lit ? 5 : 2.5)) { clear = true; by = g.name; }
    }
    this.camExposure = clear ? this.camExposure + dt : Math.max(0, this.camExposure - dt * 0.3);
    if (this.camExposure > 1.5) {
      this.identified = true; this.identBy = by;
      this.log(`${by}: clear image of the intruder’s face. IDENTIFIED.`, 'warn');
      this.events.push({ t: this.time, type: 'ident', x: V.x, z: V.z, label: `Face captured by ${by}` });
      this.send({ t: MSG.NIGHT, ev: 'ident', by });
    }
  },

  /** Per-frame host update (called from Overseer._update). */
  _updateSecurity(dt, V) {
    if (!this.live) return;
    this._updateMonitoring(dt);
    this._updateCheckins(dt);
    this._updateNight(dt);
    this._updateIdentification(dt, V);
    for (const g of this.guards) {
      g.alertLevel = this.alertLvl;
      g.fatigue = Math.min(1, Math.max(0, (this.time - (g.shiftStart || 0)) / CFG.ROUND_TIME * 1.6));
    }
    if (V) this.prints.step(V.x, V.z, this.time, { hidden: !!V.hidden, y: this.thief?.y ?? 1.6 });
    this.prints.update(this.time);
  },

  /** What the police will find (debrief + score). */
  _evidence() {
    const ev = [];
    const n = this.prints.count();
    if (n) ev.push(`${n} wet footprint${n > 1 ? 's' : ''}`);
    if (this.stats.picks) ev.push(`tool marks on ${this.stats.picks} lock${this.stats.picks > 1 ? 's' : ''}`);
    if (this.stats.bottles) ev.push('broken glass');
    return ev;
  },
};

