// =============================================================================
// thief.js — the Thief: first-person bodycam controller.
//   * WASD / mouse-look (Pointer Lock), Shift sprint, Ctrl toggles crouch
//     (a toggle, so Ctrl+W never closes the tab), hold C to crouch
//   * F flashlight (SpotLight + fake volumetric cone + dust), E loot
//   * Hold left mouse on a door and move the mouse sideways to swing it.
//     Fast = creak (heard by the Overseer), slow = silent.
//   * Stamina, panic (drives post-FX, breathing, mic gain)
//   * N switches vision: NIGHT VISION (drains a battery, sees in the dark via
//     an invisible IR illuminator) or COLOUR (realistic, auto-exposure; the
//     flashlight is your main light). The battery recharges in colour mode.
//   * Visible hands hold the flashlight / loot (hands.js).
//   * Reacts to Overseer messages: lights, door locks, traps, caught.
// =============================================================================
import * as THREE from 'three';
import { TUNE } from './tune.js';
import { buildWorld, layout, resolveCircle, roomAt, doorHinge, doorDir, DOOR_W, losBlocked, rollRoundSetup, entranceById, exitAt, crawlAt, exitDoorsOf } from './world.js';
import { BodycamFX } from './postfx.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, lerp, damp, toast, showEndScreen, requestLock } from './state.js';
import { Hands } from './hands.js';
import { settings, onSettings, QUALITY, openSettings, settingsOpen } from './settings.js';
import { ThiefExtras } from './thief_extras.js';
import { ThiefPrep } from './thief_prep.js';
import { ThiefRealism } from './thief_realism.js';
import { hideRoundEnd } from './match.js';
import { floorLoudness, nightClock } from './security.js';

const NV_DRAIN = 1 / 90;      // full battery lasts 90 s of night vision
const NV_RECHARGE = 1 / 150;  // and takes 150 s to refill in colour mode
const NV_MIN_TO_START = 0.12; // can't switch NV back on below 12%

