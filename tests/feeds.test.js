// Overseer camera feeds: only the (at most two) feeds being watched are
// rendered — grainy, low-fps PiP. A jammed camera shows NO SIGNAL static.
const { context, watch, check, until, game, run } = require('./helpers');

run('overseer camera feeds', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
  const ov = await ctx.newPage(); watch(ov, 'OV', errs);
  await ov.goto(url);
  await ov.click('#btn-local-host'); await ov.waitForTimeout(400); await ov.keyboard.press('Enter');
  await game(ov, () => { const g = window.blindside.game; g.connected = true; g.loadout.thief = ['bottles', 'pick']; g.thiefEntrance = 'main'; g.loPanel.force(); });
  await game(ov, () => window.blindside.game._enterPhase('live'));
  await game(ov, () => { let x = 12; window.__pos = setInterval(() => { x = x > 20 ? 12 : x + 0.12; window.blindside.game.handleMessage({ t: 'pos', x, y: 1.65, z: 2.0, yaw: -Math.PI / 2, moving: true, sprinting: false, panic: 0.2, fl: true, h: 0, ir: 0 }); }, 66); });
  await ov.waitForTimeout(3000);
  const stats = await game(ov, () => window.blindside.game.feeds.filter(f => window.blindside.game.watch.includes(f.def.id)).map(f => {
    const d = f.ctx.getImageData(0, 0, f.ctx.canvas.width, f.ctx.canvas.height).data;
    let sum = 0, distinct = new Set();
    for (let i = 0; i < d.length; i += 16) { sum += d[i] + d[i + 1] + d[i + 2]; distinct.add(d[i + 1] >> 3); }
    return { mean: sum / (d.length / 16) / 3, distinct: distinct.size };
  }));
  check(stats.length === 2 && stats.every(s => s.mean > 3 && s.distinct > 4), `both watched feeds show a picture (${stats.map(s => s.mean.toFixed(0)).join(', ')})`);
  // Identification takes a human a few seconds of watching (see _cameraWatch).
  await until(ov, () => window.blindside.game.seenBy.length > 0, null, 15000).catch(() => {});
  check(await game(ov, () => window.blindside.game.seenBy.length > 0), 'a watched camera sees the thief in the north corridor');
  check(await game(ov, () => document.querySelectorAll('#ov-cams .feed:not(.standby)').length === 2), 'only two feeds are on screen (bandwidth)');
  const ji = await game(ov, () => { const g = window.blindside.game, i = g.feeds.findIndex(f => f.def.id === g.watch[1]); g.camJam[g.feeds[i].def.id] = 5; return i; });
  await ov.waitForTimeout(1200);
  check(await ov.evaluate(i => document.querySelectorAll('.feed')[i].classList.contains('jammed'), ji), 'jammed feed is flagged');
  const ms = await game(ov, () => { const g = window.blindside.game, t = performance.now(); for (let i = 0; i < 10; i++) g._renderFeed(g.feeds[0]); return (performance.now() - t) / 10; });
  console.log(`    (one feed render: ${ms.toFixed(1)} ms on software GL)`);
});
