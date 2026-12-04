// =============================================================================
// overseer.js — the Overseer: a retro blueprint terminal (2D canvas). HOST.
//
//   * Blueprint drawn from the same `layout` the 3D world uses.
//   * Fog of war: the Thief is only revealed by cameras, sensors, tripwires,
//     the PING radar, the guard's eyes and the AUDIO INTERCEPT.
//   * One shared POWER meter pays for everything (lights, locks, gas, …).
//   * The GUARD: the Overseer's avatar, dispatched to rooms, hunts by sight
//     and sound (guard.js). Its bodycam is the 4th feed.
//   * Host-authoritative rules: panic collapse, sealed room, gas, guard
//     catch, security timer, extraction. Records stats + a path replay.
// =============================================================================
import * as THREE from 'three';
import {
  buildWorld, layout, roomAt, roomById, doorById, wallSegments, barSegments, losBlocked,
  doorHinge, doorDir, DOOR_W, rollRoundSetup, tripwireAt, sealable, canReinforce, exitDoorsOf,
  entranceById, distToSegment,
} from './world.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, lerp, damp, toast } from './state.js';
import { NavGrid, SWEEP_ROOMS } from './guard.js';
import { showRoundEnd, setLobby, hideRoundEnd, playerFor, matchWinner, saveMatch, hideLoadout } from './match.js';
import { OverseerExtras } from './overseer_extras.js';
import { SecuritySystem, floorLoudness, nightClock, ALERT_NAMES } from './security.js';
import { makeCharacter, gaitFor } from './characters.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { OverseerRealism } from './overseer_realism.js';
import { SENSOR_DOORS, stepRadius } from './realism.js';

const FEED_W = 160, FEED_H = 120;
const COL = {
  bg: '#02070d', grid: 'rgba(40,120,160,0.10)', wall: '#5fe1ff', wallFill: 'rgba(95,225,255,0.18)',
  room: 'rgba(95,225,255,0.035)', label: 'rgba(140,235,255,0.55)', door: '#5fe1ff', locked: '#ff4d4d',
  lightOn: '#ffe27a', lightOff: '#4b4b3a', cam: '#7dff9e', sensor: '#ffb84d', sel: '#ffffff',
  thief: '#ffffff', ping: '#ff5a5a', guard: '#ff8a3d', trip: '#ff3030', gas: '#b4ff4d',
};
const mmss = s => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, '0')}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;

export class Overseer {
  /**
   * @param net          Net (or null)
   * @param match        match object (match.js)
   * @param onNextRound  (match, swap) => void — main.js handles role swaps
   */
  constructor({ net = null, match, onNextRound } = {}) {
    this.net = net;
    this.match = match;
    this.onNextRound = onNextRound;
    this.connected = false;
    this.round = 1;
    this.selected = null;
    this.placing = false;        // tripwire placement mode
    this.twHeight = 'low';       // height of the next beam: 'low' (ankle) or 'high' (waist)

    document.getElementById('overseer').classList.remove('hidden');
    this.root = document.getElementById('overseer');
    this.map = document.getElementById('blueprint');
    this.mctx = this.map.getContext('2d');
    this.icpt = document.getElementById('icpt');
    this.ictx = this.icpt.getContext('2d');

    this._buildFeeds();
    this.nav = new NavGrid(this.world.colliders);
    // Guard 0 is always on duty; guard 1 is the BACKUP GUARD loadout item.
    this.guards = [this._makeGuard(0), this._makeGuard(1)];
    this.guard = this.guards[0];
    this._initState();
    this._bindUI();
    this._bindCommandLine();
    new ResizeObserver(() => this._resizeMap()).observe(this.map.parentElement);
    this._resizeMap();

    this.log('TERMINAL ONLINE. Building systems nominal.');
    this.log('Pick your loadout. Then 45 s of PREP before the intruder goes in.');
    this._openLoadout();
    this._loop = this._loop.bind(this);
    this.last = performance.now();
    requestAnimationFrame(this._loop);
  }

  // ---------------------------------------------------------------------------
  // Per-round state
  // ---------------------------------------------------------------------------
  _initState() {
    this.over = false;
    this.result = null;
    this.endMsg = null;
    this.lobby = { ready: { overseer: false, thief: false }, swap: true };
    this.time = 0;                       // seconds since the round went LIVE
    this.timeLeft = CFG.ROUND_TIME;
    this.timerSend = 0;
    this.warned60 = false;
    this.doorAngle = {}; this.doorTarget = {}; this.locks = {}; this.lockCooldown = {}; this.doorOpenState = {};
    for (const d of layout.doors) { this.doorAngle[d.id] = 0; this.locks[d.id] = false; this.lockCooldown[d.id] = 0; }
    this.lights = {}; for (const l of layout.lights) this.lights[l.id] = true;
    this.camOn = {}; this.camYaw = {}; this.camSweep = {}; this.camSent = {};
    this.camPhase = {};
    for (const c of layout.cameras) { this.camOn[c.id] = true; this.camYaw[c.id] = c.yaw; this.camSweep[c.id] = false; this.camPhase[c.id] = 0; }
    this.power = CFG.POWER_START;
    this.lockdownUsed = false; this.lockdownTime = 0; this.lockdownDoors = [];
    this.gas = null; this.gasIn = 0; this.sealedTime = 0; this.collapseTime = 0;
    this.thief = null; this.snaps = []; this.view = null;
    this.seenBy = []; this.lastSeen = null; this.lastSpot = -99;
    this.pings = []; this.sonar = null;
    this.lootState = {}; for (const l of layout.loot) this.lootState[l.id] = 'home';
    this.tripwires = {}; this.twCount = 0;
    this.setup = rollRoundSetup();
    this.world.setRound(this.setup);
    for (const id in this.world.doors) this.world.setDoorReinforced(id, false);
    this.world.setBlackout(false);
    this.world.setSensor('S5', 0, 0, false);
    this.stats = { time: 0, noise: 0, spotted: 0, power: 0, picks: 0, peakPanic: 0 };
    this.path = []; this.events = []; this.pathTimer = 0;
    this.banner = 0; this.lastNoiseT = -99;
    this.guards[0].reset();
    this.guards[0].name = 'GUARD';
    this.guardSend = 0; this.hearTimer = 0;
    this._initExtras();
    this._initSecurity();
    this._initRealism();
  }

  /** NEW ROUND without swapping roles (same page). */
  newRound() {
    this.round++;
    for (const id in this.world.tripwires) this.world.removeTripwire(id);
    this._initState();
    for (const id in this.world.doors) { this.world.setDoorLocked(id, false); this.world.setDoorAngle(id, 0); }
    for (const id in this.world.lights) this.world.setLight(id, true);
    for (const c of layout.cameras) this.world.setCameraYaw(c.id, c.yaw);
    for (const r in this.world.gasClouds) this.world.setGas(r, 0);
    this.world.alarm.active = 0;
    this.proxy.body.visible = false;
    hideRoundEnd();
    document.getElementById('log').innerHTML = '';
    this.log(`ROUND ${this.match.round}. Systems reset. Pick your loadout.`, 'warn');
    this.send({ t: MSG.RESTART, round: this.round, setup: this.setup, match: this.match, timeLeft: this.timeLeft, phase: this.phase, left: this.phaseLeft });
    this.select(null);
    this._openLoadout();
    this._checkLoadouts();
  }

  _welcome() {
    return {
      t: MSG.WELCOME, round: this.round, lights: { ...this.lights }, locks: { ...this.locks },
      over: this.result, end: this.endMsg, setup: this.setup, timeLeft: Math.round(this.timeLeft),
      cams: layout.cameras.map(c => ({ id: c.id, yaw: +this.camYaw[c.id].toFixed(3), on: this.camOn[c.id] })),
      trips: Object.values(this.tripwires), match: this.match, lobby: this.lobby,
      gas: this.gas ? { room: this.gas.room, phase: this.gas.phase } : null,
      phase: this.phase, left: Math.round(this.phaseLeft), loadout: this.loadout.thief, entrance: this.thiefEntrance,
      reinforced: this.reinforced, blackout: this.blackoutT > 0, msensor: this.msensor,
      droneDead: !!this.drone?.dead, ...this._realismWelcome(),
    };
  }

  // ---------------------------------------------------------------------------
  // Camera feeds: a hidden 3D copy of the building, the Thief stand-in and
  // the guard. Each security camera + the guard's bodycam renders at ~3 fps.
  // ---------------------------------------------------------------------------
  _buildFeeds() {
    const offscreen = document.createElement('canvas');
    offscreen.width = FEED_W; offscreen.height = FEED_H;
    // preserveDrawingBuffer: each feed copies this canvas with drawImage().
    this.renderer = new THREE.WebGLRenderer({ canvas: offscreen, antialias: false, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(FEED_W, FEED_H, false);
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x000000);
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.02));
    this.world = buildWorld(this.scene, { shadows: false });

    // Thief stand-in: an animated figure in black + their flashlight + IR glow
    // (the IR lamp only shows on NV cameras). Its local forward is +Z.
    const thiefCh = makeCharacter('thief');
    const body = thiefCh.group;
    const spot = new THREE.SpotLight(0xffffff, 70, 25, 0.45, 0.4, 2);
    spot.position.set(-0.18, 1.45, 0.2); body.add(spot);
    spot.target.position.set(-0.18, 1.3, 5); body.add(spot.target);
    const irGlow = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    irGlow.position.set(0, 1.62, 0.15); irGlow.visible = false; body.add(irGlow);
    body.visible = false;
    this.scene.add(body);
    this.proxy = { body, spot, irGlow, ch: thiefCh, last: null, speed: 0 };

