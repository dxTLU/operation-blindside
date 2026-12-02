// =============================================================================
// main.js — entry point. Handles the menu, picks a role and starts it.
//   HOST  -> Overseer (creates the room, is the authority)
//   JOIN  -> Thief (enters the room code)
//   SOLO  -> Thief alone, no network (practice the look/doors/loot)
//   LOCAL -> two tabs of the same browser talk over BroadcastChannel
// =============================================================================
import { audio } from './audio.js';
import { Net } from './net.js';
import { toast } from './state.js';
import { Thief } from './thief.js';
import { Overseer } from './overseer.js';

const $ = id => document.getElementById(id);
let game = null;          // the running Thief or Overseer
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
$('btn-back').onclick = () => location.reload();

function deliver(msg) {
  if (game) game.handleMessage(msg);
  else pending.push(msg);
}

// =============================================================================
// OVERSEER (host)
// =============================================================================
async function startOverseer({ local = false } = {}) {
  audio.init();                 // user gesture: unlock audio
  $('menu').classList.add('hidden');
  const status = $('ov-status');

  const net = new Net({
    onMessage: deliver,
    onStatus: (state, text) => {
      status.textContent = text;
      status.className = 'status ' + (state === 'connected' ? 'ok' : state === 'disconnected' || state === 'error' ? 'bad' : '');
      if (state === 'connected') { toast('Thief connected.'); game?.log('Link established.'); }
      if (state === 'disconnected') { toast(text, 6000); game?.log('LINK LOST: ' + text, 'warn'); game?.onDisconnect(); }
    },
    onStream: stream => {
      audio.attachIntercept(stream);
      $('icpt-status').textContent = 'CARRIER LOCKED — LIVE MIC';
      game?.log('Audio bug carrier locked.', 'warn');
    },
  });
  game = new Overseer({ net });
  if (local) $('icpt-status').textContent = 'LOCAL TEST — SIMULATED BREATHING ONLY';

  const tryHost = async () => {
    try {
      showConnect('OPENING ROOM…', 'Contacting the PeerJS server.');
      const code = await net.host({ local });
      $('ov-code').textContent = local ? 'ROOM: LOCAL' : `ROOM CODE: ${code}`;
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
  audio.init();                 // user gesture: unlock audio
  $('menu').classList.add('hidden');

  // Microphone (optional). In local mode there is no voice transport, skip it.
  let micOk = false;
  if (!local) {
    showConnect('MICROPHONE', 'Allow microphone access so the Overseer can hear you… (headphones recommended)');
    micOk = await audio.startMic();
    if (!micOk) toast('No microphone — playing without voice. The Overseer will still hear your breathing.', 6000);
  }

  const net = new Net({
    onMessage: deliver,
    onStatus: (state, text) => {
      if (state === 'disconnected') {
        game?.onDisconnect();
        showConnect('CONNECTION LOST', `${text} The round cannot continue.`);
      }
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

function beginThief(net) {
  game = new Thief({ net });
  while (pending.length) game.handleMessage(pending.shift());
  audio.startAmbience();
  $('game').requestPointerLock();
}

// =============================================================================
// Menu buttons
// =============================================================================
$('btn-host').onclick = () => startOverseer();
$('btn-join').onclick = () => startThief();
$('btn-local-host').onclick = () => startOverseer({ local: true });
$('btn-local-join').onclick = () => startThief({ local: true });
$('btn-solo').onclick = () => {
  audio.init();
  $('menu').classList.add('hidden');
  beginThief(null);
  toast('Solo practice: no Overseer. Steal the loot and reach the EXIT.');
};
$('code').addEventListener('keydown', e => { if (e.key === 'Enter') startThief(); });
$('btn-help').onclick = () => $('help').classList.remove('hidden');
$('btn-help-close').onclick = () => $('help').classList.add('hidden');

// Friendly warnings
if (!window.isSecureContext) toast('Open this page over HTTPS or localhost — mic and mouse lock need it.', 8000);
if (typeof window.Peer === 'undefined') $('menu-status').textContent = 'PeerJS did not load — online play unavailable (solo & local test still work).';

// Debug handle for the browser console: blindside.game is the running Thief/Overseer.
window.blindside = { get game() { return game; } };
