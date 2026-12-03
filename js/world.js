// =============================================================================
// world.js — the map. Exports:
//   layout        : plain data describing the building (shared by both roles)
//   buildWorld()  : creates the 3D meshes, lights and colliders from `layout`
//   resolveCircle : pushes a circle (the player) out of walls/doors
//   roomAt()      : which room a point is in
//   segmentBlocked: 2D line-of-sight test against walls and closed doors
//   losBlocked    : the same, plus tall cover (shelves, racks, partitions) and,
//                   for a crouched target, low cover (desks, crates)
//
// Coordinates: metres. X goes east (right on the blueprint), Z goes south
// (down on the blueprint), Y is up.
//
// THE MAP IS A RING. Four corridors form a loop around a central block, so
// every room can be reached clockwise or anticlockwise and the guard can be
// dodged by going the other way round. Each loot room has TWO ways in.
//
//   +-------+--------------- NORTH CORRIDOR ----------------+-------+
//   | ENTRY D1                                               D9 PLANT |
//   |       +--+  OFFICES (D2,D3)  | SECURITY (D4,D5)  +--+  ROOM    |
//   +-------+W |   cubicles        |  breakers, desk   |E +---------+
//   |LOCKERS|  +-------------------+-------------------+  | VAULT    |
//   |  D14  |C |  SERVER ROOM      |  STORAGE          |C D10 [gate]|
//   +-------+O |  rack maze        |  shelving rows    |O |   D11    |
//   |JANITOR|R |  (D7,D8)          |  (D5,D6)          |R +---D12---+
//   |  D15  |  +-------------------+-------------------+  | LOADING  |
//   +--vent-+------------ SOUTH CORRIDOR ------------- D13  DOCK     |
//      ROOF DUCT (crawl, from the roof hatch)                 shutter |
//
// Walls are generated from the room rectangles (shared edges merge), minus
// door gaps and `openings` (the corridor corners and the duct mouth).
// =============================================================================
import * as THREE from 'three';
import { CFG } from './state.js';
import { buildDetails } from './details.js';

export const WALL_H = 3.2;     // ceiling height
export const WALL_T = 0.3;     // wall thickness
export const DOOR_W = 1.6;     // door width
export const DOOR_H = 2.4;     // door height (a lintel fills the gap above)
export const DUCT_H = 1.2;     // the roof duct's low ceiling

const PI = Math.PI;

