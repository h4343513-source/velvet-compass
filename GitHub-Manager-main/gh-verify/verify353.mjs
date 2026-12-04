// Round 35.3 headless verification — run: node verify353.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the round-35.3
// fixes (approved by the user 2026-12-03, "ابداي الجولة 35.3"):
//  (V1) Folder navigation fires NO extra ref GET: opening a subfolder
//      must NOT re-run setTarget (the old [repoPath, branch] effect
//      bumped the generation and re-checked on every folder open).
//      The scenario completes inside one 25s poll interval, so any
//      ref GET after the adoption check is a re-target.
//  (V2) Branch switch mid-flight aborts the stale HEAD check: with
//      the main ref GET delayed 5s, switching to dev must adopt the
//      dev head in well under 5s (the old code waited out the stale
//      check's timeout before the queued dev check ran).
//  (V3) Server session binding (live): the spawned app server answers
//      401 on /api/prefs and /api/uploads WITHOUT the
//      X-Telegram-Init-Data header.
//  (V4) A publish survives a write 429: the first blob POST 429s
//      once (Retry-After 1) — the shared write gate pauses, withRetry
//      retries, the job still ends 'done' and the file lands.
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3014 (verify352 uses 3013,
// verify351 uses 3012).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3014';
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

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3014' }, stdio: 'ignore' });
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
// (Copied from verify352.mjs, plus: a dev branch (headDev), a
// failBlob429Once flag, and a try/catch around the delayed ref
// fulfill — an aborted request's fulfill rejects after the sleep.)
function repoState(files) {
  return {
    head: 'head-1',
    headDev: 'head-dev-1',
    files: files.map((f) => ({ path: f.path, text: f.text })),
    blobs: {}, blobSeq: 0, treeSeq: 0, commitSeq: 0,
    contentsDelayMs: 0, readmeDelayMs: 0,
    failBlobWith: null,
    failBlob429Once: false,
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
const etagFor = (st, branch) => `"e-${branch === 'dev' ? st.headDev : st.head}"`;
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
    const c = full ? (counters[full] ||= { refGets: 0, devRefGets: 0, ref304: 0, conditionalGets: 0, treeGets: 0, contentsGets: 0, blobPosts: 0, treePosts: 0, commitPosts: 0, patchAttempts: 0, commitsLatest: 0, commitsRow: 0, contentsPuts: 0, treeBodies: [] }) : null;
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(Object.keys(repos).map((f, i) => mk(i + 1, f.split('/')[1], null, 0, 57))));
    if (st && p === `/repos/${full}` && m === 'GET') return route.fulfill(jsonOk(mk(1, full.split('/')[1], null, 0, 57)));
    if (st && p === `/repos/${full}/branches` && m === 'GET') return route.fulfill(jsonOk([{ name: 'main' }, { name: 'dev' }]));
    if (st && p === `/repos/${full}/tags` && m === 'GET') return route.fulfill(jsonOk([]));
    // NOTE: capture the match array separately — `... && m === 'GET'`
    // collapses the array to the boolean `true`, so mRef[1] was
    // `undefined` and every ref GET parsed branch as "undefined":
    // the dev counter never fired and the main 5s delay never applied.
    const mRefMatch = st && p.match(new RegExp(`^/repos/${full.replace('/', '\\/')}/git/ref/heads/(.+)$`));
    const mRef = mRefMatch && m === 'GET';
    if (mRef) {
      const branch = decodeURIComponent(mRefMatch[1]);
      c.refGets += 1;
      if (branch === 'dev') c.devRefGets += 1;
      try {
        if (branch === 'main' && st.refDelayMs > 0) await sleep(st.refDelayMs);
        if (st.refFail?.once) {
          st.refFail.once = false;
          const resetAt = Math.floor(Date.now() / 1000) + st.refFail.resetInSec;
          return await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetAt), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' } });
        }
        if (st.refFail404) return await route.fulfill(jsonErr(404, 'Not Found'));
        const head = branch === 'dev' ? st.headDev : st.head;
        const inm = route.request().headers()['if-none-match'];
        if (inm) c.conditionalGets += 1;
        if (inm && inm === etagFor(st, branch)) { c.ref304 += 1; return await route.fulfill({ status: 304, headers: { ETag: etagFor(st, branch), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' } }); }
        return await route.fulfill(jsonOk({ object: { sha: head } }, { ETag: etagFor(st, branch), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' }));
      } catch {
        // The request was aborted (branch switch killed the stale
        // check) while the handler slept: the fulfill has nowhere to
        // go. Swallow it — the abort itself is the behaviour under test.
        return;
      }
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
      if (st.failBlob429Once) {
        st.failBlob429Once = false;
        return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'Retry-After': '1', 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After' } });
      }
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
const nameCount = (page, name) => page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).count();

const browser = await chromium.launch(chromiumLaunchOptions());
const STR = (await import('../github-manager/src/i18n.js')).STR.en;

// --- Scenario V1: folder navigation fires NO extra ref GET ------------
// (The round-35.3 fix: the re-target effect depends on [branch] only.
// The whole scenario runs inside one 25s poll interval, so any ref
// GET after the adoption check is a re-target, not the interval.)
{
  const st = repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'sub/nested.txt', text: 'nested\n' }, { path: 'README.md', text: '# test-353\n' }]);
  st.hasSubdir = true;
  const repos = { 'tester/test-353': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-353');
  check('V1 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  const refBefore = counters['tester/test-353'].refGets;
  check('V1 adopt: exactly one ref GET adopted the head', refBefore === 1, `refGets=${refBefore}`);
  await page.locator('.gh-entry-name', { hasText: /^sub$/ }).click();
  await waitText(page, 'nested.txt', 15000);
  check('V1 folder nav: entering the subfolder shows its file', (await nameCount(page, 'nested.txt')) === 1);
  await sleep(2000);
  const refAfter = counters['tester/test-353'].refGets;
  check('V1 folder nav: NO extra ref GET fired for the folder navigation', refAfter === refBefore, `refGets before=${refBefore} after=${refAfter}`);
  await ctx.close();
}

// --- Scenario V2: branch switch mid-flight aborts the stale check -----
// (The main ref GET is delayed 5s. A forced second check is started,
// then the branch switches to dev mid-flight: the dev head must be
// adopted in well under 5s — the old code waited out the stale
// check's timeout before the queued dev check ran.)
{
  const st = repoState([{ path: 'a.txt', text: 'hello v1\n' }, { path: 'README.md', text: '# test-353\n' }]);
  st.refDelayMs = 5000;
  const repos = { 'tester/test-353': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-353');
  check('V2 adopt: the pill reaches synced after the (delayed) adoption check', await waitPill(page, STR.syncUpdated, 15000));
  // Force a second main check, then switch branches while it is in flight.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await sleep(500); // the delayed main check is in flight now
  const t0 = Date.now();
  await page.locator('.gh-btn', { hasText: 'main' }).first().click();
  await page.waitForSelector('.pick-list', { timeout: 15000 });
  await page.locator('.pick-item', { hasText: 'dev' }).click();
  // The discriminator is the DEV ref GET itself (the pill can still
  // show the stale 'synced' text from the main adoption, so timing
  // the pill would measure nothing): under the old code the dev
  // check is queued behind the 5s main check and its ref GET fires
  // at ~5s; with the abort it fires at once.
  let devFetchMs = null;
  for (let i = 0; i < 60; i++) {
    if (counters['tester/test-353'].devRefGets >= 1) { devFetchMs = Date.now() - t0; break; }
    await sleep(250);
  }
  check('V2 branch switch: the dev HEAD check starts after the switch', devFetchMs !== null, `devFetchMs=${devFetchMs}`);
  check('V2 branch switch: the dev check started well under the 5s stale-check delay (aborted, not waited out)', devFetchMs !== null && devFetchMs < 4000, `devFetchMs=${devFetchMs}ms`);
  const adopted = await waitPill(page, STR.syncUpdated, 15000);
  check('V2 branch switch: the dev head is adopted after the switch', adopted && (await page.locator('.gh-btn', { hasText: 'dev' }).count()) > 0);
  check('V2 branch switch: the file list is still showing (no leaked main event)', (await nameCount(page, 'a.txt')) === 1);
  await ctx.close();
}

// --- Scenario V3: the server refuses prefs/uploads without a session --
// (Live, against the spawned server on 3014 — no header, no BOT_TOKEN
// in this file's spawn, so even a valid session would fail closed;
// the no-header 401s are what this scenario proves.)
{
  const noHdrGet = await fetch(`${BASE}/api/prefs/123`);
  check('V3 session: GET /api/prefs WITHOUT the header → 401', noHdrGet.status === 401, `status=${noHdrGet.status}`);
  const noHdrPost = await fetch(`${BASE}/api/prefs/123`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: 'en' }) });
  check('V3 session: POST /api/prefs WITHOUT the header → 401', noHdrPost.status === 401, `status=${noHdrPost.status}`);
  const noHdrUp = await fetch(`${BASE}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ telegram_user_id: '123', repo: 'x/y' }) });
  check('V3 session: POST /api/uploads WITHOUT the header → 401', noHdrUp.status === 401, `status=${noHdrUp.status}`);
}

// --- Scenario V4: a publish survives a write 429 (gate + retry) ------
// (The first blob POST 429s once with Retry-After 1: the shared
// write gate pauses, withRetry retries, the job must still end
// 'done' and the file must land in the mock repo.)
{
  const st = repoState([{ path: 'README.md', text: '# test-353\n' }]);
  st.failBlob429Once = true;
  const repos = { 'tester/test-353': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-353');
  check('V4 adopt: the pill reaches synced after the engine adopts the head', await waitPill(page, STR.syncUpdated, 15000));
  // good.bin is binary (invalid UTF-8) so it publishes via a blob
  // POST — a text file would publish inline in the tree request and
  // no blob POST would ever exist for the 429 to hit.
  const enabled = await stageFiles(page, STR, [`${FIXTURE_DIR}/good.bin`]);
  check('V4 stage: the staged file is ready to publish', enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  check('V4 publish: the job ends done despite the one 429', await waitJobStatus(page, 'js-done', 30000));
  check('V4 publish: the file landed in the mock repo', repos['tester/test-353'].files.some((f) => f.path === 'good.bin'), `files=${repos['tester/test-353'].files.map((f) => f.path).join(',')}`);
  check('V4 publish: the blob was retried (2 blob POSTs: 429 + success)', counters['tester/test-353'].blobPosts === 2, `blobPosts=${counters['tester/test-353'].blobPosts}`);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  // (Local identifiers are mangled by minification, so the bundle
  // check asserts the 35.3.1 version literal + the session header
  // string instead — the identifiers themselves are covered by the
  // test353 X source checks, which read the source files where
  // names survive.)
  check('bundle is the 35.3.1 build (APP_VERSION literal present)', bundle.includes('35.3.1'));
  check('bundle sends the Telegram session header on prefs/uploads', bundle.includes('X-Telegram-Init-Data'));
  check('bundle contains notifyLocalWrite and no-store', bundle.includes('notifyLocalWrite') && bundle.includes('no-store'));
  check('bundle does NOT contain the deleted suppressor (suppressNextChange)', !bundle.includes('suppressNextChange'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY353: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
