// The guard catches the thief: bark, bodycam grab sequence, then the end screen.
const { context, watch, check, until, game, run } = require('./helpers');

run('guard catch sequence', async ({ browser, url, errs }) => {
  const ctx = await context(browser, { viewport: { width: 1000, height: 600 } });
  const ov = await ctx.newPage(); watch(ov, 'OV', errs);
  const th = await ctx.newPage(); watch(th, 'TH', errs);
  await ov.goto(url); await th.goto(url);
  await ov.click('#btn-local-host'); await ov.waitForTimeout(400); await ov.keyboard.press('Enter');
  await th.click('#btn-local-join'); await th.waitForTimeout(1200); await th.keyboard.press('Enter');
  await th.waitForSelector('#btn-begin', { state: 'visible', timeout: 30000 });
  await th.click('#btn-begin');
  await until(ov, () => window.blindside.game.phase === 'loadout');
  await ov.click('#lo-ready'); await th.click('#lo-ready');
  await until(th, () => window.blindside.game.phase === 'prep');
  await th.keyboard.press('Enter'); await ov.click('#trap-ready');
  await until(th, () => window.blindside.game.phase === 'live');
  await game(th, () => { const g = window.blindside.game; g.pos.set(2.2, 0, 2.2); g.yaw = -1.6; });
  await ov.bringToFront();
  await game(ov, () => { const g = window.blindside.game, G = g.guards[0]; G.x = 6; G.z = 2.2; G.yaw = 0; G.state = 'investigate'; G.path = []; G.lookBase = 0; });
  await until(ov, () => [...document.querySelectorAll('#log div')].some(d => /GUARD:/.test(d.textContent)), null, 15000);
  check(true, 'guard bark is logged on the overseer');
  await game(ov, () => { const g = window.blindside.game, G = g.guards[0]; G.x = 3.4; G.z = 2.2; G.hooks.onCaught(G); });
  await th.bringToFront();
  await until(th, () => !!window.blindside.game.caughtSeq, null, 10000);
  check(true, 'thief plays the caught sequence');
  await th.waitForSelector('#endscreen', { state: 'visible', timeout: 15000 });
  check(/OVERSEER WINS/.test(await th.textContent('#endscreen p')), 'end screen: overseer wins');
});
