// =============================================================================
// details.js — set dressing. None of this affects gameplay (no colliders);
// it's what makes the building read as a real place under a torch:
//
//   * skirting along every wall, light switches + conduit beside doors
//   * signs and posters (canvas text), fire extinguishers, wall vents
//   * cable trays over the server racks
//   * puddles (glossy, catch the flashlight) in the wet rooms
//   * loose paper on office floors
//
// Everything is placed from the layout (rooms, doors, wall segments, props)
// with a fixed-seed random, so it works on any map and both players see
// the same building.
// =============================================================================
import * as THREE from 'three';

/** Small deterministic PRNG (mulberry32). */
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A sign/poster texture: background colour, border, lines of text. */
function signTexture({ w = 256, h = 128, bg = '#e8e4d8', fg = '#1a1a1a', border = null, lines = [], stripe = null, icon = null }) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = bg; g.fillRect(0, 0, w, h);
  if (stripe) {   // hazard stripes along the top
    g.save(); g.beginPath(); g.rect(0, 0, w, h * 0.16); g.clip();
    for (let x = -h; x < w + h; x += 24) { g.fillStyle = stripe[0]; g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 12, 0); g.lineTo(x + 12 - h * 0.16, h * 0.16); g.lineTo(x - h * 0.16, h * 0.16); g.fill(); }
    g.restore();
  }
  if (border) { g.strokeStyle = border; g.lineWidth = 8; g.strokeRect(6, 6, w - 12, h - 12); }
  if (icon === 'bolt') {
    g.fillStyle = fg; g.beginPath();
    const cx = w * 0.15, cy = h * 0.55, s = h * 0.32;
    g.moveTo(cx + s * 0.1, cy - s); g.lineTo(cx - s * 0.45, cy + s * 0.1); g.lineTo(cx, cy + s * 0.1);
    g.lineTo(cx - s * 0.15, cy + s); g.lineTo(cx + s * 0.45, cy - s * 0.15); g.lineTo(cx, cy - s * 0.15); g.closePath(); g.fill();
  }
  g.fillStyle = fg; g.textAlign = 'center'; g.textBaseline = 'middle';
  const x0 = icon ? w * 0.58 : w / 2;
  const n = lines.length;
  lines.forEach((ln, i) => {
    const [text, size = 26, weight = 'bold'] = [].concat(ln);
    g.font = `${weight} ${size}px Arial, Helvetica, sans-serif`;
    g.fillText(text, x0, h * (stripe ? 0.58 : 0.5) + (i - (n - 1) / 2) * size * 1.15, w * (icon ? 0.7 : 0.9));
  });
  // Grime
  for (let i = 0; i < 30; i++) {
    g.fillStyle = `rgba(40,30,20,${Math.random() * 0.08})`;
    g.beginPath(); g.arc(Math.random() * w, Math.random() * h, 4 + Math.random() * 30, 0, Math.PI * 2); g.fill();
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

const SIGNS = {
  authorised: { w: 256, h: 128, bg: '#1d4fa0', fg: '#ffffff', border: '#ffffff', lines: [['AUTHORISED', 30], ['PERSONNEL ONLY', 26]] },
  voltage: { w: 256, h: 128, bg: '#f2c318', fg: '#111111', icon: 'bolt', lines: [['DANGER', 30], ['HIGH VOLTAGE', 22]] },
  cctv: { w: 256, h: 128, bg: '#f2c318', fg: '#111111', border: '#111111', lines: [['CCTV', 34], ['IN OPERATION', 22]] },
  smoking: { w: 256, h: 128, bg: '#ffffff', fg: '#b01818', border: '#b01818', lines: [['NO SMOKING', 30]] },
  safety: { w: 256, h: 160, bg: '#e9e6dc', fg: '#1a3d1a', stripe: ['#1a7a2a'], lines: [['SAFETY FIRST', 28], [`${214} DAYS`, 34], ['WITHOUT AN INCIDENT', 16, 'normal']] },
  keepClear: { w: 256, h: 96, bg: '#ffffff', fg: '#111111', stripe: ['#d01818'], lines: [['KEEP CLEAR', 28]] },
  ppe: { w: 192, h: 256, bg: '#1f5fbf', fg: '#ffffff', border: '#ffffff', lines: [['HEARING', 26], ['PROTECTION', 24], ['MUST BE', 22, 'normal'], ['WORN', 26]] },
  bulletin: { w: 256, h: 192, bg: '#8a6a44', fg: '#f4f0e0', border: '#4a3620', lines: [['NOTICE BOARD', 22], ['ROTA · WK 47', 16, 'normal'], ['FIRE DRILL THU 10:00', 14, 'normal'], ['LOST: BLUE MUG', 14, 'normal']] },
  fireExt: { w: 128, h: 128, bg: '#c81818', fg: '#ffffff', lines: [['FIRE', 26], ['EXTINGUISHER', 14]] },
};
// Which signs suit which rooms (by floor/type); anything else gets a generic pick.
const ROOM_SIGNS = {
  server: ['voltage', 'authorised', 'keepClear'], plant: ['voltage', 'ppe', 'keepClear'], sec: ['cctv', 'bulletin', 'authorised'],
  offices: ['bulletin', 'safety', 'smoking'], storage: ['safety', 'keepClear', 'smoking'], dock: ['keepClear', 'safety', 'ppe'],
  vault: ['authorised', 'cctv'], lockers: ['safety', 'smoking'], janitor: ['smoking', 'keepClear'], entry: ['cctv', 'authorised'],
};

/**
 * @param scene
 * @param L         the layout
 * @param o         { wallSegments, WALL_H, WALL_T, mats: { metalMat, darkMetal }, shadows }
 * @returns { faulty: [light ids that should flicker badly], puddles: [{x,z,r}] }
 */
export function buildDetails(scene, L, o) {
  const { WALL_H, WALL_T, mats } = o;
  const rand = rng(0xB11D5);
  const group = new THREE.Group(); group.name = 'details';
  scene.add(group);
  const segs = o.wallSegments();
  const box = (mat, x, y, z, w, h, d, ry = 0) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y + h / 2, z); m.rotation.y = ry;
    m.receiveShadow = !!o.shadows; group.add(m); return m;
  };

  // ---- Skirting: a slightly thicker strip at the base of every wall ----
  const skirtMat = new THREE.MeshStandardMaterial({ color: 0x2a2d30, roughness: 0.7, metalness: 0.2 });
  for (const s of segs) {
    const horiz = s.z0 === s.z1, len = horiz ? s.x1 - s.x0 : s.z1 - s.z0;
    box(skirtMat, (s.x0 + s.x1) / 2, 0, (s.z0 + s.z1) / 2, horiz ? len + WALL_T : WALL_T + 0.03, 0.12, horiz ? WALL_T + 0.03 : len + WALL_T);
  }

  // Is (x,z) on the face of a real wall (not a door/opening), facing into `room`?
  const onWall = (x, z) => segs.some(s => (s.z0 === s.z1)
    ? Math.abs(z - s.z0) < 0.01 && x > Math.min(s.x0, s.x1) + 0.2 && x < Math.max(s.x0, s.x1) - 0.2
    : Math.abs(x - s.x0) < 0.01 && z > Math.min(s.z0, s.z1) + 0.2 && z < Math.max(s.z0, s.z1) - 0.2);
  const nearDoor = (x, z, r) => L.doors.some(d => Math.hypot(d.x - x, d.z - z) < r);
  const nearProp = (x, z, r) => L.props.some(p => Math.abs(p.x - x) < p.w / 2 + r && Math.abs(p.z - z) < p.d / 2 + r);
  const used = [];
  const free = (x, z, r) => !used.some(u => Math.hypot(u[0] - x, u[1] - z) < r);

  /** Candidate wall spots inside room r: { x, z (on the wall face), nx, nz (into the room) }. */
  const wallSpots = (r, step = 1.0) => {
    const out = [], h = WALL_T / 2;
    for (let x = r.x0 + 0.8; x <= r.x1 - 0.8; x += step) {
      out.push({ x, z: r.z0 + h, wx: x, wz: r.z0, nx: 0, nz: 1 });
      out.push({ x, z: r.z1 - h, wx: x, wz: r.z1, nx: 0, nz: -1 });
    }
    for (let z = r.z0 + 0.8; z <= r.z1 - 0.8; z += step) {
      out.push({ x: r.x0 + h, z, wx: r.x0, wz: z, nx: 1, nz: 0 });
      out.push({ x: r.x1 - h, z, wx: r.x1, wz: z, nx: -1, nz: 0 });
    }
    return out.filter(p => onWall(p.wx, p.wz) && !nearDoor(p.wx, p.wz, 1.3) && !nearProp(p.x, p.z, 0.6));
  };
  const facing = p => Math.atan2(p.nx, p.nz);    // rotation.y so local +Z points into the room

  // ---- Signs and posters ----
  const signMats = {};
  const signMat = k => signMats[k] ||= new THREE.MeshStandardMaterial({ map: signTexture(SIGNS[k]), roughness: 0.55, metalness: 0 });
  const rooms = L.rooms.filter(r => !r.crawl);
  for (const r of rooms) {
    const spots = wallSpots(r, 0.7).sort(() => rand() - 0.5);
    const kinds = ROOM_SIGNS[r.id] || (r.corridor ? ['cctv', 'safety', 'smoking', 'keepClear'] : ['safety', 'smoking']);
    const n = r.corridor ? 3 : 2;
    let placed = 0;
    for (const p of spots) {
      if (placed >= n) break;
      if (!free(p.x, p.z, 2.5)) continue;
      const k = kinds[placed % kinds.length], S = SIGNS[k];
      const w = S.w / 256 * 0.6, h = S.h / 256 * 0.6;
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), signMat(k));
      m.position.set(p.x + p.nx * 0.005, 1.55 + rand() * 0.15, p.z + p.nz * 0.005);
      m.rotation.y = facing(p); m.rotation.z = (rand() - 0.5) * 0.04;
      group.add(m); used.push([p.x, p.z]); placed++;
    }
  }

  // ---- Fire extinguishers: corridors, one every ~10 m; plus big rooms ----
  const redMat = new THREE.MeshStandardMaterial({ color: 0xb3120e, roughness: 0.35, metalness: 0.1 });
  const blackMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.6 });
  const exGeo = new THREE.CylinderGeometry(0.085, 0.085, 0.5, 14);
  for (const r of rooms) {
    const want = r.corridor ? Math.floor(Math.max(r.x1 - r.x0, r.z1 - r.z0) / 10) : (r.reverb === 'large' ? 1 : 0);
    const spots = wallSpots(r, 1.2).sort(() => rand() - 0.5);
    let placed = 0;
    for (const p of spots) {
      if (placed >= want) break;
      if (!free(p.x, p.z, 4)) continue;
      const cx = p.x + p.nx * 0.12, cz = p.z + p.nz * 0.12;
      const body = new THREE.Mesh(exGeo, redMat); body.position.set(cx, 0.75, cz); group.add(body);
      const top = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 0.1, 8), blackMat); top.position.set(cx, 1.05, cz); group.add(top);
      const hose = new THREE.Mesh(new THREE.TorusGeometry(0.07, 0.012, 6, 12, Math.PI), blackMat);
      hose.position.set(cx, 0.95, cz); hose.rotation.y = facing(p) + Math.PI / 2; group.add(hose);
      box(mats.darkMetal, p.x + p.nx * 0.02, 0.6, p.z + p.nz * 0.02, p.nx ? 0.04 : 0.2, 0.08, p.nz ? 0.04 : 0.2);   // bracket
      const sg = new THREE.Mesh(new THREE.PlaneGeometry(0.22, 0.22), signMat('fireExt'));
      sg.position.set(p.x + p.nx * 0.005, 1.45, p.z + p.nz * 0.005); sg.rotation.y = facing(p); group.add(sg);
      used.push([p.x, p.z]); placed++;
    }
  }

  // ---- Wall vents (grilles) high up ----
  const ventMat = new THREE.MeshStandardMaterial({ color: 0x6b7075, roughness: 0.5, metalness: 0.6 });
  for (const r of rooms) {
    if (r.corridor) continue;
    const p = wallSpots(r, 1.5).find(q => free(q.x, q.z, 1.5));
    if (!p) continue;
    const along = p.nz ? 'x' : 'z';
    box(ventMat, p.x + p.nx * 0.02, WALL_H - 0.7, p.z + p.nz * 0.02, along === 'x' ? 0.6 : 0.04, 0.3, along === 'z' ? 0.6 : 0.04);
    for (let i = 0; i < 6; i++) {
      box(mats.darkMetal, p.x + p.nx * 0.045, WALL_H - 0.67 + i * 0.045, p.z + p.nz * 0.045, along === 'x' ? 0.56 : 0.01, 0.012, along === 'z' ? 0.56 : 0.01);
    }
    used.push([p.x, p.z]);
  }

  // ---- Light switch + conduit beside each door (on both sides) ----
  const switchMat = new THREE.MeshStandardMaterial({ color: 0xd8d4c8, roughness: 0.5 });
  const conduitGeo = new THREE.CylinderGeometry(0.012, 0.012, 1, 6);
  for (const d of L.doors) {
    if (d.bars) continue;
    for (const side of [-1, 1]) {
      // Door in an axis-'x' wall (runs along x at z = d.z): faces are at z ± WALL_T/2.
      const off = 1.1;    // from the door centre along the wall, past the gap on the latch side
      const px = d.axis === 'x' ? d.x + off : d.x + side * (WALL_T / 2 + 0.01);
      const pz = d.axis === 'x' ? d.z + side * (WALL_T / 2 + 0.01) : d.z + off;
      if (!onWall(d.axis === 'x' ? px : d.x, d.axis === 'x' ? d.z : pz)) continue;
      const ry = d.axis === 'x' ? (side > 0 ? 0 : Math.PI) : (side > 0 ? Math.PI / 2 : -Math.PI / 2);
      const sw = box(switchMat, px, 1.25, pz, 0.08, 0.12, 0.02, ry);
      sw.position.y = 1.31;
      const c = new THREE.Mesh(conduitGeo, mats.metalMat);
      c.scale.y = WALL_H - 1.37; c.position.set(px, 1.37 + (WALL_H - 1.37) / 2, pz); group.add(c);
    }
  }

  // ---- Cable trays over server racks ----
  const trayMat = new THREE.MeshStandardMaterial({ color: 0x8a9096, roughness: 0.45, metalness: 0.7 });
  const cableMat = new THREE.MeshStandardMaterial({ color: 0x1b2a3a, roughness: 0.8 });
  for (const p of L.props.filter(p => p.k === 'rack')) {
    const alongX = p.w > p.d, len = Math.max(p.w, p.d) + 0.6;
    const y = WALL_H - 0.45;
    box(trayMat, p.x, y, p.z, alongX ? len : 0.35, 0.02, alongX ? 0.35 : len);
    for (const s of [-1, 1]) box(trayMat, p.x + (alongX ? 0 : s * 0.17), y, p.z + (alongX ? s * 0.17 : 0), alongX ? len : 0.01, 0.08, alongX ? 0.01 : len);
    for (let i = 0; i < 5; i++) {
      const o2 = (i - 2) * 0.05;
      box(cableMat, p.x + (alongX ? 0 : o2), y + 0.02, p.z + (alongX ? o2 : 0), alongX ? len - 0.05 : 0.03, 0.03, alongX ? 0.03 : len - 0.05);
    }
    // Drops into the rack top
    for (const t of [-0.3, 0.3]) {
      const c = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, y - p.h, 6), cableMat);
      c.position.set(p.x + (alongX ? t * len : 0), p.h + (y - p.h) / 2, p.z + (alongX ? 0 : t * len)); group.add(c);
    }
  }

  // ---- Puddles: glossy dark blobs in the wet rooms ----
  const puddleMat = new THREE.MeshStandardMaterial({
    color: 0x0b0d0f, roughness: 0.04, metalness: 0.25, transparent: true, opacity: 0.82,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const wet = { dock: 4, plant: 3, janitor: 3, storage: 2, corrS: 1 };
  const puddles = [];   // gameplay: stepping in one leaves wet footprints (evidence.js)
  for (const r of rooms) {
    const n = wet[r.id] ?? (r.floor === 'concrete' && rand() < 0.15 ? 1 : 0);
    for (let i = 0; i < n; i++) {
      for (let tries = 0; tries < 12; tries++) {
        const x = r.x0 + 1 + rand() * (r.x1 - r.x0 - 2), z = r.z0 + 1 + rand() * (r.z1 - r.z0 - 2);
        if (nearProp(x, z, 0.4)) continue;
        const shape = new THREE.Shape();
        const k = 10, base = 0.35 + rand() * 0.55;
        for (let j = 0; j <= k; j++) {
          const a = j / k * Math.PI * 2, rr = base * (0.7 + rand() * 0.45);
          j ? shape.lineTo(Math.cos(a) * rr, Math.sin(a) * rr * 0.7) : shape.moveTo(Math.cos(a) * rr, Math.sin(a) * rr * 0.7);
        }
        const m = new THREE.Mesh(new THREE.ShapeGeometry(shape, 6), puddleMat);
        m.rotation.x = -Math.PI / 2; m.rotation.z = rand() * Math.PI;
        m.position.set(x, 0.007, z); m.receiveShadow = !!o.shadows;
        puddles.push({ x, z, r: base * 0.85 });
        group.add(m);
        break;
      }
    }
  }

  // ---- Loose paper on office / security floors (one InstancedMesh) ----
  const paperRooms = rooms.filter(r => r.floor === 'carpet' || r.id === 'sec' || r.id === 'entry');
  const papers = [];
  for (const r of paperRooms) {
    const n = Math.round((r.x1 - r.x0) * (r.z1 - r.z0) / 9);
    for (let i = 0; i < n; i++) {
      const x = r.x0 + 0.5 + rand() * (r.x1 - r.x0 - 1), z = r.z0 + 0.5 + rand() * (r.z1 - r.z0 - 1);
      if (nearProp(x, z, 0.05)) continue;
      papers.push([x, z, rand() * Math.PI * 2, rand()]);
    }
  }
  if (papers.length) {
    const pc = document.createElement('canvas'); pc.width = 64; pc.height = 90;
    const pg = pc.getContext('2d');
    pg.fillStyle = '#efece2'; pg.fillRect(0, 0, 64, 90);
    pg.fillStyle = 'rgba(30,30,40,0.55)';
    for (let y = 12; y < 82; y += 5) pg.fillRect(8, y, 20 + Math.random() * 28, 1.5);
    const ptex = new THREE.CanvasTexture(pc); ptex.colorSpace = THREE.SRGBColorSpace;
    const pmat = new THREE.MeshStandardMaterial({ map: ptex, roughness: 0.9, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 });
    const inst = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.21, 0.297), pmat, papers.length);
    const tmp = new THREE.Object3D(), col = new THREE.Color();
    papers.forEach(([x, z, a, t], i) => {
      tmp.position.set(x, 0.009 + (i % 3) * 0.0015, z);
      tmp.rotation.set(-Math.PI / 2 + (t - 0.5) * 0.06, 0, a);
      tmp.updateMatrix(); inst.setMatrixAt(i, tmp.matrix);
      inst.setColorAt(i, col.setScalar(0.8 + t * 0.2));
    });
    inst.receiveShadow = !!o.shadows;
    group.add(inst);
  }

  // One corridor light (the one furthest from the entry) has a dying tube.
  const corr = L.lights.filter(l => rooms.find(r => r.id === l.room)?.corridor);
  const far = corr.sort((a, b) => Math.hypot(b.x, b.z) - Math.hypot(a.x, a.z))[0];
  return { group, faulty: far ? [far.id] : [], puddles };
}
