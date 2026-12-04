// Round 29 headless verification — run: node verify29.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub (like real
// GitHub) for the delete-verify false alarm fix:
//  (D1) LIVE SCENARIO (2026-12-02 15:55 CET, her phone): delete a
//      folder; the first FIVE verify reads return the STALE (old)
//      head — GitHub's ref read lagging the just-landed write for
//      ~5s — then the ref converges. Round 28's 4 x 700ms window
//      threw ref_moved here; round 29 (10 x 1s) must SUCCEED, the
//      toast shows, and the folder row is gone with NO manual Refresh.
//  (D2) EMPTY-TREE truth check: the ref settles on a DIFFERENT
//      commit whose tree fetch 404s (the tree is EMPTY) — the delete
//      took effect. Must SUCCEED (targets gone), review closes,
//      toast shows, rows gone.
//  (D3) GENUINE ref_moved: the ref settles on a DIFFERENT commit
//      whose tree STILL has the targets — the delete genuinely did
//      not take effect. The review must show the error AND re-read
//      the list from GitHub (the folder row stays = true state),
//      with exactly 1 commit + 1 PATCH (no second delete).
//  (D4) VERIFY READ FAILS (not a move): after the PATCH, ref GETs
//      answer 500 — the verify read itself fails. The error must be
//      shown honestly (NOT a ref_moved), the review stays open, the
//      list is STILL re-read from GitHub (round-29 fix 3), and after
//      Cancel the rows are gone (true state — the delete landed).
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3005';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s, msg = 'Not Found') => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: msg }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120)];
const mockRepoAzr = { ...mk(1, 'test-azr-upload', null, 0, 57), full_name: 'tester/test-azr-upload', name: 'test-azr-upload' };
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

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

