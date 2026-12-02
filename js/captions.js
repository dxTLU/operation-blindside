// =============================================================================
// captions.js — subtitles for speech and important sounds.
//   caption('Hello? Anyone there?', { who: 'GUARD', dir: 'left' })
//   caption('[door creaks]', { kind: 'sfx' })
// Shown bottom-centre, newest last, each fades out after `ms`. Honours the
// SUBTITLES / SOUND CAPTIONS settings. A direction arrow (◀ ▶ ▲ ▼) can say
// where a sound came from.
// =============================================================================
import { settings } from './settings.js';

let box = null;
function ensureBox() {
  if (box) return box;
  box = document.createElement('div');
  box.id = 'captions';
  box.setAttribute('aria-live', 'polite');
  document.body.appendChild(box);
  return box;
}

const recent = new Map();   // text -> time, to avoid spamming the same line

/**
 * @param text  what was said / what was heard
 * @param o     { who, kind: 'speech'|'sfx', dir: 'left'|'right'|'ahead'|'behind'|null, ms }
 */
export function caption(text, { who = null, kind = 'speech', dir = null, ms = 3500 } = {}) {
  if (kind === 'speech' && !settings.subtitles) return;
  if (kind === 'sfx' && !settings.soundCaptions) return;
  const key = (who || '') + text;
  const now = performance.now();
  if (now - (recent.get(key) || -1e9) < 1500) return;
  recent.set(key, now);
  const el = document.createElement('div');
  el.className = 'cap ' + kind;
  const arrow = { left: '◀ ', right: ' ▶', ahead: '▲ ', behind: '▼ ' }[dir] || '';
  const pre = dir === 'right' ? '' : arrow, post = dir === 'right' ? arrow : '';
  el.innerHTML = `${pre}${who ? `<b>${who}:</b> ` : ''}${escapeHtml(text)}${post}`;
  const b = ensureBox();
  b.appendChild(el);
  while (b.children.length > 4) b.firstChild.remove();
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400); }, ms);
}

/** Which way is (x,z) from a listener at (lx,lz) looking along yaw (Thief convention, 0 = -Z)? */
export function directionOf(x, z, lx, lz, yaw) {
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw);     // forward
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);       // right
  const dx = x - lx, dz = z - lz;
  const f = dx * fx + dz * fz, r = dx * rx + dz * rz;
  if (Math.abs(f) >= Math.abs(r)) return f >= 0 ? 'ahead' : 'behind';
  return r >= 0 ? 'right' : 'left';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
