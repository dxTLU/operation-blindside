// =============================================================================
// guard.js — the security guard: the Overseer's avatar in the building.
//
//   NavGrid      0.5 m walkability grid built from the static colliders, with
//                A* pathfinding (8-way, no corner cutting, binary heap) +
//                path smoothing. Crawl spaces (the roof duct) are off-limits.
//   GuardBrain   HOST ONLY. States:
//                  patrol      wander between rooms (or around the HELD room)
//                  dispatched  the Overseer sent it to a room: hurry there,
//                              then search the room
//                  sweep       scripted sweep of a room: walk it, check every
//                              locker / desk — a hidden thief is found
//                  investigate heard a noise: walk to it, look around
//                  chase       saw the Thief: run; touching them = caught
//                Sight: a 70° cone; how far it sees depends on light (room
//                lights, the Thief's flashlight, the guard's own torch),
//                crouching and distance. Shelves, racks and partitions block
//                it; desks and crates hide a crouched thief.
//                Builds "suspicion" before chasing.
//                Human eyes: sharp in the middle, weak at the edges (the
//                periphery only catches movement); eyes need time to adjust
//                to the dark after a lit room.
//                Human ears: better standing still than walking or running.
//                Sound travels through doorways and walls (security.js).
//                Human habits: VIGILANCE sags as the night drags on and
//                snaps back after anything odd. On quiet patrols they take
//                breaks (coffee, the toilet, a phone call), during which they
//                see and hear less and may miss a radio check-in.
//                Memory: they remember doors they've seen and notice when
//                one has changed, an empty plinth, wet footprints → REPORT.
//   buildGuardModel()  the animated 3D guard + torch, used by both clients.
// =============================================================================
import * as THREE from 'three';
import { TUNE } from './tune.js';
import { layout, roomAt, roomById, losBlocked, segmentBlocked, doorById, crawlAt } from './world.js';
import { makeCharacter } from './characters.js';
import { soundDistance } from './security.js';

const CELL = 0.5;
const GUARD_R = 0.38;            // clearance kept from walls when pathing
export const GUARD_SPEED = { patrol: 1.3, dispatched: 2.4, sweep: 1.5, investigate: 1.9, search: 1.2, chase: 3.5, hunt: 3.0, leaving: 2.0, break: 1.1, shift: 1.6, fixup: 1.5 };

/** Breaks a bored guard takes on a quiet night. */
export const ROUTINES = {
  coffee: { room: 'sec',     time: [14, 20], label: 'COFFEE' },
  toilet: { room: 'lockers', time: [12, 18], label: 'TOILET' },
  phone:  { room: null,      time: [10, 22], label: 'ON PHONE' },
};
const CENTRAL = 0.35;     // ±20°: full acuity
const PERIPHERAL = 1.0;   // ±57°: movement only, much shorter range
const UNLOCK_TIME = 2.5;           // keys out, find the right one, turn it
/** Rooms a guard patrols / sweeps. */
export const PATROL_ROOMS = layout.rooms.filter(r => r.id !== 'entry' && !r.crawl).map(r => r.id);
export const SWEEP_ROOMS = layout.rooms.filter(r => !r.corridor && !r.crawl && r.id !== 'entry').map(r => r.id);

