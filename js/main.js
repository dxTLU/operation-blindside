// =============================================================================
// main.js — entry point. Menu, role selection, match flow.
//   HOST  -> Overseer (creates the room, is the authority)
//   JOIN  -> Thief (enters the room code, or opens an invite link ?join=CODE)
//   SOLO  -> Thief alone, no network
//   LOCAL -> two tabs of the same browser talk over BroadcastChannel
//
// Matches are best of 3. Between rounds the players can SWAP ROLES: the old
// Thief re-hosts a room with a fresh code and the old Overseer joins it. That
// happens with a page reload (?auto=host|join&code=…); the match score lives
// in sessionStorage so it survives.
// =============================================================================
import { audio } from './audio.js';
import { Net, randomCode, loadRuntimeConfig } from './net.js';
import { MSG, toast, requestLock } from './state.js';
import { Thief } from './thief.js';
import { Overseer } from './overseer.js';
import { settings, onSettings, initSettingsUI, openSettings } from './settings.js';
import { newMatch, loadMatch, saveMatch, clearMatch, showBriefing } from './match.js';
import { preloadCharacter } from './characters.js';
import { initTuneOverlay } from './tune.js';

// Start fetching the animated characters right away (the menu hides the wait).
preloadCharacter('guard'); preloadCharacter('thief');

initSettingsUI();
initTuneOverlay();
const configReady = loadRuntimeConfig();   // ./config.json (self-hosted servers)
onSettings(s => { audio.setVolume(s.volume); audio.setMusicVolume(s.music); });
/** Start audio (needs a click) at the saved volume. */
function initAudio() { audio.init(); audio.setVolume(settings.volume); audio.setMusicVolume(settings.music); }

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
let game = null;          // the running Thief or Overseer
let net = null;
const pending = [];       // messages that arrive before the game object exists

// ---- Connection overlay helpers ----
function showConnect(title, text, { begin = false, retry = false } = {}) {
  $('connect-overlay').classList.remove('hidden');
  $('connect-title').textContent = title;
  $('connect-text').textContent = text;
  $('btn-begin').classList.toggle('hidden', !begin);
  $('btn-retry').classList.toggle('hidden', !retry);
}
const hideConnect = () => $('connect-overlay').classList.add('hidden');

/** Page URL keeping only "settings" params (peer server, TURN). */
function baseUrl(extra = {}) {
  const q = new URLSearchParams(location.search);
  for (const k of ['join', 'auto', 'code']) q.delete(k);
  for (const k in extra) q.set(k, extra[k]);
  const qs = q.toString();
  return location.pathname + (qs ? '?' + qs : '');
}
function backToMenu() {
  window.removeEventListener('beforeunload', guardUnload);
  net?.destroy();
  clearMatch();
  location.href = baseUrl();
}
$('btn-back').onclick = backToMenu;

// Ask before closing/reloading the tab mid-game (catches a stray Ctrl+W).
function guardUnload(e) { e.preventDefault(); e.returnValue = ''; }

function deliver(msg) {
  if (game) game.handleMessage(msg);
  else pending.push(msg);
}

/** Show each role's briefing once per browser-tab session. */
async function briefOnce(role) {
  const k = 'blindside.brief.' + role;
  try { if (sessionStorage.getItem(k)) return; sessionStorage.setItem(k, '1'); } catch { /* ignore */ }
  await showBriefing(role);
}

/** Reload into the other role for the next round of the match. */
function goTo(auto, code) {
  window.removeEventListener('beforeunload', guardUnload);
  setTimeout(() => { net?.destroy(); location.href = baseUrl({ auto, code }); }, 700);  // let the last messages flush
}

