// =============================================================================
// net.js — networking wrapper.
//   * 'peer'  transport: PeerJS (WebRTC) through the free public PeerJS cloud.
//               DataConnection for game messages, MediaConnection for the mic.
//   * 'local' transport: BroadcastChannel — two tabs of the same browser.
//               Handy for testing without internet (no mic audio).
// Usage:
//   const net = new Net({ onMessage, onStatus, onStream });
//   const code = await net.host();      // Overseer
//   await net.join('ABCDE');            // Thief
//   net.send({ t: MSG.POS, ... });
// onStatus(state, text): state = 'waiting' | 'connected' | 'disconnected' | 'error'
// =============================================================================
import { MSG, CFG, TURN_SERVERS } from './state.js';

const PREFIX = 'blindside-';
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I confusion

function randomCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += ALPHABET[(Math.random() * ALPHABET.length) | 0];
  return s;
}

const PEER_OPTIONS = {
  debug: 1,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:global.stun.twilio.com:3478' },
      ...TURN_SERVERS,
    ],
  },
};

export class Net {
  constructor({ onMessage = () => {}, onStatus = () => {}, onStream = () => {} } = {}) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onStream = onStream;
    this.connected = false;
    this.lastHeard = 0;
    this.role = null;
    this.transport = null;
  }

  // ---------------------------------------------------------------------------
  // HOST (Overseer)
  // ---------------------------------------------------------------------------
  async host({ local = false } = {}) {
    this.role = 'host';
    if (local) return this._localStart('LOCAL');
    if (typeof window.Peer === 'undefined') {
      throw new Error('PeerJS failed to load (are you offline or is a blocker active?)');
    }
    this.transport = 'peer';
    // Try a few codes in case one is already taken.
    for (let attempt = 0; attempt < 4; attempt++) {
      const code = randomCode();
      try {
        await this._openPeer(PREFIX + code);
        this.code = code;
        this.peer.on('connection', conn => this._acceptConn(conn));
        this.peer.on('call', call => {
          call.answer(); // receive only; we send nothing back
          call.on('stream', s => this.onStream(s));
        });
        this.onStatus('waiting', `ROOM ${code} — WAITING FOR THIEF`);
        return code;
      } catch (e) {
        if (e.type !== 'unavailable-id') throw e;
      }
    }
    throw new Error('Could not reserve a room code. Try again.');
  }

  _acceptConn(conn) {
    if (this.conn && this.connected) { conn.close(); return; } // one thief only
    this.conn = conn;
    conn.on('open', () => this._markConnected());
    conn.on('data', d => this._receive(d));
    conn.on('close', () => this._markDisconnected('Thief disconnected.'));
    conn.on('error', () => this._markDisconnected('Connection error.'));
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
    await this._openPeer(undefined);
    return new Promise((resolve, reject) => {
      const conn = this.peer.connect(PREFIX + code, { reliable: true });
      this.conn = conn;
      const timer = setTimeout(() => {
        reject(new Error('Timed out connecting. The room may not exist, or your network blocks WebRTC (try another network or add a TURN server in state.js).'));
      }, 15000);
      this.peer.on('error', e => {
        clearTimeout(timer);
        if (e.type === 'peer-unavailable') reject(new Error(`Room ${code} not found.`));
        else reject(new Error(`Network error: ${e.type || e.message}`));
      });
      conn.on('open', () => {
        clearTimeout(timer);
        this._markConnected();
        this.send({ t: MSG.HELLO });
        resolve(code);
      });
      conn.on('data', d => this._receive(d));
      conn.on('close', () => this._markDisconnected('Overseer disconnected.'));
    });
  }

  /** Thief: send the microphone/bug stream to the Overseer. */
  callMic(stream) {
    if (this.transport !== 'peer' || !stream || !this.peer) return;
    try { this.mediaCall = this.peer.call(PREFIX + this.code, stream); }
    catch (e) { console.warn('Mic call failed', e); }
  }

  // ---------------------------------------------------------------------------
  // Shared
  // ---------------------------------------------------------------------------
  _openPeer(id) {
    return new Promise((resolve, reject) => {
      const peer = id ? new window.Peer(id, PEER_OPTIONS) : new window.Peer(PEER_OPTIONS);
      const timer = setTimeout(() => reject(new Error('Could not reach the PeerJS server (timeout).')), 12000);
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
      if (from === this.role) return; // ignore our own role's messages
      if (!this.connected) this._markConnected();
      this._receive(msg);
    };
    if (this.role === 'host') {
      this.onStatus('waiting', 'LOCAL TEST ROOM — OPEN A 2ND TAB AND JOIN WITH CODE "LOCAL"');
    } else {
      // Keep saying hello until the host tab answers.
      this.onStatus('waiting', 'LOOKING FOR THE OVERSEER TAB…');
      const hello = () => { if (!this.connected) { this.send({ t: MSG.HELLO }); setTimeout(hello, 1000); } };
      hello();
    }
    return Promise.resolve(code);
  }

  _markConnected() {
    if (this.connected && this._pingTimer) return;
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
    if (!this.connected) return;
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
    if (msg.t === MSG.PING) return;
    this.onMessage(msg);
  }

  send(msg) {
    if (this.transport === 'local') {
      this.bc?.postMessage({ from: this.role, msg });
    } else if (this.conn && this.conn.open) {
      this.conn.send(JSON.stringify(msg));
    }
  }

  destroy() {
    clearInterval(this._pingTimer);
    this.bc?.close();
    this.peer?.destroy();
  }
}
