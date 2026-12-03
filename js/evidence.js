// =============================================================================
// evidence.js — the trail the Thief leaves behind.
//
// Footprints: step in a puddle and your soles stay wet for a dozen steps.
// Each step leaves a dark, glossy print that dries (fades) over two minutes.
// Both clients run this from the Thief's position, so the Thief sees their
// own trail and the host's guards (and its CCTV) can find it.
// =============================================================================
import * as THREE from 'three';

const WET_STEPS = 12;        // prints after leaving a puddle
const STRIDE = 0.62;         // metres between prints
const DRY_TIME = 120;        // seconds until a print has dried away
const MAX = 160;

export class Footprints {
  /** @param puddles [{x,z,r}] from the world's set dressing */
  constructor(scene, puddles = []) {
    this.puddles = puddles;
    const geo = new THREE.PlaneGeometry(0.11, 0.27);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x07090b, roughness: 0.08, metalness: 0.2, transparent: true, opacity: 0.7,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3, depthWrite: false,
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, MAX);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    if (scene) scene.add(this.mesh);
    this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._s = new THREE.Vector3(); this._p = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this.clear();
  }

  clear() {
    this.prints = [];
    this.wet = 0;
    this.last = null;
    this.acc = 0;
    this.side = 1;
    this.nextId = 1;
    this.mesh.count = 0;
  }

  /** Is (x,z) in a puddle? */
  inPuddle(x, z) { return this.puddles.some(p => Math.hypot(p.x - x, p.z - z) < p.r); }

  /**
   * Feed the Thief's position every frame. Returns true the moment their
   * soles get wet (for a one-off hint).
   */
  step(x, z, time, { hidden = false, y = 1.6 } = {}) {
    let soaked = false;
    if (!hidden && y > 0.3 && this.inPuddle(x, z)) { soaked = this.wet <= 0; this.wet = WET_STEPS; }
    if (!this.last || hidden) { this.last = { x, z }; return false; }
    const dx = x - this.last.x, dz = z - this.last.z, d = Math.hypot(dx, dz);
    this.last = { x, z };
    if (d > 3) return soaked;               // teleport / respawn
    this.acc += d;
    if (this.acc < STRIDE || d < 1e-4) return soaked;
    this.acc = 0;
    if (this.wet > 0 && !this.inPuddle(x, z)) {
      this.wet--;
      this.side = -this.side;
      const yaw = Math.atan2(dx, dz);
      const ox = Math.cos(yaw) * 0.1 * this.side, oz = -Math.sin(yaw) * 0.1 * this.side;
      this.prints.push({ id: this.nextId++, x: x + ox, z: z + oz, yaw, t: time, noticed: false, fade: this.wet / WET_STEPS });
      if (this.prints.length > MAX) this.prints.shift();
    }
    return soaked;
  }

  /** Dry out old prints and refresh the instanced mesh. */
  update(time) {
    this.prints = this.prints.filter(p => time - p.t < DRY_TIME * (0.4 + 0.6 * p.fade));
    const n = this.prints.length;
    for (let i = 0; i < n; i++) {
      const p = this.prints[i];
      const life = 1 - (time - p.t) / (DRY_TIME * (0.4 + 0.6 * p.fade));
      const k = Math.max(0.05, Math.min(1, life * 1.5)) * (0.55 + 0.45 * p.fade);
      this._q.setFromAxisAngle(this._up, p.yaw);
      this._s.set(k, 1, 0.6 + 0.4 * k);
      this._p.set(p.x, 0.009, p.z);
      this._m.compose(this._p, this._q, this._s);
      this.mesh.setMatrixAt(i, this._m);
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  /** Live prints (host: guards look for them). */
  list() { return this.prints; }
  count() { return this.prints.length; }
  get wetFeet() { return this.wet > 0; }
}
