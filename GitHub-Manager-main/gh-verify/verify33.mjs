// Round 33 headless verification — run: node verify33.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the V33-A
// foundation + V33-B SyncEngine (approved by the user 2026-12-02
// 22:00 CET, "مع بعث كلش في 33"):
//  (A1) Per-destination queues: stage in repo A, stage in repo B —
//      each keeps its own destination; publishing A lands in A only.
//  (A2) SHA conflict on upload: a target changed since staging shows
//      the conflict block (no silent overwrite, ZERO commits); "Use
//      GitHub's version" drops it; "Overwrite anyway" publishes.
//  (A3) Partial publish: the job shows "1 published · 1 failed",
//      the session upload count increments (onPublishDone 'partial'),
//      and the succeeded file appears in the list with no Refresh.
//  (A4) Classify by content (live end): the same name staged twice
//      with different bytes — round 34 (6) dedupes by path, so the
//      second stage REPLACES the first entry (newest wins): one row,
//      classified by the CURRENT bytes (update), and the pills count
//      0 identical + 1 update. The strict same-count swap is covered
//      at unit level in test33 A4 (pendingFingerprint); the live app
//      has no UI path that swaps staged content without changing the
//      count.
//  (A7) Repo-open request reduction: exactly ONE /commits call
//      without a path param (merged latest+count via Link), the file
//      list renders BEFORE the README arrives (list-first), and
//      per-row commit fetches stay within the visible rows.
//  (B1) Cache-first open: a saved list shows instantly while the
//      network contents GET is still pending, then the fresh list
//      replaces it; the sync pill ends on "Updated now".
//  (B2) External HEAD change: a file added elsewhere appears in the
//      list by itself within the poll window — no manual Refresh —
//      and at least one ref poll was answered 304 (conditional GET).
//      Round 34 (4): the pill shows "New update" only until the list
//      reload confirms the head (then it goes synced); the 1.5s
//      contents delay widens that window so the poll observes it.
//  (B3) Foreground return / online: dispatching visibilitychange
//      (visible) or online triggers an IMMEDIATE check — the
//      external file appears within ~8s, not after the 25s poll.
//  (B4) Hidden: with visibilityState 'hidden' the polls stop (no
//      ref GETs, no list update for 28s); returning to the
//      foreground checks immediately.
//  (B5) FileViewer editing: an external change while editing shows
//      the "newer version available" notice and does NOT replace
//      the text being edited; Reload shows the fresh content.
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3009 (verify32 uses 3008).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3009';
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
// Real git blob SHAs (sha1('blob <len>\0<content>')) — the app computes
// the local SHA and compares it with the tree's, so the mock must serve
// the TRUE sha for an 'identical' classification.
const SHA_AAA = '43d5a8ed6ef6c00ff775008633f95787d088285d';
const SHA_BBB = 'ba629238ca89489f2b350e196ca445e09d8bb834';

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3009' }, stdio: 'ignore' });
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
  };
}
const etagFor = (st) => `"e-${st.head}"`;
function treeEntries(st, shas) {
  return st.files.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: (shas && shas[f.path]) || 'n1', size: f.text.length }));
}
function rootEntries(st) {
  const roots = new Map();
  for (const f of st.files) {
    const [top, ...rest] = f.path.split('/');
    if (rest.length === 0) roots.set(top, { name: top, path: top, type: 'file', size: f.text.length });
    else if (!roots.has(top)) roots.set(top, { name: top, path: top, type: 'dir', size: 0 });
  }
  return [...roots.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
function dirEntries(st, dir) {
  return st.files.filter((f) => f.path.startsWith(dir + '/') && !f.path.slice(dir.length + 1).includes('/'))
    .map((f) => ({ name: f.path.slice(dir.length + 1), path: f.path, type: 'file', size: f.text.length }))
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
      const inm = route.request().headers()['if-none-match'];
      if (inm) c.conditionalGets += 1;
      if (inm && inm === etagFor(st)) { c.ref304 += 1; return route.fulfill({ status: 304, headers: { ETag: etagFor(st), 'Access-Control-Expose-Headers': 'ETag' } }); }
      return route.fulfill(jsonOk({ object: { sha: st.head } }, { ETag: etagFor(st), 'Access-Control-Expose-Headers': 'ETag' }));
    }
    if (st && p.startsWith(`/repos/${full}/git/commits/`)) return route.fulfill(jsonOk({ tree: { sha: 'tree-' + st.head } }));
    if (st && p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      c.treeGets += 1;
      const seg = decodeURIComponent(p.split('/git/trees/')[1]);
      if (seg === 'main' || seg === '') return route.fulfill(jsonOk({ tree: treeEntries(st, st.branchTreeShas), truncated: false }));
      if (seg === st.head) return route.fulfill(jsonOk({ tree: treeEntries(st, st.headTreeShas), truncated: false }));
      return route.fulfill(jsonErr(404));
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
      if (!target) return route.fulfill(jsonOk(rootEntries(st)));
      const entries = dirEntries(st, target);
      if (entries.length) return route.fulfill(jsonOk(entries));
      const f = st.files.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.path.split('/').pop(), path: f.path, type: 'file', size: f.text.length, sha: 'f1', content: b64(f.text), encoding: 'base64' }));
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

