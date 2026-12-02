// Runs every tests/*.test.js in its own process (one at a time: software GL is
// heavy) and prints a summary. Exit code 1 if any test failed.
//   node tests/run.js            all tests
//   node tests/run.js solo feeds only files whose name contains one of these
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const filters = process.argv.slice(2);
const files = fs.readdirSync(__dirname).filter(f => f.endsWith('.test.js'))
  .filter(f => !filters.length || filters.some(x => f.includes(x))).sort();
const results = [];
for (const f of files) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit', timeout: 8 * 60 * 1000 });
  results.push({ f, ok: r.status === 0, s: ((Date.now() - t0) / 1000).toFixed(0) });
}
console.log('\n' + results.map(r => `${r.ok ? 'PASS' : 'FAIL'}  ${r.f}  (${r.s}s)`).join('\n'));
const failed = results.filter(r => !r.ok).length;
console.log(failed ? `\n${failed} of ${results.length} failed` : `\nall ${results.length} passed`);
process.exit(failed ? 1 : 0);
