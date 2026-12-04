// gh-verify/run-verify.mjs — run the whole Playwright verification suite.
//
// Usage: `npm run test:verify` (from github-manager/) or
// `node run-verify.mjs` (from gh-verify/). Runs every verify*.mjs in
// this directory, sequentially, in numeric order, and exits 0 only
// when every file exits 0. Each file boots its own server + browser,
// so this takes minutes — the fast node suite is `npm test`
// (run-tests.mjs).
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(DIR)
  .filter((f) => /^verify\d+\.mjs$/.test(f))
  .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

const run = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(DIR, file)], { cwd: DIR, stdio: 'inherit' });
  child.on('exit', (code) => resolve({ file, code: code ?? 1 }));
});

const failed = [];
for (const file of files) {
  console.log(`\n===== ${file} =====`);
  const { code } = await run(file);
  if (code !== 0) failed.push(`${file} (exit ${code})`);
}
if (failed.length) {
  console.log(`\nRUN-VERIFY: ${files.length - failed.length}/${files.length} files passed — FAILED: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\nRUN-VERIFY: all ${files.length} files passed`);
