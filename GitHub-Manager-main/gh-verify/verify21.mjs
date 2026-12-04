// Round 21 headless verification — run: node verify21.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub (like real GitHub):
//  (U) upload publish with the first PATCH 409ing and HEAD moved: the
//      publish retries on the fresh HEAD and succeeds — from the user's
//      side the FIRST attempt works, no "Publish failed" toast; the
//      uploaded file appears in the list right away. This is the live
//      rapid-fox case (2026-12-02 ~10:47 CET, 236-file Azr batch).
//  (D) delete file with the first PATCH 409ing and HEAD moved: the
//      delete retries on the fresh HEAD and succeeds, toast
//      "File deleted", the row is gone without a manual Refresh.
//  (A) activity auto-clear on update: a saved activity from an OLDER
//      build (v: '20') opens with an EMPTY activity list — the page
//      stays clean after the update.
//  (B) activity from the CURRENT build is kept and shown.
//  (C) staged queue survives the version change: a staged file is
//      still listed after a reload with an old-version saved state,
//      the old activity is gone, and the draft summary is kept.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { APP_VERSION } from '../github-manager/src/version.js';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3005';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s) => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: 'Not Found' }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120)];
const mockRepo = { ...mk(2, 'golden-orchard', 'Rust', 1740, 120), full_name: 'tester/golden-orchard', name: 'golden-orchard' };
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

