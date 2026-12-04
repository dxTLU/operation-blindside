// =============================================================================
// realism.js — shared rules for the "realism" layer. Both roles import it, so
// the Thief's HUD and the Overseer's host logic always agree on:
//
//   * SURFACES      how loud each floor is (gravel, hardwood, carpet, …)
//   * stepRadius()  how far one footstep carries (speed × floor × shoes × load)
//   * WEIGHTS       what the Thief's kit weighs, and what that costs them
//   * CLOCK         the building's wall clock (23:00 → 01:00 over one round)
//   * routines      the night's schedule (lights on timers, a late worker, a
//                   delivery, the guard shift change, the janitor)
//   * SECTORS       the two wings: a sector lockdown starves the other wing's
//                   cameras (shared power / network switch)
//   * conspicuous() what makes a person on camera look like an intruder
//   * traces        footprints from outside, scuffs in dusty rooms
// =============================================================================
import { layout, roomAt, roomById, doorById } from './world.js';

// ---- Floors -----------------------------------------------------------------
// loud = how far a footstep carries compared with bare concrete-ish (1.0).
// squeak = rubber soles squeal on it when you run.
export const SURFACES = {
  gravel:   { name: 'gravel',   loud: 1.5 },
  metal:    { name: 'metal grating', loud: 1.35 },
  hardwood: { name: 'hardwood', loud: 1.15 },
  tile:     { name: 'tile',     loud: 1.0 },
  linoleum: { name: 'linoleum', loud: 0.9, squeak: true },
  concrete: { name: 'concrete', loud: 0.8 },
  carpet:   { name: 'carpet',   loud: 0.3 },
};
/** Metres a single step is heard at (loud = 1, no load, normal shoes). */
export const GAIT_RADIUS = { crouch: 1.2, walk: 3.4, sprint: 9 };

/**
 * How far one footstep carries, in metres.
 * gait: 'crouch' | 'walk' | 'sprint'; soft = soft shoes; kg = carried load.
 */
export function stepRadius(surface, gait, { soft = false, kg = 0 } = {}) {
  const S = SURFACES[surface] || SURFACES.concrete;
  let r = GAIT_RADIUS[gait] * S.loud;
  if (soft) r *= gait === 'sprint' ? 0.5 : 0.6;
  r *= 1 + kg / 15;              // a heavy load lands heavier
  return r;
}

// ---- Weight & encumbrance ----------------------------------------------------
// Kilograms. A real 400-oz gold bar is 12.4 kg.
export const WEIGHTS = { bottle: 0.5, jammer: 1.2, pick: 0.3, battery: 0.4, shoes: 0, docs: 0.8, gold: 12.4, keycard: 0 };

/** The Thief's load in kg from what they carry. */
export function loadOf({ bottles = 0, jammer = false, pick = false, battery = false, held = null }) {
  return bottles * WEIGHTS.bottle + (jammer ? WEIGHTS.jammer : 0) + (pick ? WEIGHTS.pick : 0) +
    (battery ? WEIGHTS.battery : 0) + (held ? WEIGHTS[held] || 0 : 0);
}
/** Speed multiplier for a load (the gold bar alone gives the old 60%). */
export const loadSpeed = kg => Math.max(0.55, 1 - 0.032 * kg);
/** Stamina drains faster under load. */
export const loadStamina = kg => 1 + 0.06 * kg;
/** Breathing effort from the load alone (0..1): walking with weight is work. */
export const loadEffort = kg => Math.max(0, Math.min(1, (kg - 2.5) / 10));
/** Vaulting low furniture: impossible above this. */
export const VAULT_MAX_KG = 8;

