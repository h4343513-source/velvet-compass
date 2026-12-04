// Round 19 headless verification — run: node verify19.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub (like real GitHub):
//  (G) home repo grid at 360/390/430px, AR RTL + EN LTR — no horizontal
//      overflow, no card cut off, no •••/name overlap;
//  (Z) opening a .zip shows the GitHub-like binary screen (no raw bytes
//      rendered as text), and "Extract here" stages the archive's files;
//  (D) the real delete flow ends with a "File deleted" toast (never a
//      clobbering "Refreshed") and the deleted row is gone from the list
//      without a manual Refresh.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('../github-manager/node_modules/jszip');

const BASE = 'http://localhost:3003';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s) => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: 'Not Found' }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'aaa4444a44-beep', 'Python', 3800, 2), mk(2, 'hisabatik-miniapp', 'HTML', 720, 120), mk(3, 'test-azr-upload', null, 0, 57), mk(4, 'golden-orchard', 'Rust', 1740, 120)];
const mockRepo = { ...mk(1, 'golden-orchard', 'Rust', 1740, 120), full_name: 'tester/golden-orchard', name: 'golden-orchard' };
const mockCommit = [{ sha: 'abc123', commit: { message: 'init', author: { name: 'tester', date: new Date(NOW - 3600000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

// A real ZIP archive (built with the same JSZip the app uses): one text
// file and one binary file inside, exactly like the user's Scs-main.zip.
const zip = new JSZip();
zip.file('Scs-main/notes.txt', 'hello zip\n');
zip.file('Scs-main/arial.ttf', new Uint8Array([0, 1, 0, 0, 0, 12, 0, 128, 0, 3, 0, 64]));
const zipBytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
const zipB64 = Buffer.from(zipBytes).toString('base64');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3003' }, stdio: 'ignore' });
async function waitServer() {
  for (let i = 0; i < 30; i++) { try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch {} await sleep(500); }
  throw new Error('no server');
}
await waitServer();

let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}

// Strict mock GitHub. `state.deleted` flips after a successful ref move,
// so later listContents calls return the post-delete list (like the real
// API after the ref moves).
function mockGitHub(page, state, counters) {
  // Round 25: the ref is stateful — a successful PATCH moves it to
  // the new commit, so the app's post-PATCH verification reads the
  // moved ref back (as real GitHub does).
  let refSha = 'headsha';
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/golden-orchard' && m === 'GET') return route.fulfill(jsonOk(mockRepo));
    if (p === '/repos/tester/golden-orchard/git/ref/heads/main' && m === 'GET') return route.fulfill(jsonOk({ object: { sha: refSha } }));
    if (p === '/repos/tester/golden-orchard/git/commits/headsha') return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') {
      return route.fulfill(jsonOk({ tree: [
        { path: 'Cargo.toml', type: 'blob', size: 528, sha: 'c1' },
        { path: 'README.md', type: 'blob', size: 100, sha: 'd1' },
        { path: 'Scs-main.zip', type: 'blob', size: zipBytes.length, sha: 'z1' },
      ] }));
    }
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(mockCommit));
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') {
      const files = [
        { name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 },
        { name: 'README.md', path: 'README.md', type: 'file', size: 100 },
        { name: 'Scs-main.zip', path: 'Scs-main.zip', type: 'file', size: zipBytes.length },
      ].filter((f) => !state.deleted.has(f.path));
      return route.fulfill(jsonOk(files));
    }
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/Scs-main.zip') return route.fulfill(jsonOk({ name: 'Scs-main.zip', path: 'Scs-main.zip', type: 'file', size: zipBytes.length, sha: 'z1', content: zipB64, encoding: 'base64' }));
    if (p.endsWith('/git/trees') && m === 'POST') { counters.treePosts += 1; return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` })); }
    if (p.endsWith('/git/commits') && m === 'POST') { counters.commitPosts += 1; return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` })); }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.refMovesPlural += 1;
      // The delete's ref move: from here on the deleted file is gone.
      state.deleted.add('Cargo.toml');
      const body = JSON.parse(route.request().postData() || '{}');
      refSha = body.sha || refSha;
      return route.fulfill(jsonOk({ object: { sha: refSha } }));
    }
    if (p.includes('/git/ref/heads/') && m === 'PATCH') { counters.refMovesSingular += 1; return route.fulfill(jsonErr(404)); }
    return route.fulfill(jsonErr(404));
  });
}

