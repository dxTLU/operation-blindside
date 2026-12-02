// =============================================================================
// world.js — the map. Exports:
//   layout        : plain data describing the building (shared by both roles)
//   buildWorld()  : creates the 3D meshes, lights and colliders from `layout`
//   resolveCircle : pushes a circle (the player) out of walls/doors
//   roomAt()      : which room a point is in
//   segmentBlocked: 2D line-of-sight test against walls (used by cameras)
//
// Coordinates: metres. X goes east (right on the blueprint), Z goes south
// (down on the blueprint), Y is up. The building sits on a 4 m grid.
// =============================================================================
import * as THREE from 'three';
import { CFG } from './state.js';

export const WALL_H = 3.2;     // ceiling height
export const WALL_T = 0.3;     // wall thickness
export const DOOR_W = 1.6;     // door width
export const DOOR_H = 2.4;     // door height (a lintel fills the gap above)

// -----------------------------------------------------------------------------
// LAYOUT DATA — edit this to change the map. Both clients build from it.
// -----------------------------------------------------------------------------
export const layout = {
  bounds: { x0: 0, z0: 0, x1: 40, z1: 14 },

  // Rooms are rectangles [x0,z0] -> [x1,z1]. Used for labels, lighting rules,
  // "which room is the thief in" and the trapped-in-a-room rule.
  rooms: [
    { id: 'entry',  name: 'ENTRY / EXTRACTION', x0: 0,  z0: 0, x1: 8,  z1: 8 , reverb: 'small' , floor: 'concrete' },
    { id: 'corrA',  name: 'CORRIDOR A',         x0: 8,  z0: 2, x1: 24, z1: 6, corridor: true , reverb: 'corridor' , floor: 'concrete' },
    { id: 'sec',    name: 'SECURITY OFFICE',    x0: 8,  z0: 6, x1: 16, z1: 14 , reverb: 'small' , floor: 'tile' },
    { id: 'server', name: 'SERVER ROOM',        x0: 16, z0: 6, x1: 24, z1: 14 , reverb: 'dead' , floor: 'metal' },
    { id: 'corrB',  name: 'CORRIDOR B',         x0: 24, z0: 2, x1: 40, z1: 6, corridor: true , reverb: 'corridor' , floor: 'concrete' },
    { id: 'vent',   name: 'VENT ROOM',          x0: 24, z0: 6, x1: 32, z1: 14 , reverb: 'small' , floor: 'metal' },
    { id: 'vault',  name: 'VAULT',              x0: 32, z0: 6, x1: 40, z1: 14 , reverb: 'large' , floor: 'concrete' },
  ],

  // Wall centre-lines. 'x' walls run along X at a fixed z; 'z' walls run along
  // Z at a fixed x. Door gaps are cut out automatically where doors sit.
  walls: [
    { axis: 'z', at: 0,  from: 0, to: 8 },
    { axis: 'z', at: 8,  from: 0, to: 14 },
    { axis: 'z', at: 16, from: 6, to: 14 },
    { axis: 'z', at: 24, from: 2, to: 14 },
    { axis: 'z', at: 32, from: 6, to: 14 },
    { axis: 'z', at: 40, from: 2, to: 14 },
    { axis: 'x', at: 0,  from: 0, to: 8 },
    { axis: 'x', at: 8,  from: 0, to: 8 },
    { axis: 'x', at: 2,  from: 8, to: 40 },
    { axis: 'x', at: 6,  from: 8, to: 40 },
    { axis: 'x', at: 14, from: 8, to: 40 },
  ],

  // Hinged doors. axis = direction of the wall the door sits in.
  // swing = +1/-1 picks which side the door opens towards.
  doors: [
    { id: 'D1', name: 'ENTRY DOOR',    axis: 'z', x: 8,  z: 4, swing: -1, rooms: ['entry', 'corrA'] },
    { id: 'D2', name: 'SECURITY DOOR', axis: 'x', x: 12, z: 6, swing: -1, rooms: ['corrA', 'sec'] },
    { id: 'D3', name: 'SERVER DOOR',   axis: 'x', x: 20, z: 6, swing: -1, rooms: ['corrA', 'server'] },
    { id: 'D4', name: 'BULKHEAD A/B',  axis: 'z', x: 24, z: 4, swing: -1, rooms: ['corrA', 'corrB'] },
    { id: 'D5', name: 'VENT DOOR',     axis: 'x', x: 28, z: 6, swing: -1, rooms: ['corrB', 'vent'] },
    { id: 'D6', name: 'VAULT DOOR',    axis: 'x', x: 36, z: 6, swing: -1, rooms: ['corrB', 'vault'] },
  ],

  // Room lights (PointLights). `breaker` groups lights for the kill switch.
  lights: [
    { id: 'L1', room: 'entry',  x: 4,  z: 4,  breaker: 'A' },
    { id: 'L2', room: 'corrA',  x: 16, z: 4,  breaker: 'A' },
    { id: 'L3', room: 'sec',    x: 12, z: 10, breaker: 'A' },
    { id: 'L4', room: 'server', x: 20, z: 10, breaker: 'B' },
    { id: 'L5', room: 'corrB',  x: 32, z: 4,  breaker: 'B' },
    { id: 'L6', room: 'vault',  x: 36, z: 10, breaker: 'B' },
  ],
  breakers: [
    { id: 'A', name: 'BREAKER A (WEST)', x: 9.2,  z: 12.8 },
    { id: 'B', name: 'BREAKER B (EAST)', x: 10.4, z: 12.8 },
  ],

  // Security cameras. yaw = direction in the map plane (radians, 0 = east,
  // PI/2 = south). fov in degrees. nv = night-vision camera: sees in the dark
  // up to nvRange, and sees the Thief's infrared lamp at full range.
  // sweep = how far (radians) the Overseer can turn it either side of yaw.
  cameras: [
    { id: 'C1', name: 'CAM 1 // CORRIDOR A',    x: 8.4,  y: 2.9, z: 2.4,  yaw: 0.18,           fov: 60, range: 16, nv: false, sweep: 0.55 },
    { id: 'C2', name: 'CAM 2 // CORRIDOR B (NV)', x: 39.6, y: 2.9, z: 2.4,  yaw: Math.PI - 0.18, fov: 60, range: 16, nv: true, nvRange: 6, sweep: 0.55 },
    { id: 'C3', name: 'CAM 3 // VAULT (NV)',    x: 39.6, y: 2.9, z: 13.6, yaw: -2.36,          fov: 70, range: 11, nv: true, nvRange: 6, sweep: 0.6 },
  ],

  // Sensors: 'motion' trips when the thief moves inside the radius,
  // 'sound' trips on sprinting or noise events (creaks, drops) inside it.
  sensors: [
    { id: 'S1', name: 'MOTION: CORRIDOR A', kind: 'motion', x: 18, z: 4,  r: 2.0 },
    { id: 'S2', name: 'MOTION: SERVER ROOM', kind: 'motion', x: 20, z: 11, r: 2.5 },
    { id: 'S3', name: 'SOUND: VAULT',       kind: 'sound',  x: 36, z: 9,  r: 6.0 },
  ],

  // Ceiling gas vents: the Overseer can gas any room except the entry.
  vents: [
    { room: 'corrA',  x: 12, z: 4 },
    { room: 'sec',    x: 14, z: 8.5 },
    { room: 'server', x: 20, z: 8 },
    { room: 'corrB',  x: 35, z: 4 },
    { room: 'vent',   x: 28, z: 10 },
    { room: 'vault',  x: 34.5, z: 9.5 },
  ],
  alarm: { id: 'alarm', x: 16, z: 2.25 },

  // Hiding spots. face = direction (radians, map yaw) the Thief looks out.
  hides: [
    { id: 'H1', type: 'locker', name: 'LOCKER', x: 0.45, z: 5.2,   face: 0 },
    { id: 'H2', type: 'locker', name: 'LOCKER', x: 20.5, z: 2.45,  face: Math.PI / 2 },
    { id: 'H3', type: 'locker', name: 'LOCKER', x: 30.5, z: 2.45,  face: Math.PI / 2 },
    { id: 'H4', type: 'locker', name: 'LOCKER', x: 18.6, z: 13.55, face: -Math.PI / 2 },
    { id: 'H5', type: 'locker', name: 'LOCKER', x: 31.55, z: 12.4, face: Math.PI },
    { id: 'H6', type: 'desk',   name: 'UNDER DESK', x: 12, z: 12.6, face: -Math.PI / 2 },
  ],

  // The two loot items. Each round they spawn together in ONE of the loot
  // rooms below; that room's door needs a KEYCARD hidden somewhere else.
  loot: [
    { id: 'gold', name: 'GOLD BAR',  heavy: true },
    { id: 'docs', name: 'DOCUMENTS', heavy: false },
  ],
  lootRooms: [
    { room: 'vault',  door: 'D6', gold: [37.5, 0.8, 12.6], docs: [34.0, 0.9, 12.8] },
    { room: 'server', door: 'D3', gold: [20.2, 0.8, 13.3], docs: [22.0, 0.9, 13.3] },
    { room: 'sec',    door: 'D2', gold: [15.2, 0.8, 9.5],  docs: [13.0, 0.78, 12.4] },
  ],
  // Possible keycard spots [x, y(surface height), z]; never in the loot room.
  keySpots: [
    { room: 'corrA',  at: [22.5, 0.9, 2.9] },
    { room: 'corrB',  at: [26.2, 0.0, 5.5] },
    { room: 'vent',   at: [26.0, 1.2, 13.0] },
    { room: 'sec',    at: [10.8, 0.78, 12.7] },
    { room: 'server', at: [16.7, 0.0, 7.0] },
    { room: 'vault',  at: [38.8, 1.4, 9.0] },
  ],

  spawn: { x: 2.4, z: 2.4, yaw: -1.85 }, // facing the entry door (east)
  extraction: { x0: 0.6, z0: 0.6, x1: 3.6, z1: 3.6 },
};

