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
  PING: 'ping',        // both ways every 2 s so we notice dropped connections
  RESTART: 'restart',  // Overseer -> Thief: start a new round (same room)
  FULL: 'full',        // Overseer -> extra Thief: room already has a Thief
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
  HEAVY_MULT: 0.6,      // speed multiplier while carrying the gold bar
  PLAYER_RADIUS: 0.3,
  EYE_STAND: 1.65,
  EYE_CROUCH: 1.0,
  STAMINA_DRAIN: 1 / 5, // full -> empty in 5 s
  STAMINA_REGEN: 0.2,   // per second

  // Panic
  PANIC_DECAY: 0.05,    // per second

  // Doors
  DOOR_MAX_ANGLE: 100,  // degrees
  DOOR_REACH: 2.2,      // metres
  CREAK_SPEED: 60,      // deg/s: faster than this creaks (and is heard)
  DOOR_DRAG_SENS: 0.18, // degrees per mouse pixel

  // Overseer
  LOCK_COOLDOWN: 8,
  ALARM_COOLDOWN: 10,
  GAS_COOLDOWN: 15,
  GAS_DURATION: 7,      // seconds the gas is active
  GAS_KILL_TIME: 6,     // seconds in the vent room while gassed => caught
  LOCKDOWN_DURATION: 10,
  TRAPPED_KILL_TIME: 20,// seconds locked inside a room with no way out => caught
  SENSOR_PING_TIME: 3,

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
