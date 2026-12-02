// Two tabs over BroadcastChannel: a full round with traps, the timeout ending,
// both players ready up, roles swap (page reloads) and round 2 starts.
const { context, watch, check, until, game, run } = require('./helpers');

run('local two-tab match + role swap', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
  const ov = await ctx.newPage(); watch(ov, 'OV', errs);
  const th = await ctx.newPage(); watch(th, 'TH', errs);
  await ov.goto(url); await th.goto(url);
  await ov.click('#btn-local-host'); await ov.waitForTimeout(400); await ov.keyboard.press('Enter');
  await th.click('#btn-local-join'); await th.waitForTimeout(1200); await th.keyboard.press('Enter');
  await th.waitForSelector('#btn-begin', { state: 'visible', timeout: 30000 });
  check(true, 'thief tab connects to the overseer tab');
  await th.click('#btn-begin');
  await until(ov, () => window.blindside.game.phase === 'loadout');
  await ov.click('#lo-ready'); await th.click('#lo-ready');
  await until(ov, () => window.blindside.game.phase === 'prep');
  await until(th, () => window.blindside.game.phase === 'prep');
  check(true, 'both sides reach prep');
  await th.keyboard.press('Enter'); await ov.click('#trap-ready');
  await until(ov, () => window.blindside.game.phase === 'live');
  await until(th, () => window.blindside.game.phase === 'live');
  check(true, 'both sides go live');

  // Walk a bit, then the overseer pokes at everything on the map.
  await th.bringToFront(); await th.keyboard.down('KeyW'); await th.waitForTimeout(2500); await th.keyboard.up('KeyW');
  await ov.bringToFront();
  const box = await ov.locator('#blueprint').boundingBox();
  for (let i = 0; i < 10; i++) {
    await ov.mouse.click(box.x + box.width * (0.1 + 0.08 * i), box.y + box.height * (0.2 + 0.06 * (i % 6)));
    for (const bt of await ov.locator('#ov-select-body button').all()) await bt.click({ timeout: 300 }).catch(() => {});
  }
  for (const id of ['#trap-alarm', '#trap-lockdown', '#trap-blackout', '#trap-tripwire']) await ov.click(id, { timeout: 500 }).catch(() => {});
  const posSeen = await game(ov, () => !!window.blindside.game.view);
  check(posSeen, 'overseer receives the thief position');

  // Time runs out -> overseer wins on both screens.
  await game(ov, () => { window.blindside.game.timeLeft = 1; });
  await until(ov, () => window.blindside.game.over);
  await until(th, () => window.blindside.game.over);
  await th.waitForSelector('#endscreen', { state: 'visible', timeout: 15000 });
  check(true, 'round ends on both sides');

  await th.click('#btn-ready'); await ov.click('#btn-ready');
  await until(ov, () => /THIEF ✔ READY/.test(document.querySelector('#lobby-status').textContent));
  check(true, 'lobby shows both ready');
  await ov.click('#btn-handoff'); await th.click('#btn-handoff');
  // Swap: each page reloads with ?auto=host|join
  await ov.waitForURL(/auto=join/, { timeout: 20000 }); await th.waitForURL(/auto=host/, { timeout: 20000 });
  check(true, 'pages reload with swapped roles');
  await ov.waitForTimeout(1200); await ov.keyboard.press('Enter');
  await th.waitForTimeout(1200); await th.keyboard.press('Enter');
  await ov.waitForSelector('#btn-begin', { state: 'visible', timeout: 40000 });
  await ov.click('#btn-begin');
  await until(ov, () => window.blindside.game?.constructor.name === 'Thief' && window.blindside.game.phase === 'loadout', null, 30000);
  await until(th, () => window.blindside.game?.constructor.name === 'Overseer' && window.blindside.game.phase === 'loadout', null, 30000);
  check(true, 'round 2 starts with the roles swapped');
});