// Handy lookups
export const roomById = Object.fromEntries(layout.rooms.map(r => [r.id, r]));
export const doorById = Object.fromEntries(layout.doors.map(d => [d.id, d]));
export const hideById = Object.fromEntries(layout.hides.map(h => [h.id, h]));

/** Host: roll this round's loot room + keycard spot. */
export function rollRoundSetup() {
  const L = layout.lootRooms[(Math.random() * layout.lootRooms.length) | 0];
  const spots = layout.keySpots.filter(k => k.room !== L.room);
  const key = spots[(Math.random() * spots.length) | 0];
  return { lootRoom: L.room, door: L.door, gold: L.gold, docs: L.docs, key: key.at, keyRoom: key.room };
}

/** Which room contains point (x,z)? Returns the room object or null. */
export function roomAt(x, z) {
  for (const r of layout.rooms) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return r;
  }
  return null;
}

// -----------------------------------------------------------------------------
// Door maths (shared): where is the hinge and which way does the door point?
// A door is a flat board that rotates around a vertical hinge at one end.
// -----------------------------------------------------------------------------
/** Base rotation (radians around Y) for a closed door. */
function doorBaseYaw(d) { return d.axis === 'x' ? 0 : -Math.PI / 2; }

/** Hinge point in the XZ plane. */
export function doorHinge(d) {
  return d.axis === 'x' ? { x: d.x - DOOR_W / 2, z: d.z } : { x: d.x, z: d.z - DOOR_W / 2 };
}

