// Audio engine: every synthesized effect plays without errors; with an
// audio/manifest.json the recorded samples load and take over; music runs.
const { context, watch, check, run } = require('./helpers');

function wav(sec = 0.3, f = 440) {
  const sr = 22050, n = Math.floor(sr * sec), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / sr * f * 6.283) * 8000), 44 + i * 2);
  return b;
}

const exercise = async () => {
  const { audio } = await import('/js/audio.js');
  if (!audio.ready) audio.init();
  await audio.samples.loading;
  const P = { x: 1, y: 1, z: 1 };
  audio.footstep({}); audio.footstep({ surface: 'metal', pos: P }); audio.thud(0.6, 70, P); audio.rattle(P); audio.click();
  audio.creakUpdate(300, 30, 40, P); audio.creakUpdate(0, 0, 40);
  audio.breathUpdate(0.5, 0.8, 0); audio.heartbeat(0.5); audio.startAmbience(); audio.metalPing();
  audio.alarm(1, P); audio.hiss(1, 0.25, P); audio.cough(); audio.slam(P); audio.shatter(P); audio.sonar(P);
  audio.beep(true, P); audio.beep(false, P); audio.pick('tick', P); audio.pick('set', P); audio.pick('fail', P);
  audio.crunch(P); audio.clank(P); audio.radio(P); audio.droneUpdate(P, 1); audio.droneUpdate(null); audio.blip();
  audio.startHum(); audio.humUpdate(0.5);
  audio.music.start();
  await new Promise(r => { let i = 0; const h = setInterval(() => { audio.music.update(0.05, { tension: i / 30, danger: i > 25 ? 1 : 0 }); if (++i > 40) { clearInterval(h); r(); } }, 50); });
  audio.music.sting('spotted'); audio.music.sting('caught'); audio.music.sting('win');
  return { state: audio.ctx.state, has: Object.keys(audio.samples.buffers).sort(), beats: audio.music.beat, loops: !!audio.music.loops, creakSample: !!audio.creak?.smp };
};

run('audio engine', async ({ browser, url, errs }) => {
  // 1) Synth only (the shipped empty manifest)
  let ctx = await context(browser);
  let p = await ctx.newPage(); watch(p, 'synth', errs);
  await p.goto(url); await p.mouse.click(5, 5);
  let r = await p.evaluate(exercise);
  check(r.state === 'running', 'audio context runs');
  check(r.has.length === 0, 'no samples with the default manifest');
  check(r.beats > 0, 'adaptive music schedules its pulse');
  await ctx.close();

  // 2) With recorded samples (one missing file must fall back quietly)
  ctx = await context(browser);
  await ctx.route(/\/audio\/manifest\.json/, rt => rt.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ _c: 'x', footstep_concrete: ['a.wav', 'b.wav'], door_creak: 'a.wav', music_tension: 'b.wav', alarm_loop: 'a.wav', broken: 'missing.wav' }) }));
  await ctx.route(/\/audio\/(a|b)\.wav/, rt => rt.fulfill({ status: 200, contentType: 'audio/wav', body: wav() }));
  await ctx.route(/\/audio\/missing\.wav/, rt => rt.fulfill({ status: 404, body: 'nf' }));
  p = await ctx.newPage();
  const sampleErrs = []; watch(p, 'samples', sampleErrs);
  await p.goto(url); await p.mouse.click(5, 5);
  r = await p.evaluate(exercise);
  check(JSON.stringify(r.has) === JSON.stringify(['alarm_loop', 'door_creak', 'footstep_concrete', 'music_tension']), `samples loaded: ${r.has.join(', ')}`);
  check(r.loops && r.creakSample, 'music stems and the creak loop switch to samples');
  // The 404 for missing.wav is expected; anything else is a real error.
  errs.push(...sampleErrs.filter(e => !/404|Failed to load resource/.test(e)));
  await ctx.close();
});
