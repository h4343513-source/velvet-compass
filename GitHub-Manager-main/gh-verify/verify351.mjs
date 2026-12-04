// Round 35.1 headless verification — run: node verify351.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the round-35.1
// fixes (approved by the user 2026-12-03, "ابداي الجولة 35.1"):
//  (V1) Edit notice ack (ChatGPT V35 issue 3): an external edit while
//      EDITING shows the notice; "Keep editing" dismisses it — and it
//      must NOT come back on the next forced checks (the engine
//      re-fires every poll while the head is unconfirmed). The
//      textarea keeps the user's text throughout.
//  (V2) Cancel-edit reload (5b), fixed in round 35.2 to the REAL
//      flow from the round-35.1 live test: dismiss the notice FIRST
//      ("Keep editing"), wait a full poll cycle, THEN Cancel — the
//      viewer must still show the remote text within seconds, not at
//      the next ~25s poll. The old V2 cancelled with the notice still
//      visible, so it passed while the live dismiss-then-cancel flow
//      failed (cancelEdit was gated on syncNotice, which the dismiss
//      clears).
//  (V3) Per-row times (5a): after a sync-triggered list reload, the
//      row's commit time refreshes in the SAME cycle as the header
//      (the round-35 live-test lag: rows said "2 hours ago" under a
//      "just now" header for one poll).
//  (V4) getCompleteTree descent (ChatGPT V35 issue 4): a subdirectory
//      whose recursive read truncates is proven by descending —
//      staging + publish work (the verify34 S8b case stays
//      unprovable: its mock never yields the subdirectory's children,
//      so it still fails plainly with zero writes).
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3012 (verify35 uses 3011).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3012';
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

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3012' }, stdio: 'ignore' });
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
// (Copied from verify35.mjs, plus rowMins for the per-row commit dates
// and a SHA-aware non-recursive tree read for the descent scenario.)
function repoState(files) {
  return {
    head: 'head-1',
    files: files.map((f) => ({ path: f.path, text: f.text })),
    blobs: {}, blobSeq: 0, treeSeq: 0, commitSeq: 0,
    contentsDelayMs: 0, readmeDelayMs: 0,
    failBlobWith: null,
    branchTreeShas: null,
    headTreeShas: null,
    refDelayMs: 0,
    refFail: null,
    failContentsOnce: false,
    truncateRecursive: false,
    truncateSubtree: false,
    hasSubdir: false,
    refFail404: false,
    failContents: false,
    rowMins: null, // { path: minutesAgo } for GET /commits?path= (V3)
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
      // Non-recursive read (getCompleteTree): SHA-aware in this file —
      // the subdirectory's own children, not the root's (the descent
      // scenario V4 needs the true children; the old verify34 mock
      // answered every SHA with the root entries, which is what makes
      // ITS S8b case unprovable).
      const seg = decodeURIComponent(p.split('/git/trees/')[1]);
      if (seg === 'subtree-sha') {
        const sub = [{ path: 'nested.txt', type: 'blob', mode: '100644', sha: gitSha('nested\n'), size: 7 }];
        return route.fulfill(jsonOk({ tree: sub, truncated: false }));
      }
      const top = [];
      for (const f of st.files) {
        if (!f.path.includes('/')) top.push({ path: f.path, type: 'blob', mode: '100644', sha: gitSha(f.text), size: f.text.length });
      }
      if (st.hasSubdir) top.push({ path: 'sub', type: 'tree', mode: '040000', sha: 'subtree-sha' });
      return route.fulfill(jsonOk({ tree: top, truncated: false }));
    }
    if (st && p.includes('/commits') && m === 'GET') {
      // Round 35.1 (V3): per-path commit dates — rowMins[path] wins,
      // otherwise the old fixed 3 minutes.
      if (u.searchParams.get('path')) {
        c.commitsRow += 1;
        const mins = st.rowMins?.[u.searchParams.get('path')] ?? 3;
        return route.fulfill(jsonOk(commitAt(mins, 'Update file')));
      }
      c.commitsLatest += 1;
      return route.fulfill(jsonOk(commitAt(0, 'Add files via upload'), { Link: '<https://api.github.com/repos/x/commits?per_page=1&page=2>; rel="next", <https://api.github.com/repos/x/commits?per_page=1&page=7>; rel="last"' }));
    }
    if (st && p.startsWith(`/repos/${full}/contents`) && m === 'GET') {
      c.contentsGets += 1;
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
async function openRepo(page, name) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: name }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
}
const nameCount = (page, name) => page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).count();
async function stageFiles(page, STR, files) {
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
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
async function waitPill(page, text, timeoutMs = 15000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await pillText(page)).includes(text)) return true;
    await sleep(250);
  }
  return false;
}
// The .gh-date cell of one file row (scoped to its row).
async function rowDateText(page, name) {
  const row = page.locator('tr.gh-row', { has: page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
  return (await row.locator('.gh-date').count()) > 0 ? await row.locator('.gh-date').innerText() : '';
}
async function openFileForEdit(page, STR, name) {
  await page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).click();
  await page.waitForSelector('.file-viewer', { timeout: 15000 });
  await page.getByLabel(STR.editFile).click();
  await sleep(300);
  await page.getByRole('button', { name: STR.editInPlace }).click();
  await page.waitForSelector('.mono-area', { timeout: 15000 });
}

const browser = await chromium.launch(chromiumLaunchOptions());
const STR = (await import('../github-manager/src/i18n.js')).STR.en;

// --- Scenario V1: the dismissed notice must NOT come back ------------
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
  await openFileForEdit(page, STR, 'a.txt');
  await waitText(page, 'hello v1', 15000);
  await page.locator('.mono-area').fill('MY EDITED TEXT\n');
  repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text = 'remote v2\n';
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check('V1 editing guard: the newer-version notice appears while editing', await waitText(page, STR.newerVersionAvailable, 15000));
  await page.getByRole('button', { name: STR.keepEditing }).click();
  await sleep(500);
  check('V1 dismiss: the notice is gone right after Keep editing', !(await page.locator('body').innerText()).includes(STR.newerVersionAvailable));
  // The engine re-fires the change event on EVERY check while the
  // head is unconfirmed — force two more checks (each answers 304
  // and re-fires). Without the ack the notice would return here.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sleep(1000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sleep(1000);
  const bodyAfter = await page.locator('body').innerText();
  check('V1 dismiss: the notice does NOT return after two more forced checks', !bodyAfter.includes(STR.newerVersionAvailable), `notice present=${bodyAfter.includes(STR.newerVersionAvailable)}`);
  const kept = await page.locator('.mono-area').inputValue();
  check('V1 dismiss: the textarea still holds the user\'s edited text', kept === 'MY EDITED TEXT\n', `textarea=${JSON.stringify(kept)}`);
  await ctx.close();
}