// ---- The building clock ------------------------------------------------------
// One LIVE round (6:00) covers 01:30 → 05:00. Same clock as security.js (NIGHT).
export const CLOCK = { START: 90, RATE: 35 };   // START in minutes; RATE = game seconds per real second
/** Minutes past midnight-of-the-day (may exceed 24*60) at round time t (s). */
export const clockMinutes = t => CLOCK.START + (t * CLOCK.RATE) / 60;
/** "23:14" */
export function clockText(t) {
  const m = Math.floor(clockMinutes(Math.max(0, t))) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
/** Round time (s) at which the clock shows `minutes`. */
export const timeAtClock = minutes => (minutes - CLOCK.START) * 60 / CLOCK.RATE;

// ---- The night's routines ----------------------------------------------------
// at/until are clock minutes (24*60 = midnight). The host jitters them a little
// each round and sends the result to the Thief (who learns it in prep).
export const ROUTINES = [
  // The 03:00 shift change and 04:00 delivery are scheduled in security.js.
  { id: 'officeLights', at: 1 * 60 + 50, label: 'Office lights switch off (timer)' },
  { id: 'worker',       at: 2 * 60 + 10, label: 'Late worker leaves by the main door' },
  { id: 'janitor',      at: 4 * 60 + 30, label: 'Janitor starts the floor round' },
];

/** Host: this round's schedule (each routine moved by up to ±4 minutes). */
export function rollSchedule() {
  return ROUTINES.map(r => {
    const j = Math.round((Math.random() - 0.5) * 8);
    return { id: r.id, at: r.at + j, until: r.until !== undefined ? r.until + j : undefined, label: r.label };
  });
}

// ---- Sectors (wings) ---------------------------------------------------------
// Locking down one wing pulls the maglock bus hard: the OTHER wing's cameras
// lose their network switch for the duration.
export const SECTORS = {
  west: { name: 'WEST WING', doors: ['D1', 'D2', 'D3', 'D7', 'D8', 'D14', 'D15'], cams: ['C1', 'C5'] },
  east: { name: 'EAST WING', doors: ['D4', 'D5', 'D6', 'D9', 'D10', 'D12', 'D13'], cams: ['C2', 'C3', 'C4'] },
};
export const otherSector = s => (s === 'west' ? 'east' : 'west');
/** Maglocks draw current: each locked door slows power regen by this much (/s). */
export const LOCK_DRAIN = 0.12;
/** Seconds a guard needs to unlock a locked door on their way. */
export const GUARD_UNLOCK = 2.5;

// ---- Door contact sensors ------------------------------------------------------
// Only these doors report open/closed. Every other door's state is only known
// when a camera or a guard can see it.
export const SENSOR_DOORS = ['D1', 'D10', 'D11', 'D12', 'D13'];

// ---- Breakers also feed sensors ------------------------------------------------
export const BREAKER_SENSORS = { A: ['S1', 'S2'], B: ['S3', 'S4'] };

// ---- Desk radios -------------------------------------------------------------
// The Thief can switch one on as a lure (a voice in an empty room); a guard who
// notices one on goes and switches it off. y = height of the set.
export const RADIOS = [
  { id: 'R1', room: 'offices', x: 20.8, z: 13.0, y: 0.82 },
  { id: 'R2', room: 'sec',     x: 27.0, z: 10.7, y: 0.82 },
  { id: 'R3', room: 'janitor', x: 0.7,  z: 22.5, y: 1.0 },
  { id: 'R4', room: 'lockers', x: 0.7,  z: 13.0, y: 1.0 },
];
/** How far a playing radio carries (m) and how often the building hears it. */
export const RADIO_RANGE = 11;
export const RADIO_EVERY = 4;

// ---- Light switches (one per lit room, inside, next to its first door) -------
export const SWITCHES = layout.lights.map(l => {
  const r = roomById[l.room];
  const d = layout.doors.find(dd => dd.rooms.includes(r.id) && !dd.bars);
  if (!d) return null;
  // Into the room from the door, along the wall
  const cx = (r.x0 + r.x1) / 2, cz = (r.z0 + r.z1) / 2;
  let x, z, face;
  if (d.axis === 'x') { const s = Math.sign(cz - d.z) || 1; x = d.x + 1.05; z = d.z + s * 0.17; face = s > 0 ? Math.PI / 2 : -Math.PI / 2; }
  else { const s = Math.sign(cx - d.x) || 1; x = d.x + s * 0.17; z = d.z + 1.05; face = s > 0 ? 0 : Math.PI; }
  return { id: 'SW' + l.id.slice(1), light: l.id, room: r.id, x, z, face };
}).filter(Boolean);

// ---- Restricted areas ------------------------------------------------------------
// Nobody has a reason to be in these at night.
export const RESTRICTED = ['vault', 'server', 'sec', 'plant'];
/** Doors where hanging about looks bad. */
export function restrictedDoors(setup) {
  return [...new Set([...(setup?.doors || []), 'D10', 'D11', 'D12', 'D4'])].map(id => doorById[id]).filter(Boolean);
}

/**
 * Why would someone watching this person think they're an intruder?
 * p: { sprinting, moving, crouch, fl, gold, room (id), lit, loiter (s), nv }
 * Returns a list of short reasons; empty = they blend in (look like staff).
 */
export function conspicuous(p) {
  const out = [];
  if (p.sprinting && p.moving) out.push('RUNNING');
  if (p.crouch && !roomById[p.room]?.crawl) out.push('CROUCHING');
  if (p.gold) out.push('CARRYING GOLD');
  if (p.fl && p.lit) out.push('TORCH IN A LIT ROOM');
  if (!p.lit && !p.fl) out.push('IN THE DARK');
  if (RESTRICTED.includes(p.room)) out.push('RESTRICTED AREA');
  if ((p.loiter || 0) > 4) out.push('LOITERING');
  return out;
}

// ---- Forensic traces ------------------------------------------------------------
/** Rooms where dust shows every step (scuffs). */
export const DUSTY = ['storage', 'vault', 'plant'];
/** Steps of mud the Thief carries in from outside (main door / loading dock). */
export const MUD_STEPS = 36;
/** Max traces kept per round. */
export const MAX_TRACES = 160;
export const traceRoom = (x, z) => roomAt(x, z)?.id || null;

// ---- Acoustic pickups (decibel meters) in the high-security rooms -----------
export const DB_METERS = [
  { id: 'DB1', room: 'vault',   x: 46.2, z: 11.5 },
  { id: 'DB2', room: 'server',  x: 18,   z: 17.7 },
  { id: 'DB3', room: 'sec',     x: 29,   z: 5.2 },
  { id: 'DB4', room: 'storage', x: 30,   z: 16.2 },
];
export const DB_AMBIENT = 34;     // HVAC hum, servers
export const DB_ALERT = 60;       // a spike above this is logged

/**
 * What a meter at distance d reads for a sound that carries r metres
 * (walled = there's a wall in between: it muffles).
 */
export function dbAt(d, r, walled = false) {
  if (walled) d *= 1.6;
  const k = Math.max(0, 1 - d / (r * 1.8 + 1.5));
  return DB_AMBIENT + 46 * Math.pow(k, 0.8);
}

// ---- HVAC telemetry ---------------------------------------------------------------
export const HVAC_BASE = { temp: 21.0, dp: 0 };   // °C, pascals (room vs corridor)
/** An opening to outside, per entrance: which room it chills and how hard. */
export const HVAC_OPENINGS = {
  main: { room: 'entry',   temp: 12, dp: -1.4, secs: 25, what: 'exterior door' },
  dock: { room: 'dock',    temp: 10, dp: -1.8, secs: 30, what: 'dock shutter' },
  vent: { room: 'janitor', temp: 15, dp: -2.2, secs: 45, what: 'roof duct' },
};
export const HVAC_ALERT = { temp: 1.0, dp: 0.6 };

// ---- CCTV junction boxes ---------------------------------------------------------
export const SPLICE_TIME = 4.5;   // s of unscrewing + splicing (hold E)
export const LOOP_TIME = 45;      // s the looped recording covers the feed
