// Solo practice: loadout -> prep -> live -> extract with loot -> win screen -> play again.
const { context, watch, check, until, game, run } = require('./helpers');

run('solo practice round', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
  const p = await ctx.newPage(); watch(p, 'solo', errs);
  await p.goto(url);
  await p.click('#btn-solo');
  await p.waitForTimeout(400); await p.keyboard.press('Enter');          // dismiss the briefing
  await until(p, () => document.querySelector('#loadout') && !document.querySelector('#loadout').classList.contains('hidden'));
  check(true, 'loadout screen shows');
  await p.click('#lo-ready');
  await until(p, () => window.blindside?.game?.phase === 'prep');
  check(/PREP|READY/.test(await p.textContent('#hud-timer')), 'prep HUD shows the prep clock');
  await game(p, () => window.blindside.game._prepDone());
  await until(p, () => window.blindside.game.phase === 'live');
  check(true, 'round goes live');
  // Grab the documents and stand in the main-door exit zone.
  await game(p, () => { const g = window.blindside.game, L = g.world.loot.docs; g.held = 'docs'; L.state = 'held'; g.hands.hold(L.mesh, false); g.pos.set(2.2, 0, 2.2); });
  await until(p, () => window.blindside.game.over === true);
  await until(p, () => !document.querySelector('#endscreen').classList.contains('hidden'));
  check(/WIN/.test(await p.textContent('#endscreen h1')), 'win screen after extracting with loot');
  const path0 = await game(p, () => window.blindside.game.path[0]);
  check(path0 && path0[3] < 5, 'replay path starts at the beginning of the round (not page load)');
  await p.click('#btn-newround');
  await until(p, () => window.blindside.game.phase === 'loadout' && !window.blindside.game.over);
  check(true, 'PLAY AGAIN resets to a fresh loadout');
});