// =============================================================================
// OVERSEER (host)
// =============================================================================
async function startOverseer({ local = false, code = null, continuing = false } = {}) {
  await configReady;
  initAudio();
  $('menu').classList.add('hidden');
  const status = $('ov-status');
  window.addEventListener('beforeunload', guardUnload);
  const match = (continuing && loadMatch()) || newMatch();
  saveMatch(match);

  net = new Net({
    onMessage: deliver,
    onStatus: (state, text) => {
      status.textContent = text;
      status.className = 'status ' + (state === 'connected' ? 'ok' : state === 'disconnected' || state === 'error' ? 'bad' : '');
      if (state === 'connected') { toast('Thief connected.'); game?.log('Link established.'); }
      if (state === 'disconnected') {
        toast(text + ' They can rejoin with the same code.', 6000);
        game?.log('LINK LOST: ' + text + ' Waiting for them to rejoin…', 'warn');
        game?.onDisconnect();
      }
    },
    onStream: stream => {
      audio.attachIntercept(stream);
      $('icpt-status').textContent = 'CARRIER LOCKED — LIVE MIC';
      game?.log('Audio bug carrier locked.', 'warn');
    },
  });
  game = new Overseer({
    net, match,
    // Both players ready with SWAP ROLES on: hand the room over.
    onNextRound: (m) => {
      const next = local ? 'LOCAL' : randomCode();
      net.send({ t: MSG.NEXT, swap: true, code: next, match: m });
      game.log('Swapping roles… you are the THIEF next.', 'warn');
      goTo('join', next);
    },
  });
  game.onMenu = backToMenu;
  if (local) $('icpt-status').textContent = 'LOCAL TEST — SIMULATED BREATHING ONLY';

  const tryHost = async () => {
    try {
      showConnect('OPENING ROOM…', 'Contacting the PeerJS server.');
      const got = await net.host({ local, code });
      $('ov-code').textContent = local ? 'ROOM: LOCAL' : `ROOM CODE: ${got}`;
      if (!local) {
        const link = `${location.origin}${baseUrl({ join: got })}`;
        $('btn-copy').classList.remove('hidden');
        $('btn-copy').onclick = async () => {
          try { await navigator.clipboard.writeText(link); toast('Invite link copied.'); }
          catch { toast(link, 10000); }
        };
      }
      hideConnect();
      game.log(local ? 'Local test room open. Open another tab → LOCAL TEST: THIEF TAB.' :
        `Room open. Give the Thief this code: ${got}`, 'warn');
      briefOnce('overseer');
    } catch (e) {
      showConnect('COULD NOT OPEN ROOM', `${e.message || e.type || e}. Check your connection and retry.`, { retry: true });
      $('btn-retry').onclick = tryHost;
    }
  };
  tryHost();
}

// =============================================================================
// THIEF (join)
// =============================================================================
async function startThief({ local = false, code: forced = null, continuing = false } = {}) {
  await configReady;
  const code = local ? 'LOCAL' : (forced || $('code').value.trim().toUpperCase());
  if (!local && !/^[A-Z0-9]{5}$/.test(code)) { toast('Enter the 5-character room code from the Overseer.'); return; }
  initAudio();
  $('menu').classList.add('hidden');

  if (!local) {
    showConnect('MICROPHONE', 'Allow microphone access so the Overseer can hear you… (headphones recommended)');
    const micOk = await audio.startMic();
    if (!micOk) toast('No microphone — playing without voice. The Overseer will still hear your breathing.', 6000);
  }

  net = new Net({
    onMessage: deliver,
    onStatus: (state, text) => {
      if (state === 'full') {           // turned away: don't keep knocking
        reconnecting = false;
        net.destroy();
        if (game) game.onDisconnect();
        showConnect('ROOM FULL', `${text} Ask the Overseer for a new room code.`, { retry: true });
        $('btn-retry').onclick = () => backToMenu();
        return;
      }
      if (state === 'disconnected' && game) {
        game.onDisconnect();
        autoReconnect(text, local);
      } else if (state === 'disconnected') {
        showConnect('CONNECTION LOST', `${text} Try joining again.`, { retry: true });
        $('btn-retry').onclick = () => location.reload();
      }
      if (state === 'error') toast(text, 6000);
    },
  });

  // After a role swap the new Overseer may still be opening the room: keep trying.
  const deadline = performance.now() + (continuing ? 30000 : 0);
  const tryJoin = async () => {
    try {
      showConnect('CONNECTING…', local ? 'Looking for the Overseer tab (open LOCAL TEST: OVERSEER TAB in another tab).'
        : continuing ? `Waiting for the new Overseer to open room ${code}…` : `Joining room ${code}…`);
      await net.join(code, { local });
      // Wait for the Overseer's WELCOME (or a ROOM FULL turn-away) before going on.
      await waitFor(() => (net.connected && net.welcomed) || net.full || net.destroyed, local ? 60000 : 20000);
      if (net.full || net.destroyed) return;     // the ROOM FULL screen is already up
      hideConnect();
      await briefOnce('thief');
      showConnect('CONNECTED', 'Pick your kit and your way in, scout with the drone, then go: keycard → loot → any open exit.', { begin: true });
      $('btn-begin').onclick = () => {
        hideConnect();
        window.addEventListener('beforeunload', guardUnload);
        beginThief(net);
        if (!local) net.callMic(audio.sendStream);
      };
    } catch (e) {
      if (performance.now() < deadline) { setTimeout(tryJoin, 1500); return; }
      showConnect('COULD NOT CONNECT', e.message || String(e), { retry: true });
      $('btn-retry').onclick = tryJoin;
    }
  };
  tryJoin();
}

