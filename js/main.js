// =============================================================================
// main.js — entry point. Handles the menu, picks a role and starts it.
//   HOST  -> Overseer (creates the room, is the authority)
//   JOIN  -> Thief (enters the room code, or opens an invite link ?join=CODE)
//   SOLO  -> Thief alone, no network (practice the look/doors/loot)
//   LOCAL -> two tabs of the same browser talk over BroadcastChannel
// =============================================================================
import { audio } from './audio.js';
import { Net } from './net.js';
import { toast, requestLock } from './state.js';
import { Thief } from './thief.js';
import { Overseer } from './overseer.js';
import { settings, onSettings, initSettingsUI, openSettings } from './settings.js';

initSettingsUI();
onSettings(s => audio.setVolume(s.volume));
/** Start audio (needs a click) at the saved volume. */
function initAudio() { audio.init(); audio.setVolume(settings.volume); }

const $ = id => document.getElementById(id);
let game = null;          // the running Thief or Overseer
let role = null;          // 'overseer' | 'thief' | 'solo'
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
const backToMenu = () => {
  window.removeEventListener('beforeunload', guardUnload);
  net?.destroy();
  // Drop ?join=... so the menu comes back clean.
  location.href = location.pathname;
};
$('btn-back').onclick = backToMenu;
$('btn-menu').onclick = backToMenu;

// Ask before closing/reloading the tab mid-game (catches a stray Ctrl+W).
function guardUnload(e) { e.preventDefault(); e.returnValue = ''; }

function deliver(msg) {
  if (game) game.handleMessage(msg);
  else pending.push(msg);
}

// =============================================================================
// OVERSEER (host)
// =============================================================================
async function startOverseer({ local = false } = {}) {
  initAudio();                  // user gesture: unlock audio
  role = 'overseer';
  $('menu').classList.add('hidden');
  const status = $('ov-status');
  window.addEventListener('beforeunload', guardUnload);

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
  game = new Overseer({ net });
  if (local) $('icpt-status').textContent = 'LOCAL TEST — SIMULATED BREATHING ONLY';

  // End screen: the host can start a new round in the same room.
  $('btn-newround').classList.remove('hidden');
  $('btn-newround').onclick = () => game.newRound();

  const tryHost = async () => {
    try {
      showConnect('OPENING ROOM…', 'Contacting the PeerJS server.');
      const code = await net.host({ local });
      $('ov-code').textContent = local ? 'ROOM: LOCAL' : `ROOM CODE: ${code}`;
      if (!local) {
        const link = `${location.origin}${location.pathname}?join=${code}${location.search.replace(/^\?/, '&').replace(/&?join=[^&]*/, '')}`;
        $('btn-copy').classList.remove('hidden');
        $('btn-copy').onclick = async () => {
          try { await navigator.clipboard.writeText(link); toast('Invite link copied.'); }
          catch { toast(link, 10000); }
        };
      }
      hideConnect();
      game.log(local ? 'Local test room open. Open another tab → LOCAL TEST: THIEF TAB.' :
        `Room open. Give the Thief this code: ${code}`, 'warn');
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
async function startThief({ local = false } = {}) {
  const code = local ? 'LOCAL' : $('code').value.trim().toUpperCase();
  if (!local && !/^[A-Z0-9]{5}$/.test(code)) { toast('Enter the 5-character room code from the Overseer.'); return; }
  initAudio();                  // user gesture: unlock audio
  role = 'thief';
  $('menu').classList.add('hidden');

  // Microphone (optional). In local mode there is no voice transport, skip it.
  if (!local) {
    showConnect('MICROPHONE', 'Allow microphone access so the Overseer can hear you… (headphones recommended)');
    const micOk = await audio.startMic();
    if (!micOk) toast('No microphone — playing without voice. The Overseer will still hear your breathing.', 6000);
  }

  net = new Net({
    onMessage: deliver,
    onStatus: (state, text) => {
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

  const tryJoin = async () => {
    try {
      showConnect('CONNECTING…', local ? 'Looking for the Overseer tab (open LOCAL TEST: OVERSEER TAB in another tab).' : `Joining room ${code}…`);
      await net.join(code, { local });
      if (local) await waitFor(() => net.connected, 60000);
      showConnect('CONNECTED', 'You are inside the perimeter. Find the VAULT, take the loot, get back to the EXIT.', { begin: true });
      $('btn-begin').onclick = () => {
        hideConnect();
        window.addEventListener('beforeunload', guardUnload);
        beginThief(net);
        if (!local) net.callMic(audio.sendStream);
      };
    } catch (e) {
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
        requestLock($('game'));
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
  while (pending.length) game.handleMessage(pending.shift());
  audio.startAmbience();
  requestLock($('game'));
}

// =============================================================================
// Menu buttons
// =============================================================================
$('btn-host').onclick = () => startOverseer();
$('btn-join').onclick = () => startThief();
$('btn-local-host').onclick = () => startOverseer({ local: true });
$('btn-local-join').onclick = () => startThief({ local: true });
$('btn-solo').onclick = () => {
  initAudio();
  role = 'solo';
  $('menu').classList.add('hidden');
  beginThief(null);
  $('btn-newround').classList.remove('hidden');
  $('btn-newround').onclick = () => game.reset();
  toast('Solo practice: no Overseer. Steal the loot and reach the EXIT.');
};
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') startThief(); });
$('btn-help').onclick = () => $('help').classList.remove('hidden');
$('btn-settings').onclick = () => openSettings();
$('btn-ov-settings').onclick = () => openSettings();
$('btn-help-close').onclick = () => $('help').classList.add('hidden');

// Invite links: ?join=CODE pre-fills the code.
const invite = new URLSearchParams(location.search).get('join');
if (invite) {
  $('code').value = invite.toUpperCase().slice(0, 5);
  $('menu-status').textContent = `Invite for room ${$('code').value} — click JOIN (THIEF).`;
}

// Friendly warnings
if (!window.isSecureContext) toast('Open this page over HTTPS or localhost — mic and mouse lock need it.', 8000);
if (typeof window.Peer === 'undefined') $('menu-status').textContent = 'PeerJS did not load — online play unavailable (solo & local test still work).';

// Debug handle for the browser console: blindside.game is the running Thief/Overseer.
window.blindside = { get game() { return game; }, get net() { return net; } };