// -----------------------------------------------------------------------------
// Navigation grid
// -----------------------------------------------------------------------------
export class NavGrid {
  constructor(colliders) {
    const b = layout.bounds;
    this.x0 = b.x0; this.z0 = b.z0;
    this.w = Math.ceil((b.x1 - b.x0) / CELL);
    this.h = Math.ceil((b.z1 - b.z0) / CELL);
    this.walk = new Uint8Array(this.w * this.h);
    const statics = colliders.filter(c => !c.doorId && !c.goldGate);
    for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) {
      const x = this.x0 + (i + 0.5) * CELL, z = this.z0 + (j + 0.5) * CELL;
      let ok = !!roomAt(x, z) && !crawlAt(x, z, 0.6);
      if (ok) for (const c of statics) {
        // inflated box test (all statics are axis-aligned)
        if (Math.abs(x - c.cx) < c.hx + GUARD_R && Math.abs(z - c.cz) < c.hz + GUARD_R) { ok = false; break; }
      }
      this.walk[j * this.w + i] = ok ? 1 : 0;
    }
  }
  cellOf(x, z) { return [Math.floor((x - this.x0) / CELL), Math.floor((z - this.z0) / CELL)]; }
  center(i, j) { return { x: this.x0 + (i + 0.5) * CELL, z: this.z0 + (j + 0.5) * CELL }; }
  ok(i, j) { return i >= 0 && j >= 0 && i < this.w && j < this.h && this.walk[j * this.w + i] === 1; }

  /** Closest walkable cell to (x,z). */
  nearest(x, z) {
    const [ci, cj] = this.cellOf(x, z);
    for (let r = 0; r < 8; r++) for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
      if (this.ok(ci + di, cj + dj)) return [ci + di, cj + dj];
    }
    return [ci, cj];
  }

  /** Straight line walkable? (samples every 0.25 m) */
  clear(a, b) {
    const d = Math.hypot(b.x - a.x, b.z - a.z), n = Math.ceil(d / 0.25);
    for (let k = 1; k < n; k++) {
      const [i, j] = this.cellOf(a.x + (b.x - a.x) * k / n, a.z + (b.z - a.z) * k / n);
      if (!this.ok(i, j)) return false;
    }
    return true;
  }

  /** A* from (ax,az) to (bx,bz). Returns smoothed [{x,z}] or [] if no path. */
  path(ax, az, bx, bz) {
    const [si, sj] = this.nearest(ax, az), [ti, tj] = this.nearest(bx, bz);
    const W = this.w, N = W * this.h, start = sj * W + si, goal = tj * W + ti;
    const g = new Float32Array(N).fill(Infinity), came = new Int32Array(N).fill(-1), closed = new Uint8Array(N);
    const f = new Float32Array(N);
    const hfn = k => Math.hypot((k % W) - ti, Math.floor(k / W) - tj);
    // Binary min-heap of cell indices keyed by f (lazy: stale entries skipped)
    const heap = [];
    const push = k => {
      heap.push(k);
      let i = heap.length - 1;
      while (i > 0) { const p = (i - 1) >> 1; if (f[heap[p]] <= f[k]) break; heap[i] = heap[p]; i = p; }
      heap[i] = k;
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        let i = 0;
        for (;;) {
          const l = i * 2 + 1, r = l + 1;
          let m = i, mv = f[last];
          if (l < heap.length && f[heap[l]] < mv) { m = l; mv = f[heap[l]]; }
          if (r < heap.length && f[heap[r]] < mv) m = r;
          if (m === i) break;
          heap[i] = heap[m]; i = m;
        }
        heap[i] = last;
      }
      return top;
    };
    g[start] = 0; f[start] = hfn(start); push(start);
    while (heap.length) {
      const cur = pop();
      if (closed[cur]) continue;
      if (cur === goal) break;
      closed[cur] = 1;
      const ci = cur % W, cj = Math.floor(cur / W);
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const ni = ci + di, nj = cj + dj;
        if (!this.ok(ni, nj)) continue;
        if (di && dj && (!this.ok(ci + di, cj) || !this.ok(ci, cj + dj))) continue; // no corner cutting
        const nk = nj * W + ni;
        if (closed[nk]) continue;
        const ng = g[cur] + (di && dj ? 1.4142 : 1);
        if (ng < g[nk]) { g[nk] = ng; came[nk] = cur; f[nk] = ng + hfn(nk); push(nk); }
      }
    }
    if (came[goal] === -1 && goal !== start) return [];
    const cells = [];
    for (let k = goal; k !== -1; k = came[k]) cells.push(this.center(k % W, Math.floor(k / W)));
    cells.reverse();
    cells[cells.length - 1] = { x: bx, z: bz };
    // String-pulling: drop points we can walk straight past
    const out = [];
    let anchor = { x: ax, z: az }, k = 0;
    while (k < cells.length) {
      let far = k;
      while (far + 1 < cells.length && this.clear(anchor, cells[far + 1])) far++;
      out.push(cells[far]);
      anchor = cells[far];
      k = far + 1;
    }
    return out;
  }

  /** Random walkable point inside a room. */
  randomIn(roomId) {
    const r = roomById[roomId];
    for (let t = 0; t < 40; t++) {
      const x = r.x0 + 0.8 + Math.random() * (r.x1 - r.x0 - 1.6), z = r.z0 + 0.8 + Math.random() * (r.z1 - r.z0 - 1.6);
      const [i, j] = this.cellOf(x, z);
      if (this.ok(i, j)) return { x, z };
    }
    return this.center(...this.nearest((r.x0 + r.x1) / 2, (r.z0 + r.z1) / 2));
  }
}

// -----------------------------------------------------------------------------
// Guard brain (host only)
// -----------------------------------------------------------------------------
export class GuardBrain {
  /**
   * @param nav   NavGrid
   * @param hooks { onDoor(id), onSpotted(), onCaught(), onCheckHide(hideId) -> bool, onGone(), log(text) }
   * @param opts  { id, start: roomId, name }
   */
  constructor(nav, hooks, opts = {}) {
    this.nav = nav;
    this.hooks = hooks;
    this.id = opts.id || 0;
    this.name = opts.name || 'GUARD';
    this.startRoom = opts.start || 'sec';
    this.holdRoom = null;          // prep choice: null = roam
    this.reset();
  }

  reset(startRoom = this.startRoom) {
    const p = this.nav.randomIn(startRoom);
    this.x = p.x; this.z = p.z; this.yaw = 0;
    this.state = 'patrol';
    this.path = [];
    this.wait = 2;               // seconds standing still (looking around)
    this.lookBase = 0;
    this.suspicion = 0;          // 0..1 → chase at 1
    this.sees = false;
    this.lastSeen = null;        // {x,z,t}
    this.lostFor = 0;
    this.searchLeft = 0;
    this.searchRoom = null;
    this.sweepPts = [];          // remaining sweep waypoints [{x,z,hide?,face?}]
    this.repath = 0;
    this.moving = false;
    this.walkPhase = 0;
    this.time = 0;
    this.openedDoors = {};
    this.active = true;
    // Human factors
    this.startle = 0;            // 1 right after something odd, fades over ~a minute
    this.fatigue = 0;            // 0 fresh → 1 end of a long shift (host sets it)
    this.alertLevel = 0;         // building alert level (host sets it)
    this.heat = 0;               // career heat: guards were briefed
    this.eyes = 0.6;             // dark adaptation: 0 light-adapted, 1 fully dark-adapted
    this.activity = null;        // { kind, t, arrived } a break in progress
    this.routineT = 35 + Math.random() * 30;
    this.memory = {};            // doorId -> { open, t } last time they saw it
    this.lootChecked = {};
    this.obsT = 0;
    this.missed = 0;
    this.doorAngles = {};
    this.fix = null; this.fixT = undefined;   // an errand: switch a light / radio back
    // Memory: what this guard has seen, heard and checked. Shapes where it goes next.
    this.mem = { noises: [], seen: [], rooms: {}, checked: {} };
    this.alert = 0;              // 0..1: jumpy after a sighting, decays over ~50 s
    this.unlockT = 0; this.unlocked = {};
    this.eyeDark = 0; this.dazzle = 0; this.litPrev = null;   // pupils adjusting
    this.shiftLeft = 0;
  }

  /** Remember a place for a while (noises and sightings expire). */
  _remember(list, x, z) {
    list.push({ x, z, t: this.time });
    if (list.length > 6) list.shift();
  }