// --- Scenario V2: dismiss-then-cancel reloads the file AT ONCE -----
// (Round 35.2: the old V2 cancelled with the notice still visible —
// it passed while the live dismiss-then-cancel flow failed. This is
// the live-test replay: notice, dismiss, a full poll cycle, Cancel.)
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
  await openFileForEdit(page, STR, 'a.txt');
  await waitText(page, 'hello v1', 15000);
  await page.locator('.mono-area').fill('MY EDITED TEXT\n');
  repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text = 'remote v2\n';
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  check('V2 editing guard: the newer-version notice appears while editing', await waitText(page, STR.newerVersionAvailable, 15000));
  // Dismiss FIRST ("Keep editing") — the notice is gone, but the head
  // is still pending, so Cancel must still reload.
  await page.getByRole('button', { name: STR.keepEditing }).click();
  await sleep(500);
  check('V2 dismiss: the notice is gone right after Keep editing', !(await page.locator('body').innerText()).includes(STR.newerVersionAvailable));
  // The engine re-fires the change event on EVERY check while the
  // head is unconfirmed — force two more checks. Without the ack the
  // notice would return here (V1); with it, it stays gone.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sleep(1000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sleep(1000);
  check('V2 dismiss: the notice does NOT return after two more forced checks', !(await page.locator('body').innerText()).includes(STR.newerVersionAvailable));
  // Cancel (not Reload): the edits are discarded AND the file must
  // show the remote version at once — well inside one poll (~25s).
  await page.getByRole('button', { name: STR.cancel }).click();
  const reloaded = await waitText(page, 'remote v2', 8000);
  check('V2 cancel: the viewer shows the remote version within 8s (no next-poll wait)', reloaded);
  const bodyAfter = await page.locator('body').innerText();
  check('V2 cancel: the discarded edit text is gone from the viewer', !bodyAfter.includes('MY EDITED TEXT'));
  await ctx.close();
}