// -----------------------------------------------------------------------------
// LAYOUT DATA — edit this to change the map. Both clients build from it.
// -----------------------------------------------------------------------------
export const layout = {
  bounds: { x0: 0, z0: 0, x1: 48, z1: 30 },

  // Rooms are rectangles [x0,z0] -> [x1,z1]. Walls are built along their
  // edges. corridor = part of the ring (open ends, never "sealed").
  // crawl = crouch-only, the guard can't go in.
  rooms: [
    { id: 'entry',   name: 'ENTRY / MAIN DOOR', x0: 0,  z0: 0,  x1: 8,  z1: 8,  reverb: 'small',    floor: 'gravel' },
    { id: 'corrN',   name: 'NORTH CORRIDOR',    x0: 8,  z0: 0,  x1: 40, z1: 4,  reverb: 'corridor', floor: 'linoleum', corridor: true },
    { id: 'corrW',   name: 'WEST CORRIDOR',     x0: 8,  z0: 4,  x1: 12, z1: 24, reverb: 'corridor', floor: 'concrete', corridor: true },
    { id: 'corrS',   name: 'SOUTH CORRIDOR',    x0: 8,  z0: 24, x1: 40, z1: 28, reverb: 'corridor', floor: 'linoleum', corridor: true },
    { id: 'corrE',   name: 'EAST CORRIDOR',     x0: 36, z0: 4,  x1: 40, z1: 24, reverb: 'corridor', floor: 'concrete', corridor: true },
    { id: 'offices', name: 'OFFICES',           x0: 12, z0: 4,  x1: 24, z1: 14, reverb: 'small',    floor: 'carpet' },
    { id: 'sec',     name: 'SECURITY OFFICE',   x0: 24, z0: 4,  x1: 36, z1: 12, reverb: 'small',    floor: 'hardwood' },
    { id: 'server',  name: 'SERVER ROOM',       x0: 12, z0: 14, x1: 24, z1: 24, reverb: 'dead',     floor: 'metal' },
    { id: 'storage', name: 'STORAGE',           x0: 24, z0: 12, x1: 36, z1: 24, reverb: 'large',    floor: 'concrete' },
    { id: 'plant',   name: 'PLANT ROOM',        x0: 40, z0: 0,  x1: 48, z1: 8,  reverb: 'small',    floor: 'metal' },
    { id: 'vault',   name: 'VAULT',             x0: 40, z0: 8,  x1: 48, z1: 20, reverb: 'large',    floor: 'concrete' },
    { id: 'dock',    name: 'LOADING DOCK',      x0: 40, z0: 20, x1: 48, z1: 30, reverb: 'large',    floor: 'gravel' },
    { id: 'lockers', name: 'LOCKER ROOM',       x0: 0,  z0: 8,  x1: 8,  z1: 18, reverb: 'small',    floor: 'tile' },
    { id: 'janitor', name: 'JANITOR',           x0: 0,  z0: 18, x1: 8,  z1: 28, reverb: 'small',    floor: 'linoleum' },
    { id: 'duct',    name: 'ROOF DUCT',         x0: 3,  z0: 28, x1: 18, z1: 29.6, reverb: 'dead',   floor: 'metal', crawl: true },
  ],

  // Gaps in the generated walls that have no door. lintel = height of the
  // wall piece left above the gap (the duct mouth is crawl-height).
  openings: [
    { axis: 'x', at: 4,  from: 8,   to: 12 },    // N / W corridor corner
    { axis: 'x', at: 4,  from: 36,  to: 40 },    // N / E
    { axis: 'x', at: 24, from: 8,   to: 12 },    // W / S
    { axis: 'x', at: 24, from: 36,  to: 40 },    // E / S
    { axis: 'x', at: 28, from: 3.9, to: 5.3, lintel: DUCT_H, duct: true },  // janitor -> roof duct
  ],

  // Extra see-through walls made of steel bars (the vault cage).
  bars: [
    { axis: 'z', at: 44.5, from: 8, to: 20 },
  ],

  // Hinged doors. axis = direction of the wall the door sits in.
  // swing = +1/-1 picks which side the door opens towards.
  // Axis-'x' doors: -1 opens south, +1 north. Axis-'z' doors: -1 west, +1 east.
  doors: [
    { id: 'D1',  name: 'ENTRY DOOR',      axis: 'z', x: 8,    z: 2,  swing: -1, rooms: ['corrN', 'entry'] },
    { id: 'D2',  name: 'OFFICES NORTH',   axis: 'x', x: 18,   z: 4,  swing: -1, rooms: ['corrN', 'offices'] },
    { id: 'D3',  name: 'OFFICES WEST',    axis: 'z', x: 12,   z: 9,  swing: 1,  rooms: ['corrW', 'offices'] },
    { id: 'D4',  name: 'SECURITY',        axis: 'x', x: 30,   z: 4,  swing: -1, rooms: ['corrN', 'sec'] },
    { id: 'D5',  name: 'SECURITY / STORE', axis: 'x', x: 30,  z: 12, swing: -1, rooms: ['sec', 'storage'] },
    { id: 'D6',  name: 'STORAGE EAST',    axis: 'z', x: 36,   z: 18, swing: -1, rooms: ['corrE', 'storage'] },
    { id: 'D7',  name: 'SERVER WEST',     axis: 'z', x: 12,   z: 19, swing: 1,  rooms: ['corrW', 'server'] },
    { id: 'D8',  name: 'SERVER SOUTH',    axis: 'x', x: 18,   z: 24, swing: 1,  rooms: ['corrS', 'server'] },
    { id: 'D9',  name: 'PLANT ROOM',      axis: 'z', x: 40,   z: 2,  swing: 1,  rooms: ['corrN', 'plant'] },
    { id: 'D10', name: 'VAULT WEST',      axis: 'z', x: 40,   z: 11, swing: 1,  rooms: ['corrE', 'vault'] },
    { id: 'D11', name: 'VAULT GATE',      axis: 'z', x: 44.5, z: 14, swing: 1,  rooms: ['vault', 'vault'], bars: true },
    { id: 'D12', name: 'VAULT / DOCK',    axis: 'x', x: 42,   z: 20, swing: -1, rooms: ['vault', 'dock'] },
    { id: 'D13', name: 'DOCK',            axis: 'z', x: 40,   z: 26, swing: 1,  rooms: ['corrS', 'dock'] },
    { id: 'D14', name: 'LOCKER ROOM',     axis: 'z', x: 8,    z: 13, swing: -1, rooms: ['corrW', 'lockers'] },
    { id: 'D15', name: 'JANITOR',         axis: 'z', x: 8,    z: 21, swing: -1, rooms: ['corrW', 'janitor'] },
  ],

  // Ways into the building. Each round the host opens MAIN + one other.
  // The Thief starts at one of the open ones and can leave by either.
  entrances: [
    { id: 'main', name: 'MAIN DOOR',    spawn: { x: 2.2, z: 2.2, yaw: -1.6 },
      exit: { x0: 0.6, z0: 0.6, x1: 3.6, z1: 3.6 }, desc: 'Far from everything. Dark. The usual way in.' },
    { id: 'dock', name: 'LOADING DOCK', spawn: { x: 46.6, z: 25, yaw: PI / 2 },
      exit: { x0: 45.6, z0: 23.4, x1: 47.7, z1: 26.6 }, desc: 'Right next to the vault — but lit, and under a camera.' },
    { id: 'vent', name: 'ROOF HATCH',   spawn: { x: 17.2, z: 28.8, yaw: PI / 2 },
      exit: { x0: 15.6, z0: 28.15, x1: 17.85, z1: 29.45 }, noGold: true,
      desc: 'Silent crawl through the roof duct. Crouch only. The gold bar won’t fit.' },
  ],

  // Room lights (PointLights). `breaker` groups lights for the kill switch.
  lights: [
    { id: 'L1',  room: 'entry',   x: 4,    z: 4,    breaker: 'A' },
    { id: 'L2',  room: 'corrN',   x: 16,   z: 2,    breaker: 'A' },
    { id: 'L3',  room: 'corrN',   x: 32,   z: 2,    breaker: 'B' },
    { id: 'L4',  room: 'corrW',   x: 10,   z: 14,   breaker: 'A' },
    { id: 'L5',  room: 'corrS',   x: 16,   z: 26,   breaker: 'A' },
    { id: 'L6',  room: 'corrS',   x: 32,   z: 26,   breaker: 'B' },
    { id: 'L7',  room: 'corrE',   x: 38,   z: 14,   breaker: 'B' },
    { id: 'L8',  room: 'offices', x: 18,   z: 9,    breaker: 'A', color: 0xf4f6ff },
    { id: 'L9',  room: 'sec',     x: 30,   z: 8,    breaker: 'A' },
    { id: 'L10', room: 'server',  x: 18,   z: 19,   breaker: 'A', color: 0xa9c6ff },
    { id: 'L11', room: 'storage', x: 30,   z: 18,   breaker: 'B', color: 0xffe2b0 },
    { id: 'L12', room: 'vault',   x: 44.5, z: 14,   breaker: 'B', color: 0xfff0c8 },
    { id: 'L13', room: 'dock',    x: 44,   z: 25,   breaker: 'B', color: 0xffb860 },
    { id: 'L14', room: 'lockers', x: 4,    z: 12.5, breaker: 'A' },
    { id: 'L15', room: 'plant',   x: 42,   z: 4,    breaker: 'B', color: 0xd8ffd0 },
  ],
  breakers: [
    { id: 'A', name: 'BREAKER A (WEST)', x: 24.7, z: 6.2 },
    { id: 'B', name: 'BREAKER B (EAST)', x: 24.7, z: 7.6 },
  ],

  // Security cameras. yaw = direction in the map plane (radians, 0 = east,
  // PI/2 = south). fov in degrees. nv = night-vision camera: sees in the dark
  // up to nvRange, and sees the Thief's infrared lamp at full range.
  // sweep = how far (radians) the Overseer can turn it either side of yaw.
  cameras: [
    { id: 'C1', name: 'CAM 1 // NORTH CORRIDOR',  x: 8.4,  y: 2.9, z: 0.4,  yaw: 0.1,          fov: 60, range: 22, nv: false, sweep: 0.5 },
    { id: 'C2', name: 'CAM 2 // EAST CORR (NV)',  x: 39.6, y: 2.9, z: 4.4,  yaw: PI / 2 + 0.1, fov: 60, range: 20, nv: true, nvRange: 6, sweep: 0.5 },
    { id: 'C3', name: 'CAM 3 // VAULT (NV)',      x: 47.6, y: 2.9, z: 8.4,  yaw: 2.2,          fov: 75, range: 13, nv: true, nvRange: 6, sweep: 0.5 },
    { id: 'C4', name: 'CAM 4 // LOADING DOCK',    x: 47.6, y: 2.9, z: 29.6, yaw: -2.0,         fov: 80, range: 14, nv: false, sweep: 0.5 },
    { id: 'C5', name: 'CAM 5 // SOUTH CORRIDOR',  x: 8.4,  y: 2.9, z: 27.6, yaw: -0.1,         fov: 60, range: 22, nv: false, sweep: 0.5 },
  ],

  // CCTV junction boxes (one per camera line). The Thief can unscrew one and
  // splice a loop into the feed. face = direction the box faces (map yaw).
  junctions: [
    { cam: 'C1', x: 9.6,   z: 0.17,  face: Math.PI / 2 },
    { cam: 'C2', x: 39.83, z: 6.2,   face: Math.PI },
    { cam: 'C3', x: 39.83, z: 9.4,   face: Math.PI },
    { cam: 'C4', x: 45.2,  z: 29.83, face: -Math.PI / 2 },
    { cam: 'C5', x: 9.6,   z: 27.83, face: -Math.PI / 2 },
  ],

  // Sensors: 'motion' trips when the thief moves inside the radius,
  // 'sound' trips on sprinting or noise events (creaks, drops) inside it.
  // mobile = the Overseer's MOBILE SENSOR loadout item (only active if picked).
  sensors: [
    { id: 'S1', name: 'MOTION: WEST CORRIDOR', kind: 'motion', x: 10, z: 17,   r: 2.0 },
    { id: 'S2', name: 'MOTION: SERVER ROOM',   kind: 'motion', x: 18, z: 20.4, r: 2.0 },
    { id: 'S3', name: 'SOUND: VAULT',          kind: 'sound',  x: 46, z: 14,   r: 5.0 },
    { id: 'S4', name: 'SOUND: STORAGE',        kind: 'sound',  x: 30, z: 19,   r: 4.5 },
    { id: 'S5', name: 'MOBILE SENSOR',         kind: 'motion', x: 38, z: 18,   r: 2.5, mobile: true },
  ],

  // Ceiling gas vents: the Overseer can gas any room listed here.
  vents: [
    { room: 'corrN', x: 24, z: 2 },    { room: 'corrW', x: 10, z: 10 },  { room: 'corrS', x: 24, z: 26 },
    { room: 'corrE', x: 38, z: 8 },    { room: 'offices', x: 15, z: 9.5 }, { room: 'sec', x: 33, z: 9 },
    { room: 'server', x: 21, z: 22.8 }, { room: 'storage', x: 26, z: 18.8 }, { room: 'vault', x: 42, z: 16 },
    { room: 'dock', x: 44, z: 28 },    { room: 'plant', x: 42, z: 6.5 }, { room: 'lockers', x: 4, z: 10 },
    { room: 'janitor', x: 4, z: 24 },
  ],
  alarms: [{ x: 24, z: 0.25 }, { x: 24, z: 27.75 }],

  // Hiding spots. face = direction (radians, map yaw) the Thief looks out.
  // Desks are built automatically (w = width).
  hides: [
    { id: 'H1',  type: 'locker', name: 'LOCKER', x: 0.45,  z: 6.5,   face: 0 },
    { id: 'H2',  type: 'locker', name: 'LOCKER', x: 26,    z: 0.45,  face: PI / 2 },
    { id: 'H3',  type: 'locker', name: 'LOCKER', x: 0.45,  z: 10.5,  face: 0 },
    { id: 'H4',  type: 'locker', name: 'LOCKER', x: 0.45,  z: 16,    face: 0 },
    { id: 'H5',  type: 'desk',   name: 'UNDER DESK', x: 27, z: 10.9, face: -PI / 2, w: 3.0, monitors: true },
    { id: 'H6',  type: 'desk',   name: 'UNDER DESK', x: 20.8, z: 13.2, face: -PI / 2, w: 2.0 },
    { id: 'H7',  type: 'locker', name: 'LOCKER', x: 47.55, z: 4.2,   face: PI },
    { id: 'H8',  type: 'locker', name: 'LOCKER', x: 30,    z: 27.55, face: -PI / 2 },
    { id: 'H9',  type: 'locker', name: 'LOCKER', x: 35.55, z: 13.2,  face: PI },
    { id: 'H10', type: 'locker', name: 'LOCKER', x: 0.45,  z: 25.5,  face: 0 },
    { id: 'H11', type: 'locker', name: 'LOCKER', x: 47.55, z: 21.2,  face: PI },
  ],

  // Furniture. Everything is an axis-aligned box: centre x,z, size w (along
  // X) × d (along Z), height h. Tall props (h >= 1.6) block sight; low props
  // (h >= 0.7) hide a crouched thief. All are solid unless solid: false.
  props: [
    // Entry
    { k: 'crate', x: 6.4, z: 6.6, w: 1.2, d: 1.2, h: 1.2 },
    { k: 'crate', x: 5.0, z: 7.3, w: 1.0, d: 0.9, h: 0.9 },
    // Corridors
    { k: 'crate', x: 22, z: 3.4, w: 0.9, d: 0.9, h: 0.9 },
    { k: 'crate', x: 35, z: 0.7, w: 1.2, d: 0.8, h: 1.8 },
    { k: 'crate', x: 14.5, z: 0.65, w: 1.4, d: 0.7, h: 1.3 },
    { k: 'crate', x: 11.3, z: 5.4, w: 0.9, d: 1.0, h: 1.8 },
    { k: 'crate', x: 11.3, z: 15.5, w: 0.9, d: 1.2, h: 1.0 },
    { k: 'crate', x: 28, z: 24.6, w: 1.2, d: 0.8, h: 1.2 },
    { k: 'crate', x: 13, z: 27.4, w: 1.2, d: 0.8, h: 1.9 },
    { k: 'crate', x: 37, z: 21, w: 1.0, d: 1.0, h: 1.0 },
    { k: 'crate', x: 39.3, z: 13, w: 0.9, d: 1.4, h: 1.9 },
    // Offices: four cubicle pods (partitions + desks) and filing cabinets
    { k: 'partition', x: 15.4, z: 8.2, w: 2.8, d: 0.08, h: 1.6 },
    { k: 'partition', x: 16.8, z: 6.8, w: 0.08, d: 2.8, h: 1.6 },
    { k: 'desk', x: 15.2, z: 5.0, w: 2.2, d: 0.7, h: 0.75 },
    { k: 'partition', x: 20.7, z: 8.2, w: 3.0, d: 0.08, h: 1.6 },
    { k: 'partition', x: 19.2, z: 6.8, w: 0.08, d: 2.8, h: 1.6 },
    { k: 'desk', x: 20.8, z: 5.0, w: 2.0, d: 0.7, h: 0.75 },
    { k: 'partition', x: 15.4, z: 10.0, w: 2.8, d: 0.08, h: 1.6 },
    { k: 'partition', x: 16.8, z: 11.4, w: 0.08, d: 2.8, h: 1.6 },
    { k: 'desk', x: 15.2, z: 13.3, w: 2.2, d: 0.7, h: 0.75 },
    { k: 'partition', x: 20.7, z: 10.0, w: 3.0, d: 0.08, h: 1.6 },
    { k: 'partition', x: 19.2, z: 11.4, w: 0.08, d: 2.8, h: 1.6 },
    { k: 'cabinet', x: 23.45, z: 9.1, w: 0.7, d: 1.6, h: 1.9 },
    // Security office
    { k: 'desk', x: 33, z: 6.5, w: 2.0, d: 0.8, h: 0.75 },
    { k: 'cabinet', x: 35.5, z: 9.5, w: 0.6, d: 2.0, h: 1.9 },
    { k: 'cabinet', x: 24.5, z: 9.9, w: 0.6, d: 1.2, h: 1.9 },
    // Server room: rack maze
    { k: 'rack', x: 13.6, z: 16.4, w: 2.8, d: 0.8, h: 2.2 },
    { k: 'rack', x: 19.0, z: 16.4, w: 4.8, d: 0.8, h: 2.2 },
    { k: 'rack', x: 14.5, z: 21.6, w: 3.8, d: 0.8, h: 2.2 },
    { k: 'rack', x: 21.5, z: 21.6, w: 3.8, d: 0.8, h: 2.2 },
    { k: 'rack', x: 18.5, z: 19.0, w: 3.0, d: 0.8, h: 2.2 },
    { k: 'rack', x: 21.6, z: 19.0, w: 0.8, d: 2.8, h: 2.2 },
    { k: 'rack', x: 14.8, z: 19.0, w: 0.8, d: 1.2, h: 2.2 },
    // Storage: shelving rows
    { k: 'shelf', x: 26.9,  z: 14.9,  w: 4.0,  d: 0.7, h: 2.3 },
    { k: 'shelf', x: 32.85, z: 14.9,  w: 3.5,  d: 0.7, h: 2.3 },
    { k: 'shelf', x: 29.5,  z: 17.6,  w: 8.2,  d: 0.7, h: 2.3 },
    { k: 'shelf', x: 26.95, z: 20.6,  w: 4.1,  d: 0.7, h: 2.3 },
    { k: 'shelf', x: 32.8,  z: 20.6,  w: 3.6,  d: 0.7, h: 2.3 },
    { k: 'shelf', x: 30,    z: 23.45, w: 10,   d: 0.6, h: 2.3 },
    // Vault (outer room + deposit boxes behind the gate)
    { k: 'crate', x: 42.2, z: 9.0, w: 1.2, d: 1.2, h: 1.4 },
    { k: 'crate', x: 43.4, z: 17.5, w: 1.2, d: 1.0, h: 2.0 },
    { k: 'deposit', x: 47.7, z: 14, w: 0.3, d: 6, h: 2.4 },
    // Loading dock
    { k: 'crate', x: 43.6, z: 23.0, w: 1.4, d: 1.4, h: 2.0 },
    { k: 'pallet', x: 43.4, z: 28.4, w: 1.6, d: 1.2, h: 1.2 },
    { k: 'crate', x: 46.6, z: 29.0, w: 1.2, d: 0.8, h: 1.0 },
    // Plant room
    { k: 'boiler', x: 44.6, z: 2.6, w: 1.8, d: 1.8, h: 2.4 },
    { k: 'boiler', x: 44.6, z: 5.8, w: 1.8, d: 1.8, h: 2.4 },
    // Locker room
    { k: 'lockerbank', x: 4.0, z: 8.45, w: 4.0, d: 0.55, h: 1.95 },
    { k: 'lockerbank', x: 4.2, z: 15.6, w: 0.6, d: 2.8, h: 1.95 },
    { k: 'bench', x: 4.2, z: 11.2, w: 0.4, d: 2.4, h: 0.45 },
    // Janitor
    { k: 'shelf', x: 3.5, z: 18.5, w: 4.0, d: 0.6, h: 2.0 },
    { k: 'crate', x: 6.8, z: 26.8, w: 1.0, d: 1.0, h: 1.0 },
    { k: 'cabinet', x: 7.5, z: 24.0, w: 0.6, d: 1.2, h: 1.9 },
  ],

  // The two loot items. Each round they spawn together in ONE of the loot
  // rooms below. Every door listed in `doors` gets a keycard reader; the card
  // is hidden somewhere else. side = which side of the door the reader is on
  // (-1 = west/north, +1 = east/south).
  loot: [
    { id: 'gold', name: 'GOLD BAR',  heavy: true },
    { id: 'docs', name: 'DOCUMENTS', heavy: false },
  ],
  lootRooms: [
    { room: 'vault',   doors: [{ id: 'D11', side: -1 }],                    gold: [46.8, 0.8, 9.6],  docs: [46.8, 0.9, 18.4] },
    { room: 'server',  doors: [{ id: 'D7', side: -1 }, { id: 'D8', side: 1 }], gold: [23.0, 0.8, 15.0], docs: [13.4, 0.9, 15.0] },
    { room: 'offices', doors: [{ id: 'D2', side: -1 }, { id: 'D3', side: -1 }], gold: [23.25, 0.8, 6.2], docs: [23.25, 0.9, 12.4] },
  ],
  // Possible keycard spots [x, y(surface height), z]; never in the loot room.
  keySpots: [
    { room: 'entry',   at: [6.4, 1.2, 6.6] },
    { room: 'corrN',   at: [22, 0.9, 3.4] },
    { room: 'corrW',   at: [10.8, 0, 22.6] },
    { room: 'corrE',   at: [37, 1.0, 21] },
    { room: 'corrS',   at: [28, 1.2, 24.6] },
    { room: 'sec',     at: [33, 0.75, 6.5] },
    { room: 'storage', at: [27, 1.04, 14.6] },
    { room: 'plant',   at: [47.2, 0, 1.0] },
    { room: 'lockers', at: [4.2, 0.45, 11.2] },
    { room: 'janitor', at: [1.8, 0.59, 18.7] },
    { room: 'dock',    at: [43.4, 1.2, 28.4] },
    { room: 'offices', at: [15.2, 0.75, 5.0] },
    { room: 'server',  at: [16, 0, 23.2] },
    { room: 'vault',   at: [42.2, 1.4, 9.0] },
  ],

  // Noise you can't control. Each round 3 glass patches and 2 loose floor
  // panels are picked from these. Glass glints in night vision.
  debris: [
    { id: 'G1', x: 29,   z: 2.4,  r: 0.9 }, { id: 'G2', x: 10,   z: 20,   r: 0.9 },
    { id: 'G3', x: 21,   z: 26,   r: 0.9 }, { id: 'G4', x: 38,   z: 7,    r: 0.9 },
    { id: 'G5', x: 30,   z: 19.1, r: 0.8 }, { id: 'G6', x: 42.2, z: 4.4,  r: 0.8 },
    { id: 'G7', x: 42.5, z: 27.2, r: 0.9 }, { id: 'G8', x: 18,   z: 9.1,  r: 0.8 },
  ],
  panels: [
    { id: 'P1', x: 13,   z: 2 },    { id: 'P2', x: 10,   z: 8 },    { id: 'P3', x: 34, z: 26 },
    { id: 'P4', x: 38,   z: 17.5 }, { id: 'P5', x: 42,   z: 14 },   { id: 'P6', x: 18.5, z: 20.3 },
    { id: 'P7', x: 45.5, z: 21.6 },
  ],
};