  /** Next patrol room: drawn to recent noises and sightings, away from rooms just checked. */
  _pickPatrolRoom() {
    const now = this.time, w = {};
    for (const id of PATROL_ROOMS) {
      let v = 1;
      const visited = this.mem.rooms[id];
      if (visited !== undefined && now - visited < 30) v *= 0.25;
      w[id] = v;
    }
    for (const n of this.mem.noises) { const r = roomAt(n.x, n.z)?.id; if (r in w && now - n.t < 45) w[r] += 3; }
    for (const n of this.mem.seen) { const r = roomAt(n.x, n.z)?.id; if (r in w && now - n.t < 90) w[r] += 2; }
    let total = 0; for (const id in w) total += w[id];
    let r = Math.random() * total;
    for (const id in w) { r -= w[id]; if (r <= 0) return id; }
    return PATROL_ROOMS[0];
  }

  /**
   * Lost the thief: check the hiding spots near where they were last seen
   * (they may have ducked into one), nearest first, then resume patrol.
   */
  searchAround(x, z) {
    const room = roomAt(x, z);
    const spots = layout.hides
      .map(h => ({ h, d: Math.hypot(h.x - x, h.z - z) }))
      .filter(o => o.d < 7)
      .sort((a, b) => a.d - b.d).slice(0, 4)
      .map(({ h }) => {
        const d = h.type === 'desk' ? 1.1 : 0.85;
        return { x: h.x + Math.cos(h.face) * d, z: h.z + Math.sin(h.face) * d, hide: h.id, face: h.face + Math.PI };
      });
    if (!room || !spots.length) { this.state = 'investigate'; this.searchLeft = 6; this.goTo(x, z); return; }
    this.state = 'sweep';
    this.searchRoom = room.id;
    this.sweepPts = spots;
    this.sweepHold = 0;
    this.goTo(spots[0].x, spots[0].z);
  }

  /** 0.35..1: how sharp this guard is right now. */
  get vigilance() {
    const base = 1 - 0.5 * this.fatigue + 0.2 * this.alertLevel + 0.05 * this.heat;
    return Math.max(0.35, Math.min(1, Math.max(base, this.startle)));
  }

  /** Something odd happened: wide awake again, break over. */
  rouse() { this.startle = 1; this.endActivity(); }

  endActivity() {
    if (!this.activity) return;
    this.activity = null;
    if (this.state === 'break') { this.state = 'patrol'; this.path = []; this.wait = 0.3; }
  }

  /** Radio check-in: 'ok' or 'miss' (on the phone / in the toilet, sometimes). */
  answerRadio() {
    const a = this.activity?.arrived && this.activity.kind;
    if (a === 'phone' && Math.random() < 0.6) return 'miss';
    if (a === 'toilet' && Math.random() < 0.7) return 'miss';
    if (this.fatigue > 0.7 && !a && Math.random() < 0.15) return 'miss';   // dozing off
    return 'ok';
  }

  /** Go and look at a spot (a report, a noise). */
  investigateAt(x, z) {
    this.endActivity();
    this.state = 'investigate';
    this.searchLeft = 6;
    this.goTo(x, z);
  }

  _startRoutine() {
    const f = this.fatigue;
    const w = { coffee: 1 + f, toilet: 0.7, phone: 0.6 + f * 1.4 };
    let r = Math.random() * (w.coffee + w.toilet + w.phone), kind = 'coffee';
    for (const k in w) { if ((r -= w[k]) <= 0) { kind = k; break; } }
    const R = ROUTINES[kind];
    this.activity = { kind, t: R.time[0] + Math.random() * (R.time[1] - R.time[0]), arrived: !R.room };
    this.state = 'break';
    if (R.room) { const p = this.nav.randomIn(R.room); this.goTo(p.x, p.z); }
    else { this.path = []; this.lookBase = this.yaw; }
    this.hooks.onRoutine?.(this, kind);
  }

  /** Shift change: walk to the security office and hand over for `secs`. */
  handover(secs = 30) {
    if (this.state === 'chase' || !this.active) return;
    this.state = 'shift';
    this.shiftLeft = secs;
    const p = this.nav.randomIn('sec');
    this.goTo(p.x, p.z);
  }

  goTo(x, z) {
    this.path = this.nav.path(this.x, this.z, x, z);
    this.wait = 0;
  }

  get room() { return roomAt(this.x, this.z)?.id; }

  dispatch(roomId) {
    this.endActivity();
    this.state = 'dispatched';
    this.searchRoom = roomId;
    const p = this.nav.randomIn(roomId);
    this.goTo(p.x, p.z);
  }

  /** Silent alarm: run to (x,z), then search there. */
  hunt(x, z) {
    this.endActivity();
    this.startle = 1;
    this.state = 'hunt';
    this.searchRoom = roomAt(x, z)?.id || null;
    this.goTo(x, z);
  }

  /** Walk off the floor (the backup guard's time is up). */
  leave() {
    this.state = 'leaving';
    this.goTo(4, 4);
  }

  /**
   * Scripted sweep: walk to the room, then visit every hiding spot in it
   * (checking each one) plus a few points to cover the floor.
   */
  sweep(roomId) {
    this.endActivity();
    const r = roomById[roomId];
    const pts = [];
    for (const h of layout.hides) {
      if (h.x < r.x0 || h.x > r.x1 || h.z < r.z0 || h.z > r.z1) continue;
      const d = h.type === 'desk' ? 1.1 : 0.85;
      pts.push({ x: h.x + Math.cos(h.face) * d, z: h.z + Math.sin(h.face) * d, hide: h.id, face: h.face + Math.PI });
    }
    for (let i = 0; i < 3; i++) pts.push(this.nav.randomIn(roomId));
    // Visit in a sensible order: nearest-next from the room's entrance side
    const ordered = [];
    let cx = this.x, cz = this.z;
    while (pts.length) {
      let bi = 0, bd = Infinity;
      pts.forEach((p, i) => { const d = Math.hypot(p.x - cx, p.z - cz); if (d < bd) { bd = d; bi = i; } });
      const p = pts.splice(bi, 1)[0]; ordered.push(p); cx = p.x; cz = p.z;
    }
    this.state = 'sweep';
    this.searchRoom = roomId;
    this.sweepPts = ordered;
    this.sweepHold = 0;
    const first = this.sweepPts[0];
    this.goTo(first.x, first.z);
  }

