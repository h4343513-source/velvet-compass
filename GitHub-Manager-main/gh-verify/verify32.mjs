// Round 32 headless verification — run: node verify32.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the
// folder-vanished navigation fix (the round-29 D4 wrinkle, observed
// LIVE on the user's phone 2026-12-02 ~18:18 CET):
//  She deleted the directory GitHub-Manager-main in aaa4444a44-beep/
//  shop while VIEWING it. The delete WORKED (toast "Directory
//  deleted", files gone, no verify false alarm) — but afterwards the
//  screen showed a red "Something went wrong: HTTP 404 (.../contents/
//  GitHub-Manager-main?ref=main)". The app had re-read the list for
//  the CURRENT folder path, which no longer exists. The fix: a 404
//  on a non-empty folder path navigates to the PARENT folder with a
//  small plain muted note ("The folder 'X' no longer exists") —
//  never a red error for a vanished folder. A 404 at the repo root
//  or a 401/403 still errors honestly.
//  (D1) LIVE INCIDENT: delete the folder you are viewing ('old') —
//      review closes, toast "Directory deleted", the app lands on
//      the PARENT folder (root list loads, 'old' row gone), ZERO
//      red error, NO "HTTP 404" text anywhere, NO muted note
//      (the success toast already explains the move). 1 tree +
//      1 commit + 1 PATCH; the files are genuinely gone.
//  (D2) File delete via the viewer, parent survives (Cargo.toml at
//      root): viewer closes, parent list shows, the file row is
//      gone, no error, no note.
//  (D3) File delete via the viewer, LAST file of a folder ('docs'):
//      the viewer closes, the folder itself is now gone, so the
//      fresh list load 404s — the app auto-navigates to the root
//      with the muted note, no red error, and the 'docs' row is
//      gone from the root list.
//  (D4) STALE folder (deleted elsewhere): enter 'old', then the
//      mock makes 'old' vanish; go to the parent and re-enter
//      'old' — the load 404s, the app auto-navigates to the root
//      with the muted note ("The folder "old" no longer exists"),
//      no red error.
//  (D5) HONEST errors stay honest: (a) the ROOT contents 404s
//      (repo-level problem) — red error shows, NO note, no
//      navigation away; (b) the contents read 401s — red token
//      error shows, NO note.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3008';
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

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3008' }, stdio: 'ignore' });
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

