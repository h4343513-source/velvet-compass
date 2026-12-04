// Round 34 headless verification — run: node verify34.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the V33.1
// safety fixes (approved by the user 2026-12-03, "إيه، ابداي الجولة
// 34 بالنطاق الكامل"):
//  (S1) STALE-STAGED-FILE CONFLICT — the exact live test-3 failure
//      (2026-12-03 00:07–00:16 CET): the remote moves on AFTER the
//      user downloaded the file, the user re-stages their OLD copy.
//      Classify flags the row (conflictStale hint); Confirm shows
//      the conflict block (kind 'stale', same Use GitHub's version /
//      Overwrite anyway UI); ZERO commits before approval; "Use
//      GitHub's version" drops it; re-stage + "Overwrite anyway"
//      publishes (after approval only).
//  (S2) Normal update — a genuinely new local edit over an unchanged
//      remote publishes with NO stale hint and NO conflict.
//  (S3) Duplicate staging — staging the same name twice (different
//      bytes) leaves ONE row, newest wins; publish lands the newest.
//  (S4) "Upload files" button — tapping it in the + sheet opens the
//      file picker directly (filechooser event) and the hidden input
//      exists.
//  (S5) SyncEngine race — a slow ref GET for repo A in flight while
//      the user switches to repo B: no event/meta for A (A's saved
//      HEAD stays the old one), B's list is correct.
//  (S6) Rate-limit pause — a 403 Remaining 0 pauses the engine: the
//      pill shows rate-limited, an explicit trigger during the pause
//      fetches NOTHING, exactly ONE re-check fires after Reset, and
//      the pill recovers to synced.
//  (S7) Observed vs applied HEAD — an external change whose list
//      reload FAILS once (500) leaves the pill on "New update"; the
//      next check re-fires the change (never silent on 304), the file
//      appears, the pill goes synced.
//  (S8) Truncated tree — (a) a truncated recursive tree is PROVEN
//      via getCompleteTree (subdirectory walk) and the publish works;
//      (b) an unprovable tree (sub-tree truncated too) fails plainly
//      in the Upload Centre (gh-error + Confirm disabled, 0 writes).
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3010 (verify33 uses 3009).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3010';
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

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3010' }, stdio: 'ignore' });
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

// --- Scenario S1: stale-staged-file conflict (the live test-3 failure) ---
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
  check('S1 stale: the old copy stages (confirm enabled — the conflict blocks at publish, not at stage)', staged);
  const reviewText = (await page.locator('.uc-list').count()) > 0 ? await page.locator('.uc-list').innerText() : '';
  check('S1 stale: the row carries the early-warning stale hint', reviewText.includes('a.txt') && reviewText.includes(STR.conflictStale), reviewText.replace(/\n/g, ' | '));
  check('S1 stale: the row still classifies as an update (not identical, not new)', (await page.locator('.uc-status.st-update').count()) === 1);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const conflictShown = await waitText(page, STR.conflictTitle, 15000);
  check('S1 stale: the conflict block appears (kind stale, not a silent overwrite)', conflictShown && (await page.locator('.uc-conflict').count()) >= 1);
  const conflictText = (await page.locator('.uc-conflict').count()) > 0 ? await page.locator('.uc-conflict').innerText() : '';
  check('S1 stale: the conflict names a.txt + the stale reason', conflictText.includes('a.txt') && conflictText.includes(STR.conflictStale), conflictText.replace(/\n/g, ' | '));
  check('S1 stale: ZERO commits and ZERO ref moves (nothing published)', counters['tester/test-azr-upload'].commitPosts === 0 && counters['tester/test-azr-upload'].patchAttempts === 0, `commits=${counters['tester/test-azr-upload'].commitPosts} patches=${counters['tester/test-azr-upload'].patchAttempts}`);
  check('S1 stale: the remote file is untouched (still the v2 edit)', repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text === 'remote v2\n');
  // "Use GitHub's version": the conflicting file leaves the queue.
  await page.getByRole('button', { name: STR.useRemote }).click();
  await sleep(500);
  check('S1 stale: "Use GitHub\'s version" drops the file (conflict gone, queue empty)', (await page.locator('.uc-conflict').count()) === 0 && (await page.locator('body').innerText()).includes(STR.noUploadsYet));
  // Stage it again, conflict again, then overwrite after approval.
  const staged2 = await stageFiles(page, STR, [FIXTURE_DIR + '/stale-a/a.txt']);
  check('S1 stale: re-staging the old copy classifies as an update again', staged2);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  check('S1 stale: the conflict block appears a second time', await waitText(page, STR.conflictTitle, 15000));
  await page.getByRole('button', { name: STR.overwriteAnyway }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('S1 stale: "Overwrite anyway" publishes (job Done)', done);
  check('S1 stale: the overwrite really landed (1 commit + 1 PATCH, old content on GitHub only after approval)', counters['tester/test-azr-upload'].commitPosts === 1 && counters['tester/test-azr-upload'].patchAttempts === 1 && repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text === 'remote v1\n', `commits=${counters['tester/test-azr-upload'].commitPosts} text=${repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt')?.text}`);
  await ctx.close();
}