  /**
   * A noise at (x,z) that carries `radius` metres in the open. It travels
   * round through doorways or through walls (security.js). Ears work better
   * standing still than on the move, and worse on the phone. Returns true if heard.
   */
  hear(x, z, radius) {
    if (!this.active || this.state === 'chase' || this.state === 'leaving' || this.state === 'shift') return false;
    if (Math.hypot(x - this.x, z - this.z) > radius * 1.6) return false;   // cheap reject
    const d = soundDistance(this.x, this.z, x, z, this.doorAngles);
    const spd = this.moving ? (GUARD_SPEED[this.state] || 1.3) : 0;
    const move = spd === 0 ? 1.3 : spd > 2.5 ? 0.6 : 0.85;
    const act = this.activity?.arrived ? { phone: 0.55, toilet: 0.75, coffee: 0.9 }[this.activity.kind] : 1;
    if (d > radius * TUNE.hearRange * move * act * (0.7 + 0.3 * this.vigilance) * (1 + 0.5 * this.alert)) return false;   // a jumpy guard hears further
    this._remember(this.mem.noises, x, z);
    if (this.state !== 'investigate') this.hooks.log?.(`${this.name}: heard something — investigating`);
    this.rouse();
    this.state = 'investigate';
    this.searchLeft = 5;
    this.goTo(x, z);
    return true;
  }

  /** Could this guard see point (x,z) right now (cone + range + sight line)? */
  seesPoint(x, z, range, doorAngles) {
    const dx = x - this.x, dz = z - this.z, d = Math.hypot(dx, dz);
    if (d > range) return false;
    let diff = Math.atan2(dz, dx) - this.yaw;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    return Math.abs(diff) < 0.61 && !losBlocked(this.x, this.z, x, z, doorAngles, true);
  }