// Handy lookups
export const roomById = Object.fromEntries(layout.rooms.map(r => [r.id, r]));
export const doorById = Object.fromEntries(layout.doors.map(d => [d.id, d]));
export const hideById = Object.fromEntries(layout.hides.map(h => [h.id, h]));
export const entranceById = Object.fromEntries(layout.entrances.map(e => [e.id, e]));
export const sensorById = Object.fromEntries(layout.sensors.map(s => [s.id, s]));

const pick = a => a[(Math.random() * a.length) | 0];
const sample = (a, n) => a.slice().sort(() => Math.random() - 0.5).slice(0, n);

/** Host: roll this round's loot room, keycard, entrances and floor hazards. */
export function rollRoundSetup() {
  const L = pick(layout.lootRooms);
  const key = pick(layout.keySpots.filter(k => k.room !== L.room));
  return {
    lootRoom: L.room, doors: L.doors.map(d => d.id), gold: L.gold, docs: L.docs,
    key: key.at, keyRoom: key.room,
    entrances: ['main', pick(['dock', 'vent'])],
    debris: sample(layout.debris, 3).map(d => d.id),
    panels: sample(layout.panels, 2).map(p => p.id),
  };
}

/** Which room contains point (x,z)? Returns the room object or null. */
export function roomAt(x, z) {
  for (const r of layout.rooms) {
    if (x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1) return r;
  }
  return null;
}

/** Inside (or at the mouth of) a crawl space: crouch only, no guard. */
export function crawlAt(x, z, margin = 0.5) {
  for (const r of layout.rooms) {
    if (r.crawl && x >= r.x0 - margin && x <= r.x1 + margin && z >= r.z0 - margin && z <= r.z1 + margin) return r;
  }
  return null;
}

/** Is (x,z) inside the exit zone of one of the open entrances? Returns it. */
export function exitAt(x, z, openIds) {
  for (const id of openIds || []) {
    const e = entranceById[id], ex = e?.exit;
    if (ex && x > ex.x0 && x < ex.x1 && z > ex.z0 && z < ex.z1) return e;
  }
  return null;
}

/** Doors of a room. */
export const doorsOf = id => layout.doors.filter(d => d.rooms.includes(id));
/** Doors that lead OUT of a room (not internal ones like the vault gate). */
export const exitDoorsOf = id => layout.doors.filter(d => d.rooms.includes(id) && d.rooms.some(r => r !== id));

/** Can a thief be "sealed" in this room (all doors locked, no other way out)? */
export function sealable(room) {
  if (!room || room.corridor || room.crawl || room.id === 'entry') return false;
  const hasOpening = layout.openings.some(o => {
    const onEdge = o.axis === 'x' ? (o.at === room.z0 || o.at === room.z1) && o.from < room.x1 && o.to > room.x0
      : (o.at === room.x0 || o.at === room.x1) && o.from < room.z1 && o.to > room.z0;
    return onEdge;
  });
  return !hasOpening && exitDoorsOf(room.id).length > 0;
}

/**
 * Prep: can this door be REINFORCED (locked, unpickable)? Never the vault
 * gate, and never the only door of a room (that would wall it off).
 */
