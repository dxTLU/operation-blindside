// The realism layer over two tabs: SCADA-style overseer (no thief marker,
// command line, sensors), NPCs, footprints, light-switch / breaker tampering,
// a junction-box splice loop, the sector lockdown trade-off, dB + HVAC.
const { context, watch, check, until, game, run } = require('./helpers');

run('realism layer', async ({ browser, url, errs }) => {
  const ctx = await context(browser);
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
  await until(ov, () => window.blindside.game.phase === 'live');
  await until(th, () => window.blindside.game.phase === 'live');
  check(true, 'both sides go live');

  // NPCs: the late worker exists on the host and is mirrored on the thief.
  check(await game(ov, () => window.blindside.game.npcs.some(n => n.active)), 'host runs NPCs (late worker / cat)');
  await th.waitForTimeout(800);
  await th.bringToFront();   // the NPC poses are interpolated per frame, so this tab must be rendering
  let sawNpc = false;
  for (let i = 0; i < 50 && !sawNpc; i++) { sawNpc = await game(th, () => window.blindside.game.npcViews.list().length > 0); if (!sawNpc) await th.waitForTimeout(200); }
  check(sawNpc, 'thief sees NPCs from the host snapshots');

  // The thief's HUD: building clock, load, behaviour.
  const hud = await game(th, () => ({ t: document.getElementById('hud-time').textContent, load: document.getElementById('hud-load-txt').textContent, blend: document.getElementById('hud-blend').textContent }));
  check(/\b01:\d\d:\d\d/.test(hud.t), `bodycam clock follows the building clock (${hud.t.trim()})`);
  check(/LOAD \d/.test(hud.load), `load readout (${hud.load})`);
  check(/BLENDING IN|CONSPICUOUS/.test(hud.blend), `behaviour readout (${hud.blend})`);

  // Footsteps: muddy boots leave traces that reach the host.
  await game(th, () => { const g = window.blindside.game; g.mud = 10; g.crouching = false; g.sprinting = false; for (let i = 0; i < 4; i++) g._footstep({ id: 'entry', floor: 'gravel' }); });
  await until(ov, () => window.blindside.game.traces.length >= 4, null, 5000);
  check(true, 'muddy footprints reach the host');
  const r = await game(th, () => window.blindside.game.lastStepR);
  check(r > 3, `walking on gravel carries ${r.toFixed(1)} m`);

  // Light switch + breaker tampering.
  await game(th, () => { const g = window.blindside.game; g._send({ t: 'tamper', kind: 'switch', id: 'L1', on: false }); });
  await until(ov, () => /LIGHTING|SWITCH/i.test([...document.querySelectorAll('#log div')].map(d => d.dataset.full).join('\n')), null, 5000);
  check(true, 'a light switch flip is logged on the terminal');
  await game(th, () => { const g = window.blindside.game; g._applyCircuit('B', false); g._send({ t: 'tamper', kind: 'breaker', id: 'B', on: false }); });
  await until(ov, () => window.blindside.game.circuit.B === false, null, 5000);
  check(true, 'breaker trip reaches the host circuit state');

  // Junction-box splice: the camera's feed loops.
  await game(th, () => { const g = window.blindside.game; g.splicing = { cam: 'C1', t: 99 }; g._spliceDone(); });
  await until(ov, () => (window.blindside.game.camLoop.C1 || 0) > 0, null, 5000);
  check(true, 'splice loops C1 on the terminal');
  check(await game(ov, () => /VOLTAGE|SIGNAL/i.test([...document.querySelectorAll('#log div')].map(d => d.dataset.full).join('\n'))), 'VOLTAGE DROP / SIGNAL LOSS is logged');

  // Command line.
  await ov.bringToFront();
  await ov.fill('#ov-cmd', 'HELP'); await ov.press('#ov-cmd', 'Enter');
  check(await game(ov, () => /LOCK/.test([...document.querySelectorAll('#log div')].map(d => d.dataset.full).join('\n'))), 'HELP lists commands');
  await ov.fill('#ov-cmd', 'LOCK D2'); await ov.press('#ov-cmd', 'Enter');
  await until(th, () => window.blindside.game.world.doors.D2.locked, null, 5000);
  check(true, 'LOCK D2 from the command line locks the door on the thief side');

  // Sector lockdown: the other wing's cameras go down.
  await game(ov, () => { const g = window.blindside.game; g.power = 100; g.lockdown('west'); });
  check(await game(ov, () => { const g = window.blindside.game; return ['C2', 'C3', 'C4'].every(c => g.camDown[c]); }), 'west lockdown takes the east wing cameras down');

  // dB meters and HVAC readings exist; no thief marker on the blueprint.
  check(await game(ov, () => { const g = window.blindside.game; return Object.keys(g.db).length === 4 && Number.isFinite(g.hvac.entry.temp); }), 'decibel meters and HVAC telemetry are live');
  // The thief can tell which cameras are being watched (status LED).
  await ov.fill('#ov-cmd', 'VIEW C5'); await ov.press('#ov-cmd', 'Enter');
  await until(th, () => window.blindside.game.world.camWatched.C5 === true, null, 5000);
  check(true, 'VIEW C5 lights the watched LED on the thief side');
  // Vaulting: a low crate, nothing behind it.
  const v = await game(th, () => { const g = window.blindside.game; g.pos.set(6.4, 0, 8.0); g.yaw = 0; g.held = null; return !!g._vaultTarget(); });
  check(v, 'a low crate ahead can be vaulted');
});
