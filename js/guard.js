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
export const GUARD_SPEED = { patrol: 1.3, dispatched: 2.4, sweep: 1.5, investigate: 1.9, search: 1.2, chase: 3.5, hunt: 3.0, leaving: 2.0 };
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
    // Memory: what this guard has seen, heard and checked. Shapes where it goes next.
    this.mem = { noises: [], seen: [], rooms: {}, checked: {} };
    this.alert = 0;              // 0..1: jumpy after a sighting, decays over ~50 s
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
    if (!this.active || this.state === 'chase' || this.state === 'leaving') return;
    let d = Math.hypot(x - this.x, z - this.z);
    if (segmentBlocked(this.x, this.z, x, z)) d *= 1.6;   // through walls = quieter
    if (d > radius * (1 + 0.5 * this.alert)) return;   // a jumpy guard hears further
    this._remember(this.mem.noises, x, z);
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
    this.alert = Math.max(0, this.alert - dt / 50);
    if (!this.active) { this.moving = false; return; }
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
      if (d < 1.6) range = 99;                            // touching distance: always noticed
      if (inCone && d < range && !losBlocked(this.x, this.z, T.x, T.z, ctx.doorAngles, crouched && d > 1.6)) {
        this.sees = true;
        const gain = d < 5 ? 2.5 : 1.0 + (T.moving ? 0.5 : 0);
        this.suspicion = Math.min(1, this.suspicion + gain * dt);
        this.lastSeen = { x: T.x, z: T.z, t: this.time };
        if (!this.mem.seen.length || this.time - this.mem.seen[this.mem.seen.length - 1].t > 3) this._remember(this.mem.seen, T.x, T.z);
      }
    } else if (T && T.hidden && this.state === 'chase' && this.lastSeen && this.time - this.lastSeen.t < 1.5) {
      // Saw them duck into a hiding spot a moment ago: go get them.
      this.lastSeen = { x: T.x, z: T.z, t: this.time };
      this.sees = true;
    }
    if (!this.sees) this.suspicion = Math.max(0, this.suspicion - 0.25 * dt);

    if (this.sees && this.suspicion >= 1 && this.state !== 'chase') {
      this.state = 'chase';
      this.alert = 1;
      this.hooks.onSpotted?.(this);
    }

    // ---------- Behaviour ----------
    let speed = GUARD_SPEED[this.state] || 1.3;
    if (this.state === 'chase') {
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
    } else if (this.state === 'leaving' && !this.path.length) {
      this.active = false;
      this.hooks.onGone?.(this);
      return;
    } else if (!this.path.length) {
      // Arrived somewhere (or idle): look around, then pick the next thing.
      if (this.wait <= 0) {
        this.wait = 1.5 + Math.random() * 2.5; this.lookBase = this.yaw;
        const here = roomAt(this.x, this.z)?.id; if (here) this.mem.rooms[here] = this.time;
      }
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
