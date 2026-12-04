// =============================================================================
// characters.js — rigged, animated people (glTF skinned meshes).
//
//   GUARD  assets/models/Soldier.glb  (Idle / Walk / Run)
//   THIEF  assets/models/Xbot.glb     (idle / walk / run / sneak_pose) — only
//          ever seen on the Overseer's camera feeds, so it's tinted black.
//
// Models load once (async) and are cloned per instance with SkeletonUtils.
// Until the file has arrived, a simple stand-in body is shown, so nothing
// ever waits on the network. Each instance has its own AnimationMixer and
// cross-fades between clips from the pose it's given every frame:
//
//   const c = makeCharacter('guard');  scene.add(c.group);
//   c.pose({ x, z, facing, gait: 'idle'|'walk'|'run'|'sneak', speed })
//
// `facing` is a world direction angle in the map plane (0 = +X, PI/2 = +Z).
// =============================================================================
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';

const FILES = {
  guard: './assets/models/Soldier.glb',
  thief: './assets/models/Xbot.glb',
};
// Clip names in each file for our gaits.
const CLIPS = {
  guard: { idle: 'Idle', walk: 'Walk', run: 'Run', sneak: 'Walk' },
  thief: { idle: 'idle', walk: 'walk', run: 'run', sneak: 'sneak_pose' },
};
// Which way each file's model faces (+1 = +Z, -1 = -Z). Instances are turned so +Z is always forward.
const FORWARD = { guard: -1, thief: 1 };
// Speed (m/s) at which each clip looks right, so the feet don't skate.
const NATURAL = { guard: { walk: 1.45, run: 3.6, sneak: 1.2 }, thief: { walk: 1.5, run: 3.9, sneak: 1.3 } };

const loader = new GLTFLoader();
const cache = {};          // kind -> Promise<gltf>
const loaded = {};         // kind -> gltf (once resolved)

/** Start loading a character file (safe to call many times). */
export function preloadCharacter(kind) {
  if (!cache[kind]) {
    cache[kind] = new Promise((resolve, reject) => loader.load(FILES[kind], resolve, undefined, reject))
      .then(g => { loaded[kind] = g; return g; })
      .catch(e => { console.warn(`Could not load ${FILES[kind]} — using the stand-in body.`, e); return null; });
  }
  return cache[kind];
}

/** Restyle the materials of a fresh clone. */
function dress(kind, root, opts) {
  root.traverse(o => {
    if (!o.isMesh) return;
    o.castShadow = !!opts.shadows; o.receiveShadow = false;
    o.frustumCulled = false;            // skinned bounds are unreliable when animated
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    const out = mats.map(m => {
      const c = m.clone();
      if (kind === 'thief') {          // black clothes, balaclava
        c.color = new THREE.Color(opts.tint ?? 0x16181c);
        c.map = null; c.roughness = 0.9; c.metalness = 0.0;
      } else if (opts.tint !== undefined && !/visor/i.test(m.name)) {
        c.color = new THREE.Color(opts.tint);
      }
      return c;
    });
    o.material = Array.isArray(o.material) ? out : out[0];
  });
}

/** Box stand-in while the glTF is loading (or if it fails). */
function standIn(kind) {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color: kind === 'thief' ? 0x1a1a1e : 0x27303a, roughness: 0.85 });
  const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.2, 1.1, 10), mat); torso.position.y = 1.05; g.add(torso);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.13, 10, 8), mat); head.position.y = 1.72; g.add(head);
  const legs = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.12, 0.6, 8), mat); legs.position.y = 0.3; g.add(legs);
  return g;
}

/**
 * A character instance. opts: { shadows, tint }
 * Returns { group, pose(p), body (Object3D or null), ready (bool) }.
 */
export function makeCharacter(kind, opts = {}) {
  const group = new THREE.Group();        // positioned/rotated by pose()
  const holder = new THREE.Group();       // the model inside it
  if (FORWARD[kind] < 0) holder.rotation.y = Math.PI;
  group.add(holder);
  const fallback = standIn(kind);
  holder.add(fallback);

  const ch = {
    group, kind, ready: false, mixer: null, actions: {}, current: null,
    last: performance.now(),
    /** Called each frame with the character's state. */
    pose({ x, z, facing = 0, gait = 'idle', speed = 0, crouch = false }) {
      group.position.set(x, 0, z);
      // Local +Z is forward. Rotating by θ turns +Z into (sin θ, cos θ).
      group.rotation.y = Math.PI / 2 - facing;
      const now = performance.now();
      const dt = Math.min(0.1, (now - this.last) / 1000);
      this.last = now;
      if (!this.ready) {
        fallback.scale.y = crouch ? 0.65 : 1;
        fallback.position.y = gait === 'idle' ? 0 : Math.abs(Math.sin(now / 160)) * 0.03;
        return;
      }
      this._play(gait);
      // Match the animation speed to how fast we actually move.
      const nat = NATURAL[kind][gait];
      if (nat && this.current) this.current.timeScale = THREE.MathUtils.clamp(speed / nat, 0.5, 1.6);
      this.mixer.update(dt);
    },
    _play(gait) {
      const a = this.actions[gait] || this.actions.idle;
      if (!a || a === this.current) return;
      a.reset().setEffectiveWeight(1).play();
      if (this.current) this.current.crossFadeTo(a, 0.25, false);
      this.current = a;
    },
  };

  const install = gltf => {
    if (!gltf) return;
    const model = skeletonClone(gltf.scene);
    dress(kind, model, opts);
    holder.remove(fallback);
    holder.add(model);
    ch.body = model;
    ch.mixer = new THREE.AnimationMixer(model);
    for (const [gait, name] of Object.entries(CLIPS[kind])) {
      const clip = THREE.AnimationClip.findByName(gltf.animations, name);
      if (clip) ch.actions[gait] = ch.mixer.clipAction(clip);
    }
    ch.ready = true;
    ch._play('idle');
    opts.onReady?.(ch, model);
  };
  if (loaded[kind]) install(loaded[kind]);
  else preloadCharacter(kind).then(install);
  return ch;
}

/** Pick a gait from a speed (m/s) and flags. */
export function gaitFor(speed, { running = false, crouch = false } = {}) {
  if (speed < 0.15) return crouch ? 'sneak' : 'idle';
  if (crouch) return 'sneak';
  return running || speed > 2.8 ? 'run' : 'walk';
}
