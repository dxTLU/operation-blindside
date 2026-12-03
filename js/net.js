// =============================================================================
// net.js — networking wrapper.
//   * 'peer'  transport: PeerJS (WebRTC). DataConnection for game messages,
//               MediaConnection for the Thief's microphone (Thief -> Overseer).
//   * 'local' transport: BroadcastChannel — two tabs of the same browser.
//               Handy for testing without internet (no mic audio).
// Usage:
//   const net = new Net({ onMessage, onStatus, onStream });
//   const code = await net.host();      // Overseer
//   await net.join('ABCDE');            // Thief
//   net.send({ t: MSG.POS, ... });
//   await net.reconnect();              // Thief, after a drop
// onStatus(state, text): 'waiting' | 'connected' | 'disconnected' | 'error' | 'full'
//
// Server/TURN can be overridden without editing code, via URL parameters:
//   ?peerserver=my.host.com:9000/myapp   (self-hosted PeerJS server)
//   ?turn=turn:turn.example.com:3478&turnuser=USER&turnpass=PASS
// =============================================================================
import { applyTune } from './tune.js';
import { MSG, CFG, TURN_SERVERS, PEER_SERVER } from './state.js';

const PREFIX = 'blindside-';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I confusion

export function randomCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += ALPHABET[(Math.random() * ALPHABET.length) | 0];
  return s;
}

/**
 * Deployment config: ./config.json next to index.html (the server/ kit writes
 * one). Lets a self-hosted install point every player at its own signalling
 * and TURN servers without URL parameters or code edits:
 *   { "peerServer": { "host": "...", "port": 443, "path": "/blindside", "secure": true },
 *     "turn": [{ "urls": "turn:...", "username": "...", "credential": "..." }],
 *     "lobby": true }        // the server allows peer discovery -> public lobby browser
 */
export const RUNTIME = { peerServer: null, turn: [], lobby: false, loaded: false };
export async function loadRuntimeConfig() {
  if (RUNTIME.loaded) return RUNTIME;
  try {
    const r = await fetch('./config.json', { cache: 'no-cache' });
    if (r.ok) {
      const c = await r.json();
      if (c.peerServer && c.peerServer.host) RUNTIME.peerServer = c.peerServer;
      if (Array.isArray(c.turn)) RUNTIME.turn = c.turn.filter(t => t && t.urls);
      RUNTIME.lobby = !!c.lobby;
      applyTune(c.tune);
    }
  } catch { /* no config: defaults */ }
  RUNTIME.loaded = true;
  return RUNTIME;
}

/** Build PeerJS options from config.json, state.js constants and URL parameters (in rising priority). */
function peerOptions() {
  const q = new URLSearchParams(location.search);
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
    ...TURN_SERVERS,
    ...RUNTIME.turn,
  ];
  if (q.get('turn')) {
    iceServers.push({ urls: q.get('turn'), username: q.get('turnuser') || '', credential: q.get('turnpass') || '' });
  }
  const opts = { debug: 1, config: { iceServers } };
  // Custom signalling server: state.js PEER_SERVER, or ?peerserver=host:port/path
  let server = PEER_SERVER ? { ...PEER_SERVER } : RUNTIME.peerServer ? { ...RUNTIME.peerServer } : null;
  const qs = q.get('peerserver');
  if (qs) {
    const m = qs.match(/^([^:/]+)(?::(\d+))?(\/.*)?$/);
    if (m) {
      const isLocal = /^(localhost|127\.|192\.168\.|10\.)/.test(m[1]);
      server = { host: m[1], port: +(m[2] || (isLocal ? 9000 : 443)), path: m[3] || '/', secure: q.get('secure') ? q.get('secure') === '1' : !isLocal };
    }
  }
  if (server) Object.assign(opts, server);
  return opts;
}

