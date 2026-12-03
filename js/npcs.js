// =============================================================================
// npcs.js — the people (and the cat) who are in the building for innocent
// reasons. They exist so the Overseer can't treat every blip as the Thief.
//
//   HOST (Overseer):  CivilianBrain / CatBrain walk the nav grid on a script.
//   BOTH:             NpcViews turns the 5 Hz snapshots into animated models.
//
//   worker   M. OKAFOR (accounts) — working late in the offices, leaves on the
//            schedule by the main door.
//   driver   the delivery driver — comes in at the loading dock, drops a parcel
//            in storage, leaves.
//   janitor  the night janitor — starts a slow floor round after midnight.
//   cat      a stray that got in. Trips motion sensors and tripwires, knocks
//            things over.
//
// Civilians look a lot like the Thief on a 160×120 CCTV feed. That's the point.
// =============================================================================
import * as THREE from 'three';
import { layout, roomAt, roomById } from './world.js';
import { makeCharacter, gaitFor } from './characters.js';

export const NPC_DEFS = [
  { ni: 0, kind: 'worker',  name: 'M. OKAFOR (ACCOUNTS)', tint: 0x2c2f38, speed: 1.2, start: { x: 20.8, z: 5.9 } },
  { ni: 1, kind: 'driver',  name: 'DELIVERY DRIVER',      tint: 0x3a3a30, speed: 1.4, start: { x: 46.4, z: 25.2 } },
  { ni: 2, kind: 'janitor', name: 'NIGHT JANITOR',        tint: 0x34403a, speed: 0.9, start: { x: 4.2, z: 22.5 } },
  { ni: 3, kind: 'cat',     name: 'STRAY CAT',            speed: 0.8, start: { x: 10, z: 14 } },
];
const JANITOR_ROUTE = ['corrW', 'lockers', 'corrW', 'corrN', 'offices', 'corrN', 'corrE', 'storage', 'corrS', 'server', 'corrS', 'janitor'];
const WORKER_WANDER = ['offices', 'offices', 'corrN', 'lockers', 'corrW'];
const CAT_ROOMS = layout.rooms.filter(r => !r.crawl && r.id !== 'entry').map(r => r.id);
const rnd = (a, b) => a + Math.random() * (b - a);

// -----------------------------------------------------------------------------
// Host brains
// -----------------------------------------------------------------------------
export class CivilianBrain {
  /** hooks: { onDoor(id, npc), onGone(npc) } */
  constructor(nav, def, hooks = {}) {
    this.nav = nav; this.def = def; this.hooks = hooks;
    this.ni = def.ni; this.kind = def.kind; this.name = def.name;
    this.reset();
  }

  reset() {
    const s = this.def.start;
    this.x = s.x; this.z = s.z; this.yaw = -Math.PI / 2;
    this.path = []; this.queue = [];
    this.wait = rnd(8, 20);
    this.moving = false;
    this.time = 0;
    this.openedDoors = {};
    this.active = this.kind === 'worker' || this.kind === 'cat';
    this.mode = 'idle';           // idle | route | leave | flee | gone
    this.leaveTo = null;
    this.witness = 0;             // 0..1 → calls it in
    this.reported = false;
    this.home = { ...s };
    this.unlockT = 0;
    this.knock = rnd(45, 80);     // cat: knocks something over
  }

  spawn(at = this.def.start) { this.active = true; this.x = at.x; this.z = at.z; this.mode = 'idle'; this.wait = 0.5; }

  /** Walk a list of points [{x,z,wait}] in order. */
  route(points, mode = 'route') { this.queue = points.slice(); this.mode = mode; this._next(); }

  /** Walk to (x,z) and disappear (leave the building). */
  leave(x, z) { this.mode = 'leave'; this.queue = []; this.leaveTo = { x, z }; this.path = this.nav.path(this.x, this.z, x, z); }

  _next() {
    const p = this.queue.shift();
    if (!p) { this.path = []; if (this.mode === 'route') this.mode = 'idle'; this.wait = rnd(4, 10); return; }
    this.path = this.nav.path(this.x, this.z, p.x, p.z);
    this.hold = p.wait || 0;
  }

  get room() { return roomAt(this.x, this.z)?.id || null; }