export class Thief {
  /**
   * @param {object} opts
   *   net: Net instance or null for solo practice
   */
  constructor({ net = null } = {}) {
    this.net = net;
    this.canvas = document.getElementById('game');
    this.over = false;
    this.paused = false;       // true while the network link is down
    this.crouchToggle = false;

    // ---- Renderer / scene / camera ----
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: false, powerPreference: 'high-performance' });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x000000);
    this.scene.fog = new THREE.FogExp2(0x000000, 0.045);
    this.camera = new THREE.PerspectiveCamera(78, 1, 0.05, 80);
    this.camera.rotation.order = 'YXZ';
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.02));

    this.world = buildWorld(this.scene, { shadows: true });
    this.fx = new BodycamFX(this.renderer, this.scene, this.camera);
    this.scene.add(this.camera);           // the camera carries the hands
    this.hands = new Hands(this.camera);
    // Dim fill light near the body so the hands are never pure black.
    const fill = new THREE.PointLight(0xfff4e8, 0.18, 1.0, 2);
    fill.position.set(0, 0.05, -0.15);
    this.camera.add(fill);

    // ---- Vision ----
    this.mode = 0;                         // 0 = night vision, 1 = colour
    this.nvBattery = 1;
    this.staticFx = 0;                     // interference burst on switching
    this.turnSpeed = 0;

    // ---- Player state ----
    const s = entranceById.main.spawn;
    this.pos = new THREE.Vector3(s.x, 0, s.z);
    this.yaw = s.yaw; this.pitch = 0;         // target look (from the mouse)
    this.viewYaw = s.yaw; this.viewPitch = 0; // smoothed (lagging) look
    this.lightYaw = s.yaw; this.lightPitch = 0; // flashlight lags even more
    this.roll = 0;
    this.eye = CFG.EYE_STAND;
    this.vel = new THREE.Vector2();
    this.stamina = 1; this.exhausted = false;
    this.panic = 0;
    this.bobPhase = 0; this.bobAmp = 0;
    this.heartPhase = 0; this.pulse = 0;
    this.moving = false; this.sprinting = false; this.crouching = false;
    this.keys = {};
    this.flashOn = true;
    this.held = null;          // loot id in hands
    this.time = 0;

    // Effects driven by traps
    this.gasTime = 0; this.alarmTime = 0; this.coughTimer = 0;
    // Door interaction
    this.grab = null;          // { id, samples: [{t, d}] }
    this.doorSendTimer = 0;
    this.doorDirty = new Set();
    this.rattle = {};          // door id -> remaining rattle time
    this.lastThud = 0; this.lastNoise = {};
    this.sensorCooldown = {};
    this.posTimer = 0;
    this.noiseEvents = [];     // recent noise positions for sound sensors
    this.hintsShown = {};

    this._buildFlashlight();
    this._initExtras();        // hiding, bottles, keycard, lockpick, guard… (thief_extras.js)
    this._initPrep();          // loadout, prep, drone, items, hazards (thief_prep.js)
    this._initRealism();       // footsteps, load, traces, switches, splicing, NPCs (thief_realism.js)
    this._updateInv();
    this._bindInput();
    onSettings(s => this._applySettings(s));
    window.addEventListener('resize', () => this.onResize());

    document.getElementById('hud-thief').classList.remove('hidden');
    this._hint('WASD move · SHIFT sprint · CTRL crouch · F flashlight · N night vision · E interact · G bottle · Q jammer · O settings\nHold LEFT MOUSE on a door and move the mouse to swing it — slowly, or it creaks.', 9000);
    if (!this.net) this._setPhase('loadout');   // solo: no host to start the round

    this._loop = this._loop.bind(this);
    this.last = performance.now();
    requestAnimationFrame(this._loop);
  }

  // ---------------------------------------------------------------------------
  // Flashlight: SpotLight + additive cone mesh + dust motes
  // ---------------------------------------------------------------------------
  _buildFlashlight() {
    const spot = new THREE.SpotLight(0xfff8ee, 70, 25, 0.45, 0.35, 2);
    spot.map = this._flashlightCookie();   // real-torch beam pattern (needs shadows on)
    spot.castShadow = true;
    spot.shadow.mapSize.set(1024, 1024);
    spot.shadow.camera.near = 0.2;
    spot.shadow.camera.far = 25;
    spot.shadow.bias = -0.0015;
    this.scene.add(spot, spot.target);
    this.spot = spot;

    // Infrared illuminator for night vision: wide, soft, invisible to the
    // naked eye (only exists in NV mode, no shadows, doesn't count as a light
    // the cameras would notice).
    this.ir = new THREE.SpotLight(0xffffff, 22, 14, 0.95, 1.0, 2);
    this.ir.castShadow = false;
    this.scene.add(this.ir, this.ir.target);

    // Fake volumetric beam: an open cone, brightest near the lens, fading out.
    const len = 9, radius = Math.tan(0.4) * len;
    const geo = new THREE.ConeGeometry(radius, len, 32, 1, true);
    geo.translate(0, -len / 2, 0); // apex at origin
    geo.rotateX(-Math.PI / 2);     // base now points along +Z
    const mat = new THREE.ShaderMaterial({
      uniforms: { uLen: { value: len } },
      vertexShader: `
        varying float vT; varying vec3 vN; varying vec3 vView;
        uniform float uLen;
        void main(){
          vT = position.z / uLen;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vN = normalize(normalMatrix * normal);
          vView = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying float vT; varying vec3 vN; varying vec3 vView;
        void main(){
          // Softer where we look across the cone surface edge-on.
          float facing = abs(dot(vN, vView));
          float a = (1.0 - vT) * (1.0 - vT) * 0.05 * pow(facing, 1.5);
          gl_FragColor = vec4(vec3(1.0), a);
        }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.cone = new THREE.Mesh(geo, mat);
    this.cone.frustumCulled = false;
    this.scene.add(this.cone);

    // Dust: 150 world-space motes, only drawn while inside the beam.
    const N = 150;
    const dg = new THREE.BufferGeometry();
    this.dustPos = new Float32Array(N * 3);
    this.dustAlpha = new Float32Array(N);
    this.dustLife = new Float32Array(N);
    dg.setAttribute('position', new THREE.BufferAttribute(this.dustPos, 3));
    dg.setAttribute('alpha', new THREE.BufferAttribute(this.dustAlpha, 1));
    const dm = new THREE.ShaderMaterial({
      vertexShader: `
        attribute float alpha; varying float vA;
        void main(){
          vA = alpha;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = 9.0 / -mv.z;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying float vA;
        void main(){
          float d = length(gl_PointCoord - 0.5);
          gl_FragColor = vec4(vec3(1.0), vA * smoothstep(0.5, 0.0, d) * 0.45);
        }`,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.dust = new THREE.Points(dg, dm);
    this.dust.frustumCulled = false;
    this.scene.add(this.dust);
    this.dustInit = false;
  }

  /** Procedural "cookie" texture: what a cheap LED torch beam looks like —
   *  a bright soft hotspot, a dimmer spill, a faint ring and smudges. */
  _flashlightCookie() {
    const S = 256, c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, S, S);
    const R = S / 2;
    const grad = g.createRadialGradient(R, R, 0, R, R, R);
    grad.addColorStop(0.00, 'rgb(255,255,255)');
    grad.addColorStop(0.18, 'rgb(240,240,240)');
    grad.addColorStop(0.32, 'rgb(150,150,150)');  // hotspot edge
    grad.addColorStop(0.50, 'rgb(70,70,70)');     // spill
    grad.addColorStop(0.66, 'rgb(90,90,90)');     // reflector ring
    grad.addColorStop(0.74, 'rgb(45,45,45)');
    grad.addColorStop(0.97, 'rgb(0,0,0)');
    g.fillStyle = grad; g.fillRect(0, 0, S, S);
    // Lens smudges / reflector imperfections
    for (let i = 0; i < 30; i++) {
      const a = Math.random() * Math.PI * 2, r = Math.random() * R * 0.6;
      const x = R + Math.cos(a) * r, y = R + Math.sin(a) * r, rr = 6 + Math.random() * 20;
      const sg = g.createRadialGradient(x, y, 0, x, y, rr);
      sg.addColorStop(0, `rgba(0,0,0,${0.05 + Math.random() * 0.08})`); sg.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = sg; g.fillRect(x - rr, y - rr, rr * 2, rr * 2);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _respawnDust(i, origin, dir) {
    // Random point inside the beam cone.
    const t = 0.6 + Math.random() * 6;
    const r = Math.tan(0.36) * t * Math.sqrt(Math.random());
    const a = Math.random() * Math.PI * 2;
    // Build two perpendicular axes to the beam direction.
    const up = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const u = new THREE.Vector3().crossVectors(dir, up).normalize();
    const v = new THREE.Vector3().crossVectors(dir, u);
    const p = origin.clone().addScaledVector(dir, t).addScaledVector(u, Math.cos(a) * r).addScaledVector(v, Math.sin(a) * r);
    this.dustPos.set([p.x, p.y, p.z], i * 3);
    this.dustLife[i] = 0;
  }

  _updateDust(dt, origin, dir, on) {
    const N = this.dustAlpha.length;
    const cosA = Math.cos(0.4);
    const tmp = new THREE.Vector3();
    for (let i = 0; i < N; i++) {
      if (!this.dustInit) this._respawnDust(i, origin, dir);
      // Slow drift, plus the wake of the Thief walking through it
      const wx = this.dustPos[i * 3] - this.pos.x, wz = this.dustPos[i * 3 + 2] - this.pos.z;
      const wake = Math.max(0, 1 - Math.hypot(wx, wz) / 1.6) * 0.6 * dt;
      this.dustPos[i * 3] += this.vel.x * wake; this.dustPos[i * 3 + 2] += this.vel.y * wake;
      this.dustPos[i * 3] += Math.sin(this.time * 0.3 + i) * 0.03 * dt;
      this.dustPos[i * 3 + 1] += (Math.sin(this.time * 0.2 + i * 1.7) * 0.02 - 0.01) * dt;
      this.dustPos[i * 3 + 2] += Math.cos(this.time * 0.25 + i * 0.7) * 0.03 * dt;
      tmp.set(this.dustPos[i * 3], this.dustPos[i * 3 + 1], this.dustPos[i * 3 + 2]).sub(origin);
      const dist = tmp.length();
      const inside = dist > 0.3 && dist < 7 && tmp.dot(dir) / dist > cosA;
      if (!inside) { this._respawnDust(i, origin, dir); }
      this.dustLife[i] += dt;
      const fadeIn = Math.min(1, this.dustLife[i] / 0.6);
      this.dustAlpha[i] = on ? fadeIn * (1 - dist / 7) : 0;
    }
    this.dustInit = true;
    this.dust.geometry.attributes.position.needsUpdate = true;
    this.dust.geometry.attributes.alpha.needsUpdate = true;
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------
  _bindInput() {
    const lockOverlay = document.getElementById('lock-overlay');
    const lock = () => { if (!this.over && !this.paused && !settingsOpen() && this.phase !== 'loadout') requestLock(this.canvas); };
    this.canvas.addEventListener('click', lock);
    lockOverlay.addEventListener('click', lock);
    document.getElementById('btn-pause-settings').addEventListener('click', e => { e.stopPropagation(); this.openSettings(); });
    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === this.canvas;
      lockOverlay.classList.toggle('hidden', locked || this.over || this.paused || this.phase === 'loadout');
      if (!locked) this.grab = null;
    });

    window.addEventListener('keydown', e => {
      if (this.over || this.paused || settingsOpen() || this.phase === 'loadout') return;
      this.keys[e.code] = true;
      if (this.phase === 'prep') {
        if ((e.code === 'Enter' || e.code === 'NumpadEnter') && !e.repeat) this._prepDone();
        if (e.code === 'KeyO' && !e.repeat) this.openSettings();
        if (['ControlLeft', 'ControlRight', 'Space', 'Tab'].includes(e.code)) e.preventDefault();
        return;
      }
      if ((e.code === 'ControlLeft' || e.code === 'ControlRight') && !e.repeat) this.crouchToggle = !this.crouchToggle;
      if (e.code === 'Space' && this.picking) { e.preventDefault(); this.lockpick.attempt(); return; }
      if (e.code === 'Space' && !e.repeat) this.tryVault();
      if (e.code === 'KeyF' && !e.repeat && !this.hidden) this.toggleFlashlight();
      if (e.code === 'KeyG' && !e.repeat) this.throwBottle();
      if (e.code === 'KeyQ' && !e.repeat) this.useJammer();
      if (e.code === 'KeyE' && !e.repeat) this.interact();
      if (e.code === 'KeyN' && !e.repeat) this.toggleVision();
      if (e.code === 'KeyO' && !e.repeat) this.openSettings();
      if (e.code === 'F9') {
        e.preventDefault();
        this.renderer.shadowMap.enabled = !this.renderer.shadowMap.enabled;
        this.spot.castShadow = this.renderer.shadowMap.enabled;
        toast(`Shadows ${this.renderer.shadowMap.enabled ? 'ON' : 'OFF'}`);
      }
      if (['ControlLeft', 'ControlRight', 'Space', 'Tab'].includes(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', e => { this.keys[e.code] = false; });
    window.addEventListener('blur', () => { this.keys = {}; });

    this.canvas.addEventListener('mousedown', e => {
      if (e.button !== 0 || document.pointerLockElement !== this.canvas || this.phase !== 'live') return;
      if (this.picking) { this.lockpick.attempt(); return; }
      if (this.hidden) return;
      const id = this._doorUnderCrosshair();
      if (id) {
        this.grab = { id, samples: [] };
        if (!this.hintsShown.door) { this.hintsShown.door = true; this._hint('Move the mouse left/right to swing the door. Slow is silent.', 4000); }
      }
    });
    window.addEventListener('mouseup', e => { if (e.button === 0) this._releaseDoor(); });

    document.addEventListener('mousemove', e => {
      if (document.pointerLockElement !== this.canvas || this.over || this.paused) return;
      if (this.grab) { this._dragDoor(e.movementX); return; } // look is frozen while dragging
      const sens = 0.0022 * settings.sensitivity;
      if (this.phase === 'prep' && this.drone.alive) { this.drone.look(e.movementX, e.movementY, sens, settings.invertY); return; }
      if (this.phase !== 'live') return;
      this.yaw -= e.movementX * sens;
      this.pitch = clamp(this.pitch - e.movementY * sens * (settings.invertY ? -1 : 1), -1.35, 1.35);
      if (this.hidden) {   // peeking through the slits: limited look
        const base = Math.atan2(-Math.cos(this.hidden.face), -Math.sin(this.hidden.face));
        let d = this.yaw - base; d = Math.atan2(Math.sin(d), Math.cos(d));
        this.yaw = base + clamp(d, -0.6, 0.6);
        this.pitch = clamp(this.pitch, -0.35, 0.35);
      }
    });
  }

  /** Apply graphics/mouse settings (called at start and whenever they change). */
  _applySettings(s) {
    const q = QUALITY[s.quality];
    this.quality = q;
    const pr = Math.min(window.devicePixelRatio, q.pixelRatio, CFG.MAX_PIXEL_RATIO);
    this.renderer.setPixelRatio(pr);
    this.fx.setPixelRatio(pr);
    this.renderer.shadowMap.enabled = q.shadows;
    this.spot.castShadow = q.shadows;
    if (this.spot.shadow.mapSize.x !== q.shadowSize) {
      this.spot.shadow.mapSize.set(q.shadowSize, q.shadowSize);
      this.spot.shadow.map?.dispose();
      this.spot.shadow.map = null;
    }
    this.dust.geometry.setDrawRange(0, q.dust);
    this.fx.setAO(q.ao, [this.cone]);
    this.camera.fov = s.fov;
    this.onResize();
  }

  /** N: switch between night vision and colour. */
  toggleVision() {
    if (this.mode === 1 && this.nvBattery < NV_MIN_TO_START) {
      this._hint(`NV battery too low (${Math.round(this.nvBattery * 100)}%). Let it recharge.`, 2500);
      audio.click(0.15, 600);
      return;
    }
    this._setMode(this.mode === 0 ? 1 : 0);
  }

  openSettings() {
    this.keys = {};
    if (document.pointerLockElement) document.exitPointerLock();
    openSettings(() => { if (!this.over && !this.paused) requestLock(this.canvas); });
  }

  _setMode(m) {
    if (this.mode === m) return;
    this.mode = m;
    this.staticFx = 1;
    audio.nvSwitch(m === 0);
    if (!this.hintsShown.mode) {
      this.hintsShown.mode = true;
      this._hint(m === 1 ? 'COLOUR: realistic, battery recharges. Your flashlight is your eyes now.'
        : 'NIGHT VISION: see in the dark without the flashlight. Drains the battery.', 4000);
    }
  }

  _hint(text, ms = 4000) {
    const el = document.getElementById('hint');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(this._hintTimer);
    this._hintTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  toggleFlashlight() {
    if (this.held && layout.loot.find(l => l.id === this.held).heavy) {
      this._hint('Both hands are full — no flashlight while carrying the gold.', 2500);
      return;
    }
    this.flashOn = !this.flashOn;
    audio.click(0.2, 1800);
  }

  // ---------------------------------------------------------------------------
  // Doors
  // ---------------------------------------------------------------------------
  _doorUnderCrosshair() {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(0, 0), this.camera);
    ray.far = CFG.DOOR_REACH;
    const hit = ray.intersectObjects(this.world.doorMeshes, false)[0];
    return hit ? hit.object.userData.doorId : null;
  }

  /** Which way must the door angle change for the free edge to follow the mouse? */
  _dragSign(door) {
    const d = door.def, h = doorHinge(d);
    const edge = (deg) => {
      const dir = doorDir(d, deg);
      return new THREE.Vector3(h.x + dir.x * DOOR_W * 0.9, 1.1, h.z + dir.z * DOOR_W * 0.9).project(this.camera);
    };
    const a = edge(door.angle), b = edge(Math.min(door.angle + 3, CFG.DOOR_MAX_ANGLE + 3));
    // Points behind the camera project mirrored; only trust them in front.
    const ds = (b.x - a.x) * (a.z < 1 && b.z < 1 ? 1 : -1);
    return Math.abs(ds) < 1e-5 ? 1 : Math.sign(ds);
  }

  _dragDoor(dx) {
    const door = this.world.doors[this.grab.id];
    if (!door) return;
    // Must still be close and still be pointing at the door.
    const dist = Math.hypot(this.pos.x - door.collider.cx, this.pos.z - door.collider.cz);
    if (dist > CFG.DOOR_REACH + 0.8) { this._releaseDoor(); return; }
    // Keycard reader: first use with the card turns it green (and tells the Overseer)
    if (door.keycard && !door.locked && this.hasKey && !this.keyUsed[door.def.id]) {
      this.keyUsed[door.def.id] = true;
      this.world.setReaderOpen(door.def.id);
      audio.beep(true, { x: door.def.x, y: 1.3, z: door.def.z });
      this._send({ t: MSG.KEYCARD, id: door.def.id });
      this._hint('ACCESS GRANTED.', 1500);
    }
    if (door.keycard && !this.hasKey && !door.locked) {
      if (Math.abs(dx) > 2 && this.time - this.lastThud > 0.9) {
        this.lastThud = this.time; this.rattle[door.def.id] = 0.2;
        audio.beep(false, { x: door.def.x, y: 1.3, z: door.def.z });
        this._hint('KEYCARD REQUIRED — the reader is red.', 2000);
      }
      return;
    }
    if (door.locked) {
      if (Math.abs(dx) > 2) {
        this.rattle[door.def.id] = 0.25;
        if (this.time - this.lastThud > 0.7) {
          this.lastThud = this.time; audio.rattle({ x: door.collider.cx, y: 1.1, z: door.collider.cz });
          this._noise(door.collider.cx, door.collider.cz, 'rattle:' + door.def.id, 4);
          if (!this.hintsShown.locked) { this.hintsShown.locked = true; this._hint('LOCKED. Press E to pick it (takes a few seconds).', 3000); }
        }
      }
      return;
    }
    const sign = this._dragSign(door);
    const before = door.angle;
    this.world.setDoorAngle(door.def.id, door.angle + dx * CFG.DOOR_DRAG_SENS * sign);
    // If the door swings into the player, it nudges them aside. If they are
    // pinned against a wall (can't move out of the way), undo the door move.
    const p = { x: this.pos.x, z: this.pos.z };
    resolveCircle(p, CFG.PLAYER_RADIUS, [door.collider]);
    resolveCircle(p, CFG.PLAYER_RADIUS, this.world.colliders.filter(c => c !== door.collider));
    const check = { x: p.x, z: p.z };
    resolveCircle(check, CFG.PLAYER_RADIUS - 0.05, [door.collider]);
    if (Math.hypot(check.x - p.x, check.z - p.z) > 0.001) this.world.setDoorAngle(door.def.id, before);
    else { this.pos.x = p.x; this.pos.z = p.z; }
    const delta = Math.abs(door.angle - before);
    if (delta > 0) this.doorDirty.add(door.def.id);
    this.grab.samples.push({ t: this.time, d: delta });
  }

  _releaseDoor() {
    if (!this.grab) return;
    this.doorDirty.add(this.grab.id);
    this.grab = null;
    audio.creakUpdate(0, 0, CFG.CREAK_SPEED);
  }

  /** Angular speed (deg/s) over the last 0.12 s of drag samples. */
  _doorSpeed() {
    if (!this.grab) return 0;
    const win = 0.12;
    this.grab.samples = this.grab.samples.filter(s => this.time - s.t < win);
    return this.grab.samples.reduce((a, s) => a + s.d, 0) / win;
  }

  _updateDoors(dt) {
    // Creak while dragging fast
    if (this.grab) {
      const door = this.world.doors[this.grab.id];
      const speed = this._doorSpeed();
      audio.creakUpdate(speed, door.angle, CFG.CREAK_SPEED, doorHinge(door.def));
      if (speed > CFG.CREAK_SPEED) {
        this._noise(door.collider.cx, door.collider.cz, 'creak:' + door.def.id, 1.5);
        if (!this.hintsShown.creak) { this.hintsShown.creak = true; this._hint('CREAK! Fast doors are heard by the Overseer.', 3000); }
      }
    }
    // Locked doors swing shut (unless the player is standing in the doorway)
    for (const id in this.world.doors) {
      const door = this.world.doors[id];
      let rattle = 0;
      if (this.rattle[id] > 0) { this.rattle[id] -= dt; rattle = Math.sin(this.time * 90) * 1.2; }
      if (door.locked && door.angle > 0) {
        const G = this.guardView;
        const inWay = Math.hypot(this.pos.x - door.def.x, this.pos.z - door.def.z) < 1.0 ||
          (G && Math.hypot(G.x - door.def.x, G.z - door.def.z) < 1.4);
        if (!inWay) {
          this.world.setDoorAngle(id, door.angle - 160 * dt);
          this.doorDirty.add(id);
          if (door.angle === 0) audio.thud(0.5, 60, { x: door.def.x, y: 1.2, z: door.def.z });
        }
      } else if (rattle !== 0 || this.rattle[id] !== undefined) {
        this.world.setDoorAngle(id, door.angle, rattle);
        if (this.rattle[id] <= 0) delete this.rattle[id];
      }
    }
    // Network: door angles at most 10x/sec
    this.doorSendTimer -= dt;
    if (this.doorSendTimer <= 0 && this.doorDirty.size) {
      this.doorSendTimer = 1 / CFG.DOOR_RATE;
      for (const id of this.doorDirty) this._send({ t: MSG.DOOR, id, angle: Math.round(this.world.doors[id].angle * 10) / 10 });
      this.doorDirty.clear();
    }
  }

  // ---------------------------------------------------------------------------
  // Noise & sensors
  // ---------------------------------------------------------------------------
  /** Something loud happened at (x,z): tell the Overseer (rate-limited per key). */
  _noise(x, z, key, cooldown = 1.5, broadcast = true, r = 8) {
    if ((this.lastNoise[key] || -99) + cooldown > this.time) return;
    this.lastNoise[key] = this.time;
    // broadcast=false: only nearby SOUND sensors can pick it up. r = how far it carries (m): the host's guards and decibel meters use it.
    if (broadcast) { this._send({ t: MSG.SENSOR, id: key, kind: 'noise', x: +x.toFixed(2), z: +z.toFixed(2), r: +r.toFixed(1) }); this.stats.noise++; }
    this.noiseEvents.push({ x, z, t: this.time, key, r });
  }

  _updateSensors() {
    this.noiseEvents = this.noiseEvents.filter(n => this.time - n.t < 0.5);
    for (const s of this._liveSensors()) {
      if ((this.sensorCooldown[s.id] || 0) > this.time) continue;
      const d = Math.hypot(this.pos.x - s.x, this.pos.z - s.z);
      let trip = false;
      if (s.kind === 'motion') {
        // A PIR sensor sees heat moving ACROSS its zones far better than
        // straight towards it: walking directly at one barely registers.
        if (!this.hidden && d < s.r && this.moving) {
          const rx = (this.pos.x - s.x) / Math.max(d, 0.01), rz = (this.pos.z - s.z) / Math.max(d, 0.01);
          const radial = Math.abs(this.vel.x * rx + this.vel.y * rz), across = Math.abs(this.vel.x * rz - this.vel.y * rx);
          trip = d < 0.7 || across + 0.2 * radial > (this.crouching ? 1.0 : 0.6);
        }
      } else {
        // Acoustic glass-break detector: how far each noise carries (r) is set where it is made.
        trip = this.noiseEvents.some(n => Math.hypot(n.x - s.x, n.z - s.z) < s.r + (n.r ?? 8) * 0.6);
      }
      if (trip) {
        this.sensorCooldown[s.id] = this.time + 3;
        this._send({ t: MSG.SENSOR, id: s.id });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Loot
  // ---------------------------------------------------------------------------
  interact() {
    if (this.phase !== 'live') return;
    if (this._interactExtra()) return;       // hide / pick / keycard
    if (this._interactRealism()) return;     // switches, breakers, junction boxes
    if (this.held) { this._drop(); return; }
    const fwd = new THREE.Vector3();
    this.camera.getWorldDirection(fwd);
    const eye = this.camera.position;
    let best = null, bestScore = 0.75;
    for (const id in this.world.loot) {
      const L = this.world.loot[id];
      if (L.state === 'stolen' || L.state === 'held' || !L.mesh.parent) continue;
      const to = L.mesh.position.clone().sub(eye);
      const dist = to.length();
      if (dist > 2.3) continue;
      const score = to.normalize().dot(fwd);
      if (score > bestScore) { best = L; bestScore = score; }
    }
    if (!best) return;
    this.events.push({ t: this.time, type: 'loot', x: this.pos.x, z: this.pos.z });
    this.held = best.def.id;
    best.state = 'held';
    // Put it in the visible hands.
    this.hands.hold(best.mesh, best.def.heavy);
    if (best.def.heavy) {
      this.flashOn = false;
      this._hint('Heavy! Two hands: no flashlight, no sprinting, won’t fit through the roof duct. E to drop (loud!).\nThe vault has a silent alarm. MOVE.', 5000);
    } else {
      this._hint('Got the documents. Get back to the EXIT zone. E to drop.', 4000);
    }
    audio.click(0.25, 1200);
    this._send({ t: MSG.LOOT, id: best.def.id, state: 'held' });
  }

  _drop() {
    const L = this.world.loot[this.held];
    L.mesh.removeFromParent();
    L.mesh.castShadow = true;
    L.mesh.scale.setScalar(1);
    this.scene.add(L.mesh);
    const fwd = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    L.mesh.position.set(this.pos.x + fwd.x * 0.6, L.def.heavy ? 0.07 : 0.02, this.pos.z + fwd.z * 0.6);
    L.mesh.rotation.set(0, Math.random() * 3, 0);
    L.state = 'dropped';
    if (L.def.heavy) {
      audio.thud(0.9, 80, { x: L.mesh.position.x, y: 0.1, z: L.mesh.position.z });
      this._noise(this.pos.x, this.pos.z, 'drop', 0.5);
      this.panic = Math.min(1, this.panic + 0.1);
    } else audio.click(0.15, 900);
    this._send({ t: MSG.LOOT, id: L.def.id, state: 'dropped' });
    this.held = null;
  }

  get heavy() { return this.held && this.world.loot[this.held].def.heavy; }

  // ---------------------------------------------------------------------------
  // Network messages from the Overseer
  // ---------------------------------------------------------------------------
  _send(msg) { if (this.net) this.net.send(msg); }

  handleMessage(m) {
    if (m.t === MSG.RESTART) { this.round = m.round; this.reset(); this.phase = null; this._applySetup(m); return; }
    if (m.t === MSG.NEXT) { this.onNext?.(m); return; }
    if (this._handleExtra(m)) return;
    if (m.t === MSG.WELCOME) {
      // Missed a NEW ROUND while offline? Catch up first.
      if (this.round !== undefined && m.round !== undefined && m.round !== this.round) this.reset();
      this.round = m.round;
      // Sent on (re)connect: adopt the Overseer's lights/locks, then tell it
      // our side of the state (doors and loot) so both screens agree.
      for (const id in (m.lights || {})) this.world.setLight(id, m.lights[id]);
      for (const id in (m.locks || {})) this.world.setDoorLocked(id, m.locks[id]);
      for (const id in this.world.doors) this.doorDirty.add(id);
      for (const id in this.world.loot) {
        const st = this.world.loot[id].state;
        if (st !== 'home') this._send({ t: MSG.LOOT, id, state: st });
      }
      this._applySetup(m);
      if (m.over && m.end && !this.over) this._roundEnd(m.end);
      return;
    }
    if (this.over) return;
    switch (m.t) {
      case MSG.LIGHT: {
        const wasOn = this.world.lights[m.id]?.on;
        this.world.setLight(m.id, !!m.on);
        const L = layout.lights.find(l => l.id === m.id);
        if (L && wasOn !== !!m.on) audio.clunk({ x: L.x, y: 2.8, z: L.z }, !!m.on);
        if (wasOn && !m.on) {
          const myRoom = roomAt(this.pos.x, this.pos.z);
          if (myRoom && myRoom.id === L.room) this.panic = Math.min(1, this.panic + 0.2);   // lights die around you
          else if (this._nearRoomOf(m.id)) this.panic = Math.min(1, this.panic + 0.1);
        }
        if (!wasOn && m.on && this.mode === 0 && roomAt(this.pos.x, this.pos.z)?.id === L?.room) {
          this.staticFx = 1; this.kick += 0.02;     // night vision blooms out
          this._hint('Lights on — your night vision whites out. N for colour.', 2000);
        }
        break;
      }
      case MSG.LOCK: {
        const door = this.world.doors[m.id];
        if (!door) break;
        this.world.setDoorLocked(m.id, !!m.locked);
        this.world.setDoorReinforced(m.id, !!(m.locked && m.reinforced));
        if (this.phase !== 'live') break;
        if (m.locked && this._shoveFromDoorway(door)) break;
        if (m.locked) {
          const dx = door.def.x - this.pos.x, dz = door.def.z - this.pos.z, dist = Math.hypot(dx, dz);
          audio.thud(0.6, 110, { x: door.def.x, y: 1.1, z: door.def.z }); // deadbolt shoots home
          // Locked behind you = panic.
          const fwd = { x: -Math.sin(this.yaw), z: -Math.cos(this.yaw) };
          if (dist < 8 && (dx * fwd.x + dz * fwd.z) / (dist || 1) < 0.2) this.panic = Math.min(1, this.panic + 0.3);
        }
        break;
      }
      case MSG.TRAP:
        if (m.id === 'alarm') {
          this.alarmTime = 5; this.world.alarm.active = 5;
          const al = layout.alarms.reduce((a, b) => Math.hypot(a.x - this.pos.x, a.z - this.pos.z) < Math.hypot(b.x - this.pos.x, b.z - this.pos.z) ? a : b);
          audio.alarm(5, { x: al.x, y: 2.8, z: al.z }); this.panic = Math.min(1, this.panic + 0.3);
          setTimeout(() => audio.tinnitus(6), 400);   // ringing ears + muffled hearing
          this.kick += 0.03;
        } else if (m.id === 'lockdown') {
          audio.slam({ x: this.pos.x + 3, y: 1.5, z: this.pos.z }); this.panic = Math.min(1, this.panic + 0.3);
          this._hint(m.sector ? `LOCKDOWN — the ${m.sector.toUpperCase()} WING maglocks just slammed.` : 'LOCKDOWN — every door is sealed.', 3000);
        }
        break;
      case MSG.CAUGHT:
        this._end(false);
        break;
    }
  }

  _nearRoomOf(lightId) {
    const l = layout.lights.find(x => x.id === lightId);
    return l && Math.hypot(this.pos.x - l.x, this.pos.z - l.z) < 12;
  }

  /** Extraction (the host confirms the win with an END message). */
  _end(won) {
    if (this.over) return;
    audio.creakUpdate(0, 0, CFG.CREAK_SPEED);
    this._releaseDoor();
    if (!this.net) { this._soloEnd(won, won ? 'You got out with the loot.' : 'Caught.'); return; }
    this.over = true;
    this._hint('EXTRACTING…', 3000);
  }

  /**
   * A door locks while we stand in it: the slamming door shoves us out of
   * the doorway (to whichever side we were on) and hurts.
   */
  _shoveFromDoorway(door) {
    const d = door.def;
    const nx = d.axis === 'x' ? 0 : 1, nz = d.axis === 'x' ? 1 : 0;   // door-plane normal
    const along = d.axis === 'x' ? this.pos.x - d.x : this.pos.z - d.z;
    const across = (this.pos.x - d.x) * nx + (this.pos.z - d.z) * nz;
    if (Math.abs(along) > 0.95 || Math.abs(across) > 0.6) return false;
    const side = across >= 0 ? 1 : -1;
    this.pos.x = d.x * nx + (d.axis === 'x' ? this.pos.x : 0) + nx * side * 0.85;
    this.pos.z = d.z * nz + (d.axis === 'z' ? this.pos.z : 0) + nz * side * 0.85;
    if (d.axis === 'x') this.pos.x = clamp(this.pos.x, d.x - 0.6, d.x + 0.6);
    else this.pos.z = clamp(this.pos.z, d.z - 0.6, d.z + 0.6);
    const p = { x: this.pos.x, z: this.pos.z };
    resolveCircle(p, CFG.PLAYER_RADIUS, this.world.colliders.filter(c => c !== door.collider));
    this.pos.x = p.x; this.pos.z = p.z;
    this.world.setDoorAngle(d.id, 0);
    this.doorDirty.add(d.id);
    this._releaseDoor();
    this.vel.set(nx * side * 3, nz * side * 3);
    this.kick += 0.05;
    this.staticFx = Math.max(this.staticFx, 0.4);
    this.panic = Math.min(1, this.panic + 0.25);
    audio.thud(1.0, 55, { x: d.x, y: 1.2, z: d.z });
    this._hint('THE DOOR SLAMS INTO YOU', 1500);
    return true;
  }

  /** Link dropped: freeze the Thief until we reconnect. */
  onDisconnect() {
    this.paused = true;
    this._releaseDoor();
    this.keys = {};
    if (document.pointerLockElement) document.exitPointerLock();
  }

  onReconnect() {
    this.paused = false;
    this.last = performance.now();
    document.getElementById('lock-overlay').classList.toggle('hidden', document.pointerLockElement === this.canvas || this.over);
  }

  /** New round in the same room (Overseer pressed NEW ROUND). */
  reset() {
    this._resetExtras();
    this._initPrep();
    this._initRealism();
    this.world.setBlackout(false);
    hideRoundEnd();
    const s = entranceById.main.spawn;
    this.pos.set(s.x, 0, s.z);
    this.yaw = this.viewYaw = this.lightYaw = s.yaw;
    this.pitch = this.viewPitch = this.lightPitch = 0;
    this.vel.set(0, 0);
    this.stamina = 1; this.exhausted = false; this.panic = 0;
    this.gasTime = 0; this.alarmTime = 0; this.world.alarm.active = 0;
    this.grab = null; this.rattle = {}; this.doorDirty.clear();
    this.sensorCooldown = {}; this.noiseEvents = []; this.lastNoise = {};
    for (const id in this.world.doors) { this.world.setDoorLocked(id, false); this.world.setDoorReinforced(id, false); this.world.setDoorAngle(id, 0); }
    for (const id in this.world.lights) this.world.setLight(id, true);
    // Loot + keycard: a fresh random setup (the host's RESTART overrides it)
    this.world.setRound(rollRoundSetup());
    this.held = null; this.flashOn = true; this.crouchToggle = false;
    this.mode = 0; this.nvBattery = 1; this.staticFx = 1;
    this.over = false; this.paused = false;
    this.last = performance.now();
    document.getElementById('endscreen').classList.add('hidden');
    document.getElementById('lock-overlay').classList.toggle('hidden', document.pointerLockElement === this.canvas);
    this._hint('NEW ROUND. Same building. They know you now.', 4000);
    this._updateInv();
    if (!this.net) this._setPhase('loadout');
  }

  // ---------------------------------------------------------------------------
  // Per-frame update
  // ---------------------------------------------------------------------------
  onResize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.fx.setSize(w, h);
  }

  _loop(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.time += dt;
    if (!this.over && !this.paused) this._update(dt);
    this.world.update(dt, this.time);
    this._render(dt);
    requestAnimationFrame(this._loop);
  }

  _update(dt) {
    if (this.phase !== 'live') { this._updatePrep(dt); return; }
    const k = this.keys;
    const locked = document.pointerLockElement === this.canvas;

    // ---- Movement input ----
    let ix = 0, iz = 0;
    if (locked && !this.grab && !this.hidden && !this.picking && !this.vaulting && !this.splicing) {
      if (k.KeyW) iz -= 1; if (k.KeyS) iz += 1;
      if (k.KeyA) ix -= 1; if (k.KeyD) ix += 1;
    }
    const wantMove = ix !== 0 || iz !== 0;
    // The roof duct is crawl-only
    const crawl = !!crawlAt(this.pos.x, this.pos.z, 0.35);
    if (crawl && !this.hintsShown.crawl) { this.hintsShown.crawl = true; this._hint('ROOF DUCT — crawling. Silent, slow, and no room for the gold.', 3500); }
    this.crouching = !this.hidden && (crawl || this.crouchToggle || !!k.KeyC);
    this.careful = !this.crouching && !!k.KeyX;      // hold X: slow, deliberate steps
    const canSprint = !this.heavy && !this.exhausted && !this.crouching;
    if (k.ShiftLeft || k.ShiftRight) this.crouchToggle = false; // sprinting stands you up
    this.sprinting = wantMove && canSprint && !this.careful && !!(k.ShiftLeft || k.ShiftRight) && iz < 0;

    let speed = this.crouching ? CFG.CROUCH_SPEED : this.sprinting ? CFG.SPRINT_SPEED : this.careful ? CFG.CAREFUL_SPEED : CFG.WALK_SPEED;
    speed *= this.speedMult;              // load: kit + loot (realism.js)
    if (this.gasTime > 0) speed *= 0.75;

    // Rotate input by yaw into world space
    const len = Math.hypot(ix, iz) || 1;
    ix /= len; iz /= len;
    const sin = Math.sin(this.yaw), cos = Math.cos(this.yaw);
    const tx = (ix * cos + iz * sin) * speed;
    const tz = (-ix * sin + iz * cos) * speed;
    const acc = damp(wantMove ? 10 : 12, dt);
    this.vel.x = lerp(this.vel.x, tx, acc);
    this.vel.y = lerp(this.vel.y, tz, acc);

    this.world.goldGate.disabled = !this.heavy;    // the gold bar doesn't fit into the duct
    if (this.hidden || this.vaulting) this.vel.set(0, 0);
    else {
      const p = { x: this.pos.x + this.vel.x * dt, z: this.pos.z + this.vel.y * dt };
      resolveCircle(p, CFG.PLAYER_RADIUS, this.world.colliders);
      this.pos.x = p.x; this.pos.z = p.z;
    }
    const hSpeed = this.vel.length();
    this.moving = hSpeed > 0.3;

    // ---- Stamina ----
    if (this.sprinting && this.moving) {
      this.stamina -= CFG.STAMINA_DRAIN * this.staminaMult * dt;
      if (this.stamina <= 0) { this.stamina = 0; this.exhausted = true; }
    } else {
      this.stamina = Math.min(1, this.stamina + CFG.STAMINA_REGEN * dt);
      if (this.stamina > 0.3) this.exhausted = false;
    }

    // ---- Night-vision battery ----
    if (this.mode === 0) {
      this.nvBattery = Math.max(0, this.nvBattery - NV_DRAIN * dt);
      if (this.nvBattery <= 0 && this.spareBatt) {
        this.spareBatt = false; this.nvBattery = 1; this.staticFx = 1;
        audio.click(0.3, 900);
        this._hint('SPARE BATTERY IN — night vision back to 100%.', 3000);
        this._updateInv();
      } else if (this.nvBattery <= 0) {
        this._setMode(1);
        this._hint('NV BATTERY DEAD — switched to colour. It recharges while NV is off.', 4000);
        this.panic = Math.min(1, this.panic + 0.15);
      }
    } else {
      this.nvBattery = Math.min(1, this.nvBattery + NV_RECHARGE * dt);
    }
    // Room acoustics follow the Thief
    const here = roomAt(this.pos.x, this.pos.z);
    if (here && here.reverb) audio.setRoom(here.reverb);

    // ---- Panic (= health). Sources push it up; calm and darkness bring it down.
    let rise = 0;
    if (this.exhausted) rise += 0.08;
    if (this.inCamView) rise += this.panic < 0.85 ? 0.1 : 0;   // cameras alone can't kill you
    if (this.gasTime > 0) rise += 0.3;
    if (this._trappedFeeling()) rise += 0.08;
    if (this.alarmTime > 0) rise += 0.05;
    rise += this._guardFear();
    let decay = this.hidden ? CFG.PANIC_HIDE_DECAY : this._isCalm() ? CFG.PANIC_CALM_DECAY : CFG.PANIC_DECAY;
    decay *= TUNE.panicDecay;               // tuning knob (?tune=1)
    decay *= 1 - 0.5 * this.panic;          // adrenaline: high panic fades slower
    if (rise > 0) decay *= 0.3;             // can't calm down while something is scaring you
    this.panic = clamp(this.panic + (rise - decay) * dt, 0, 1);

    // ---- Eye height, head-bob, footsteps ----
    if (!this.vaulting) this.eye = lerp(this.eye, this.crouching ? CFG.EYE_CROUCH : CFG.EYE_STAND, damp(10, dt));
    const bobFreq = this.sprinting ? 2.8 : this.crouching ? 1.4 : 2.0;   // steps per second
    const targetAmp = this.moving ? (this.sprinting ? 0.05 : this.crouching ? 0.015 : 0.03) : 0;
    this.bobAmp = lerp(this.bobAmp, targetAmp, damp(8, dt));
    if (this.moving) {
      const prev = this.bobPhase;
      this.bobPhase += dt * bobFreq;
      if (Math.floor(prev) !== Math.floor(this.bobPhase)) {
        audio.footstep({ sprint: this.sprinting, crouch: this.crouching, surface: here?.floor || 'concrete', vol: (this.has('shoes') ? 0.45 : 1) * (1 + this.kg * 0.03) });
        this._footstep(here);                 // loudness by floor/speed/shoes/load, mud + dust traces
        this._hazardStep();
      }
    }

    // ---- Heartbeat (drives the post-FX pulse and a thump) ----
    const bpm = 60 + this.panic * 90;
    const prevH = this.heartPhase;
    this.heartPhase += dt * bpm / 60;
    if (Math.floor(prevH) !== Math.floor(this.heartPhase)) {
      audio.heartbeat(Math.max(0, this.panic - 0.25) * 0.5);
      if (this.panic > 0.4) this.kick += 0.012 * this.panic;   // heartbeat jolts the bodycam
    }
    const hp = this.heartPhase % 1;
    this.pulse = Math.exp(-hp * 10) + 0.6 * Math.exp(-Math.max(0, hp - 0.16) * 12) * (hp > 0.16 ? 1 : 0);

    // ---- Traps on the Thief side ----
    if (this.gasTime > 0) {
      this.gasTime -= dt;
      this.coughTimer -= dt;
      if (this.coughTimer <= 0) { audio.cough(); this.coughTimer = 1.4 + Math.random() * 1.5; }
    }
    if (this.alarmTime > 0) this.alarmTime -= dt;

    // ---- Audio that follows state ----
    audio.breathUpdate(dt, this.panic, Math.min(1, (this.sprinting ? 1 - this.stamina * 0.5 : 0) + this.effort));
    audio.setMicPanic(this.panic);

    this._updateDoors(dt);
    this._updateHazards();
    this._updateSensors();
    this._updateExtras(dt);
    this._updateRealism(dt);
    if (this.over) return;

    // ---- Win check: inside an open entrance's exit zone with loot ----
    const exit = this.held && exitAt(this.pos.x, this.pos.z, this.world.openEntrances);
    if (exit && !(exit.noGold && this.heavy)) {
      this.extractItem = this.held;
      this._send({ t: MSG.LOOT, id: this.held, state: 'stolen' });
      this._send({ t: MSG.EXTRACT, item: this.held, exit: exit.id });
      this._end(true);
    }

    // ---- Send position 15x/sec ----
    this.posTimer -= dt;
    if (this.posTimer <= 0) {
      this.posTimer = 1 / CFG.POS_RATE;
      this._send({
        t: MSG.POS,
        x: +this.pos.x.toFixed(2), y: +this.eye.toFixed(2), z: +this.pos.z.toFixed(2),
        yaw: +this.yaw.toFixed(3), moving: this.moving, sprinting: this.sprinting,
        panic: +this.panic.toFixed(2), fl: this.flashOn && !this.heavy,
        h: this.hidden ? this.hidden.id : 0, ir: this.mode === 0 ? 1 : 0, cw: this.careful && this.moving ? 1 : 0,
        nr: +this.lastStepR.toFixed(1), ex: +this.effort.toFixed(2), kg: +this.kg.toFixed(1),
      });
    }

    // ---- HUD: stamina bar only when not full ----
    const bar = document.getElementById('stamina');
    bar.classList.toggle('hidden', this.stamina >= 0.999);
    bar.firstElementChild.style.width = (this.stamina * 100).toFixed(1) + '%';
    bar.classList.toggle('empty', this.exhausted);
  }

  _hudBatt(low) {
    const pct = Math.round(this.nvBattery * 100);
    const key = `${this.mode}|${pct}|${low}`;
    if (key === this._battKey) return;
    this._battKey = key;
    document.getElementById('hud-mode').textContent = this.mode === 0 ? 'NV  IR ON' : 'COLOUR';
    const bars = document.querySelectorAll('#hud-batt .batt i');
    bars.forEach((b, i) => b.classList.toggle('off', this.nvBattery <= i / bars.length + 0.02));
    document.getElementById('hud-batt-pct').textContent = `NV ${pct}%${this.mode === 1 && pct < 100 ? ' ▲' : ''}`;
    document.getElementById('hud-batt').classList.toggle('low', low);
  }

  /** Is the Thief currently visible to any security camera (cone + line of sight)? */
  /**
   * Can a security camera see me right now? Same rules the Overseer uses:
   * in the (rotating) cone, line of sight, and visible — lit room, my
   * flashlight, or a night-vision camera (close range in the dark, or any
   * range while my infrared lamp is on). Hidden = never. Solo: no cameras.
   */
  _inCameraView() {
    if (this.hidden || !this.net || this.blackout) return false;
    const angles = this._doorAngles();
    const room = roomAt(this.pos.x, this.pos.z);
    const lit = room && layout.lights.some(l => l.room === room.id && this.world.lights[l.id].on);
    const low = this.eye < 1.3;
    const fl = this.flashOn && !this.heavy;
    for (const c of layout.cameras) {
      if (!this.camOn[c.id] || this._camJammed(c.id)) continue;
      const dx = this.pos.x - c.x, dz = this.pos.z - c.z, d = Math.hypot(dx, dz);
      if (d > c.range || d < (this.crouching ? 2.0 : 1.5)) continue;   // blind spot under the lens
      let diff = Math.atan2(dz, dx) - this.camYaw[c.id];
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      if (Math.abs(diff) > THREE.MathUtils.degToRad(c.fov / 2)) continue;
      if (losBlocked(c.x, c.z, this.pos.x, this.pos.z, angles, low)) continue;
      if (lit || fl || (c.nv && (d < (c.nvRange || 6) || this.mode === 0))) return true;
    }
    return false;
  }

  /** Every door of the current room locked? (feeds panic) */
  _trappedFeeling() {
    const room = roomAt(this.pos.x, this.pos.z);
    if (!room) return false;
    const doors = exitDoorsOf(room.id);
    return doors.length > 0 && doors.every(d => this.world.doors[d.id].locked);
  }

  _render(dt) {
    const caughtFade = this.caughtSeq ? this._caughtCamera(dt) : 0;
    // ---- Camera: smoothed look (trails the mouse), roll from turning, bob ----
    const prevViewYaw = this.viewYaw;
    this.viewYaw = lerp(this.viewYaw, this.yaw, damp(16, dt));
    this.viewPitch = lerp(this.viewPitch, this.pitch, damp(16, dt));
    const turnRate = (this.viewYaw - prevViewYaw) / Math.max(dt, 1e-4);
    this.roll = lerp(this.roll, clamp(turnRate * 0.025, -0.12, 0.12), damp(6, dt));
    const bobY = Math.sin(this.bobPhase * Math.PI * 2) * this.bobAmp;
    const bobX = Math.cos(this.bobPhase * Math.PI) * this.bobAmp * 0.6;
    const idle = Math.sin(this.time * 0.7) * 0.004;
    this.camera.position.set(this.pos.x, this.eye + bobY, this.pos.z);
    // sideways bob along the camera's right vector
    this.camera.position.x += Math.cos(this.viewYaw) * bobX;
    this.camera.position.z -= Math.sin(this.viewYaw) * bobX;
    if (this.hidden) {   // peering out of a locker / from under the desk
      const h = this.hidden, off = h.type === 'desk' ? 0.35 : 0.08;
      this.camera.position.set(h.x + Math.cos(h.face) * off, h.type === 'desk' ? 0.42 : 1.52, h.z + Math.sin(h.face) * off);
    }
    // Heartbeat / impact shake: a decaying jolt
    this.kick *= Math.exp(-dt * 9);
    const shake = this.kick * Math.sin(this.time * 47);
    this.camera.rotation.set(this.viewPitch + idle + shake, this.viewYaw + shake * 0.4, this.roll + bobX * 0.3 + shake * 0.6);
    this.camera.updateMatrixWorld();
    const droneView = this.phase === 'prep' && this.drone.alive;
    if (droneView) this._droneCamera();

    // How fast the view is turning (drives motion blur)
    this.turnSpeed = lerp(this.turnSpeed, Math.min(1, Math.abs(turnRate) / 6), damp(10, dt));

    // ---- Flashlight: lags behind the camera a little more ----
    this.lightYaw = lerp(this.lightYaw, this.viewYaw, damp(9, dt));
    this.lightPitch = lerp(this.lightPitch, this.viewPitch, damp(9, dt));
    const dir = new THREE.Vector3(
      -Math.sin(this.lightYaw) * Math.cos(this.lightPitch),
      Math.sin(this.lightPitch),
      -Math.cos(this.lightYaw) * Math.cos(this.lightPitch));
    const on = this.flashOn && !this.heavy && !droneView && this.phase === 'live';

    // ---- Hands: pose, sway (same lag as the beam), bob ----
    this.hands.update({
      dt, time: this.time, bobPhase: this.bobPhase, bobAmp: this.bobAmp,
      lagYaw: this.lightYaw - this.viewYaw, lagPitch: this.lightPitch - this.viewPitch,
      flashOn: on, heavy: !!this.heavy, docs: this.held === 'docs', reaching: !!this.grab,
      sprint: this.sprinting && this.moving, crouch: this.crouching,
      visible: !this.hidden && !droneView,
    });
    this.camera.updateMatrixWorld(true);
    // The beam comes out of the flashlight lens in the right hand.
    const origin = this.hands.lensWorld(new THREE.Vector3());

    // Infrared illuminator (NV only) sits on the bodycam itself.
    this.ir.visible = this.mode === 0;
    const camFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    this.ir.position.copy(this.camera.position);
    this.ir.target.position.copy(this.camera.position).add(camFwd);
    this.ir.target.updateMatrixWorld();

    // ---- Ears follow the head (HRTF positional audio) ----
    const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
    audio.setListener(this.camera.position, camFwd, camUp);
    // Tiny flicker on a cheap flashlight; worse when panicked.
    const flick = Math.random() < 0.01 + this.panic * 0.03 ? 0.6 : 1;
    this.spot.visible = on;
    this.spot.intensity = 70 * flick;
    this.spot.position.copy(origin);
    this.spot.target.position.copy(origin).addScaledVector(dir, 5);
    this.spot.target.updateMatrixWorld();
    this.cone.visible = on;
    this.cone.position.copy(origin);
    this.cone.lookAt(this.spot.target.position);
    this._updateDust(dt, origin, dir, on);

    // ---- HUD clock ----
    this._hudTimer = (this._hudTimer || 0) - dt;
    if (this._hudTimer <= 0) {
      this._hudTimer = 0.25;
      // Bodycam timestamp: tonight's date and the in-game night clock (01:30 → 05:00).
      const t = new Date();
      const pad = n => String(n).padStart(2, '0');
      document.getElementById('hud-time').textContent =
        `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}  ${nightClock(this.phase === 'live' ? this.nightT || 0 : 0, true)}`;
    }

    // ---- HUD: vision mode + NV battery ----
    this.staticFx = Math.max(0, this.staticFx - dt * 4);
    const lowBatt = this.mode === 0 && this.nvBattery < 0.15;
    if (lowBatt && Math.random() < dt * 3) this.staticFx = Math.max(this.staticFx, 0.35); // dying tube
    this._hudBatt(lowBatt);

    this.fx.render(dt, {
      time: this.time,
      mode: this.mode,
      static: this.staticFx,
      motion: this.turnSpeed + (this.sprinting && this.moving ? 0.15 : 0),
      motionBlur: settings.motionBlur && this.quality.blur,
      blackout: Math.max(caughtFade, Math.min(1, this.collapse / CFG.COLLAPSE_TIME)),
      panic: this.panic,
      pulse: this.pulse,
      blur: clamp(this.gasTime / 2, 0, 1),
      flash: this.alarmTime > 0 ? (Math.sin(this.time * 14) > 0 ? 1 : 0.2) * Math.min(1, this.alarmTime) : 0,
    });
  }
}

// Hiding, bottles, keycard, lockpicking, guard view, tripwires, cameras, gas,
// timer, collapse and round-end handling live in thief_extras.js.
Object.assign(Thief.prototype, ThiefExtras);
// Loadout, prep + scout drone, items, floor hazards, guards (thief_prep.js).
Object.assign(Thief.prototype, ThiefPrep);
// Footsteps, load, traces, vaulting, switches, splicing, NPCs (thief_realism.js).
// defineProperties keeps its getters live.
Object.defineProperties(Thief.prototype, Object.getOwnPropertyDescriptors(ThiefRealism));
