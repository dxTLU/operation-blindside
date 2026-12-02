// =============================================================================
// guard.js — the security guard: the Overseer's avatar in the building.
//
//   NavGrid      0.5 m walkability grid built from the static colliders, with
//                A* pathfinding (8-way, no corner cutting) + path smoothing.
//   GuardBrain   HOST ONLY. States:
//                  patrol      wander between rooms, pause and look around
//                  dispatched  the Overseer sent it to a room: hurry there,
//                              then search the room
//                  investigate heard a noise: walk to it, look around
//                  chase       saw the Thief: run; touching them = caught
//                Sight: a 70° cone; how far it sees depends on light (room
//                lights, the Thief's flashlight, the guard's own torch),
//                crouching and distance. Builds "suspicion" before chasing.
//   buildGuardModel()  the 3D body + torch, used by both clients.
// =============================================================================
import * as THREE from 'three';
import { layout, roomAt, roomById, segmentBlocked, doorById } from './world.js';

const CELL = 0.5;
const GUARD_R = 0.38;            // clearance kept from walls when pathing
export const GUARD_SPEED = { patrol: 1.3, dispatched: 2.4, investigate: 1.9, search: 1.2, chase: 3.5 };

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
    const statics = colliders.filter(c => !c.doorId);
    for (let j = 0; j < this.h; j++) for (let i = 0; i < this.w; i++) {
      const x = this.x0 + (i + 0.5) * CELL, z = this.z0 + (j + 0.5) * CELL;
      let ok = !!roomAt(x, z);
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
    const open = [start]; g[start] = 0;
    const hfn = k => Math.hypot((k % W) - ti, Math.floor(k / W) - tj);
    const f = new Float32Array(N).fill(Infinity); f[start] = hfn(start);
    while (open.length) {
      let bi = 0;
      for (let k = 1; k < open.length; k++) if (f[open[k]] < f[open[bi]]) bi = k;
      const cur = open.splice(bi, 1)[0];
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
        if (ng < g[nk]) {
          g[nk] = ng; came[nk] = cur; f[nk] = ng + hfn(nk);
          if (!open.includes(nk)) open.push(nk);
        }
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
   * @param hooks { onDoor(id), onSpotted(), onCaught(), log(text) }
   */
  constructor(nav, hooks) {
    this.nav = nav;
    this.hooks = hooks;
    this.reset();
  }

  reset() {
    const p = this.nav.randomIn('sec');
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
    this.repath = 0;
    this.moving = false;
    this.walkPhase = 0;
    this.time = 0;
    this.openedDoors = {};
  }

  goTo(x, z) {
    this.path = this.nav.path(this.x, this.z, x, z);
    this.wait = 0;
  }

  dispatch(roomId) {
    this.state = 'dispatched';
    this.searchRoom = roomId;
    const p = this.nav.randomIn(roomId);
    this.goTo(p.x, p.z);
  }

  /** A noise at (x,z) heard within `radius` metres (walls muffle it). */
  hear(x, z, radius) {
    if (this.state === 'chase') return;
    let d = Math.hypot(x - this.x, z - this.z);
    if (segmentBlocked(this.x, this.z, x, z)) d *= 1.6;   // through walls = quieter
    if (d > radius) return;
    if (this.state !== 'investigate') this.hooks.log?.('GUARD: heard something — investigating');
    this.state = 'investigate';
    this.searchLeft = 5;
    this.goTo(x, z);
  }

  /**
   * @param T  Thief pose {x,z,yaw,y,fl,hidden,moving,sprinting} or null
   * @param ctx { doorAngles, litRoom(roomId)->bool }
   */
  update(dt, T, ctx) {
    this.time += dt;
    // ---------- Vision ----------
    this.sees = false;
    if (T && !T.hidden) {
      const dx = T.x - this.x, dz = T.z - this.z, d = Math.hypot(dx, dz);
      let diff = Math.atan2(dz, dx) - this.yaw;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      const inCone = Math.abs(diff) < 0.61;               // 70° cone
      const inTorch = Math.abs(diff) < 0.3 && d < 14;     // lit by the guard's own torch
      const room = roomAt(T.x, T.z);
      let range = 6;                                      // darkness
      if (room && ctx.litRoom(room.id)) range = 14;
      if (T.fl) range = 18;                               // a flashlight is a beacon
      if (inTorch) range = Math.max(range, 14);
      if (T.y < 1.3 && !T.fl) range *= 0.65;              // crouched
      if (d < 1.6) range = 99;                            // touching distance: always noticed
      if (inCone && d < range && !segmentBlocked(this.x, this.z, T.x, T.z, ctx.doorAngles)) {
        this.sees = true;
        const gain = d < 5 ? 2.5 : 1.0 + (T.moving ? 0.5 : 0);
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
      this.hooks.onSpotted?.();
    }

    // ---------- Behaviour ----------
    let speed = GUARD_SPEED[this.state] || 1.3;
    if (this.state === 'chase') {
      if (this.sees) this.lostFor = 0; else this.lostFor += dt;
      this.repath -= dt;
      if (this.repath <= 0 && this.lastSeen) { this.repath = 0.4; this.goTo(this.lastSeen.x, this.lastSeen.z); }
      if (T && this.lastSeen && this.sees && Math.hypot(T.x - this.x, T.z - this.z) < 1.05) {
        this.hooks.onCaught?.();
      }
      if (this.lostFor > 4) {
        this.hooks.log?.('GUARD: lost visual — searching');
        this.state = 'investigate'; this.searchLeft = 6;
      }
    } else if (!this.path.length) {
      // Arrived somewhere (or idle): look around, then pick the next thing.
      if (this.wait <= 0) { this.wait = 1.5 + Math.random() * 2.5; this.lookBase = this.yaw; }
      this.wait -= dt;
      this.yaw = this.lookBase + Math.sin((this.time) * 1.4) * 0.9;
      if (this.wait <= 0.05) {
        if ((this.state === 'investigate' || this.state === 'dispatched' || this.state === 'search') && this.searchLeft > 0) {
          // search a few random spots nearby / in the target room
          const room = this.searchRoom && this.state !== 'investigate' ? this.searchRoom : roomAt(this.x, this.z)?.id;
          if (room) { const p = this.nav.randomIn(room); this.goTo(p.x, p.z); }
          this.searchLeft -= 2;
          if (this.state === 'dispatched') this.state = 'search';
        } else if (this.state === 'dispatched') {
          this.state = 'search'; this.searchLeft = 8;
        } else {
          this.state = 'patrol';
          const rooms = layout.rooms.filter(r => r.id !== 'entry');
          const r = rooms[(Math.random() * rooms.length) | 0];
          const p = this.nav.randomIn(r.id);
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
          this.hooks.onDoor?.(d.id);
        }
      }
    }
  }

  /** Network snapshot for the Thief. */
  snapshot() {
    return { x: +this.x.toFixed(2), z: +this.z.toFixed(2), yaw: +this.yaw.toFixed(3), st: this.state, m: this.moving ? 1 : 0 };
  }
}

// -----------------------------------------------------------------------------
// 3D model: uniform, cap, torch in hand (+ optional real SpotLight + beam)
// -----------------------------------------------------------------------------
export function buildGuardModel({ light = true, shadows = false } = {}) {
  const g = new THREE.Group();
  const uniform = new THREE.MeshStandardMaterial({ color: 0x27303a, roughness: 0.85 });
  const skin = new THREE.MeshStandardMaterial({ color: 0x8a7060, roughness: 0.8 });
  const black = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.6 });
  const vest = new THREE.MeshStandardMaterial({ color: 0x9a9a40, roughness: 0.7, emissive: 0x111100 });
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.62, 0.26), uniform); torso.position.y = 1.22; g.add(torso);
  const band = new THREE.Mesh(new THREE.BoxGeometry(0.47, 0.06, 0.27), vest); band.position.y = 1.36; g.add(band);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 10), skin); head.position.y = 1.68; g.add(head);
  const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.07, 12), black); cap.position.y = 1.78; g.add(cap);
  const peak = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.015, 0.1), black); peak.position.set(0, 1.75, -0.14); g.add(peak);
  const legGeo = new THREE.BoxGeometry(0.15, 0.85, 0.16);
  const legL = new THREE.Mesh(legGeo, uniform), legR = new THREE.Mesh(legGeo, uniform);
  legL.geometry = legGeo.clone(); legL.geometry.translate(0, -0.425, 0); legR.geometry = legL.geometry;
  legL.position.set(-0.11, 0.9, 0); legR.position.set(0.11, 0.9, 0); g.add(legL, legR);
  const armGeo = new THREE.BoxGeometry(0.11, 0.55, 0.12); armGeo.translate(0, -0.27, 0);
  const armL = new THREE.Mesh(armGeo, uniform); armL.position.set(-0.29, 1.5, 0); g.add(armL);
  const armR = new THREE.Mesh(armGeo, uniform); armR.position.set(0.29, 1.5, 0); armR.rotation.x = -1.25; g.add(armR);
  const torch = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.22, 8), black);
  torch.rotation.x = Math.PI / 2; torch.position.set(0.29, 1.32, -0.55); g.add(torch);
  const lensMat = new THREE.MeshBasicMaterial({ color: 0xfff4d8 });
  const lens = new THREE.Mesh(new THREE.CircleGeometry(0.03, 10), lensMat);
  lens.position.set(0.29, 1.32, -0.665); lens.rotation.y = Math.PI; g.add(lens);
  g.traverse(o => { if (o.isMesh) { o.castShadow = shadows; o.receiveShadow = false; } });

  let spot = null, beam = null;
  if (light) {
    spot = new THREE.SpotLight(0xfff2d8, 55, 20, 0.33, 0.5, 2);
    spot.castShadow = false;
    spot.position.set(0.29, 1.32, -0.67);
    spot.target.position.set(0.29, 0.9, -6);
    g.add(spot, spot.target);
    // Fake volumetric beam so the Thief SEES the torch sweeping corridors
    const len = 7;
    const bg = new THREE.ConeGeometry(Math.tan(0.33) * len, len, 20, 1, true);
    bg.translate(0, -len / 2, 0); bg.rotateX(-Math.PI / 2);
    beam = new THREE.Mesh(bg, new THREE.MeshBasicMaterial({
      color: 0xfff2d8, transparent: true, opacity: 0.035, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    }));
    beam.position.copy(spot.position);
    beam.lookAt(new THREE.Vector3(0.29, 0.9, -6));
    g.add(beam);
  }

  const model = {
    group: g, spot,
    /** Pose from network/brain: map yaw (0 = east). */
    setPose(x, z, yaw, walkPhase = 0, moving = false) {
      g.position.set(x, 0, z);
      g.rotation.y = -yaw - Math.PI / 2;       // model faces -Z; map yaw 0 = +X
      const sw = moving ? Math.sin(walkPhase * Math.PI) * 0.5 : 0;
      legL.rotation.x = sw; legR.rotation.x = -sw;
      armL.rotation.x = -sw * 0.6;
      g.position.y = moving ? Math.abs(Math.cos(walkPhase * Math.PI)) * 0.03 : 0;
    },
  };
  return model;
}

/** Door the guard should open (exported for tests/tools). */
export const guardDoorIds = () => layout.doors.map(d => d.id).filter(id => doorById[id]);