const browser = await chromium.launch(chromiumLaunchOptions());
const STR = (await import('../github-manager/src/i18n.js')).STR.en;

// --- Scenario A1: per-destination queues --------------------------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
    'tester/golden-orchard': repoState([{ path: 'README.md', text: '# golden-orchard\n' }]),
  };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const stagedA = await stageFiles(page, STR, [FIXTURE_DIR + '/a-azr.txt']);
  check('A1 stage A: file staged in test-azr-upload (confirm enabled)', stagedA);
  check('A1 stage A: one queue — no switcher shown', (await page.locator('.uc-queues').count()) === 0);
  await goTab(page, STR, 'home');
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
  const stagedB = await stageFiles(page, STR, [FIXTURE_DIR + '/b-orchard.txt']);
  check('A1 stage B: file staged in golden-orchard (confirm enabled)', stagedB);
  check('A1 queues: the switcher shows BOTH destinations', (await page.locator('.uc-queue', { hasText: 'test-azr-upload · main (1)' }).count()) === 1 && (await page.locator('.uc-queue', { hasText: 'golden-orchard · main (1)' }).count()) === 1);
  check('A1 queues: the active queue is the just-staged one (golden-orchard)', (await page.locator('.uc-queue-active', { hasText: 'golden-orchard' }).count()) === 1);
  // Publish the AZR queue (not the active one): tap its pill first.
  await page.locator('.uc-queue', { hasText: 'test-azr-upload' }).first().click();
  await sleep(400);
  check('A1 queues: tapping the azr pill makes it active', (await page.locator('.uc-queue-active', { hasText: 'test-azr-upload' }).count()) === 1);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('A1 publish A: the azr job finishes Done', done);
  check('A1 publish A: the file landed in azr (1 tree + 1 commit + 1 PATCH on azr)', counters['tester/test-azr-upload'].treePosts === 1 && counters['tester/test-azr-upload'].commitPosts === 1 && counters['tester/test-azr-upload'].patchAttempts === 1, `trees=${counters['tester/test-azr-upload'].treePosts} commits=${counters['tester/test-azr-upload'].commitPosts} patches=${counters['tester/test-azr-upload'].patchAttempts}`);
  check('A1 publish A: the file is genuinely in the azr repo state', repos['tester/test-azr-upload'].files.some((f) => f.path === 'a-azr.txt'));
  check('A1 publish A: ZERO writes to golden-orchard (the other queue was not re-routed)', counters['tester/golden-orchard'].treePosts === 0 && counters['tester/golden-orchard'].commitPosts === 0 && counters['tester/golden-orchard'].patchAttempts === 0, `trees=${counters['tester/golden-orchard'].treePosts} commits=${counters['tester/golden-orchard'].commitPosts} patches=${counters['tester/golden-orchard'].patchAttempts}`);
  // Scope to the review list: the job card below legitimately still
  // names the published azr file, so a whole-body check would lie.
  // The review re-classifies after the queue switch — wait for it.
  let reviewText = '';
  for (let i = 0; i < 40; i++) {
    if ((await page.locator('.uc-list').count()) > 0) {
      reviewText = await page.locator('.uc-list').innerText();
      if (reviewText.includes('b-orchard.txt')) break;
    }
    await sleep(250);
  }
  check('A1 publish A: the orchard queue survives — one queue left, so no switcher, but its file is the active review', (await page.locator('.uc-queues').count()) === 0 && reviewText.includes('b-orchard.txt') && !reviewText.includes('a-azr.txt'), `switcher=${await page.locator('.uc-queues').count()} review=${reviewText.replace(/\n/g, ' | ')}`);
  await ctx.close();
}