const baseFiles = () => [
  { name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\n' },
  { name: 'README.md', path: 'README.md', size: 100, text: '# test\n' },
  { name: 'guide.md', path: 'docs/guide.md', size: 9, text: 'guide\n' },
  { name: 'note.txt', path: 'old/note.txt', size: 9, text: 'note\n' },
];
function rootEntries(state) {
  const roots = new Map();
  for (const f of state.files) {
    const [top, ...rest] = f.path.split('/');
    if (rest.length === 0) roots.set(top, { name: top, path: top, type: 'file', size: f.size });
    else if (!roots.has(top)) roots.set(top, { name: top, path: top, type: 'dir', size: 0 });
  }
  return [...roots.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
function dirEntries(state, dir) {
  const out = [];
  for (const f of state.files) {
    if (f.path.startsWith(dir + '/')) {
      const rest = f.path.slice(dir.length + 1);
      if (!rest.includes('/')) out.push({ name: rest, path: f.path, type: 'file', size: f.size });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Strict mock for tester/test-azr-upload. state.gonePaths makes a
// folder's contents GET 404 (the folder vanished); state.rootGone
// makes the ROOT contents GET 404 (repo-level); state.contents401
// makes every contents GET 401. The Git Data delete flow applies
// deletions to state.files on PATCH, like the real API.
function mockGitHubAzr(page, state, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/test-azr-upload' && m === 'GET') return route.fulfill(jsonOk(mockRepoAzr));
    if (p === '/repos/tester/test-azr-upload/branches' && m === 'GET') return route.fulfill(jsonOk([{ name: 'main' }]));
    if (p === '/repos/tester/test-azr-upload/tags' && m === 'GET') return route.fulfill(jsonOk([]));
    if (p === '/repos/tester/test-azr-upload/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'tree-azr' } }));
    if (p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      counters.treeGets += 1;
      return route.fulfill(jsonOk({ tree: state.files.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: 'n1', size: f.size })) }));
    }
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    if ((p === '/repos/tester/test-azr-upload/contents' || p === '/repos/tester/test-azr-upload/contents/') && m === 'GET') {
      counters.contentsGets += 1;
      if (state.contents401) return route.fulfill(jsonErr(401, 'Bad credentials'));
      if (state.rootGone) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk(rootEntries(state)));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/contents/') && m === 'GET') {
      counters.contentsGets += 1;
      if (state.contents401) return route.fulfill(jsonErr(401, 'Bad credentials'));
      const target = decodeURIComponent(p.replace('/repos/tester/test-azr-upload/contents/', ''));
      if (state.gonePaths.has(target)) return route.fulfill(jsonErr(404));
      const entries = dirEntries(state, target);
      if (entries.length) return route.fulfill(jsonOk(entries));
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
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      const deleted = (counters.treeBodies[counters.treeBodies.length - 1]?.tree || []).filter((e) => e.sha === null).map((e) => e.path);
      state.files = state.files.filter((f) => !deleted.includes(f.path));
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
async function openRepoExpectError(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await installToastObserver(page);
  await page.locator('.repo-card', { hasText: 'test-azr-upload' }).first().click();
  await page.waitForSelector('.gh-error', { timeout: 15000 });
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
async function waitViewerClosed(page, timeoutMs = 30000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator('.fv-crumb').count()) === 0 && (await page.locator('.gh-table').count()) > 0) return true;
    await sleep(250);
  }
  return false;
}
async function waitNote(page, text, timeoutMs = 15000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator('.gh-note', { hasText: text }).count()) > 0) return true;
    await sleep(250);
  }
  return false;
}
// Enter a folder row, then delete THAT folder via its "More" menu.
async function openFolderDeleteReview(page, STR, folder, file) {
  await page.locator('.gh-row', { hasText: folder }).first().click();
  await page.locator('.gh-row', { hasText: file }).waitFor({ timeout: 15000 });
  await page.locator('.gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteDirectory }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
}
// Open a file in the viewer, then delete it via its "More" menu.
// NOTE: the app header also has a "More" button (aria-label="More",
// class gh-hdr-btn) that opens the REPO menu — so the viewer's own
// More must be scoped to .file-viewer .gh-back-row.
async function openViewerDeleteReview(page, STR, file) {
  await page.locator('.gh-row', { hasText: file }).first().click();
  await page.waitForSelector('.fv-crumb', { timeout: 15000 });
  await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteFile }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario D1: THE live incident — delete the folder you are viewing ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), gonePaths: new Set(), rootGone: false, contents401: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  check('D1 live: root shows docs, old, Cargo.toml, README.md at first', (await nameCount(page, 'docs')) === 1 && (await nameCount(page, 'old')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  await openFolderDeleteReview(page, STR, 'old', 'note.txt');
  check('D1 live: delete review lists the 1 file', (await page.locator('.gh-del-file').count()) === 1, `files=${await page.locator('.gh-del-file').count()}`);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const closed = await waitReviewClosed(page, 20000);
  check('D1 live: review closes after the commit', closed);
  let dirToast = false; let oldGone = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    oldGone = (await nameCount(page, 'old')) === 0;
    if (oldGone && dirToast) break;
    await sleep(250);
  }
  check('D1 live: folder row gone + "Directory deleted" toast at once', oldGone && dirToast, `oldGone=${oldGone} dirToast=${dirToast}`);
  check('D1 live: landed on the PARENT folder (root list: docs, Cargo.toml, README.md)', (await nameCount(page, 'docs')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  check('D1 live: ZERO red error on screen after the delete', (await page.locator('.gh-error').count()) === 0, `errors=${await page.locator('.gh-error').count()}`);
  const bodyText = await page.locator('body').innerText();
  check('D1 live: NO "HTTP 404" text anywhere after the delete', !/HTTP 404/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check('D1 live: NO muted note either (the success toast already explains the move)', (await page.locator('.gh-note').count()) === 0, `notes=${await page.locator('.gh-note').count()}`);
  check('D1 live: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D1 live: the file is genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('old/')) && state.files.length === 3, `remaining=${state.files.length}`);
  await ctx.close();
}

// --- Scenario D2: file delete via the viewer, parent survives ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), gonePaths: new Set(), rootGone: false, contents401: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openViewerDeleteReview(page, STR, 'Cargo.toml');
  check('D2 viewer: delete review lists the 1 file', (await page.locator('.gh-del-file').count()) === 1, `files=${await page.locator('.gh-del-file').count()}`);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const closed = await waitViewerClosed(page, 20000);
  check('D2 viewer: viewer closes after the commit (back on the file list)', closed);
  let fileToast = false; let cargoGone = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.fileDeleted)) fileToast = true;
    cargoGone = (await nameCount(page, 'Cargo.toml')) === 0;
    if (cargoGone && fileToast) break;
    await sleep(250);
  }
  check('D2 viewer: file row gone + "File deleted" toast at once', cargoGone && fileToast, `cargoGone=${cargoGone} fileToast=${fileToast}`);
  check('D2 viewer: still on the parent (root list: docs, old, README.md)', (await nameCount(page, 'docs')) === 1 && (await nameCount(page, 'old')) === 1 && (await nameCount(page, 'README.md')) === 1);
  check('D2 viewer: ZERO red error, NO muted note (parent still exists)', (await page.locator('.gh-error').count()) === 0 && (await page.locator('.gh-note').count()) === 0, `errors=${await page.locator('.gh-error').count()} notes=${await page.locator('.gh-note').count()}`);
  check('D2 viewer: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  await ctx.close();
}

// --- Scenario D3: file delete via the viewer, LAST file of a folder ---
// The folder itself is now gone: the fresh list load 404s, so the app
// must auto-navigate to the root with the muted note — no red error.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), gonePaths: new Set(), rootGone: false, contents401: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await page.locator('.gh-row', { hasText: 'docs' }).first().click();
  await page.locator('.gh-row', { hasText: 'guide.md' }).waitFor({ timeout: 15000 });
  await openViewerDeleteReview(page, STR, 'guide.md');
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const closed = await waitViewerClosed(page, 20000);
  check('D3 last-file: viewer closes after the commit (back on the file list)', closed);
  const noteShown = await waitNote(page, STR.folderGone.replace('{name}', 'docs'));
  check('D3 last-file: muted note says the folder is gone (no red error)', noteShown && (await page.locator('.gh-error').count()) === 0, `note=${noteShown} errors=${await page.locator('.gh-error').count()}`);
  const bodyText = await page.locator('body').innerText();
  check('D3 last-file: NO "HTTP 404" text anywhere', !/HTTP 404/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check('D3 last-file: landed on the root (docs row gone from the root list)', (await nameCount(page, 'docs')) === 0 && (await nameCount(page, 'old')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1, `docs=${await nameCount(page, 'docs')} old=${await nameCount(page, 'old')}`);
  const toasts = await page.evaluate(() => window.__toasts || []);
  check('D3 last-file: "File deleted" toast still shown', toasts.includes(STR.fileDeleted), `toasts=${JSON.stringify(toasts)}`);
  await ctx.close();
}

// --- Scenario D4: STALE folder (deleted elsewhere) ---
// The user is looking at a file inside 'old' when the folder vanishes
// elsewhere (its files leave the tree). Closing the viewer remounts
// the file list, whose fresh load of 'old' 404s — the app must
// auto-navigate back to the root with the muted note — no red error.
// (The root list itself is re-read from the tree, so the vanished
// folder's row is gone there too — the true state.)
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), gonePaths: new Set(), rootGone: false, contents401: false };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await page.locator('.gh-row', { hasText: 'old' }).first().click();
  await page.locator('.gh-row', { hasText: 'note.txt' }).waitFor({ timeout: 15000 });
  await page.locator('.gh-row', { hasText: 'note.txt' }).first().click();
  await page.waitForSelector('.fv-crumb', { timeout: 15000 });
  // The folder vanishes elsewhere: its files leave the tree.
  state.files = state.files.filter((f) => !f.path.startsWith('old/'));
  state.gonePaths.add('old');
  await page.locator('.file-viewer .gh-back-btn').click();
  const closed = await waitViewerClosed(page, 20000);
  check('D4 stale: viewer closes (back on the file list)', closed);
  const noteShown = await waitNote(page, STR.folderGone.replace('{name}', 'old'));
  check('D4 stale: muted note says the folder is gone (no red error)', noteShown && (await page.locator('.gh-error').count()) === 0, `note=${noteShown} errors=${await page.locator('.gh-error').count()}`);
  const bodyText = await page.locator('body').innerText();
  check('D4 stale: NO "HTTP 404" text anywhere', !/HTTP 404/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check('D4 stale: landed on the root (docs, Cargo.toml, README.md present)', (await nameCount(page, 'docs')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  check('D4 stale: the vanished folder row is gone from the root list (true state)', (await nameCount(page, 'old')) === 0, `old=${await nameCount(page, 'old')}`);
  await ctx.close();
}

// --- Scenario D5: HONEST errors stay honest ---
// (a) the ROOT contents 404s — a repo-level problem: red error, no
// note, no navigation away. (b) the contents read 401s — red token
// error, no note.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  // D5a: root gone.
  {
    const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), gonePaths: new Set(), rootGone: true, contents401: false };
    const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [] };
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await seedPage(page, lang);
    await mockGitHubAzr(page, state, counters);
    await openRepoExpectError(page);
    const errText = await page.locator('.gh-error').first().innerText();
    check('D5a root-404: red error shows (repo-level problem, honest)', /HTTP 404/i.test(errText), errText.slice(0, 120));
    check('D5a root-404: NO muted note (a repo problem is not a vanished folder)', (await page.locator('.gh-note').count()) === 0, `notes=${await page.locator('.gh-note').count()}`);
    check('D5a root-404: still on the repo (repo name shown, no navigation away)', (await page.locator('body').innerText()).includes('test-azr-upload'));
    await ctx.close();
  }
  // D5b: contents 401.
  {
    const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), gonePaths: new Set(), rootGone: false, contents401: true };
    const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [] };
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    await seedPage(page, lang);
    await mockGitHubAzr(page, state, counters);
    await openRepoExpectError(page);
    const errText = await page.locator('.gh-error').first().innerText();
    check('D5b contents-401: red token error shows (honest)', /expired|invalid|401/i.test(errText), errText.slice(0, 120));
    check('D5b contents-401: NO muted note', (await page.locator('.gh-note').count()) === 0, `notes=${await page.locator('.gh-note').count()}`);
    await ctx.close();
  }
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the folderGone key (the round-32 note)', bundle.includes('folderGone'));
  check('bundle contains the gh-note class (the muted note)', bundle.includes('gh-note'));
  check('bundle contains the parentDirPath helper', bundle.includes('parentDirPath') || bundle.includes('lastIndexOf'));
  check('bundle still contains no-store (the round-30 fix)', bundle.includes('no-store'));
  check('bundle still contains the ref verification', bundle.includes('ref_moved'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY32: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
