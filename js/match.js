// =============================================================================
// match.js — everything around a round:
//   * match state (best of 3, who is player A/B, which role each plays)
//   * the ~20 s role briefing at the start of a round
//   * the round-end screen: result, stats, match score, an animated replay of
//     the Thief's path on the blueprint, and the lobby (READY / SWAP ROLES)
// The match object lives in sessionStorage so it survives the page reload
// that happens when the players swap roles.
// =============================================================================
import { layout, wallSegments, barSegments, doorHinge, doorDir, DOOR_W, entranceById } from './world.js';
import { CFG } from './state.js';
import { THIEF_ITEMS, OVERSEER_ITEMS, LOADOUT_PICKS, DEFAULT_LOADOUT } from './rules.js';
import { nightClock } from './security.js';

const KEY = 'blindside.match.v1';
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------------------
// Match state
// ---------------------------------------------------------------------------
/** A fresh match. The host starts as player A = Overseer. */
export function newMatch() {
  return { round: 1, wins: { A: 0, B: 0 }, points: { A: 0, B: 0 }, roles: { A: 'overseer', B: 'thief' } };
}

export function loadMatch() {
  try { const m = JSON.parse(sessionStorage.getItem(KEY)); if (m && m.wins) { m.points ||= { A: 0, B: 0 }; return m; } } catch { /* ignore */ }
  return null;
}
export function saveMatch(m) { try { sessionStorage.setItem(KEY, JSON.stringify(m)); } catch { /* ignore */ } }
export function clearMatch() { try { sessionStorage.removeItem(KEY); } catch { /* ignore */ } }

/** Which player (A/B) plays `role` in this match. */
export const playerFor = (m, role) => (m.roles.A === role ? 'A' : 'B');
export const matchWinner = m => (m.wins.A > CFG.MATCH_ROUNDS / 2 ? 'A' : m.wins.B > CFG.MATCH_ROUNDS / 2 ? 'B' : null);

// ---------------------------------------------------------------------------
// Briefing (auto-advancing cards, skippable)
// ---------------------------------------------------------------------------
const BRIEF = {
  thief: [
    ['YOU ARE THE THIEF', 'Get the loot out through the green EXIT. It’s 01:30; the cleaners come in at 05:00 (6:00 real time) — be gone by then. Trip enough alarms and the police come sooner.'],
    ['THE RING', 'The building is a loop of corridors: every room has two ways round, and every loot room two doors. If the guard is coming, go the other way.'],
    ['PREP: 45 SECONDS', 'Pick 2 items and an entrance. Then drive the scout drone under the doors to find the KEYCARD and the LOOT ROOM (red reader). Cameras can spot it — and the Overseer can kill it.'],
    ['PANIC IS YOUR HEALTH', 'Alarms, blackouts, slamming locks, gas and the guard push it up. Maxed for 7 s = you collapse. Darkness, stillness and hiding calm you down.'],
    ['YOUR TOOLS', 'N night vision (battery) · F flashlight (cameras see it) · G throw a bottle to fake a noise · E: loot, keycard, hide in lockers / under the desk, pick locked doors.'],
    ['THEY CAN HEAR YOU', 'Your mic is bugged. Fast doors creak, glass crunches, loose panels clank. Guards follow noise and sweep rooms — lockers included. If one touches you, it’s over.'],
    ['STYLE', 'Bonus points for never being spotted, taking the GOLD (it trips a silent alarm) and getting out with 2:00 left.'],
  ],
  overseer: [
    ['YOU ARE THE OVERSEER', 'Stop the thief. If they’re still inside when the cleaners arrive at 05:00 (6:00 real time) or the police get there, you win.'],
    ['POWER', 'Every action costs power from one shared meter that recharges. Spend it now — or bank it for the kill.'],
    ['FIND THEM', 'You can’t see the thief. Cameras (turn them, set them sweeping), sensors, TRIPWIRES you place, PING radar and the audio bug are your eyes.'],
    ['BREAK THEM', 'Their STRESS is their health bar. Alarms, blackouts, locks behind them and gas push it up. Hold it at max for 7 s and they collapse.'],
    ['PREP: 45 SECONDS', 'Place 2 free tripwires, reinforce 1 door (can’t be picked), aim the cameras and set the guard to ROAM or HOLD a room. Their scout drone is out there — click it on the map when a camera sees it.'],
    ['YOUR GUARD', 'Send the guard to a room. It hunts by sight and sound and sweeps a room every minute — if it touches the thief, you win. Seal a room for 12 s or gas them to win too.'],
    ['OH NO', 'BLACKOUT kills every light AND your cameras for 8 s, once. Lifting the gold starts a 30 s SILENT ALARM on your screen — then security is a minute out.'],
  ],
};