// --- Scenario A2: SHA conflict on upload -------------------------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'remote v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  // The branch-segment tree (classify time) says sha-OLD; the head-sha
  // tree (publish time) says sha-NEW — a.txt changed since staging.
  repos['tester/test-azr-upload'].branchTreeShas = { 'a.txt': 'sha-OLD' };
  repos['tester/test-azr-upload'].headTreeShas = { 'a.txt': 'sha-NEW' };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const staged = await stageFiles(page, STR, [FIXTURE_DIR + '/a.txt']);
  check('A2 conflict: the changed file stages and classifies as an update', staged && (await page.locator('.uc-status.st-update', { hasText: STR.willUpdate }).count()) >= 1);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const conflictShown = await waitText(page, STR.conflictTitle, 15000);
  check('A2 conflict: the conflict block appears (changed on GitHub)', conflictShown && (await page.locator('.uc-conflict').count()) >= 1);
  check('A2 conflict: the conflict names a.txt + the changed reason', (await page.locator('.uc-conflict').innerText()).includes('a.txt') && (await page.locator('.uc-conflict').innerText()).includes(STR.conflictChanged));
  check('A2 conflict: ZERO commits and ZERO ref moves (nothing published)', counters['tester/test-azr-upload'].commitPosts === 0 && counters['tester/test-azr-upload'].patchAttempts === 0, `commits=${counters['tester/test-azr-upload'].commitPosts} patches=${counters['tester/test-azr-upload'].patchAttempts}`);
  check('A2 conflict: the remote file is untouched', repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text === 'remote v1\n');
  // "Use GitHub's version": the conflicting file leaves the queue.
  await page.getByRole('button', { name: STR.useRemote }).click();
  await sleep(500);
  check('A2 conflict: "Use GitHub\'s version" drops the file (conflict gone, queue empty)', (await page.locator('.uc-conflict').count()) === 0 && (await page.locator('body').innerText()).includes(STR.noUploadsYet));
  // Stage it again, conflict again, then overwrite after approval.
  const staged2 = await stageFiles(page, STR, [FIXTURE_DIR + '/a.txt']);
  check('A2 conflict: re-staging the file classifies as an update again', staged2);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  check('A2 conflict: the conflict block appears a second time', await waitText(page, STR.conflictTitle, 15000));
  await page.getByRole('button', { name: STR.overwriteAnyway }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('A2 conflict: "Overwrite anyway" publishes (job Done)', done);
  check('A2 conflict: the overwrite really landed (1 commit + 1 PATCH, new content on GitHub)', counters['tester/test-azr-upload'].commitPosts === 1 && counters['tester/test-azr-upload'].patchAttempts === 1 && repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text === 'mine v2\n', `commits=${counters['tester/test-azr-upload'].commitPosts} text=${repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt')?.text}`);
  await ctx.close();
}

// --- Scenario A3: partial publish refreshes the list --------------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  repos['tester/test-azr-upload'].failBlobWith = 'FAILME';
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const staged = await stageFiles(page, STR, [FIXTURE_DIR + '/good.txt', FIXTURE_DIR + '/bad.bin']);
  check('A3 partial: both files stage (confirm enabled)', staged);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const partial = await waitJobStatus(page, 'js-partial', 30000);
  check('A3 partial: the job shows the partial status (not blanket Failed)', partial);
  const partialText = (await page.locator('.job-status.js-partial').count()) > 0 ? await page.locator('.job-status.js-partial').first().innerText() : `no partial job — statuses on screen: ${await page.locator('.job-status').allInnerTexts().catch(() => [])}`;
  check('A3 partial: the header counts 1 published · 1 failed', partialText.includes('1 published') && partialText.includes('1 failed'), partialText);
  check('A3 partial: the good file landed on GitHub, the bad one did not', repos['tester/test-azr-upload'].files.some((f) => f.path === 'good.txt') && !repos['tester/test-azr-upload'].files.some((f) => f.path === 'bad.bin'));
  // onPublishDone('partial') increments the session upload count.
  await goTab(page, STR, 'account');
  const uploadCount = await page.locator('.info-row', { hasText: STR.uploadsThisSession }).locator('b').innerText();
  check('A3 partial: the session upload count is 1 (onPublishDone ran on partial)', uploadCount.trim() === '1', `count=${uploadCount}`);
  // Back on the Files tab: the succeeded file is in the list, the
  // failed one is not — with no manual Refresh.
  await goTab(page, STR, 'files');
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  check('A3 partial: the list shows the published file (no Refresh clicked)', (await nameCount(page, 'good.txt')) === 1);
  check('A3 partial: the failed file is NOT in the list', (await nameCount(page, 'bad.bin')) === 0);
  await ctx.close();
}

