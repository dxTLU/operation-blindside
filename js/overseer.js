// =============================================================================
// overseer.js — the Overseer: a retro blueprint terminal (2D canvas).
//   * Draws the floor plan from the same `layout` data the 3D world uses.
//   * Fog of war: the Thief is only revealed by camera feeds, sensor pings
//     and the AUDIO INTERCEPT (their mic + breathing).
//   * Controls: lights, circuit breakers, door deadbolts, cameras, traps.
//   * Camera feeds: the real 3D world rendered from each camera into a tiny
//     160x120 render target, then degraded (noise, desaturation, 2 fps).
//   * Host-authoritative rules: gas kill, trapped-in-a-room kill.
// =============================================================================
import * as THREE from 'three';
import { buildWorld, layout, roomAt, roomById, doorById, wallSegments, segmentBlocked, doorHinge, doorDir, DOOR_W } from './world.js';
import { audio } from './audio.js';
import { MSG, CFG, clamp, lerp, damp, toast, showEndScreen } from './state.js';

const FEED_W = 160, FEED_H = 120;
const COL = {
  bg: '#02070d', grid: 'rgba(40,120,160,0.10)', wall: '#5fe1ff', wallFill: 'rgba(95,225,255,0.18)',
  room: 'rgba(95,225,255,0.035)', label: 'rgba(140,235,255,0.55)', door: '#5fe1ff', locked: '#ff4d4d',
  lightOn: '#ffe27a', lightOff: '#4b4b3a', cam: '#7dff9e', sensor: '#ffb84d', sel: '#ffffff',
  thief: '#ffffff', ping: '#ff5a5a', loot: '#ffd34d',
};

export class Overseer {
  constructor({ net = null } = {}) {
    this.net = net;
    this.connected = false;
    this.round = 1;             // bumps on NEW ROUND so a rejoining Thief can catch up
    this._initState();
    this.selected = null;

    document.getElementById('overseer').classList.remove('hidden');
    this.map = document.getElementById('blueprint');
    this.mctx = this.map.getContext('2d');
    this.icpt = document.getElementById('icpt');
    this.ictx = this.icpt.getContext('2d');

    this._buildFeeds();
    this._bindUI();
    new ResizeObserver(() => this._resizeMap()).observe(this.map.parentElement);
    this._resizeMap();

    this.log('TERMINAL ONLINE. Building systems nominal.');
    this.log('Click a door, light, breaker or camera on the map to control it.');
    this._loop = this._loop.bind(this);
    this.last = performance.now();
    requestAnimationFrame(this._loop);
  }

  /** All per-round, authoritative state (called at start and on NEW ROUND). */
  _initState() {
    this.over = false;
    this.result = null;         // 'thief' | 'overseer' once the round ends
    this.time = 0;
    this.doorAngle = {}; this.locks = {}; this.lockCooldown = {};
    for (const d of layout.doors) { this.doorAngle[d.id] = 0; this.locks[d.id] = false; this.lockCooldown[d.id] = 0; }
    this.doorOpenState = {};
    this.lights = {}; for (const l of layout.lights) this.lights[l.id] = true;
    this.camOn = {}; for (const c of layout.cameras) this.camOn[c.id] = true;
    this.cooldowns = { alarm: 0, gas: 0 };
    this.lockdownUsed = false; this.lockdownTime = 0; this.lockdownDoors = [];
    this.gasTime = 0; this.gasInRoom = 0; this.trappedTime = 0;
    this.thief = null;          // latest pos message (hidden from the map!)
    this.snaps = [];            // recent positions for smooth interpolation
    this.view = null;           // interpolated Thief pose (what we draw)
    this.doorTarget = {};       // latest door angles from the Thief (smoothed into doorAngle)
    this.seenBy = [];           // camera ids currently seeing the Thief
    this.lastSeen = null;       // { x, z, t }
    this.pings = [];            // { x, z, t, label, color }
    this.lootState = {}; for (const l of layout.loot) this.lootState[l.id] = 'home';
  }

  /** NEW ROUND: reset everything and tell the Thief to do the same. */
  newRound() {
    this.round++;
    this._initState();
    for (const id in this.world.doors) { this.world.setDoorLocked(id, false); this.world.setDoorAngle(id, 0); }
    for (const id in this.world.lights) this.world.setLight(id, true);
    this.world.alarm.active = 0;
    this.proxy.body.visible = false;
    document.getElementById('endscreen').classList.add('hidden');
    document.getElementById('log').innerHTML = '';
    this.log('NEW ROUND. Systems reset. The intruder is back at the entrance.', 'warn');
    this.send({ t: MSG.RESTART, round: this.round });
    this._renderSelection();
  }

  _welcome() {
    return { t: MSG.WELCOME, round: this.round, lights: { ...this.lights }, locks: { ...this.locks }, over: this.result };
  }