/** Show the briefing for `role`; resolves when finished or skipped. */
export function showBriefing(role) {
  return new Promise(resolve => {
    const cards = BRIEF[role];
    const el = $('briefing');
    let i = 0, timer = 0, typer = 0;
    const done = () => {
      clearTimeout(timer); clearInterval(typer);
      el.classList.add('hidden');
      el.onclick = null;
      window.removeEventListener('keydown', onKey, true);
      resolve();
    };
    const show = () => {
      if (i >= cards.length) { done(); return; }
      const [title, body] = cards[i];
      $('brief-step').textContent = `${role.toUpperCase()} BRIEFING  ${i + 1}/${cards.length}`;
      $('brief-title').textContent = title;
      const txt = $('brief-text');
      txt.textContent = '';
      clearInterval(typer);
      let n = 0;
      typer = setInterval(() => { n += 2; txt.textContent = body.slice(0, n); if (n >= body.length) clearInterval(typer); }, 16);
      $('brief-bar').style.width = ((i + 1) / cards.length * 100) + '%';
      clearTimeout(timer);
      timer = setTimeout(() => { i++; show(); }, 4200);
    };
    const onKey = e => {
      if (e.code === 'Escape' || e.code === 'Enter') { e.preventDefault(); e.stopPropagation(); done(); }
      else if (e.code === 'Space') { e.preventDefault(); e.stopPropagation(); i++; show(); }
    };
    $('brief-skip').onclick = e => { e.stopPropagation(); done(); };
    el.onclick = () => { i++; show(); };
    window.addEventListener('keydown', onKey, true);
    el.classList.remove('hidden');
    show();
  });
}

// ---------------------------------------------------------------------------
// Round-end screen + replay
// ---------------------------------------------------------------------------
let replayRaf = 0;

/**
 * @param o {
 *   myRole: 'thief'|'overseer', winner, reason, stats, path, events, match,
 *   isHost, solo, onReady(bool), onSwap(bool), onMenu()
 * }
 */
export function showRoundEnd(o) {
  const el = $('endscreen');
  const iWon = o.winner === o.myRole;
  el.classList.remove('hidden');
  el.classList.toggle('won', iWon);
  const sc = o.score;
  el.querySelector('h1').textContent = (iWon ? 'YOU WIN' : 'YOU LOSE') + (sc ? ` · ${sc.tier}` : '');
  el.querySelector('p').textContent = `${o.winner === 'thief' ? 'THIEF' : 'OVERSEER'} WINS — ${o.reason}`;
  $('bonuses').innerHTML = sc ? `<div class="bonus-head">${o.winner === 'thief' ? 'THIEF' : 'OVERSEER'} SCORE <b>${sc.total}</b></div>` +
    `<div class="bonus got"><span>WIN</span><b>+${sc.base}</b></div>` +
    sc.bonuses.filter(b => !b.penalty || b.got).map(b => b.penalty
      ? `<div class="bonus pen"><span>✗ ${b.label}</span><b>${b.pts}</b></div>`
      : `<div class="bonus ${b.got ? 'got' : ''}"><span>${b.got ? '✔' : '✗'} ${b.label}</span><b>${b.got ? '+' + b.pts : '—'}</b></div>`).join('') : '';

  // Stats table
  const S = o.stats || {};
  const mmss = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const rows = [
    ['TIME', mmss(S.time || 0)],
    ['NOISE MADE', S.noise ?? 0],
    ['TIMES SPOTTED', S.spotted ?? 0],
    ['POWER SPENT', S.power ?? 0],
    ['LOCKS PICKED', S.picks ?? 0],
    ['PEAK PANIC', Math.round((S.peakPanic || 0) * 100) + '%'],
  ];
  $('stats').innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
  $('debrief').innerHTML = debriefHtml(o);

  // Match score
  const m = o.match;
  if (m && !o.solo) {
    const me = playerFor(m, o.myRole);
    const champ = matchWinner(m);
    $('match-score').innerHTML =
      `ROUND ${m.round} · BEST OF ${CFG.MATCH_ROUNDS}<br>` +
      `<b>PLAYER A${me === 'A' ? ' (YOU)' : ''}</b> ${m.wins.A} — ${m.wins.B} <b>PLAYER B${me === 'B' ? ' (YOU)' : ''}</b>` +
      `<br><span class="dim">POINTS ${m.points?.A || 0} — ${m.points?.B || 0}</span>` +
      (champ ? `<div class="champ">${champ === me ? 'YOU WIN THE MATCH' : 'MATCH LOST'}</div>` : '');
  } else $('match-score').textContent = '';

  // Lobby controls
  const lobby = $('lobby');
  lobby.classList.toggle('hidden', !!o.solo);
  $('btn-newround').classList.toggle('hidden', !o.solo);
  if (!o.solo) {
    const champ = m && matchWinner(m);
    const readyBtn = $('btn-ready');
    readyBtn.textContent = champ ? 'READY — NEW MATCH' : 'READY';
    readyBtn.classList.remove('active');
    let ready = false;
    readyBtn.onclick = () => { ready = !ready; readyBtn.classList.toggle('active', ready); o.onReady?.(ready); };
    const swap = $('swap-toggle');
    swap.disabled = !o.isHost;
    swap.checked = true;
    swap.onchange = () => o.onSwap?.(swap.checked);
    $('lobby-status').textContent = 'Waiting for both players to be ready…';
  }
  $('btn-menu').onclick = () => o.onMenu?.();

  startReplay($('replay'), o.path || [], o.events || [], o.entrances || ['main']);
}

