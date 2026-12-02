// =============================================================================
// match.js — everything around a round:
//   * match state (best of 3, who is player A/B, which role each plays)
//   * the ~20 s role briefing at the start of a round
//   * the round-end screen: result, stats, match score, an animated replay of
//     the Thief's path on the blueprint, and the lobby (READY / SWAP ROLES)
// The match object lives in sessionStorage so it survives the page reload
// that happens when the players swap roles.
// =============================================================================
import { layout, wallSegments, doorHinge, doorDir, DOOR_W } from './world.js';
import { CFG } from './state.js';

const KEY = 'blindside.match.v1';
const $ = id => document.getElementById(id);

// ---------------------------------------------------------------------------
// Match state
// ---------------------------------------------------------------------------
/** A fresh match. The host starts as player A = Overseer. */
export function newMatch() {
  return { round: 1, wins: { A: 0, B: 0 }, roles: { A: 'overseer', B: 'thief' } };
}

export function loadMatch() {
  try { const m = JSON.parse(sessionStorage.getItem(KEY)); if (m && m.wins) return m; } catch { /* ignore */ }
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
    ['YOU ARE THE THIEF', 'Get the loot out through the green EXIT. Security arrives in 6:00 — be gone by then.'],
    ['FIND THE KEYCARD', 'The loot is in one of three rooms behind a keycard door. The card is hidden somewhere else. Both move every round.'],
    ['PANIC IS YOUR HEALTH', 'Alarms, blackouts, slamming locks, gas and the guard push it up. Maxed for 7 s = you collapse. Darkness, stillness and hiding calm you down.'],
    ['YOUR TOOLS', 'N night vision (battery) · F flashlight (cameras see it) · G throw a bottle to fake a noise · E: loot, keycard, hide in lockers / under the desk, pick locked doors.'],
    ['THEY CAN HEAR YOU', 'Your mic is bugged. Fast doors creak. The guard follows noise and hunts with a torch. If it touches you, it’s over.'],
  ],
  overseer: [
    ['YOU ARE THE OVERSEER', 'Stop the thief. If they’re still inside when security arrives in 6:00, you win.'],
    ['POWER', 'Every action costs power from one shared meter that recharges. Spend it now — or bank it for the kill.'],
    ['FIND THEM', 'You can’t see the thief. Cameras (turn them, set them sweeping), sensors, TRIPWIRES you place, PING radar and the audio bug are your eyes.'],
    ['BREAK THEM', 'Their STRESS is their health bar. Alarms, blackouts, locks behind them and gas push it up. Hold it at max for 7 s and they collapse.'],
    ['YOUR GUARD', 'Send the guard to a room. It hunts by sight and sound — if it touches the thief, you win. Seal a room for 12 s or gas them to win too.'],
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
  el.querySelector('h1').textContent = iWon ? 'YOU WIN' : 'YOU LOSE';
  el.querySelector('p').textContent = `${o.winner === 'thief' ? 'THIEF' : 'OVERSEER'} WINS — ${o.reason}`;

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

  // Match score
  const m = o.match;
  if (m && !o.solo) {
    const me = playerFor(m, o.myRole);
    const champ = matchWinner(m);
    $('match-score').innerHTML =
      `ROUND ${m.round} · BEST OF ${CFG.MATCH_ROUNDS}<br>` +
      `<b>PLAYER A${me === 'A' ? ' (YOU)' : ''}</b> ${m.wins.A} — ${m.wins.B} <b>PLAYER B${me === 'B' ? ' (YOU)' : ''}</b>` +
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

  startReplay($('replay'), o.path || [], o.events || []);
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
function startReplay(canvas, path, events) {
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
  const color = { seen: '#ff5a5a', sensor: '#ffb84d', noise: '#ffb84d', loot: '#ffd34d', key: '#3dff7a', hide: '#7dd3ff', pick: '#c08cff', gas: '#b4ff4d', caught: '#ff2a2a', exit: '#3dff7a', guard: '#ff8a3d' };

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
    g.strokeStyle = '#5fe1ff'; g.lineWidth = 2;
    for (const w of wallSegments()) { g.beginPath(); g.moveTo(X(w.x0), Z(w.z0)); g.lineTo(X(w.x1), Z(w.z1)); g.stroke(); }
    g.lineWidth = 1.5;
    for (const d of layout.doors) {
      const h = doorHinge(d), dir = doorDir(d, 0);
      g.strokeStyle = 'rgba(95,225,255,0.5)';
      g.beginPath(); g.moveTo(X(h.x), Z(h.z)); g.lineTo(X(h.x + dir.x * DOOR_W), Z(h.z + dir.z * DOOR_W)); g.stroke();
    }
    const ex = layout.extraction;
    g.setLineDash([3, 3]); g.strokeStyle = '#3dff7a'; g.strokeRect(X(ex.x0), Z(ex.z0), (ex.x1 - ex.x0) * sc, (ex.z1 - ex.z0) * sc); g.setLineDash([]);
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
