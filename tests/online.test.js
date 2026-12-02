// Real online play through PeerJS (WebRTC), against a local signalling server
// started from node_modules/peer: host gets a code, the thief joins with it,
// positions flow, a second thief is turned away (ROOM FULL).
const { spawn } = require('child_process');
const path = require('path');
const { context, watch, check, until, game, run, ROOT } = require('./helpers');

run('online play via a local PeerJS server', async ({ browser, url, errs }) => {
  const port = 9000 + Math.floor(Math.random() * 500);
  const peer = spawn(process.execPath, [path.join(ROOT, 'node_modules/peer/dist/bin/peerjs.js'), '--port', String(port), '--host', '127.0.0.1', '--path', '/blindside', '--allow_discovery'], { stdio: 'pipe' });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('peer server did not start')), 15000);
    peer.stdout.on('data', d => { if (/Started PeerServer/i.test(d)) { clearTimeout(t); res(); } });
    peer.on('exit', c => rej(new Error('peer server exited ' + c)));
  });
  try {
    const q = `?peerserver=localhost:${port}/blindside&secure=0`;
    const ctx = await context(browser);
    const ov = await ctx.newPage(); watch(ov, 'OV', errs);
    const th = await ctx.newPage(); watch(th, 'TH', errs);
    await ov.goto(url + q); await th.goto(url + q);
    await ov.click('#btn-host'); await ov.waitForTimeout(400); await ov.keyboard.press('Enter');
    await until(ov, () => /ROOM CODE: [A-Z0-9]{5}/.test(document.querySelector('#ov-code').textContent), null, 30000);
    const code = (await ov.textContent('#ov-code')).match(/[A-Z0-9]{5}$/)[0];
    check(true, `overseer opened room ${code}`);
    await th.fill('#code', code); await th.click('#btn-join');
    await th.waitForTimeout(1200); await th.keyboard.press('Enter');
    await th.waitForSelector('#btn-begin', { state: 'visible', timeout: 40000 });
    check(true, 'thief joined over WebRTC');
    await th.click('#btn-begin');
    await until(ov, () => window.blindside.game.connected && window.blindside.game.phase === 'loadout', null, 20000);
    await ov.click('#lo-ready'); await th.click('#lo-ready');
    await until(th, () => window.blindside.game.phase === 'prep', null, 20000);
    await th.keyboard.press('Enter'); await ov.click('#trap-ready');
    await until(th, () => window.blindside.game.phase === 'live', null, 20000);
    await until(ov, () => !!window.blindside.game.view, null, 20000);
    check(true, 'positions reach the overseer');
    const micCall = await game(ov, () => !!window.blindside.net.mediaCall || !!window.blindside.net.remoteStream || null);
    console.log(`    (mic call established: ${!!micCall})`);

    // A second thief with the same code is turned away.
    const th2 = await ctx.newPage(); watch(th2, 'TH2', errs);
    await th2.goto(url + q);
    await th.bringToFront();        // the first thief is the one actually playing
    await th2.fill('#code', code); await th2.click('#btn-join');
    await th2.waitForTimeout(1200); await th2.keyboard.press('Enter');
    await until(th2, () => /ROOM FULL/.test(document.querySelector('#connect-title')?.textContent || ''), null, 40000);
    check(true, 'a second thief sees ROOM FULL');
    check(await game(th, () => window.blindside.net.connected), 'the first thief stays connected');
  } finally {
    peer.kill();
  }
});