// --- Scenario V3: per-row times refresh in the same sync cycle -------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  repos['tester/test-azr-upload'].rowMins = { 'a.txt': 120 }; // "2 hours ago"
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  check('V3 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  let rowBefore = '';
  for (let i = 0; i < 40; i++) { rowBefore = await rowDateText(page, 'a.txt'); if (rowBefore.includes('2 hours ago')) break; await sleep(250); }
  check('V3 row time: the a.txt row starts at "2 hours ago" (its own commit, not the header)', rowBefore.includes('2 hours ago'), `row=${JSON.stringify(rowBefore)}`);
  const rowFetchesBefore = counters['tester/test-azr-upload'].commitsRow;
  // The file changes elsewhere: its own commit is now, and the head moves.
  repos['tester/test-azr-upload'].files.find((f) => f.path === 'a.txt').text = 'remote v2\n';
  repos['tester/test-azr-upload'].rowMins = { 'a.txt': 0 }; // "just now"
  repos['tester/test-azr-upload'].head = 'head-2';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  let rowAfter = '';
  for (let i = 0; i < 60; i++) { rowAfter = await rowDateText(page, 'a.txt'); if (rowAfter.includes('just now')) break; await sleep(250); }
  check('V3 row time: the a.txt row refreshes to "just now" in the same sync cycle', rowAfter.includes('just now'), `row=${JSON.stringify(rowAfter)}`);
  check('V3 row time: the row commit was actually re-fetched (not served from the old cache)', counters['tester/test-azr-upload'].commitsRow > rowFetchesBefore, `commitsRow=${counters['tester/test-azr-upload'].commitsRow} before=${rowFetchesBefore}`);
  check('V3 row time: the pill recovers to synced once the reload is confirmed', await waitPill(page, STR.syncUpdated, 15000));
  await ctx.close();
}

// --- Scenario V4: truncated subdirectory proven by descent ------------
{
  const repos = {
    'tester/test-azr-upload': repoState([{ path: 'deep.txt', text: 'deep\n' }, { path: 'sub/nested.txt', text: 'nested\n' }, { path: 'README.md', text: '# test-azr-upload\n' }]),
  };
  repos['tester/test-azr-upload'].truncateRecursive = true;
  repos['tester/test-azr-upload'].hasSubdir = true;
  repos['tester/test-azr-upload'].truncateSubtree = true; // the sub read truncates — descend instead of failing
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-azr-upload');
  const staged = await stageFiles(page, STR, [FIXTURE_DIR + '/good.txt']);
  check('V4 descent: the new file stages (confirm enabled — the tree was proven by descending)', staged);
  check('V4 descent: no tree error shown in the review', (await page.locator('.gh-error').count()) === 0);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitJobStatus(page, 'js-done', 30000);
  check('V4 descent: publishes (job Done, no silent overwrite on a partial list)', done);
  check('V4 descent: the file really landed', repos['tester/test-azr-upload'].files.some((f) => f.path === 'good.txt'));
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  // (Local identifiers are mangled by minification, so the bundle
  // check asserts the 35.3.1 version literal instead — the identifiers
  // themselves are covered by the test353 X source checks, which read
  // the source files where names survive.)
  check('bundle is the 35.3.1 build (APP_VERSION literal present)', bundle.includes('35.3.1'));
  check('bundle contains notifyLocalWrite and no-store', bundle.includes('notifyLocalWrite') && bundle.includes('no-store'));
  check('bundle does NOT contain the deleted suppressor (suppressNextChange)', !bundle.includes('suppressNextChange'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY351: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