// --- Scenario A4: classify by content (live end) -----------------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'same.txt', text: 'AAA\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  // The tree serves the TRUE git blob SHA of 'AAA\n' so the identical
  // file classifies as identical (not just "same name").
  repos['tester/test-azr-upload'].branchTreeShas = { 'same.txt': SHA_AAA };
  repos['tester/test-azr-upload'].headTreeShas = { 'same.txt': SHA_AAA };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const staged1 = await stageFiles(page, STR, [FIXTURE_DIR + '/same-aaa/same.txt']);
  check('A4 classify: the identical file stages (confirm disabled — nothing to upload)', staged1 === false && (await page.locator('.uc-status.st-identical').count()) === 1, `confirmEnabled=${staged1}`);
  check('A4 classify: the identical row says "stays as is"', (await page.locator('.uc-status.st-identical', { hasText: STR.staysAsIs }).count()) === 1);
  // Stage the SAME name with DIFFERENT bytes, same size (4 bytes):
  // round 34 (6) dedupes by path — the new content REPLACES the old
  // entry (newest wins), so there is ONE row, classified by the
  // CURRENT bytes (update), not the stale identical verdict.
  const staged2 = await stageFiles(page, STR, [FIXTURE_DIR + '/same-bbb/same.txt']);
  check('A4 classify: the swapped file (same name/size, other bytes) stages and enables publish', staged2);
  check('A4 classify: exactly ONE row for same.txt (dedupe replaced the identical entry)', (await page.locator('.uc-list .uc-row', { hasText: 'same.txt' }).count()) === 1, `rows=${await page.locator('.uc-list .uc-row', { hasText: 'same.txt' }).count()}`);
  check('A4 classify: the one row is an update (verdict follows the current bytes)', (await page.locator('.uc-status.st-update').count()) === 1 && (await page.locator('.uc-status.st-identical').count()) === 0, `identical=${await page.locator('.uc-status.st-identical').count()} update=${await page.locator('.uc-status.st-update').count()}`);
  check('A4 classify: the pills count 0 identical + 1 update', (await page.locator('.pill-same', { hasText: '0' }).count()) >= 1 && (await page.locator('.pill-upd', { hasText: '1' }).count()) >= 1);
  await ctx.close();
}

// --- Scenario A7: repo-open request reduction + list-first -------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }, { path: 'docs/guide.md', text: 'guide\n' }]),
  };
  repos['tester/test-azr-upload'].readmeDelayMs = 700;
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await installToastObserver(page);
  await page.locator('.repo-card', { hasText: 'test-azr-upload' }).first().click();
  // The list must render BEFORE the (delayed) README arrives.
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  const readmeYet = (await page.locator('.gh-readme-body').count()) > 0;
  check('A7 list-first: the file table renders while the README is still loading', !readmeYet, `readmeBody=${await page.locator('.gh-readme-body').count()}`);
  await page.waitForSelector('.gh-readme-body', { timeout: 10000 });
  check('A7 list-first: the README arrives afterwards in the background', (await page.locator('.gh-readme-body').innerText()).includes('test-azr-upload'));
  await sleep(1500); // let the lazy row-commit fetches settle
  check('A7 merged commit call: exactly ONE latest-commit request on repo open (Link count, no second call)', counters['tester/test-azr-upload'].commitsLatest === 1, `latest=${counters['tester/test-azr-upload'].commitsLatest}`);
  check('A7 lazy rows: per-row commit fetches stay within the visible rows (<= 4)', counters['tester/test-azr-upload'].commitsRow <= 4, `rowCalls=${counters['tester/test-azr-upload'].commitsRow}`);
  await ctx.close();
}