// ---------------------------------------------------------------------------
// Debrief: the night rebuilt as a timeline, plus what the police will review.
// ---------------------------------------------------------------------------
const EVENT_LABEL = {
  seen: 'Seen on CCTV', guard: 'Spotted by a guard', sensor: 'Sensor tripped', noise: 'Noise',
  loot: 'Loot lifted', key: 'Keycard used', pick: 'Lock forced', gas: 'Room gassed', caught: 'CAUGHT',
  exit: 'Out of the building', mirror: 'Beam mirrored', blackout: 'Blackout', sweep: 'Guard sweep', jam: 'Camera jammed', lock: 'Door locked remotely',
};
const esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function debriefHtml(o) {
  const S = o.stats || {}, N = o.night;
  const evs = (o.events || []).filter(e => e.label || EVENT_LABEL[e.type]);
  const bad = new Set(['seen', 'guard', 'ident', 'caught', 'dispatch', 'report', 'alert']);
  // Collapse runs of the same line (e.g. footsteps over and over)
  const lines = [];
  for (const e of evs) {
    const text = e.label || EVENT_LABEL[e.type];
    const prev = lines[lines.length - 1];
    if (prev && prev.text === text && e.t - prev.t1 < 8) { prev.n++; prev.t1 = e.t; continue; }
    lines.push({ t: e.t, t1: e.t, text, n: 1, bad: bad.has(e.type) });
  }
  const rows = lines.slice(-60).map(l =>
    `<div class="${l.bad ? 'db-bad' : ''}"><span class="db-t">${nightClock(l.t)}</span>${esc(l.text)}${l.n > 1 ? ` ×${l.n}` : ''}</div>`).join('');
  const ev = S.evidence || [];
  const cctv = `CCTV REVIEW: on camera ${S.spotted ?? 0}× · face ${S.identified ? '<b>CAPTURED</b>' : 'not captured'}` +
    ` · evidence: ${ev.length ? esc(ev.join(', ')) : 'none found'}` +
    (N ? ` · building ended ${esc(N.alert)}${N.dispatched ? ', police called' : ''} · thief heat ${N.heat}` : '');
  return `<div class="db-head">DEBRIEF — THE NIGHT</div><div class="db-cctv">${cctv}</div>${rows || '<div class="dim">A quiet night. Nothing on record.</div>'}`;
}

/** Update ready / swap indicators (both clients). */
export function setLobby({ ready, swap }) {
  const t = $('lobby-status');
  if (!t) return;
  const mark = b => (b ? '✔ READY' : '… not ready');
  t.textContent = `OVERSEER ${mark(ready.overseer)} · THIEF ${mark(ready.thief)} · ${swap ? 'ROLES WILL SWAP' : 'SAME ROLES'}`;
  const sw = $('swap-toggle');
  if (sw && sw.disabled) sw.checked = !!swap;
}