  /**
   * @param T  Thief pose {x,z,yaw,y,fl,hidden,moving,sprinting} or null
   * @param ctx { doorAngles, litRoom(roomId)->bool }
   */
  update(dt, T, ctx) {
    this.time += dt;
    this.alert = Math.max(0, this.alert - dt / 50);
    if (!this.active) { this.moving = false; return; }
    this.doorAngles = ctx.doorAngles;
    this.startle = Math.max(0, this.startle - dt / 60);
    const v = this.vigilance;
    const act = this.activity?.arrived ? this.activity.kind : null;
    // Eyes: a lit room light-adapts them fast; the dark takes a while to see in.
    const here = roomAt(this.x, this.z);
    const hereLit = here && ctx.litRoom(here.id);
    this.eyes = hereLit ? Math.max(0, this.eyes - dt * 1.5) : Math.min(1, this.eyes + dt * 0.12);
    // ---------- Eyes adjusting: lights off = night-blind for a while; on = dazzled ----------
    const myRoom = roomAt(this.x, this.z)?.id;
    const litNow = !!(myRoom && ctx.litRoom(myRoom));
    if (this.litPrev !== null && litNow !== this.litPrev && myRoom === this.roomPrev) {
      if (litNow) this.dazzle = 1.2; else this.eyeDark = 4;
    }
    this.litPrev = litNow; this.roomPrev = myRoom;
    this.eyeDark = Math.max(0, this.eyeDark - dt); this.dazzle = Math.max(0, this.dazzle - dt);
    // ---------- Vision ----------
    this.sees = false;
    this.glimpse = false;
    if (T && !T.hidden && this.state !== 'leaving') {
      const dx = T.x - this.x, dz = T.z - this.z, d = Math.hypot(dx, dz);
      let diff = Math.atan2(dz, dx) - this.yaw;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      const ang = Math.abs(diff);
      const central = ang < CENTRAL;
      const peripheral = !central && ang < PERIPHERAL;
      const inTorch = ang < 0.3 && d < 14 && act !== 'phone';   // lit by the guard's own torch
      const crouched = T.y < 1.3;
      const room = roomAt(T.x, T.z);
      const lit = room && ctx.litRoom(room.id);
      let range = 6 * (0.4 + 0.6 * this.eyes);           // darkness: depends on dark adaptation
      if (lit) range = 14;
      if (T.fl) range = 18;                               // a flashlight is a beacon
      if (inTorch) range = Math.max(range, 14);
      if (crouched && !T.fl) range *= 0.65;               // crouched
      range *= 0.6 + 0.4 * v;                             // tired eyes
      range *= TUNE.visionRange;
      if (!act) range = Math.max(range, crouched && !T.fl ? 2.2 : 3.0);   // a person in front of you is noticed even in the dark
      if (act === 'phone') range *= 0.3;                  // looking at the screen
      if (act === 'coffee') range *= 0.75;
      if (act === 'toilet') range = Math.min(range, 2);   // in a cubicle
      if (this.eyeDark > 0 && !T.fl) range *= 0.45;       // pupils still adjusting to the dark
      if (this.dazzle > 0) range *= 0.5;                   // lights just came on
      if (this.state === 'shift') range *= 0.5;            // busy with the handover
      let inCone = central || inTorch;
      if (peripheral) {                                   // edges: movement or light only, short range
        inCone = act !== 'phone' && (T.moving || T.fl);
        range *= 0.45;
      }
      if (d < 1.6) { range = 99; inCone = ang < PERIPHERAL; }   // touching distance: noticed
      if (inCone && d < range && !losBlocked(this.x, this.z, T.x, T.z, ctx.doorAngles, crouched && d > 1.6)) {
        this.sees = true;
        this.glimpse = peripheral && !inTorch && d >= 1.6;
        // Grace window: a beat for the brain to register movement before suspicion starts.
        if (this.time - (this._seenT ?? -99) > 0.5) this.graceLeft = TUNE.grace;
        this._seenT = this.time;
        let grace = false;
        if (this.graceLeft > 0 && this.state !== 'chase') {
          if (d < 1.6) this.graceLeft = Math.min(this.graceLeft, TUNE.grace * 0.35);   // face to face: barely a beat
          this.graceLeft -= dt; grace = true;
        }
        let gain = d < 3 ? 5 : d < 5 ? 2.5 : 1.0 + (T.moving ? 0.5 : 0);
        gain *= (0.5 + 0.5 * v) * (this.glimpse ? 0.4 : 1) * TUNE.suspicionRate;
        // Someone walking like they work here takes a while to register as a threat.
        if (!ctx.consp && d > 4 && this.state !== 'chase') gain *= 0.3;
        if (!grace) this.suspicion = Math.min(1, this.suspicion + gain * dt);
        this.lastSeen = { x: T.x, z: T.z, t: this.time };
        if (!this.mem.seen.length || this.time - this.mem.seen[this.mem.seen.length - 1].t > 3) this._remember(this.mem.seen, T.x, T.z);
        // Something moved at the edge of their eye: turn to look.
        if (this.glimpse && this.state !== 'chase') {
          if (this.activity) this.rouse();
          this.yaw += diff * Math.min(1, dt * 2.5);
          this.lookBase = this.yaw;
        }
      }
    } else if (T && T.hidden && this.state === 'chase' && this.lastSeen && this.time - this.lastSeen.t < 1.5) {
      // Saw them duck into a hiding spot a moment ago: go get them.
      this.lastSeen = { x: T.x, z: T.z, t: this.time };
      this.sees = true;
    }
    if (!this.sees) this.suspicion = Math.max(0, this.suspicion - 0.25 * dt);
    // Noticed someone: stop, turn to face them, and challenge before it turns into a chase.
    this.noticing = !!(this.sees && T && this.state !== 'chase' && this.state !== 'leaving');
    if (this.noticing) {
      let dy = Math.atan2(T.z - this.z, T.x - this.x) - this.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      this.yaw += dy * Math.min(1, dt * 7);
      this.lookBase = this.yaw;
      if (this.activity) this.rouse();
      if (!this._challenged) { this._challenged = true; this.hooks.onNotice?.(this); }
    } else if (!this.sees && this.suspicion < 0.05) this._challenged = false;

    if (this.sees && this.suspicion >= 1 && this.state !== 'chase') {
      this.activity = null;
      this.startle = 1;
      this.state = 'chase';
      this.alert = 1;
      this.hooks.onSpotted?.(this);
    }

    // ---------- Memory: notice what has changed ----------
    this.obsT -= dt;
    if (ctx.obs && this.obsT <= 0 && act !== 'phone' && act !== 'toilet' && this.state !== 'leaving') {
      this.obsT = 0.3;
      this._observe(ctx, hereLit);
    }

    // ---------- Behaviour ----------
    if (this.state !== 'fixup' && this.fix) { this.fix = null; this.fixT = undefined; }
    // Search exhaustion: nothing found after a while → a sigh, "must be pipes", back to patrol.
    if (this.state !== this._stPrev) { this._stPrev = this.state; this.stateT = 0; } else this.stateT += dt;
    if ((this.state === 'investigate' || this.state === 'search') && !this.sees &&
        this.stateT > TUNE.searchGiveUp * (this.state === 'search' ? 1.5 : 1)) {
      this.hooks.onGiveUp?.(this);
      this.state = 'patrol'; this.path = []; this.wait = 0.6; this.searchLeft = 0;
    }
    let speed = (GUARD_SPEED[this.state] || 1.3) * TUNE.guardSpeed;
    if (this.noticing) speed = 0;                 // frozen for a moment: "hang on…"
    // A locked door in the way: the guard has keys, but it takes a moment.
    if (this.unlockT > 0) { this.unlockT -= dt; this.moving = false; return; }
    if (ctx.locks && this.path.length) {
      const tgt = this.path[0];
      for (const d of layout.doors) {
        if (!ctx.locks[d.id] || d.bars || Math.hypot(d.x - this.x, d.z - this.z) > 1.25) continue;
        const side = q => (d.axis === 'x' ? Math.sign(q.z - d.z) : Math.sign(q.x - d.x));
        if (side(this) !== side(tgt) && (this.unlocked[d.id] || -99) < this.time - 6) {
          this.unlocked[d.id] = this.time;
          this.unlockT = this.state === 'chase' ? UNLOCK_TIME * 0.6 : UNLOCK_TIME;
          this.moving = false;
          return;
        }
      }
    }
    if (this.state === 'patrol' || this.state === 'break') speed *= 0.8 + 0.2 * v;   // a lazy amble late at night
    // A quiet patrol: now and then, take a break.
    if (this.state === 'patrol' && !this.activity && this.alertLevel < 2 && !this.noBreaks) {
      this.routineT -= dt;
      if (this.routineT <= 0) { this.routineT = (50 + Math.random() * 40) * (1 - 0.4 * this.fatigue); this._startRoutine(); }
    }
    if (this.state === 'shift') {
      if (!this.path.length) {
        this.shiftLeft -= dt;
        this.yaw += Math.sin(this.time * 0.6) * dt * 0.5;
        if (this.shiftLeft <= 0) { this.state = 'patrol'; this.wait = 0.5; }
        this.moving = false;
        return;
      }
    } else if (this.state === 'break') {
      const A = this.activity;
      if (!A) { this.state = 'patrol'; }
      else if (this.path.length) { /* walking there */ }
      else {
        A.arrived = true;
        A.t -= dt;
        if (A.kind === 'phone') this.yaw = this.lookBase + Math.sin(this.time * 0.3) * 0.25;   // head down, barely moving
        else this.yaw = this.lookBase + Math.sin(this.time * 0.5) * 0.5;
        speed = 0;
        if (A.t <= 0) { this.activity = null; this.state = 'patrol'; this.wait = 0.5; this.hooks.onRoutineEnd?.(this, A.kind); }
      }
    } else if (this.state === 'chase') {
      if (this.sees) this.lostFor = 0; else this.lostFor += dt;
      this.repath -= dt;
      if (this.repath <= 0 && this.lastSeen) { this.repath = 0.4; this.goTo(this.lastSeen.x, this.lastSeen.z); }
      if (T && this.lastSeen && this.sees && Math.hypot(T.x - this.x, T.z - this.z) < 1.05) {
        this.hooks.onCaught?.(this);
      }
      if (this.lostFor > 4) {
        this.hooks.log?.(`${this.name}: lost visual — searching`);
        if (this.lastSeen) this.searchAround(this.lastSeen.x, this.lastSeen.z);
        else { this.state = 'investigate'; this.searchLeft = 6; }
      }
    } else if (this.state === 'sweep' && (this.path.length || this.sweepPts.length)) {
      // Walking the sweep route; at each hiding spot: stop, open it, look.
      if (!this.path.length) {
        const p = this.sweepPts[0];
        // No route to this point (blocked off): skip it rather than "checking"
        // a hiding spot from the far side of the building.
        if (this.sweepHold <= 0 && Math.hypot(p.x - this.x, p.z - this.z) > 1.5) {
          this.sweepPts.shift();
          if (this.sweepPts.length) this.goTo(this.sweepPts[0].x, this.sweepPts[0].z);
          return;
        }
        if (this.sweepHold <= 0) {
          this.sweepHold = p.hide ? 1.4 : 0.9;
          if (p.face !== undefined) this.yaw = p.face;
          this.lookBase = this.yaw;
          if (p.hide) this.mem.checked[p.hide] = this.time;
          if (p.hide && this.hooks.onCheckHide?.(p.hide, this)) return;
        }
        this.sweepHold -= dt;
        if (!p.hide) this.yaw = this.lookBase + Math.sin(this.time * 1.6) * 0.8;
        if (this.sweepHold <= 0) {
          this.sweepPts.shift();
          if (this.sweepPts.length) this.goTo(this.sweepPts[0].x, this.sweepPts[0].z);
          else { this.hooks.log?.(`${this.name}: sweep of ${roomById[this.searchRoom].name} clear`); this.state = 'patrol'; this.wait = 0.5; }
        }
        speed = 0;
      }
    } else if (this.state === 'fixup' && !this.path.length) {
      // At the switch / set: a moment to do it, then back to patrol (a little more on edge).
      speed = 0;
      if (this.fixT === undefined) { this.fixT = 1.3; if (this.fix?.face !== undefined) this.yaw = this.fix.face; }
      this.fixT -= dt;
      if (this.fixT <= 0) {
        const f = this.fix;
        this.fix = null; this.fixT = undefined; this.state = 'patrol'; this.wait = 0.6;
        this.alert = Math.max(this.alert, 0.4);
        if (f) this.hooks.onFixDone?.(this, f);
      }
    } else if (this.state === 'leaving' && !this.path.length) {
      this.active = false;
      this.hooks.onGone?.(this);
      return;
    } else if (!this.path.length) {
      // Arrived somewhere (or idle): look around, then pick the next thing.
      if (this.wait <= 0) {
        this.wait = (1.5 + Math.random() * 2.5) * (this.state === 'patrol' ? 1 + this.fatigue : 1); this.lookBase = this.yaw;
        const here = roomAt(this.x, this.z)?.id; if (here) this.mem.rooms[here] = this.time;
      }
      this.wait -= dt;
      this.glanceT = (this.glanceT ?? 0) - dt;
      if (this.glanceT <= 0) { this.glanceT = 1.1 + Math.random() * 2.2; this.glanceTo = (Math.random() - 0.5) * 1.8; }
      this.yaw += (this.lookBase + (this.glanceTo || 0) - this.yaw) * Math.min(1, dt * 3);
      if (this.wait <= 0.05) {
        const searching = ['investigate', 'dispatched', 'search', 'hunt'].includes(this.state);
        if (searching && this.searchLeft > 0) {
          // search a few random spots nearby / in the target room
          const room = this.searchRoom && this.state !== 'investigate' ? this.searchRoom : roomAt(this.x, this.z)?.id;
          if (room && !roomById[room].crawl) { const p = this.nav.randomIn(room); this.goTo(p.x, p.z); }
          this.searchLeft -= 2;
          if (this.state === 'dispatched' || this.state === 'hunt') this.state = 'search';
        } else if (this.state === 'dispatched' || this.state === 'hunt') {
          this.state = 'search'; this.searchLeft = 8;
        } else {
          if (this.state === 'search') this.hooks.onClear?.(this, 'clear', this.searchRoom);
          this.state = 'patrol';
          // HOLD: stay in (and keep coming back to) the held room. ROAM: anywhere.
          const roomId = this.holdRoom || this._pickPatrolRoom();
          const p = this.nav.randomIn(roomId);
          this.goTo(p.x, p.z);
        }
      }
      speed = 0;
    }

    // ---------- Walk along the path ----------
    this.moving = false;
    if (this.path.length && speed > 0) {
      const tgt = this.path[0];
      const dx = tgt.x - this.x, dz = tgt.z - this.z, d = Math.hypot(dx, dz);
      if (d < 0.15) this.path.shift();
      else {
        const step = Math.min(d, speed * dt);
        this.x += dx / d * step; this.z += dz / d * step;
        let dy = Math.atan2(dz, dx) - this.yaw;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        this.yaw += dy * Math.min(1, dt * 8);
        this.moving = true;
        this.walkPhase += dt * speed * 1.6;
      }
    }
    // Open doors in the way (the guard has keys)
    for (const d of layout.doors) {
      if (Math.hypot(d.x - this.x, d.z - this.z) < 1.4 && (ctx.doorAngles[d.id] || 0) < 60) {
        if (!this.openedDoors[d.id] || this.time - this.openedDoors[d.id] > 2) {
          this.openedDoors[d.id] = this.time;
          this.memory[d.id] = { open: true, t: ctx.obs?.now ?? 0 };
          this.hooks.onDoor?.(d.id, this);
        }
      }
    }
  }

