// Shared portable paths for the gh-verify suite (round 33, A8).
//
// The suite used to hardcode absolute home-directory paths in every file —
// the chromium executable and the project dir — so it ran on this machine
// only. Chromium: $CHROMIUM_PATH wins; otherwise the newest chromium
// in the Playwright cache (~/.cache/ms-playwright/chromium-*/chrome-
// linux/chrome); if neither resolves, undefined (playwright-core
// then fails with a clear error instead of a stale absolute path).
// Project dir: resolved relative to THIS file (gh-verify/..), never
// an absolute path. The `../github-manager/src/` test imports and the
// `node ../gh-verify/run-tests.mjs` npm script are CORRECT as-is and
// were NOT changed (npm runs scripts from the package dir; the
// imports resolve from gh-verify/ at the project root).
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function projectDir() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'github-manager');
}

export function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  try {
    const cache = join(homedir(), '.cache', 'ms-playwright');
    const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort();
    const newest = dirs[dirs.length - 1];
    if (newest) {
      const p = join(cache, newest, 'chrome-linux', 'chrome');
      if (existsSync(p)) return p;
    }
  } catch { /* no Playwright cache: fall through to undefined */ }
  return undefined;
}

// Launch options for playwright-core: executablePath only when one
// resolved (extra options, e.g. a proxy, merge in after it).
export function chromiumLaunchOptions(extra = {}) {
  const opts = { args: ['--no-sandbox'], ...extra };
  const p = chromiumPath();
  if (p) opts.executablePath = p;
  return opts;
}
