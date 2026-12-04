// Round 20 headless verification — run: node verify20.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub (like real GitHub):
//  (U) upload publish with HEAD moved mid-publish: the first PATCH
//      422s, the publish retries on the fresh HEAD and succeeds —
//      from the user's side the FIRST attempt works, no "Publish
//      failed" toast; the uploaded file appears in the list right away.
//  (C) create folder: the new folder row appears INSTANTLY (optimistic
//      — before the confirming fetch resolves, which the mock delays
//      2000ms), the "Saved" toast is never clobbered by "Refreshed",
//      and the row's time is fresh ("just now" / "الآن").
//  (R) RTL file rows at 360/390/430px, AR + EN: the name sits next to
//      its folder icon and never crowds the date column; the 13-hour
//      Arabic date fits its column.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('../github-manager/node_modules/jszip');
void JSZip;

const BASE = 'http://localhost:3004';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s) => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: 'Not Found' }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120)];
const mockRepo = { ...mk(2, 'golden-orchard', 'Rust', 1740, 120), full_name: 'tester/golden-orchard', name: 'golden-orchard' };
const mockCommit = [{ sha: 'abc123', commit: { message: 'Add files via upload', author: { name: 'tester', date: new Date(NOW - 3600000).toISOString() } }, author: { login: 'tester' } }];
// Commit dates are computed at REQUEST time, not at script start:
// a "just now" commit must still read "just now" when the check runs
// minutes into the run (a frozen script-start clock made it read
// "1 minute ago" — the app was right, the mock was stale).
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

// Staged upload file (a real file on disk for the file chooser).
writeFileSync('/tmp/verify20-note.txt', 'hello verify20\n');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3004' }, stdio: 'ignore' });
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

