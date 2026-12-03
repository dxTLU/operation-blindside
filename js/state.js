// =============================================================================
// state.js — shared constants, message types, tuning values and tiny helpers.
// Both the Thief and the Overseer import this file so they always agree on
// message names and game rules.
// =============================================================================

// ---- Network message types --------------------------------------------------
// Every network message is a small JSON object: { t: "<type>", ...payload }
export const MSG = {
  POS: 'pos',          // Thief -> Overseer: x,y,z,yaw,moving,sprinting,panic,fl (flashlight on)
  DOOR: 'door',        // Thief -> Overseer: id, angle (degrees)
  LOCK: 'lockDoor',    // Overseer -> Thief: id, locked
  LIGHT: 'light',      // Overseer -> Thief: id, on
  TRAP: 'trap',        // Overseer -> Thief: id ("alarm" | "gas" | "lockdown")
  LOOT: 'loot',        // Thief -> Overseer: id, state ("held" | "dropped" | "stolen")
  EXTRACT: 'extract',  // Thief -> Overseer: Thief escaped (Thief wins)
  CAUGHT: 'caught',    // Overseer -> Thief: Thief died (Overseer wins)
  SENSOR: 'sensor',    // Thief -> Overseer: id (+ optional kind/x/z for noise events)
  // Housekeeping messages (not gameplay):
  HELLO: 'hello',      // Thief -> Overseer when the connection opens
  WELCOME: 'welcome',  // Overseer -> Thief reply, carries current lights/locks
  PONG: 'pong',        // host's instant reply to a Thief ping (works while its tab is throttled)
  PING: 'ping',        // both ways every 2 s so we notice dropped connections
  RESTART: 'restart',  // Overseer -> Thief: start a new round (same room)
  FULL: 'full',        // Overseer -> extra Thief: room already has a Thief
  // Added in the balance / depth update:
  PICK: 'pick',        // Thief -> Overseer: id — lock picked open
  KEYCARD: 'keycard',  // Thief -> Overseer: id — keycard used on a door
  CAM: 'cam',          // Overseer -> Thief: id, yaw, on — camera turned / powered
  TRIP: 'trip',        // Overseer -> Thief: {id, x0,z0,x1,z1} or {id, remove:true}
  GUARD: 'guard',      // Overseer -> Thief: x,z,yaw,st,m (10x/sec)
  GDOOR: 'gdoor',      // Overseer -> Thief: id — the guard opens a door
  GAS: 'gas',          // Overseer -> Thief: room, phase ("warn" | "on" | "off")
  SONAR: 'sonar',      // Overseer -> Thief: room — radar ping sweeps a room
  TIMER: 'timer',      // Overseer -> Thief: left (seconds until security arrives)
  END: 'end',          // Overseer -> Thief: round over {winner, reason, stats, path, match}
  LOBBY: 'lobby',      // Overseer -> Thief: {ready:{overseer,thief}, swap, match}
  READY: 'ready',      // Thief -> Overseer: ready (bool)
  NEXT: 'next',        // Overseer -> Thief: start next round {swap, code, match}
  // Added in the ring-map / prep update:
  PHASE: 'phase',      // Overseer -> Thief: phase ("loadout" | "prep" | "live"), left (s)
  LOADOUT: 'loadout',  // Thief -> Overseer: items[], entrance, ready
  DRONE: 'drone',      // Thief -> Overseer: x,z,yaw,m (scout drone)  |  Overseer -> Thief: dead
  PREP_READY: 'prepReady', // Thief -> Overseer: done scouting, start whenever
  SWEEP: 'sweep',      // Overseer -> Thief: room, x, z — a guard announces a sweep on the radio
  BLACKOUT: 'blackout', // Overseer -> Thief: on, lights (restored states when it ends)
  JAM: 'jam',          // Thief -> Overseer: id — camera jammed for JAM_TIME
  MSENSOR: 'msensor',  // Overseer -> Thief: id, x, z, on — the mobile motion sensor
  // Added in the polish update:
  BARK: 'bark',        // Overseer -> Thief: gi, line, x, z — a guard says something
  // Added in the realism update:
  NIGHT: 'night',      // Overseer -> Thief: ev ('clock' nt | 'truck' x,z | 'ident' by | 'police' eta)
  NPC: 'npc',          // Overseer -> Thief: ni,k,x,z,yaw,m,on (5x/sec) | ev ("clatter"|"meow"), x, z
  ROUTINE: 'routine',  // Overseer -> Thief: id, on — a scheduled routine starts/ends (delivery…)
  TRACE: 'trace',      // Thief -> Overseer: k ("print"|"scuff"), x, z, yaw, a, side — a footprint
  TAMPER: 'tamper',    // Thief -> Overseer: kind ("switch"|"breaker"), id, on — hands on the building
  DRAFT: 'draft',      // Overseer -> Thief: id, angle — an AC draft moves a door
  SPLICE: 'splice',    // Thief -> Overseer: id (camera), phase ("open"|"loop") — junction box splice
  CIRCUIT: 'circuit',  // Overseer -> Thief: id, on — a breaker circuit's state
};