  // ---------------------------------------------------------------------------
  // Camera feeds: a hidden 3D copy of the building + a stand-in Thief body.
  // ---------------------------------------------------------------------------
  _buildFeeds() {
    const offscreen = document.createElement('canvas');
    offscreen.width = FEED_W; offscreen.height = FEED_H;
    this.renderer = new THREE.WebGLRenderer({ canvas: offscreen, antialias: false });
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(FEED_W, FEED_H, false);
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x000000);
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.02));
    this.world = buildWorld(this.scene, { shadows: false });

    // Thief stand-in: pale capsule + head + their flashlight.
    const body = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.8 });
    const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.22, 1.2, 10), mat);
    torso.position.y = 0.85; body.add(torso);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8), mat);
    head.position.y = 1.6; body.add(head);
    const spot = new THREE.SpotLight(0xffffff, 90, 25, 0.4, 0.6, 2);
    spot.position.set(0.18, 1.45, 0); body.add(spot);
    spot.target.position.set(0.18, 1.3, -5); body.add(spot.target);
    body.visible = false;
    this.scene.add(body);
    this.proxy = { body, spot };

    this.rt = new THREE.WebGLRenderTarget(FEED_W, FEED_H);
    this.pixels = new Uint8Array(FEED_W * FEED_H * 4);

    // One camera + one little 2D canvas per security camera.
    const wrap = document.getElementById('ov-cams');
    this.feeds = layout.cameras.map((c, i) => {
      const hf = THREE.MathUtils.degToRad(c.fov);
      const vfov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(hf / 2) / (FEED_W / FEED_H)));
      const cam = new THREE.PerspectiveCamera(vfov, FEED_W / FEED_H, 0.1, 40);
      // Start just in front of the lens so the camera doesn't see its own housing.
      cam.position.set(c.x + Math.cos(c.yaw) * 0.4, c.y - 0.1, c.z + Math.sin(c.yaw) * 0.4);
      cam.lookAt(cam.position.x + Math.cos(c.yaw), cam.position.y - 0.35, cam.position.z + Math.sin(c.yaw));
      const box = document.createElement('div');
      box.className = 'feed';
      box.innerHTML = `<canvas width="${FEED_W}" height="${FEED_H}"></canvas><div class="feed-label">${c.name}</div><div class="feed-rec">● LIVE</div>`;
      box.addEventListener('click', () => this.select({ type: 'camera', id: c.id }));
      wrap.appendChild(box);
      const canvas = box.querySelector('canvas');
      return { def: c, cam, box, ctx: canvas.getContext('2d'), img: new ImageData(FEED_W, FEED_H), next: i * 0.17 };
    });
  }

  _renderFeed(f) {
    const ctx = f.ctx, img = f.img, d = img.data;
    if (!this.camOn[f.def.id]) {
      // NO SIGNAL: pure static + text
      for (let i = 0; i < d.length; i += 4) { const v = Math.random() * 90; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
      ctx.putImageData(img, 0, 0);
      ctx.fillStyle = '#000'; ctx.fillRect(30, 50, 100, 20);
      ctx.fillStyle = '#ff5a5a'; ctx.font = 'bold 12px monospace'; ctx.textAlign = 'center';
      ctx.fillText('NO SIGNAL', 80, 64);
      return;
    }
    this.renderer.setRenderTarget(this.rt);
    this.renderer.render(this.scene, f.cam);
    this.renderer.readRenderTargetPixels(this.rt, 0, 0, FEED_W, FEED_H, this.pixels);
    this.renderer.setRenderTarget(null);
    const nv = f.def.nv;
    const gain = nv ? 8.0 : 4.0, noiseAmt = nv ? 70 : 34;
    const src = this.pixels;
    for (let y = 0; y < FEED_H; y++) {
      const sy = FEED_H - 1 - y; // WebGL rows are bottom-up
      const scan = y % 2 ? 0.8 : 1;
      for (let x = 0; x < FEED_W; x++) {
        const si = (sy * FEED_W + x) * 4, di = (y * FEED_W + x) * 4;
        // Linear -> rough display value, desaturated
        let l = (src[si] * 0.3 + src[si + 1] * 0.59 + src[si + 2] * 0.11) / 255;
        l = Math.pow(Math.min(1, l * gain), 0.5) * 255;
        l = (l + (Math.random() - 0.5) * noiseAmt) * scan;
        if (nv) { d[di] = l * 0.55; d[di + 1] = l; d[di + 2] = l * 0.6; }
        else { d[di] = l * 0.85; d[di + 1] = l * 0.92; d[di + 2] = l; }
        d[di + 3] = 255;
      }
    }
    // Occasional rolling bad line
    const bad = (Math.random() * FEED_H) | 0;
    for (let x = 0; x < FEED_W; x++) { const i = (bad * FEED_W + x) * 4; d[i] = d[i + 1] = d[i + 2] = 200; }
    ctx.putImageData(img, 0, 0);
  }

  // ---------------------------------------------------------------------------
  // UI wiring
  // ---------------------------------------------------------------------------
  _bindUI() {
    this.map.addEventListener('click', e => {
      const r = this.map.getBoundingClientRect();
      const wx = (e.clientX - r.left - this.ox) / this.scale;
      const wz = (e.clientY - r.top - this.oy) / this.scale;
      this.select(this._hitTest(wx, wz));
    });
    this.map.addEventListener('mousemove', e => {
      const r = this.map.getBoundingClientRect();
      const wx = (e.clientX - r.left - this.ox) / this.scale;
      const wz = (e.clientY - r.top - this.oy) / this.scale;
      const h = this._hitTest(wx, wz);
      this.hover = h && h.type !== 'room' ? h : null;
      this.map.style.cursor = this.hover ? 'pointer' : 'crosshair';
    });
    document.getElementById('trap-alarm').onclick = () => this.trap('alarm');
    document.getElementById('trap-gas').onclick = () => this.trap('gas');
    document.getElementById('trap-lockdown').onclick = () => this.trap('lockdown');
    // Keyboard shortcuts for the selection panel
    window.addEventListener('keydown', e => {
      if (e.code !== 'Space' || !this.selected) return;
      e.preventDefault();                      // stop the focused button "clicking" too
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      this._primaryAction?.();
    });
  }

  _hitTest(x, z) {
    const near = (ax, az, r) => Math.hypot(x - ax, z - az) < r;
    for (const d of layout.doors) if (near(d.x, d.z, 1.0)) return { type: 'door', id: d.id };
    for (const c of layout.cameras) if (near(c.x, c.z, 0.9)) return { type: 'camera', id: c.id };
    for (const b of layout.breakers) if (near(b.x, b.z, 0.6)) return { type: 'breaker', id: b.id };
    for (const l of layout.lights) if (near(l.x, l.z, 0.8)) return { type: 'light', id: l.id };
    const room = roomAt(x, z);
    if (room) {
      const light = layout.lights.find(l => l.room === room.id);
      if (light) return { type: 'light', id: light.id };
      return { type: 'room', id: room.id };
    }
    return null;
  }

  select(sel) {
    this.selected = sel;
    audio.blip(1200, 0.03, 0.03);
    this._renderSelection();
  }

  /** Builds the contextual buttons for the selected object. */
  _renderSelection() {
    const body = document.getElementById('ov-select-body');
    const s = this.selected;
    if (!s) { body.innerHTML = '<p class="dim">Nothing selected.<br>Click a door, light, breaker or camera.</p>'; return; }
    let html = '', act = null;
    if (s.type === 'door') {
      const d = doorById[s.id], locked = this.locks[s.id], cd = this.lockCooldown[s.id];
      html = `<div class="sel-name">${d.id} · ${d.name}</div>
        <div class="dim">Deadbolt: <b class="${locked ? 'red' : ''}">${locked ? 'LOCKED' : 'UNLOCKED'}</b> · ${this.doorAngle[s.id] > 3 ? 'OPEN ' + Math.round(this.doorAngle[s.id]) + '°' : 'CLOSED'}</div>
        <button class="btn" id="sel-act" ${cd > 0 || this.lockdownTime > 0 ? 'disabled' : ''}>${locked ? 'UNLOCK' : 'LOCK'}${cd > 0 ? ` (${Math.ceil(cd)}s)` : ''}</button>`;
      act = () => this.setLock(s.id, !locked);
    } else if (s.type === 'light') {
      const l = layout.lights.find(x => x.id === s.id), on = this.lights[s.id];
      html = `<div class="sel-name">${l.id} · LIGHT: ${roomById[l.room].name}</div>
        <div class="dim">Circuit ${l.breaker} · ${on ? 'ON' : 'OFF'}</div>
        <button class="btn" id="sel-act">${on ? 'LIGHT OFF' : 'LIGHT ON'}</button>`;
      act = () => this.setLight(s.id, !on);
    } else if (s.type === 'breaker') {
      const b = layout.breakers.find(x => x.id === s.id);
      const ids = layout.lights.filter(l => l.breaker === b.id).map(l => l.id);
      const anyOn = ids.some(id => this.lights[id]);
      html = `<div class="sel-name">${b.name}</div>
        <div class="dim">Feeds ${ids.join(', ')}</div>
        <button class="btn" id="sel-act">${anyOn ? 'KILL CIRCUIT' : 'RESTORE CIRCUIT'}</button>`;
      act = () => { ids.forEach(id => this.setLight(id, !anyOn, true)); this.log(`${b.name} ${anyOn ? 'KILLED' : 'RESTORED'}`); };
    } else if (s.type === 'camera') {
      const c = layout.cameras.find(x => x.id === s.id), on = this.camOn[s.id];
      html = `<div class="sel-name">${c.name}</div>
        <div class="dim">${c.nv ? 'Night vision · ' : 'Needs light · '}${on ? 'ONLINE' : 'OFFLINE'}</div>
        <button class="btn" id="sel-act">${on ? 'CAMERA OFF' : 'CAMERA ON'}</button>`;
      act = () => { this.camOn[s.id] = !on; this.log(`${c.name} ${on ? 'offline' : 'online'}`); };
    } else {
      html = `<div class="sel-name">${roomById[s.id].name}</div><div class="dim">No controllable systems.</div>`;
    }
    body.innerHTML = html + (act ? '<div class="dim small">[SPACE] = button</div>' : '');
    const btn = document.getElementById('sel-act');
    this._primaryAction = () => { if (btn && !btn.disabled && act && !this.over) { act(); this._renderSelection(); } };
    if (btn) btn.onclick = this._primaryAction;
    this._selKey = this._selectionKey();
  }

  _selectionKey() {
    const s = this.selected; if (!s) return '';
    return JSON.stringify([s, this.locks[s.id], Math.ceil(this.lockCooldown[s.id] || 0), this.lights[s.id], this.camOn[s.id],
      Math.round(this.doorAngle[s.id] || 0) > 3, this.lockdownTime > 0, layout.lights.map(l => this.lights[l.id])]);
  }

  // ---------------------------------------------------------------------------
  // Actions (Overseer -> Thief)
  // ---------------------------------------------------------------------------
  send(msg) { if (this.net) this.net.send(msg); }

  setLight(id, on, quiet = false) {
    this.lights[id] = on;
    this.world.setLight(id, on);
    this.send({ t: MSG.LIGHT, id, on });
    audio.blip(on ? 660 : 330, 0.04, 0.06);
    if (!quiet) this.log(`Light ${id} (${roomById[layout.lights.find(l => l.id === id).room].name}) ${on ? 'ON' : 'OFF'}`);
  }

  setLock(id, locked, { force = false } = {}) {
    if (!force && this.lockCooldown[id] > 0) return;
    this.locks[id] = locked;
    if (!force) this.lockCooldown[id] = CFG.LOCK_COOLDOWN;
    this.world.setDoorLocked(id, locked);
    this.send({ t: MSG.LOCK, id, locked });
    audio.blip(locked ? 220 : 520, 0.05, 0.1);
    if (!force) this.log(`Door ${id} ${locked ? 'LOCKED' : 'unlocked'}`);
  }

  trap(id) {
    if (this.over) return;
    if (id === 'alarm') {
      if (this.cooldowns.alarm > 0) return;
      this.cooldowns.alarm = CFG.ALARM_COOLDOWN;
      this.world.alarm.active = 5;
      this.log('ALARM triggered.', 'warn');
    } else if (id === 'gas') {
      if (this.cooldowns.gas > 0) return;
      this.cooldowns.gas = CFG.GAS_COOLDOWN;
      this.gasTime = CFG.GAS_DURATION; this.gasInRoom = 0;
      this.log('GAS VENT open in VENT ROOM.', 'warn');
    } else if (id === 'lockdown') {
      if (this.lockdownUsed) return;
      this.lockdownUsed = true;
      this.lockdownTime = CFG.LOCKDOWN_DURATION;
      this.lockdownDoors = layout.doors.filter(d => !this.locks[d.id]).map(d => d.id);
      this.lockdownDoors.forEach(d => this.setLock(d, true, { force: true }));
      this.log('LOCKDOWN — all doors sealed for 10 s.', 'warn');
    }
    this.send({ t: MSG.TRAP, id });
    audio.blip(180, 0.08, 0.25);
  }

  // ---------------------------------------------------------------------------
  // Messages from the Thief
  // ---------------------------------------------------------------------------
  handleMessage(m) {
    switch (m.t) {
      case MSG.HELLO:
        this.log('THIEF SIGNAL ACQUIRED. Bug is live.', 'warn');
        this.send(this._welcome());
        break;
      case MSG.POS:
        this.thief = m;
        this.snaps.push({ t: performance.now(), x: m.x, y: m.y, z: m.z, yaw: m.yaw });
        if (this.snaps.length > 30) this.snaps.shift();
        if (!this.connected) this.connected = true;
        break;
      case MSG.DOOR: {
        const a = clamp(+m.angle || 0, 0, CFG.DOOR_MAX_ANGLE); // clamp on receive too
        if (!doorById[m.id]) break;
        this.doorTarget[m.id] = a;   // smoothed toward in _update
        const wasOpen = this.doorOpenState[m.id];
        if (!wasOpen && a > 8) { this.doorOpenState[m.id] = true; this.log(`Door ${m.id} opened`); }
        else if (wasOpen && a < 2) { this.doorOpenState[m.id] = false; this.log(`Door ${m.id} closed`); }
        break;
      }
      case MSG.SENSOR: {
        const s = layout.sensors.find(x => x.id === m.id);
        if (s) {
          this.pings.push({ x: s.x, z: s.z, t: this.time, label: s.kind === 'motion' ? 'MOTION' : 'SOUND', color: COL.ping });
          this.log(s.name.replace(':', ' tripped:'), 'warn');
          audio.blip(1500, 0.06, 0.05);
        } else if (m.kind === 'noise' && Number.isFinite(m.x)) {
          const room = roomAt(m.x, m.z);
          const what = m.id.startsWith('creak') ? `Creak at door ${m.id.split(':')[1]}` :
            m.id.startsWith('rattle') ? `Handle rattled on ${m.id.split(':')[1]}` :
            m.id === 'drop' ? 'Heavy impact' : 'Footsteps';
          this.pings.push({ x: m.x, z: m.z, t: this.time, label: 'NOISE', color: COL.sensor });
          this.log(`Noise: ${what}${room ? ' — ' + room.name : ''}`);
          audio.blip(900, 0.04, 0.05);
        }
        break;
      }
      case MSG.LOOT: {
        const L = layout.loot.find(l => l.id === m.id);
        if (!L) break;
        this.lootState[m.id] = m.state;
        if (m.state === 'held') this.log(`VAULT: ${L.name} REMOVED FROM PLINTH`, 'warn');
        if (m.state === 'dropped') this.log(`${L.name} dropped somewhere.`);
        break;
      }
      case MSG.EXTRACT:
        this.result = 'thief';
        this._end('THIEF ESCAPED', 'The loot left the building. THIEF WINS.');
        break;
    }
  }

  _end(title, sub) {
    if (this.over) return;
    this.over = true;
    showEndScreen(title, sub);
  }

  onDisconnect() {
    this.connected = false;
    document.getElementById('icpt-status').textContent = 'NO CARRIER — THIEF OFFLINE';
  }

  log(text, cls = '') {
    const el = document.getElementById('log');
    const line = document.createElement('div');
    const t = this.time;
    const stamp = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    line.className = cls;
    line.textContent = `[${stamp}] ${text}`;
    el.prepend(line);
    while (el.children.length > 60) el.lastChild.remove();
  }

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------
  _loop(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.time += dt;
    this._update(dt);
    this._drawMap();
    this._drawMeter();
    requestAnimationFrame(this._loop);
  }

  _update(dt) {
    // Cooldowns
    for (const id in this.lockCooldown) this.lockCooldown[id] = Math.max(0, this.lockCooldown[id] - dt);
    this.cooldowns.alarm = Math.max(0, this.cooldowns.alarm - dt);
    this.cooldowns.gas = Math.max(0, this.cooldowns.gas - dt);
    this._updateTrapButtons();
    if (this._selectionKey() !== this._selKey) this._renderSelection();

    // Lockdown expiry
    if (this.lockdownTime > 0) {
      this.lockdownTime -= dt;
      if (this.lockdownTime <= 0) {
        this.lockdownDoors.forEach(id => this.setLock(id, false, { force: true }));
        this.log('Lockdown lifted.');
      }
    }

    // Doors glide to the angles the Thief reports (10 Hz -> smooth)
    for (const id in this.doorTarget) {
      const cur = this.doorAngle[id], tgt = this.doorTarget[id];
      if (Math.abs(cur - tgt) < 0.05) continue;
      this.doorAngle[id] = cur + (tgt - cur) * damp(14, dt);
      this.world.setDoorAngle(id, this.doorAngle[id]);
    }

    // Thief stand-in for the camera feeds + who can see them.
    // T = latest network data (rules), V = smoothly interpolated pose (visuals).
    const T = this.thief;
    const V = this.view = T ? this._interpolate(T) : null;
    this.seenBy = [];
    if (T) {
      this.proxy.body.visible = true;
      this.proxy.body.position.set(V.x, 0, V.z);
      this.proxy.body.rotation.y = V.yaw;
      this.proxy.body.scale.y = lerp(this.proxy.body.scale.y, T.y < 1.3 ? 0.65 : 1, damp(8, dt));
      this.proxy.spot.visible = !!T.fl;
      for (const c of layout.cameras) if (this.camOn[c.id] && this._camSees(c, V)) this.seenBy.push(c.id);
      if (this.seenBy.length) {
        if (!this.lastSeen || this.time - this.lastSeen.t > 4) this.log(`VISUAL: Intruder on ${this.seenBy.join(', ')}`, 'warn');
        this.lastSeen = { x: V.x, z: V.z, t: this.time };
      }
      // Audio intercept loudness follows panic/sprinting
      audio.setInterceptLevel(T.panic || 0, !!T.sprinting);
      audio.interceptFallbackBreath(dt, T.panic || 0, !!T.sprinting);
    }

    // ---- Host rules: can the Thief be caught? ----
    if (T && !this.over) {
      const room = roomAt(T.x, T.z);
      // Gas: stay in the vent room for 6 s while gas is active.
      if (this.gasTime > 0) {
        this.gasTime -= dt;
        if (room && room.id === layout.vent.room) {
          this.gasInRoom += dt;
          if (this.gasInRoom >= CFG.GAS_KILL_TIME) this._caught('Gassed in the VENT ROOM.');
        } else this.gasInRoom = 0;
      }
      // Trapped: inside a room whose doors are all locked for 20 s.
      if (room && room.id !== 'entry') {
        const doors = layout.doors.filter(d => d.rooms.includes(room.id));
        if (doors.length && doors.every(d => this.locks[d.id])) {
          this.trappedTime += dt;
          if (this.trappedTime >= CFG.TRAPPED_KILL_TIME) this._caught(`Sealed inside ${room.name}.`);
        } else this.trappedTime = 0;
      } else this.trappedTime = 0;
    }

    // Camera feeds: each refreshes at ~2 fps, staggered
    for (const f of this.feeds) {
      f.next -= dt;
      if (f.next <= 0) { f.next = 0.5; this._renderFeed(f); }
      f.box.classList.toggle('seen', this.seenBy.includes(f.def.id));
      f.box.classList.toggle('selected', this.selected?.type === 'camera' && this.selected.id === f.def.id);
    }
    this.world.update(dt, this.time);

    // Header clock
    const t = this.time;
    document.getElementById('ov-clock').textContent =
      `T+${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  }

  /**
   * Snapshot interpolation: show the Thief ~100 ms in the past, blending
   * between the two network updates around that moment. Hides jitter from
   * the 15 Hz updates and uneven network timing. Extrapolates briefly if
   * packets are late, then holds still.
   */
  _interpolate(T) {
    const s = this.snaps;
    const out = { ...T };
    if (s.length < 2) return out;
    const rt = performance.now() - 100;
    let i = s.length - 1;
    while (i > 0 && s[i - 1].t > rt) i--;
    const a = s[Math.max(0, i - 1)], b = s[i];
    let k = (rt - a.t) / Math.max(1, b.t - a.t);
    k = Math.max(0, Math.min(1.5, k));            // up to 50% extrapolation
    out.x = a.x + (b.x - a.x) * k;
    out.z = a.z + (b.z - a.z) * k;
    out.y = a.y + (b.y - a.y) * Math.min(1, k);
    let dy = b.yaw - a.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));  // shortest way round
    out.yaw = a.yaw + dy * Math.min(1, k);
    return out;
  }

  _caught(reason) {
    this.result = 'overseer';
    this.send({ t: MSG.CAUGHT });
    this.log(`TARGET NEUTRALIZED — ${reason}`, 'warn');
    this._end('TARGET NEUTRALIZED', `${reason} OVERSEER WINS.`);
  }

  /** Camera sees the Thief: in range, in the cone, line of sight, and lit. */
  _camSees(c, T) {
    const dx = T.x - c.x, dz = T.z - c.z, d = Math.hypot(dx, dz);
    if (d > c.range) return false;
    let diff = Math.atan2(dz, dx) - c.yaw;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    if (Math.abs(diff) > THREE.MathUtils.degToRad(c.fov / 2)) return false;
    if (segmentBlocked(c.x, c.z, T.x, T.z, this.doorAngle)) return false;
    const room = roomAt(T.x, T.z);
    const roomLit = room && layout.lights.some(l => l.room === room.id && this.lights[l.id]);
    return roomLit || c.nv || !!T.fl;
  }

  _updateTrapButtons() {
    const set = (id, label, cd, disabled) => {
      const b = document.getElementById(id);
      const txt = cd > 0 ? `${label} (${Math.ceil(cd)}s)` : label;
      if (b.textContent !== txt) b.textContent = txt;
      b.disabled = disabled || cd > 0 || this.over;
    };
    set('trap-alarm', 'ALARM', this.cooldowns.alarm, false);
    set('trap-gas', 'GAS VENT', this.cooldowns.gas, false);
    set('trap-lockdown', this.lockdownUsed ? (this.lockdownTime > 0 ? `LOCKDOWN ${Math.ceil(this.lockdownTime)}s` : 'LOCKDOWN USED') : 'LOCKDOWN ×1', 0, this.lockdownUsed);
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

    // Grid (1 m dots, 4 m lines)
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

    // Rooms (fill + label). Dark rooms are drawn darker.
    g.font = `${Math.max(9, s * 0.32)}px "Share Tech Mono", monospace`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    for (const r of layout.rooms) {
      const lit = layout.lights.some(l => l.room === r.id && this.lights[l.id]);
      g.fillStyle = lit ? 'rgba(255,226,122,0.05)' : COL.room;
      g.fillRect(X(r.x0), Z(r.z0), (r.x1 - r.x0) * s, (r.z1 - r.z0) * s);
      g.fillStyle = COL.label;
      const ly = r.corridor ? (r.z0 + r.z1) / 2 + 1.25 : r.z1 - 0.7;
      g.fillText(r.name, X((r.x0 + r.x1) / 2), Z(ly));
    }
    // Extraction zone
    const ex = layout.extraction;
    g.setLineDash([4, 4]); g.strokeStyle = '#3dff7a';
    g.strokeRect(X(ex.x0), Z(ex.z0), (ex.x1 - ex.x0) * s, (ex.z1 - ex.z0) * s);
    g.setLineDash([]);
    g.fillStyle = '#3dff7a'; g.fillText('EXIT', X((ex.x0 + ex.x1) / 2), Z((ex.z0 + ex.z1) / 2));

    // Gas vent
    const v = layout.vent;
    const gasOn = this.gasTime > 0;
    g.strokeStyle = gasOn ? '#b4ff4d' : 'rgba(180,255,77,0.5)';
    g.strokeRect(X(v.x - 0.7), Z(v.z - 0.7), 1.4 * s, 1.4 * s);
    for (let i = -2; i <= 2; i++) { g.beginPath(); g.moveTo(X(v.x - 0.6), Z(v.z + i * 0.25)); g.lineTo(X(v.x + 0.6), Z(v.z + i * 0.25)); g.stroke(); }
    if (gasOn) {
      g.fillStyle = `rgba(180,255,77,${0.12 + 0.06 * Math.sin(this.time * 6)})`;
      g.beginPath(); g.arc(X(v.x), Z(v.z), (2.5 + (CFG.GAS_DURATION - this.gasTime) * 0.4) * s, 0, Math.PI * 2); g.fill();
    }

    // Walls
    g.fillStyle = COL.wallFill; g.strokeStyle = COL.wall; g.lineWidth = 1.5;
    for (const w of wallSegments()) {
      const horiz = w.z0 === w.z1, t = 0.3;
      const x0 = horiz ? w.x0 - t / 2 : w.x0 - t / 2, z0 = horiz ? w.z0 - t / 2 : w.z0 - t / 2;
      const ww = horiz ? w.x1 - w.x0 + t : t, hh = horiz ? t : w.z1 - w.z0 + t;
      g.fillRect(X(x0), Z(z0), ww * s, hh * s);
      g.strokeRect(X(x0), Z(z0), ww * s, hh * s);
    }

    // Camera cones
    for (const c of layout.cameras) {
      const on = this.camOn[c.id];
      const half = THREE.MathUtils.degToRad(c.fov / 2);
      if (on) {
        g.fillStyle = this.seenBy.includes(c.id) ? 'rgba(255,90,90,0.13)' : 'rgba(125,255,158,0.06)';
        g.beginPath(); g.moveTo(X(c.x), Z(c.z));
        g.arc(X(c.x), Z(c.z), c.range * s, c.yaw - half, c.yaw + half); g.closePath(); g.fill();
      }
      g.fillStyle = on ? COL.cam : '#555';
      g.save(); g.translate(X(c.x), Z(c.z)); g.rotate(c.yaw);
      g.fillRect(-0.3 * s, -0.18 * s, 0.5 * s, 0.36 * s);
      g.beginPath(); g.moveTo(0.2 * s, 0); g.lineTo(0.45 * s, -0.2 * s); g.lineTo(0.45 * s, 0.2 * s); g.fill();
      g.restore();
      g.fillStyle = on ? COL.cam : '#777';
      g.font = `${Math.max(9, s * 0.28)}px monospace`;
      g.fillText(c.id, X(c.x), Z(c.z + (c.z < 7 ? 0.7 : -0.7)));
    }

    // Sensors
    for (const se of layout.sensors) {
      g.strokeStyle = 'rgba(255,184,77,0.35)'; g.setLineDash([2, 4]);
      g.beginPath(); g.arc(X(se.x), Z(se.z), se.r * s, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
      g.fillStyle = COL.sensor;
      g.beginPath(); g.arc(X(se.x), Z(se.z), 0.15 * s, 0, Math.PI * 2); g.fill();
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
      g.strokeStyle = on ? COL.lightOn : '#666'; g.stroke();
    }
    // Breakers
    for (const br of layout.breakers) {
      const ids = layout.lights.filter(l => l.breaker === br.id).map(l => l.id);
      const anyOn = ids.some(id => this.lights[id]);
      g.fillStyle = anyOn ? '#ffe27a' : '#553'; g.strokeStyle = '#ffe27a';
      g.fillRect(X(br.x - 0.35), Z(br.z - 0.35), 0.7 * s, 0.7 * s);
      g.fillStyle = '#000'; g.font = `bold ${Math.max(9, s * 0.4)}px monospace`;
      g.fillText(br.id, X(br.x), Z(br.z + 0.03));
    }

    // Doors
    for (const d of layout.doors) {
      const a = this.doorAngle[d.id], locked = this.locks[d.id];
      const h = doorHinge(d), dir = doorDir(d, a);
      g.strokeStyle = locked ? COL.locked : COL.door; g.lineWidth = Math.max(2, s * 0.12);
      g.beginPath(); g.moveTo(X(h.x), Z(h.z)); g.lineTo(X(h.x + dir.x * DOOR_W), Z(h.z + dir.z * DOOR_W)); g.stroke();
      if (a > 3) { // swing arc
        g.lineWidth = 1; g.setLineDash([2, 3]);
        const d0 = doorDir(d, 0);
        const a0 = Math.atan2(d0.z, d0.x), a1 = Math.atan2(dir.z, dir.x);
        g.beginPath(); g.arc(X(h.x), Z(h.z), DOOR_W * s, Math.min(a0, a1), Math.max(a0, a1)); g.stroke(); g.setLineDash([]);
      }
      // label + lock badge
      g.font = `${Math.max(9, s * 0.28)}px monospace`;
      g.fillStyle = locked ? COL.locked : COL.door;
      const off = d.axis === 'x' ? { x: 0, z: -0.55 } : { x: 0.6, z: -0.6 };
      g.fillText(d.id + (locked ? ' ⊠' : ''), X(d.x + off.x), Z(d.z + off.z));
      if (locked && this.lockCooldown[d.id] > 0) {
        g.fillStyle = 'rgba(255,77,77,0.6)'; g.fillText(Math.ceil(this.lockCooldown[d.id]) + 's', X(d.x - off.x), Z(d.z - off.z + 0.1));
      }
      g.lineWidth = 1;
    }

    // Loot still on its plinth
    for (const L of layout.loot) {
      if (this.lootState[L.id] !== 'home') continue;
      g.fillStyle = COL.loot;
      g.save(); g.translate(X(L.x), Z(L.z)); g.rotate(Math.PI / 4);
      g.fillRect(-0.18 * s, -0.18 * s, 0.36 * s, 0.36 * s); g.restore();
    }

    // Sensor & noise pings (3 s)
    this.pings = this.pings.filter(p => this.time - p.t < CFG.SENSOR_PING_TIME);
    for (const p of this.pings) {
      const k = (this.time - p.t) / CFG.SENSOR_PING_TIME;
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

    // Thief: ONLY when a camera sees them, plus a fading "last seen" ghost.
    const T = this.view;
    if (T && this.seenBy.length) {
      const pulse = 0.6 + 0.4 * Math.sin(this.time * 10);
      g.fillStyle = COL.thief; g.globalAlpha = pulse;
      g.beginPath(); g.arc(X(T.x), Z(T.z), 0.3 * s, 0, Math.PI * 2); g.fill();
      g.globalAlpha = 1; g.strokeStyle = COL.thief; g.lineWidth = 2;
      g.beginPath(); g.moveTo(X(T.x), Z(T.z));
      g.lineTo(X(T.x - Math.sin(T.yaw) * 0.9), Z(T.z - Math.cos(T.yaw) * 0.9)); g.stroke();
      g.font = `bold ${Math.max(9, s * 0.3)}px monospace`;
      g.fillText('INTRUDER', X(T.x), Z(T.z - 0.7));
      g.lineWidth = 1;
    } else if (this.lastSeen && this.time - this.lastSeen.t < 8) {
      const k = (this.time - this.lastSeen.t) / 8;
      g.globalAlpha = 1 - k; g.strokeStyle = COL.thief; g.setLineDash([3, 3]);
      g.beginPath(); g.arc(X(this.lastSeen.x), Z(this.lastSeen.z), 0.4 * s, 0, Math.PI * 2); g.stroke();
      g.setLineDash([]); g.fillStyle = COL.thief; g.font = `${Math.max(9, s * 0.26)}px monospace`;
      g.fillText(`LAST SEEN ${Math.floor(this.time - this.lastSeen.t)}s`, X(this.lastSeen.x), Z(this.lastSeen.z - 0.75));
      g.globalAlpha = 1;
    }

    // Selection / hover highlight
    const hl = (sel, color) => {
      if (!sel) return;
      let p = null;
      if (sel.type === 'door') p = doorById[sel.id];
      if (sel.type === 'light') p = layout.lights.find(l => l.id === sel.id);
      if (sel.type === 'camera') p = layout.cameras.find(c => c.id === sel.id);
      if (sel.type === 'breaker') p = layout.breakers.find(c => c.id === sel.id);
      if (!p) return;
      g.strokeStyle = color; g.lineWidth = 1.5;
      const r = 0.8 * s + (sel === this.selected ? Math.sin(this.time * 6) * 2 : 0);
      g.strokeRect(X(p.x) - r, Z(p.z) - r, r * 2, r * 2);
      g.lineWidth = 1;
    };
    hl(this.hover, 'rgba(255,255,255,0.4)');
    hl(this.selected, COL.sel);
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
    // level bar
    g.fillStyle = '#062';
    g.fillRect(0, h - 10, w, 10);
    g.fillStyle = level > 0.7 ? '#ff5a5a' : level > 0.35 ? '#ffd34d' : '#3dff7a';
    g.fillRect(0, h - 10, w * level, 10);
  }
}