// --- Scenario B1: cache-first open --------------------------------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'Cargo.toml', text: '[package]\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  repos['tester/test-azr-upload'].contentsDelayMs = 900;
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  // Seed the SyncEngine cache (the 'ghm-sync' DB, 'lists' store) with a
  // STALE list, as if the user had opened this repo before.
  // Round 35.3.1: cache keys are owner-scoped — the stored key is
  // `lists:u<ownerId>:<repo>@<branch>:<path>` (mock user id is 1).
  await page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('ghm-sync', 1);
    req.onupgradeneeded = () => {
      for (const s of ['lists', 'etags', 'meta']) {
        if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const tx = req.result.transaction('lists', 'readwrite');
      tx.objectStore('lists').put({ key: 'lists:u1:tester/test-azr-upload@main:', value: { entries: [{ name: 'cached-old.txt', path: 'cached-old.txt', type: 'file', size: 5 }], headSha: 'head-old', savedAt: Date.now(), schemaVersion: 1 } });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }));
  await installToastObserver(page);
  await page.locator('.repo-card', { hasText: 'test-azr-upload' }).first().click();
  let cachedFirst = false;
  for (let i = 0; i < 10; i++) {
    if ((await nameCount(page, 'cached-old.txt')) === 1) { cachedFirst = true; break; }
    await sleep(100);
  }
  check('B1 cache-first: the saved list shows INSTANTLY (before the 900ms network answer)', cachedFirst);
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(1500);
  check('B1 cache-first: the fresh list replaces the stale one (Cargo.toml in, cached-old.txt out)', (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'cached-old.txt')) === 0, `cargo=${await nameCount(page, 'Cargo.toml')} cached=${await nameCount(page, 'cached-old.txt')}`);
  const pill = (await page.locator('.gh-sync-pill').count()) > 0 ? await page.locator('.gh-sync-pill').innerText() : '';
  check('B1 cache-first: the sync pill ends on "Updated now"', pill.includes(STR.syncUpdated), pill);
  await ctx.close();
}

// --- Scenario B2: external HEAD change updates the list by itself ------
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
  await sleep(2000); // let the engine adopt the head (start check)
  // A change from elsewhere: a new file + a new HEAD.
  repos['tester/test-azr-upload'].files.push({ path: 'external.txt', text: 'from elsewhere\n' });
  repos['tester/test-azr-upload'].head = 'head-2';
  // Round 34 (4): the pill shows "New update" only until the list
  // reload confirms the new head — with a fast reload that window is
  // ~100ms and a 1s poll misses it. The 1.5s contents delay widens
  // the window; the poll runs every 250ms.
  repos['tester/test-azr-upload'].contentsDelayMs = 1500;
  let appeared = false; let sawNewUpdate = false;
  for (let i = 0; i < 160; i++) {
    const pill = (await page.locator('.gh-sync-pill').count()) > 0 ? await page.locator('.gh-sync-pill').innerText() : '';
    if (pill.includes(STR.syncNewUpdate)) sawNewUpdate = true;
    if ((await nameCount(page, 'external.txt')) === 1) { appeared = true; break; }
    await sleep(250);
  }
  check('B2 sync: the external file appears by itself (no Refresh, no click)', appeared);
  check('B2 sync: the pill showed "New update" while the change was pending', sawNewUpdate);
  // The pill goes synced as soon as the reload confirms (round 34),
  // so poll briefly for the synced state after the file appears.
  let syncedAfter = false;
  for (let i = 0; i < 12; i++) {
    const pill = (await page.locator('.gh-sync-pill').count()) > 0 ? await page.locator('.gh-sync-pill').innerText() : '';
    if (pill.includes(STR.syncUpdated)) { syncedAfter = true; break; }
    await sleep(250);
  }
  check('B2 sync: the pill ends synced once the reload is confirmed applied', syncedAfter);
  check('B2 sync: the ref polls are conditional (If-None-Match sent)', (counters['tester/test-azr-upload'].conditionalGets || 0) >= 1, `conditionalGets=${counters['tester/test-azr-upload'].conditionalGets}`);
  await ctx.close();
}

