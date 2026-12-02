// =============================================================================
// samples.js — optional recorded sounds.
//
// Drop audio files into the `audio/` folder and list them in
// `audio/manifest.json`:
//
//   { "footstep_concrete": ["steps/concrete1.ogg", "steps/concrete2.ogg"],
//     "door_creak": ["doors/creak_loop.ogg"], ... }
//
// Each key can have several variations (one is picked at random each time).
// Any key that is missing, or any file that fails to load, falls back to the
// synthesized sound, so the game always has audio. See audio/README.md for
// the full list of keys.
// =============================================================================

export const SAMPLE_KEYS = [
  'footstep_concrete', 'footstep_metal', 'footstep_tile', 'footstep_carpet',
  'door_creak', 'door_thud', 'lock_rattle', 'lock_click', 'pick_set', 'pick_fail',
  'glass_shatter', 'glass_crunch', 'metal_clank', 'drop_heavy',
  'alarm_loop', 'gas_hiss', 'radio_squelch', 'keycard_ok', 'keycard_no',
  'breath_calm', 'breath_panic', 'heartbeat', 'cough',
  'ambience_loop', 'bodycam_hum', 'distant_metal',
  'music_calm', 'music_tension', 'music_chase', 'sting_spotted', 'sting_caught',
];

export class SampleBank {
  constructor() { this.buffers = {}; this.loading = null; }

  /** Load the manifest and decode every file it lists (in the background). */
  load(ctx, base = './audio/') {
    if (this.loading) return this.loading;
    this.loading = (async () => {
      let manifest = {};
      try {
        const r = await fetch(base + 'manifest.json', { cache: 'no-cache' });
        if (r.ok) manifest = await r.json();
      } catch { return; }   // no folder / offline: synth only
      const jobs = [];
      for (const [key, files] of Object.entries(manifest)) {
        if (key.startsWith('_')) continue;    // comments
        for (const f of [].concat(files)) {
          jobs.push(fetch(base + f).then(r => (r.ok ? r.arrayBuffer() : Promise.reject(r.status)))
            .then(ab => ctx.decodeAudioData(ab))
            .then(buf => { (this.buffers[key] ||= []).push(buf); })
            .catch(e => console.warn(`audio/${f} could not be loaded (${e}) — using the synthesized sound.`)));
        }
      }
      await Promise.all(jobs);
      const n = Object.keys(this.buffers).length;
      if (n) console.info(`Loaded recorded sounds for ${n} effect(s):`, Object.keys(this.buffers).join(', '));
    })();
    return this.loading;
  }

  has(key) { return !!this.buffers[key]?.length; }

  /** A random variation of `key`, or null. */
  pick(key) {
    const list = this.buffers[key];
    return list?.length ? list[(Math.random() * list.length) | 0] : null;
  }
}
