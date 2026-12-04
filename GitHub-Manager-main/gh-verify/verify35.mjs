// Round 35 headless verification — run: node verify35.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the round-35
// sync-reliability fixes (approved by the user 2026-12-03, "ابداي
// جولة 35", scope = sync fix only, webhook = round 37):
//  (V1) External edit while the repo is open → the list updates BY
//      ITSELF (no manual Refresh): the pill shows the new-update
//      state, then recovers to synced; the forced check fetches
//      exactly once (no runaway polling). This is the round-34 live
//      test-4 failure, fixed by deleting the filesTick →
//      notifyLocalWrite link.
//  (V2) External edit while EDITING → the "newer version available"
//      notice appears and the textarea is NOT replaced. (Round-34
//      live test-5 failure.)
//  (V3) Repo A→B during a slow sync request → no A state leaks into
//      B (same shape as verify34 S5, re-run against the v35 engine).
//  (V4) Offline → online → cache first, then update: while the
//      contents reads fail the saved list stays visible with the
//      offline note; once the network recovers the list updates by
//      itself. Driven via the mock failing contents GETs with 500s
//      (the brief's sanctioned fallback — context.setOffline does
//      not fail Playwright-routed requests deterministically).
//  (V5) Deleted branch → branch-missing: the pill shows
//      t.syncBranchMissing (never the offline text, never a generic
//      sync error), the ref interval stops, and tapping the pill
//      opens the branch picker.
//  (V6) Ask-before-attempt (the round-34 test-3 caveat): a stale row
//      shows the conflict block on Confirm with ZERO publish
//      attempts — no commits, ref moves, tree posts or blob posts —
//      and "Use GitHub's version" empties the queue, still zero
//      writes.
//  (V7) Last-sync display: after the engine adopts the head, the
//      pill area shows the last-check / last-sync line.
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3011 (verify34 uses 3010).
// NOTE: the bundle check "no suppressNextChange" only passes once
// the v35 SyncEngine (other worker) lands — the old engine still
// carries that flag. Everything else is App-side (this round).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3011';
const PROJ = projectDir();
const FIXTURE_DIR = `${PROJ}/../verify33-fixtures`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d, extraHeaders = {}) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d), headers: extraHeaders });
const jsonErr = (s, msg = 'Not Found') => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: msg }) });
const NOW = Date.now();
const b64 = (s) => Buffer.from(s).toString('base64');
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
// Real git blob SHA (sha1('blob <len>\0<content>')) — the app computes
// the local SHA and compares it with the tree's, so the mock must serve
// TRUE shas for the stale check to see a genuinely-seen old version.
const gitSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
const SHA_AAA = gitSha('AAA\n');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3011' }, stdio: 'ignore' });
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