// --- Scenario B3: foreground return / online check immediately ---------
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
  await sleep(2000);
  repos['tester/test-azr-upload'].files.push({ path: 'fg.txt', text: 'foreground\n' });
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  let fg = false;
  for (let i = 0; i < 32; i++) {
    if ((await nameCount(page, 'fg.txt')) === 1) { fg = true; break; }
    await sleep(250);
  }
  check('B3 foreground: returning to the foreground checks at once (fg.txt within 8s, not 25s)', fg);
  repos['tester/test-azr-upload'].files.push({ path: 'online.txt', text: 'back online\n' });
  repos['tester/test-azr-upload'].head = 'head-3';
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  let on = false;
  for (let i = 0; i < 32; i++) {
    if ((await nameCount(page, 'online.txt')) === 1) { on = true; break; }
    await sleep(250);
  }
  check('B3 online: coming back online checks at once (online.txt within 8s)', on);
  await ctx.close();
}

// --- Scenario B4: hidden stops the polling ------------------------------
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
  await sleep(2000);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const refBefore = counters['tester/test-azr-upload'].refGets;
  repos['tester/test-azr-upload'].files.push({ path: 'hidden.txt', text: 'while hidden\n' });
  repos['tester/test-azr-upload'].head = 'head-2';
  await sleep(28000); // past one full 25s poll interval
  check('B4 hidden: NO ref poll fires while hidden (28s, past one interval)', counters['tester/test-azr-upload'].refGets === refBefore, `before=${refBefore} after=${counters['tester/test-azr-upload'].refGets}`);
  check('B4 hidden: the external file does NOT appear while hidden', (await nameCount(page, 'hidden.txt')) === 0);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  let appeared = false;
  for (let i = 0; i < 32; i++) {
    if ((await nameCount(page, 'hidden.txt')) === 1) { appeared = true; break; }
    await sleep(250);
  }
  check('B4 hidden: returning to the foreground checks at once (hidden.txt within 8s)', appeared);
  await ctx.close();
}

// --- Scenario B5: editing in the viewer is never auto-replaced ----------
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
  await sleep(2000);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-crumb', { timeout: 15000 });
  await page.locator('.file-viewer button[aria-label="Edit file"]').click();
  await page.getByRole('button', { name: STR.editInPlace }).click();
  await page.waitForSelector('textarea.mono-area', { timeout: 15000 });
  await page.locator('textarea.mono-area').fill('EDITED BY USER\n[package]\n');
  // The file changes on GitHub while the user is editing.
  repos['tester/test-azr-upload'].files.find((f) => f.path === 'Cargo.toml').text = 'REMOTE NEW CONTENT\n';
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const noticeShown = await waitText(page, STR.newerVersionAvailable, 15000);
  check('B5 editing: the "newer version available" notice appears', noticeShown);
  const kept = await page.locator('textarea.mono-area').inputValue().catch(() => '');
  check('B5 editing: the text being edited is NOT replaced (still the user\'s edit)', kept === 'EDITED BY USER\n[package]\n', kept.slice(0, 40));
  await page.getByRole('button', { name: STR.reloadFile }).click();
  let reloaded = false;
  for (let i = 0; i < 40; i++) {
    if ((await page.locator('textarea.mono-area').count()) === 0 && (await page.locator('body').innerText()).includes('REMOTE NEW CONTENT')) { reloaded = true; break; }
    await sleep(250);
  }
  check('B5 editing: Reload shows the fresh content (edit mode exited, new text shown)', reloaded);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the round-33 i18n keys (conflict + sync)', bundle.includes('conflictTitle') && bundle.includes('syncUpdated') && bundle.includes('newerVersionAvailable'));
  check('bundle contains the SyncEngine (rate-limited + notifyLocalWrite)', bundle.includes('rate-limited') && bundle.includes('notifyLocalWrite'));
  check('bundle contains the per-destination queue store (queues-v1)', bundle.includes('queues-v1'));
  check('bundle still contains no-store (the round-30 fix)', bundle.includes('no-store'));
  check('bundle still contains the ref verification', bundle.includes('ref_moved'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY33: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