/** Rotation around Y for a door open by `angleDeg`. */
export function doorYaw(d, angleDeg) {
  return doorBaseYaw(d) + d.swing * THREE.MathUtils.degToRad(angleDeg);
}

/** Unit vector (x,z) from hinge to the free edge of the door. */
export function doorDir(d, angleDeg) {
  const phi = doorYaw(d, angleDeg);
  // A rotation of phi around Y turns local +X into (cos phi, -sin phi) in XZ.
  return { x: Math.cos(phi), z: -Math.sin(phi) };
}

// -----------------------------------------------------------------------------
// Collision: every solid thing is an oriented rectangle in the XZ plane:
//   { cx, cz, hx, hz, ux, uz }  centre, half sizes, and unit "local X" axis.
// Walls use ux=1,uz=0. Doors rotate their axis with the door angle.
// -----------------------------------------------------------------------------
export function makeBoxCollider(cx, cz, hx, hz) {
  return { cx, cz, hx, hz, ux: 1, uz: 0 };
}

/** Push a circle at pos {x,z} with radius r out of all colliders (in place). */
export function resolveCircle(pos, r, colliders) {
  for (let iter = 0; iter < 3; iter++) {
    let moved = false;
    for (const c of colliders) {
      if (c.disabled) continue;
      // Move the point into the box's local space.
      const dx = pos.x - c.cx, dz = pos.z - c.cz;
      const lx = dx * c.ux + dz * c.uz;      // along local X
      const lz = -dx * c.uz + dz * c.ux;     // along local Z
      // Closest point on the box to the circle centre.
      const qx = Math.max(-c.hx, Math.min(c.hx, lx));
      const qz = Math.max(-c.hz, Math.min(c.hz, lz));
      let ox = lx - qx, oz = lz - qz;
      let d2 = ox * ox + oz * oz;
      if (d2 >= r * r) continue;
      let px, pz; // push in local space
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2);
        px = ox / d * (r - d); pz = oz / d * (r - d);
      } else {
        // Centre is inside the box: push out along the shallowest axis.
        const penX = c.hx - Math.abs(lx) + r, penZ = c.hz - Math.abs(lz) + r;
        if (penX < penZ) { px = Math.sign(lx || 1) * penX; pz = 0; }
        else { px = 0; pz = Math.sign(lz || 1) * penZ; }
      }
      // Back to world space.
      pos.x += px * c.ux - pz * c.uz;
      pos.z += px * c.uz + pz * c.ux;
      moved = true;
    }
    if (!moved) break;
  }
}

// -----------------------------------------------------------------------------
// Wall segments with the door gaps cut out (pure data, used by the 3D builder,
// the blueprint renderer and the camera line-of-sight test).
// Returns [{x0,z0,x1,z1}] centre-line segments.
// -----------------------------------------------------------------------------
let _segCache = null;
export function wallSegments() {
  if (_segCache) return _segCache.slice();
  const out = [];
  const gap = DOOR_W / 2 + 0.05;
  for (const w of layout.walls) {
    // Door positions along this wall line.
    const cuts = layout.doors
      .filter(d => d.axis === (w.axis === 'x' ? 'x' : 'z') &&
        Math.abs((w.axis === 'x' ? d.z : d.x) - w.at) < 0.01)
      .map(d => (w.axis === 'x' ? d.x : d.z))
      .filter(p => p > w.from && p < w.to)
      .sort((a, b) => a - b);
    let start = w.from;
    const pieces = [];
    for (const c of cuts) { pieces.push([start, c - gap]); start = c + gap; }
    pieces.push([start, w.to]);
    for (const [a, b] of pieces) {
      if (b - a < 0.01) continue;
      out.push(w.axis === 'x'
        ? { x0: a, z0: w.at, x1: b, z1: w.at }
        : { x0: w.at, z0: a, x1: w.at, z1: b });
    }
  }
  _segCache = out;
  return out.slice();
}

/** Does the 2D segment A->B cross any wall (or closed door)? */
export function segmentBlocked(ax, az, bx, bz, doorAngles = {}) {
  const segs = wallSegments();
  // Closed-ish doors also block sight.
  for (const d of layout.doors) {
    if ((doorAngles[d.id] || 0) < 20) {
      segs.push(d.axis === 'x'
        ? { x0: d.x - DOOR_W / 2, z0: d.z, x1: d.x + DOOR_W / 2, z1: d.z }
        : { x0: d.x, z0: d.z - DOOR_W / 2, x1: d.x, z1: d.z + DOOR_W / 2 });
    }
  }
  for (const s of segs) {
    if (segIntersect(ax, az, bx, bz, s.x0, s.z0, s.x1, s.z1)) return true;
  }
  return false;
}

/** Distance from (x,z) along (dx,dz) to the nearest wall face (max `max`). */
export function rayToWall(x, z, dx, dz, max = 8) {
  let best = max;
  for (const sgm of wallSegments()) {
    // Treat each wall as its centre-line; subtract half thickness after.
    const ex = sgm.x1 - sgm.x0, ez = sgm.z1 - sgm.z0;
    const den = dx * ez - dz * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((sgm.x0 - x) * ez - (sgm.z0 - z) * ex) / den;
    const u = ((sgm.x0 - x) * dz - (sgm.z0 - z) * dx) / den;
    if (t > 0 && u >= -0.02 && u <= 1.02 && t < best) best = t;
  }
  return Math.max(0, best - WALL_T / 2);
}