export function canReinforce(id) {
  const d = doorById[id];
  if (!d || d.bars) return false;
  return d.rooms.every(r => roomById[r].corridor || exitDoorsOf(r).length > 1);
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
// Wall generation. Every room edge becomes a wall line; shared edges merge.
// Openings are removed, then door gaps are cut. Returns centre-line segments
// [{x0,z0,x1,z1, lintel?}] (lintel pieces are the low wall above an opening).
// -----------------------------------------------------------------------------
const EPS = 1e-6;
function mergeIntervals(list) {
  list.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of list) {
    if (out.length && a <= out[out.length - 1][1] + EPS) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}
function subtract(intervals, cut) {
  const out = [];
  for (const [a, b] of intervals) {
    if (cut[1] <= a || cut[0] >= b) { out.push([a, b]); continue; }
    if (cut[0] > a) out.push([a, cut[0]]);
    if (cut[1] < b) out.push([cut[1], b]);
  }
  return out;
}

/** Wall lines (before door cuts): [{axis, at, from, to}] */
function wallLines() {
  const lines = new Map();
  const add = (axis, at, from, to) => {
    const key = axis + ':' + at;
    if (!lines.has(key)) lines.set(key, { axis, at, spans: [] });
    lines.get(key).spans.push([from, to]);
  };
  for (const r of layout.rooms) {
    add('x', r.z0, r.x0, r.x1); add('x', r.z1, r.x0, r.x1);
    add('z', r.x0, r.z0, r.z1); add('z', r.x1, r.z0, r.z1);
  }
  const out = [];
  for (const L of lines.values()) {
    let spans = mergeIntervals(L.spans);
    for (const o of layout.openings) if (o.axis === L.axis && Math.abs(o.at - L.at) < EPS) spans = subtract(spans, [o.from, o.to]);
    for (const [a, b] of spans) out.push({ axis: L.axis, at: L.at, from: a, to: b });
  }
  return out;
}

function cutDoors(lines, bars) {
  const out = [];
  const gap = DOOR_W / 2 + 0.05;
  for (const w of lines) {
    const cuts = layout.doors
      .filter(d => !!d.bars === !!bars && d.axis === w.axis && Math.abs((w.axis === 'x' ? d.z : d.x) - w.at) < 0.01)
      .map(d => (w.axis === 'x' ? d.x : d.z))
      .filter(p => p > w.from && p < w.to)
      .sort((a, b) => a - b);
    let start = w.from;
    const pieces = [];
    for (const c of cuts) { pieces.push([start, c - gap]); start = c + gap; }
    pieces.push([start, w.to]);
    for (const [a, b] of pieces) {
      if (b - a < 0.01) continue;
      out.push(w.axis === 'x' ? { x0: a, z0: w.at, x1: b, z1: w.at } : { x0: w.at, z0: a, x1: w.at, z1: b });
    }
  }
  return out;
}

let _segCache = null, _barCache = null;
/** Solid wall segments (door gaps and openings cut out). */
export function wallSegments() {
  if (!_segCache) _segCache = cutDoors(wallLines(), false);
  return _segCache.slice();
}
/** See-through bar walls (the vault cage), gate gap cut out. */
export function barSegments() {
  if (!_barCache) _barCache = cutDoors(layout.bars, true);
  return _barCache.slice();
}

/** Does the 2D segment A->B cross any wall (or closed solid door)? */
export function segmentBlocked(ax, az, bx, bz, doorAngles = {}) {
  for (const s of wallSegments()) {
    if (segIntersect(ax, az, bx, bz, s.x0, s.z0, s.x1, s.z1)) return true;
  }
  // Closed-ish doors also block sight (the barred gate doesn't).
  for (const d of layout.doors) {
    if (d.bars || (doorAngles[d.id] || 0) >= 20) continue;
    const s = d.axis === 'x'
      ? { x0: d.x - DOOR_W / 2, z0: d.z, x1: d.x + DOOR_W / 2, z1: d.z }
      : { x0: d.x, z0: d.z - DOOR_W / 2, x1: d.x, z1: d.z + DOOR_W / 2 };
    if (segIntersect(ax, az, bx, bz, s.x0, s.z0, s.x1, s.z1)) return true;
  }
  return false;
}

/** Furniture between A and B? Tall props always; low ones if `crouched`. */
export function coverBlocked(ax, az, bx, bz, crouched = false) {
  for (const p of layout.props) {
    if (p.h < 0.7 || (p.h < 1.6 && !crouched)) continue;
    if (segBox(ax, az, bx, bz, p.x - p.w / 2, p.z - p.d / 2, p.x + p.w / 2, p.z + p.d / 2)) return true;
  }
  return false;
}

/** Full line of sight test used by cameras and the guard. */
export function losBlocked(ax, az, bx, bz, doorAngles = {}, crouched = false) {
  return segmentBlocked(ax, az, bx, bz, doorAngles) || coverBlocked(ax, az, bx, bz, crouched);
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

/** Beam height above the floor for a tripwire's `h` ('low' | 'high'). */
export const beamHeight = h => (h === 'high' ? 1.1 : 0.25);

/** Shortest distance from (x,z) to the segment {x0,z0,x1,z1}. */
export function distToSegment(x, z, s) {
  const ex = s.x1 - s.x0, ez = s.z1 - s.z0, len2 = ex * ex + ez * ez || 1e-9;
  const u = Math.max(0, Math.min(1, ((x - s.x0) * ex + (z - s.z0) * ez) / len2));
  return Math.hypot(x - (s.x0 + ex * u), z - (s.z0 + ez * u));
}

/** Tripwire across the narrow way at (x,z): returns {x0,z0,x1,z1} or null. */
export function tripwireAt(x, z) {
  const room = roomAt(x, z);
  if (!room || room.id === 'entry' || room.crawl) return null;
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

/** Segment A->B vs axis-aligned box (slab test, endpoints inside don't count). */
function segBox(ax, az, bx, bz, x0, z0, x1, z1) {
  const inside = (x, z) => x > x0 && x < x1 && z > z0 && z < z1;
  if (inside(ax, az) || inside(bx, bz)) return false;
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dz = bz - az;
  for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dz, az - z0], [dz, z1 - az]]) {
    if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t0 < t1;
}

// -----------------------------------------------------------------------------
// Procedural textures (canvas noise — no image files).
// -----------------------------------------------------------------------------
function makeConcreteTexture(size = 256, opts = {}) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const base = opts.base ?? 92;
  const tint = opts.tint || [1, 1, 1];
  // 1) Per-pixel noise
  const img = g.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    const n = base + (Math.random() - 0.5) * (opts.noise ?? 40);
    img.data[i * 4] = n * tint[0]; img.data[i * 4 + 1] = n * tint[1]; img.data[i * 4 + 2] = n * tint[2];
    img.data[i * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  // 2) Soft blotches / stains
  for (let i = 0; i < (opts.blotches ?? 40); i++) {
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
  g.strokeStyle = opts.lineColor || 'rgba(0,0,0,0.55)';
  g.lineWidth = opts.lineWidth ?? 2;
  const step = opts.panel ?? size / 2;
  for (let p = 0; p <= size; p += step) {
    g.beginPath(); g.moveTo(p, 0); g.lineTo(p, size); g.stroke();
    if (opts.grid) { g.beginPath(); g.moveTo(0, p); g.lineTo(size, p); g.stroke(); }
  }
  // 5) Diamond tread (metal floors)
  if (opts.tread) {
    g.fillStyle = 'rgba(255,255,255,0.10)';
    for (let y = 0; y < size; y += 16) for (let x = (y / 16) % 2 ? 8 : 0; x < size; x += 16) g.fillRect(x, y, 6, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  deriveSurfaceMaps(tex, c, opts);
  return tex;
}

/**
 * Normal + roughness maps from the colour canvas, treating brightness as
 * height: panel lines and tread become grooves/ridges that catch the
 * flashlight, and dark stains read as slightly damp (glossier). They share
 * the colour map's repeat/offset, so setting `tex.repeat` moves all three.
 * Stored on tex.userData.normal / .rough.
 */
function deriveSurfaceMaps(tex, canvas, opts = {}) {
  const size = canvas.width;
  const src = canvas.getContext('2d').getImageData(0, 0, size, size).data;
  const h = new Float32Array(size * size);
  let mean = 0;
  for (let i = 0; i < size * size; i++) { h[i] = (src[i * 4] + src[i * 4 + 1] + src[i * 4 + 2]) / 765; mean += h[i]; }
  mean /= size * size;
  const strength = opts.bump ?? 3;
  const [lo, hi] = opts.rough ?? [0.55, 1];
  const mk = () => { const c = document.createElement('canvas'); c.width = c.height = size; return c; };
  const nc = mk(), rc = mk();
  const nImg = nc.getContext('2d').createImageData(size, size), rImg = rc.getContext('2d').createImageData(size, size);
  const at = (x, y) => h[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Sobel-ish gradient (canvas rows run opposite to +V)
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1)) - (at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1));
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1)) - (at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1));
      let nx = -dx * strength, ny = dy * strength, nz = 1;
      const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
      const i = (y * size + x) * 4;
      nImg.data[i] = (nx * 0.5 + 0.5) * 255; nImg.data[i + 1] = (ny * 0.5 + 0.5) * 255; nImg.data[i + 2] = (nz * 0.5 + 0.5) * 255; nImg.data[i + 3] = 255;
      const v = Math.min(1, Math.max(0, 0.6 + (h[y * size + x] - mean) * 4));
      const r = (lo + (hi - lo) * v) * 255;
      rImg.data[i] = rImg.data[i + 1] = rImg.data[i + 2] = r; rImg.data[i + 3] = 255;
    }
  }
  nc.getContext('2d').putImageData(nImg, 0, 0); rc.getContext('2d').putImageData(rImg, 0, 0);
  const wrap = t => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat = tex.repeat; t.offset = tex.offset; t.anisotropy = 4; return t; };
  tex.userData.normal = wrap(new THREE.CanvasTexture(nc));
  tex.userData.rough = wrap(new THREE.CanvasTexture(rc));
}