// Strict mock GitHub. `state.head` moves on the first PATCH when
// opts.patch422First (the live case: HEAD moved while the publish was
// working). `state.delayNextContents` holds the first contents GET
// after a folder create for 2000ms, so the optimistic row is provable:
// it must be visible long BEFORE that fetch resolves.
function mockGitHub(page, state, counters, opts = {}) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/golden-orchard' && m === 'GET') return route.fulfill(jsonOk(mockRepo));
    if (p === '/repos/tester/golden-orchard/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/golden-orchard/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') {
      return route.fulfill(jsonOk({ tree: [
        { path: 'Cargo.toml', type: 'blob', size: 528, sha: 'c1' },
        { path: 'README.md', type: 'blob', size: 100, sha: 'd1' },
        { path: 'Azr-0.1.10', type: 'tree', sha: 't1' },
      ] }));
    }
    if (p.includes('/commits') && m === 'GET') {
      const pathQ = u.searchParams.get('path');
      if (pathQ === 'NewFolder' || pathQ === 'verify20-note.txt') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
      if (pathQ === 'Azr-0.1.10') return route.fulfill(jsonOk(commitAt(13 * 60, 'Add files via upload')));
      return route.fulfill(jsonOk(commitAt(60, 'Add files via upload')));
    }
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') {
      if (state.delayNextContents) { state.delayNextContents = false; await sleep(2000); }
      const files = [
        { name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 },
        { name: 'README.md', path: 'README.md', type: 'file', size: 100 },
        { name: 'Azr-0.1.10', path: 'Azr-0.1.10', type: 'dir', size: 0 },
      ];
      if (state.createdFolder) files.push({ name: 'NewFolder', path: 'NewFolder', type: 'dir', size: 0 });
      if (state.published) files.push({ name: 'verify20-note.txt', path: 'verify20-note.txt', type: 'file', size: 17 });
      return route.fulfill(jsonOk(files));
    }
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    if (m === 'PUT' && p.includes('/contents/NewFolder/')) {
      counters.putFolder += 1;
      state.createdFolder = true;
      state.delayNextContents = true; // the confirming fetch is slow: optimism must show first
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ content: { sha: 'k1' }, commit: { sha: 'put1' } }) });
    }
    if (p.endsWith('/git/trees') && m === 'POST') { counters.treePosts += 1; return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` })); }
    if (p.endsWith('/git/commits') && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      if (opts.patch422First && counters.patchAttempts === 1) {
        state.head = 'headsha-B'; // HEAD moved while the first commit was built
        return route.fulfill(jsonErr(422));
      }
      state.published = true;
      return route.fulfill(jsonOk({ object: { sha: 'commitsha' } }));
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

async function openRepo(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
  // Record every toast that ever appears (the toast lives only 2600ms,
  // so polling for it afterwards would miss it — and a missing .toast
  // makes locator.textContent() wait the full 30s timeout).
  await page.evaluate(() => {
    window.__toasts = [];
    const obs = new MutationObserver(() => {
      const el = document.querySelector('.toast');
      if (el) { const t = el.textContent.trim(); if (window.__toasts[window.__toasts.length - 1] !== t) window.__toasts.push(t); }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario U: upload publish, HEAD moved mid-publish (390px EN + AR) ---
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { createdFolder: false, published: false, delayNextContents: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], putFolder: 0, refGets: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { patch422First: true });
  await openRepo(page);
  // Stage one small text file via the + FAB sheet (native file chooser).
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  await chooser.setFiles('/tmp/verify20-note.txt');
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(600);
  // Wait until the Confirm button is enabled (classification done).
  let enabled = false;
  for (let i = 0; i < 20; i++) {
    enabled = await page.getByRole('button', { name: STR.confirmPublish }).isEnabled().catch(() => false);
    if (enabled) break;
    await sleep(250);
  }
  check(`U upload ${lang}: Confirm publish becomes enabled`, enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  // The publish must succeed on the FIRST attempt (422 retried inside).
  let done = false;
  for (let i = 0; i < 40; i++) {
    const txt = await page.locator('body').innerText().catch(() => '');
    if (txt.includes(STR.publishDone)) { done = true; break; }
    await sleep(250);
  }
  const bodyText = await page.locator('body').innerText();
  check(`U upload ${lang}: first attempt succeeds ("${STR.publishDone}")`, done, bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check(`U upload ${lang}: no "Publish failed" toast`, !bodyText.includes(STR.publishFailed) && !/Publish failed|فشل النشر/.test(bodyText));
  check(`U upload ${lang}: PATCH attempted exactly twice (422 + retry)`, counters.patchAttempts === 2, `attempts=${counters.patchAttempts}`);
  check(`U upload ${lang}: second commit parented on the NEW head`, JSON.stringify(counters.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(counters.commitParents));
  check(`U upload ${lang}: zero singular PATCH attempts`, counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  // The uploaded file must appear in the file list right away — switch
  // to Files and look, with NO manual refresh.
  await page.getByRole('button', { name: STR.files }).click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  let rowFound = false;
  for (let i = 0; i < 10; i++) {
    if ((await page.locator('.gh-row', { hasText: 'verify20-note.txt' }).count()) > 0) { rowFound = true; break; }
    await sleep(300);
  }
  check(`U upload ${lang}: uploaded file is in the list (no manual Refresh)`, rowFound);
  await ctx.close();
}

// --- Scenario C+R: create folder + RTL row geometry, 360/390/430 × AR/EN ---
for (const width of [360, 390, 430]) {
  for (const lang of ['ar', 'en']) {
    const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
    const state = { createdFolder: false, published: false, delayNextContents: false, head: 'headsha-A' };
    const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], putFolder: 0, refGets: 0, refMovesSingular: 0 };
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await seedPage(page, lang);
    await mockGitHub(page, state, counters);
    await openRepo(page);
    // Create a folder from the + FAB sheet.
    await page.locator('.fab').click();
    await sleep(300);
    await page.getByRole('button', { name: STR.createFolder }).click();
    await sleep(300);
    await page.getByPlaceholder(STR.folderName).fill('NewFolder');
    const t0 = Date.now();
    await page.getByRole('button', { name: STR.createFolder }).click();
    // The row must appear BEFORE the 2000ms confirming fetch resolves.
    let rowAt = null;
    for (let i = 0; i < 40; i++) {
      await sleep(25);
      if ((await page.locator('.gh-row', { hasText: 'NewFolder' }).count()) > 0) { rowAt = Date.now() - t0; break; }
    }
    check(`C folder ${width}px ${lang}: row appears instantly (optimistic, <1000ms, fetch takes 2000ms)`, rowAt !== null && rowAt < 1000, `rowAt=${rowAt}ms`);
    // After the confirming fetch lands, the row is still there exactly once.
    await sleep(2500);
    const rowCount = await page.locator('.gh-row', { hasText: 'NewFolder' }).count();
    check(`C folder ${width}px ${lang}: row persists after confirmation, no duplicate`, rowCount === 1, `count=${rowCount}`);
    // Toasts: "Saved" must have been seen, never a clobbering "Refreshed".
    const seen = await page.evaluate(() => window.__toasts || []);
    check(`C folder ${width}px ${lang}: success toast "${STR.saved}" shown`, seen.includes(STR.saved), seen.join(' / ') || '(no toast seen)');
    check(`C folder ${width}px ${lang}: no clobbering "${STR.refreshDone}" toast`, !seen.some((s) => s.includes(STR.refreshDone)), seen.join(' / '));
    // Fresh time: the new folder's row shows "just now" / "الآن".
    const rowText = await page.locator('.gh-row', { hasText: 'NewFolder' }).first().innerText().catch(() => '');
    const freshWord = lang === 'ar' ? 'الآن' : 'just now';
    check(`C folder ${width}px ${lang}: new folder time is fresh ("${freshWord}", not stale)`, rowText.includes(freshWord), rowText.replace(/\n/g, ' | '));
    // Geometry (R): name next to its icon, clear of the date.
    const g = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.gh-row')];
      const row = rows.find((r) => r.textContent.includes('NewFolder'));
      if (!row) return null;
      const name = row.querySelector('.gh-entry-name');
      const icon = row.querySelector('.gh-folder');
      const date = row.querySelector('.gh-date');
      if (!name || !icon || !date) return null;
      const nb = name.getBoundingClientRect(); const ib = icon.getBoundingClientRect(); const db = date.getBoundingClientRect();
      return { nb: { l: nb.left, r: nb.right }, ib: { l: ib.left, r: ib.right }, db: { l: db.left, r: db.right } };
    });
    if (!g) {
      check(`R row ${width}px ${lang}: row geometry readable`, false);
    } else if (lang === 'ar') {
      const iconNameGap = g.ib.l - g.nb.r; // icon is rightmost in RTL
      const nameDateGap = g.nb.l - g.db.r; // date is leftmost
      check(`R row ${width}px ${lang}: name sits next to its icon (gap ${iconNameGap.toFixed(1)}px)`, iconNameGap >= -1 && iconNameGap <= 24, `iconNameGap=${iconNameGap.toFixed(1)}`);
      check(`R row ${width}px ${lang}: name is clear of the date (gap ${nameDateGap.toFixed(1)}px)`, nameDateGap >= 8, `nameDateGap=${nameDateGap.toFixed(1)}`);
    } else {
      const iconNameGap = g.nb.l - g.ib.r; // icon is leftmost in LTR
      const nameDateGap = g.db.l - g.nb.r; // date is rightmost
      check(`R row ${width}px ${lang}: name sits next to its icon (gap ${iconNameGap.toFixed(1)}px)`, iconNameGap >= -1 && iconNameGap <= 24, `iconNameGap=${iconNameGap.toFixed(1)}`);
      check(`R row ${width}px ${lang}: name is clear of the date (gap ${nameDateGap.toFixed(1)}px)`, nameDateGap >= 8, `nameDateGap=${nameDateGap.toFixed(1)}`);
    }
    // The 13-hour Arabic date fits its column (the exact live case).
    const dateFits = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.gh-row')];
      const row = rows.find((r) => r.textContent.includes('Azr-0.1.10'));
      if (!row) return null;
      const date = row.querySelector('.gh-date');
      if (!date) return null;
      return { text: date.textContent.trim(), fits: date.scrollWidth <= date.clientWidth + 1, sw: date.scrollWidth, cw: date.clientWidth };
    });
    check(`R row ${width}px ${lang}: 13h date fits its column`, !!dateFits && dateFits.fits, dateFits ? `${dateFits.text} sw=${dateFits.sw} cw=${dateFits.cw}` : 'no Azr row');
    await ctx.close();
  }
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the plural PATCH path git/refs/heads', bundle.includes('git/refs/heads'));
  check('bundle contains the optimistic-paths wiring', bundle.includes('optimisticPaths'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY20: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