/** Tripwire across the narrow way at (x,z): returns {x0,z0,x1,z1} or null. */
export function tripwireAt(x, z) {
  const room = roomAt(x, z);
  if (!room || room.id === 'entry') return null;
  const ex = rayToWall(x, z, 1, 0) + rayToWall(x, z, -1, 0);
  const ez = rayToWall(x, z, 0, 1) + rayToWall(x, z, 0, -1);
  // Stretch across whichever direction is narrower (corridor width, doorway…)
  if (Math.min(ex, ez) > 5) return null;
  if (ez <= ex) return { x0: x, z0: z - rayToWall(x, z, 0, -1), x1: x, z1: z + rayToWall(x, z, 0, 1) };
  return { x0: x - rayToWall(x, z, -1, 0), z0: z, x1: x + rayToWall(x, z, 1, 0), z1: z };
}

function segIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const d1x = bx - ax, d1y = by - ay, d2x = dx - cx, d2y = dy - cy;
  const den = d1x * d2y - d1y * d2x;
  if (Math.abs(den) < 1e-9) return false;
  const t = ((cx - ax) * d2y - (cy - ay) * d2x) / den;
  const u = ((cx - ax) * d1y - (cy - ay) * d1x) / den;
  return t > 0 && t < 1 && u >= 0 && u <= 1;
}