// --- Scenario S2: a normal update never trips the stale check ----------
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
  const staged = await stageFiles(page, STR, [FIXTURE_DIR + '/a.txt']);
  check('S2 normal: a genuinely new local edit stages (confirm enabled)', staged);
  const reviewText = (await page.locator('.uc-list').count()) > 0 ? await page.locator('.uc-list').innerText() : '';
  check('S2 normal: NO stale hint anywhere in the review (no false positive)', !reviewText.includes(STR.conflictStale), reviewText.replace(/\n/g, ' | '));
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('S2 normal: publishes straight through (no conflict block)', done && (await page.locator('.uc-conflict').count()) === 0);
  check('S2 normal: the new content landed (1 commit + 1 PATCH)', counters['tester/test-azr-upload'].commitPosts === 1 && counters['tester/test-azr-upload'].patchAttempts === 1 && repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text === 'mine v2\n', `text=${repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt')?.text}`);
  await ctx.close();
}

// --- Scenario S3: duplicate staging — one row, newest wins --------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'same.txt', text: 'AAA\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const staged1 = await stageFiles(page, STR, [FIXTURE_DIR + '/same-aaa/same.txt']);
  check('S3 dedupe: the identical file stages (confirm disabled — nothing to upload)', staged1 === false && (await page.locator('.uc-status.st-identical').count()) === 1, `confirmEnabled=${staged1}`);
  // Stage the SAME name with DIFFERENT bytes: the queue must REPLACE
  // the old entry, never append a second row for one path.
  const staged2 = await stageFiles(page, STR, [FIXTURE_DIR + '/same-bbb/same.txt']);
  check('S3 dedupe: the swapped file stages and enables publish', staged2);
  const rows = await page.locator('.uc-list .uc-row', { hasText: 'same.txt' }).count();
  check('S3 dedupe: exactly ONE row for same.txt (no duplicate path)', rows === 1, `rows=${rows}`);
  check('S3 dedupe: the one row is an update (newest content wins), no identical row left', (await page.locator('.uc-status.st-update').count()) === 1 && (await page.locator('.uc-status.st-identical').count()) === 0, `update=${await page.locator('.uc-status.st-update').count()} identical=${await page.locator('.uc-status.st-identical').count()}`);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('S3 dedupe: publishes (job Done, one tree — no duplicate-path 422)', done);
  check('S3 dedupe: the NEWEST content landed on GitHub (BBB, not AAA)', repos['tester/test-azr-upload'].files.find((f) => f.path === 'same.txt').text === 'BBB\n', `text=${repos['tester/test-azr-upload'].files.find((f) => f.path === 'same.txt')?.text}`);
  await ctx.close();
}

