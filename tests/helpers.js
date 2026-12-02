// Shared test helpers: a static server for the game, CDN interception (three
// and peerjs are served from node_modules so tests run offline and pinned),
// a browser launcher, error collection and tiny assertions.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const MODULES = path.join(ROOT, 'node_modules');
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json',
  '.glb': 'model/gltf-binary', '.png': 'image/png', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.md': 'text/plain' };

/** Serve the game folder on localhost (a secure context, so mic + pointer lock APIs exist). */
function serve() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p === '/') p = '/index.html';
      const f = path.join(ROOT, p);
      if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://localhost:${srv.address().port}/` }));
  });
}

async function launch({ extraArgs = [] } = {}) {
  return chromium.launch({
    args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...extraArgs],
  });
}

/** A browser context with CDN requests answered from node_modules. */
async function context(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, permissions: ['microphone'], ...opts });
  await ctx.route(/cdn\.jsdelivr\.net\/npm\/(three|peerjs)@[^/]+\/(.*)$/, r => {
    const m = r.request().url().match(/npm\/(three|peerjs)@[^/]+\/([^?]*)/);
    const f = path.join(MODULES, m[1], m[2]);
    if (!fs.existsSync(f)) return r.fulfill({ status: 404, body: 'not found' });
    r.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(f) });
  });
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.fulfill({ status: 200, body: '' }));
  return ctx;
}

/** Collect page errors and console errors (minus software-GL noise). */
function watch(page, tag, errs) {
  const noise = /GL Driver|GPU stall|swiftshader|Automatic fallback to software WebGL|WebGL.*performance/i;
  page.on('pageerror', e => errs.push(`[${tag}] ${e.message}\n${(e.stack || '').split('\n').slice(1, 4).join('\n')}`));
  page.on('console', m => { if (m.type() === 'error' && !noise.test(m.text())) errs.push(`[${tag}] console.error ${m.text()}`); });
}

let failures = 0;
function check(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`);
  else { console.log(`  ✗ ${msg}`); failures++; }
}
/** Wait until fn() (run in the page) is truthy. */
async function until(page, fn, arg, timeout = 30000) {
  await page.waitForFunction(fn, arg, { timeout, polling: 200 });
}
const game = (page, fn) => page.evaluate(fn);

/** Run a test body with a server + browser; exits non-zero on any failure or page error. */
async function run(name, body) {
  console.log(`▶ ${name}`);
  const { srv, url } = await serve();
  const browser = await launch();
  const errs = [];
  let crashed = null;
  try { await body({ browser, url, errs }); } catch (e) { crashed = e; }
  await browser.close().catch(() => {});
  srv.close();
  if (crashed) { console.log(`  ✗ threw: ${crashed.stack || crashed}`); failures++; }
  if (errs.length) { console.log('  ✗ page errors:\n    ' + errs.join('\n    ')); failures++; }
  console.log(failures ? `✗ ${name}: ${failures} failure(s)` : `✓ ${name}`);
  process.exit(failures ? 1 : 0);
}

module.exports = { serve, launch, context, watch, check, until, game, run, ROOT };