  /**
   * Look around for things that are different: doors moved since they last
   * saw them, an empty plinth, wet footprints. ctx.obs = { now, doorGuardT,
   * loot: [{id,name,x,z,gone}], prints: [{x,z,noticed}] }.
   */
  _startFix(f) {
    this.endActivity();
    this.fix = f; this.fixT = undefined; this.state = 'fixup';
    this.goTo(f.x, f.z);
    this.hooks.onFixStart?.(this, f);
  }

  _observe(ctx, hereLit) {
    const O = ctx.obs, da = ctx.doorAngles;
    const looks = (x, z, range, cone = PERIPHERAL) => {
      const dx = x - this.x, dz = z - this.z, d = Math.hypot(dx, dz);
      if (d > range) return false;
      let diff = Math.atan2(dz, dx) - this.yaw;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      return Math.abs(diff) < cone && !segmentBlocked(this.x, this.z, x, z, da);
    };
    const sharp = 0.6 + 0.4 * this.vigilance;
    // Doors: test a point on the guard's side of the door.
    for (const d of layout.doors) {
      if (d.bars) continue;
      const side = d.axis === 'x' ? Math.sign(this.z - d.z) || 1 : Math.sign(this.x - d.x) || 1;
      const px = d.axis === 'x' ? d.x : d.x + side * 0.35, pz = d.axis === 'x' ? d.z + side * 0.35 : d.z;
      if (!looks(px, pz, 10 * sharp)) continue;
      const open = (da[d.id] || 0) > 25;
      const mem = this.memory[d.id];
      const touched = (O.doorGuardT[d.id] ?? -99) > (mem?.t ?? -99) - 0.5;
      if (mem && mem.open !== open && !touched && O.now - mem.t > 4) {
        this.hooks.onReport?.(this, { kind: 'door', id: d.id, x: d.x, z: d.z,
          text: `door ${d.id} (${d.name.toLowerCase()}) was ${mem.open ? 'open' : 'shut'} — now it’s ${open ? 'open' : 'shut'}` });
      }
      this.memory[d.id] = { open, t: O.now };
    }
    // Things left switched wrong: a tired guard grumbles and goes to put them right.
    if (!this.fix && (this.state === 'patrol' || this.state === 'investigate') && !this.activity) {
      for (const L of O.tampered || []) {
        if (roomAt(this.x, this.z)?.id === L.room || looks(L.sw.x, L.sw.z, 9 * sharp)) {
          return this._startFix({ type: 'light', id: L.light, room: L.room, x: L.sw.x, z: L.sw.z, face: L.sw.face });
        }
      }
      for (const R of O.radios || []) {
        if (Math.hypot(R.x - this.x, R.z - this.z) < 2.4 || looks(R.x, R.z, 7 * sharp, PERIPHERAL)) {
          return this._startFix({ type: 'radio', id: R.id, room: R.room, x: R.x, z: R.z });
        }
      }
    }
    // The loot: an empty plinth is impossible to miss once you look at it.
    for (const L of O.loot) {
      if (!L.gone || this.lootChecked[L.id]) continue;
      if (looks(L.x, L.z, 9 * sharp)) {
        this.lootChecked[L.id] = true;
        this.hooks.onReport?.(this, { kind: 'loot', id: L.id, name: L.name.toLowerCase(), x: L.x, z: L.z, text: `the ${L.name.toLowerCase()} is GONE` });
      }
    }
    // Wet footprints: visible in light, in the torch beam, or close up.
    for (const p of O.prints) {
      if (p.noticed) continue;
      const room = roomAt(p.x, p.z);
      const lit = room && O.litRoom?.(room.id);
      const d = Math.hypot(p.x - this.x, p.z - this.z);
      const torch = looks(p.x, p.z, 7, 0.3);
      if ((lit && looks(p.x, p.z, 6 * sharp, CENTRAL * 1.5)) || torch || (d < 1.8 && looks(p.x, p.z, 1.8))) {
        for (const q of O.prints) if (Math.hypot(q.x - p.x, q.z - p.z) < 4) q.noticed = true;
        this.hooks.onReport?.(this, { kind: 'prints', id: p.id, x: p.x, z: p.z, text: 'wet footprints on the floor — someone’s been through here' });
        break;
      }
    }
  }