// ---- Tuning -----------------------------------------------------------------
export const CFG = {
  // Network rates (messages per second)
  POS_RATE: 15,
  DOOR_RATE: 10,
  PING_EVERY: 2,        // seconds
  PING_TIMEOUT: 10,     // seconds without any message => "disconnected"

  // Thief movement (metres / second)
  WALK_SPEED: 2.6,
  SPRINT_SPEED: 4.8,
  CROUCH_SPEED: 1.3,
  CAREFUL_SPEED: 1.1,   // hold X: upright, slow, high steps (over low beams)
  BEAM_STEP_MAX: 1.8,   // faster than this over a LOW beam breaks it
  MIRROR_TIME: 3,       // seconds holding E to mirror a beam
  MIRRORS: 2,
  HEAVY_MULT: 0.6,      // speed multiplier while carrying the gold bar
  PLAYER_RADIUS: 0.3,
  EYE_STAND: 1.65,
  EYE_CROUCH: 1.0,
  STAMINA_DRAIN: 1 / 5, // full -> empty in 5 s
  STAMINA_REGEN: 0.2,   // per second

  // Panic = the Thief's health bar
  PANIC_DECAY: 0.045,   // per second (halved when panic is high: adrenaline)
  PANIC_CALM_DECAY: 0.11, // still/crouched in the dark, unseen
  PANIC_HIDE_DECAY: 0.2,  // inside a hiding spot
  COLLAPSE_LEVEL: 0.95, // at/above this...
  COLLAPSE_TIME: 7,     // ...for this many seconds, the Thief collapses

  // Thief tools
  BOTTLES: 3,
  PICK_PINS: 3,         // lockpicking: pins to set (~2 s each)

  // Doors
  DOOR_MAX_ANGLE: 100,  // degrees
  DOOR_REACH: 2.2,      // metres
  CREAK_SPEED: 60,      // deg/s: faster than this creaks (and is heard)
  DOOR_DRAG_SENS: 0.18, // degrees per mouse pixel

  // Overseer
  ROUND_TIME: 360,      // seconds until security arrives (Overseer wins)
  POWER_MAX: 100,
  POWER_START: 40,
  POWER_REGEN: 2.2,     // per second (~45 s from empty to full)
  COST: { light: 5, breaker: 15, lock: 10, alarm: 25, gas: 40, lockdown: 60, ping: 20, tripwire: 15, guard: 10,
    blackout: 30, sweep: 20, backup: 20, sensorMove: 10, verify: 35 },
  LOCK_RECHARGE: 4,     // a single door can't be re-locked for 4 s
  GAS_WARN: 3,          // warning hiss before the gas
  GAS_TIME: 5,          // seconds of gas
  GAS_KILL: 4.6,        // seconds inside the gassed room => caught
  LOCKDOWN_DURATION: 15,
  SEALED_KILL_TIME: 12, // seconds locked in a room with no way out => caught
  TRIPWIRES_MAX: 3,
  SENSOR_PING_TIME: 3,
  MATCH_ROUNDS: 3,      // best of 3

  // Round structure
  LOADOUT_TIME: 40,     // pick 2 items (auto-picks when it runs out)
  PREP_TIME: 45,        // Overseer plans, Thief scouts with the drone
  PREP_TRIPWIRES: 2,    // free tripwires during prep (+1 with the loadout item)
  DRONE_SPEED: 3.2,
  // "Oh no" moments
  SWEEP_EVERY: 60,      // a guard sweeps a random room every ~60 s
  BLACKOUT_TIME: 8,     // once per round: all power off (cameras too)
  // (the silent alarm now goes through the monitoring centre: security.js)
  BACKUP_TIME: 30,      // backup guard (Overseer loadout)
  JAM_TIME: 10,         // camera jammer (Thief loadout)
  RECHARGE_BONUS: 1.4,  // Overseer FAST RECHARGE loadout

  // Performance
  MAX_PIXEL_RATIO: 1.5,
};

// Optional TURN server for strict networks (corporate/university Wi-Fi).
// Leave empty to use only free public STUN servers. Example:
//   { urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' }
export const TURN_SERVERS = [];

// Optional self-hosted PeerJS signalling server (`npx peer --port 9000`).
// null = the free public PeerJS cloud. Example:
//   { host: 'peer.example.com', port: 443, path: '/', secure: true }
// You can also pass ?peerserver=host:port/path in the page URL instead.
export const PEER_SERVER = null;

// ---- Small math helpers -----------------------------------------------------
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, t) => a + (b - a) * t;
// Frame-rate independent smoothing factor: use as  x = lerp(x, target, damp(rate, dt))
export const damp = (rate, dt) => 1 - Math.exp(-rate * dt);

// ---- In-page toast (never use alert()) --------------------------------------
let toastTimer = 0;
export function toast(text, ms = 3500) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ---- Pointer lock that never throws (Chrome rejects re-locking right after Esc)
export function requestLock(el) {
  try {
    const p = el.requestPointerLock();
    if (p && p.catch) p.catch(() => toast('Click again to capture the mouse.', 1500));
  } catch { /* older browsers: no promise */ }
}

// ---- End-of-round overlay ---------------------------------------------------
export function showEndScreen(title, sub) {
  const el = document.getElementById('endscreen');
  el.querySelector('h1').textContent = title;
  el.querySelector('p').textContent = sub;
  el.classList.remove('hidden');
  if (document.pointerLockElement) document.exitPointerLock();
}
