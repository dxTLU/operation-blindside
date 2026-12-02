// =============================================================================
// settings.js — player settings (mouse, audio, graphics), saved in the
// browser's localStorage, plus the settings panel UI.
//   import { settings, onSettings, QUALITY } from './settings.js';
//   settings.sensitivity  -> read anywhere
//   onSettings(fn)        -> fn(settings) runs whenever something changes
// =============================================================================

const KEY = 'blindside.settings.v1';

const DEFAULTS = {
  sensitivity: 1.0,   // mouse look multiplier
  invertY: false,
  volume: 0.85,       // master volume 0..1
  music: 0.6,         // music volume 0..1 (on top of master)
  quality: 'medium',  // 'low' | 'medium' | 'high'
  fov: 78,            // Thief camera field of view (degrees)
  motionBlur: true,
  subtitles: true,      // guard speech
  soundCaptions: true,  // [door creaks] style captions for important sounds
  voices: true,         // spoken guard lines (browser speech synthesis)
};

/** What each graphics preset changes. */
export const QUALITY = {
  low:    { label: 'LOW',    pixelRatio: 0.75, shadows: false, shadowSize: 512,  dust: 50,  blur: false, ao: false },
  medium: { label: 'MEDIUM', pixelRatio: 1.0,  shadows: true,  shadowSize: 1024, dust: 150, blur: true, ao: false },
  high:   { label: 'HIGH',   pixelRatio: 1.5,  shadows: true,  shadowSize: 2048, dust: 150, blur: true, ao: true },
};

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch { /* private mode / blocked storage: just use defaults */ }
  return { ...DEFAULTS };
}

export const settings = load();
if (!QUALITY[settings.quality]) settings.quality = DEFAULTS.quality;

const listeners = [];
export function onSettings(fn) { listeners.push(fn); fn(settings); }

function changed() {
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  listeners.forEach(fn => fn(settings));
}

// ---- Settings panel (markup lives in index.html: #settings) -----------------
const $ = id => document.getElementById(id);
let onClose = null;

/** Show the panel. `after` runs when it closes (e.g. re-capture the mouse). */
export function openSettings(after = null) {
  onClose = after;
  syncUI();
  $('settings').classList.remove('hidden');
}

export function closeSettings() {
  $('settings').classList.add('hidden');
  const fn = onClose; onClose = null;
  if (fn) fn();
}

export const settingsOpen = () => !$('settings').classList.contains('hidden');

function syncUI() {
  $('set-sens').value = settings.sensitivity;
  $('set-sens-v').textContent = settings.sensitivity.toFixed(2) + '×';
  $('set-invert').checked = settings.invertY;
  $('set-vol').value = settings.volume;
  $('set-vol-v').textContent = Math.round(settings.volume * 100) + '%';
  $('set-music').value = settings.music;
  $('set-music-v').textContent = Math.round(settings.music * 100) + '%';
  $('set-voices').checked = settings.voices;
  $('set-subs').checked = settings.subtitles;
  $('set-capt').checked = settings.soundCaptions;
  $('set-fov').value = settings.fov;
  $('set-fov-v').textContent = settings.fov + '°';
  $('set-blur').checked = settings.motionBlur;
  for (const b of document.querySelectorAll('#set-quality button')) {
    b.classList.toggle('active', b.dataset.q === settings.quality);
  }
}

export function initSettingsUI() {
  const bind = (id, key, parse, fmt) => {
    $(id).addEventListener('input', e => {
      settings[key] = parse(e.target);
      if (fmt) $(id + '-v').textContent = fmt(settings[key]);
      changed();
    });
  };
  bind('set-sens', 'sensitivity', el => +el.value, v => v.toFixed(2) + '×');
  bind('set-vol', 'volume', el => +el.value, v => Math.round(v * 100) + '%');
  bind('set-music', 'music', el => +el.value, v => Math.round(v * 100) + '%');
  bind('set-voices', 'voices', el => el.checked);
  bind('set-subs', 'subtitles', el => el.checked);
  bind('set-capt', 'soundCaptions', el => el.checked);
  bind('set-fov', 'fov', el => +el.value, v => v + '°');
  bind('set-invert', 'invertY', el => el.checked);
  bind('set-blur', 'motionBlur', el => el.checked);
  for (const b of document.querySelectorAll('#set-quality button')) {
    b.addEventListener('click', () => { settings.quality = b.dataset.q; syncUI(); changed(); });
  }
  $('set-close').addEventListener('click', closeSettings);
  $('set-reset').addEventListener('click', () => { Object.assign(settings, DEFAULTS); syncUI(); changed(); });
  window.addEventListener('keydown', e => {
    if (e.code === 'Escape' && settingsOpen()) { e.preventDefault(); closeSettings(); }
  });
}