// --- Mock GitHub: one state object per repo ---------------------------
function repoState(files) {
  return {
    head: 'head-1',
    files: files.map((f) => ({ path: f.path, text: f.text })),
    blobs: {}, blobSeq: 0, treeSeq: 0, commitSeq: 0,
    contentsDelayMs: 0, readmeDelayMs: 0,
    failBlobWith: null, // substring that makes a blob POST answer 500
    branchTreeShas: null, // { path: sha } for GET /git/trees/main
    headTreeShas: null, // { path: sha } for GET /git/trees/<headSha>
    refDelayMs: 0, // round 34 (2): slow ref GET (race scenario)
    refFail: null, // round 34 (3): { resetInSec, once } -> one 403 Remaining 0
    failContentsOnce: false, // round 34 (4): the next ROOT contents GET 500s
    truncateRecursive: false, // round 34 (5): recursive tree GETs truncate
    truncateSubtree: false, // round 34 (5): the subdirectory tree truncates
    hasSubdir: false, // round 34 (5): root has a 'sub' subdirectory
    refFail404: false, // round 35 (V5): every ref GET answers 404 (branch gone)
    failContents: false, // round 35 (V4): every contents GET answers 500 (offline)
  };
}
const etagFor = (st) => `"e-${st.head}"`;
function treeEntries(st, shas) {
  return st.files.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: (shas && shas[f.path]) || gitSha(f.text), size: f.text.length }));
}
function rootEntries(st) {
  const roots = new Map();
  for (const f of st.files) {
    const [top, ...rest] = f.path.split('/');
    if (rest.length === 0) roots.set(top, { name: top, path: top, type: 'file', size: f.text.length, sha: gitSha(f.text) });
    else if (!roots.has(top)) roots.set(top, { name: top, path: top, type: 'dir', size: 0, sha: 'subtree-sha' });
  }
  return [...roots.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
function dirEntries(st, dir) {
  return st.files.filter((f) => f.path.startsWith(dir + '/') && !f.path.slice(dir.length + 1).includes('/'))
    .map((f) => ({ name: f.path.slice(dir.length + 1), path: f.path, type: 'file', size: f.text.length, sha: gitSha(f.text) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
// Apply the last tree POST's entries to the repo state (merge onto the
// base tree, like the real API: only changed entries are listed).
function applyTree(st, body) {
  for (const e of body.tree || []) {
    if (e.sha === null) { st.files = st.files.filter((f) => f.path !== e.path); continue; }
    let text = null;
    if (typeof e.content === 'string') text = e.content;
    else if (e.sha && st.blobs[e.sha] != null) text = Buffer.from(st.blobs[e.sha], 'base64').toString('utf8');
    if (text == null) continue;
    const i = st.files.findIndex((f) => f.path === e.path);
    if (i >= 0) st.files[i].text = text; else st.files.push({ path: e.path, text });
  }
}
function mockGitHub(page, repos, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    const mRepo = p.match(/^\/repos\/([^/]+\/[^/]+)/);
    const full = mRepo ? mRepo[1] : null;
    const st = full ? repos[full] : null;
    const c = full ? (counters[full] ||= { refGets: 0, ref304: 0, conditionalGets: 0, treeGets: 0, contentsGets: 0, blobPosts: 0, treePosts: 0, commitPosts: 0, patchAttempts: 0, commitsLatest: 0, commitsRow: 0, contentsPuts: 0, treeBodies: [] }) : null;
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(Object.keys(repos).map((f, i) => mk(i + 1, f.split('/')[1], null, 0, 57))));
    if (st && p === `/repos/${full}` && m === 'GET') return route.fulfill(jsonOk(mk(1, full.split('/')[1], null, 0, 57)));
    if (st && p === `/repos/${full}/branches` && m === 'GET') return route.fulfill(jsonOk([{ name: 'main' }]));
    if (st && p === `/repos/${full}/tags` && m === 'GET') return route.fulfill(jsonOk([]));
    if (st && p === `/repos/${full}/git/ref/heads/main` && m === 'GET') {
      c.refGets += 1;
      if (st.refDelayMs > 0) await sleep(st.refDelayMs);
      if (st.refFail?.once) {
        st.refFail.once = false;
        const resetAt = Math.floor(Date.now() / 1000) + st.refFail.resetInSec;
        return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetAt), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' } });
      }
      // Round 35 (V5): the branch is gone — the ref itself 404s.
      if (st.refFail404) return route.fulfill(jsonErr(404, 'Not Found'));
      const inm = route.request().headers()['if-none-match'];
      if (inm) c.conditionalGets += 1;
      if (inm && inm === etagFor(st)) { c.ref304 += 1; return route.fulfill({ status: 304, headers: { ETag: etagFor(st), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' } }); }
      return route.fulfill(jsonOk({ object: { sha: st.head } }, { ETag: etagFor(st), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' }));
    }
    if (st && p.startsWith(`/repos/${full}/git/commits/`)) return route.fulfill(jsonOk({ tree: { sha: 'tree-' + st.head } }));
    if (st && p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      c.treeGets += 1;
      const seg = decodeURIComponent(p.split('/git/trees/')[1]);
      if (seg === 'subtree-sha') {
        const sub = [{ path: 'nested.txt', type: 'blob', mode: '100644', sha: gitSha('nested\n'), size: 7 }];
        return route.fulfill(jsonOk({ tree: sub, truncated: !!st.truncateSubtree }));
      }
      if (st.truncateRecursive) return route.fulfill(jsonOk({ tree: treeEntries(st, st.branchTreeShas), truncated: true }));
      if (seg === 'main' || seg === '') return route.fulfill(jsonOk({ tree: treeEntries(st, st.branchTreeShas), truncated: false }));
      if (seg === st.head) return route.fulfill(jsonOk({ tree: treeEntries(st, st.headTreeShas), truncated: false }));
      return route.fulfill(jsonErr(404));
    }
    if (st && p.includes('/git/trees/') && !u.searchParams.get('recursive')) {
      // Non-recursive root read (getCompleteTree): top-level blobs +
      // the subdirectory entries, no recursion.
      const top = [];
      for (const f of st.files) {
        if (!f.path.includes('/')) top.push({ path: f.path, type: 'blob', mode: '100644', sha: gitSha(f.text), size: f.text.length });
      }
      if (st.hasSubdir) top.push({ path: 'sub', type: 'tree', mode: '040000', sha: 'subtree-sha' });
      return route.fulfill(jsonOk({ tree: top, truncated: false }));
    }
    if (st && p.includes('/commits') && m === 'GET') {
      if (u.searchParams.get('path')) { c.commitsRow += 1; return route.fulfill(jsonOk(commitAt(3, 'Update file'))); }
      c.commitsLatest += 1;
      return route.fulfill(jsonOk(commitAt(0, 'Add files via upload'), { Link: '<https://api.github.com/repos/x/commits?per_page=1&page=2>; rel="next", <https://api.github.com/repos/x/commits?per_page=1&page=7>; rel="last"' }));
    }
    if (st && p.startsWith(`/repos/${full}/contents`) && m === 'GET') {
      c.contentsGets += 1;
      // Round 35 (V4): the network is cut — every contents read 500s.
      if (st.failContents) return route.fulfill(jsonErr(500, 'Server Error'));
      const target = decodeURIComponent(p.replace(`/repos/${full}/contents`, '').replace(/^\//, ''));
      const delay = target.toLowerCase() === 'readme.md' ? st.readmeDelayMs : st.contentsDelayMs;
      if (delay > 0) await sleep(delay);
      if (!target && st.failContentsOnce) { st.failContentsOnce = false; return route.fulfill(jsonErr(500, 'Server Error')); }
      if (!target) return route.fulfill(jsonOk(rootEntries(st)));
      const entries = dirEntries(st, target);
      if (entries.length) return route.fulfill(jsonOk(entries));
      const f = st.files.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.path.split('/').pop(), path: f.path, type: 'file', size: f.text.length, sha: gitSha(f.text), content: b64(f.text), encoding: 'base64' }));
    }
    if (st && p.endsWith('/git/blobs') && m === 'POST') {
      c.blobPosts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      if (st.failBlobWith && Buffer.from(body.content || '', 'base64').toString('utf8').includes(st.failBlobWith)) {
        return route.fulfill(jsonErr(500, 'Internal Server Error'));
      }
      const sha = `blob-${++st.blobSeq}`;
      st.blobs[sha] = body.content || '';
      return route.fulfill(jsonOk({ sha }));
    }
    if (st && p.endsWith('/git/trees') && m === 'POST') {
      c.treePosts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      c.treeBodies.push(body);
      return route.fulfill(jsonOk({ sha: `treesha-${++st.treeSeq}` }));
    }
    if (st && p.endsWith('/git/commits') && m === 'POST') {
      c.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${++st.commitSeq}` }));
    }
    if (st && p.includes('/git/refs/heads/') && m === 'PATCH') {
      c.patchAttempts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      applyTree(st, c.treeBodies[c.treeBodies.length - 1] || { tree: [] });
      st.head = body.sha || `head-${c.patchAttempts + 1}`;
      return route.fulfill(jsonOk({ object: { sha: st.head } }));
    }
    if (st && p.endsWith('/git/refs') && m === 'POST') return route.fulfill(jsonOk({ object: { sha: 'commitsha' } }));
    if (st && p.startsWith(`/repos/${full}/contents/`) && m === 'PUT') {
      c.contentsPuts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      const target = decodeURIComponent(p.replace(`/repos/${full}/contents/`, ''));
      const text = Buffer.from(body.content || '', 'base64').toString('utf8');
      const i = st.files.findIndex((f) => f.path === target);
      if (i >= 0) st.files[i].text = text; else st.files.push({ path: target, text });
      return route.fulfill(jsonOk({ commit: { sha: 'seedcommit' } }));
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
async function openRepo(page, name) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await installToastObserver(page);
  await page.locator('.repo-card', { hasText: name }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
}
async function goTab(page, STR, tab) {
  await page.locator('nav.tabbar button', { hasText: tab === 'home' ? STR.home : tab === 'files' ? STR.files : tab === 'upload' ? STR.upload : STR.account }).first().click();
  await sleep(500);
}
const nameCount = (page, name) => page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).count();
async function stageFiles(page, STR, files) {
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    // A timeout here turns a stuck file picker into a loud failure
    // with the page state attached, instead of a silent infinite hang.
    page.waitForEvent('filechooser', { timeout: 20000 }).catch(async (e) => { console.log('stageFiles: filechooser timed out — sheet buttons:', await page.locator('.menu-list button').allInnerTexts().catch(() => [])); throw e; }),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  await chooser.setFiles(files);
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(600);
  let enabled = false;
  for (let i = 0; i < 20; i++) {
    enabled = await page.getByRole('button', { name: STR.confirmPublish }).isEnabled().catch(() => false);
    if (enabled) break;
    await sleep(250);
  }
  return enabled;
}
async function waitJobStatus(page, cls, timeoutMs = 30000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator(`.job-status.${cls}`).count()) > 0) return true;
    await sleep(250);
  }
  return false;
}
async function waitText(page, text, timeoutMs = 15000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator('body').innerText()).includes(text)) return true;
    await sleep(250);
  }
  return false;
}
async function pillText(page) {
  return (await page.locator('.gh-sync-pill').count()) > 0 ? await page.locator('.gh-sync-pill').innerText() : '';
}
async function pillWrapText(page) {
  return (await page.locator('.gh-sync-wrap').count()) > 0 ? await page.locator('.gh-sync-wrap').innerText() : '';
}
async function waitPill(page, text, timeoutMs = 15000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await pillText(page)).includes(text)) return true;
    await sleep(250);
  }
  return false;
}
async function waitForFile(page, name, timeoutMs = 15000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await nameCount(page, name)) === 1) return true;
    await sleep(250);
  }
  return false;
}
async function readSyncMeta(page, repo, branch) {
  // Round 35.3.1: cache keys are owner-scoped — the stored key is
  // `meta:u<ownerId>:<repo>@<branch>` (mock user id is 1).
  return page.evaluate(({ repo, branch }) => new Promise((resolve, reject) => {
    const req = indexedDB.open('ghm-sync');
    req.onsuccess = () => {
      const tx = req.result.transaction('meta', 'readonly');
      const get = tx.objectStore('meta').get(`meta:u1:${repo}@${branch}`);
      get.onsuccess = () => resolve(get.result?.value || null);
      get.onerror = () => reject(get.error);
    };
    req.onerror = () => reject(req.error);
  }), { repo, branch });
}

const browser = await chromium.launch(chromiumLaunchOptions());
const STR = (await import('../github-manager/src/i18n.js')).STR.en;

// --- Scenario V1: external edit while the repo is open → the list updates by itself ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  check('V1 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  // Hold the 'changed' pill observable: the list reload takes ~800ms,
  // so the polling loop below gets several chances to see it.
  repos['tester/test-azr-upload'].contentsDelayMs = 800;
  const refBefore = counters['tester/test-azr-upload'].refGets;
  repos['tester/test-azr-upload'].files.push({ path: 'external.txt', text: 'from elsewhere\n' });
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  let sawNewUpdate = false;
  let appeared = false;
  for (let i = 0; i < 60; i++) {
    if ((await pillText(page)).includes(STR.syncNewUpdate)) sawNewUpdate = true;
    if ((await nameCount(page, 'external.txt')) === 1) { appeared = true; break; }
    await sleep(250);
  }
  check('V1 external edit: the new file appears in the list by itself (no manual Refresh)', appeared);
  check('V1 external edit: the pill showed the new-update state on the way', sawNewUpdate, `pill=${await pillText(page)}`);
  check('V1 external edit: the pill recovers to synced once the reload is confirmed', await waitPill(page, STR.syncUpdated, 15000));
  check('V1 external edit: the forced check fetched exactly once (no runaway polling)', counters['tester/test-azr-upload'].refGets === refBefore + 1, `refGets=${counters['tester/test-azr-upload'].refGets} before=${refBefore}`);
  await ctx.close();
}

// --- Scenario V2: external edit while editing → notice appears, text NOT replaced ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  check('V2 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  await page.locator('.gh-entry-name', { hasText: /^a\.txt$/ }).click();
  await page.waitForSelector('.file-viewer', { timeout: 15000 });
  await waitText(page, 'hello v1', 15000);
  await page.getByLabel(STR.editFile).click();
  await sleep(300);
  await page.getByRole('button', { name: STR.editInPlace }).click();
  await page.waitForSelector('.mono-area', { timeout: 15000 });
  await page.locator('.mono-area').fill('MY EDITED TEXT\n');
  repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text = 'remote v2\n';
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check('V2 editing guard: the newer-version notice appears while editing', await waitText(page, STR.newerVersionAvailable, 15000));
  const kept = await page.locator('.mono-area').inputValue();
  check('V2 editing guard: the textarea still holds the user\'s edited text (not the remote version)', kept === 'MY EDITED TEXT\n', `textarea=${JSON.stringify(kept)}`);
  const noticeText = await page.locator('body').innerText();
  check('V2 editing guard: Keep editing / Reload file choices are offered', noticeText.includes(STR.keepEditing) && noticeText.includes(STR.reloadFile));
  await ctx.close();
}

// --- Scenario V3: SyncEngine race — mid-flight switch (verify34 S5 shape, v35 engine) ---
{
  const repos = {
    'tester/repo-a': repoState([{ path: 'a.txt', text: 'A1\n' }, { path: 'README.md', text: '# repo-a\n' }]),
    'tester/repo-b': repoState([{ path: 'b.txt', text: 'B1\n' }, { path: 'README.md', text: '# repo-b\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'repo-a');
  await sleep(2000); // let the engine adopt A's head (head-1)
  // A's ref GET goes slow AND A's head moves — the in-flight check
  // would fire an event for A if the race were unguarded.
  repos['tester/repo-a'].refDelayMs = 2000;
  repos['tester/repo-a'].files.push({ path: 'a-external.txt', text: 'from elsewhere\n' });
  repos['tester/repo-a'].head = 'head-A2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  // Switch to B while A's check is still in flight.
  await goTab(page, STR, 'home');
  await page.locator('.repo-card', { hasText: 'repo-b' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(3000); // A's in-flight check finishes (and must bail) + B adopts
  check('V3 race: B\'s list is correct (b.txt in, no A files)', (await nameCount(page, 'b.txt')) === 1 && (await nameCount(page, 'a.txt')) === 0 && (await nameCount(page, 'a-external.txt')) === 0);
  const pill = await pillText(page);
  check('V3 race: B\'s pill ends synced (no A contamination)', pill.includes(STR.syncUpdated), pill);
  const metaA = await readSyncMeta(page, 'tester/repo-a', 'main');
  check('V3 race: A\'s saved HEAD is still the adopted one (head-1, NOT head-A2)', metaA?.lastHeadSha === 'head-1', `meta=${JSON.stringify(metaA)}`);
  const metaB = await readSyncMeta(page, 'tester/repo-b', 'main');
  check('V3 race: B\'s saved HEAD is its own adopted head', metaB?.lastHeadSha === 'head-1', `meta=${JSON.stringify(metaB)}`);
  await ctx.close();
}

// --- Scenario V4: offline → online → cache first, then update ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  check('V4 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  // Cut the network (mock contents GETs 500) and reload the list via
  // the Files tab: the saved list must stay visible with the offline
  // note, never a red error or an empty screen.
  repos['tester/test-azr-upload'].failContents = true;
  await goTab(page, STR, 'files');
  const offlineShown = await waitText(page, STR.offlineSaved, 15000);
  check('V4 offline: the saved list stays visible with the offline note while contents fail', offlineShown && (await nameCount(page, 'a.txt')) === 1 && (await nameCount(page, 'README.md')) === 1);
  // Recover: the network is back AND a file changed elsewhere. The
  // list must update by itself — no manual Refresh.
  repos['tester/test-azr-upload'].failContents = false;
  repos['tester/test-azr-upload'].files.push({ path: 'back-online.txt', text: 'back\n' });
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check('V4 offline→online: the list updates by itself once the network recovers', await waitForFile(page, 'back-online.txt', 15000));
  check('V4 offline→online: the pill recovers to synced', await waitPill(page, STR.syncUpdated, 15000));
  const bodyAfter = await page.locator('body').innerText();
  check('V4 offline→online: the offline note is gone after recovery', !bodyAfter.includes(STR.offlineSaved));
  await ctx.close();
}

// --- Scenario V5: deleted branch → branch-missing ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  check('V5 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  const refBefore = counters['tester/test-azr-upload'].refGets;
  // The branch is deleted on GitHub: the ref GET now 404s.
  repos['tester/test-azr-upload'].refFail404 = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const missingShown = await waitPill(page, STR.syncBranchMissing, 15000);
  const pill = await pillText(page);
  check('V5 deleted branch: the pill shows branch-missing (never the offline text, never a generic sync error)', missingShown && !pill.includes(STR.syncOffline) && !pill.includes(STR.syncError), pill);
  check('V5 deleted branch: the forced check fetched (the 404 was observed)', counters['tester/test-azr-upload'].refGets > refBefore, `refGets=${counters['tester/test-azr-upload'].refGets} before=${refBefore}`);
  // The interval must stop: no runaway ref GETs after the 404.
  const refAtMissing = counters['tester/test-azr-upload'].refGets;
  await sleep(3000);
  check('V5 deleted branch: the interval stops — at most 1–2 ref GETs in 3s after the 404', counters['tester/test-azr-upload'].refGets - refAtMissing <= 2, `refGets=${counters['tester/test-azr-upload'].refGets} atMissing=${refAtMissing}`);
  // Tapping the pill opens the branch picker.
  await page.locator('.gh-sync-pill').click();
  check('V5 deleted branch: tapping the pill opens the branch picker', await waitText(page, STR.branches, 15000) && (await page.locator('.pick-list').count()) >= 1);
  await ctx.close();
}

// --- Scenario V6: ask-before-attempt (the round-34 test-3 caveat) ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'remote v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  // Opening the repo records the OLD version (sha of 'remote v1\n')
  // in the seen-set (the mock's contents listing carries true SHAs).
  // THEN the file moves on elsewhere — exactly the live sequence.
  repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text = 'remote v2\n';
  repos['tester/test-azr-upload'].head = 'head-2';
  const staged = await stageFiles(page, STR, [FIXTURE_DIR + '/stale-a/a.txt']);
  check('V6 ask-before-attempt: the old copy stages (confirm enabled — the conflict is asked, not auto-published)', staged);
  const reviewText = (await page.locator('.uc-list').count()) > 0 ? await page.locator('.uc-list').innerText() : '';
  check('V6 ask-before-attempt: the row carries the early-warning stale hint', reviewText.includes('a.txt') && reviewText.includes(STR.conflictStale), reviewText.replace(/\n/g, ' | '));
  check('V6 ask-before-attempt: the row still classifies as an update (not identical, not new)', (await page.locator('.uc-status.st-update').count()) === 1);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const conflictShown = await waitText(page, STR.conflictTitle, 15000);
  check('V6 ask-before-attempt: the conflict block appears on Confirm', conflictShown && (await page.locator('.uc-conflict').count()) >= 1);
  const c = counters['tester/test-azr-upload'];
  check('V6 ask-before-attempt: ZERO publish attempts when the conflict appears (no commits, ref moves, trees or blobs)', c.commitPosts === 0 && c.patchAttempts === 0 && c.treePosts === 0 && c.blobPosts === 0, `commits=${c.commitPosts} patches=${c.patchAttempts} trees=${c.treePosts} blobs=${c.blobPosts}`);
  const conflictText = (await page.locator('.uc-conflict').count()) > 0 ? await page.locator('.uc-conflict').innerText() : '';
  check('V6 ask-before-attempt: the conflict names a.txt + the stale reason', conflictText.includes('a.txt') && conflictText.includes(STR.conflictStale), conflictText.replace(/\n/g, ' | '));
  check('V6 ask-before-attempt: the remote file is untouched (still the v2 edit)', repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text === 'remote v2\n');
  // "Use GitHub's version": the conflicting file leaves the queue.
  await page.getByRole('button', { name: STR.useRemote }).click();
  await sleep(500);
  check('V6 ask-before-attempt: "Use GitHub\'s version" drops the file (conflict gone, queue empty)', (await page.locator('.uc-conflict').count()) === 0 && (await page.locator('body').innerText()).includes(STR.noUploadsYet));
  check('V6 ask-before-attempt: still ZERO writes after taking the remote version', c.commitPosts === 0 && c.patchAttempts === 0 && c.treePosts === 0 && c.blobPosts === 0, `commits=${c.commitPosts} patches=${c.patchAttempts} trees=${c.treePosts} blobs=${c.blobPosts}`);
  await ctx.close();
}

// --- Scenario V7: last-sync display under the pill ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  check('V7 last-sync: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  const wrap = await pillWrapText(page);
  check('V7 last-sync: the pill area shows the last-check / last-sync line with times', wrap.includes(STR.syncLastCheck) && wrap.includes(STR.syncLastSync) && /\d{1,2}:\d{2}(:\d{2})?/.test(wrap), wrap.replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the round-35 pieces (branch-missing + expectedHeadSha + syncBranchMissing + syncLastCheck)', bundle.includes('branch-missing') && bundle.includes('expectedHeadSha') && bundle.includes('syncBranchMissing') && bundle.includes('syncLastCheck'));
  check('bundle contains notifyLocalWrite and no-store', bundle.includes('notifyLocalWrite') && bundle.includes('no-store'));
  check('bundle does NOT contain the deleted suppressor (suppressNextChange)', !bundle.includes('suppressNextChange'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY35: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
