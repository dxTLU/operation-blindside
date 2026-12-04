// Tuning knobs + environment interactions: ?tune=1 overlay, reaction grace,
// search give-up, desk radios (Thief lure, guard switches it off) and a guard
// putting back a light the Thief switched off.
const { context, watch, check, until, game, run } = require('./helpers');

run('tuning + interactive environment', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
  const p = await ctx.newPage(); watch(p, 'T', errs);
  await p.goto(url + '?tune=1');
  await p.waitForSelector('#tune-panel', { timeout: 15000 });
  check(await p.locator('#tune-rows input').count() === 8, 'tune panel shows all 8 sliders');
  await p.click('#tune-export');
  check(/"grace"/.test(await p.textContent('#tune-out')), 'EXPORT prints a config.json snippet');

  // ---- Guard brain unit checks (no round needed) ----
  const unit = await game(p, async () => {
    const G = await import('./js/guard.js'), W = await import('./js/world.js'), T = await import('./js/tune.js');
    const nav = new G.NavGrid([]), ctx = { doorAngles: {}, litRoom: () => true };
    const make = () => { const g = new G.GuardBrain(nav, { onGiveUp: () => { g.gaveUp = true; } }, { start: 'sec' }); g.x = 30; g.z = 8; g.yaw = Math.PI; g.path = []; g.wait = 5; return g; };
    const sees = grace => {
      T.TUNE.grace = grace;
      const g = make(), th = { x: 26, z: 8, y: 1.65, moving: true, fl: true, hidden: false };
      for (let i = 0; i < 6; i++) g.update(0.1, th, ctx);       // 0.6 s in plain view at 4 m
      return g.suspicion;
    };
    const slow = sees(2), fast = sees(0);
    T.TUNE.grace = 0.9;
    T.TUNE.searchGiveUp = 6;
    const g = make(); g.state = 'investigate'; g.searchLeft = 99; g.path = [];
    for (let i = 0; i < 80; i++) { g.searchLeft = 99; g.update(0.1, null, ctx); }
    const out = { slow, fast, state: g.state, gaveUp: !!g.gaveUp };
    T.TUNE.searchGiveUp = 15;
    return out;
  });
  check(unit.slow === 0 && unit.fast > 0, `reaction grace delays suspicion (grace 2 s: ${unit.slow.toFixed(2)}, grace 0: ${unit.fast.toFixed(2)})`);
  check(unit.gaveUp && unit.state === 'patrol', 'a guard gives up a fruitless search after the tuned time');

  // ---- Solo round: radio lure + light errand ----
  await p.goto(url);
  await p.click('#btn-solo'); await p.waitForTimeout(400); await p.keyboard.press('Enter');
  await until(p, () => document.querySelector('#lo-ready'));
  await p.click('#lo-ready');
  await game(p, () => window.blindside.game._prepDone());
  await until(p, () => window.blindside.game.phase === 'live');
  await game(p, () => { const g = window.blindside.game; g.hint = () => {}; g.soloGuard.active = true; });
  // Switch the offices radio on through the real interaction.
  await game(p, () => { const g = window.blindside.game; g.pos.set(20.8, 0, 12.0); g.yaw = Math.PI; g.pitch = -0.4; g.viewYaw = g.yaw; g.viewPitch = g.pitch; });
  const near = await game(p, () => window.blindside.game._realismTarget()?.kind || null);
  check(near === 'radio', `the desk radio is targetable up close (got ${near})`);
  await game(p, () => window.blindside.game._interactRealism());
  check(await game(p, () => window.blindside.game.radioOn.R1 === true), 'E switches the radio on');
  // Thief leaves; the guard hears it and goes to switch it off.
  await game(p, () => { const g = window.blindside.game, s = g.soloGuard; g.pos.set(45, 0, 25); s.x = 16; s.z = 8; s.state = 'patrol'; s.path = []; s.wait = 1; });
  await until(p, () => window.blindside.game.radioOn.R1 === false, null, 60000);
  check(true, 'the guard walked over and switched the radio off');

  // A light the Thief switched off gets put back on.
  const lt = await game(p, async () => {
    const R = await import('./js/realism.js'), W = await import('./js/world.js');
    const g = window.blindside.game, sw = R.SWITCHES.find(s => s && s.room === 'sec') || R.SWITCHES.find(Boolean);
    g.world.setLight(sw.light, false); g.lightTamperSolo = { [sw.light]: true };
    const s = g.soloGuard, r = W.roomById[sw.room];
    g.pos.set(45, 0, 25);
    s.x = (r.x0 + r.x1) / 2; s.z = (r.z0 + r.z1) / 2; s.state = 'patrol'; s.path = []; s.wait = 1; s.activity = null;
    return sw.light;
  });
  await until(p, id => window.blindside.game.world.lights[id].on, lt, 60000);
  check(true, 'the guard flipped the lights back on');
});