    // The Thief's scout drone (prep only)
    const drone = new THREE.Group();
    const dm = new THREE.MeshStandardMaterial({ color: 0x333333, roughness: 0.6 });
    drone.add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.1, 0.22), dm));
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.03, 6, 4), new THREE.MeshBasicMaterial({ color: 0xff3030 }));
    led.position.set(0, 0.07, -0.11); drone.add(led);
    const dl = new THREE.PointLight(0xff3030, 0.6, 2.5, 2); dl.position.copy(led.position); drone.add(dl);
    drone.visible = false;
    this.scene.add(drone);
    this.droneProxy = drone;

    // Feeds are rendered into rt, then the CCTV look (gain, tint, noise,
    // scanlines, a bad line) is applied on the GPU straight into the
    // offscreen canvas, which each feed copies with drawImage — no pixel
    // read-back, no per-pixel JavaScript.
    this.rt = new THREE.WebGLRenderTarget(FEED_W, FEED_H);
    this.feedQuad = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: this.rt.texture }, uRes: { value: new THREE.Vector2(FEED_W, FEED_H) },
        uGain: { value: 4 }, uNoise: { value: 0.13 }, uTint: { value: new THREE.Color() },
        uTime: { value: 0 }, uBad: { value: -10 }, uDead: { value: 0 },
      },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `
        uniform sampler2D tDiffuse; uniform vec2 uRes; uniform float uGain, uNoise, uTime, uBad, uDead; uniform vec3 uTint;
        varying vec2 vUv;
        float rnd(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        void main() {
          vec2 px = floor(vUv * uRes);
          float row = uRes.y - 1.0 - px.y;               // rows counted from the top, like the 2D canvas
          if (uDead > 0.5) { gl_FragColor = vec4(vec3(rnd(px + fract(uTime) * 97.0) * 0.35), 1.0); return; }
          vec3 c = texture2D(tDiffuse, vUv).rgb;
          float l = sqrt(min(1.0, dot(c, vec3(0.3, 0.59, 0.11)) * uGain));
          l += (rnd(px + fract(uTime) * 131.0) - 0.5) * uNoise;
          l *= mod(row, 2.0) < 1.0 ? 1.0 : 0.8;
          vec3 col = max(l, 0.0) * uTint;
          if (abs(row - uBad) < 0.5) col = vec3(0.78);
          gl_FragColor = vec4(col, 1.0);
        }`,
      depthTest: false, depthWrite: false,
    }));

    const wrap = document.getElementById('ov-cams');
    const mk = (def, i) => {
      const hf = THREE.MathUtils.degToRad(def.fov);
      const vfov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(hf / 2) / (FEED_W / FEED_H)));
      const cam = new THREE.PerspectiveCamera(vfov, FEED_W / FEED_H, 0.1, 40);
      const box = document.createElement('div');
      box.className = 'feed' + (def.guard ? ' guard-feed' : '');
      box.innerHTML = `<canvas width="${FEED_W}" height="${FEED_H}"></canvas><div class="feed-label">${def.name}</div><div class="feed-rec">● LIVE</div><div class="feed-track">TRACKING</div>`;
      box.addEventListener('click', () => this.select(def.guard ? null : { type: 'camera', id: def.id }));
      wrap.appendChild(box);
      return {
        def, cam, box, baseFov: vfov, fov: vfov, look: null,
        ctx: box.querySelector('canvas').getContext('2d'), next: i * 0.13,
      };
    };
    this.feeds = layout.cameras.map(mk);
    this.feeds.push(mk({ id: 'G', name: 'GUARD BODYCAM', fov: 75, guard: true }, 3));
    // Selector for the picture-in-picture slots (bandwidth: two feeds at a time)
    const sel = document.createElement('div');
    sel.id = 'ov-camsel';
    wrap.appendChild(sel);
  }

  /** Run the CCTV shader into the offscreen canvas and copy it to a feed. */
  _feedBlit(f, o) {
    const u = this.feedQuad.material.uniforms;
    u.uTime.value = performance.now() / 1000;
    u.uDead.value = o.dead ? 1 : 0;
    u.uGain.value = o.gain ?? 4; u.uNoise.value = o.noise ?? 0.13;
    if (o.tint) u.uTint.value.setRGB(...o.tint);
    u.uBad.value = (Math.random() * FEED_H) | 0;
    this.renderer.setRenderTarget(null);
    this.feedQuad.render(this.renderer);
    // Low frame rate + slow sensor = ghosting: the new frame blends over the old.
    f.ctx.globalAlpha = o.dead || o.clean ? 1 : 0.62;
    f.ctx.drawImage(this.renderer.domElement, 0, 0);
    f.ctx.globalAlpha = 1;
  }

  _renderFeed(f, opts = {}) {
    const ctx = f.ctx;
    const c = f.def;
    const dead = !c.guard && (!this.camOn[c.id] || this.camJam[c.id] || this.blackoutT > 0 || this.camDown?.[c.id] || f.lossT > 0);
    if (dead) {
      this._feedBlit(f, { dead: true });
      ctx.fillStyle = '#000'; ctx.fillRect(25, 50, 110, 20);
      ctx.fillStyle = '#ff5a5a'; ctx.font = 'bold 12px monospace'; ctx.textAlign = 'center';
      ctx.fillText(this.blackoutT > 0 ? 'NO POWER' : f.lossT > 0 ? 'SIGNAL LOSS' : this.camDown?.[c.id] ? 'SWITCH OFFLINE' : 'NO SIGNAL', 80, 64);
      f.box.classList.remove('tracking');
      return;
    }
    // A spliced line plays a looped recording: the picture from before, a live clock.
    if (!c.guard && this.camLoop?.[c.id] && f.loopImg && !opts.clean) {
      ctx.drawImage(f.loopImg, 0, 0);
      f.box.classList.remove('tracking');
      return;
    }
    const V = this.view;
    const tracking = !c.guard && V && this.seenBy.includes(c.id);
    f.box.classList.toggle('tracking', !!tracking);
    if (c.guard) {
      const G = this.guard;
      f.cam.position.set(G.x + Math.cos(G.yaw) * 0.3, 1.7, G.z + Math.sin(G.yaw) * 0.3);
      f.cam.lookAt(f.cam.position.x + Math.cos(G.yaw), 1.45, f.cam.position.z + Math.sin(G.yaw));
    } else {
      const yaw = this.camYaw[c.id];
      f.cam.position.set(c.x + Math.cos(yaw) * 0.4, c.y - 0.1, c.z + Math.sin(yaw) * 0.4);
      // Zoom in on the Thief while tracking, otherwise look where the camera points.
      const target = tracking ? new THREE.Vector3(V.x, V.y - 0.4, V.z)
        : new THREE.Vector3(f.cam.position.x + Math.cos(yaw) * 4, f.cam.position.y - 1.4, f.cam.position.z + Math.sin(yaw) * 4);
      f.look = f.look ? f.look.lerp(target, 0.55) : target.clone();
      f.cam.lookAt(f.look);
      f.fov = lerp(f.fov, tracking ? f.baseFov * 0.5 : f.baseFov, 0.5);
      f.cam.fov = f.fov; f.cam.updateProjectionMatrix();
    }
    // The IR lamp only shows up on night-vision cameras
    this.proxy.irGlow.visible = !!(c.nv && V && V.ir);
    this.renderer.setRenderTarget(this.rt);
    this.renderer.render(this.scene, f.cam);
    this.proxy.irGlow.visible = false;
    const nv = c.nv;
    // Monochrome CCTV (the guard's bodycam keeps a faint warm cast).
    this._feedBlit(f, {
      gain: nv ? 8.0 : c.guard ? 3.0 : 4.0, noise: nv ? 0.27 : 0.16, clean: opts.clean,
      tint: nv ? [0.62, 0.7, 0.62] : c.guard ? [1, 0.9, 0.75] : [0.8, 0.82, 0.84],
    });
    if (!c.guard && !opts.clean) this._feedGlare(f);
    if (tracking) { // reticle
      ctx.strokeStyle = '#ff4040'; ctx.lineWidth = 1;
      ctx.strokeRect(60, 40, 40, 40);
      ctx.beginPath(); ctx.moveTo(80, 34); ctx.lineTo(80, 46); ctx.moveTo(80, 74); ctx.lineTo(80, 86); ctx.stroke();
    }
  }

  // ---------------------------------------------------------------------------
  // UI wiring
  // ---------------------------------------------------------------------------
  _bindUI() {
    const toWorld = e => {
      const r = this.map.getBoundingClientRect();
      return [(e.clientX - r.left - this.ox) / this.scale, (e.clientY - r.top - this.oy) / this.scale];
    };
    this.map.addEventListener('click', e => {
      const [wx, wz] = toWorld(e);
      this.lastClick = { x: wx, z: wz };
      if (this.placing === 'sensor') { this.placing = false; this.moveSensor(wx, wz); return; }
      if (this.placing) { this._placeTripwire(wx, wz); return; }
      const h = this._hitTest(wx, wz);
      if (h?.type === 'drone') { this.killDrone(); return; }
      this.select(h);
    });
    this.map.addEventListener('mousemove', e => {
      const [wx, wz] = toWorld(e);
      this.mouse = { x: wx, z: wz };
      const h = this._hitTest(wx, wz);
      this.hover = h;
      this.map.style.cursor = this.placing ? 'cell' : h ? 'pointer' : 'crosshair';
    });
    this.map.addEventListener('mouseleave', () => { this.mouse = null; this.hover = null; });
    document.getElementById('trap-alarm').onclick = () => this.alarm();
    document.getElementById('trap-verify').onclick = () => this.verifyAlarm();
    document.getElementById('trap-lockdown').onclick = () => this.lockdown('west');
    document.getElementById('trap-lockdown-e').onclick = () => this.lockdown('east');
    document.getElementById('trap-tripwire').onclick = () => {
      this.placing = this.placing === 'trip' ? false : 'trip';
      if (this.placing) toast(`Click a corridor or doorway to stretch a ${this.twHeight.toUpperCase()} beam across it.`, 2500);
    };
    document.getElementById('trap-twh').onclick = () => {
      this.twHeight = this.twHeight === 'low' ? 'high' : 'low';
      toast(this.twHeight === 'low' ? 'LOW beam (ankle): they can step over it slowly. Sprinting or crouching trips it.'
        : 'HIGH beam (waist): they can crouch under it. Walking upright trips it.', 2500);
    };
    document.getElementById('trap-blackout').onclick = () => this.blackout();
    document.getElementById('trap-backup').onclick = () => this.callBackup();
    document.getElementById('trap-sensor').onclick = () => {
      this.placing = this.placing === 'sensor' ? false : 'sensor';
      if (this.placing) toast('Click anywhere to move the mobile motion sensor there.', 2500);
    };
    document.getElementById('trap-ready').onclick = () => this._prepReady();
    window.addEventListener('keydown', e => {
      if (e.code === 'Escape' && this.placing) { this.placing = false; return; }
      if (e.target?.tagName === 'INPUT') return;
      if (e.code !== 'Space' || !this.selected) return;
      e.preventDefault();
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      this._primaryAction?.();
    });
  }

  _hitTest(x, z) {
    const near = (ax, az, r) => Math.hypot(x - ax, z - az) < r;
    const D = this.drone;
    if (D && !D.dead && D.seen && this.phase === 'prep' && near(D.x, D.z, 1.2)) return { type: 'drone' };
    for (const id in this.tripwires) {
      const t = this.tripwires[id];
      if (near((t.x0 + t.x1) / 2, (t.z0 + t.z1) / 2, 0.7)) return { type: 'tripwire', id };
    }
    for (const d of layout.doors) if (near(d.x, d.z, 1.0)) return { type: 'door', id: d.id };
    for (const c of layout.cameras) if (near(c.x, c.z, 0.9)) return { type: 'camera', id: c.id };
    for (const b of layout.breakers) if (near(b.x, b.z, 0.6)) return { type: 'breaker', id: b.id };
    const room = roomAt(x, z);
    if (room) return { type: 'room', id: room.id };
    return null;
  }

  select(sel) {
    this.selected = sel;
    if (sel) audio.blip(1200, 0.03, 0.03);
    this._renderSelection();
  }

  /** Contextual buttons for the selection. Each button: [label, cost, fn, disabled]. */
  _renderSelection() {
    const body = document.getElementById('ov-select-body');
    const s = this.selected;
    if (!s) {
      body.innerHTML = this.phase === 'prep'
        ? '<p class="dim"><b>PREP.</b> Click a corridor (TRIPWIRE) · a door (REINFORCE) · a room (GUARD HOLD) · a camera (aim it).<br>Kill the drone if a camera sees it.</p>'
        : this.phase === 'loadout' ? '<p class="dim">Choosing loadouts…</p>'
          : '<p class="dim">Nothing selected.<br>Click a room, door, camera or breaker.</p>';
      this._primaryAction = null; return;
    }
    let title = '', info = '', btns = [];
    const C = CFG.COST;
    const prep = this.phase === 'prep', live = this.phase === 'live';
    if (s.type === 'door') {
      const d = doorById[s.id], locked = this.locks[s.id], cd = this.lockCooldown[s.id];
      const reinf = this.reinforced === s.id;
      title = `${d.id} · ${d.name}`;
      const K = this.doorKnown?.[s.id], stale = !K || this.time - K.t > 2.5;
      const pos = SENSOR_DOORS.includes(s.id) ? (this.doorAngle[s.id] > 3 ? 'CONTACT: OPEN' : 'CONTACT: CLOSED')
        : stale ? `NO CONTACT SENSOR · last seen ${K && K.t ? Math.floor(this.time - K.t) + 's ago' : 'never'}: ${K && K.angle > 3 ? 'open' : 'closed'}`
          : (K.angle > 3 ? 'OPEN ' + Math.round(K.angle) + '° (on camera)' : 'CLOSED (on camera)');
      info = `Maglock: <b class="${locked ? 'red' : ''}">${reinf ? 'REINFORCED' : locked ? 'LOCKED' : 'UNLOCKED'}</b> · ${pos}` +
        (d.bars ? ' · steel gate' : '') + (this.world.doors[s.id]?.keycard ? ' · <b>KEYCARD READER</b>' : '');
      if (prep) {
        if (reinf) btns = [['UNDO REINFORCE', 0, () => this.reinforce(s.id, false)]];
        else btns = [['REINFORCE (FREE ×1)', 0, () => this.reinforce(s.id, true), !!this.reinforced || !canReinforce(s.id)]];
        if (!canReinforce(s.id)) info += '<br><span class="dim">Can’t reinforce: it’s the only way into a room.</span>';
      } else btns = locked
        ? [[reinf ? 'UNLOCK (LOSES REINFORCEMENT)' : 'UNLOCK', 0, () => this.setLock(s.id, false), this.lockdownTime > 0 || !live]]
        : [[`LOCK${cd > 0 ? ` (${Math.ceil(cd)}s)` : ''}`, C.lock, () => this.setLock(s.id, true), cd > 0 || this.lockdownTime > 0 || !live]];
    } else if (s.type === 'room') {
      const r = roomById[s.id];
      const light = layout.lights.find(l => l.room === s.id);
      const gasable = layout.vents.some(v => v.room === s.id);
      const G = this.guards[0];
      title = r.name;
      info = `${light ? `Light ${light.id}: ${this.lights[light.id] ? 'ON' : 'OFF'}` : 'No light'} · Guard: ${G.state.toUpperCase()}${G.holdRoom ? ' · HOLDING ' + roomById[G.holdRoom].name : ' · ROAMING'}`;
      if (r.crawl) info += '<br><span class="dim">Roof duct — too low for the guard.</span>';
      const holdBtn = !r.crawl && r.id !== 'entry' ? [G.holdRoom === s.id ? 'GUARD: ROAM' : 'GUARD: HOLD HERE', 0, () => this.setHold(G.holdRoom === s.id ? null : s.id)] : null;
      const sensorBtn = this._hasItem('sensor') && !r.crawl ? ['MOVE SENSOR HERE', live ? C.sensorMove : 0, () => {
        const c = this.lastClick && roomAt(this.lastClick.x, this.lastClick.z)?.id === s.id ? this.lastClick : { x: (r.x0 + r.x1) / 2, z: (r.z0 + r.z1) / 2 };
        this.moveSensor(c.x, c.z);
      }] : null;
      if (prep) {
        if (holdBtn) btns.push(holdBtn);
        if (sensorBtn) btns.push(sensorBtn);
      } else if (live) {
        if (light) btns.push([this.lights[light.id] ? 'LIGHT OFF' : 'LIGHT ON', C.light, () => this.setLight(light.id, !this.lights[light.id]), this.blackoutT > 0]);
        btns.push(['PING', C.ping, () => this.ping(s.id), !!this.sonar]);
        if (gasable) btns.push(['GAS ROOM', C.gas, () => this.gasRoom(s.id), !!this.gas]);
        if (!r.crawl) btns.push(['SEND GUARD', C.guard, () => this.dispatchGuard(s.id)]);
        if (SWEEP_ROOMS.includes(s.id)) btns.push(['SWEEP NOW', C.sweep, () => this.sweepNow(s.id), G.state === 'chase' || G.state === 'sweep']);
        if (holdBtn) btns.push(holdBtn);
        if (sensorBtn) btns.push(sensorBtn);
        if (this.hvac?.[s.id]) btns.push(['HVAC CYCLE', 5, () => this.hvacCycle(s.id)]);
      }
      const H = this.hvac?.[s.id];
      if (H) info += `<br>HVAC ${H.temp.toFixed(1)} °C · ΔP ${H.dp.toFixed(1)} Pa`;
    } else if (s.type === 'breaker') {
      const b = layout.breakers.find(x => x.id === s.id);
      const ids = layout.lights.filter(l => l.breaker === b.id).map(l => l.id);
      title = b.name; info = `Feeds ${ids.join(', ')}`;
      const on = this.circuit[b.id];
      info += ` · sensors ${(this._breakerSensors?.(b.id) || []).join(', ')} · circuit ${on ? 'LIVE' : 'DEAD'}`;
      btns = [[on ? 'KILL CIRCUIT' : 'RESTORE CIRCUIT', C.breaker, () => {
        if (!this.live || this.blackoutT > 0) return;
        if (!this.spend(C.breaker)) return;
        this.setCircuit(b.id, !on);
      }]];
    } else if (s.type === 'camera') {
      const c = layout.cameras.find(x => x.id === s.id), on = this.camOn[s.id];
      title = c.name;
      info = `${c.nv ? 'Night vision — sees IR lamps' : 'Needs light'} · ${this.camJam[s.id] ? '<b class="red">JAMMED</b>' : on ? 'ONLINE' : 'OFFLINE'}${this.camSweep[s.id] ? ' · SWEEPING' : ''}`;
      btns = [
        [this.watch.includes(s.id) ? 'ON SCREEN ✔' : 'VIEW (PiP)', 0, () => this.watchFeed(s.id), this.watch.includes(s.id)],
        ['◀ TURN', 0, () => this.turnCamera(s.id, -0.22)],
        ['TURN ▶', 0, () => this.turnCamera(s.id, 0.22)],
        [this.camSweep[s.id] ? 'STOP SWEEP' : 'SWEEP', 0, () => this.setSweep(s.id, !this.camSweep[s.id])],
        [on ? 'CAMERA OFF' : 'CAMERA ON', 0, () => { this.camOn[s.id] = !on; this._sendCam(s.id, true); this.log(`${c.name} ${on ? 'offline' : 'online'}`); }],
      ];
    } else if (s.type === 'tripwire') {
      const t = this.tripwires[s.id];
      title = `TRIPWIRE ${s.id} · ${t.h === 'high' ? 'HIGH (waist)' : 'LOW (ankle)'}`;
      info = t.h === 'high' ? 'IR beam at waist height. A crouching thief passes under it; walking upright breaks it. Dead in a blackout.'
        : 'IR beam at ankle height. A thief stepping slowly over it passes; sprinting or crouch-shuffling breaks it. Dead in a blackout.';
      btns = [['REMOVE', 0, () => this.removeTripwire(s.id)]];
      if (this.phase === 'prep') btns.push([t.h === 'high' ? 'MAKE LOW' : 'MAKE HIGH', 0, () => this.flipTripwire(s.id)]);
    }
    const html = btns.map((b, i) => {
      const short = b[1] > this.power;
      return `<button class="btn" data-i="${i}" ${b[3] || short ? 'disabled' : ''}>${b[0]}${b[1] ? ` <span class="cost">⚡${b[1]}</span>` : ''}</button>`;
    }).join('');
    body.innerHTML = `<div class="sel-name">${title}</div><div class="dim">${info}</div><div class="sel-btns">${html}</div>`;
    body.querySelectorAll('button').forEach(el => {
      el.onclick = () => { const b = btns[+el.dataset.i]; if (!this.over) { b[2](); this._renderSelection(); } };
    });
    this._primaryAction = () => { const el = body.querySelector('button:not([disabled])'); el?.click(); };
    this._selKey = this._selectionKey();
  }

  _selectionKey() {
    const s = this.selected; if (!s) return '';
    return JSON.stringify([s, this.locks[s.id], Math.ceil(this.lockCooldown[s.id] || 0), this.camOn[s.id], this.camSweep[s.id],
      Math.round(this.doorAngle[s.id] || 0) > 3, this.lockdownTime > 0, layout.lights.map(l => this.lights[l.id]),
      Math.floor(this.power / 5), !!this.gas, !!this.sonar, this.guard.state, this.over, this.phase, this.reinforced,
      this.guard.holdRoom, !!this.camJam[s.id], this.blackoutT > 0]);
  }

  // ---------------------------------------------------------------------------
  // Power + actions (Overseer -> Thief)
  // ---------------------------------------------------------------------------
  send(msg) { if (this.net) this.net.send(msg); }

  /** Pay for an action. Returns false (and complains) if there isn't enough. */
  spend(cost) {
    if (this.over) return false;
    if (this.phase !== 'live') { if (cost > 0) { toast('Not during prep.', 1200); return false; } return true; }
    if (cost > this.power) { audio.blip(160, 0.05, 0.15); toast('INSUFFICIENT POWER', 1200); return false; }
    this.power -= cost;
    this.stats.power += cost;
    return true;
  }

  setLight(id, on, { free = false, quiet = false } = {}) {
    if (this.lights[id] === on) return;
    if (!free && !this.spend(CFG.COST.light)) return;
    this.lights[id] = on;
    this.world.setLight(id, on);
    this.send({ t: MSG.LIGHT, id, on });
    audio.blip(on ? 660 : 330, 0.04, 0.06);
    if (!quiet) this.log(`Light ${id} (${roomById[layout.lights.find(l => l.id === id).room].name}) ${on ? 'ON' : 'OFF'}`);
  }

  setLock(id, locked, { force = false } = {}) {
    if (!force) {
      if (locked && this.lockCooldown[id] > 0) return;
      if (locked && !this.spend(CFG.COST.lock)) return;
      if (locked) this.lockCooldown[id] = CFG.LOCK_RECHARGE;
    }
    this.locks[id] = locked;
    this.world.setDoorLocked(id, locked);
    this.send({ t: MSG.LOCK, id, locked, reinforced: locked && this.reinforced === id });
    audio.blip(locked ? 220 : 520, 0.05, 0.1);
    if (!force) this.log(`Door ${id} ${locked ? 'LOCKED' : 'unlocked'}`);
    if (locked) this.events.push({ t: this.time, type: 'lock', x: doorById[id].x, z: doorById[id].z });
    if (!locked && this.reinforced === id) { this.reinforced = null; this.world.setDoorReinforced(id, false); }
  }

  alarm() {
    if (!this.live || !this.spend(CFG.COST.alarm)) return;
    this.world.alarm.active = 5;
    this.send({ t: MSG.TRAP, id: 'alarm' });
    this.log('ALARM triggered.', 'warn');
    this._signal('audible alarm set off at the panel', 0.25, { fromOverseer: true });
    audio.blip(180, 0.08, 0.25);
  }

  lockdown() {
    if (!this.live || this.lockdownUsed || !this.spend(CFG.COST.lockdown)) return;
    this.lockdownUsed = true;
    this.lockdownTime = CFG.LOCKDOWN_DURATION;
    this.lockdownDoors = layout.doors.filter(d => !this.locks[d.id] && !d.bars).map(d => d.id);
    this.lockdownDoors.forEach(d => this.setLock(d, true, { force: true }));
    this.send({ t: MSG.TRAP, id: 'lockdown' });
    this.log(`LOCKDOWN — all doors sealed for ${CFG.LOCKDOWN_DURATION} s.`, 'warn');
    audio.blip(120, 0.08, 0.4);
  }

  gasRoom(room) {
    if (!this.live || this.gas || !this.spend(CFG.COST.gas)) return;
    this.gas = { room, phase: 'warn', t: CFG.GAS_WARN };
    this.gasIn = 0;
    this.send({ t: MSG.GAS, room, phase: 'warn' });
    this.log(`GAS primed in ${roomById[room].name} — ${CFG.GAS_WARN} s`, 'warn');
    this.events.push({ t: this.time, type: 'gas', x: (roomById[room].x0 + roomById[room].x1) / 2, z: (roomById[room].z0 + roomById[room].z1) / 2 });
  }

  /** Radar sweep: briefly shows any noise (movement, heavy breathing) in a room. */
  ping(room) {
    if (!this.live || this.sonar || !this.spend(CFG.COST.ping)) return;
    this.sonar = { room, t: 0, done: false };
    this.send({ t: MSG.SONAR, room });
    audio.blip(1400, 0.05, 0.2);
  }

  _resolvePing() {
    const S = this.sonar, T = this.view, r = roomById[S.room];
    const inside = T && !T.hidden && this.live && roomAt(T.x, T.z)?.id === S.room;
    const noisy = T && (T.moving || T.sprinting || (T.panic || 0) > 0.35);
    if (inside && noisy) {
      this.pings.push({ x: T.x, z: T.z, t: this.time, label: 'PING CONTACT', color: COL.ping, dur: 3 });
      this.log(`PING ${r.name}: CONTACT`, 'warn');
      audio.blip(1800, 0.07, 0.12);
      this.events.push({ t: this.time, type: 'seen', x: T.x, z: T.z });
    } else {
      this.log(`PING ${r.name}: no contact`);
    }
  }

  dispatchGuard(room) {
    if (!this.live || !this.spend(CFG.COST.guard)) return;
    this.guard.dispatch(room);
    this.log(`GUARD dispatched to ${roomById[room].name}`);
  }

  _placeTripwire(x, z) {
    this.placing = false;
    const seg = tripwireAt(x, z);
    if (this.phase === 'loadout') return;
    if (!seg) { toast('Tripwires go across corridors and doorways.', 1800); return; }
    if (Object.keys(this.tripwires).length >= this._tripMax) { toast(`Max ${this._tripMax} tripwires — remove one first.`, 1800); return; }
    const free = this.phase === 'prep';
    if (free && this.prepTrips >= this._prepTripMax) { toast('Free prep tripwires used. More once the round starts (⚡).', 2000); return; }
    if (!this._routeStillOpen(seg)) {
      toast('That would seal the loot off from every open entrance. Beams must leave a way round.', 2600);
      this.log('Beam rejected: it would block every route to the loot.');
      return;
    }
    if (!free && !this.spend(CFG.COST.tripwire)) return;
    if (free) this.prepTrips++;
    const id = 'TW' + (++this.twCount);
    const tw = { id, ...seg, free, h: this.twHeight };
    this.tripwires[id] = tw;
    this.world.addTripwire(tw);
    this.send({ t: MSG.TRIP, ...tw });
    this.log(`TRIPWIRE ${id} (${tw.h.toUpperCase()}) armed in ${roomAt(x, z)?.name || '?'}`);
    audio.blip(900, 0.05, 0.08);
  }

  /**
   * No total blocks: with `newBeam` added, can the loot room still be reached
   * from every open entrance without crossing a beam? Uses the guards' nav
   * grid with the cells along each beam marked unwalkable.
   */
  _routeStillOpen(newBeam) {
    const loot = layout.lootRooms.find(l => l.room === this.setup?.lootRoom);
    if (!loot) return true;
    const beams = [...Object.values(this.tripwires).filter(b => !b.bypassed), newBeam];
    const nav = this.nav, saved = nav.walk.slice();
    for (let j = 0; j < nav.h; j++) for (let i = 0; i < nav.w; i++) {
      const c = nav.center(i, j);
      if (beams.some(b => distToSegment(c.x, c.z, b) < 0.4)) nav.walk[j * nav.w + i] = 0;
    }
    // Goals: just inside each doorway of the loot room (the loot itself sits
    // among racks/desks the guards' grid can't reach).
    const goals = exitDoorsOf(loot.room).map(d => {
      for (const k of [0.7, -0.7]) {
        const p = d.axis === 'x' ? { x: d.x, z: d.z + k } : { x: d.x + k, z: d.z };
        if (roomAt(p.x, p.z)?.id === loot.room) return p;
      }
      return null;
    }).filter(Boolean);
    let ok = true;
    for (const id of this.setup.entrances) {
      const e = entranceById[id];
      // The roof hatch spawns in the crawl duct (not on the guards' grid):
      // start from where the duct drops into the janitor's closet instead.
      const s = e.id === 'vent' ? { x: 4.6, z: 27.2 } : e.spawn;
      const near = (a, b) => Math.hypot(a.x - b.x, a.z - b.z) < 0.8;
      const reach = goals.some(g => { const p = nav.path(s.x, s.z, g.x, g.z); return p.length && near(p[p.length - 1], g); });
      if (!reach) { ok = false; break; }
    }
    nav.walk.set(saved);
    return ok;
  }

  /**
   * BEAM MIRROR (Thief item): the beam is bypassed for the rest of the round.
   * The receiver sees a brief flicker: a faint ping, not an alarm, and it
   * doesn't count towards a police call. The beam still shows as armed.
   */
  _beamMirrored(m) {
    const tw = this.tripwires[m.id];
    if (!tw || tw.bypassed) return;
    const at = Number.isFinite(m.x) ? { x: +m.x, z: +m.z } : { x: (tw.x0 + tw.x1) / 2, z: (tw.z0 + tw.z1) / 2 };
    tw.bypassed = at;
    this.world.setTripwireBypassed(m.id, at);
    this.pings.push({ x: at.x, z: at.z, t: this.time, label: '~ FLICKER', color: 'rgba(255,48,48,0.45)', dur: 2 });
    this.log(`${tw.id}: BEAM SIGNAL FLUCTUATION (receiver reading dipped for a moment).`);
    this.events.push({ t: this.time, type: 'mirror', x: at.x, z: at.z, label: `Tripwire ${tw.id} flickered (beam mirrored)` });
  }

  /** Prep only: swap a beam between LOW and HIGH. */
  flipTripwire(id) {
    const t = this.tripwires[id];
    if (!t || this.phase !== 'prep') return;
    t.h = t.h === 'high' ? 'low' : 'high';
    this.world.addTripwire(t);
    this.send({ t: MSG.TRIP, ...t });
    this.log(`TRIPWIRE ${id} now ${t.h.toUpperCase()}.`);
  }

  removeTripwire(id) {
    if (this.phase === 'prep' && this.tripwires[id]?.free) this.prepTrips--;
    delete this.tripwires[id];
    this.world.removeTripwire(id);
    this.send({ t: MSG.TRIP, id, remove: true });
    if (this.selected?.id === id) this.select(null);
  }

  turnCamera(id, d) {
    const c = layout.cameras.find(x => x.id === id);
    this.camSweep[id] = false;
    // The servo turns at its own pace (see _updateRealism); this sets where to.
    const from = this.camYawTarget?.[id] ?? this.camYaw[id];
    this.camYawTarget[id] = clamp(from + d, c.yaw - c.sweep, c.yaw + c.sweep);
  }

  /** Start/stop auto-sweep. Starts from the current angle (no jump). */
  setSweep(id, on) {
    const c = layout.cameras.find(x => x.id === id);
    this.camSweep[id] = on;
    if (on) this.camPhase[id] = Math.asin(clamp((this.camYaw[id] - c.yaw) / c.sweep, -1, 1));
  }

  _sendCam(id, force = false) {
    const y = +this.camYaw[id].toFixed(3), last = this.camSent[id];
    if (!force && last !== undefined && Math.abs(last - y) < 0.02) return;
    this.camSent[id] = y;
    this.send({ t: MSG.CAM, id, yaw: y, on: !!this.camOn[id] && !this.camDown?.[id], w: this.watch?.includes(id) ? 1 : 0 });
  }

  _guardOpensDoor(id) {
    if (this.doorOpener) this.doorOpener[id] = 'staff';
    this.send({ t: MSG.GDOOR, id });
    this.doorTarget[id] = 95;    // optimistic; the Thief confirms
  }

  // ---------------------------------------------------------------------------
  // Messages from the Thief
  // ---------------------------------------------------------------------------
  handleMessage(m) {
    if (this._handleExtra(m)) return;
    switch (m.t) {
      case MSG.HELLO:
        this.connected = true;
        this.log('THIEF SIGNAL ACQUIRED. Bug is live.', 'warn');
        this.send(this._welcome());
        this._checkLoadouts();
        break;
      case MSG.POS:
        if (this.phase !== 'live') break;
        this.thief = m;
        this.snaps.push({ t: performance.now(), x: m.x, y: m.y, z: m.z, yaw: m.yaw });
        if (this.snaps.length > 30) this.snaps.shift();
        this.stats.peakPanic = Math.max(this.stats.peakPanic, m.panic || 0);
        break;
      case MSG.DOOR: {
        const a = clamp(+m.angle || 0, 0, CFG.DOOR_MAX_ANGLE);
        if (!doorById[m.id]) break;
        this.doorTarget[m.id] = a;
        const wasOpen = this.doorOpenState[m.id];
        // Only doors with a contact sensor report themselves.
        const contact = SENSOR_DOORS.includes(m.id);
        if (!wasOpen && a > 8) {
          this.doorOpenState[m.id] = true; this.doorOpener[m.id] = 'thief'; this.doorReported[m.id] = false;
          if (contact && this.phase === 'live') this.log(`CONTACT: ${m.id} ${doorById[m.id].name} opened`, 'warn');
        } else if (wasOpen && a < 2) {
          this.doorOpenState[m.id] = false;
          if (contact && this.phase === 'live') this.log(`CONTACT: ${m.id} ${doorById[m.id].name} closed`, 'sys');
        }
        break;
      }
      case MSG.SENSOR:
        this._sensorEvent(m);
        break;
      case MSG.LOOT: {
        const L = layout.loot.find(l => l.id === m.id);
        if (!L) break;
        this.lootState[m.id] = m.state;
        if (m.state === 'held' && L.heavy) {
          // The gold sits on a weight plate; the documents are just on a desk.
          this.log(`ALERT: ${L.name} REMOVED FROM PLINTH (weight sensor)`, 'warn');
          this._silentAlarm();
          const T = this.thief;
          if (T) this.events.push({ t: this.time, type: 'loot', x: T.x, z: T.z });
        }
        if (m.state === 'held' && !L.heavy && !this.missing) {
          const at = this.setup.docs;
          this.missing = { id: L.id, x: at[0], z: at[2], room: this.setup.lootRoom, found: false };
          const T = this.thief;
          if (T) this.events.push({ t: this.time, type: 'loot', x: T.x, z: T.z });
        }
        break;
      }
      case MSG.KEYCARD: {
        const d = doorById[m.id];
        if (!d) break;
        this.world.setReaderOpen(m.id);
        this.log(`KEYCARD ACCEPTED at ${d.id} (${d.name})`, 'warn');
        this.events.push({ t: this.time, type: 'key', x: d.x, z: d.z });
        audio.blip(1600, 0.06, 0.15);
        break;
      }
      case MSG.PICK: {
        const d = doorById[m.id];
        if (!d || !this.locks[m.id] || this.reinforced === m.id) break;
        this.locks[m.id] = false;
        this.world.setDoorLocked(m.id, false);
        this.lockdownDoors = this.lockdownDoors.filter(x => x !== m.id);
        this.send({ t: MSG.LOCK, id: m.id, locked: false });
        this.stats.picks++;
        this.log(`LOCK FORCED on ${d.id} — ${d.name}`, 'warn');
        this.events.push({ t: this.time, type: 'pick', x: d.x, z: d.z });
        this.pings.push({ x: d.x, z: d.z, t: this.time, label: 'FORCED', color: COL.ping });
        break;
      }
      case MSG.EXTRACT: {
        if (this.thief) this.events.push({ t: this.time, type: 'exit', x: this.thief.x, z: this.thief.z });
        this.extractItem = m.item === 'gold' ? 'gold' : 'docs';
        const e = layout.entrances.find(x => x.id === m.exit);
        this._endRound('thief', `The ${this.extractItem === 'gold' ? 'gold' : 'documents'} left by the ${e ? e.name.toLowerCase() : 'exit'}.`, 'extract');
        break;
      }
      case MSG.TRACE: if (this.phase === 'live') this._onTrace(m); break;
      case MSG.TAMPER: this._onTamper(m); break;
      case MSG.SPLICE: this._onSplice(m); break;
      case MSG.READY:
        this.lobby.ready.thief = !!m.ready;
        this._lobbyChanged();
        break;
    }
  }

  /** A sensor tripped (from the Thief, or from the cat / staff on the host). */
  _sensorEvent(m) {
    if (this.phase !== 'live') return;
    if (m.kind === 'mirror') { this._beamMirrored(m); return; }
    const s0 = layout.sensors.find(x => x.id === m.id);
    const s = s0?.mobile ? (this.msensor.on ? { ...s0, x: this.msensor.x, z: this.msensor.z } : null) : s0;
    const tw = this.tripwires[m.id];
    if (tw?.bypassed) return;                         // mirrored: the receiver never sees the break
    if (this.blackoutT > 0 && tw && !s) return;       // tripwires are on mains; the alarm panel's sensors run on its battery
    if (s && !this._sensorPowered(s.id)) return;      // its breaker is off
    if (s) {
      this.pings.push({ x: s.x, z: s.z, t: this.time, label: s.kind === 'motion' ? 'MOTION' : 'SOUND', color: COL.ping });
      this.log(s.name.replace(':', ' tripped:'), 'warn');
      audio.blip(1500, 0.06, 0.05);
      this.events.push({ t: this.time, type: 'sensor', x: s.x, z: s.z, label: s.name.replace(':', ' tripped:') });
      this.lastNoiseT = this.time;
      this._signal(s.name.toLowerCase(), 0.1);
    } else if (tw) {
      const x = (tw.x0 + tw.x1) / 2, z = (tw.z0 + tw.z1) / 2;
      this.pings.push({ x, z, t: this.time, label: 'TRIPWIRE', color: COL.trip });
      this.log(`TRIPWIRE ${tw.id} BROKEN — ${roomAt(x, z)?.name || ''}`, 'warn');
      audio.blip(1700, 0.07, 0.1);
      this.events.push({ t: this.time, type: 'sensor', x, z, label: `Tripwire ${tw.id} broken` });
      this.lastNoiseT = this.time;
      this._signal('tripwire broken', 0.15);
      for (const g of this._activeGuards()) g.hear(x, z, 12);
    } else if (m.kind === 'noise' && Number.isFinite(m.x)) {
      // No microphone pinpoints a noise: the decibel meters in the secure
      // rooms register a spike (the log names the METER and a signature),
      // and guards within earshot go to look.
      const id = m.id;
      const sig = id.startsWith('creak') ? 'creak (hinge)' : id.startsWith('rattle') ? 'rattle (door hardware)' :
        id === 'drop' ? 'heavy impact' : id === 'bottle' ? 'glass-break signature' : id === 'glass' ? 'crunching (glass)' :
        id === 'panel' ? 'metallic clank' : id.startsWith('pick') ? 'metallic scraping' : id === 'steps' ? 'rapid footfall' :
        id === 'bump' ? 'thump (furniture)' : id === 'vault' ? 'heavy landing' : id === 'clatter' ? 'impact (something fell)' : 'impact';
      const r = Number.isFinite(m.r) ? m.r : id === 'bottle' || id === 'drop' ? 18 : id === 'panel' ? 14 : id === 'glass' ? 10 : 14;
      this.stats.noise++;
      if (id === 'bottle') this.stats.bottles = (this.stats.bottles || 0) + 1;
      this.events.push({ t: this.time, type: 'noise', x: m.x, z: m.z, label: sig });
      this.lastNoiseT = this.time;
      this._acoustic(m.x, m.z, r, sig);
      for (const g of this._activeGuards()) g.hear(m.x, m.z, r);
    }
  }

  // ---------------------------------------------------------------------------
  // Round end + lobby
  // ---------------------------------------------------------------------------
  _endRound(winner, reason, cause = 'timer', byGuard = null) {
    if (this.over) return;
    this.over = true;
    hideLoadout();
    audio.music?.stop(0.6);
    audio.music?.sting(winner === 'overseer' ? 'win' : 'caught');
    if (this.blackoutT > 0) this._endBlackout();
    this.result = winner;
    if (winner === 'overseer' && this.view) this.events.push({ t: this.time, type: 'caught', x: this.view.x, z: this.view.z });
    this.stats.time = Math.round(this.time);
    this.stats.power = Math.round(this.stats.power);
    this.stats.identified = this.identified;
    this.stats.evidence = this._evidence();
    const score = this._score(winner, cause);
    const m = this.match;
    m.wins[playerFor(m, winner)]++;
    // Career heat: every successful job makes the next target warier.
    m.heat ||= { A: 0, B: 0 };
    if (winner === 'thief') m.heat[playerFor(m, 'thief')] += 1 + (this.identified ? 1 : 0);
    m.points ||= { A: 0, B: 0 };
    m.points[playerFor(m, winner)] += score.total;
    saveMatch(m);
    this.endMsg = { t: MSG.END, winner, reason, cause, stats: this.stats, path: this.path, events: this.events.slice(-120), match: m, score, entrances: this.setup.entrances,
      night: { alert: ALERT_NAMES[this.alertLvl], dispatched: this.dispatched, heat: m.heat[playerFor(m, 'thief')] || 0 },
      guard: byGuard ? { x: +byGuard.x.toFixed(2), z: +byGuard.z.toFixed(2) } : null };
    this.send(this.endMsg);
    this.log(`ROUND OVER — ${winner.toUpperCase()} WINS. ${reason}`, 'warn');
    showRoundEnd({
      ...this.endMsg, myRole: 'overseer', isHost: true,
      onReady: r => { this.lobby.ready.overseer = r; this._lobbyChanged(); },
      onSwap: sw => { this.lobby.swap = sw; this._lobbyChanged(); },
      onMenu: () => this.onMenu?.(),
    });
    this._lobbyChanged();
  }

  _lobbyChanged() {
    setLobby(this.lobby);
    this.send({ t: MSG.LOBBY, ...this.lobby });
    if (!this.over || !this.lobby.ready.overseer || !this.lobby.ready.thief) return;
    // Both ready: advance the match.
    const m = this.match;
    if (matchWinner(m)) { m.wins = { A: 0, B: 0 }; m.points = { A: 0, B: 0 }; m.heat = { A: 0, B: 0 }; m.round = 1; } else m.round++;
    if (this.lobby.swap) m.roles = { A: m.roles.B, B: m.roles.A };
    saveMatch(m);
    if (this.lobby.swap) this.onNextRound?.(m, true);
    else this.newRound();
  }

  _caught(reason, cause) { this._endRound('overseer', reason, cause); }

  _spotted(by) {
    this.stats.spotted++;
    if (this.live) {
      const guard = !/^CAM/.test(by);
      this._raiseAlert(guard ? 2 : 1, guard ? `${by} has eyes on an intruder` : 'intruder on camera');
      this._signal(guard ? `${by} reports an intruder` : 'intruder seen on CCTV', guard ? 0.5 : 0.35);
    }
    if (this.view) this.events.push({ t: this.time, type: by === 'GUARD' ? 'guard' : 'seen', x: this.view.x, z: this.view.z });
    if (this.time - this.lastSpot > 8) {
      this.banner = 2.6;
      audio.klaxon();
      this.log(`INTRUDER CONFIRMED (${by})`, 'warn');
    }
    this.lastSpot = this.time;
  }

  onDisconnect() {
    this.connected = false;
    document.getElementById('icpt-status').textContent = 'NO CARRIER — THIEF OFFLINE';
  }

  /** Typed-out log lines (characters appear over time). */
  log(text, cls = '') {
    const el = document.getElementById('log');
    const line = document.createElement('div');
    line.className = cls;
    line.dataset.full = `[${this.phase === 'live' ? nightClock(this.time) : mmss(this.time || 0)}] ${text}`;
    line.dataset.n = '0';
    el.prepend(line);
    while (el.children.length > 60) el.lastChild.remove();
  }

  _typeLog(dt) {
    this._typeAcc = (this._typeAcc || 0) + dt * 90;
    const n = Math.floor(this._typeAcc);
    if (!n) return;
    this._typeAcc -= n;
    for (const line of document.getElementById('log').children) {
      const full = line.dataset.full;
      if (!full) continue;
      const k = Math.min(full.length, +line.dataset.n + n);
      line.dataset.n = k;
      line.textContent = full.slice(0, k) + (k < full.length ? '▌' : '');
      if (k >= full.length) delete line.dataset.full;
    }
  }

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------
  _loop(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this._update(dt);
    this._drawMap();
    this._drawMeter();
    this._typeLog(dt);
    requestAnimationFrame(this._loop);
  }

  _update(dt) {
    const running = !this.over;
    const live = running && this.phase === 'live';
    if (running) this.time += dt;      // reset to 0 when the round goes LIVE
    this._hudDt = dt;
    this._updateExtras(dt);

    // ---- Power + cooldowns (no recharge in prep or during a blackout) ----
    if (live && this.blackoutT <= 0) this.power = Math.min(CFG.POWER_MAX, this.power + CFG.POWER_REGEN * (this._hasItem('power') ? CFG.RECHARGE_BONUS : 1) * dt);
    for (const id in this.lockCooldown) this.lockCooldown[id] = Math.max(0, this.lockCooldown[id] - dt);
    this._updateHud();
    if (this._selectionKey() !== this._selKey) this._renderSelection();

    // ---- Lockdown expiry ----
    if (this.lockdownTime > 0) {
      this.lockdownTime -= dt;
      if (this.lockdownTime <= 0) {
        this.lockdownDoors.forEach(id => this.setLock(id, false, { force: true }));
        this.log('Lockdown lifted.');
      }
    }

    // ---- Doors glide to reported angles ----
    for (const id in this.doorTarget) {
      const cur = this.doorAngle[id], tgt = this.doorTarget[id];
      if (Math.abs(cur - tgt) < 0.05) continue;
      this.doorAngle[id] = cur + (tgt - cur) * damp(14, dt);
      this.world.setDoorAngle(id, this.doorAngle[id]);
    }

    // ---- Cameras: sweeping + network ----
    for (const c of layout.cameras) {
      if (this.camSweep[c.id]) {
        this.camPhase[c.id] += dt * 0.35;
        this.camYaw[c.id] = c.yaw + Math.sin(this.camPhase[c.id]) * c.sweep;
      }
      this.world.setCameraYaw(c.id, this.camYaw[c.id]);
    }
    this.camSendT = (this.camSendT || 0) - dt;
    if (this.camSendT <= 0) { this.camSendT = 0.15; for (const c of layout.cameras) this._sendCam(c.id); }

    // ---- Thief: interpolated view + who sees them ----
    const T = this.thief;
    const V = this.view = T ? this._interpolate(T) : null;
    if (V) { V.hidden = T.h || false; V.ir = !!T.ir; }   // hidden = hiding-spot id
    const wasSeen = this.seenBy.length > 0;
    this.seenBy = [];
    if (V) {
      const P = this.proxy;
      P.body.visible = !V.hidden;
      if (P.last && dt > 0) P.speed = lerp(P.speed, Math.hypot(V.x - P.last.x, V.z - P.last.z) / dt, damp(8, dt));
      P.last = { x: V.x, z: V.z };
      const crouch = T.y < 1.3;
      P.ch.pose({
        x: V.x, z: V.z, facing: Math.atan2(-Math.cos(V.yaw), -Math.sin(V.yaw)),   // Thief yaw (0 = -Z) -> map angle
        gait: gaitFor(T.moving ? P.speed : 0, { running: T.sprinting, crouch }), speed: P.speed, crouch,
      });
      P.spot.visible = !!T.fl;
      this.seenBy = this._cameraWatch(dt, V, T);
      if (this.seenBy.length) {
        if (!wasSeen && this.seenBy.some(id => id !== 'G')) this._spotted('CAM ' + this.seenBy.filter(id => id !== 'G').join(','));
        this.lastSeen = { x: V.x, z: V.z, t: this.time };
      }
      audio.setInterceptLevel(T.panic || 0, !!T.sprinting, T.ex || 0);
      audio.interceptFallbackBreath(dt, T.panic || 0, !!T.sprinting, T.ex || 0);
    }

    // ---- Guards (they patrol during prep too, but can't catch anyone yet) ----
    if (running && this.phase !== 'loadout') {
      this.hearTimer -= dt;
      let soft = this._thiefHas('shoes') ? 0.55 : 1;
      if (V && live && this.hearTimer <= 0) {
        this.hearTimer = 0.5;
        soft *= floorLoudness(V.x, V.z);          // carpet swallows steps, metal grating rings
        for (const g of this._activeGuards()) {
          // T.nr = how far the Thief's last footstep carried (floor × speed × shoes × load); careful steps are near silent
          if (T.moving && Number.isFinite(T.nr)) { const nr = T.nr * (T.cw ? 0.3 : 1); if (nr > 2.5) g.hear(V.x, V.z, nr); }
          else if (T.sprinting && T.moving) g.hear(V.x, V.z, 9 * soft);
          else if (T.moving && T.y > 1.3 && !T.cw) g.hear(V.x, V.z, 3.2 * soft);
        }
      }
      const ctx = {
        doorAngles: this.doorAngle, locks: this.locks,
        consp: this.consp?.length || 0,
        litRoom: id => this.blackoutT <= 0 && layout.lights.some(l => l.room === id && this.lights[l.id]),
      };
      if (live) { ctx.obs = this._observeCtx(); ctx.obs.litRoom = ctx.litRoom; }
      for (const g of this.guards) g.update(dt, V && live ? { ...V, moving: T.moving, sprinting: T.sprinting, fl: T.fl } : null, ctx);
      this._guardChatter(dt);
    }
    this._updateSecurity(dt, V);
    for (const g of this.guards) g.model.setPose(g.x, g.z, g.yaw, g.walkPhase, g.moving, g.state);
    this.guardSend -= dt;
    if (this.guardSend <= 0) {
      this.guardSend = 0.1;
      for (const g of this.guards) if (g.active || g.wasActive) this.send({ t: MSG.GUARD, ...g.snapshot() });
      for (const g of this.guards) g.wasActive = g.active;
    }

    // ---- Host rules ----
    if (T && live) {
      const room = roomAt(T.x, T.z);
      // Gas (aimed): warn → on → off
      if (this.gas) {
        const gs = this.gas;
        gs.t -= dt;
        if (gs.phase === 'warn' && gs.t <= 0) {
          gs.phase = 'on'; gs.t = CFG.GAS_TIME; this.gasIn = 0;
          this.send({ t: MSG.GAS, room: gs.room, phase: 'on' });
          this.log(`GAS RELEASED in ${roomById[gs.room].name}`, 'warn');
        } else if (gs.phase === 'on') {
          this.world.setGas(gs.room, Math.min(1, (CFG.GAS_TIME - gs.t) / 1.5));
          if (room && room.id === gs.room) {
            this.gasIn += dt;
            if (this.gasIn >= CFG.GAS_KILL) this._caught(`Gassed in the ${roomById[gs.room].name}.`, 'gas');
          }
          if (gs.t <= 0) {
            this.send({ t: MSG.GAS, room: gs.room, phase: 'off' });
            this.world.setGas(gs.room, 0);
            this.gas = null;
          }
        }
      }
      // Sealed: inside a room with no open way out (every door locked)
      if (sealable(room)) {
        const doors = exitDoorsOf(room.id);
        if (doors.length && doors.every(d => this.locks[d.id])) {
          this.sealedTime += dt;
          if (this.sealedTime >= CFG.SEALED_KILL_TIME) this._caught(`Sealed inside the ${room.name}.`, 'sealed');
        } else this.sealedTime = 0;
      } else this.sealedTime = 0;
      // Panic collapse
      if ((T.panic || 0) >= CFG.COLLAPSE_LEVEL) {
        this.collapseTime += dt;
        if (this.collapseTime >= CFG.COLLAPSE_TIME) this._caught('The thief collapsed in panic.', 'collapse');
      } else this.collapseTime = Math.max(0, this.collapseTime - dt * 0.5);
      // Security timer
      this.timeLeft -= dt;
      this.timerSend -= dt;
      if (this.timerSend <= 0) { this.timerSend = 5; this.send({ t: MSG.TIMER, left: Math.round(this.timeLeft) }); }
      if (this.timeLeft <= 60 && !this.warned60) { this.warned60 = true; this.log('SECURITY ONE MINUTE OUT.', 'warn'); this.send({ t: MSG.TIMER, left: Math.round(this.timeLeft), warn: true, response: this.dispatched }); }
      if (this.timeLeft <= 0) this._caught(this.dispatched ? 'The police arrived — the thief was still inside.' : 'The cleaners arrived at 05:00 and found the thief still inside.', 'timer');
      // Replay path (2 samples/sec)
      this.pathTimer -= dt;
      if (this.pathTimer <= 0 && V) {
        this.pathTimer = 0.5;
        this.path.push([+V.x.toFixed(1), +V.z.toFixed(1), +this.time.toFixed(1), (this.seenBy.length ? 1 : 0) | (V.hidden ? 2 : 0)]);
      }
    }

    // ---- Ping sweep ----
    if (this.sonar) {
      this.sonar.t += dt;
      if (!this.sonar.done && this.sonar.t > 0.9) { this.sonar.done = true; this._resolvePing(); }
      if (this.sonar.t > 1.8) this.sonar = null;
    }

    // ---- Feeds (~2 fps each, staggered) ----
    for (const f of this.feeds) {
      // Only the picture-in-picture feeds are streamed (bandwidth): ~4 fps.
      const onScreen = this.watch.includes(f.def.guard ? 'G' : f.def.id);
      f.next -= dt;
      if (f.lossT > 0) f.lossT -= dt;
      if (f.next <= 0 && onScreen) { f.next = f.def.guard ? 0.4 : 0.25; this._renderFeed(f); }
      f.box.classList.toggle('seen', this.seenBy.includes(f.def.id) || (f.def.guard && this.guard.state === 'chase'));
      f.box.classList.toggle('jammed', !f.def.guard && (!!this.camJam[f.def.id] || this.blackoutT > 0));
      f.box.classList.toggle('selected', this.selected?.type === 'camera' && this.selected.id === f.def.id);
    }
    this._updateRealism(dt);
    this.world.update(dt, this.time);
    this.banner = Math.max(0, this.banner - dt);
  }

  /** Header clock, power meter, alert level, stress bar, trap buttons. */
  _updateHud() {
    const $ = id => document.getElementById(id);
    $('ov-clock').textContent = this.phase === 'loadout' ? 'LOADOUT' : this.phase === 'prep' ? `PREP ${mmss(this.phaseLeft)}` : (this.dispatched ? `POLICE ETA ${mmss(this.timeLeft)}` : `CLEANERS IN ${mmss(this.timeLeft)}`);
    $('ov-clock').classList.toggle('urgent', this.phase === 'live' && this.timeLeft < 60);
    $('power-fill').style.width = (this.power / CFG.POWER_MAX * 100).toFixed(1) + '%';
    $('power-val').textContent = Math.floor(this.power);
    const T = this.thief;
    const stress = T ? T.panic || 0 : 0;
    $('stress-fill').style.width = (stress * 100).toFixed(1) + '%';
    $('stress-fill').classList.toggle('max', stress >= CFG.COLLAPSE_LEVEL);
    $('stress-val').textContent = this.collapseTime > 0.2 ? `COLLAPSE ${Math.ceil(CFG.COLLAPSE_TIME - this.collapseTime)}s` : Math.round(stress * 100) + '%';
    // Alert level
    const red = this.seenBy.length > 0 || this.guards.some(g => g.active && g.state === 'chase') || (this.lastSeen && this.time - this.lastSeen.t < 4) || !!this.mc || this.dispatched;
    const amber = !red && (this.time - this.lastNoiseT < 10 || this.guard.state === 'investigate' || this.blackoutT > 0);
    this.root.classList.toggle('alert-red', red);
    this.root.classList.toggle('alert-amber', amber);
    $('ov-alert').textContent = red ? 'INTRUDER' : amber ? 'SUSPICIOUS' : 'CALM';
    const lvl = `BUILDING: ${ALERT_NAMES[this.alertLvl || 0]}`;
    if ($('ov-level').textContent !== lvl) { $('ov-level').textContent = lvl; $('ov-level').dataset.lvl = this.alertLvl || 0; }
    const nt = this.phase === 'live' ? nightClock(this.time) : nightClock(0);
    if ($('ov-night').textContent !== nt) $('ov-night').textContent = nt;
    // The Overseer's score is the same music, held back a bit (it's their building).
    if (audio.music && this.phase === 'live' && !this.over) {
      audio.music.start();
      const chasing = this.guards.some(g => g.active && g.state === 'chase');
      audio.music.update(this._hudDt || 0.016, { tension: red ? 0.75 : amber ? 0.4 : 0.12, danger: chasing ? 0.7 : 0 });
    }
    const C = CFG.COST;
    const set = (id, label, cost, disabled) => {
      const b = $(id);
      const html = `${label} <span class="cost">⚡${cost}</span>`;
      if (b.innerHTML !== html) b.innerHTML = html;
      b.disabled = disabled || (cost > this.power && this.phase === 'live') || this.over;
    };
    const live = this.phase === 'live', prep = this.phase === 'prep';
    const nTrip = Object.keys(this.tripwires).length;
    set('trap-alarm', 'ALARM', C.alarm, !live);
    const canVerify = live && this.mc && this.lastSeen && this.time - this.lastSeen.t < 20;
    set('trap-verify', this.dispatched ? 'POLICE EN ROUTE' : 'VERIFY ALARM', C.verify, !canVerify);
    const ldl = w => this.lockdownUsed ? (this.lockdownTime > 0 && this.lockSector === w ? `LOCKDOWN ${Math.ceil(this.lockdownTime)}s` : 'LOCKDOWN USED') : `LOCKDOWN ${w.toUpperCase()}`;
    set('trap-lockdown', ldl('west'), C.lockdown, this.lockdownUsed || !live);
    set('trap-lockdown-e', ldl('east'), C.lockdown, this.lockdownUsed || !live);
    set('trap-blackout', this.blackoutUsed ? (this.blackoutT > 0 ? `BLACKOUT ${Math.ceil(this.blackoutT)}s` : 'BLACKOUT USED') : 'BLACKOUT ×1', C.blackout, this.blackoutUsed || !live);
    set('trap-tripwire', this.placing === 'trip' ? 'CLICK A CORRIDOR…' : prep ? `TRIPWIRE ${Math.min(this.prepTrips, this._prepTripMax)}/${this._prepTripMax} FREE` : `TRIPWIRE ${nTrip}/${this._tripMax}`,
      prep ? 0 : C.tripwire, this.phase === 'loadout' || (prep && this.prepTrips >= this._prepTripMax));
    $('trap-tripwire').classList.toggle('active', this.placing === 'trip');
    const twh = `BEAM: ${this.twHeight === 'high' ? 'HIGH ▔' : 'LOW ▁'}`;
    if ($('trap-twh').textContent !== twh) $('trap-twh').textContent = twh;
    $('trap-twh').disabled = this.phase === 'loadout' || this.over;
    $('trap-backup').classList.toggle('hidden', !this._hasItem('backup'));
    set('trap-backup', this.backupUsed ? (this.backupT > 0 ? `BACKUP ${Math.ceil(this.backupT)}s` : 'BACKUP USED') : 'BACKUP GUARD ×1', C.backup, this.backupUsed || !live);
    $('trap-sensor').classList.toggle('hidden', !this._hasItem('sensor'));
    set('trap-sensor', this.placing === 'sensor' ? 'CLICK TO PLACE…' : 'MOVE SENSOR', live ? C.sensorMove : 0, this.phase === 'loadout');
    $('trap-sensor').classList.toggle('active', this.placing === 'sensor');
    const rb = $('trap-ready');
    rb.classList.toggle('hidden', !prep);
    const rt = this.overseerPrepReady ? 'READY ✔ — START NOW' : 'READY — START ROUND';
    if (rb.textContent !== rt) rb.textContent = rt;
    const banner = $('ov-banner');
    banner.classList.toggle('show', this.banner > 0);
  }

  /** Snapshot interpolation (~100 ms in the past) — see README. */
  _interpolate(T) {
    const s = this.snaps;
    const out = { ...T };
    if (s.length < 2) return out;
    const rt = performance.now() - 100;
    let i = s.length - 1;
    while (i > 0 && s[i - 1].t > rt) i--;
    const a = s[Math.max(0, i - 1)], b = s[i];
    let k = (rt - a.t) / Math.max(1, b.t - a.t);
    k = Math.max(0, Math.min(1.5, k));
    out.x = a.x + (b.x - a.x) * k;
    out.z = a.z + (b.z - a.z) * k;
    out.y = a.y + (b.y - a.y) * Math.min(1, k);
    let dy = b.yaw - a.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    out.yaw = a.yaw + dy * Math.min(1, k);
    return out;
  }

  /**
   * Camera sees the Thief: cone + range + line of sight, and the Thief must
   * be visible: lit room, their flashlight, or (NV cameras) close range in the
   * dark / their infrared lamp at any range. Hidden = never.
   */
  _camLive(id) { return this.camOn[id] && !this.camJam[id] && this.blackoutT <= 0 && !this.camDown?.[id] && !this.camLoop?.[id]; }

  _camSees(c, T) {
    if (T.hidden) return false;
    const dx = T.x - c.x, dz = T.z - c.z, d = Math.hypot(dx, dz);
    if (d > c.range) return false;
    if (d < (T.y < 1.3 ? 2.0 : 1.5)) return false;    // right under the mount: blind spot
    let diff = Math.atan2(dz, dx) - this.camYaw[c.id];
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    if (Math.abs(diff) > THREE.MathUtils.degToRad(c.fov / 2)) return false;
    if (losBlocked(c.x, c.z, T.x, T.z, this.doorAngle, T.y < 1.3)) return false;
    const room = roomAt(T.x, T.z);
    const roomLit = this.blackoutT <= 0 && room && layout.lights.some(l => l.room === room.id && this.lights[l.id]);
    if (roomLit || T.fl) return true;
    return !!c.nv && (d < (c.nvRange || 6) || !!T.ir);
  }

  // ---------------------------------------------------------------------------
  // Blueprint drawing
  // ---------------------------------------------------------------------------
  _resizeMap() {
    const parent = this.map.parentElement;
    const pr = Math.min(window.devicePixelRatio, CFG.MAX_PIXEL_RATIO);
    const w = parent.clientWidth, h = parent.clientHeight;
    this.map.width = w * pr; this.map.height = h * pr;
    this.map.style.width = w + 'px'; this.map.style.height = h + 'px';
    this.pr = pr;
    const b = layout.bounds, pad = 1.5;
    this.scale = Math.min(w / (b.x1 - b.x0 + pad * 2), h / (b.z1 - b.z0 + pad * 2));
    this.ox = (w - (b.x1 - b.x0) * this.scale) / 2 - b.x0 * this.scale;
    this.oy = (h - (b.z1 - b.z0) * this.scale) / 2 - b.z0 * this.scale;
    this.cssW = w; this.cssH = h;
  }

  _drawMap() {
    const g = this.mctx, s = this.scale;
    const X = x => this.ox + x * s, Z = z => this.oy + z * s;
    g.setTransform(this.pr, 0, 0, this.pr, 0, 0);
    g.fillStyle = COL.bg;
    g.fillRect(0, 0, this.cssW, this.cssH);

    // Grid
    g.strokeStyle = COL.grid; g.lineWidth = 1;
    const b = layout.bounds;
    for (let x = b.x0 - 1; x <= b.x1 + 1; x += 1) {
      g.globalAlpha = x % 4 === 0 ? 1 : 0.35;
      g.beginPath(); g.moveTo(X(x), Z(b.z0 - 1)); g.lineTo(X(x), Z(b.z1 + 1)); g.stroke();
    }
    for (let z = b.z0 - 1; z <= b.z1 + 1; z += 1) {
      g.globalAlpha = z % 4 === 0 ? 1 : 0.35;
      g.beginPath(); g.moveTo(X(b.x0 - 1), Z(z)); g.lineTo(X(b.x1 + 1), Z(z)); g.stroke();
    }
    g.globalAlpha = 1;

    // Rooms
    g.font = `${Math.max(9, s * 0.32)}px "Share Tech Mono", monospace`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    for (const r of layout.rooms) {
      const lit = layout.lights.some(l => l.room === r.id && this.lights[l.id]);
      g.fillStyle = lit ? 'rgba(255,226,122,0.05)' : COL.room;
      g.fillRect(X(r.x0), Z(r.z0), (r.x1 - r.x0) * s, (r.z1 - r.z0) * s);
      if (this.selected?.type === 'room' && this.selected.id === r.id) {
        g.strokeStyle = 'rgba(255,255,255,0.6)'; g.setLineDash([6, 4]); g.lineWidth = 1.5;
        g.strokeRect(X(r.x0) + 3, Z(r.z0) + 3, (r.x1 - r.x0) * s - 6, (r.z1 - r.z0) * s - 6); g.setLineDash([]);
      }
      g.fillStyle = COL.label;
      const ly = r.corridor ? (r.z0 + r.z1) / 2 + 1.25 : r.z1 - 0.7;
      g.fillText(r.name, X((r.x0 + r.x1) / 2), Z(ly));
    }
    // Gas (warning hatch → green cloud)
    if (this.gas) {
      const r = roomById[this.gas.room];
      g.save(); g.beginPath(); g.rect(X(r.x0), Z(r.z0), (r.x1 - r.x0) * s, (r.z1 - r.z0) * s); g.clip();
      if (this.gas.phase === 'warn') {
        g.strokeStyle = `rgba(255,200,60,${0.4 + 0.3 * Math.sin(this.time * 12)})`; g.lineWidth = 3;
        for (let k = -20; k < 40; k++) { g.beginPath(); g.moveTo(X(r.x0 + k * 0.8), Z(r.z0)); g.lineTo(X(r.x0 + k * 0.8 + (r.z1 - r.z0)), Z(r.z1)); g.stroke(); }
        g.fillStyle = '#ffc83c'; g.fillText(`GAS IN ${Math.ceil(this.gas.t)}`, X((r.x0 + r.x1) / 2), Z((r.z0 + r.z1) / 2));
      } else {
        g.fillStyle = `rgba(180,255,77,${0.18 + 0.08 * Math.sin(this.time * 5)})`;
        g.fillRect(X(r.x0), Z(r.z0), (r.x1 - r.x0) * s, (r.z1 - r.z0) * s);
        g.fillStyle = COL.gas; g.fillText(`GAS ${Math.ceil(this.gas.t)}s`, X((r.x0 + r.x1) / 2), Z((r.z0 + r.z1) / 2));
      }
      g.restore(); g.lineWidth = 1;
    }
    // Ping sweep
    if (this.sonar) {
      const r = roomById[this.sonar.room];
      const cx = (r.x0 + r.x1) / 2, cz = (r.z0 + r.z1) / 2, R = Math.hypot(r.x1 - r.x0, r.z1 - r.z0) / 2;
      g.save(); g.beginPath(); g.rect(X(r.x0), Z(r.z0), (r.x1 - r.x0) * s, (r.z1 - r.z0) * s); g.clip();
      const k = Math.min(1, this.sonar.t / 0.9);
      g.strokeStyle = `rgba(125,255,158,${1 - this.sonar.t / 1.8})`; g.lineWidth = 3;
      g.beginPath(); g.arc(X(cx), Z(cz), k * R * s, 0, Math.PI * 2); g.stroke();
      g.restore(); g.lineWidth = 1;
    }
    // Furniture, floor hazards, entrances, held room
    this._drawExtrasUnder(g, X, Z, s);

    // Vents
    g.strokeStyle = 'rgba(180,255,77,0.35)';
    for (const v of layout.vents) g.strokeRect(X(v.x - 0.5), Z(v.z - 0.5), s, s);

    // Walls
    g.fillStyle = COL.wallFill; g.strokeStyle = COL.wall; g.lineWidth = 1.5;
    for (const w of wallSegments()) {
      const horiz = w.z0 === w.z1, t = 0.3;
      const x0 = w.x0 - t / 2, z0 = w.z0 - t / 2;
      const ww = horiz ? w.x1 - w.x0 + t : t, hh = horiz ? t : w.z1 - w.z0 + t;
      g.fillRect(X(x0), Z(z0), ww * s, hh * s);
      g.strokeRect(X(x0), Z(z0), ww * s, hh * s);
    }
    // Vault cage bars
    g.setLineDash([2, 3]); g.strokeStyle = 'rgba(160,200,220,0.8)'; g.lineWidth = 2;
    for (const w of barSegments()) { g.beginPath(); g.moveTo(X(w.x0), Z(w.z0)); g.lineTo(X(w.x1), Z(w.z1)); g.stroke(); }
    g.setLineDash([]); g.lineWidth = 1.5;

    // Hiding spots (the Overseer knows where they are)
    g.fillStyle = 'rgba(125,211,255,0.25)';
    for (const h of layout.hides) g.fillRect(X(h.x - 0.3), Z(h.z - 0.3), 0.6 * s, 0.6 * s);

    // Camera cones
    for (const c of layout.cameras) {
      const on = this._camLive(c.id), yaw = this.camYaw[c.id];
      const half = THREE.MathUtils.degToRad(c.fov / 2);
      if (on) {
        g.fillStyle = this.seenBy.includes(c.id) ? 'rgba(255,90,90,0.15)' : 'rgba(125,255,158,0.06)';
        g.beginPath(); g.moveTo(X(c.x), Z(c.z));
        g.arc(X(c.x), Z(c.z), c.range * s, yaw - half, yaw + half); g.closePath(); g.fill();
      }
      g.fillStyle = on ? COL.cam : '#555';
      g.save(); g.translate(X(c.x), Z(c.z)); g.rotate(yaw);
      g.fillRect(-0.3 * s, -0.18 * s, 0.5 * s, 0.36 * s);
      g.beginPath(); g.moveTo(0.2 * s, 0); g.lineTo(0.45 * s, -0.2 * s); g.lineTo(0.45 * s, 0.2 * s); g.fill();
      g.restore();
      g.fillStyle = on ? COL.cam : '#777';
      g.font = `${Math.max(9, s * 0.28)}px monospace`;
      g.fillText(c.id + (c.nv ? ' NV' : '') + (this.camSweep[c.id] ? ' ⟲' : '') + (this.camJam[c.id] ? ' JAM' : ''), X(c.x - (c.x > 30 ? 0.9 : -0.9)), Z(c.z + (c.z < 7 ? 0.75 : -0.75)));
    }

    // Sensors
    for (const s0 of layout.sensors) {
      if (s0.mobile && !this.msensor.on) continue;
      const se = s0.mobile ? { ...s0, x: this.msensor.x, z: this.msensor.z } : s0;
      const dead = !this._sensorPowered(s0.id) || this.blackoutT > 0;
      g.strokeStyle = dead ? 'rgba(120,120,120,0.35)' : 'rgba(255,184,77,0.35)'; g.setLineDash([2, 4]);
      g.beginPath(); g.arc(X(se.x), Z(se.z), se.r * s, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
      g.fillStyle = dead ? '#666' : COL.sensor;
      g.font = `${Math.max(8, s * 0.24)}px monospace`;
      g.fillText(s0.id + (dead ? ' ✕' : ''), X(se.x), Z(se.z + 0.45));
      g.beginPath(); g.arc(X(se.x), Z(se.z), 0.15 * s, 0, Math.PI * 2); g.fill();
    }
    // Tripwires
    for (const id in this.tripwires) {
      const t = this.tripwires[id];
      g.strokeStyle = COL.trip; g.lineWidth = 2; g.setLineDash([5, 3]);
      g.beginPath(); g.moveTo(X(t.x0), Z(t.z0)); g.lineTo(X(t.x1), Z(t.z1)); g.stroke(); g.setLineDash([]);
      g.fillStyle = COL.trip; g.font = `${Math.max(9, s * 0.26)}px monospace`;
      g.fillText(`${id} ${t.h === 'high' ? 'HI' : 'LO'}`, X((t.x0 + t.x1) / 2 + 0.5), Z((t.z0 + t.z1) / 2));
      g.lineWidth = 1;
    }
    // Tripwire placement preview
    if (this.placing && this.mouse) {
      const seg = tripwireAt(this.mouse.x, this.mouse.z);
      g.strokeStyle = seg ? 'rgba(255,48,48,0.8)' : 'rgba(255,48,48,0.3)'; g.lineWidth = 2;
      if (seg) { g.beginPath(); g.moveTo(X(seg.x0), Z(seg.z0)); g.lineTo(X(seg.x1), Z(seg.z1)); g.stroke(); }
      else { g.beginPath(); g.arc(X(this.mouse.x), Z(this.mouse.z), 6, 0, Math.PI * 2); g.stroke(); }
      g.lineWidth = 1;
    }

    // Lights
    for (const l of layout.lights) {
      const on = this.lights[l.id];
      if (on) {
        const grad = g.createRadialGradient(X(l.x), Z(l.z), 0, X(l.x), Z(l.z), 2.5 * s);
        grad.addColorStop(0, 'rgba(255,226,122,0.18)'); grad.addColorStop(1, 'rgba(255,226,122,0)');
        g.fillStyle = grad; g.beginPath(); g.arc(X(l.x), Z(l.z), 2.5 * s, 0, Math.PI * 2); g.fill();
      }
      g.fillStyle = on ? COL.lightOn : COL.lightOff;
      g.beginPath(); g.arc(X(l.x), Z(l.z), 0.22 * s, 0, Math.PI * 2); g.fill();
    }
    // Breakers
    for (const br of layout.breakers) {
      const anyOn = layout.lights.filter(l => l.breaker === br.id).some(l => this.lights[l.id]);
      g.fillStyle = anyOn ? '#ffe27a' : '#553';
      g.fillRect(X(br.x - 0.35), Z(br.z - 0.35), 0.7 * s, 0.7 * s);
      g.fillStyle = '#000'; g.font = `bold ${Math.max(9, s * 0.4)}px monospace`;
      g.fillText(br.id, X(br.x), Z(br.z + 0.03));
    }

    // Doors
    for (const d of layout.doors) {
      const a = this.doorAngle[d.id], locked = this.locks[d.id];
      const h = doorHinge(d), dir = doorDir(d, a);
      const reinf = this.reinforced === d.id;
      g.lineWidth = Math.max(2, s * (reinf ? 0.22 : 0.12));
      if (d.bars) g.setLineDash([3, 2]);
      const stale = this._drawDoorKnown(g, d, X, Z, s, reinf ? '#ff9a3d' : locked ? COL.locked : COL.door);
      g.setLineDash([]);
      g.font = `${Math.max(9, s * 0.28)}px monospace`;
      g.fillStyle = reinf ? '#ff9a3d' : locked ? COL.locked : COL.door;
      if (this.world.doors[d.id]?.keycard) { g.fillStyle = '#ff4d4d'; g.fillRect(X(d.x) - 3, Z(d.z) - 3, 6, 6); g.fillStyle = locked ? COL.locked : COL.door; }
      const off = d.axis === 'x' ? { x: 0, z: -0.55 } : { x: 0.6, z: -0.6 };
      g.fillText(d.id + (reinf ? ' ▣' : locked ? ' ⊠' : '') + (stale && !locked ? ' ?' : ''), X(d.x + off.x), Z(d.z + off.z));
      if (this.lockCooldown[d.id] > 0) {
        g.fillStyle = 'rgba(255,77,77,0.6)';
        g.fillText(Math.ceil(this.lockCooldown[d.id]) + 's', X(d.x - off.x), Z(d.z - off.z + 0.1));
      }
      g.lineWidth = 1;
    }

    // Guards (always visible: they're yours) + view cones
    for (const G of this.guards) {
    if (!G.active) continue;
    g.fillStyle = G.state === 'chase' ? 'rgba(255,60,40,0.18)' : 'rgba(255,138,61,0.10)';
    g.beginPath(); g.moveTo(X(G.x), Z(G.z)); g.arc(X(G.x), Z(G.z), 8 * s, G.yaw - 0.61, G.yaw + 0.61); g.closePath(); g.fill();
    g.fillStyle = COL.guard;
    g.beginPath(); g.arc(X(G.x), Z(G.z), 0.32 * s, 0, Math.PI * 2); g.fill();
    g.strokeStyle = COL.guard; g.lineWidth = 2;
    g.beginPath(); g.moveTo(X(G.x), Z(G.z)); g.lineTo(X(G.x + Math.cos(G.yaw) * 0.8), Z(G.z + Math.sin(G.yaw) * 0.8)); g.stroke();
    g.font = `bold ${Math.max(9, s * 0.26)}px monospace`;
    const what = G.activity ? (G.activity.arrived ? { coffee: 'COFFEE ☕', toilet: 'TOILET', phone: 'ON PHONE' }[G.activity.kind] : `→ ${G.activity.kind.toUpperCase()}`) : G.state.toUpperCase();
    g.fillText(`${G.name} · ${what}${G.id && this.backupT > 0 ? ' ' + Math.ceil(this.backupT) + 's' : ''}`, X(G.x), Z(G.z - 0.75));
    if (G.vigilance < 0.6 && this.live) { g.fillStyle = 'rgba(255,138,61,0.55)'; g.fillText('drowsy', X(G.x), Z(G.z + 0.95)); }
    if (G.path.length && G.state !== 'patrol') {
      g.setLineDash([2, 4]); g.strokeStyle = 'rgba(255,138,61,0.5)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(X(G.x), Z(G.z)); for (const p of G.path) g.lineTo(X(p.x), Z(p.z)); g.stroke(); g.setLineDash([]);
    }
    g.lineWidth = 1;
    }

    // Sensor / noise / ping pings
    this.pings = this.pings.filter(p => this.time - p.t < (p.dur || CFG.SENSOR_PING_TIME));
    for (const p of this.pings) {
      const dur = p.dur || CFG.SENSOR_PING_TIME, k = (this.time - p.t) / dur;
      for (let ring = 0; ring < 2; ring++) {
        const rr = ((k * 3 + ring * 0.5) % 1) * 2.2 * s;
        g.strokeStyle = p.color; g.globalAlpha = (1 - k) * (1 - rr / (2.2 * s)); g.lineWidth = 2;
        g.beginPath(); g.arc(X(p.x), Z(p.z), rr, 0, Math.PI * 2); g.stroke();
      }
      g.globalAlpha = 1 - k; g.fillStyle = p.color;
      g.font = `bold ${Math.max(9, s * 0.3)}px monospace`;
      g.fillText(p.label, X(p.x), Z(p.z - 0.9));
      g.globalAlpha = 1; g.lineWidth = 1;
    }

    // No Thief marker: this is a building-management terminal. Camera nodes,
    // sensor nodes and radio reports say WHERE something is, never a dot.
    this._drawRealism(g, X, Z, s);

    // Selection / hover highlight (point objects)
    const hl = (sel, color) => {
      if (!sel || sel.type === 'room') return;
      let p = null;
      if (sel.type === 'door') p = doorById[sel.id];
      if (sel.type === 'camera') p = layout.cameras.find(c => c.id === sel.id);
      if (sel.type === 'breaker') p = layout.breakers.find(c => c.id === sel.id);
      if (sel.type === 'tripwire' && this.tripwires[sel.id]) { const t = this.tripwires[sel.id]; p = { x: (t.x0 + t.x1) / 2, z: (t.z0 + t.z1) / 2 }; }
      if (!p) return;
      g.strokeStyle = color; g.lineWidth = 1.5;
      const r = 0.8 * s + (sel === this.selected ? Math.sin(this.time * 6) * 2 : 0);
      g.strokeRect(X(p.x) - r, Z(p.z) - r, r * 2, r * 2);
      g.lineWidth = 1;
    };
    hl(this.hover, 'rgba(255,255,255,0.4)');
    hl(this.selected, COL.sel);
    this._drawExtrasOver(g, X, Z, s);
  }

  /** AUDIO INTERCEPT: waveform + level bar. */
  _drawMeter() {
    const c = this.icpt, g = this.ictx;
    const w = c.width, h = c.height;
    g.fillStyle = '#010a06'; g.fillRect(0, 0, w, h);
    const { level, wave } = audio.interceptReadout();
    g.strokeStyle = '#3dff7a'; g.lineWidth = 1.5; g.beginPath();
    const step = wave.length / w;
    for (let x = 0; x < w; x++) {
      const v = (wave[(x * step) | 0] - 128) / 128;
      const y = h * 0.42 + v * h * 0.38 * 2.5;
      x ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.stroke();
    g.fillStyle = '#062';
    g.fillRect(0, h - 10, w, 10);
    g.fillStyle = level > 0.7 ? '#ff5a5a' : level > 0.35 ? '#ffd34d' : '#3dff7a';
    g.fillRect(0, h - 10, w * level, 10);
  }
}

// Phases, prep, drone, blackout, sweeps, silent alarm, backup guard, scoring.
// (defineProperties, not assign: the mixin has getters.)
Object.defineProperties(Overseer.prototype, Object.getOwnPropertyDescriptors(OverseerExtras));
// Alert level, check-ins, monitoring centre, the night's schedule, evidence.
Object.defineProperties(Overseer.prototype, Object.getOwnPropertyDescriptors(SecuritySystem));
// The SCADA/BMS layer: PiP feeds, radio lag, NPCs, HVAC, dB meters, evidence, commands.
Object.defineProperties(Overseer.prototype, Object.getOwnPropertyDescriptors(OverseerRealism));
