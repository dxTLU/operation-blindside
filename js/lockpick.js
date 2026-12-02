// =============================================================================
// lockpick.js — the lockpicking mini-game (HTML overlay).
// A needle sweeps back and forth across a bar. Press SPACE (or click) while
// it's inside the green "sweet spot" to set a pin. Miss = a loud scrape that
// the Overseer hears, and that pin slips. Set all pins (~5–8 s) to open.
// Moving (WASD) or pressing E / Esc cancels.
// =============================================================================
import { CFG } from './state.js';

const $ = id => document.getElementById(id);

export class Lockpick {
  /** hooks: { onSet(), onFail(), onDone(), onCancel() } */
  constructor(hooks) {
    this.hooks = hooks;
    this.active = false;
  }

  /** opts: { pins (default CFG.PICK_PINS), bonus (extra sweet-spot width) } — the FAST LOCKPICK item. */
  start(doorName, opts = {}) {
    this.active = true;
    this.pins = 0;
    this.maxPins = opts.pins || CFG.PICK_PINS;
    this.bonus = opts.bonus || 0;
    this.t = 0;
    this.speed = 0.9;              // sweeps per second
    this.cool = 0;                 // brief lockout after a miss
    this._newZone();
    $('lp-title').textContent = `PICKING LOCK — ${doorName}`;
    $('lockpick').classList.remove('hidden');
    this._drawPins();
  }

  stop() {
    this.active = false;
    $('lockpick').classList.add('hidden');
  }

  _newZone() {
    this.zoneW = 0.2 + this.bonus - this.pins * 0.03;  // harder each pin
    this.zone = 0.1 + Math.random() * (0.8 - this.zoneW);
    const z = $('lp-zone');
    z.style.left = (this.zone * 100) + '%';
    z.style.width = (this.zoneW * 100) + '%';
  }

  _drawPins() {
    $('lp-pins').innerHTML = Array.from({ length: this.maxPins }, (_, i) =>
      `<span class="${i < this.pins ? 'set' : ''}"></span>`).join('');
  }

  /** Needle position 0..1 (ping-pong). */
  get needle() { const p = (this.t * this.speed) % 2; return p < 1 ? p : 2 - p; }

  update(dt) {
    if (!this.active) return;
    this.t += dt;
    this.cool = Math.max(0, this.cool - dt);
    $('lp-needle').style.left = (this.needle * 100) + '%';
    $('lockpick').classList.toggle('cool', this.cool > 0);
  }

  /** SPACE / click */
  attempt() {
    if (!this.active || this.cool > 0) return;
    const n = this.needle;
    if (n >= this.zone && n <= this.zone + this.zoneW) {
      this.pins++;
      this.hooks.onSet?.();
      this._drawPins();
      if (this.pins >= this.maxPins) { this.stop(); this.hooks.onDone?.(); return; }
      this.speed += 0.25;
      this._newZone();
    } else {
      this.cool = 0.7;
      if (this.pins > 0) this.pins--;      // a pin slips
      this._drawPins();
      $('lockpick').classList.remove('shake'); void $('lockpick').offsetWidth; $('lockpick').classList.add('shake');
      this.hooks.onFail?.();
    }
  }
}