async function seedPage(page, lang) {
  await page.addInitScript((l) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: l, themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'test-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  }, lang);
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario G: home grid layout, phone widths × languages ---
for (const width of [360, 390, 430]) {
  for (const lang of ['ar', 'en']) {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await seedPage(page, lang);
    await mockGitHub(page, { deleted: new Set() }, { treePosts: 0, commitPosts: 0, refMovesPlural: 0, refMovesSingular: 0 });
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.repo-card', { timeout: 15000 });
    await sleep(400);
    const m = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.repo-card')];
      const iw = window.innerWidth;
      const bodySW = document.body.scrollWidth;
      const bad = [];
      for (const card of cards) {
        const cr = card.getBoundingClientRect();
        if (cr.left < -0.5 || cr.right > iw + 0.5) bad.push(`card ${cr.left.toFixed(1)}..${cr.right.toFixed(1)}`);
        const name = card.querySelector('.repo-name');
        const btn = card.querySelector('.repo-menu-btn');
        if (name && btn) {
          const range = document.createRange();
          if (name.firstChild) { range.selectNodeContents(name.firstChild); }
          const tr = range.getClientRects()[0];
          const br = btn.getBoundingClientRect();
          if (tr) {
            // The range rect is the UNCLIPPED text (ellipsized text still
            // spans its full width); intersect it with the name's
            // content box (inside the padding) to get the VISIBLE text.
            const nr = name.getBoundingClientRect();
            const cs = getComputedStyle(name);
            const visL = Math.max(tr.left, nr.left + parseFloat(cs.paddingLeft));
            const visR = Math.min(tr.right, nr.right - parseFloat(cs.paddingRight));
            const ox = Math.max(0, Math.min(visR, br.right) - Math.max(visL, br.left));
            const oy = Math.max(0, Math.min(tr.bottom, br.bottom) - Math.max(tr.top, br.top));
            if (ox > 0.5 && oy > 0.5) bad.push(`name/menu overlap ${ox.toFixed(1)}x${oy.toFixed(1)}`);
          }
        }
      }
      return { iw, bodySW, cardCount: cards.length, bad };
    });
    check(`G grid ${width}px ${lang}: body scrollWidth == innerWidth`, m.bodySW === m.iw, `bodySW=${m.bodySW} iw=${m.iw}`);
    check(`G grid ${width}px ${lang}: no card cut off, no name/menu overlap`, m.bad.length === 0, m.bad.join('; ') || `${m.cardCount} cards ok`);
    await ctx.close();
  }
}

// --- Scenario Z: ZIP file shows the binary screen, never raw bytes ---
{
  const state = { deleted: new Set() };
  const counters = { treePosts: 0, commitPosts: 0, refMovesPlural: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, state, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(400);
  await page.locator('.gh-row', { hasText: 'Scs-main.zip' }).first().click();
  await page.waitForSelector('.file-viewer', { timeout: 15000 });
  await sleep(600);
  check('Z zip: binary panel is shown', (await page.locator('.fv-binary').count()) === 1);
  check('Z zip: no code view rendered (no raw bytes as text)', (await page.locator('.fv-code').count()) === 0);
  const bodyText = await page.locator('body').innerText();
  check('Z zip: archive inner filenames are NOT rendered as text', !bodyText.includes('Scs-main/notes.txt') && !bodyText.includes('arial.ttf'), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check('Z zip: notice says the file cannot be previewed', bodyText.includes('cannot be previewed'));
  check('Z zip: Download button present', (await page.getByRole('button', { name: 'Download' }).count()) >= 1);
  check('Z zip: View raw button present', (await page.getByRole('button', { name: 'View raw' }).count()) >= 1);
  check('Z zip: Extract here button present', (await page.getByRole('button', { name: 'Extract here' }).count()) >= 1);
  // Extract here stages the archive's files in the Upload Centre.
  await page.getByRole('button', { name: 'Extract here' }).first().click();
  await sleep(800);
  const uploadText = await page.locator('body').innerText();
  check('Z zip: Extract here stages the archive contents for upload', uploadText.includes('notes.txt') || uploadText.includes('Scs-main/notes.txt'), uploadText.slice(0, 300).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario D: delete flow — success toast survives, row disappears ---
{
  const state = { deleted: new Set() };
  const counters = { treePosts: 0, commitPosts: 0, refMovesPlural: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, state, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(400);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // Collect every toast for 3s: the success toast must be "File deleted"
  // and the silent refresh must never clobber it with "Refreshed".
  const seen = new Set();
  for (let i = 0; i < 12; i++) {
    const t = await page.locator('.toast').first().textContent().catch(() => '');
    if (t) seen.add(t.trim());
    await sleep(250);
  }
  await page.waitForSelector('.gh-del-review', { state: 'detached', timeout: 30000 });
  check('D delete: toast says "File deleted"', seen.has('File deleted'), [...seen].join(' / ') || '(no toast seen)');
  check('D delete: no clobbering "Refreshed" toast', ![...seen].some((s) => s.includes('Refreshed')), [...seen].join(' / '));
  check('D delete: 1 tree + 1 commit + 1 plural ref move', counters.treePosts === 1 && counters.commitPosts === 1 && counters.refMovesPlural === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} plural=${counters.refMovesPlural}`);
  check('D delete: zero singular PATCH attempts', counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  // The deleted row must be gone from the list without a manual Refresh.
  let rowGone = false;
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    const n = await page.locator('.gh-row', { hasText: 'Cargo.toml' }).count().catch(() => 0);
    if (n === 0) { rowGone = true; break; }
  }
  check('D delete: Cargo.toml row is gone from the list (no manual Refresh)', rowGone);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the plural PATCH path git/refs/heads', bundle.includes('git/refs/heads'));
  check('bundle contains the binary-viewer notice', bundle.includes('cannot be previewed'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY19: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