// --- Scenario S4: the "Upload files" button opens the picker directly ---
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 20000 }),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  check('S4 upload button: tapping "Upload files" fires the file picker directly', !!chooser);
  check('S4 upload button: the hidden file input exists behind it', (await page.locator('input[type="file"]').count()) >= 1);
  await chooser.setFiles([FIXTURE_DIR + '/good.txt']);
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(600);
  const reviewText = (await page.locator('.uc-list').count()) > 0 ? await page.locator('.uc-list').innerText() : '';
  check('S4 upload button: the picked file lands in the review (good.txt)', reviewText.includes('good.txt'), reviewText.replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario S5: SyncEngine race — mid-flight switch --------------------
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
  check('S5 race: B\'s list is correct (b.txt in, no A files)', (await nameCount(page, 'b.txt')) === 1 && (await nameCount(page, 'a.txt')) === 0 && (await nameCount(page, 'a-external.txt')) === 0);
  const pill = await pillText(page);
  check('S5 race: B\'s pill ends synced (no A contamination)', pill.includes(STR.syncUpdated), pill);
  const metaA = await readSyncMeta(page, 'tester/repo-a', 'main');
  check('S5 race: A\'s saved HEAD is still the adopted one (head-1, NOT head-A2)', metaA?.lastHeadSha === 'head-1', `meta=${JSON.stringify(metaA)}`);
  const metaB = await readSyncMeta(page, 'tester/repo-b', 'main');
  check('S5 race: B\'s saved HEAD is its own adopted head', metaB?.lastHeadSha === 'head-1', `meta=${JSON.stringify(metaB)}`);
  await ctx.close();
}

// --- Scenario S6: rate-limit pause — no fetch during the pause -----------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  await sleep(2000); // adopt the head (the one-shot 403 must NOT be spent on the adopt)
  repos['tester/test-azr-upload'].refFail = { resetInSec: 3, once: true };
  const refBefore = counters['tester/test-azr-upload'].refGets;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  let limited = false;
  for (let i = 0; i < 20; i++) {
    if ((await pillText(page)).includes(STR.syncRateLimited)) { limited = true; break; }
    await sleep(250);
  }
  check('S6 rate-limit: the pill shows the rate-limited state', limited);
  check('S6 rate-limit: the failed check fetched exactly once (adopt + 1)', counters['tester/test-azr-upload'].refGets === refBefore + 1, `refGets=${counters['tester/test-azr-upload'].refGets} before=${refBefore}`);
  // An explicit trigger DURING the pause must fetch nothing.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sleep(600);
  check('S6 rate-limit: a trigger during the pause fetches NOTHING (interval stopped, gate holds)', counters['tester/test-azr-upload'].refGets === refBefore + 1, `refGets=${counters['tester/test-azr-upload'].refGets}`);
  // After Reset: exactly ONE re-check fires, then the pill recovers.
  let rechecked = false;
  for (let i = 0; i < 32; i++) {
    if (counters['tester/test-azr-upload'].refGets >= refBefore + 2) { rechecked = true; break; }
    await sleep(250);
  }
  check('S6 rate-limit: exactly ONE re-check fires after the pause ends', rechecked && counters['tester/test-azr-upload'].refGets === refBefore + 2, `refGets=${counters['tester/test-azr-upload'].refGets}`);
  let synced = false;
  for (let i = 0; i < 20; i++) {
    if ((await pillText(page)).includes(STR.syncUpdated)) { synced = true; break; }
    await sleep(250);
  }
  check('S6 rate-limit: the pill recovers to "Updated now" after the re-check', synced);
  await ctx.close();
}

// --- Scenario S7: observed vs applied HEAD — failed reload re-fires -------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  await sleep(2000); // adopt the head
  // The external change + a list reload that FAILS once (500).
  repos['tester/test-azr-upload'].failContentsOnce = true;
  repos['tester/test-azr-upload'].files.push({ path: 'applied.txt', text: 'applied\n' });
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  let newUpdate = false;
  for (let i = 0; i < 20; i++) {
    if ((await pillText(page)).includes(STR.syncNewUpdate)) { newUpdate = true; break; }
    await sleep(250);
  }
  check('S7 applied HEAD: the pill shows "New update" for the external change', newUpdate);
  check('S7 applied HEAD: the file is NOT in the list yet (the reload failed)', (await nameCount(page, 'applied.txt')) === 0);
  // The next check must RE-FIRE the change (never go silent on 304
  // while the head is unconfirmed) — the reload succeeds this time.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  let appeared = false;
  for (let i = 0; i < 32; i++) {
    if ((await nameCount(page, 'applied.txt')) === 1) { appeared = true; break; }
    await sleep(250);
  }
  check('S7 applied HEAD: the file appears after the re-fired check (no manual Refresh)', appeared);
  let synced = false;
  for (let i = 0; i < 20; i++) {
    if ((await pillText(page)).includes(STR.syncUpdated)) { synced = true; break; }
    await sleep(250);
  }
  check('S7 applied HEAD: the pill goes synced once the reload is confirmed applied', synced);
  await ctx.close();
}