export function hideRoundEnd() {
  $('endscreen').classList.add('hidden');
  cancelAnimationFrame(replayRaf);
}

/** Blueprint + Thief path animation. path: [[x,z,t,flags]], events: [{t,type,x,z}] */
function startReplay(canvas, path, events, entrances) {
  cancelAnimationFrame(replayRaf);
  const g = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const b = layout.bounds, pad = 1;
  const sc = Math.min(W / (b.x1 - b.x0 + pad * 2), H / (b.z1 - b.z0 + pad * 2));
  const ox = (W - (b.x1 - b.x0) * sc) / 2 - b.x0 * sc, oz = (H - (b.z1 - b.z0) * sc) / 2 - b.z0 * sc;
  const X = x => ox + x * sc, Z = z => oz + z * sc;
  const total = path.length ? path[path.length - 1][2] : 1;
  const DUR = 9;   // seconds to play the whole round
  const t0 = performance.now();
  const color = { mirror: '#c08cff', report: '#ff8a3d', ident: '#ff2a2a', dispatch: '#ff2a2a', shift: '#7dd3ff', truck: '#ffd34d', seen: '#ff5a5a', sensor: '#ffb84d', noise: '#ffb84d', loot: '#ffd34d', key: '#3dff7a', hide: '#7dd3ff', pick: '#c08cff', gas: '#b4ff4d', caught: '#ff2a2a', exit: '#3dff7a', guard: '#ff8a3d', blackout: '#8888ff', sweep: '#ff8a3d', jam: '#c08cff' };

  const frame = () => {
    const k = ((performance.now() - t0) / 1000 % (DUR + 2)) / DUR;   // loop with a 2 s hold
    const now = Math.min(1, k) * total;
    g.fillStyle = '#02070d'; g.fillRect(0, 0, W, H);
    // rooms + walls + doors
    g.font = `${Math.max(8, sc * 0.3)}px monospace`; g.textAlign = 'center';
    for (const r of layout.rooms) {
      g.fillStyle = 'rgba(95,225,255,0.04)'; g.fillRect(X(r.x0), Z(r.z0), (r.x1 - r.x0) * sc, (r.z1 - r.z0) * sc);
      g.fillStyle = 'rgba(140,235,255,0.35)'; g.fillText(r.name, X((r.x0 + r.x1) / 2), Z((r.z0 + r.z1) / 2));
    }
    g.fillStyle = 'rgba(95,225,255,0.12)';
    for (const p of layout.props) g.fillRect(X(p.x - p.w / 2), Z(p.z - p.d / 2), p.w * sc, p.d * sc);
    g.strokeStyle = '#5fe1ff'; g.lineWidth = 2;
    for (const w of wallSegments()) { g.beginPath(); g.moveTo(X(w.x0), Z(w.z0)); g.lineTo(X(w.x1), Z(w.z1)); g.stroke(); }
    g.lineWidth = 1.5;
    for (const d of layout.doors) {
      const h = doorHinge(d), dir = doorDir(d, 0);
      g.strokeStyle = 'rgba(95,225,255,0.5)';
      g.beginPath(); g.moveTo(X(h.x), Z(h.z)); g.lineTo(X(h.x + dir.x * DOOR_W), Z(h.z + dir.z * DOOR_W)); g.stroke();
    }
    g.setLineDash([2, 3]); g.strokeStyle = 'rgba(160,160,170,0.7)';
    for (const w of barSegments()) { g.beginPath(); g.moveTo(X(w.x0), Z(w.z0)); g.lineTo(X(w.x1), Z(w.z1)); g.stroke(); }
    g.setLineDash([3, 3]); g.strokeStyle = '#3dff7a';
    for (const id of entrances) { const ex = entranceById[id]?.exit; if (ex) g.strokeRect(X(ex.x0), Z(ex.z0), (ex.x1 - ex.x0) * sc, (ex.z1 - ex.z0) * sc); }
    g.setLineDash([]);
    // trail
    g.lineWidth = 2.5; g.lineCap = 'round';
    let last = null;
    for (const p of path) {
      if (p[2] > now) break;
      if (last) {
        g.strokeStyle = p[3] & 1 ? '#ff5a5a' : p[3] & 2 ? '#7dd3ff' : 'rgba(255,255,255,0.85)';
        g.beginPath(); g.moveTo(X(last[0]), Z(last[1])); g.lineTo(X(p[0]), Z(p[1])); g.stroke();
      }
      last = p;
    }
    // events
    for (const e of events) {
      if (e.t > now || !Number.isFinite(e.x)) continue;
      g.fillStyle = color[e.type] || '#fff';
      g.beginPath(); g.arc(X(e.x), Z(e.z), e.type === 'caught' || e.type === 'exit' ? 7 : 4, 0, Math.PI * 2); g.fill();
    }
    // head
    if (last) {
      g.fillStyle = '#fff'; g.beginPath(); g.arc(X(last[0]), Z(last[1]), 5, 0, Math.PI * 2); g.fill();
    }
    // legend + clock
    g.fillStyle = 'rgba(200,240,255,0.8)'; g.textAlign = 'left';
    g.fillText(`REPLAY  ${String(Math.floor(now / 60)).padStart(2, '0')}:${String(Math.floor(now % 60)).padStart(2, '0')}`, 8, 14);
    g.textAlign = 'right';
    g.fillStyle = '#ff5a5a'; g.fillText('● seen', W - 8, 14);
    g.fillStyle = '#7dd3ff'; g.fillText('● hidden', W - 60, 14);
    g.fillStyle = '#ffb84d'; g.fillText('● noise', W - 120, 14);
    replayRaf = requestAnimationFrame(frame);
  };
  frame();
}