// -----------------------------------------------------------------------------
// Procedural textures (canvas noise — no image files).
// -----------------------------------------------------------------------------
function makeConcreteTexture(size = 256, opts = {}) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const base = opts.base ?? 92;
  // 1) Per-pixel noise
  const img = g.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const n = base + (Math.random() - 0.5) * 40;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = n;
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  // 2) Soft blotches / stains
  for (let i = 0; i < 40; i++) {
    const x = Math.random() * size, y = Math.random() * size, r = 8 + Math.random() * 40;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    const dark = Math.random() < 0.7;
    grad.addColorStop(0, dark ? 'rgba(20,20,20,0.35)' : 'rgba(200,200,200,0.12)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  // 3) Drip stains running down
  if (opts.drips !== false) {
    for (let i = 0; i < 12; i++) {
      const x = Math.random() * size, len = 30 + Math.random() * 120;
      g.fillStyle = 'rgba(10,10,10,0.18)';
      g.fillRect(x, 0, 1 + Math.random() * 3, len);
    }
  }
  // 4) Panel lines
  g.strokeStyle = 'rgba(0,0,0,0.55)';
  g.lineWidth = 2;
  const step = opts.panel ?? size / 2;
  for (let p = 0; p <= size; p += step) {
    g.beginPath(); g.moveTo(p, 0); g.lineTo(p, size); g.stroke();
    if (opts.grid) { g.beginPath(); g.moveTo(0, p); g.lineTo(size, p); g.stroke(); }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Make a box mesh whose UVs repeat every `tile` metres (so textures don't stretch). */
const boxGeoCache = new Map();
function tiledBox(w, h, d, tile) {
  const key = `${w.toFixed(2)}|${h.toFixed(2)}|${d.toFixed(2)}|${tile}`;
  if (boxGeoCache.has(key)) return boxGeoCache.get(key);
  const geo = new THREE.BoxGeometry(w, h, d);
  const uv = geo.attributes.uv;
  // BoxGeometry faces: +x, -x, +y, -y, +z, -z (4 vertices each)
  const dims = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) {
    for (let v = 0; v < 4; v++) {
      const i = f * 4 + v;
      uv.setXY(i, uv.getX(i) * dims[f][0] / tile, uv.getY(i) * dims[f][1] / tile);
    }
  }
  boxGeoCache.set(key, geo);
  return geo;
}

// -----------------------------------------------------------------------------
// buildWorld(scene, { shadows }) — creates everything and returns a handle:
//   colliders, doors{id:{group,mesh,angle,...}}, setDoorAngle(id,deg),
//   setLight(id,on), update(dt,time), loot{id:mesh}, cameraMeshes, alarmLight
// -----------------------------------------------------------------------------
export function buildWorld(scene, { shadows = true } = {}) {
  const colliders = [];
  const world = { colliders, doors: {}, lights: {}, loot: {}, doorMeshes: [], lootMeshes: [] };

  // ---- Materials (shared) ----
  const wallTex = makeConcreteTexture(256, { base: 96, panel: 128 });
  const floorTex = makeConcreteTexture(256, { base: 70, drips: false, panel: 64, grid: true });
  const ceilTex = makeConcreteTexture(128, { base: 50, drips: false, panel: 128 });
  const wallMat = new THREE.MeshStandardMaterial({ map: wallTex, roughness: 0.9, metalness: 0.0 });
  const floorMat = new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.85 });
  const ceilMat = new THREE.MeshStandardMaterial({ map: ceilTex, roughness: 1 });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0x5a5f63, roughness: 0.5, metalness: 0.6 });
  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x23272a, roughness: 0.6, metalness: 0.5 });
  const crateMat = new THREE.MeshStandardMaterial({ color: 0x6b5a40, roughness: 0.95 });
  const doorMat = new THREE.MeshStandardMaterial({ color: 0x4c5458, roughness: 0.55, metalness: 0.4 });

  const cast = (m, castS = true, recv = true) => {
    m.castShadow = castS && shadows; m.receiveShadow = recv && shadows; return m;
  };

  // ---- Floor & ceiling ----
  const { x0, z0, x1, z1 } = layout.bounds;
  const W = x1 - x0 + 2, D = z1 - z0 + 2;
  floorTex.repeat.set(W / 4, D / 4);
  ceilTex.repeat.set(W / 4, D / 4);
  const floor = cast(new THREE.Mesh(new THREE.PlaneGeometry(W, D), floorMat), false, true);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set((x0 + x1) / 2, 0, (z0 + z1) / 2);
  scene.add(floor);
  const ceil = cast(new THREE.Mesh(new THREE.PlaneGeometry(W, D), ceilMat), false, true);
  ceil.rotation.x = Math.PI / 2;
  ceil.position.set((x0 + x1) / 2, WALL_H, (z0 + z1) / 2);
  scene.add(ceil);

  // ---- Walls ----
  for (const s of wallSegments()) {
    const horiz = s.z0 === s.z1;
    const len = horiz ? s.x1 - s.x0 : s.z1 - s.z0;
    const sx = horiz ? len + WALL_T : WALL_T, sz = horiz ? WALL_T : len + WALL_T;
    const mesh = cast(new THREE.Mesh(tiledBox(sx, WALL_H, sz, 3), wallMat));
    mesh.position.set((s.x0 + s.x1) / 2, WALL_H / 2, (s.z0 + s.z1) / 2);
    scene.add(mesh);
    colliders.push(makeBoxCollider(mesh.position.x, mesh.position.z, sx / 2, sz / 2));
  }

  // ---- Doors (hinged boxes) + lintels above them ----
  const doorGeo = new THREE.BoxGeometry(DOOR_W, DOOR_H, 0.08);
  doorGeo.translate(DOOR_W / 2, DOOR_H / 2, 0); // pivot at the hinge edge
  const handleGeo = new THREE.BoxGeometry(0.04, 0.04, 0.22);
  const plateGeo = new THREE.BoxGeometry(0.5, 0.3, 0.1);
  for (const d of layout.doors) {
    const lintelLen = DOOR_W + 0.2;
    const lintel = cast(new THREE.Mesh(
      tiledBox(d.axis === 'x' ? lintelLen : WALL_T, WALL_H - DOOR_H, d.axis === 'x' ? WALL_T : lintelLen, 3), wallMat));
    lintel.position.set(d.x, DOOR_H + (WALL_H - DOOR_H) / 2, d.z);
    scene.add(lintel);

    const group = new THREE.Group();
    const h = doorHinge(d);
    group.position.set(h.x, 0, h.z);
    const mesh = cast(new THREE.Mesh(doorGeo, doorMat));
    mesh.userData.doorId = d.id;
    group.add(mesh);
    // Little details: kick plate and a handle so the door reads as a door.
    const plate = new THREE.Mesh(plateGeo, darkMetal);
    plate.position.set(DOOR_W * 0.7, 0.2, 0); group.add(plate);
    const handle = new THREE.Mesh(handleGeo, metalMat);
    handle.position.set(DOOR_W - 0.18, 1.0, 0); handle.userData.doorId = d.id; group.add(handle);
    // Lock LED (red when locked, green otherwise) on both faces.
    const ledMat = new THREE.MeshBasicMaterial({ color: 0x00ff44 });
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.1), ledMat);
    led.position.set(DOOR_W - 0.18, 1.25, 0); group.add(led);
    scene.add(group);

    const collider = { cx: 0, cz: 0, hx: DOOR_W / 2, hz: 0.06, ux: 1, uz: 0, doorId: d.id };
    colliders.push(collider);
    const door = { def: d, group, mesh, collider, angle: 0, locked: false, ledMat };
    world.doors[d.id] = door;
    world.doorMeshes.push(mesh, handle);
  }

  /** Set a door's opening angle (degrees, clamped) and update its collider. */
  world.setDoorAngle = (id, deg, rattle = 0) => {
    const door = world.doors[id];
    if (!door) return;
    door.angle = Math.max(0, Math.min(CFG.DOOR_MAX_ANGLE, deg));
    const shown = door.angle + rattle;
    door.group.rotation.y = doorYaw(door.def, shown);
    const h = doorHinge(door.def), dir = doorDir(door.def, shown);
    door.collider.cx = h.x + dir.x * DOOR_W / 2;
    door.collider.cz = h.z + dir.z * DOOR_W / 2;
    door.collider.ux = dir.x; door.collider.uz = dir.z;
  };
  world.setDoorLocked = (id, locked) => {
    const door = world.doors[id];
    if (!door) return;
    door.locked = locked;
    door.ledMat.color.set(locked ? 0xff1a1a : 0x00ff44);
  };
  for (const id in world.doors) world.setDoorAngle(id, 0);

  // ---- Room lights (PointLights, no shadows) ----
  const lampGeo = new THREE.BoxGeometry(0.9, 0.06, 0.25);
  for (const L of layout.lights) {
    const light = new THREE.PointLight(0xfff1dc, 3.5, 11, 2);
    light.position.set(L.x, WALL_H - 0.35, L.z);
    light.castShadow = false;
    scene.add(light);
    const lampMat = new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xfff1dc, emissiveIntensity: 2 });
    const lamp = new THREE.Mesh(lampGeo, lampMat);
    lamp.position.set(L.x, WALL_H - 0.04, L.z);
    scene.add(lamp);
    world.lights[L.id] = { def: L, light, lampMat, on: true, level: 1, base: 3.5, fade: null };
  }

  /** Switch a light on/off. Off fades over ~0.4 s with a flicker. */
  world.setLight = (id, on) => {
    const l = world.lights[id];
    if (!l || l.on === on) return;
    l.on = on;
    l.fade = { t: 0, from: l.level, to: on ? 1 : 0, dur: on ? 0.25 : 0.4 };
  };

  // ---- Alarm beacon (red, flashes during the alarm trap) ----
  const alarmLight = new THREE.PointLight(0xff2020, 0, 14, 2);
  alarmLight.position.set(layout.alarm.x, WALL_H - 0.4, layout.alarm.z + 0.4);
  scene.add(alarmLight);
  const beaconMat = new THREE.MeshStandardMaterial({ color: 0x400000, emissive: 0xff0000, emissiveIntensity: 0.1 });
  const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.2, 12), beaconMat);
  beacon.position.copy(alarmLight.position).add(new THREE.Vector3(0, 0.15, -0.1));
  scene.add(beacon);
  world.alarm = { light: alarmLight, mat: beaconMat, active: 0 };

  // ---- Security cameras (wall boxes with a blinking red LED) ----
  const camBodyGeo = new THREE.BoxGeometry(0.18, 0.16, 0.4);
  const camLensGeo = new THREE.CylinderGeometry(0.06, 0.06, 0.05, 12);
  const camLedMat = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  world.camLedMat = camLedMat;
  world.camGroups = {};
  for (const c of layout.cameras) {
    const g = new THREE.Group();
    world.camGroups[c.id] = g;
    g.position.set(c.x, c.y, c.z);
    g.rotation.order = 'YXZ';
    g.rotation.y = Math.PI / 2 - c.yaw; // turn the group's +Z to point along yaw
    g.rotation.x = 0.35; // tilted down
    const body = new THREE.Mesh(camBodyGeo, darkMetal); g.add(body);
    const lens = new THREE.Mesh(camLensGeo, metalMat);
    lens.rotation.x = Math.PI / 2; lens.position.z = 0.22; g.add(lens);
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.02, 6, 6), camLedMat);
    led.position.set(0.06, 0.06, 0.2); g.add(led);
    scene.add(g);
  }
  /** Turn a security camera (map yaw, radians). */
  world.setCameraYaw = (id, yaw) => {
    const g = world.camGroups[id];
    if (g) g.rotation.y = Math.PI / 2 - yaw;
  };

  // ---- Sensors (small ceiling domes) ----
  const sensorGeo = new THREE.SphereGeometry(0.12, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2);
  for (const s of layout.sensors) {
    const m = new THREE.Mesh(sensorGeo, darkMetal);
    m.rotation.x = Math.PI;
    m.position.set(s.x, WALL_H, s.z);
    scene.add(m);
  }

  // ---- Gas vents (ceiling grilles, one per gas-able room) ----
  const ventFrameGeo = new THREE.BoxGeometry(1.2, 0.1, 1.2), slatGeo = new THREE.BoxGeometry(1.1, 0.04, 0.05);
  for (const v of layout.vents) {
    const vg = new THREE.Group();
    vg.add(new THREE.Mesh(ventFrameGeo, darkMetal));
    for (let i = -3; i <= 3; i++) {
      const slat = new THREE.Mesh(slatGeo, metalMat);
      slat.position.set(0, -0.06, i * 0.15); vg.add(slat);
    }
    vg.position.set(v.x, WALL_H - 0.05, v.z);
    scene.add(vg);
  }

  // ---- Gas clouds (shown while a room is gassed) ----
  const gasMat = new THREE.MeshBasicMaterial({ color: 0xc8ffb0, transparent: true, opacity: 0, depthWrite: false });
  world.gasClouds = {};
  for (const v of layout.vents) {
    const r = roomById[v.room];
    const m = new THREE.Mesh(new THREE.BoxGeometry(r.x1 - r.x0 - 0.4, WALL_H - 0.1, r.z1 - r.z0 - 0.4), gasMat.clone());
    m.position.set((r.x0 + r.x1) / 2, WALL_H / 2, (r.z0 + r.z1) / 2);
    m.visible = false;
    scene.add(m);
    world.gasClouds[v.room] = m;
  }
  /** level 0..1 haze in a room (0 hides it). */
  world.setGas = (room, level) => {
    const m = world.gasClouds[room];
    if (!m) return;
    m.visible = level > 0.01;
    m.material.opacity = level * 0.22;
  };

  // ---- Hiding spots: lockers (with vent slits) and the desk ----
  const lockerMat = new THREE.MeshStandardMaterial({ color: 0x3d4a4f, roughness: 0.6, metalness: 0.5 });
  const slitGeo = new THREE.BoxGeometry(0.36, 0.018, 0.02);
  for (const h of layout.hides) {
    if (h.type !== 'locker') continue;
    const g = new THREE.Group();
    const body = cast(new THREE.Mesh(new THREE.BoxGeometry(0.6, 1.95, 0.55), lockerMat));
    body.position.y = 0.975; g.add(body);
    for (let i = 0; i < 5; i++) { // dark slits on the door
      const sl = new THREE.Mesh(slitGeo, darkMetal);
      sl.position.set(0, 1.45 + i * 0.05, 0.28); g.add(sl);
    }
    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.12, 0.03), metalMat);
    handle.position.set(0.22, 1.0, 0.29); g.add(handle);
    g.position.set(h.x, 0, h.z);
    g.rotation.y = Math.PI / 2 - h.face; // door (+Z) faces out
    scene.add(g);
    colliders.push(makeBoxCollider(h.x, h.z, 0.32, 0.32));
  }

  // ---- Dressing (reuses a few shared geometries) ----
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const addBox = (mat, x, y, z, sx, sy, sz, solid = true, rotY = 0) => {
    const m = cast(new THREE.Mesh(unitBox, mat));
    m.scale.set(sx, sy, sz);
    m.position.set(x, y + sy / 2, z);
    m.rotation.y = rotY;
    scene.add(m);
    if (solid) colliders.push(makeBoxCollider(x, z, sx / 2 + 0.02, sz / 2 + 0.02));
    return m;
  };
  // Crates
  addBox(crateMat, 6.6, 0, 1.3, 1.2, 1.2, 1.2);
  addBox(crateMat, 6.8, 1.2, 1.4, 0.8, 0.8, 0.8, false);
  addBox(crateMat, 1.2, 0, 7.0, 1.4, 1.0, 1.0);
  addBox(crateMat, 26.0, 0, 13.0, 1.2, 1.2, 1.2);
  addBox(crateMat, 30.5, 0, 7.2, 1.0, 1.0, 1.0);
  addBox(crateMat, 38.8, 0, 9.0, 1.2, 1.4, 1.6);
  addBox(crateMat, 22.5, 0, 2.9, 0.9, 0.9, 0.9);
  // Plinths in EVERY possible loot room (so the empty ones don't give it away)
  for (const L of layout.lootRooms) {
    addBox(darkMetal, L.gold[0], 0, L.gold[2], 1.0, L.gold[1], 0.8);
    if (L.room !== 'sec') addBox(darkMetal, L.docs[0], 0, L.docs[2], 1.4, L.docs[1], 0.8);
  }
  // Security office: desk (a real table you can hide under) + monitor + chair
  addBox(darkMetal, 12, 0.72, 12.6, 3.0, 0.06, 1.0, false);
  for (const [lx, lz] of [[10.6, 12.2], [13.4, 12.2], [10.6, 13.0], [13.4, 13.0]]) addBox(darkMetal, lx, 0, lz, 0.06, 0.72, 0.06, false);
  colliders.push(makeBoxCollider(12, 12.6, 1.52, 0.52));
  const screenTex = (() => {
    const c = document.createElement('canvas'); c.width = 64; c.height = 48;
    const g = c.getContext('2d'); g.fillStyle = '#031'; g.fillRect(0, 0, 64, 48);
    g.fillStyle = '#3f8'; for (let y = 4; y < 44; y += 5) g.fillRect(4, y, 10 + Math.random() * 46, 2);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
  })();
  const monitorMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: screenTex, emissiveIntensity: 0.8 });
  addBox(darkMetal, 12, 0.78, 12.9, 0.9, 0.6, 0.12, false);
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.5), monitorMat);
  screen.position.set(12, 0.78 + 0.32, 12.83); screen.rotation.y = Math.PI; scene.add(screen);
  addBox(darkMetal, 12, 0, 11.5, 0.6, 0.5, 0.6);
  // Breaker panel on the security office wall
  addBox(metalMat, 9.8, 1.2, 13.75, 1.8, 0.9, 0.15, false);
  // Server racks with blinking emissive dots (one InstancedMesh for all dots)
  const rackSpots = [[17.3, 8.5], [17.3, 11.5], [22.7, 8.5], [22.7, 11.5]];
  const dotGeo = new THREE.BoxGeometry(0.03, 0.03, 0.02);
  const dotMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const dots = new THREE.InstancedMesh(dotGeo, dotMat, rackSpots.length * 36);
  const tmp = new THREE.Object3D(), col = new THREE.Color();
  let di = 0;
  for (const [x, z] of rackSpots) {
    addBox(darkMetal, x, 0, z, 0.8, 2.2, 2.0);
    const face = x < 20 ? x + 0.41 : x - 0.41;
    for (let k = 0; k < 36; k++) {
      tmp.position.set(face, 0.3 + (k % 12) * 0.15, z - 0.7 + Math.floor(k / 12) * 0.7 + Math.random() * 0.2);
      tmp.updateMatrix();
      dots.setMatrixAt(di, tmp.matrix);
      dots.setColorAt(di, col.setHSL(Math.random() < 0.7 ? 0.33 : 0.0, 1, 0.5));
      di++;
    }
  }
  scene.add(dots);
  world.rackDots = dots;
  // Pipes along the corridor ceilings + beams across them
  const pipeGeo = new THREE.CylinderGeometry(0.08, 0.08, 1, 10);
  for (const [xa, xb, z] of [[8, 24, 2.45], [24, 40, 2.45], [8, 40, 5.55]]) {
    const p = cast(new THREE.Mesh(pipeGeo, metalMat), true, false);
    p.scale.y = xb - xa; p.rotation.z = Math.PI / 2;
    p.position.set((xa + xb) / 2, WALL_H - 0.35, z);
    scene.add(p);
  }
  for (let x = 10; x < 40; x += 4) {
    addBox(darkMetal, x, WALL_H - 0.25, 4, 0.25, 0.25, 4, false);
  }
  // Extraction zone floor marking + green EXIT sign
  const ex = layout.extraction;
  const zoneMat = new THREE.MeshBasicMaterial({ color: 0x2a6a3a, transparent: true, opacity: 0.35, depthWrite: false });
  const zone = new THREE.Mesh(new THREE.PlaneGeometry(ex.x1 - ex.x0, ex.z1 - ex.z0), zoneMat);
  zone.rotation.x = -Math.PI / 2;
  zone.position.set((ex.x0 + ex.x1) / 2, 0.01, (ex.z0 + ex.z1) / 2);
  scene.add(zone);
  const signMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x33ff66, emissiveIntensity: 1.5 });
  const sign = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.25, 0.05), signMat);
  sign.position.set(2.1, 2.6, 0.2); scene.add(sign);

  // ---- Loot ----
  const goldMat = new THREE.MeshStandardMaterial({ color: 0xffcc55, roughness: 0.3, metalness: 1, emissive: 0x221500 });
  const docsMat = new THREE.MeshStandardMaterial({ color: 0xe8e2cc, roughness: 1 });
  for (const L of layout.loot) {
    const mesh = L.heavy
      ? new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.14, 0.2), goldMat)
      : new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.04, 0.24), docsMat);
    mesh.castShadow = shadows;
    mesh.userData.lootId = L.id;
    scene.add(mesh);
    world.loot[L.id] = { def: L, mesh, state: 'home', home: new THREE.Vector3() };
    world.lootMeshes.push(mesh);
  }

  // ---- Keycard (hidden somewhere each round) + readers on loot-room doors ----
  const cardMat = new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.5, emissive: 0x113322 });
  const keycard = new THREE.Mesh(new THREE.BoxGeometry(0.086, 0.004, 0.054), cardMat);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.086, 0.005, 0.012), new THREE.MeshBasicMaterial({ color: 0x33ff88 }));
  stripe.position.z = 0.015; keycard.add(stripe);
  keycard.scale.setScalar(1.6);       // a bit bigger than life so it's findable
  scene.add(keycard);
  world.keycard = keycard;
  world.readers = {};
  for (const L of layout.lootRooms) {
    const d = doorById[L.door];
    const rm = new THREE.MeshBasicMaterial({ color: 0x333333 });
    const reader = new THREE.Group();
    reader.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.16, 0.04), darkMetal));
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.02, 0.045), rm); led.position.y = 0.05; reader.add(led);
    // beside the door frame on the corridor side
    const side = d.axis === 'x' ? { x: d.x + DOOR_W / 2 + 0.25, z: d.z - 0.17 } : { x: d.x - 0.17, z: d.z + DOOR_W / 2 + 0.25 };
    reader.position.set(side.x, 1.3, side.z);
    if (d.axis === 'z') reader.rotation.y = Math.PI / 2;
    scene.add(reader);
    world.readers[L.door] = rm;
  }

  /** Place this round's loot + keycard and arm the right keycard reader. */
  world.setRound = (setup) => {
    for (const id in world.loot) {
      const L = world.loot[id], at = setup[id];
      L.mesh.removeFromParent(); scene.add(L.mesh);
      L.mesh.position.set(at[0], at[1] + (L.def.heavy ? 0.07 : 0.02), at[2]);
      L.mesh.rotation.set(0, 0, 0); L.mesh.scale.setScalar(1);
      L.home.copy(L.mesh.position);
      L.state = 'home';
    }
    keycard.visible = true;
    keycard.position.set(setup.key[0], setup.key[1] + 0.01, setup.key[2]);
    keycard.rotation.set(0, Math.random() * 3, 0);
    for (const id in world.readers) world.readers[id].color.set(id === setup.door ? 0xff2222 : 0x333333);
    for (const id in world.doors) world.doors[id].keycard = id === setup.door;
  };
  world.setReaderOpen = (doorId) => { if (world.readers[doorId]) world.readers[doorId].color.set(0x22ff66); };
  world.setRound(rollRoundSetup());   // a default until the host says otherwise

  // ---- Tripwires (Overseer-placed IR laser beams across corridors) ----
  world.tripwires = {};
  const beamMat = new THREE.MeshBasicMaterial({ color: 0xff2020, transparent: true, opacity: 0.85 });
  const emitterGeo = new THREE.BoxGeometry(0.08, 0.12, 0.08);
  world.addTripwire = (tw) => {
    world.removeTripwire(tw.id);
    const g = new THREE.Group();
    const len = Math.hypot(tw.x1 - tw.x0, tw.z1 - tw.z0);
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, len, 4), beamMat.clone());
    beam.rotation.z = Math.PI / 2;
    const holder = new THREE.Group();
    holder.add(beam);
    holder.position.set((tw.x0 + tw.x1) / 2, 0.35, (tw.z0 + tw.z1) / 2);
    holder.rotation.y = -Math.atan2(tw.z1 - tw.z0, tw.x1 - tw.x0);
    g.add(holder);
    for (const [ex, ez] of [[tw.x0, tw.z0], [tw.x1, tw.z1]]) {
      const e = new THREE.Mesh(emitterGeo, darkMetal); e.position.set(ex, 0.35, ez); g.add(e);
    }
    scene.add(g);
    world.tripwires[tw.id] = { def: tw, group: g, beam };
  };
  world.removeTripwire = (id) => {
    const t = world.tripwires[id];
    if (!t) return;
    t.group.removeFromParent();
    t.beam.geometry.dispose(); t.beam.material.dispose();
    delete world.tripwires[id];
  };
  /** The beam is infrared: only clearly visible through night vision. */
  world.setTripwireVisibility = (nv) => {
    for (const id in world.tripwires) world.tripwires[id].beam.material.opacity = nv ? 0.9 : 0.06;
  };

  // ---- Per-frame animation: light fades/flicker, alarm, blinking dots ----
  world.update = (dt, time) => {
    for (const id in world.lights) {
      const l = world.lights[id];
      if (l.fade) {
        l.fade.t += dt;
        const k = Math.min(1, l.fade.t / l.fade.dur);
        l.level = l.fade.from + (l.fade.to - l.fade.from) * k;
        // Flicker while fading
        const flick = k < 1 ? (Math.random() < 0.45 ? 0.15 : 1) : 1;
        l.light.intensity = l.base * l.level * flick;
        l.lampMat.emissiveIntensity = 2 * l.level * flick;
        if (k >= 1) l.fade = null;
      } else {
        // Very subtle hum flicker on lit lamps
        const f = l.on ? (Math.random() < 0.004 ? 0.4 : 1) : 0;
        l.light.intensity = l.base * l.level * f;
        l.lampMat.emissiveIntensity = 2 * l.level * f;
      }
    }
    if (world.alarm.active > 0) {
      world.alarm.active -= dt;
      const on = Math.sin(time * 14) > 0 ? 1 : 0;
      world.alarm.light.intensity = 30 * on;
      world.alarm.mat.emissiveIntensity = 4 * on;
    } else {
      world.alarm.light.intensity = 0;
      world.alarm.mat.emissiveIntensity = 0.1;
    }
    camLedMat.color.setRGB(Math.sin(time * 3) > 0.6 ? 1 : 0.15, 0, 0);
    // Server rack dots: toggle a few at random each frame
    if (Math.random() < 0.5) {
      const i = (Math.random() * dots.count) | 0;
      dots.setColorAt(i, col.setHSL(Math.random() < 0.7 ? 0.33 : 0.0, 1, Math.random() < 0.3 ? 0.05 : 0.5));
      dots.instanceColor.needsUpdate = true;
    }
  };

  return world;
}