function azrRootEntries(state) {
  const roots = new Map();
  for (const f of state.files) {
    const [top, ...rest] = f.path.split('/');
    if (rest.length === 0) roots.set(top, { name: top, path: top, type: 'file', size: f.size });
    else if (!roots.has(top)) roots.set(top, { name: top, path: top, type: 'dir', size: 0 });
  }
  return [...roots.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
function azrDirEntries(state, dir) {
  const out = [];
  for (const f of state.files) {
    if (f.path.startsWith(dir + '/')) {
      const rest = f.path.slice(dir.length + 1);
      if (!rest.includes('/')) out.push({ name: rest, path: f.path, type: 'file', size: f.size });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Strict mock for tester/test-azr-upload — the verify27 mock plus
// two round-29 modes:
//  verifyOtherEmptyTree: after the PATCH, ref GETs return
//    'other-sha' AND the recursive tree GET 404s (empty tree).
//  verifyRefFails: after the PATCH, ref GETs answer 500.
function mockGitHubAzr(page, state, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/test-azr-upload' && m === 'GET') return route.fulfill(jsonOk(mockRepoAzr));
    if (p === '/repos/tester/test-azr-upload/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      if (state.verifyRefFails && counters.patchAttempts > 0) return route.fulfill(jsonErr(500, 'Internal Server Error'));
      if (state.verifyOtherKeep && counters.patchAttempts > 0) return route.fulfill(jsonOk({ object: { sha: 'other-sha' } }));
      if (state.verifyOtherEmptyTree && counters.patchAttempts > 0) return route.fulfill(jsonOk({ object: { sha: 'other-sha' } }));
      if (state.verifyLagReads > 0 && counters.patchAttempts > 0) { state.verifyLagReads -= 1; return route.fulfill(jsonOk({ object: { sha: state.prevHead } })); }
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'tree-azr' } }));
    if (p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      counters.treeGets += 1;
      if (state.verifyOtherEmptyTree && counters.patchAttempts > 0) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ tree: state.files.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: 'n1', size: f.size })) }));
    }
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    if ((p === '/repos/tester/test-azr-upload/contents' || p === '/repos/tester/test-azr-upload/contents/') && m === 'GET') {
      counters.contentsGets += 1;
      return route.fulfill(jsonOk(azrRootEntries(state)));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/contents/') && m === 'GET') {
      counters.contentsGets += 1;
      const target = decodeURIComponent(p.replace('/repos/tester/test-azr-upload/contents/', ''));
      const dirEntries = azrDirEntries(state, target);
      if (dirEntries.length) return route.fulfill(jsonOk(dirEntries));
      const f = state.files.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.name, path: f.path, type: 'file', size: f.size, sha: 'f1', content: b64(f.text), encoding: 'base64' }));
    }
    if (p.endsWith('/git/trees') && m === 'POST') {
      counters.treePosts += 1;
      counters.treeBodies.push(JSON.parse(route.request().postData() || '{}'));
      return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` }));
    }
    if (p.endsWith('/git/commits') && m === 'POST') {
      counters.commitAttempts += 1;
      if (state.commitDelayMs) await sleep(state.commitDelayMs);
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitTrees.push(body.tree || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      const deleted = (counters.treeBodies[counters.treeBodies.length - 1]?.tree || []).filter((e) => e.sha === null).map((e) => e.path);
      if (!state.verifyOtherKeep) state.files = state.files.filter((f) => !deleted.includes(f.path));
      state.prevHead = state.head;
      state.head = body.sha || `head-azr-${counters.patchAttempts + 1}`;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    return route.fulfill(jsonErr(404));
  });
}

async function seedPage(page, lang) {
  await page.addInitScript(({ l }) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: l, themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'test-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  }, { l: lang });
}

async function installToastObserver(page) {
  await page.evaluate(() => {
    window.__toasts = [];
    const obs = new MutationObserver(() => {
      const el = document.querySelector('.toast');
      if (el) { const t = el.textContent.trim(); if (window.__toasts[window.__toasts.length - 1] !== t) window.__toasts.push(t); }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}

async function openAzrRepo(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await installToastObserver(page);
  await page.locator('.repo-card', { hasText: 'test-azr-upload' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
}
const nameCount = (page, name) => page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).count();

async function waitReviewClosed(page, timeoutMs = 30000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator('.gh-del-review').count()) === 0 && (await page.locator('.gh-table').count()) > 0) return true;
    await sleep(250);
  }
  return false;
}
async function watchStages(page, stopAfterMs) {
  const seen = [];
  const t0 = Date.now();
  while (Date.now() - t0 < stopAfterMs) {
    if ((await page.locator('.gh-del-review').count()) === 0) break;
    if ((await page.locator('.gh-del-stage-current span').count()) > 0) {
      const cur = await page.locator('.gh-del-stage-current span').last().textContent({ timeout: 2000 }).catch(() => null);
      if (cur) { const label = cur.trim(); if (seen[seen.length - 1] !== label) seen.push(label); }
    }
    await sleep(100);
  }
  return seen;
}
// Open the delete review for the 'big' folder and click Commit.
async function openDeleteReview(page, STR) {
  await page.locator('.gh-row', { hasText: 'big' }).first().click();
  await page.locator('.gh-row', { hasText: 'file1.txt' }).waitFor({ timeout: 15000 });
  await page.locator('.gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteDirectory }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
}
const baseFiles = () => [{ name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\n' }, { name: 'README.md', path: 'README.md', size: 100, text: '# test\n' }, { name: 'file1.txt', path: 'big/file1.txt', size: 12, text: 'one\n' }, { name: 'file2.txt', path: 'big/file2.txt', size: 12, text: 'two\n' }, { name: 'file3.txt', path: 'big/file3.txt', size: 12, text: 'three\n' }];

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario D1: the live 15:55 CET lag scenario, ~5s (390px EN) ---
// The first FIVE verify reads return the STALE head, then the ref
// converges. Round 28's window (4 x 700ms) threw ref_moved here;
// round 29 must succeed — no false alarm — the toast shows, and the
// folder row is gone with NO manual Refresh.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyLagReads: 5 };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  check('D1 lag-5s: folder + other rows present at first', (await nameCount(page, 'big')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  await openDeleteReview(page, STR);
  check('D1 lag-5s: delete review lists all 3 files', (await page.locator('.gh-del-file').count()) === 3, `files=${await page.locator('.gh-del-file').count()}`);
  const delT0 = Date.now();
  const watchPromise = watchStages(page, 20000);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const stagesSeen = await watchPromise;
  const closed = await waitReviewClosed(page, 20000);
  const delMs = Date.now() - delT0;
  check('D1 lag-5s: review closes after the commit (no ref_moved false alarm)', closed);
  check('D1 lag-5s: stage indicator reached Verifying', stagesSeen.includes(STR.deleteStageVerifying), `stages=${JSON.stringify(stagesSeen)}`);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'big')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D1 lag-5s: folder row + success message (immediate, no manual Refresh)', folderGone && dirToast, `folderGone=${folderGone} dirToast=${dirToast}`);
  check('D1 lag-5s: success message "Directory deleted" shows at once', dirToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('D1 lag-5s: folder row gone AT ONCE (no manual Refresh)', folderGone, `big rows=${await nameCount(page, 'big')}`);
  check('D1 lag-5s: other rows still there (Cargo.toml, README.md)', (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  check('D1 lag-5s: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D1 lag-5s: verify polled through the lag (ref read at least 8 times: head + fresh + 6 verify)', counters.refGets >= 8, `refGets=${counters.refGets}`);
  check('D1 lag-5s: delete completed within ~12s despite the 5s lag', delMs < 12000, `elapsed=${delMs}ms`);
  check('D1 lag-5s: all 3 files genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  const bodyText = await page.locator('body').innerText();
  check('D1 lag-5s: no ref_moved anywhere after the delete', !/ref_moved|branch main moved/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario D2: empty-tree truth check (390px EN) ---
// The ref settles on 'other-sha' and the tree fetch for that head
// 404s (empty tree). The delete took effect — must SUCCEED.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyOtherEmptyTree: true };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openDeleteReview(page, STR);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const closed = await waitReviewClosed(page, 20000);
  check('D2 empty-tree: review closes (the 404 means the targets are gone, not an error)', closed);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'big')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D2 empty-tree: folder row gone + success message at once', folderGone && dirToast, `folderGone=${folderGone} dirToast=${dirToast}`);
  check('D2 empty-tree: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D2 empty-tree: truth check RAN (tree read at least twice: validation + truth)', counters.treeGets >= 2, `treeGets=${counters.treeGets}`);
  check('D2 empty-tree: all 3 files genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  const bodyText = await page.locator('body').innerText();
  check('D2 empty-tree: no ref_moved anywhere after the delete', !/ref_moved|branch main moved/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario D3: genuine ref_moved (390px EN) ---
// The ref settles on 'other-sha' whose tree STILL has the targets:
// the delete genuinely did not take effect. The review must show
// the error AND re-read the list from GitHub (the folder row stays
// = true state), with exactly 1 commit + 1 PATCH (no second delete).
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyOtherKeep: true };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openDeleteReview(page, STR);
  const contentsBefore = counters.contentsGets;
  await page.getByRole('button', { name: 'Commit changes' }).click();
  let errorShown = false;
  for (let i = 0; i < 60; i++) {
    const txt = await page.locator('.gh-del-review').innerText().catch(() => '');
    if (/moved/i.test(txt)) { errorShown = true; break; }
    await sleep(250);
  }
  check('D3 genuine: review stays open with the branch-moved error', errorShown && (await page.locator('.gh-del-review').count()) === 1, `reviewOpen=${await page.locator('.gh-del-review').count()}`);
  check('D3 genuine: exactly 1 commit + 1 PATCH (no second delete)', counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D3 genuine: truth check RAN before judging (tree read at least twice)', counters.treeGets >= 2, `treeGets=${counters.treeGets}`);
  let reloaded = false;
  for (let i = 0; i < 20; i++) {
    if (counters.contentsGets > contentsBefore) { reloaded = true; break; }
    await sleep(250);
  }
  check('D3 genuine: the list re-read from GitHub after the failure', reloaded, `contentsGets before=${contentsBefore} after=${counters.contentsGets}`);
  await page.getByRole('button', { name: 'Cancel changes' }).click();
  const closed = await waitReviewClosed(page, 15000);
  check('D3 genuine: review closes on Cancel', closed);
  check('D3 genuine: all 3 file rows STILL present (true state, delete did not land)', (await nameCount(page, 'file1.txt')) === 1 && (await nameCount(page, 'file2.txt')) === 1 && (await nameCount(page, 'file3.txt')) === 1, `file1=${await nameCount(page, 'file1.txt')} file2=${await nameCount(page, 'file2.txt')} file3=${await nameCount(page, 'file3.txt')}`);
  check('D3 genuine: all 3 files still in the repo (GitHub state)', state.files.filter((f) => f.path.startsWith('big/')).length === 3, `remaining=${state.files.length}`);
  await ctx.close();
}

// --- Scenario D4: verify read fails with 500 (390px EN) ---
// After the PATCH, ref GETs answer 500 — the verify read itself
// fails. The error must be shown honestly (NOT a ref_moved), the
// review stays open, the list is STILL re-read from GitHub
// (round-29 fix 3), and after Cancel the rows are gone (true state
// — the delete landed, only the verify read failed).
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyRefFails: true };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openDeleteReview(page, STR);
  const contentsBefore = counters.contentsGets;
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // The review must STAY OPEN with an error that is NOT the
  // branch-moved message — the verify read failed, the branch did
  // not move.
  let errorShown = false; let errorText = '';
  for (let i = 0; i < 60; i++) {
    const txt = await page.locator('.gh-del-review').innerText().catch(() => '');
    if (/verifying/i.test(txt) && /something went wrong|error|failed|try again/i.test(txt)) { errorShown = true; errorText = txt; break; }
    await sleep(250);
  }
  check('D4 verify-500: review stays open with an error', errorShown && (await page.locator('.gh-del-review').count()) === 1, `reviewOpen=${await page.locator('.gh-del-review').count()}`);
  check('D4 verify-500: the error is NOT a ref_moved (the branch did not move)', !/branch main moved|branch.*moved/i.test(errorText), errorText.slice(0, 200).replace(/\n/g, ' | '));
  check('D4 verify-500: exactly 1 commit + 1 PATCH (no second delete)', counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  let reloaded = false;
  for (let i = 0; i < 20; i++) {
    if (counters.contentsGets > contentsBefore) { reloaded = true; break; }
    await sleep(250);
  }
  check('D4 verify-500: the list STILL re-read from GitHub after the verify failure', reloaded, `contentsGets before=${contentsBefore} after=${counters.contentsGets}`);
  await page.getByRole('button', { name: 'Cancel changes' }).click();
  // The review closes, and the file table comes back — on the PARENT
  // folder. The 'big' folder no longer exists on GitHub (the delete
  // landed), so the list re-read 404s on /contents/big — round 32
  // navigates to the parent with the muted note ("The folder "big"
  // no longer exists.") instead of the old red 404. That IS the true
  // state (not a stale list): the folder is gone, and the parent
  // list loads. (Round 29 pinned the re-read itself, proven by
  // contentsGets; round 32 fixed the folder-vanished handling.)
  let closedState = '';
  for (let i = 0; i < 60; i++) {
    const review = await page.locator('.gh-del-review').count();
    const table = await page.locator('.gh-table').count();
    const listErr = await page.locator('.gh-error').count();
    if (review === 0 && (table > 0 || listErr > 0)) { closedState = table > 0 ? 'table' : 'list-error'; break; }
    await sleep(250);
  }
  check('D4 verify-500: review closes on Cancel', closedState !== '', `state=${closedState}`);
  const bodyAfterCancel = await page.locator('body').innerText();
  check('D4 verify-500: after Cancel the page shows the true state — the folder is gone (round 32: parent + muted note, no red 404)', /The folder "big" no longer exists\./.test(bodyAfterCancel) && (await page.locator('.gh-error').count()) === 0 && !/HTTP 404/i.test(bodyAfterCancel), bodyAfterCancel.slice(0, 200).replace(/\n/g, ' | '));
  check('D4 verify-500: the 3 file rows are GONE after Cancel (true state — the delete landed)', (await nameCount(page, 'file1.txt')) === 0 && (await nameCount(page, 'file2.txt')) === 0 && (await nameCount(page, 'file3.txt')) === 0, `file1=${await nameCount(page, 'file1.txt')} file2=${await nameCount(page, 'file2.txt')} file3=${await nameCount(page, 'file3.txt')}`);
  check('D4 verify-500: all 3 files gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the empty-tree SHA', bundle.includes('4b825dc642cb6eb9a060e54bf8d69288fbee4904'));
  check('bundle contains the delete stage keys', bundle.includes('deleteStageReading') && bundle.includes('deleteStageVerifying'));
  check('bundle contains the stage checklist class', bundle.includes('gh-del-stages'));
  check('bundle contains the ref verification', bundle.includes('ref_moved'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY29: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