// ---------------------------------------------------------------------------
// Loadout picker (both roles): choose LOADOUT_PICKS items (+ the Thief's
// entrance). Returns a controller { setStatus(text), setTimer(s), lock(), hide() }.
// ---------------------------------------------------------------------------
export function showLoadout({ role, entrances = null, onConfirm, initial = null }) {
  const el = $('loadout');
  const items = role === 'thief' ? THIEF_ITEMS : OVERSEER_ITEMS;
  let picks = (initial?.items || DEFAULT_LOADOUT[role]).slice();
  let entrance = initial?.entrance || entrances?.[0] || null;
  let locked = false;
  $('lo-title').textContent = role === 'thief' ? 'THIEF LOADOUT' : 'OVERSEER LOADOUT';
  $('lo-step').textContent = `PICK ${LOADOUT_PICKS}` + (entrances ? ' ITEMS AND YOUR WAY IN' : ' ITEMS');
  const render = () => {
    $('lo-entrances').innerHTML = entrances ? '<div class="lo-label">ENTRANCE (open this round)</div>' + entrances.map(id => {
      const e = entranceById[id];
      return `<button class="lo-card ${entrance === id ? 'on' : ''}" data-e="${id}"><b>${e.name}</b><span>${e.desc}</span></button>`;
    }).join('') : '';
    $('lo-items').innerHTML = items.map(i =>
      `<button class="lo-card ${picks.includes(i.id) ? 'on' : ''}" data-i="${i.id}"><b>${i.name}${i.key ? ` <em>[${i.key}]</em>` : ''}</b><span>${i.desc}</span></button>`).join('');
    el.querySelectorAll('[data-e]').forEach(b => b.onclick = () => { if (locked) return; entrance = b.dataset.e; render(); });
    el.querySelectorAll('[data-i]').forEach(b => b.onclick = () => {
      if (locked) return;
      const id = b.dataset.i;
      if (picks.includes(id)) picks = picks.filter(p => p !== id);
      else { picks.push(id); if (picks.length > LOADOUT_PICKS) picks.shift(); }
      render();
    });
    const btn = $('lo-ready');
    btn.disabled = locked || picks.length !== LOADOUT_PICKS;
    btn.textContent = locked ? 'LOCKED IN' : 'READY';
    el.classList.toggle('locked', locked);
  };
  const confirm = () => { if (locked) return; locked = true; render(); onConfirm?.({ items: picks.slice(), entrance }); };
  $('lo-ready').onclick = confirm;
  el.classList.remove('hidden');
  render();
  return {
    setStatus: t => { $('lo-status').textContent = t; },
    setTimer: s => { $('lo-timer').textContent = s == null ? '' : `${Math.max(0, Math.ceil(s))}s`; },
    /** Time ran out: lock in whatever is selected. */
    force: () => { if (picks.length < LOADOUT_PICKS) picks = DEFAULT_LOADOUT[role].slice(); confirm(); },
    get locked() { return locked; },
    hide: () => el.classList.add('hidden'),
  };
}
export function hideLoadout() { $('loadout')?.classList.add('hidden'); }
