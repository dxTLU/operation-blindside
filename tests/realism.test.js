// The realism systems: sound through walls, guard breaks + radio check-ins,
// guard memory reports, wet footprints, the monitoring centre → police,
// VERIFY, the night's schedule (shift change, truck), identification, and
// the debrief / partial-outcome score on both screens.
const { context, watch, check, until, game, run } = require('./helpers');

run('realism: guards, alarm response, evidence, debrief', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
  const ov = await ctx.newPage(); watch(ov, 'OV', errs);
  const th = await ctx.newPage(); watch(th, 'TH', errs);
  await ov.goto(url); await th.goto(url);

  // ---- Pure functions ----
  const sound = await ov.evaluate(async () => {
    const S = await import('./js/security.js');
    const open = { D3: 90 }, shut = { D3: 0 };
    return {
      same: S.soundDistance(14, 6, 20, 6, {}),                   // inside the offices
      viaOpen: S.soundDistance(10, 9, 14, 9, open),              // corrW → offices, door D3 open
      viaShut: S.soundDistance(10, 9, 14, 9, shut),              // …and shut
      farWall: S.soundDistance(30, 8, 30, 18, {}),               // security office → storage (wall/door between)
      carpet: S.floorLoudness(18, 9), metal: S.floorLoudness(18, 19),
      clock0: S.nightClock(0), clockEnd: S.nightClock(360),
    };
  });
  check(Math.abs(sound.same - 6) < 0.01, 'sound inside one room is the straight line');
  check(sound.viaShut > sound.viaOpen + 3, `a closed door muffles sound (${sound.viaOpen.toFixed(1)} m open vs ${sound.viaShut.toFixed(1)} m shut)`);
  check(sound.farWall > 10, `walls make a 10 m gap sound further (${sound.farWall.toFixed(1)} m)`);
  check(sound.carpet < 1 && sound.metal > 1, 'carpet is quieter than metal grating');
  check(sound.clock0 === '01:30' && sound.clockEnd === '05:00', 'the night runs 01:30 → 05:00');

  // ---- Into a live round ----
  await ov.click('#btn-local-host'); await ov.waitForTimeout(400); await ov.keyboard.press('Enter');
  await th.click('#btn-local-join'); await th.waitForTimeout(1200); await th.keyboard.press('Enter');
  await th.waitForSelector('#btn-begin', { state: 'visible', timeout: 30000 });
  await th.click('#btn-begin');
  await until(ov, () => window.blindside.game.phase === 'loadout');
  await ov.click('#lo-ready'); await th.click('#lo-ready');
  await until(ov, () => window.blindside.game.phase === 'prep');
  await th.keyboard.press('Enter'); await ov.click('#trap-ready');
  await until(ov, () => window.blindside.game.phase === 'live');
  await until(th, () => window.blindside.game.phase === 'live');
  check(/BUILDING: ROUTINE/.test(await ov.textContent('#ov-level')), 'overseer HUD shows the building status');

  // ---- Guard break + perception ----
  const brk = await game(ov, () => {
    const g = window.blindside.game.guards[0];
    g.state = 'patrol'; g.path = []; g.activity = null; g.routineT = 0;
    return { started: true };
  });
  await until(ov, () => window.blindside.game.guards[0].state === 'break');
  check(brk.started, 'a quiet guard goes on a break');
  const vig = await game(ov, () => {
    const g = window.blindside.game.guards[0];
    g.startle = 0; g.fatigue = 1; g.alertLevel = 0; g.heat = 0;
    const tired = g.vigilance;
    g.rouse();
    return { tired, roused: g.vigilance, state: g.state };
  });
  check(vig.tired < 0.6 && vig.roused === 1, `vigilance sags late (${vig.tired.toFixed(2)}) and snaps back after something odd`);
  check(vig.state === 'patrol', 'being roused ends the break');

  // ---- Radio check-in missed twice → control raises the level ----
  await game(ov, () => {
    const O = window.blindside.game, g = O.guards[0];
    g.answerRadio = () => 'miss';
    O.checkinT = 0; O.checkin = null;
  });
  await until(ov, () => window.blindside.game.guards[0].missed === 1 || window.blindside.game.alertLvl >= 1, null, 15000);
  await game(ov, () => { const O = window.blindside.game; O.checkin = null; O.checkinT = 0; });
  await until(ov, () => window.blindside.game.alertLvl >= 1, null, 15000);
  check(true, 'two missed check-ins raise the building to WARY');
  await game(ov, () => { delete window.blindside.game.guards[0].answerRadio; });

  // ---- Guard memory: a door that changed is reported ----
  const rep = await game(ov, () => {
    const O = window.blindside.game, g = O.guards[0];
    g.x = 10; g.z = 11; g.yaw = Math.PI / 2 * 0 + Math.atan2(9 - 11, 12 - 10);   // in corrW, looking at D3
    g.memory.D3 = { open: false, t: O.time - 10 };
    O.doorAngle.D3 = 90;
    O.doorGuardT.D3 = -99;
    O.reports = [];
    g._observe({ doorAngles: O.doorAngle, obs: { ...O._observeCtx(), litRoom: () => true } }, true);
    return O.reports.map(r => r.key);
  });
  check(rep.includes('door:D3'), 'a guard reports a door that was shut and is now open');

  // ---- Footprints: soak the Thief's shoes, walk, a guard finds the prints ----
  const prints = await game(th, () => {
    const T = window.blindside.game, p = T.world.puddles[0];
    T.prints.clear();
    T.prints.step(p.x, p.z, T.time);
    for (let i = 1; i <= 10; i++) T.prints.step(p.x + i * 0.7, p.z, T.time);
    return { puddles: T.world.puddles.length, n: T.prints.count() };
  });
  check(prints.puddles > 5 && prints.n >= 6, `wet soles leave footprints (${prints.n} prints, ${prints.puddles} puddles)`);
  const found = await game(ov, () => {
    const O = window.blindside.game, p = O.world.puddles[0], g = O.guards[0];
    O.prints.clear();
    O.prints.step(p.x, p.z, O.time);
    for (let i = 1; i <= 8; i++) O.prints.step(p.x + i * 0.7, p.z, O.time);
    O.reports = [];
    g.x = p.x + 3; g.z = p.z; g.yaw = Math.PI; g.activity = null;
    g._observe({ doorAngles: O.doorAngle, obs: { ...O._observeCtx(), litRoom: () => true } }, true);
    return { reports: O.reports.map(r => r.key), evidence: O._evidence() };
  });
  check(found.reports.some(k => k.startsWith('prints')), 'a guard spots the wet footprints and reports them');
  check(found.evidence.some(e => /footprint/.test(e)), 'footprints count as evidence for the police');

  // ---- Monitoring centre: weak signal is stood down; strong one dispatches ----
  const mc = await game(ov, () => {
    const O = window.blindside.game;
    O.mc = null; O.dispatched = false;
    O._signal('test: lone sensor', 0.1);
    const lone = !!O.mc;
    O._signal('test: audible alarm', 0.25, { fromOverseer: true });
    O._signal('test: audible alarm', 0.25, { fromOverseer: true });   // the same signal again adds nothing
    const once = O.mc.weight;
    O._signal('test: tamper', 0.25, { fromOverseer: true });
    O._signal('test: second alarm', 0.25, { fromOverseer: true });
    return { lone, once, weight: O.mc?.weight };
  });
  check(!mc.lone, 'a lone sensor blip does not start a call');
  check(Math.abs(mc.once - 0.25) < 1e-6, 'a repeated signal is only counted once');
  check(Math.abs(mc.weight - 0.5) < 1e-6, 'the Overseer’s own alarms are capped below a dispatch');
  await game(ov, () => { const O = window.blindside.game; O.mc.stage = 'calling'; O.mc.t = 0.1; });
  await until(ov, () => !window.blindside.game.mc);
  check(await game(ov, () => !window.blindside.game.dispatched), 'the keyholder stands a weak alarm down');

  // VERIFY with a fresh sighting skips the keyholder
  await game(ov, () => {
    const O = window.blindside.game;
    O.power = 100; O.timeLeft = 300;
    O._signal('test: intruder on CCTV', 0.35);
    O.lastSeen = { x: 10, z: 10, t: O.time };
  });
  await ov.waitForTimeout(300);
  check(!(await ov.isDisabled('#trap-verify')), 'VERIFY is offered while a signal is open and the thief was just seen');
  await ov.click('#trap-verify');
  const disp = await game(ov, () => ({ d: window.blindside.game.dispatched, left: window.blindside.game.timeLeft, lvl: window.blindside.game.alertLvl }));
  check(disp.d && disp.left <= 90 && disp.lvl === 3, `verified alarm dispatches the police (ETA ${Math.round(disp.left)} s, MANHUNT)`);
  await until(th, () => /POLICE ETA/.test(document.querySelector('#hud-timer').textContent), null, 10000);
  check(true, 'the thief’s HUD switches to the police ETA');

  // ---- Identification: a clear look on a camera in a lit room ----
  const ident = await game(ov, async () => {
    const W = await import('./js/world.js');
    const O = window.blindside.game, c = W.layout.cameras.find(x => !x.nv) || W.layout.cameras[0];
    O.identified = false; O.camExposure = 0;
    for (const k in O.lights) O.lights[k] = true;
    O.blackoutT = 0;
    O.seenBy = [c.id];
    const V = { x: c.x + Math.cos(O.camYaw[c.id]) * 3, z: c.z + Math.sin(O.camYaw[c.id]) * 3 };
    for (let i = 0; i < 120; i++) O._updateIdentification(1 / 60, V);
    return O.identified;
  });
  check(ident, 'a clear camera look captures the thief’s face');

  // ---- Shift change + truck (jump the round clock) ----
  const night = await game(ov, async () => {
    const S = await import('./js/security.js');
    const O = window.blindside.game;
    O.dispatched = false; O.timeLeft = 300;
    const g = O.guards[0];
    g.state = 'patrol'; g.activity = null;
    O.time = S.nightAt(S.NIGHT.SHIFT) + 0.1;
    return true;
  });
  await until(ov, () => window.blindside.game.nightDone.shift, null, 5000);
  check(night, 'the 03:00 shift change happens');
  await game(ov, () => { const g = window.blindside.game.guards[0]; g.active = false; window.blindside.game.reliefT = 20; });
  await until(ov, () => window.blindside.game.guards[0].name === 'RELIEF GUARD' && window.blindside.game.guards[0].active, null, 5000);
  check(true, 'a fresh relief guard comes on shift');
  await game(ov, async () => { const S = await import('./js/security.js'); const O = window.blindside.game; O.time = S.nightAt(S.NIGHT.TRUCK) + 0.1; });
  await until(ov, () => window.blindside.game.nightDone.truck, null, 5000);
  check(await game(ov, () => window.blindside.game.lights.L13), 'the 04:00 delivery lights up the dock');

  // ---- End: thief escapes; debrief + penalties + heat ----
  // (the clock jump above dried the footprints; a picked lock leaves tool marks)
  await game(ov, () => { window.blindside.game.stats.picks = 1; });
  await game(ov, () => window.blindside.game.handleMessage({ t: 'extract', item: 'docs', exit: 'main' }));
  await until(th, () => window.blindside.game.over);
  await th.waitForSelector('#endscreen', { state: 'visible', timeout: 15000 });
  const end = await th.evaluate(() => ({
    debrief: document.querySelector('#debrief').textContent,
    bonuses: document.querySelector('#bonuses').textContent,
  }));
  check(/DEBRIEF/.test(end.debrief) && /CCTV REVIEW/.test(end.debrief), 'the thief sees the debrief timeline and CCTV review');
  check(/IDENTIFIED/.test(end.bonuses) && /EVIDENCE LEFT/.test(end.bonuses), 'identification and evidence cost the thief points');
  check(/Police dispatched/.test(end.debrief) && /\d\d:\d\d/.test(end.debrief), 'timeline entries carry night-clock times');
  const heat = await game(ov, () => { const m = window.blindside.game.match; return m.heat[m.roles.A === 'thief' ? 'A' : 'B']; });
  check(heat === 2, `a successful but identified job adds 2 heat (got ${heat})`);
});