  /** Network snapshot for the Thief. */
  snapshot() {
    return { gi: this.id, x: +this.x.toFixed(2), z: +this.z.toFixed(2), yaw: +this.yaw.toFixed(3), st: this.state, m: this.moving ? 1 : 0, on: this.active ? 1 : 0,
      a: this.activity?.arrived ? this.activity.kind : undefined };
  }
}

// -----------------------------------------------------------------------------
// 3D model: an animated, rigged guard (characters.js) + a torch beam
// -----------------------------------------------------------------------------
/**
 * Dress the rigged soldier as a security guard: peaked cap, shoulder radio
 * with a blinking LED, badge, duty belt with baton, holster and key ring.
 * Parts are parented to bones so they move with the animation. Mixamo bones
 * are in centimetres, so each part is scaled by 1/(bone's world scale).
 * Returns the radio LED mesh.
 */
function attachGuardGear(model) {
  const bones = {};
  model.traverse(o => { if (o.isBone) bones[o.name.replace('mixamorig', '')] = o; });
  model.updateWorldMatrix(true, true);
  const navy = new THREE.MeshStandardMaterial({ color: 0x141a26, roughness: 0.85 });
  const black = new THREE.MeshStandardMaterial({ color: 0x0b0b0d, roughness: 0.6, metalness: 0.2 });
  const metal = new THREE.MeshStandardMaterial({ color: 0xb8bcc4, roughness: 0.35, metalness: 0.8 });
  /** Add a mesh to a bone at a position (metres, bone axes). */
  const put = (bone, geo, mat, x, y, z, rx = 0) => {
    if (!bone) return null;
    const ws = bone.getWorldScale(new THREE.Vector3()).x || 1;
    const m = new THREE.Mesh(geo, mat);
    m.scale.setScalar(1 / ws);
    m.position.set(x / ws, y / ws, z / ws);
    m.rotation.x = rx;
    m.frustumCulled = false;
    bone.add(m);
    return m;
  };
  // Cap: crown + brim + badge
  put(bones.Head, new THREE.CylinderGeometry(0.115, 0.125, 0.09, 14), navy, 0, 0.17, 0.02);
  put(bones.Head, new THREE.BoxGeometry(0.2, 0.012, 0.11), black, 0, 0.13, 0.15);
  put(bones.Head, new THREE.BoxGeometry(0.03, 0.035, 0.01), metal, 0, 0.17, 0.14);
  // Chest: shoulder radio (+ LED, antenna) and badge
  put(bones.Spine2, new THREE.BoxGeometry(0.055, 0.1, 0.035), black, -0.17, 0.12, 0.13);
  put(bones.Spine2, new THREE.CylinderGeometry(0.004, 0.004, 0.14, 6), black, -0.185, 0.22, 0.13);
  const led = put(bones.Spine2, new THREE.SphereGeometry(0.01, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff3322 }), -0.17, 0.18, 0.15);
  put(bones.Spine2, new THREE.BoxGeometry(0.045, 0.055, 0.01), metal, 0.13, 0.12, 0.15);
  // Duty belt, baton, holster, key ring
  put(bones.Hips, new THREE.CylinderGeometry(0.19, 0.19, 0.05, 16), black, 0, 0.1, 0);
  put(bones.Hips, new THREE.CylinderGeometry(0.014, 0.014, 0.34, 8), black, 0.2, -0.05, 0.02);
  put(bones.Hips, new THREE.BoxGeometry(0.05, 0.14, 0.09), black, -0.2, 0.0, 0.03);
  put(bones.Hips, new THREE.TorusGeometry(0.025, 0.005, 6, 12), metal, 0.1, 0.06, 0.17);
  return led;
}