  /** ctx: { doorAngles, locks } */
  update(dt, ctx) {
    this.time += dt;
    this.moving = false;
    if (!this.active) return;
    let speed = this.def.speed * (this.mode === 'flee' ? 2.2 : 1);
    if (this.unlockT > 0) { this.unlockT -= dt; return; }
    if (!this.path.length) {
      if (this.mode === 'leave' || this.mode === 'flee') {
        this.active = false; this.mode = 'gone'; this.hooks.onGone?.(this); return;
      }
      if (this.hold > 0) { this.hold -= dt; this.yaw += Math.sin(this.time * 0.7) * dt * 0.6; return; }
      if (this.queue.length) { this._next(); return; }
      this.wait -= dt;
      if (this.wait <= 0) this._wander();
      return;
    }
    const tgt = this.path[0];
    const dx = tgt.x - this.x, dz = tgt.z - this.z, d = Math.hypot(dx, dz);
    if (d < 0.15) { this.path.shift(); if (!this.path.length && this.mode === 'route') this.hold = this.hold || 0; return; }
    // Staff have keys, but a locked door still takes a moment.
    if (this.kind !== 'cat' && ctx.locks) {
      for (const door of layout.doors) {
        if (!ctx.locks[door.id] || door.bars) continue;
        if (Math.hypot(door.x - this.x, door.z - this.z) > 1.2) continue;
        const side = q => (door.axis === 'x' ? Math.sign(q.z - door.z) : Math.sign(q.x - door.x));
        if (side(this) !== side(tgt) && (this.openedDoors[door.id] || -99) < this.time - 4) {
          this.openedDoors[door.id] = this.time; this.unlockT = 2.2; this.hooks.onDoor?.(door.id, this); return;
        }
      }
    }
    const step = Math.min(d, speed * dt);
    this.x += dx / d * step; this.z += dz / d * step;
    let dy = Math.atan2(dz, dx) - this.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    this.yaw += dy * Math.min(1, dt * 6);
    this.moving = true;
    // Open doors in the way (cats squeeze through gaps — they don't open anything)
    if (this.kind !== 'cat') {
      for (const door of layout.doors) {
        if (Math.hypot(door.x - this.x, door.z - this.z) < 1.4 && (ctx.doorAngles[door.id] || 0) < 60) {
          if ((this.openedDoors[door.id] || -99) < this.time - 3) { this.openedDoors[door.id] = this.time; this.hooks.onDoor?.(door.id, this); }
        }
      }
    }
  }

  _wander() {
    let room;
    if (this.kind === 'cat') room = CAT_ROOMS[(Math.random() * CAT_ROOMS.length) | 0];
    else if (this.kind === 'worker') {
      // Mostly back at the desk, sometimes a coffee / locker trip.
      if (Math.random() < 0.55) { this.path = this.nav.path(this.x, this.z, this.home.x, this.home.z); this.wait = rnd(15, 30); return; }
      room = WORKER_WANDER[(Math.random() * WORKER_WANDER.length) | 0];
    } else if (this.kind === 'janitor') {
      this.route(JANITOR_ROUTE.map(r => ({ ...this.nav.randomIn(r), wait: rnd(5, 10) })));
      return;
    } else room = this.room || 'dock';
    const p = this.nav.randomIn(room);
    this.path = this.nav.path(this.x, this.z, p.x, p.z);
    this.wait = this.kind === 'cat' ? rnd(4, 12) : rnd(8, 18);
  }

  snapshot() {
    return { ni: this.ni, k: this.kind, x: +this.x.toFixed(2), z: +this.z.toFixed(2), yaw: +this.yaw.toFixed(2), m: this.moving ? 1 : 0, on: this.active ? 1 : 0, f: this.mode === 'flee' ? 1 : 0 };
  }
}

/** Can a civilian see point (x,z)? 100° cone, lit range 12 m, dark 5 m. */
export function civilianSees(npc, x, z, lit, losBlocked, doorAngles) {
  const dx = x - npc.x, dz = z - npc.z, d = Math.hypot(dx, dz);
  if (d > (lit ? 12 : 5)) return false;
  let diff = Math.atan2(dz, dx) - npc.yaw; diff = Math.atan2(Math.sin(diff), Math.cos(diff));
  if (Math.abs(diff) > 0.87 && d > 1.2) return false;
  return !losBlocked(npc.x, npc.z, x, z, doorAngles, false);
}

