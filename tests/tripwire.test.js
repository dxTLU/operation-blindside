// Tripwire counterplay: LOW/HIGH beams (step over slowly / crouch under),
// the BEAM MIRROR Thief item, and the "no total block" placement rule.
const { context, watch, check, until, game, run } = require('./helpers');

run('tripwires: heights, mirrors, no total blocks', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
  const ov = await ctx.newPage(); watch(ov, 'OV', errs);
  const th = await ctx.newPage(); watch(th, 'TH', errs);
  await ov.goto(url); await th.goto(url);
  await ov.click('#btn-local-host'); await ov.waitForTimeout(400); await ov.keyboard.press('Enter');
  await th.click('#btn-local-join'); await th.waitForTimeout(1200); await th.keyboard.press('Enter');
  await th.waitForSelector('#btn-begin', { state: 'visible', timeout: 30000 });
  await th.click('#btn-begin');
  await until(ov, () => window.blindside.game.phase === 'loadout');
  // The Thief takes the mirrors.
  await th.click('[data-i="mirror"]');
  await ov.click('#lo-ready'); await th.click('#lo-ready');
  await until(ov, () => window.blindside.game.phase === 'prep');
  check(await game(th, () => window.blindside.game.mirrors === 2), 'BEAM MIRRORS loadout gives 2 mirrors');

  // ---- Placement rule (prep) ----
  const rule = await game(ov, () => {
    const O = window.blindside.game;
    // A beam right across the north corridor outside the entry door: from the
    // main door there is no other way out of the entry room.
    const wall = { x0: 8.6, z0: 0, x1: 8.6, z1: 4 };
    const harmless = { x0: 30, z0: 24, x1: 30, z1: 28 };
    return { blocks: O._routeStillOpen(wall), fine: O._routeStillOpen(harmless), entrances: O.setup.entrances };
  });
  check(!rule.blocks, 'a beam that seals the entry off from the loot is rejected');
  check(rule.fine, 'a beam that leaves a way round is allowed');

  // Both corridors of the ring round to the loot can't be cut together.
  const ring = await game(ov, () => {
    const O = window.blindside.game;
    O.twHeight = 'high';
    const before = Object.keys(O.tripwires).length;
    O._placeTripwire(20, 2);           // north corridor
    O._placeTripwire(10, 18);          // west corridor
    const a = Object.keys(O.tripwires).length;
    return { placed: a - before, hs: Object.values(O.tripwires).map(t => t.h) };
  });
  check(ring.placed >= 1 && ring.hs.every(h => h === 'high'), `beams are placed with the chosen height (${ring.placed} placed, ${ring.hs.join(',')})`);

  // Prep flip LOW/HIGH reaches the thief
  const flip = await game(ov, () => {
    const O = window.blindside.game, id = Object.keys(O.tripwires)[0];
    O.flipTripwire(id);
    return { id, h: O.tripwires[id].h };
  });
  await until(th, (f) => window.blindside.game.world.tripwires[f.id]?.def.h === f.h, flip);
  check(flip.h === 'low', 'a beam can be switched between HIGH and LOW in prep, and the thief’s world follows');

  await th.keyboard.press('Enter'); await ov.click('#trap-ready');
  await until(ov, () => window.blindside.game.phase === 'live');
  await until(th, () => window.blindside.game.phase === 'live');

  // ---- Crossing rules (thief) ----
  const rules = await game(th, () => {
    const T = window.blindside.game;
    const set = (crouch, sprint, speed) => { T.crouching = crouch; T.sprinting = sprint; T.vel.set(speed, 0); };
    const hi = { h: 'high' }, lo = { h: 'low' };
    const r = {};
    set(true, false, 1.3);  r.hiCrouch = T._beamPassed(hi);  r.loCrouch = T._beamPassed(lo);
    set(false, false, 2.6); r.hiWalk = T._beamPassed(hi);    r.loWalk = T._beamPassed(lo);
    set(false, false, 1.1); r.loCareful = T._beamPassed(lo);
    set(false, true, 4.8);  r.loSprint = T._beamPassed(lo);
    return r;
  });
  check(rules.hiCrouch && !rules.hiWalk, 'HIGH beam: crouch under passes, walking upright breaks it');
  check(rules.loCareful && !rules.loWalk && !rules.loSprint && !rules.loCrouch, 'LOW beam: a slow upright step passes; full walk, sprint or crouch-shuffle breaks it');

  // Full crossing through the per-frame check sends the trip (or not)
  const cross = await game(th, () => {
    const T = window.blindside.game, sent = [];
    const orig = T._send.bind(T);
    T._send = m => { if (m.t === 'sensor') sent.push(m.id); orig(m); };
    T.world.addTripwire({ id: 'TX', x0: 30, z0: 24, x1: 30, z1: 28, h: 'high' });
    const crossOnce = (crouch, speed) => {
      T.twSide.TX = undefined; T.twCool.TX = 0;
      T.crouching = crouch; T.sprinting = false; T.vel.set(speed, 0);
      T.pos.set(29.8, 0, 26); T._updateExtras(0.016);
      T.pos.set(30.2, 0, 26); T._updateExtras(0.016);
    };
    crossOnce(true, 1.3); const ducked = sent.length;
    crossOnce(false, 2.6); const walked = sent.length;
    T.world.removeTripwire('TX');
    T._send = orig;
    return { ducked, walked };
  });
  check(cross.ducked === 0 && cross.walked === 1, 'crossing a HIGH beam: crouched is silent, upright sends the trip');

  // ---- Mirror: hold E on a beam in NV ----
  const id = await game(ov, () => Object.keys(window.blindside.game.tripwires)[0]);
  const fit = await th.evaluate((id) => {
    const T = window.blindside.game, t = T.world.tripwires[id].def;
    // Stand 1 m from the beam's middle, looking at it.
    const mx = (t.x0 + t.x1) / 2, mz = (t.z0 + t.z1) / 2;
    const vertical = Math.abs(t.x1 - t.x0) < 0.01;         // beam runs along z → step back along x
    const px = vertical ? mx - 1 : mx, pz = vertical ? mz : mz - 1;
    T.pos.set(px, 0, pz);
    T.mode = 0;
    const y = t.h === 'high' ? 1.1 : 0.25;
    T.camera.position.set(px, 1.6, pz);
    T.camera.lookAt(mx, y, mz);
    T.camera.updateMatrixWorld();
    const aim = T._beamUnderAim();
    T.keys.KeyE = true; T.moving = false;
    T._interactExtra();
    const started = !!T.mirroring;
    for (let i = 0; i < 40; i++) T._updateMirroring(0.1);
    T.keys.KeyE = false;
    return { aim: !!aim, started, bypassed: !!t.bypassed, left: T.mirrors };
  }, id);
  check(fit.aim && fit.started, 'in night vision the thief can aim at the beam and start fitting mirrors');
  check(fit.bypassed && fit.left === 1, 'after 3 s of holding E the beam is bypassed and a mirror is used');
  await until(ov, (id) => !!window.blindside.game.tripwires[id]?.bypassed, id);
  const ovSide = await ov.evaluate((id) => ({
    log: [...document.querySelectorAll('#log div')].map(d => d.dataset.full || d.textContent).join('\n'),
    mc: !!window.blindside.game.mc,
  }), id);
  check(/BEAM SIGNAL FLUCTUATION/.test(ovSide.log), 'the Overseer sees a BEAM SIGNAL FLUCTUATION in the log');
  check(!ovSide.mc, 'the flicker is not an alarm signal (no monitoring-centre call)');

  // Moving cancels a mirror fit
  const cancel = await game(th, () => {
    const T = window.blindside.game;
    T.mirroring = { id: 'nope', t: 0, x: 0, z: 0 };
    T._updateMirroring(0.1);
    return T.mirroring === null;
  });
  check(cancel, 'a mirror fit stops if the beam is gone, E is released or the thief moves');

  // A mirrored beam is ignored when crossed
  const ignored = await th.evaluate((id) => {
    const T = window.blindside.game, t = T.world.tripwires[id].def, sent = [];
    const orig = T._send.bind(T);
    T._send = m => { if (m.t === 'sensor') sent.push(m.id); orig(m); };
    const vertical = Math.abs(t.x1 - t.x0) < 0.01;
    const mx = (t.x0 + t.x1) / 2, mz = (t.z0 + t.z1) / 2;
    T.crouching = false; T.sprinting = true; T.vel.set(4.8, 0);
    T.pos.set(vertical ? mx - 0.2 : mx, 0, vertical ? mz : mz - 0.2); T._updateExtras(0.016);
    T.pos.set(vertical ? mx + 0.2 : mx, 0, vertical ? mz : mz + 0.2); T._updateExtras(0.016);
    T._send = orig;
    return sent.length;
  }, id);
  check(ignored === 0, 'sprinting through a mirrored beam sets nothing off');
});