/** A MeshStandardMaterial using a procedural texture and its derived maps. */
function surfaceMat(tex, params = {}) {
  return new THREE.MeshStandardMaterial({
    map: tex, normalMap: tex.userData.normal, roughnessMap: tex.userData.rough,
    normalScale: new THREE.Vector2(params.normal ?? 1, params.normal ?? 1),
    roughness: 1, metalness: 0, ...params.extra,
  });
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
//   setLight(id,on), update(dt,time), loot{id:mesh}, cameraMeshes, alarm…
// -----------------------------------------------------------------------------
export function buildWorld(scene, { shadows = true } = {}) {
  const colliders = [];
  const world = { colliders, doors: {}, lights: {}, loot: {}, doorMeshes: [], lootMeshes: [] };

  // ---- Materials (shared) ----
  const wallTex = makeConcreteTexture(256, { base: 96, panel: 128 });
  const floorTex = makeConcreteTexture(256, { base: 70, drips: false, panel: 64, grid: true });
  const ceilTex = makeConcreteTexture(128, { base: 50, drips: false, panel: 128 });
  const wallMat = surfaceMat(wallTex, { normal: 0.8, extra: { roughness: 0.95 } });
  const floorMat = surfaceMat(floorTex, { extra: { roughness: 0.9 } });
  const ceilMat = surfaceMat(ceilTex, { normal: 0.6 });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0x5a5f63, roughness: 0.5, metalness: 0.6 });
  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x23272a, roughness: 0.6, metalness: 0.5 });
  const crateMat = surfaceMat(makeConcreteTexture(128, { base: 105, tint: [1.0, 0.82, 0.56], drips: false, panel: 128, lineWidth: 6, lineColor: 'rgba(60,45,25,0.5)', noise: 14, blotches: 8, rough: [0.85, 1], bump: 2 }));
  const doorMat = new THREE.MeshStandardMaterial({ color: 0x4c5458, roughness: 0.55, metalness: 0.4 });
  const fabricMat = new THREE.MeshStandardMaterial({ color: 0x4a5560, roughness: 1 });
  const woodMat = surfaceMat(makeConcreteTexture(128, { base: 85, tint: [1.0, 0.78, 0.55], drips: false, panel: 32, lineWidth: 2, noise: 26, blotches: 12, rough: [0.6, 0.9], bump: 3 }));
  const lockerMat = new THREE.MeshStandardMaterial({ color: 0x3d4a4f, roughness: 0.6, metalness: 0.5 });
  // Floors that make each room readable at a glance
  const floorMats = {
    tile: surfaceMat(makeConcreteTexture(256, { base: 120, drips: false, panel: 32, grid: true, noise: 18, blotches: 10, rough: [0.25, 0.7], bump: 4 })),
    metal: surfaceMat(makeConcreteTexture(256, { base: 60, drips: false, panel: 64, grid: true, tread: true, tint: [0.95, 1, 1.08], rough: [0.3, 0.6], bump: 6 }), { extra: { metalness: 0.5 } }),
    carpet: surfaceMat(makeConcreteTexture(256, { base: 55, drips: false, panel: 256, noise: 60, blotches: 15, tint: [0.75, 0.85, 1.1], rough: [0.9, 1], bump: 1.5 }), { normal: 0.5 }),
    // Grit and gravel tracked in from outside: loud underfoot.
    gravel: surfaceMat(makeConcreteTexture(256, { base: 80, drips: false, panel: 256, noise: 120, blotches: 60, tint: [1.0, 0.95, 0.88], rough: [0.85, 1], bump: 7 })),
    // Varnished boards: long planks, a little gloss.
    hardwood: surfaceMat(makeConcreteTexture(256, { base: 78, drips: false, panel: 32, lineWidth: 2, noise: 22, blotches: 10, tint: [1.0, 0.74, 0.5], rough: [0.35, 0.7], bump: 3 })),
    // Sheet linoleum: smooth, faintly speckled, squeaks under rubber soles.
    linoleum: surfaceMat(makeConcreteTexture(256, { base: 98, drips: false, panel: 256, noise: 16, blotches: 6, tint: [0.92, 1.0, 0.94], rough: [0.3, 0.55], bump: 0.8 })),
  };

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
  for (const r of layout.rooms) {
    const m = floorMats[r.floor];
    if (!m) continue;
    const w = r.x1 - r.x0, d = r.z1 - r.z0;
    const g = new THREE.PlaneGeometry(w, d);
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * w / 4, uv.getY(i) * d / 4);
    const p = cast(new THREE.Mesh(g, m), false, true);
    p.rotation.x = -Math.PI / 2;
    p.position.set((r.x0 + r.x1) / 2, 0.004, (r.z0 + r.z1) / 2);
    scene.add(p);
  }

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
  // Lintels above openings (the duct mouth is crawl height)
  for (const o of layout.openings) {
    if (!o.lintel) continue;
    const len = o.to - o.from, h = WALL_H - o.lintel;
    const m = cast(new THREE.Mesh(tiledBox(o.axis === 'x' ? len : WALL_T, h, o.axis === 'x' ? WALL_T : len, 3), wallMat));
    m.position.set(o.axis === 'x' ? (o.from + o.to) / 2 : o.at, o.lintel + h / 2, o.axis === 'x' ? o.at : (o.from + o.to) / 2);
    scene.add(m);
  }
  // Steel-bar walls (the vault cage): solid, but you can see through them
  const barGeo = new THREE.CylinderGeometry(0.025, 0.025, WALL_H, 6);
  for (const s of barSegments()) {
    const horiz = s.z0 === s.z1, len = horiz ? s.x1 - s.x0 : s.z1 - s.z0;
    const n = Math.max(2, Math.round(len / 0.16));
    const bars = new THREE.InstancedMesh(barGeo, metalMat, n + 1);
    const tmp = new THREE.Object3D();
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      tmp.position.set(s.x0 + (s.x1 - s.x0) * t, WALL_H / 2, s.z0 + (s.z1 - s.z0) * t);
      tmp.updateMatrix(); bars.setMatrixAt(i, tmp.matrix);
    }
    scene.add(bars);
    for (const y of [0.05, 1.1, WALL_H - 0.05]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(horiz ? len : 0.06, 0.06, horiz ? 0.06 : len), darkMetal);
      rail.position.set((s.x0 + s.x1) / 2, y, (s.z0 + s.z1) / 2); scene.add(rail);
    }
    colliders.push(makeBoxCollider((s.x0 + s.x1) / 2, (s.z0 + s.z1) / 2, horiz ? len / 2 : 0.06, horiz ? 0.06 : len / 2));
  }

  // ---- Doors (hinged boxes) + lintels above them ----
  const doorGeo = new THREE.BoxGeometry(DOOR_W, DOOR_H, 0.08);
  doorGeo.translate(DOOR_W / 2, DOOR_H / 2, 0); // pivot at the hinge edge
  const handleGeo = new THREE.BoxGeometry(0.04, 0.04, 0.22);
  const plateGeo = new THREE.BoxGeometry(0.5, 0.3, 0.1);
  const ghostMat = new THREE.MeshBasicMaterial({ visible: false });
  const ventGeo = new THREE.BoxGeometry(0.6, 0.2, 0.1);
  for (const d of layout.doors) {
    const lintelLen = DOOR_W + 0.2;
    if (d.bars) {
      const top = new THREE.Mesh(new THREE.BoxGeometry(d.axis === 'x' ? lintelLen : 0.1, WALL_H - DOOR_H, d.axis === 'x' ? 0.1 : lintelLen), darkMetal);
      top.position.set(d.x, DOOR_H + (WALL_H - DOOR_H) / 2, d.z); scene.add(top);
    } else {
      const lintel = cast(new THREE.Mesh(
        tiledBox(d.axis === 'x' ? lintelLen : WALL_T, WALL_H - DOOR_H, d.axis === 'x' ? WALL_T : lintelLen, 3), wallMat));
      lintel.position.set(d.x, DOOR_H + (WALL_H - DOOR_H) / 2, d.z);
      scene.add(lintel);
      // Transom vent grille above the door (the scout drone's way through)
      const vent = new THREE.Mesh(ventGeo, darkMetal);
      vent.position.set(d.x, DOOR_H + 0.35, d.z);
      vent.scale.z = WALL_T / 0.1 + 0.05;
      if (d.axis === 'z') vent.rotation.y = Math.PI / 2;
      scene.add(vent);
    }

    const group = new THREE.Group();
    const h = doorHinge(d);
    group.position.set(h.x, 0, h.z);
    let mesh;
    if (d.bars) {
      // Barred gate: an invisible box for clicking, steel rods to look at
      mesh = new THREE.Mesh(doorGeo, ghostMat);
      group.add(mesh);
      for (let i = 1; i < 10; i++) {
        const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, DOOR_H, 6), metalMat);
        rod.position.set(i * DOOR_W / 10, DOOR_H / 2, 0); group.add(rod);
      }
      for (const y of [0.08, 1.1, DOOR_H - 0.05]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(DOOR_W, 0.07, 0.07), darkMetal);
        rail.position.set(DOOR_W / 2, y, 0); group.add(rail);
      }
    } else {
      mesh = cast(new THREE.Mesh(doorGeo, doorMat));
      group.add(mesh);
      // Little details: kick plate so the door reads as a door.
      const plate = new THREE.Mesh(plateGeo, darkMetal);
      plate.position.set(DOOR_W * 0.7, 0.2, 0); group.add(plate);
    }
    mesh.userData.doorId = d.id;
    const handle = new THREE.Mesh(handleGeo, metalMat);
    handle.position.set(DOOR_W - 0.18, 1.0, 0); handle.userData.doorId = d.id; group.add(handle);
    // Lock LED (red when locked, green otherwise) on both faces.
    const ledMat = new THREE.MeshBasicMaterial({ color: 0x00ff44 });
    const led = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.1), ledMat);
    led.position.set(DOOR_W - 0.18, 1.25, 0); group.add(led);
    // Reinforcement (steel cross-bars), shown when the Overseer reinforces it
    const reinf = new THREE.Group();
    for (const [y, rz] of [[0.6, 0], [1.8, 0], [1.2, 0.98]]) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(DOOR_W * (rz ? 1.2 : 0.96), 0.12, 0.16), metalMat);
      bar.position.set(DOOR_W / 2, y, 0); bar.rotation.z = rz; reinf.add(bar);
    }
    reinf.visible = false; group.add(reinf);
    scene.add(group);

    const collider = { cx: 0, cz: 0, hx: DOOR_W / 2, hz: 0.06, ux: 1, uz: 0, doorId: d.id };
    colliders.push(collider);
    const door = { def: d, group, mesh, collider, angle: 0, locked: false, reinforced: false, ledMat, reinf };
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
  world.setDoorReinforced = (id, on) => {
    const door = world.doors[id];
    if (!door) return;
    door.reinforced = on;
    door.reinf.visible = on;
  };
  for (const id in world.doors) world.setDoorAngle(id, 0);

  // ---- Room lights (PointLights, no shadows) ----
  const lampGeo = new THREE.BoxGeometry(0.9, 0.06, 0.25);
  for (const L of layout.lights) {
    const color = L.color ?? 0xfff1dc;
    const light = new THREE.PointLight(color, 3.5, 11, 2);
    light.position.set(L.x, WALL_H - 0.35, L.z);
    light.castShadow = false;
    scene.add(light);
    const lampMat = new THREE.MeshStandardMaterial({ color: 0x222222, emissive: color, emissiveIntensity: 2 });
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

  // ---- Alarm beacons (red, flash during the alarm trap) ----
  const beaconMat = new THREE.MeshStandardMaterial({ color: 0x400000, emissive: 0xff0000, emissiveIntensity: 0.1 });
  const alarmLights = layout.alarms.map(a => {
    const l = new THREE.PointLight(0xff2020, 0, 14, 2);
    l.position.set(a.x, WALL_H - 0.4, a.z + (a.z < 10 ? 0.4 : -0.4));
    scene.add(l);
    const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 0.2, 12), beaconMat);
    beacon.position.set(a.x, WALL_H - 0.25, a.z); scene.add(beacon);
    return l;
  });
  world.alarm = { lights: alarmLights, mat: beaconMat, active: 0 };

  // ---- Security cameras (wall boxes with a blinking red LED) ----
  const camBodyGeo = new THREE.BoxGeometry(0.18, 0.16, 0.4);
  const camLensGeo = new THREE.CylinderGeometry(0.06, 0.06, 0.05, 12);
  const camLedMat = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  world.camLedMat = camLedMat;
  world.camLeds = {};
  world.camGroups = {};
  for (const c of layout.cameras) {
    const g = new THREE.Group();
    world.camGroups[c.id] = g;
    g.position.set(c.x, c.y, c.z);
    g.rotation.order = 'YXZ';
    g.rotation.y = Math.PI / 2 - c.yaw; // turn the group's +Z to point along yaw
    g.rotation.x = 0.35; // tilted down
    const body = new THREE.Mesh(camBodyGeo, darkMetal); body.userData.camId = c.id; g.add(body);
    const lens = new THREE.Mesh(camLensGeo, metalMat);
    lens.rotation.x = Math.PI / 2; lens.position.z = 0.22; g.add(lens);
    // Each camera has its own status LED: a slow blink idle, SOLID while a
    // monitor in the control room is actually showing this feed.
    const ledMat = camLedMat.clone();
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.02, 6, 6), ledMat);
    led.position.set(0.06, 0.06, 0.2); g.add(led);
    world.camLeds[c.id] = ledMat;
    scene.add(g);
  }
  world.camWatched = {};
  world.setCameraWatched = (id, on) => { world.camWatched[id] = !!on; };

  // ---- CCTV junction boxes: one per camera line, at hand height ----
  world.junctions = {};
  const jbMat = new THREE.MeshStandardMaterial({ color: 0x5c6266, roughness: 0.5, metalness: 0.5 });
  const jbOpenMat = new THREE.MeshStandardMaterial({ color: 0x1a1d1f, roughness: 0.8, emissive: 0x002200 });
  for (const j of layout.junctions) {
    const g = new THREE.Group();
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.42, 0.12), jbMat);
    const lid = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.4, 0.02), jbMat);
    lid.position.z = 0.07;
    const tag = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.04, 0.005), new THREE.MeshStandardMaterial({ color: 0xffd34d, emissive: 0x221800 }));
    tag.position.set(0, 0.15, 0.082);
    g.add(box, lid, tag);
    g.position.set(j.x, 1.25, j.z);
    g.rotation.y = Math.PI / 2 - j.face;
    scene.add(g);
    world.junctions[j.cam] = { group: g, lid, box, def: j };
  }
  /** Lid off (spliced) or back on. */
  world.setJunctionOpen = (cam, open) => {
    const J = world.junctions[cam];
    if (!J) return;
    J.lid.position.set(open ? 0.2 : 0, open ? -0.05 : 0, open ? 0.12 : 0.07);
    J.lid.rotation.y = open ? 1.2 : 0;
    J.box.material = open ? jbOpenMat : jbMat;
  };
  /** Turn a security camera (map yaw, radians). */
  world.setCameraYaw = (id, yaw) => {
    const g = world.camGroups[id];
    if (g) g.rotation.y = Math.PI / 2 - yaw;
  };

  // ---- Sensors (small ceiling domes) ----
  const sensorGeo = new THREE.SphereGeometry(0.12, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2);
  world.sensorMeshes = {};
  for (const s of layout.sensors) {
    const m = new THREE.Mesh(sensorGeo, s.mobile ? metalMat : darkMetal);
    m.rotation.x = Math.PI;
    m.position.set(s.x, WALL_H, s.z);
    m.visible = !s.mobile;
    scene.add(m);
    world.sensorMeshes[s.id] = m;
  }
  /** Move / show a sensor (the Overseer's mobile sensor). */
  world.setSensor = (id, x, z, on = true) => {
    const m = world.sensorMeshes[id];
    if (!m) return;
    m.position.set(x, WALL_H, z); m.visible = on;
  };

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

  // ---- Shared box helper ----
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

  // ---- Hiding spots: lockers (with vent slits) and desks ----
  const slitGeo = new THREE.BoxGeometry(0.36, 0.018, 0.02);
  const buildLocker = (x, z, face) => {
    const g = new THREE.Group();
    const body = cast(new THREE.Mesh(new THREE.BoxGeometry(0.6, 1.95, 0.55), lockerMat));
    body.position.y = 0.975; g.add(body);
    for (let i = 0; i < 5; i++) { // dark slits on the door
      const sl = new THREE.Mesh(slitGeo, darkMetal);
      sl.position.set(0, 1.45 + i * 0.05, 0.28); g.add(sl);
    }
    const handle = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.12, 0.03), metalMat);
    handle.position.set(0.22, 1.0, 0.29); g.add(handle);
    g.position.set(x, 0, z);
    g.rotation.y = Math.PI / 2 - face; // door (+Z) faces out
    scene.add(g);
  };
  const screenTex = (() => {
    const c = document.createElement('canvas'); c.width = 64; c.height = 48;
    const g = c.getContext('2d'); g.fillStyle = '#031'; g.fillRect(0, 0, 64, 48);
    g.fillStyle = '#3f8'; for (let y = 4; y < 44; y += 5) g.fillRect(4, y, 10 + Math.random() * 46, 2);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
  })();
  const monitorMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveMap: screenTex, emissiveIntensity: 0.8 });
  /** A desk: top + legs. along = 'x' or 'z' (its long side). */
  const buildDesk = (x, z, w, d, along, solid = true, monitors = 0, backSign = 1) => {
    const sx = along === 'x' ? w : d, sz = along === 'x' ? d : w;
    addBox(woodMat, x, 0.72, z, sx, 0.04, sz, false);
    for (const [ox, oz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) addBox(darkMetal, x + ox * (sx / 2 - 0.06), 0, z + oz * (sz / 2 - 0.06), 0.05, 0.72, 0.05, false);
    if (solid) colliders.push(makeBoxCollider(x, z, sx / 2 + 0.02, sz / 2 + 0.02));
    for (let i = 0; i < monitors; i++) {
      const off = (i - (monitors - 1) / 2) * 0.9;
      const mx = along === 'x' ? x + off : x + backSign * 0.25, mz = along === 'x' ? z + backSign * 0.25 : z + off;
      addBox(darkMetal, mx, 0.76, mz, along === 'x' ? 0.8 : 0.1, 0.52, along === 'x' ? 0.1 : 0.8, false);
      const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.72, 0.44), monitorMat);
      screen.position.set(mx - (along === 'x' ? 0 : backSign * 0.06), 1.02, mz - (along === 'x' ? backSign * 0.06 : 0));
      screen.rotation.y = along === 'x' ? (backSign > 0 ? Math.PI : 0) : (backSign > 0 ? -Math.PI / 2 : Math.PI / 2);
      scene.add(screen);
    }
  };
  for (const h of layout.hides) {
    if (h.type === 'locker') {
      buildLocker(h.x, h.z, h.face);
      colliders.push(makeBoxCollider(h.x, h.z, 0.32, 0.32));
    } else if (h.type === 'desk') {
      // The desk's long side is perpendicular to the way the hider looks out.
      const along = Math.abs(Math.cos(h.face)) > 0.5 ? 'z' : 'x';
      const back = along === 'x' ? -Math.sign(Math.sin(h.face)) : -Math.sign(Math.cos(h.face));
      buildDesk(h.x, h.z, h.w || 3, 1.0, along, true, h.monitors ? 2 : 1, back);
    }
  }

  // ---- Furniture ----
  const rackDots = [];
  for (const p of layout.props) {
    const sx = p.w, sz = p.d;
    switch (p.k) {
      case 'crate': {
        if (p.h > 1.3) { // a stack of two
          addBox(crateMat, p.x, 0, p.z, sx, p.h * 0.55, sz, false);
          addBox(crateMat, p.x + 0.05, p.h * 0.55, p.z - 0.04, sx * 0.85, p.h * 0.45, sz * 0.85, false, 0.12);
        } else addBox(crateMat, p.x, 0, p.z, sx, p.h, sz, false);
        break;
      }
      case 'pallet':
        addBox(woodMat, p.x, 0, p.z, sx, 0.14, sz, false);
        addBox(crateMat, p.x - sx * 0.22, 0.14, p.z, sx * 0.5, p.h - 0.14, sz * 0.9, false);
        addBox(crateMat, p.x + sx * 0.26, 0.14, p.z + 0.05, sx * 0.42, (p.h - 0.14) * 0.7, sz * 0.8, false, -0.1);
        break;
      case 'partition':
        addBox(fabricMat, p.x, 0, p.z, sx, p.h, sz, false);
        addBox(metalMat, p.x, p.h, p.z, sx + 0.02, 0.03, sz + 0.02, false);
        break;
      case 'desk':
        buildDesk(p.x, p.z, Math.max(sx, sz), Math.min(sx, sz), sx >= sz ? 'x' : 'z', false, 1, -1);
        break;
      case 'cabinet':
        addBox(metalMat, p.x, 0, p.z, sx, p.h, sz, false);
        for (let i = 1; i < 4; i++) addBox(darkMetal, p.x, p.h * i / 4 - 0.02, p.z, sx + 0.02, 0.02, sz + 0.02, false);
        break;
      case 'rack': {
        addBox(darkMetal, p.x, 0, p.z, sx, p.h, sz, false);
        // Blinking status lights on both long faces
        const alongX = sx > sz, len = Math.max(sx, sz);
        for (const side of [-1, 1]) {
          for (let k = 0; k < Math.floor(len * 10); k++) {
            const t = (k % Math.floor(len * 2.5)) / (len * 2.5) - 0.5 + 0.02;
            const row = Math.floor(k / Math.floor(len * 2.5));
            const y = 0.35 + row * 0.42 + Math.random() * 0.05;
            rackDots.push(alongX ? [p.x + t * len, y, p.z + side * (sz / 2 + 0.01)] : [p.x + side * (sx / 2 + 0.01), y, p.z + t * len]);
          }
        }
        break;
      }
      case 'shelf': {
        // Open shelving frame with boards and boxes on them
        const alongX = sx > sz;
        for (const ox of [-1, 1]) for (const oz of [-1, 1]) addBox(metalMat, p.x + ox * (sx / 2 - 0.03), 0, p.z + oz * (sz / 2 - 0.03), 0.05, p.h, 0.05, false);
        for (let y = 0.12; y < p.h - 0.1; y += 0.45) {
          addBox(darkMetal, p.x, y - 0.02, p.z, sx, 0.03, sz, false);
          const len = alongX ? sx : sz;
          for (let t = -len / 2 + 0.3; t < len / 2 - 0.3; t += 0.5 + Math.random() * 0.4) {
            if (Math.random() < 0.3) continue;
            const bw = 0.25 + Math.random() * 0.3, bh = 0.15 + Math.random() * 0.22;
            addBox(Math.random() < 0.5 ? crateMat : woodMat, alongX ? p.x + t : p.x, y + 0.01, alongX ? p.z : p.z + t,
              alongX ? bw : sz * 0.8, Math.min(bh, 0.4), alongX ? sz * 0.8 : bw, false);
          }
        }
        break;
      }
      case 'deposit': {
        addBox(metalMat, p.x, 0, p.z, sx, p.h, sz, false);
        for (let y = 0.3; y < p.h; y += 0.3) addBox(darkMetal, p.x - sx / 2 - 0.005, y, p.z, 0.01, 0.015, sz, false);
        for (let t = -sz / 2 + 0.3; t < sz / 2; t += 0.3) addBox(darkMetal, p.x - sx / 2 - 0.005, 0, p.z + t, 0.01, p.h, 0.015, false);
        break;
      }
      case 'boiler': {
        const r = Math.min(sx, sz) / 2 - 0.05;
        const b = cast(new THREE.Mesh(new THREE.CylinderGeometry(r, r, p.h, 18), metalMat));
        b.position.set(p.x, p.h / 2, p.z); scene.add(b);
        const pipe = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, WALL_H - p.h, 8), darkMetal);
        pipe.position.set(p.x, p.h + (WALL_H - p.h) / 2, p.z); scene.add(pipe);
        const glow = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.08, 0.02), new THREE.MeshBasicMaterial({ color: 0xff6a20 }));
        glow.position.set(p.x - r - 0.01, 0.5, p.z); glow.rotation.y = Math.PI / 2; scene.add(glow);
        break;
      }
      case 'lockerbank': {
        const alongX = sx > sz, len = alongX ? sx : sz, n = Math.max(1, Math.round(len / 0.6));
        for (let i = 0; i < n; i++) {
          const t = -len / 2 + (i + 0.5) * len / n;
          addBox(lockerMat, alongX ? p.x + t : p.x, 0, alongX ? p.z : p.z + t, alongX ? len / n - 0.02 : sx, p.h, alongX ? sz : len / n - 0.02, false);
        }
        break;
      }
      case 'bench':
        addBox(woodMat, p.x, 0.4, p.z, sx, 0.05, sz, false);
        addBox(darkMetal, p.x, 0, p.z, sx * 0.3, 0.4, sz * 0.9, false);
        break;
      default:
        addBox(crateMat, p.x, 0, p.z, sx, p.h, sz, false);
    }
    if (p.solid !== false) colliders.push(makeBoxCollider(p.x, p.z, sx / 2 + 0.02, sz / 2 + 0.02));
  }
  // Server rack dots: one InstancedMesh for all of them
  const dotGeo = new THREE.BoxGeometry(0.03, 0.03, 0.03);
  const dots = new THREE.InstancedMesh(dotGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }), Math.max(1, rackDots.length));
  const tmp = new THREE.Object3D(), col = new THREE.Color();
  rackDots.forEach(([x, y, z], i) => {
    tmp.position.set(x, y, z); tmp.updateMatrix(); dots.setMatrixAt(i, tmp.matrix);
    dots.setColorAt(i, col.setHSL(Math.random() < 0.7 ? 0.33 : 0.0, 1, 0.5));
  });
  scene.add(dots);
  world.rackDots = dots;

  // Plinths in EVERY possible loot room (so the empty ones don't give it away)
  for (const L of layout.lootRooms) {
    addBox(darkMetal, L.gold[0], 0, L.gold[2], 0.8, L.gold[1], 0.8);
    addBox(darkMetal, L.docs[0], 0, L.docs[2], 0.8, L.docs[1], 0.8);
  }
  // Breaker panel on the security office wall
  addBox(metalMat, 24.25, 1.2, 6.9, 0.15, 0.9, 1.8, false);
  // Pipes along the corridor ceilings + beams across them
  const pipeGeo = new THREE.CylinderGeometry(0.08, 0.08, 1, 10);
  for (const r of layout.rooms.filter(r => r.corridor)) {
    const alongX = r.x1 - r.x0 > r.z1 - r.z0;
    for (const side of [0.45, r.corridor ? (alongX ? r.z1 - r.z0 - 0.45 : r.x1 - r.x0 - 0.45) : 0]) {
      const p = cast(new THREE.Mesh(pipeGeo, metalMat), true, false);
      if (alongX) { p.scale.y = r.x1 - r.x0; p.rotation.z = Math.PI / 2; p.position.set((r.x0 + r.x1) / 2, WALL_H - 0.35, r.z0 + side); }
      else { p.scale.y = r.z1 - r.z0; p.rotation.x = Math.PI / 2; p.position.set(r.x0 + side, WALL_H - 0.35, (r.z0 + r.z1) / 2); }
      scene.add(p);
    }
    const len = alongX ? r.x1 - r.x0 : r.z1 - r.z0;
    for (let t = 2; t < len; t += 4) {
      if (alongX) addBox(darkMetal, r.x0 + t, WALL_H - 0.25, (r.z0 + r.z1) / 2, 0.25, 0.25, r.z1 - r.z0, false);
      else addBox(darkMetal, (r.x0 + r.x1) / 2, WALL_H - 0.25, r.z0 + t, r.x1 - r.x0, 0.25, 0.25, false);
    }
  }

  // ---- Roof duct: low ceiling, the hatch, the grille into the janitor room ----
  const duct = layout.rooms.find(r => r.crawl);
  addBox(metalMat, (duct.x0 + duct.x1) / 2, DUCT_H, (duct.z0 + duct.z1) / 2, duct.x1 - duct.x0, 0.06, duct.z1 - duct.z0, false);
  const ductMouth = layout.openings.find(o => o.duct);
  const grille = new THREE.Group();
  for (let i = 0; i < 8; i++) {
    const slat = new THREE.Mesh(new THREE.BoxGeometry(ductMouth.to - ductMouth.from, 0.04, 0.05), darkMetal);
    slat.position.set(0, 0.1 + i * 0.14, 0); grille.add(slat);
  }
  grille.position.set((ductMouth.from + ductMouth.to) / 2, 0, ductMouth.at);
  scene.add(grille);
  const grilleCol = makeBoxCollider(grille.position.x, ductMouth.at, (ductMouth.to - ductMouth.from) / 2 + 0.05, 0.12);
  grilleCol.grille = true;
  colliders.push(grilleCol);
  // The gold bar doesn't fit through the duct mouth: solid only while carrying it
  const goldGate = makeBoxCollider(grille.position.x, ductMouth.at + 0.1, (ductMouth.to - ductMouth.from) / 2 + 0.05, 0.12);
  goldGate.goldGate = true; goldGate.disabled = true;
  colliders.push(goldGate);
  world.goldGate = goldGate;
  const hatchE = entranceById.vent.spawn;
  const hatchMat = new THREE.MeshBasicMaterial({ color: 0x9fb8ff });
  const hatch = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9), hatchMat);
  hatch.rotation.x = Math.PI / 2; hatch.position.set(hatchE.x + 0.1, DUCT_H - 0.035, hatchE.z); scene.add(hatch);
  for (let y = 0.25; y < DUCT_H; y += 0.3) addBox(metalMat, hatchE.x + 0.5, y, hatchE.z, 0.04, 0.03, 0.5, false); // ladder rungs

  // ---- Entrances: exit zone markings, the main door, the dock shutter ----
  const zoneMat = new THREE.MeshBasicMaterial({ color: 0x2a6a3a, transparent: true, opacity: 0.35, depthWrite: false });
  const signMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x33ff66, emissiveIntensity: 1.5 });
  world.exits = {};
  for (const e of layout.entrances) {
    const ex = e.exit;
    const zone = new THREE.Mesh(new THREE.PlaneGeometry(ex.x1 - ex.x0, ex.z1 - ex.z0), zoneMat);
    zone.rotation.x = -Math.PI / 2;
    zone.position.set((ex.x0 + ex.x1) / 2, 0.012, (ex.z0 + ex.z1) / 2);
    scene.add(zone);
    world.exits[e.id] = zone;
  }
  // Main door (exterior, always the way in/out) + EXIT sign
  addBox(doorMat, 0.18, 0, 2.2, 0.06, DOOR_H, 1.4, false);
  const sign = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.25, 0.8), signMat);
  sign.position.set(0.2, 2.65, 2.2); scene.add(sign);
  // Dock roller shutter on the east wall: raised when the dock is open
  const shutterMat = new THREE.MeshStandardMaterial({ color: 0x6c7276, roughness: 0.5, metalness: 0.6 });
  const shutter = new THREE.Group();
  for (let i = 0; i < 12; i++) {
    const slat = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.2, 3.0), shutterMat);
    slat.position.set(0, 0.1 + i * 0.2, 0); shutter.add(slat);
  }
  shutter.position.set(47.78, 0, 25);
  scene.add(shutter);
  const night = new THREE.Mesh(new THREE.PlaneGeometry(3.0, 2.4), new THREE.MeshBasicMaterial({ color: 0x0b1424 }));
  night.position.set(47.82, 1.2, 25); night.rotation.y = -Math.PI / 2; scene.add(night);
  const dockSign = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.25, 0.8), signMat);
  dockSign.position.set(47.75, 2.75, 25); scene.add(dockSign);

  /** Which entrances are open this round (dock shutter, duct grille, exit zones). */
  world.setEntrances = (ids = ['main']) => {
    world.openEntrances = ids.slice();
    for (const id in world.exits) world.exits[id].visible = ids.includes(id);
    const dockOpen = ids.includes('dock');
    shutter.position.y = dockOpen ? 1.25 : 0;
    dockSign.visible = dockOpen;
    const ventOpen = ids.includes('vent');
    grille.position.y = ventOpen ? -5 : 0;          // unscrewed and gone
    grilleCol.disabled = ventOpen;
    hatchMat.color.set(ventOpen ? 0x9fb8ff : 0x111318);
  };

  // ---- Floor hazards: glass patches and loose panels ----
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x9fc8b0, roughness: 0.1, metalness: 0.3, emissive: 0xffffff, emissiveIntensity: 0.05 });
  const shardGeo = new THREE.BoxGeometry(0.05, 0.006, 0.035);
  world.debris = {};
  for (const d of layout.debris) {
    const n = 42, im = new THREE.InstancedMesh(shardGeo, glassMat, n);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * d.r;
      tmp.position.set(d.x + Math.cos(a) * rr, 0.01, d.z + Math.sin(a) * rr);
      tmp.rotation.set(0, Math.random() * 6, 0);
      const s = 0.5 + Math.random() * 1.5; tmp.scale.set(s, 1, s);
      tmp.updateMatrix(); im.setMatrixAt(i, tmp.matrix);
    }
    tmp.scale.set(1, 1, 1); tmp.rotation.set(0, 0, 0);
    im.visible = false;
    scene.add(im);
    world.debris[d.id] = im;
  }
  const panelMat = new THREE.MeshStandardMaterial({ color: 0x5e6468, roughness: 0.4, metalness: 0.7, emissive: 0xffffff, emissiveIntensity: 0.02 });
  world.panels = {};
  for (const p of layout.panels) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.025, 0.9), panelMat);
    m.position.set(p.x, 0.02, p.z); m.rotation.set(0.03, 0.08, -0.025);
    m.visible = false; scene.add(m);
    world.panels[p.id] = m;
  }
  /** Glass glints in night vision; in colour it's barely visible. */
  world.setHazardVisibility = (nv) => {
    glassMat.emissiveIntensity = nv ? 0.9 : 0.04;
    panelMat.emissiveIntensity = nv ? 0.25 : 0.02;
  };
  world.setHazards = (debrisIds = [], panelIds = []) => {
    for (const id in world.debris) world.debris[id].visible = debrisIds.includes(id);
    for (const id in world.panels) world.panels[id].visible = panelIds.includes(id);
  };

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
  world.readerPos = {};
  for (const L of layout.lootRooms) {
    for (const rd of L.doors) {
      const d = doorById[rd.id];
      const rm = new THREE.MeshBasicMaterial({ color: 0x333333 });
      const reader = new THREE.Group();
      reader.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.16, 0.04), darkMetal));
      const led = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.02, 0.045), rm); led.position.y = 0.05; reader.add(led);
      // beside the door frame, on the outside face of the wall
      const off = d.bars ? 0.08 : 0.17;
      const pos = d.axis === 'x' ? { x: d.x + DOOR_W / 2 + 0.25, z: d.z + rd.side * off } : { x: d.x + rd.side * off, z: d.z + DOOR_W / 2 + 0.25 };
      reader.position.set(pos.x, 1.3, pos.z);
      if (d.axis === 'z') reader.rotation.y = Math.PI / 2;
      scene.add(reader);
      world.readers[rd.id] = rm;
      world.readerPos[rd.id] = pos;
    }
  }

  /** Place this round's loot + keycard, arm the keycard readers, open the entrances. */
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
    const kd = setup.doors || [];
    for (const id in world.readers) world.readers[id].color.set(kd.includes(id) ? 0xff2222 : 0x333333);
    for (const id in world.doors) world.doors[id].keycard = kd.includes(id);
    world.setEntrances(setup.entrances || ['main']);
    world.setHazards(setup.debris || [], setup.panels || []);
    world.setup = setup;
  };
  world.setReaderOpen = (doorId) => { if (world.readers[doorId]) world.readers[doorId].color.set(0x22ff66); };
  world.setRound(rollRoundSetup());   // a default until the host says otherwise

  // ---- Tripwires (Overseer-placed IR laser beams across corridors) ----
  // A beam is LOW (ankle, step over it slowly) or HIGH (waist, crouch under).
  // Both kinds use the same floor-to-waist posts, so only night vision shows
  // which height the beam itself is at.
  world.tripwires = {};
  const beamMat = new THREE.MeshBasicMaterial({ color: 0xff2020, transparent: true, opacity: 0.85 });
  const postGeo = new THREE.BoxGeometry(0.06, 1.3, 0.06);
  postGeo.translate(0, 0.65, 0);
  const mirrorMat = new THREE.MeshStandardMaterial({ color: 0xd8dde4, roughness: 0.05, metalness: 1 });
  world.addTripwire = (tw) => {
    world.removeTripwire(tw.id);
    const g = new THREE.Group();
    const y = beamHeight(tw.h);
    const len = Math.hypot(tw.x1 - tw.x0, tw.z1 - tw.z0);
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, len, 4), beamMat.clone());
    beam.rotation.z = Math.PI / 2;
    const holder = new THREE.Group();
    holder.add(beam);
    holder.position.set((tw.x0 + tw.x1) / 2, y, (tw.z0 + tw.z1) / 2);
    holder.rotation.y = -Math.atan2(tw.z1 - tw.z0, tw.x1 - tw.x0);
    g.add(holder);
    for (const [ex, ez] of [[tw.x0, tw.z0], [tw.x1, tw.z1]]) {
      const e = new THREE.Mesh(postGeo, darkMetal); e.position.set(ex, 0, ez); g.add(e);
    }
    scene.add(g);
    world.tripwires[tw.id] = { def: tw, group: g, beam, holder };
    if (tw.bypassed) world.setTripwireBypassed(tw.id, tw.bypassed);
  };
  /**
   * BEAM MIRROR: two small mirrors clipped in front of the receiver bounce the
   * beam back on itself, so the gap behind them is free. `at` = {x,z} where
   * the Thief fitted them (they sit on the beam line).
   */
  world.setTripwireBypassed = (id, at) => {
    const t = world.tripwires[id];
    if (!t || t.mirror) return;
    t.def.bypassed = at;
    const y = beamHeight(t.def.h);
    const m = new THREE.Group();
    for (const dy of [-0.05, 0.05]) {
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.07, 0.01), mirrorMat);
      plate.position.set(0, dy, 0); plate.rotation.y = dy > 0 ? 0.6 : -0.6;
      m.add(plate);
    }
    m.position.set(at.x, y, at.z);
    m.rotation.y = -Math.atan2(t.def.z1 - t.def.z0, t.def.x1 - t.def.x0) + Math.PI / 2;
    t.group.add(m);
    t.mirror = m;
  };
  world.removeTripwire = (id) => {
    const t = world.tripwires[id];
    if (!t) return;
    t.group.removeFromParent();
    t.beam.geometry.dispose(); t.beam.material.dispose();
    delete world.tripwires[id];
  };
  /** The beam is infrared: only clearly visible through night vision. Off in a blackout. */
  world.setTripwireVisibility = (nv, powered = true) => {
    for (const id in world.tripwires) {
      const t = world.tripwires[id];
      t.beam.visible = powered && nv;            // infrared: invisible to the naked eye
      t.beam.material.opacity = 0.9;
    }
  };

  // ---- Forensic traces: footprints (mud from outside) and scuffs (dust) ----
  // One instanced mesh; each trace is a small sole-shaped decal on the floor.
  const soleTex = (() => {
    const c = document.createElement('canvas'); c.width = 32; c.height = 64;
    const g = c.getContext('2d'); g.fillStyle = '#fff';
    g.beginPath(); g.ellipse(16, 20, 11, 17, 0, 0, Math.PI * 2); g.fill();      // forefoot
    g.beginPath(); g.ellipse(16, 50, 8, 11, 0, 0, Math.PI * 2); g.fill();       // heel
    g.globalCompositeOperation = 'destination-out';
    for (let y = 8; y < 60; y += 6) g.fillRect(4, y, 24, 2);                    // tread
    const t = new THREE.CanvasTexture(c); return t;
  })();
  const TRACE_MAX = 200;
  const traceMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.11, 0.27),
    new THREE.MeshStandardMaterial({ color: 0xffffff, alphaMap: soleTex, transparent: true, depthWrite: false, roughness: 0.95,
      polygonOffset: true, polygonOffsetFactor: -2 }), TRACE_MAX);
  traceMesh.count = 0; traceMesh.frustumCulled = false; traceMesh.receiveShadow = shadows;
  scene.add(traceMesh);
  world.traces = [];
  const tObj = new THREE.Object3D(), tCol = new THREE.Color();
  /** t: { k: 'print' | 'scuff', x, z, yaw (thief yaw), a (0..1 strength), side (±1) } */
  world.addTrace = (t) => {
    if (world.traces.length >= TRACE_MAX) world.traces.shift();
    world.traces.push(t);
    world._rebuildTraces();
  };
  world._rebuildTraces = () => {
    traceMesh.count = world.traces.length;
    world.traces.forEach((t, i) => {
      const side = t.side || 1;
      tObj.position.set(t.x + Math.cos(t.yaw) * 0.09 * side, 0.012, t.z - Math.sin(t.yaw) * 0.09 * side);
      tObj.rotation.set(-Math.PI / 2, 0, t.yaw);
      tObj.updateMatrix();
      traceMesh.setMatrixAt(i, tObj.matrix);
      // Mud: dark brown, fading as the boots dry. Dust: pale scuffs.
      if (t.k === 'scuff') tCol.setRGB(0.55, 0.52, 0.46).multiplyScalar(0.6 + 0.4 * t.a);
      else tCol.setRGB(0.16, 0.1, 0.05).lerp(new THREE.Color(0.32, 0.31, 0.3), 1 - t.a);
      traceMesh.setColorAt(i, tCol);
    });
    traceMesh.instanceMatrix.needsUpdate = true;
    if (traceMesh.instanceColor) traceMesh.instanceColor.needsUpdate = true;
  };
  world.clearTraces = () => { world.traces = []; traceMesh.count = 0; };

  // ---- Light switches (inside each lit room, by its first door) + breaker panels ----
  world.switchMeshes = {};
  const plateMat = new THREE.MeshStandardMaterial({ color: 0xd8d4c8, roughness: 0.6, emissive: 0x111111 });
  const rockerOn = new THREE.MeshStandardMaterial({ color: 0x223322, emissive: 0x33ff66, emissiveIntensity: 0.4 });
  const rockerOff = new THREE.MeshStandardMaterial({ color: 0x221111, emissive: 0xff3322, emissiveIntensity: 0.2 });
  world.addSwitches = (list) => {
    for (const s of list) {
      const g = new THREE.Group();
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.02), plateMat);
      const rocker = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.05, 0.02), rockerOn);
      rocker.position.z = 0.015;
      g.add(plate, rocker);
      g.position.set(s.x, 1.3, s.z);
      g.rotation.y = Math.PI / 2 - s.face;
      scene.add(g);
      world.switchMeshes[s.id] = { group: g, rocker, def: s };
    }
  };
  // Desk radios: a small set with a glowing dial that lights when it's playing.
  world.radioMeshes = {};
  world.addRadios = (list) => {
    const body = new THREE.MeshStandardMaterial({ color: 0x2b2b2e, roughness: 0.6 });
    for (const r of list) {
      const g = new THREE.Group();
      const box = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.13, 0.09), body);
      const dial = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.03, 0.01), new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xffb347, emissiveIntensity: 0 }));
      dial.position.set(-0.03, 0.02, 0.046);
      const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.22, 5), body);
      ant.position.set(0.1, 0.17, 0); ant.rotation.z = -0.25;
      g.add(box, dial, ant);
      g.position.set(r.x, r.y + 0.065, r.z);
      scene.add(g);
      world.radioMeshes[r.id] = { group: g, dial };
    }
  };
  world.setRadio = (id, on) => { const m = world.radioMeshes[id]; if (m) m.dial.material.emissiveIntensity = on ? 1.2 : 0; };
  world.panelMeshes = {};
  for (const b of layout.breakers) {
    const g = new THREE.Group();
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.6, 0.45), darkMetal);
    const lbl = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.06, 0.2), new THREE.MeshStandardMaterial({ color: 0xffd34d, emissive: 0x332200 }));
    lbl.position.set(0.065, 0.22, 0);
    const lever = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.12, 0.04), rockerOn);
    lever.position.set(0.08, -0.02, 0);
    g.add(box, lbl, lever);
    g.position.set(24.21, 1.45, b.z);
    scene.add(g);
    world.panelMeshes[b.id] = { group: g, lever };
  }
  /** Rockers follow the light state; panel levers follow the circuit. */
  const refreshSwitches = () => {
    for (const id in world.switchMeshes) {
      const S = world.switchMeshes[id], l = world.lights[S.def.light];
      S.rocker.material = l && l.on ? rockerOn : rockerOff;
    }
  };
  world.setCircuit = (id, on) => {
    const P = world.panelMeshes[id];
    if (P) { P.lever.material = on ? rockerOn : rockerOff; P.lever.position.y = on ? -0.02 : -0.1; }
  };

  // ---- Set dressing (no gameplay effect) ----
  const details = buildDetails(scene, layout, { wallSegments, WALL_H, WALL_T, mats: { metalMat, darkMetal }, shadows });
  for (const id of details.faulty) if (world.lights[id]) world.lights[id].faulty = { t: 0, next: 2 + Math.random() * 4 };
  world.exitSignMat = signMat;
  world.puddles = details.puddles;

  // ---- Blackout: every light dies (their on/off state is kept for later) ----
  world.blackout = false;
  world.setBlackout = (on) => { world.blackout = on; };

  // ---- Per-frame animation: light fades/flicker, alarm, blinking dots ----
  world.update = (dt, time) => {
    for (const id in world.lights) {
      const l = world.lights[id];
      const cut = world.blackout ? 0 : 1;
      if (l.fade) {
        l.fade.t += dt;
        const k = Math.min(1, l.fade.t / l.fade.dur);
        l.level = l.fade.from + (l.fade.to - l.fade.from) * k;
        // Flicker while fading
        const flick = k < 1 ? (Math.random() < 0.45 ? 0.15 : 1) : 1;
        l.light.intensity = l.base * l.level * flick * cut;
        l.lampMat.emissiveIntensity = 2 * l.level * flick * cut;
        if (k >= 1) l.fade = null;
      } else {
        // Very subtle hum flicker on lit lamps; a faulty tube stutters in bursts.
        let f = l.on ? (Math.random() < 0.004 ? 0.4 : 1) : 0;
        const F = l.faulty;
        if (F && l.on) {
          F.t += dt;
          if (F.t > F.next) { F.burst = 0.3 + Math.random() * 1.4; F.t = 0; F.next = 3 + Math.random() * 7; }
          if (F.burst > 0) { F.burst -= dt; f = Math.random() < 0.5 ? 0.05 + Math.random() * 0.3 : 1; }
          else f *= 0.85;   // a dying tube is a little dimmer
        }
        l.light.intensity = l.base * l.level * f * cut;
        l.lampMat.emissiveIntensity = 2 * l.level * f * cut;
      }
    }
    if (world.alarm.active > 0) {
      world.alarm.active -= dt;
      const on = Math.sin(time * 14) > 0 ? 1 : 0;
      for (const l of world.alarm.lights) l.intensity = 30 * on;
      world.alarm.mat.emissiveIntensity = 4 * on;
    } else {
      for (const l of world.alarm.lights) l.intensity = 0;
      world.alarm.mat.emissiveIntensity = 0.1;
    }
    refreshSwitches();
    // Exit signs: battery-backed, so they stay on in a blackout, with a rare stutter.
    world.exitSignMat.emissiveIntensity = Math.random() < 0.006 ? 0.3 : 1.5;
    for (const id in world.camLeds) {
      const watched = world.camWatched[id];
      const on = !world.blackout && (watched ? Math.sin(time * 30) > -0.8 : Math.sin(time * 3) > 0.6);
      world.camLeds[id].color.setRGB(on ? 1 : 0.15, watched && on ? 0.05 : 0, 0);
    }
    // Server rack dots: toggle a few at random each frame (dark in a blackout)
    dots.visible = !world.blackout;
    if (Math.random() < 0.5 && dots.count) {
      const i = (Math.random() * dots.count) | 0;
      dots.setColorAt(i, col.setHSL(Math.random() < 0.7 ? 0.33 : 0.0, 1, Math.random() < 0.3 ? 0.05 : 0.5));
      dots.instanceColor.needsUpdate = true;
    }
  };

  return world;
}
