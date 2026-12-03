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
//   buildGuardModel()  the animated 3D guard + torch, used by both clients.
// =============================================================================
import * as THREE from 'three';
import { layout, roomAt, roomById, losBlocked, segmentBlocked, doorById, crawlAt } from './world.js';
import { makeCharacter } from './characters.js';

const CELL = 0.5;
const GUARD_R = 0.38;            // clearance kept from walls when pathing
export const GUARD_SPEED = { patrol: 1.3, dispatched: 2.4, sweep: 1.5, investigate: 1.9, search: 1.2, chase: 3.5, hunt: 3.0, leaving: 2.0, shift: 1.6 };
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
    this.unlockT = 0; this.unlocked = {};
    this.eyeDark = 0; this.dazzle = 0; this.litPrev = null;   // pupils adjusting
    this.shiftLeft = 0;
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
    this.state = 'dispatched';
    this.searchRoom = roomId;
    const p = this.nav.randomIn(roomId);
    this.goTo(p.x, p.z);
  }

  /** Silent alarm: run to (x,z), then search there. */
  hunt(x, z) {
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

  /** A noise at (x,z) heard within `radius` metres (walls muffle it). */
  hear(x, z, radius) {
    if (!this.active || this.state === 'chase' || this.state === 'leaving' || this.state === 'shift') return;
    let d = Math.hypot(x - this.x, z - this.z);
    if (segmentBlocked(this.x, this.z, x, z)) d *= 1.6;   // through walls = quieter
    if (d > radius) return;
    if (this.state !== 'investigate') this.hooks.log?.(`${this.name}: heard something — investigating`);
    this.state = 'investigate';
    this.searchLeft = 5;
    this.goTo(x, z);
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
    if (!this.active) { this.moving = false; return; }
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
    if (T && !T.hidden && this.state !== 'leaving') {
      const dx = T.x - this.x, dz = T.z - this.z, d = Math.hypot(dx, dz);
      let diff = Math.atan2(dz, dx) - this.yaw;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      const inCone = Math.abs(diff) < 0.61;               // 70° cone
      const inTorch = Math.abs(diff) < 0.3 && d < 14;     // lit by the guard's own torch
      const crouched = T.y < 1.3;
      const room = roomAt(T.x, T.z);
      let range = 6;                                      // darkness
      if (room && ctx.litRoom(room.id)) range = 14;
      if (T.fl) range = 18;                               // a flashlight is a beacon
      if (inTorch) range = Math.max(range, 14);
      if (crouched && !T.fl) range *= 0.65;               // crouched
      if (this.eyeDark > 0 && !T.fl) range *= 0.45;       // pupils still adjusting to the dark
      if (this.dazzle > 0) range *= 0.5;                   // lights just came on
      if (this.state === 'shift') range *= 0.5;            // busy with the handover
      if (d < 1.6) range = 99;                            // touching distance: always noticed
      if (inCone && d < range && !losBlocked(this.x, this.z, T.x, T.z, ctx.doorAngles, crouched && d > 1.6)) {
        this.sees = true;
        let gain = d < 5 ? 2.5 : 1.0 + (T.moving ? 0.5 : 0);
        // Someone walking like they work here takes a while to register as a threat.
        if (!ctx.consp && d > 4 && this.state !== 'chase') gain *= 0.3;
        this.suspicion = Math.min(1, this.suspicion + gain * dt);
        this.lastSeen = { x: T.x, z: T.z, t: this.time };
      }
    } else if (T && T.hidden && this.state === 'chase' && this.lastSeen && this.time - this.lastSeen.t < 1.5) {
      // Saw them duck into a hiding spot a moment ago: go get them.
      this.lastSeen = { x: T.x, z: T.z, t: this.time };
      this.sees = true;
    }
    if (!this.sees) this.suspicion = Math.max(0, this.suspicion - 0.25 * dt);

    if (this.sees && this.suspicion >= 1 && this.state !== 'chase') {
      this.state = 'chase';
      this.hooks.onSpotted?.(this);
    }

    // ---------- Behaviour ----------
    let speed = GUARD_SPEED[this.state] || 1.3;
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
    if (this.state === 'shift') {
      if (!this.path.length) {
        this.shiftLeft -= dt;
        this.yaw += Math.sin(this.time * 0.6) * dt * 0.5;
        if (this.shiftLeft <= 0) { this.state = 'patrol'; this.wait = 0.5; }
        this.moving = false;
        return;
      }
    } else
    if (this.state === 'chase') {
      if (this.sees) this.lostFor = 0; else this.lostFor += dt;
      this.repath -= dt;
      if (this.repath <= 0 && this.lastSeen) { this.repath = 0.4; this.goTo(this.lastSeen.x, this.lastSeen.z); }
      if (T && this.lastSeen && this.sees && Math.hypot(T.x - this.x, T.z - this.z) < 1.05) {
        this.hooks.onCaught?.(this);
      }
      if (this.lostFor > 4) {
        this.hooks.log?.(`${this.name}: lost visual — searching`);
        this.state = 'investigate'; this.searchLeft = 6;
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
    } else if (this.state === 'leaving' && !this.path.length) {
      this.active = false;
      this.hooks.onGone?.(this);
      return;
    } else if (!this.path.length) {
      // Arrived somewhere (or idle): look around, then pick the next thing.
      if (this.wait <= 0) { this.wait = 1.5 + Math.random() * 2.5; this.lookBase = this.yaw; }
      this.wait -= dt;
      this.yaw = this.lookBase + Math.sin((this.time) * 1.4) * 0.9;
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
          if (this.state === 'search') this.hooks.onReport?.(this, 'clear', this.searchRoom);
          this.state = 'patrol';
          // HOLD: stay in (and keep coming back to) the held room. ROAM: anywhere.
          const roomId = this.holdRoom || PATROL_ROOMS[(Math.random() * PATROL_ROOMS.length) | 0];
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
          this.hooks.onDoor?.(d.id, this);
        }
      }
    }
  }

  /** Network snapshot for the Thief. */
  snapshot() {
    return { gi: this.id, x: +this.x.toFixed(2), z: +this.z.toFixed(2), yaw: +this.yaw.toFixed(3), st: this.state, m: this.moving ? 1 : 0, on: this.active ? 1 : 0 };
  }
}

// -----------------------------------------------------------------------------
// 3D model: an animated, rigged guard (characters.js) + a torch beam
// -----------------------------------------------------------------------------
export function buildGuardModel({ light = true, shadows = false, tint = 0x7a8aa8 } = {}) {   // tint: navy security uniform
  const ch = makeCharacter('guard', { shadows, tint });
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
    },
  };
}

/** Door the guard should open (exported for tests/tools). */
export const guardDoorIds = () => layout.doors.map(d => d.id).filter(id => doorById[id]);