export class Net {
  constructor({ onMessage = () => {}, onStatus = () => {}, onStream = () => {} } = {}) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onStream = onStream;
    this.connected = false;
    this.lastHeard = 0;
    this.role = null;
    this.transport = null;
    this.destroyed = false;
  }

  // ---------------------------------------------------------------------------
  // HOST (Overseer)
  // ---------------------------------------------------------------------------
  async host({ local = false, code: wanted = null } = {}) {
    this.role = 'host';
    if (local) return this._localStart('LOCAL');
    if (typeof window.Peer === 'undefined') {
      throw new Error('PeerJS failed to load (are you offline or is a blocker active?)');
    }
    this.transport = 'peer';
    // Try a few codes in case one is already taken.
    for (let attempt = 0; attempt < 4; attempt++) {
      // A role swap asks for a specific code first (the other player joins it).
      const code = attempt === 0 && wanted ? wanted : randomCode();
      try {
        await this._openPeer(PREFIX + code);
        this.code = code;
        this.peer.on('connection', conn => this._acceptConn(conn));
        this.peer.on('call', call => {
          // Only one bug at a time: drop any older call (e.g. after a reconnect).
          if (this.mediaCall && this.mediaCall !== call) { try { this.mediaCall.close(); } catch {} }
          this.mediaCall = call;
          call.answer(); // receive only; we send nothing back
          call.on('stream', s => this.onStream(s));
        });
        this._keepSignalling();
        this.onStatus('waiting', `ROOM ${code} — WAITING FOR THIEF`);
        return code;
      } catch (e) {
        if (e.type !== 'unavailable-id') throw e;
      }
    }
    throw new Error('Could not reserve a room code. Try again.');
  }

  /** The PeerJS cloud drops idle websockets; reconnect so new joins still work. */
  _keepSignalling() {
    this.peer.on('disconnected', () => {
      if (this.destroyed) return;
      if (!this.connected) this.onStatus('waiting', 'RECONNECTING TO SIGNAL SERVER…');
      setTimeout(() => { if (!this.destroyed && this.peer.disconnected) this.peer.reconnect(); }, 1500);
    });
    this.peer.on('open', () => {
      if (!this.connected) this.onStatus('waiting', `ROOM ${this.code} — WAITING FOR THIEF`);
    });
    this.peer.on('error', e => {
      // Errors after start-up are mostly harmless ('peer-unavailable' for a
      // closed thief, transient 'network'); report them without killing the room.
      console.warn('PeerJS error:', e.type, e.message);
      if (e.type === 'network' || e.type === 'server-error' || e.type === 'socket-error') {
        if (!this.connected) this.onStatus('error', 'SIGNAL SERVER UNREACHABLE — RETRYING…');
      }
    });
  }

  _acceptConn(conn) {
    // One Thief at a time. A newer connection replaces a stale one (a Thief
    // rejoining after a drop), but never a healthy, active one.
    // "Gone" means the same as for the heartbeat: silent for PING_TIMEOUT.
    const healthy = this.conn && this.conn.open && this.connected &&
      performance.now() - this.lastHeard < CFG.PING_TIMEOUT * 1000;
    if (healthy) {
      conn.on('open', () => { conn.send(JSON.stringify({ t: MSG.FULL })); setTimeout(() => conn.close(), 500); });
      return;
    }
    if (this.conn && this.conn !== conn) { try { this.conn.close(); } catch {} }
    this.connected = false;
    this.conn = conn;
    conn.on('open', () => { if (this.conn === conn) this._markConnected(); });
    conn.on('data', d => { if (this.conn === conn) this._receive(d); });
    conn.on('close', () => { if (this.conn === conn) this._markDisconnected('Thief disconnected.'); });
    conn.on('error', () => { if (this.conn === conn) this._markDisconnected('Connection error.'); });
  }

  // ---------------------------------------------------------------------------
  // JOIN (Thief)
  // ---------------------------------------------------------------------------
  async join(code, { local = false } = {}) {
    this.role = 'thief';
    code = (code || '').trim().toUpperCase();
    if (local || code === 'LOCAL') return this._localStart('LOCAL');
    if (typeof window.Peer === 'undefined') {
      throw new Error('PeerJS failed to load (are you offline or is a blocker active?)');
    }
    if (!/^[A-Z0-9]{5}$/.test(code)) throw new Error('Room codes are 5 letters/numbers.');
    this.transport = 'peer';
    this.code = code;
    if (!this.peer || this.peer.destroyed) {
      await this._openPeer(undefined);
      this.peer.on('disconnected', () => {
        // Losing the signal server doesn't break an open data channel, but we
        // need it to rejoin later, so quietly reconnect.
        setTimeout(() => { if (!this.destroyed && this.peer.disconnected) this.peer.reconnect(); }, 1500);
      });
    }
    return this._connectToHost();
  }

  _connectToHost() {
    return new Promise((resolve, reject) => {
      if (this.conn) { try { this.conn.close(); } catch {} }
      const conn = this.peer.connect(PREFIX + this.code, { reliable: true });
      this.conn = conn;
      let done = false;
      const fail = err => { if (done) return; done = true; clearTimeout(timer); this.peer.off('error', onErr); reject(err); };
      const timer = setTimeout(() => fail(new Error(
        'Timed out connecting. The room may not exist, or your network blocks WebRTC (try another network or add a TURN server — see README).')), 15000);
      const onErr = e => {
        if (e.type === 'peer-unavailable') fail(new Error(`Room ${this.code} not found. Check the code, and that the Overseer's page is still open.`));
        else if (['network', 'server-error', 'socket-error', 'socket-closed', 'browser-incompatible', 'webrtc'].includes(e.type)) fail(new Error(`Network error: ${e.type}`));
      };
      this.peer.on('error', onErr);
      conn.on('open', () => {
        if (done) return;
        done = true; clearTimeout(timer); this.peer.off('error', onErr);
        this._markConnected();
        this.send({ t: MSG.HELLO });
        resolve(this.code);
      });
      conn.on('data', d => { if (this.conn === conn) this._receive(d); });
      conn.on('close', () => { if (this.conn === conn) this._markDisconnected('Overseer disconnected.'); });
      conn.on('error', () => { if (this.conn === conn) this._markDisconnected('Connection error.'); });
    });
  }

  /** Thief: try to get back into the same room after a drop. */
  async reconnect() {
    if (this.transport === 'local') {
      this._localHello();
      await new Promise((res, rej) => {
        const t0 = performance.now();
        const tick = () => this.connected && this.welcomed ? res() : performance.now() - t0 > 8000 ? rej(new Error('No answer')) : setTimeout(tick, 200);
        tick();
      });
      return;
    }
    if (!this.peer || this.peer.destroyed) await this._openPeer(undefined);
    else if (this.peer.disconnected) {
      this.peer.reconnect();
      await new Promise(r => setTimeout(r, 1500));
    }
    await this._connectToHost();
    if (this.micStream) this.callMic(this.micStream);
  }

  /** Thief: send the microphone/bug stream to the Overseer. */
  callMic(stream) {
    if (this.transport !== 'peer' || !stream || !this.peer) return;
    this.micStream = stream;
    try {
      if (this.mediaCall) { try { this.mediaCall.close(); } catch {} }
      this.mediaCall = this.peer.call(PREFIX + this.code, stream);
    } catch (e) { console.warn('Mic call failed', e); }
  }

  // ---------------------------------------------------------------------------
  // Shared
  // ---------------------------------------------------------------------------
  _openPeer(id) {
    return new Promise((resolve, reject) => {
      const opts = peerOptions();
      const peer = id ? new window.Peer(id, opts) : new window.Peer(opts);
      const timer = setTimeout(() => { peer.destroy(); reject(new Error('Could not reach the PeerJS server (timeout).')); }, 12000);
      peer.once('open', () => { clearTimeout(timer); this.peer = peer; resolve(); });
      peer.once('error', e => { clearTimeout(timer); peer.destroy(); reject(e); });
    });
  }

  _localStart(code) {
    this.transport = 'local';
    this.code = code;
    this.bc = new BroadcastChannel('blindside-local');
    this.bc.onmessage = ev => {
      const { from, msg } = ev.data || {};
      if (!msg || from === this.role) return; // ignore our own role's messages
      if (msg.t === MSG.WELCOME) this.welcomed = true;
      if (!this.connected) this._markConnected();
      this._receive(msg);
    };
    if (this.role === 'host') {
      this.onStatus('waiting', 'LOCAL TEST ROOM — OPEN A 2ND TAB: LOCAL TEST: THIEF TAB');
    } else {
      this.onStatus('waiting', 'LOOKING FOR THE OVERSEER TAB…');
      this._localHello();
    }
    return Promise.resolve(code);
  }

  /**
   * Keep saying hello until the host tab answers with a WELCOME. Any other
   * host message (a guard update, a ping) only proves the tab exists: if our
   * first HELLO went out before it was listening, it never saw us.
   */
  _localHello() {
    this.welcomed = false;
    clearTimeout(this._helloTimer);
    const hello = () => {
      if (this.welcomed || this.destroyed) return;
      this.send({ t: MSG.HELLO });
      this._helloTimer = setTimeout(hello, 1000);
    };
    hello();
  }

  _markConnected() {
    this.connected = true;
    this.lastHeard = performance.now();
    this.onStatus('connected', 'CONNECTED');
    clearInterval(this._pingTimer);
    // Heartbeat: notice silent drops (closed laptop lid, network loss).
    this._pingTimer = setInterval(() => {
      this.send({ t: MSG.PING });
      if (performance.now() - this.lastHeard > CFG.PING_TIMEOUT * 1000) {
        this._markDisconnected('Connection lost (no response).');
      }
    }, CFG.PING_EVERY * 1000);
  }

  _markDisconnected(text) {
    if (!this.connected || this.destroyed) return;
    this.connected = false;
    clearInterval(this._pingTimer);
    this._pingTimer = null;
    this.onStatus('disconnected', text);
  }

  _receive(data) {
    this.lastHeard = performance.now();
    let msg = data;
    if (typeof data === 'string') { try { msg = JSON.parse(data); } catch { return; } }
    if (!msg || typeof msg.t !== 'string') return;
    if (msg.t === MSG.PONG) return;
    if (msg.t === MSG.PING) { if (this.role === 'host' && this.transport === 'peer') this.send({ t: MSG.PONG }); return; }
    if (msg.t === MSG.FULL) { this.full = true; this.onStatus('full', 'That room already has a Thief.'); return; }
    if (msg.t === MSG.WELCOME) this.welcomed = true;
    this.onMessage(msg);
  }

  send(msg) {
    if (this.destroyed) return;
    if (this.transport === 'local') {
      this.bc?.postMessage({ from: this.role, msg });
    } else if (this.conn && this.conn.open) {
      try { this.conn.send(JSON.stringify(msg)); } catch (e) { console.warn('send failed', e); }
    }
  }

  destroy() {
    this.destroyed = true;
    this.connected = false;
    clearInterval(this._pingTimer);
    clearTimeout(this._helloTimer);
    this.bc?.close();
    this.peer?.destroy();
  }
}