export function buildGuardModel({ light = true, shadows = false, tint = 0x7a8aa8 } = {}) {   // tint: navy security uniform
  let led = null;
  const ch = makeCharacter('guard', { shadows, tint, onReady: (c, model) => { led = attachGuardGear(model); } });
  const g = ch.group;

  let spot = null, beam = null;
  if (light) {
    // The torch is held at chest height, slightly right, pointing ahead.
    // (The character's local forward is +Z.)
    const torch = new THREE.Group();
    torch.position.set(-0.22, 1.3, 0.35);
    g.add(torch);
    spot = new THREE.SpotLight(0xfff2d8, 55, 20, 0.33, 0.5, 2);
    spot.castShadow = false;
    spot.target.position.set(0, -0.4, 6);
    torch.add(spot, spot.target);
    const lens = new THREE.Mesh(new THREE.CircleGeometry(0.03, 10), new THREE.MeshBasicMaterial({ color: 0xfff4d8 }));
    lens.position.z = 0.01; torch.add(lens);
    // Fake volumetric beam so the Thief SEES the torch sweeping corridors
    const len = 7;
    const bg = new THREE.ConeGeometry(Math.tan(0.33) * len, len, 20, 1, true);
    bg.translate(0, -len / 2, 0); bg.rotateX(-Math.PI / 2);
    beam = new THREE.Mesh(bg, new THREE.MeshBasicMaterial({
      color: 0xfff2d8, transparent: true, opacity: 0.035, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    }));
    beam.rotation.x = Math.atan2(0.4, 6);   // the cone runs along local +Z; tilt it down like the light
    torch.add(beam);
  }

  let lastX = null, lastZ = null, lastT = performance.now(), speed = 0;
  return {
    group: g, spot, character: ch,
    /**
     * Pose from network/brain. yaw = map yaw (0 = east). state = guard state
     * (chase/hunt run; others walk). walkPhase is ignored (the rig animates).
     */
    setPose(x, z, yaw, walkPhase = 0, moving = false, state = 'patrol') {
      const now = performance.now(), dt = Math.max(1e-3, (now - lastT) / 1000);
      if (lastX !== null) speed = THREE.MathUtils.lerp(speed, Math.hypot(x - lastX, z - lastZ) / dt, Math.min(1, dt * 8));
      lastX = x; lastZ = z; lastT = now;
      const run = state === 'chase' || state === 'hunt';
      const gait = !moving ? 'idle' : run ? 'run' : 'walk';
      ch.pose({ x, z, facing: yaw, gait, speed: moving ? Math.max(speed, 0.6) : 0 });
      if (led) led.material.color.setHex(Math.sin(now / 350) > 0.5 ? 0xff3322 : 0x330806);   // radio LED blinks
    },
  };
}

/** Door the guard should open (exported for tests/tools). */
export const guardDoorIds = () => layout.doors.map(d => d.id).filter(id => doorById[id]);