// -----------------------------------------------------------------------------
// Models (both sides)
// -----------------------------------------------------------------------------
function buildCat() {
  const g = new THREE.Group();
  const m = new THREE.MeshStandardMaterial({ color: 0x2a2622, roughness: 1 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.14, 0.42), m); body.position.y = 0.2; g.add(body);
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.12, 0.12), m); head.position.set(0, 0.3, 0.24); g.add(head);
  for (const s of [-1, 1]) {
    const ear = new THREE.Mesh(new THREE.ConeGeometry(0.025, 0.06, 4), m); ear.position.set(s * 0.04, 0.38, 0.24); g.add(ear);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.012, 6, 4), new THREE.MeshBasicMaterial({ color: 0x99ff66 }));
    eye.position.set(s * 0.032, 0.31, 0.305); g.add(eye);   // eyeshine in NV and torchlight
  }
  const tail = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.03, 0.3), m); tail.position.set(0, 0.3, -0.3); tail.rotation.x = 0.7; g.add(tail);
  const legs = [];
  for (const [lx, lz] of [[-0.05, 0.14], [0.05, 0.14], [-0.05, -0.14], [0.05, -0.14]]) {
    const l = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.14, 0.035), m); l.position.set(lx, 0.07, lz); g.add(l); legs.push(l);
  }
  g.userData = { legs, tail };
  return g;
}

/** Renders the NPC snapshots the host sends (or the host's own brains). */
export class NpcViews {
  constructor(scene, { shadows = false } = {}) {
    this.scene = scene; this.shadows = shadows;
    this.v = {};           // ni -> { kind, model|ch, snaps, view }
  }

  _ensure(ni, kind) {
    let V = this.v[ni];
    if (V) return V;
    const def = NPC_DEFS.find(d => d.ni === ni) || { kind };
    if (kind === 'cat') { const g = buildCat(); this.scene.add(g); V = { kind, group: g }; }
    else { const ch = makeCharacter('thief', { tint: def.tint, shadows: this.shadows }); this.scene.add(ch.group); V = { kind, ch, group: ch.group }; }
    V.snaps = []; V.view = null; V.speed = 0; V.def = def;
    V.group.visible = false;
    this.v[ni] = V;
    return V;
  }

  /** A network snapshot {ni,k,x,z,yaw,m,on}. */
  snap(m) {
    const V = this._ensure(m.ni, m.k);
    V.snaps.push({ ...m, t: performance.now() });
    if (V.snaps.length > 12) V.snaps.shift();
    V.group.visible = m.on !== 0;
  }

  /** Host: pose straight from a brain (no interpolation needed). */
  direct(b) {
    const V = this._ensure(b.ni, b.kind);
    V.group.visible = b.active;
    V.view = { x: b.x, z: b.z, yaw: b.yaw, m: b.moving ? 1 : 0, f: b.mode === 'flee' ? 1 : 0, k: b.kind, ni: b.ni };
    this._pose(V, 1 / 60);
  }

  update(dt) {
    const rt = performance.now() - 220;
    for (const ni in this.v) {
      const V = this.v[ni], s = V.snaps;
      if (!s.length) continue;
      if (!V.group.visible) { V.view = null; continue; }
      let i = s.length - 1;
      while (i > 0 && s[i - 1].t > rt) i--;
      const a = s[Math.max(0, i - 1)], b = s[i];
      const k = Math.max(0, Math.min(1, (rt - a.t) / Math.max(1, b.t - a.t)));
      let dy = b.yaw - a.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      V.view = { x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k, yaw: a.yaw + dy * k, m: b.m, f: b.f, k: b.k, ni: +ni };
      this._pose(V, dt);
    }
  }

  _pose(V, dt) {
    const w = V.view;
    if (!w) return;
    const prev = V.last;
    if (prev && dt > 0) V.speed += (Math.hypot(w.x - prev.x, w.z - prev.z) / Math.max(dt, 1e-3) - V.speed) * Math.min(1, dt * 6);
    V.last = { x: w.x, z: w.z };
    if (V.kind === 'cat') {
      V.group.position.set(w.x, 0, w.z);
      V.group.rotation.y = Math.PI / 2 - w.yaw;
      const ph = performance.now() / 90;
      V.group.userData.legs.forEach((l, i) => { l.rotation.x = w.m ? Math.sin(ph + (i % 2 ? Math.PI : 0) + (i > 1 ? 0.5 : 0)) * 0.5 : 0; });
      V.group.userData.tail.rotation.y = Math.sin(ph / 4) * 0.4;
      return;
    }
    V.ch.pose({ x: w.x, z: w.z, facing: w.yaw, gait: gaitFor(w.m ? Math.max(V.speed, 0.6) : 0, { running: !!w.f }), speed: V.speed });
  }

  /** Visible NPC poses: [{ni,k,x,z,yaw,m}] */
  list() { return Object.values(this.v).map(V => V.view).filter(Boolean).filter((w) => this.v[w.ni].group.visible); }

  reset() { for (const ni in this.v) { this.v[ni].snaps = []; this.v[ni].view = null; this.v[ni].group.visible = false; } }
}

export const npcName = ni => NPC_DEFS.find(d => d.ni === ni)?.name || 'SOMEONE';
export const roomName = id => roomById[id]?.name.toLowerCase() || 'building';
