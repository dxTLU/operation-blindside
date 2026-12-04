// =============================================================================
// tune.js — the human-factor knobs, in one place.
//
//   defaults  <  config.json "tune": { ... }  <  saved sliders (localStorage)
//
// Open the game with ?tune=1 for a live panel: drag a slider and the guards /
// radio / panic respond immediately (each tab has its own values, and the HOST
// tab runs the guards, so tune on the Overseer's tab for guard behaviour).
// EXPORT copies a JSON snippet to paste into config.json under "tune".
// =============================================================================

/** key: [default, min, max, step, label, where it applies] */
export const KNOBS = {
  grace:         [0.9, 0,   2.5, 0.05, 'Reaction grace (s)',      'guard: movement noticed → suspicion only starts rising after this'],
  searchGiveUp:  [15,  6,   40,  1,    'Search give-up (s)',      'guard: stops looking after this long with nothing found ("must be pipes")'],
  suspicionRate: [1,   0.3, 2.5, 0.05, 'Suspicion rate ×',        'guard: how fast a sighting turns into a chase'],
  visionRange:   [1,   0.5, 1.6, 0.05, 'Vision range ×',          'guard: how far they see'],
  hearRange:     [1,   0.5, 1.6, 0.05, 'Hearing range ×',         'guard: how far noises carry to them'],
  guardSpeed:    [1,   0.6, 1.5, 0.05, 'Guard speed ×',           'guard: walking and running pace'],
  radioLag:      [1,   0,   3,   0.1,  'Radio delay ×',           'overseer: delay before orders reach / reports come back'],
  panicDecay:    [1,   0.3, 3,   0.05, 'Panic recovery ×',        'thief: how fast panic drains (spikes are unaffected)'],
};

export const TUNE = {};
for (const k in KNOBS) TUNE[k] = KNOBS[k][0];

const STORE = 'blindside-tune';

/** Merge values (from config.json or storage); unknown keys and out-of-range numbers are ignored. */
export function applyTune(o) {
  if (!o || typeof o !== 'object') return;
  for (const k in KNOBS) {
    const v = +o[k];
    if (o[k] !== undefined && Number.isFinite(v)) TUNE[k] = Math.min(KNOBS[k][2], Math.max(KNOBS[k][1], v));
  }
}

try { applyTune(JSON.parse(localStorage.getItem(STORE) || 'null')); } catch { /* none saved */ }

/** Show the slider panel (only when the page was opened with ?tune=1). */
export function initTuneOverlay() {
  if (new URLSearchParams(location.search).get('tune') !== '1' || document.getElementById('tune-panel')) return;
  const p = document.createElement('div');
  p.id = 'tune-panel';
  p.style.cssText = 'position:fixed;right:8px;top:8px;z-index:99998;width:290px;background:rgba(0,12,6,.92);border:1px solid #2aff80;color:#bfffd8;font:11px monospace;padding:8px 10px;max-height:94vh;overflow:auto';
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(TUNE)); } catch { /* private mode */ } };
  let html = '<b>TUNE</b> <span style="opacity:.6">(live · this tab)</span><div id="tune-rows"></div>' +
    '<div style="margin-top:6px"><button id="tune-export">EXPORT JSON</button> <button id="tune-reset">RESET</button> <button id="tune-hide">HIDE</button></div>' +
    '<pre id="tune-out" style="white-space:pre-wrap;margin:6px 0 0;display:none"></pre>';
  p.innerHTML = html;
  document.body.appendChild(p);
  const rows = p.querySelector('#tune-rows');
  const sliders = {};
  for (const k in KNOBS) {
    const [, min, max, step, label, tip] = KNOBS[k];
    const row = document.createElement('label');
    row.title = tip; row.style.cssText = 'display:block;margin-top:5px';
    row.innerHTML = `${label}: <b></b><br><input type="range" min="${min}" max="${max}" step="${step}" style="width:100%">`;
    const inp = row.querySelector('input'), val = row.querySelector('b');
    inp.value = TUNE[k]; val.textContent = TUNE[k];
    inp.oninput = () => { TUNE[k] = +inp.value; val.textContent = TUNE[k]; save(); };
    sliders[k] = [inp, val];
    rows.appendChild(row);
  }
  p.querySelector('#tune-export').onclick = () => {
    const out = p.querySelector('#tune-out');
    const txt = JSON.stringify({ tune: { ...TUNE } }, null, 2);
    out.textContent = txt; out.style.display = 'block';
    navigator.clipboard?.writeText(txt).catch(() => {});
  };
  p.querySelector('#tune-reset').onclick = () => {
    for (const k in KNOBS) { TUNE[k] = KNOBS[k][0]; sliders[k][0].value = TUNE[k]; sliders[k][1].textContent = TUNE[k]; }
    try { localStorage.removeItem(STORE); } catch { /* ignore */ }
  };
  p.querySelector('#tune-hide').onclick = () => p.remove();
}
