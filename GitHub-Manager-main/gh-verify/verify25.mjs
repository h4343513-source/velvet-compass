// Round 25 headless verification — run: node verify25.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub (like real
// GitHub) for the delete engine V2:
//  (D1) delete a mocked 500-file folder end-to-end: exactly ONE
//      commit, the stage indicator advances (reading → verifying),
//      success toast, rows gone with no manual Refresh.
//  (D2) delete with a STALLED commit POST: the 30s timeout aborts
//      it, the retry succeeds automatically, the button unsticks —
//      no infinite "Deleting..." (live screenshot 43661_2_nc2m.png).
//      The stage shows "Creating the commit" while it is stuck.
//  (D3) already-deleted at commit time: plain message, review
//      closes as done, ZERO writes (round-23 behaviour, kept).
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

// Strict mock for tester/test-azr-upload. The ref is stateful: a
// successful PATCH moves it to the new commit sha, so the app's
// post-PATCH verification reads the moved ref back (as real GitHub
// does). commitDelayMs delays the commit POST (lets the test watch
// the stage indicator); stallCommitOnce leaves the FIRST commit POST
// unanswered forever (the app's 30s timeout must cut it off).
function mockGitHubAzr(page, state, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/test-azr-upload' && m === 'GET') return route.fulfill(jsonOk(mockRepoAzr));
    if (p === '/repos/tester/test-azr-upload/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'tree-azr' } }));
    if (p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      return route.fulfill(jsonOk({ tree: state.files.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: 'n1', size: f.size })) }));
    }
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    if ((p === '/repos/tester/test-azr-upload/contents' || p === '/repos/tester/test-azr-upload/contents/') && m === 'GET') {
      return route.fulfill(jsonOk(azrRootEntries(state)));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/contents/') && m === 'GET') {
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
      if (state.stallCommitOnce && !state.stallDone) {
        // Never answer: the request hangs until the app's 30s
        // timeout aborts it (the live "Deleting..." hang).
        state.stallDone = true;
        return;
      }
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
      state.files = state.files.filter((f) => !deleted.includes(f.path));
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

// Wait until the delete review closes and the file table is back.
async function waitReviewClosed(page, timeoutMs = 30000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator('.gh-del-review').count()) === 0 && (await page.locator('.gh-table').count()) > 0) return true;
    await sleep(250);
  }
  return false;
}
// While the review is open, record the current-stage label each
// time it changes. Returns the ordered list of labels seen.
async function watchStages(page, stopAfterMs) {
  const seen = [];
  const t0 = Date.now();
  while (Date.now() - t0 < stopAfterMs) {
    if ((await page.locator('.gh-del-review').count()) === 0) break;
    // count() does not wait; textContent() would (30s) when no stage
    // is showing yet (review open but not committing).
    if ((await page.locator('.gh-del-stage-current span').count()) > 0) {
      const cur = await page.locator('.gh-del-stage-current span').last().textContent({ timeout: 2000 }).catch(() => null);
      if (cur) { const label = cur.trim(); if (seen[seen.length - 1] !== label) seen.push(label); }
    }
    await sleep(100);
  }
  return seen;
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario D1: delete a 500-file folder (390px EN) ---
// Exactly ONE commit for 500 files, the stage indicator advances,
// success toast, folder row gone with no manual Refresh.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const bigFiles = Array.from({ length: 500 }, (_, i) => ({ name: `file${String(i).padStart(4, '0')}.txt`, path: `big/file${String(i).padStart(4, '0')}.txt`, size: 12, text: 'hello big\n' }));
  const state = { head: 'head-azr-1', files: [{ name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\n' }, { name: 'README.md', path: 'README.md', size: 100, text: '# test\n' }, ...bigFiles], commitDelayMs: 900, stallCommitOnce: false, stallDone: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  check('D1 500-file: folder + other rows present at first', (await nameCount(page, 'big')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  await page.locator('.gh-row', { hasText: 'big' }).first().click();
  await page.locator('.gh-row', { hasText: 'file0000.txt' }).waitFor({ timeout: 15000 });
  await page.locator('.gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteDirectory }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  check('D1 500-file: delete review lists all 500 files', (await page.locator('.gh-del-file').count()) === 500, `files=${await page.locator('.gh-del-file').count()}`);
  check('D1 500-file: preview wording says the files WILL be deleted', (await page.locator('.gh-del-file p').first().textContent()) === STR.fileWasDeleted, await page.locator('.gh-del-file p').first().textContent().catch(() => ''));
  const delT0 = Date.now();
  const watchPromise = watchStages(page, 15000);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const stagesSeen = await watchPromise;
  const closed = await waitReviewClosed(page, 15000);
  const delMs = Date.now() - delT0;
  check('D1 500-file: stage indicator advances while committing', stagesSeen.length >= 1 && stagesSeen.includes(STR.deleteStageCommitting), `stages=${JSON.stringify(stagesSeen)}`);
  const stageOrder = ['deleteStageReading', 'deleteStagePreparing', 'deleteStageCommitting', 'deleteStageUpdating', 'deleteStageVerifying'].map((k) => STR[k]);
  const ordered = stagesSeen.every((s, i) => i === 0 || stageOrder.indexOf(s) > stageOrder.indexOf(stagesSeen[i - 1]));
  check('D1 500-file: stages advance in order (never backwards)', ordered, `stages=${JSON.stringify(stagesSeen)}`);
  check('D1 500-file: review closes after the commit', closed);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'big')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D1 500-file: folder row + success message within 3s of Commit (immediate)', folderGone && dirToast && delMs < 3000, `elapsed=${delMs}ms`);
  check('D1 500-file: success message "Directory deleted" shows at once', dirToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('D1 500-file: folder row gone AT ONCE (no manual Refresh)', folderGone, `big rows=${await nameCount(page, 'big')}`);
  check('D1 500-file: other rows still there (Cargo.toml, README.md)', (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  check('D1 500-file: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D1 500-file: all 500 files genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  const bodyText = await page.locator('body').innerText();
  check('D1 500-file: no 422 anywhere after the delete', !/422/.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario D2: stalled commit POST (390px EN) ---
// The FIRST commit POST never answers. The app's 30s timeout must
// abort it, the retry must succeed automatically, and the button
// must unstick — no infinite "Deleting..." (live 43661_2_nc2m.png).
// While it is stuck, the stage shows "Creating the commit".
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', files: [{ name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\n' }, { name: 'Procfile', path: 'Scs-main/Procfile', size: 22, text: 'web: npm start\n' }, { name: 'arial.ttf', path: 'Scs-main/arial.ttf', size: 403800, text: 'fake-ttf-bytes' }], commitDelayMs: 0, stallCommitOnce: true, stallDone: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await page.locator('.gh-row', { hasText: 'Scs-main' }).first().click();
  await page.locator('.gh-row', { hasText: 'Procfile' }).waitFor({ timeout: 15000 });
  await page.locator('.gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteDirectory }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  const stallT0 = Date.now();
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // At ~10s and ~20s into the stall, the stage must still say the
  // delete is creating the commit (alive, named stage — not a bare
  // "Deleting..." with no clue where it is), and the button must
  // still read "Deleting…".
  await sleep(10000);
  const stageAt10 = await page.locator('.gh-del-stage-current span').last().textContent({ timeout: 2000 }).catch(() => '');
  const btnAt10 = await page.getByRole('button', { name: STR.deleting }).count().catch(() => 0);
  await sleep(10000);
  const stageAt20 = await page.locator('.gh-del-stage-current span').last().textContent({ timeout: 2000 }).catch(() => '');
  check('D2 stall: stage is "Creating the commit" 10s into the stall', (stageAt10 || '').trim() === STR.deleteStageCommitting, `stage=${(stageAt10 || '').trim()}`);
  check('D2 stall: stage is STILL "Creating the commit" 20s into the stall', (stageAt20 || '').trim() === STR.deleteStageCommitting, `stage=${(stageAt20 || '').trim()}`);
  check('D2 stall: button still reads "Deleting…" while waiting (not dead)', btnAt10 === 1, `deletingButtons=${btnAt10}`);
  // The 30s timeout aborts the stalled POST, the retry succeeds, and
  // the review closes — the button unsticks on its own.
  const closed = await waitReviewClosed(page, 30000);
  const stallMs = Date.now() - stallT0;
  check('D2 stall: review closes after the timeout + retry (button unsticks)', closed, `elapsed=${stallMs}ms`);
  check('D2 stall: total time is ~30s timeout + retry, not forever', stallMs >= 30000 && stallMs < 45000, `elapsed=${stallMs}ms`);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'Scs-main')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D2 stall: folder row gone + "Directory deleted" after the retry', folderGone && dirToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('D2 stall: commit POST attempted twice (stall + retry), fulfilled once', counters.commitAttempts === 2 && counters.commitPosts === 1, `attempts=${counters.commitAttempts} commits=${counters.commitPosts}`);
  check('D2 stall: still exactly 1 tree + 1 PATCH (one commit, no double delete)', counters.treePosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} patches=${counters.patchAttempts}`);
  await ctx.close();
}

// --- Scenario D3: already-deleted at commit time (390px EN) ---
// The folder vanishes from GitHub BEFORE Commit is pressed. Commit
// must show a plain already-deleted state, ZERO writes, never a 422
// (round-23 behaviour, kept by round 25).
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', files: [{ name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\n' }, { name: 'LICENSE.md', path: 'Azr-0.1.10/LICENSE.md', size: 4563, text: 'MIT License\n' }], commitDelayMs: 0, stallCommitOnce: false, stallDone: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await page.locator('.gh-row', { hasText: 'Azr-0.1.10' }).first().click();
  await page.locator('.gh-row', { hasText: 'LICENSE.md' }).waitFor({ timeout: 15000 });
  await page.locator('.gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteDirectory }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  const writesBefore = counters.treePosts + counters.commitPosts + counters.patchAttempts + counters.contentsDeletes;
  state.files = state.files.filter((f) => !f.path.startsWith('Azr-0.1.10/'));
  await page.getByRole('button', { name: 'Commit changes' }).click();
  let alreadyToast = false; let reviewClosed = false;
  for (let i = 0; i < 16; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.alreadyDeleted)) alreadyToast = true;
    if ((await page.locator('.gh-del-review').count()) === 0) { reviewClosed = true; break; }
    await sleep(250);
  }
  check('D3 already-deleted: review closes (treated as done, not an error page)', reviewClosed);
  check('D3 already-deleted: plain "already deleted" message shows', alreadyToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('D3 already-deleted: ZERO writes (no tree/commit/PATCH/Contents)', counters.treePosts + counters.commitPosts + counters.patchAttempts + counters.contentsDeletes === writesBefore, `writes=${counters.treePosts + counters.commitPosts + counters.patchAttempts + counters.contentsDeletes} before=${writesBefore}`);
  check('D3 already-deleted: folder row gone from the list', (await nameCount(page, 'Azr-0.1.10')) === 0);
  const bodyText = await page.locator('body').innerText();
  check('D3 already-deleted: no 422 anywhere', !/422/.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the timeout error text', bundle.includes('Request timed out after'));
  check('bundle contains the empty-tree SHA', bundle.includes('4b825dc642cb6eb9a060e54bf8d69288fbee4904'));
  check('bundle contains the delete stage keys', bundle.includes('deleteStageReading') && bundle.includes('deleteStageVerifying'));
  check('bundle contains the stage checklist class', bundle.includes('gh-del-stages'));
  check('bundle contains the ref verification', bundle.includes('ref_moved'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY25: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