/** Thief lost the link mid-round: keep trying to rejoin the same room. */
let reconnecting = false;
async function autoReconnect(reason, local) {
  if (reconnecting) return;
  reconnecting = true;
  for (let attempt = 1; attempt <= 20 && reconnecting; attempt++) {
    showConnect('CONNECTION LOST', `${reason} Reconnecting… (attempt ${attempt}/20)`);
    try {
      await net.reconnect();
      reconnecting = false;
      showConnect('RECONNECTED', 'Link restored. The round continues.', { begin: true });
      $('btn-begin').onclick = () => {
        hideConnect();
        game.onReconnect();
        if (!game.over) requestLock($('game'));
      };
      return;
    } catch (e) {
      console.warn('Reconnect failed:', e.message || e);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  reconnecting = false;
  showConnect('CONNECTION LOST', `${reason} Could not reconnect${local ? ' to the Overseer tab' : ''}.`, { retry: true });
  $('btn-retry').onclick = () => autoReconnect(reason, local);
}

function waitFor(cond, ms) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const tick = () => {
      if (cond()) resolve();
      else if (performance.now() - t0 > ms) reject(new Error('Overseer tab not found. Open it, then retry.'));
      else setTimeout(tick, 200);
    };
    tick();
  });
}

function beginThief(n) {
  game = new Thief({ net: n });
  game.onMenu = backToMenu;
  // Next round with swapped roles: I become the Overseer, hosting the new code.
  game.onNext = m => { if (m.match) saveMatch(m.match); toast('Swapping roles… you are the OVERSEER next.', 3000); goTo('host', m.code); };
  while (pending.length) game.handleMessage(pending.shift());
  audio.startAmbience();
  // (the mouse is captured when the round reaches PREP — the loadout screen needs it)
}

// =============================================================================
// Menu buttons
// =============================================================================
$('btn-host').onclick = () => startOverseer();
$('btn-join').onclick = () => startThief();
$('btn-local-host').onclick = () => startOverseer({ local: true });
$('btn-local-join').onclick = () => startThief({ local: true });
$('btn-solo').onclick = async () => {
  initAudio();
  $('menu').classList.add('hidden');
  await briefOnce('thief');
  beginThief(null);
  $('btn-newround').onclick = () => game.reset();
  toast('Solo practice: no Overseer, no guard. Pick a kit, scout with the drone, steal the loot, reach an EXIT.');
};
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') startThief(); });
$('btn-help').onclick = () => $('help').classList.remove('hidden');
$('btn-help-close').onclick = () => $('help').classList.add('hidden');
$('btn-settings').onclick = () => openSettings();
$('btn-ov-settings').onclick = () => openSettings();

// Invite links: ?join=CODE pre-fills the code.
const invite = params.get('join');
if (invite) {
  $('code').value = invite.toUpperCase().slice(0, 5);
  $('menu-status').textContent = `Invite for room ${$('code').value} — click JOIN (THIEF).`;
}

// Role-swap hand-off: ?auto=host|join&code=… (a click is still needed to
// unlock audio and the mouse, so show a CONTINUE card).
const auto = params.get('auto');
if (auto === 'host' || auto === 'join') {
  const code = params.get('code') || '';
  const local = code === 'LOCAL';
  const m = loadMatch();
  $('menu').classList.add('hidden');
  $('handoff').classList.remove('hidden');
  $('handoff-round').textContent = m ? `ROUND ${m.round} · BEST OF 3 · ${m.wins.A}–${m.wins.B}` : 'NEXT ROUND';
  $('handoff-role').textContent = auto === 'host' ? 'YOU ARE NOW THE OVERSEER' : 'YOU ARE NOW THE THIEF';
  $('handoff-text').textContent = auto === 'host' ? 'You run the building this round.' : 'You go in this round. Your mic will be live again.';
  $('btn-handoff').onclick = () => {
    $('handoff').classList.add('hidden');
    if (auto === 'host') startOverseer({ local, code: local ? null : code, continuing: true });
    else startThief({ local, code, continuing: true });
  };
}

// Friendly warnings
if (!window.isSecureContext) toast('Open this page over HTTPS or localhost — mic and mouse lock need it.', 8000);
if (typeof window.Peer === 'undefined') $('menu-status').textContent = 'PeerJS did not load — online play unavailable (solo & local test still work).';

// Debug handle for the browser console: blindside.game is the running Thief/Overseer.
window.blindside = { get game() { return game; }, get net() { return net; } };