// --- Scenario S8: truncated tree — proven vs unprovable -------------------
{
  // (a) The recursive tree truncates, but the subdirectory walk
  // proves the states — classify + publish work.
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'deep.txt', text: 'deep\n' }, { path: 'sub/nested.txt', text: 'nested\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  repos['tester/test-azr-upload'].truncateRecursive = true;
  repos['tester/test-azr-upload'].hasSubdir = true;
  repos['tester/test-azr-upload'].truncateSubtree = false;
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const staged = await stageFiles(page, STR, [FIXTURE_DIR + '/good.txt']);
  check('S8a truncated+proven: the new file stages (confirm enabled — the tree was proven)', staged);
  check('S8a truncated+proven: no tree error shown in the review', (await page.locator('.gh-error').count()) === 0);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('S8a truncated+proven: publishes (job Done, no silent overwrite on a partial list)', done);
  check('S8a truncated+proven: the file really landed', repos['tester/test-azr-upload'].files.some((f) => f.path === 'good.txt'));
  await ctx.close();
  // (b) The subdirectory ALSO truncates — the tree cannot be proven:
  // the review fails plainly (error + Confirm disabled, zero writes).
  const repos2 = {
    'tester/test-azr-upload': repoState([{ path: 'deep.txt', text: 'deep\n' }, { path: 'sub/nested.txt', text: 'nested\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  repos2['tester/test-azr-upload'].truncateRecursive = true;
  repos2['tester/test-azr-upload'].hasSubdir = true;
  repos2['tester/test-azr-upload'].truncateSubtree = true;
  const counters2 = {};
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page2 = await ctx2.newPage();
  await seedPage(page2, 'en');
  await mockGitHub(page2, repos2, counters2);
  await openRepo(page2, 'test-azr-upload');
  const staged2 = await stageFiles(page2, STR, [FIXTURE_DIR + '/good.txt']);
  let errShown = false;
  for (let i = 0; i < 20; i++) {
    if ((await page2.locator('.gh-error').count()) > 0) { errShown = true; break; }
    await sleep(250);
  }
  const errText = errShown ? await page2.locator('.gh-error').first().innerText() : '';
  check('S8b truncated+unprovable: staging does NOT enable Confirm (classify failed plainly)', staged2 === false, `confirmEnabled=${staged2}`);
  check('S8b truncated+unprovable: the review shows the too-large-tree error', errShown && errText.includes('too large to read in one go'), errText);
  check('S8b truncated+unprovable: ZERO writes (no commit, no ref move, no tree post)', counters2['tester/test-azr-upload'].commitPosts === 0 && counters2['tester/test-azr-upload'].patchAttempts === 0 && counters2['tester/test-azr-upload'].treePosts === 0, `commits=${counters2['tester/test-azr-upload'].commitPosts} patches=${counters2['tester/test-azr-upload'].patchAttempts} trees=${counters2['tester/test-azr-upload'].treePosts}`);
  await ctx2.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the round-34 pieces (conflictStale + confirmApplied + tree_truncated)', bundle.includes('conflictStale') && bundle.includes('confirmApplied') && bundle.includes('tree_truncated'));
  check('bundle contains the SyncEngine (rate-limited + notifyLocalWrite)', bundle.includes('rate-limited') && bundle.includes('notifyLocalWrite'));
  check('bundle contains the per-destination queue store (queues-v1)', bundle.includes('queues-v1'));
  check('bundle still contains no-store (the round-30 fix)', bundle.includes('no-store'));
  check('bundle still contains the ref verification', bundle.includes('ref_moved'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY34: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