// Staged upload file (a real file on disk for the file chooser).
writeFileSync('/tmp/verify21-note.txt', 'hello verify21\n');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3005' }, stdio: 'ignore' });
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
// opts.patch409First (the live rapid-fox case: HEAD moved while the
// publish was working). A successful PATCH marks the upload published
// and the delete done, so the re-fetched lists reflect the change.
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
      if (pathQ === 'verify21-note.txt') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
      if (pathQ === 'Azr-0.1.10') return route.fulfill(jsonOk(commitAt(13 * 60, 'Add files via upload')));
      return route.fulfill(jsonOk(commitAt(60, 'Add files via upload')));
    }
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') {
      const files = [
        { name: 'README.md', path: 'README.md', type: 'file', size: 100 },
        { name: 'Azr-0.1.10', path: 'Azr-0.1.10', type: 'dir', size: 0 },
      ];
      if (!state.deleted) files.unshift({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 });
      if (state.published) files.push({ name: 'verify21-note.txt', path: 'verify21-note.txt', type: 'file', size: 17 });
      return route.fulfill(jsonOk(files));
    }
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    if (p.endsWith('/git/trees') && m === 'POST') { counters.treePosts += 1; return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` })); }
    if (p.endsWith('/git/commits') && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      if (opts.patch409First && counters.patchAttempts === 1) {
        state.head = 'headsha-B'; // HEAD moved while the first commit was built
        return route.fulfill(jsonErr(409));
      }
      state.published = true;
      state.deleted = true;
      // Round 25: a successful PATCH moves the ref to the new commit
      // (as real GitHub does) so the app's verification reads it back.
      const body = JSON.parse(route.request().postData() || '{}');
      state.head = body.sha || state.head;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.includes('/git/ref/heads/') && m === 'PATCH') { counters.refMovesSingular += 1; return route.fulfill(jsonErr(404)); }
    return route.fulfill(jsonErr(404));
  });
}

async function seedPage(page, lang, uc = null) {
  await page.addInitScript(({ l, ucState }) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: l, themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'test-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
    if (ucState) localStorage.setItem('gm_uc_state_v1', JSON.stringify(ucState));
  }, { l: lang, ucState: uc });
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

// --- Scenario U: upload publish, first PATCH 409s, HEAD moved (390px EN + AR) ---
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { patch409First: true });
  await openRepo(page);
  // Stage one small text file via the + FAB sheet (native file chooser).
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  await chooser.setFiles('/tmp/verify21-note.txt');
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
  // The publish must succeed on the FIRST attempt (409 retried inside).
  let done = false;
  for (let i = 0; i < 40; i++) {
    const txt = await page.locator('body').innerText().catch(() => '');
    if (txt.includes(STR.publishDone)) { done = true; break; }
    await sleep(250);
  }
  const bodyText = await page.locator('body').innerText();
  check(`U upload ${lang}: first attempt succeeds ("${STR.publishDone}")`, done, bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check(`U upload ${lang}: no "Publish failed" toast`, !bodyText.includes(STR.publishFailed) && !/Publish failed|فشل النشر/.test(bodyText));
  check(`U upload ${lang}: PATCH attempted exactly twice (409 + retry)`, counters.patchAttempts === 2, `attempts=${counters.patchAttempts}`);
  check(`U upload ${lang}: second commit parented on the NEW head`, JSON.stringify(counters.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(counters.commitParents));
  check(`U upload ${lang}: zero singular PATCH attempts`, counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  // The uploaded file must appear in the file list right away — switch
  // to Files and look, with NO manual refresh.
  await page.getByRole('button', { name: STR.files }).click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  let rowFound = false;
  for (let i = 0; i < 10; i++) {
    if ((await page.locator('.gh-row', { hasText: 'verify21-note.txt' }).count()) > 0) { rowFound = true; break; }
    await sleep(300);
  }
  check(`U upload ${lang}: uploaded file is in the list (no manual Refresh)`, rowFound);
  await ctx.close();
}

// --- Scenario D: delete Cargo.toml, first PATCH 409s, HEAD moved (390px EN) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { patch409First: true });
  await openRepo(page);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  const reviewTitle = await page.locator('.gh-del-title').textContent();
  check('D delete: delete review opens for the file', (reviewTitle || '').includes('Deleting 1 file'), reviewTitle || '');
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  await page.getByRole('button', { name: 'Commit changes' }).click();
  await page.waitForSelector('.gh-del-review', { state: 'detached', timeout: 30000 });
  const toasts = await page.evaluate(() => window.__toasts || []);
  check('D delete: toast says "File deleted"', toasts.some((t) => t.includes('File deleted')), toasts.join(' | ') || '(no toast seen)');
  check('D delete: PATCH attempted exactly twice (409 + retry)', counters.patchAttempts === 2, `attempts=${counters.patchAttempts}`);
  check('D delete: second commit parented on the NEW head', JSON.stringify(counters.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(counters.commitParents));
  // Round 23: the retry REBUILDS the delete from the fresh tree (new
  // base_tree) instead of reusing the first tree — so 2 tree POSTs +
  // 2 commit POSTs. Rebuilding keeps files added to the new HEAD
  // from being dropped by the retry commit, and drops targets that
  // are already gone instead of 422ing.
  check('D delete: 2 tree POSTs (retry rebuilds from fresh base) + 2 commit POSTs', counters.treePosts === 2 && counters.commitPosts === 2, `trees=${counters.treePosts} commits=${counters.commitPosts}`);
  check('D delete: zero singular PATCH attempts', counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  // The deleted row must be gone from the list without a manual Refresh.
  await sleep(800);
  const rowCount = await page.locator('.gh-row', { hasText: 'Cargo.toml' }).count().catch(() => -1);
  check('D delete: deleted row is gone from the list (no manual Refresh)', rowCount === 0, `rows=${rowCount}`);
  await ctx.close();
}

// --- Scenario A: activity from an OLDER build opens clean (390px EN) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const oldJob = { title: 'Old upload from v20', status: 'done', lines: [{ name: 'old.txt', ok: true }] };
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang, { v: '20', summary: '', desc: '', jobs: [oldJob] });
  await mockGitHub(page, state, counters);
  await openRepo(page);
  await page.getByRole('button', { name: STR.upload }).click();
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(500);
  const jobCards = await page.locator('.job-card').count();
  const bodyText = await page.locator('body').innerText();
  check('A old-version: activity opens empty (zero job cards)', jobCards === 0, `cards=${jobCards}`);
  check('A old-version: old job title is nowhere on the page', !bodyText.includes('Old upload from v20'), 'old job still shown');
  check('A old-version: empty-activity text is shown', bodyText.includes(STR.noUploadsYet), bodyText.slice(0, 150).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario B: activity from the CURRENT build is kept (390px EN) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang, { v: APP_VERSION, summary: '', desc: '', jobs: [{ title: 'Old upload from v21', status: 'done', lines: [{ name: 'kept.txt', ok: true }] }] });
  await mockGitHub(page, state, counters);
  await openRepo(page);
  await page.getByRole('button', { name: STR.upload }).click();
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(500);
  const jobCards = await page.locator('.job-card').count();
  const bodyText = await page.locator('body').innerText();
  check('B current-version: activity is kept (one job card)', jobCards === 1, `cards=${jobCards}`);
  check('B current-version: kept job title is shown', bodyText.includes('Old upload from v21'), 'kept job missing');
  await ctx.close();
}

// --- Scenario C: staged queue survives the version change (390px EN) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const oldJob = { title: 'Old upload from v20', status: 'done', lines: [{ name: 'old.txt', ok: true }] };
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang, { v: '20', summary: 'my draft', desc: '', jobs: [oldJob] });
  await mockGitHub(page, state, counters);
  await openRepo(page);
  // Stage one small text file via the + FAB sheet (writes the staged
  // queue to IndexedDB, like a real user flow).
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  await chooser.setFiles('/tmp/verify21-note.txt');
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  let stagedBefore = false;
  for (let i = 0; i < 10; i++) {
    if ((await page.locator('.uc-row', { hasText: 'verify21-note.txt' }).count()) > 0) { stagedBefore = true; break; }
    await sleep(300);
  }
  check('C staged: file is staged before the reload', stagedBefore);
  // Simulate what an older build left behind: old-version saved state
  // with jobs + a draft summary, then reload the app.
  await page.evaluate(() => {
    localStorage.setItem('gm_uc_state_v1', JSON.stringify({ v: '20', summary: 'my draft', desc: '', jobs: [{ title: 'Old upload from v20', status: 'done', lines: [{ name: 'old.txt', ok: true }] }] }));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
  await page.getByRole('button', { name: STR.upload }).click();
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  let stagedAfter = false;
  for (let i = 0; i < 10; i++) {
    if ((await page.locator('.uc-row', { hasText: 'verify21-note.txt' }).count()) > 0) { stagedAfter = true; break; }
    await sleep(300);
  }
  check('C staged: staged file still listed after the reload', stagedAfter);
  const jobCards = await page.locator('.job-card').count();
  const bodyText = await page.locator('body').innerText();
  check('C staged: old activity is gone after the reload', jobCards === 0 && !bodyText.includes('Old upload from v20'), `cards=${jobCards}`);
  const draftValue = await page.getByPlaceholder(STR.commitSummary).inputValue().catch(() => '');
  check('C staged: draft summary survived the version change', draftValue === 'my draft', `draft=${draftValue}`);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the plural PATCH path git/refs/heads', bundle.includes('git/refs/heads'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY21: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
