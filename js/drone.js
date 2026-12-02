// =============================================================================
// drone.js — the Thief's scout drone (PREP phase only).
// A palm-sized wheeled drone with a night-vision camera. WASD drives, the
// mouse aims the camera. It is small enough to slip under doors and through
// the open roof-duct grille, but walls and furniture stop it. It whines: the
// guard and SOUND sensors can hear it, and if a camera sees it the Overseer
// can click it to destroy it.
// =============================================================================
import { resolveCircle } from './world.js';
import { CFG, clamp, damp, lerp } from './state.js';

export const DRONE_EYE = 0.22;     // camera height (m)
const RADIUS = 0.16;

export class Drone {
  constructor(world) {
    this.world = world;
    this.alive = false;
    this.x = 0; this.z = 0; this.yaw = 0; this.pitch = 0;
    this.vx = 0; this.vz = 0; this.speed = 0;
  }

  /** Launch at (x,z) facing `yaw` (Thief yaw convention: 0 = -Z). */
  start(x, z, yaw) {
    Object.assign(this, { x, z, yaw, pitch: 0.05, vx: 0, vz: 0, speed: 0, alive: true });
  }

  look(dx, dy, sens, invert) {
    this.yaw -= dx * sens;
    this.pitch = clamp(this.pitch - dy * sens * (invert ? -1 : 1), -0.6, 0.9);
  }

  /** keys: {KeyW, …}. Walls/props/bars block it; doors, the grille and the gold gate don't. */
  update(dt, keys) {
    if (!this.alive) return;
    let ix = 0, iz = 0;
    if (keys.KeyW) iz -= 1; if (keys.KeyS) iz += 1;
    if (keys.KeyA) ix -= 1; if (keys.KeyD) ix += 1;
    const len = Math.hypot(ix, iz) || 1;
    ix /= len; iz /= len;
    const sp = CFG.DRONE_SPEED * (keys.ShiftLeft || keys.ShiftRight ? 1.5 : 1);
    const sin = Math.sin(this.yaw), cos = Math.cos(this.yaw);
    const tx = (ix * cos + iz * sin) * sp, tz = (-ix * sin + iz * cos) * sp;
    const k = damp(6, dt);
    this.vx = lerp(this.vx, tx, k); this.vz = lerp(this.vz, tz, k);
    const p = { x: this.x + this.vx * dt, z: this.z + this.vz * dt };
    const cols = this.world.colliders.filter(c => !c.doorId && !c.grille && !c.goldGate);
    resolveCircle(p, RADIUS, cols);
    this.speed = Math.hypot(p.x - this.x, p.z - this.z) / Math.max(dt, 1e-4);
    this.x = p.x; this.z = p.z;
  }

  get moving() { return this.speed > 0.2; }
  /** Map yaw (0 = +X) for the Overseer. */
  get mapYaw() { return Math.atan2(-Math.cos(this.yaw), -Math.sin(this.yaw)); }
}
