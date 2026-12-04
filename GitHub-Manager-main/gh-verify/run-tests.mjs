// gh-verify/run-tests.mjs — run the whole node test suite in one command.
//
// Usage: `npm test` (from github-manager/) or `node run-tests.mjs`
// (from gh-verify/). Runs every test*.mjs in this directory,
// sequentially, in numeric order, and exits 0 only when every file
// exits 0. Playwright verify*.mjs scripts are NOT run here — those
// are `npm run test:verify` (run-verify.mjs), because they boot a
// browser and a server and take far longer.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(DIR)
  .filter((f) => /^test\d+\.mjs$/.test(f))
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
  console.log(`\nRUN-TESTS: ${files.length - failed.length}/${files.length} files passed — FAILED: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\nRUN-TESTS: all ${files.length} files passed`);
