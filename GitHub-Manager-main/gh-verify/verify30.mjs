// Round 30 headless verification — run: node verify30.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the
// delete-verify HTTP-cache root cause fix:
//  The browser HTTP cache is simulated FAITHFULLY in the page: an
//  addInitScript fetch wrapper keeps a cache map (like a browser
//  with `Cache-Control: public, max-age=60`). A GET without
//  `cache: 'no-store'` is served from that cache when the URL was
//  fetched before; a GET with `cache: 'no-store'` ALWAYS goes to
//  the network (the page.route handler, which serves LIVE state).
//  The cache is PRE-SEEDED with the old head (an earlier read
//  cached it) — the live incident (2026-12-02 17:24 CET).
//  (D0) CONTROL: the wrapper is told to IGNORE no-store (simulating
//      the pre-round-30 app): every verify poll is served the
//      cached old head 10 times -> ref_moved, review stays open.
//      Proves the cache simulation actually bites.
//  (D1) LIVE INCIDENT (17:24 CET, her phone): cache warm with the
//      old head, delete the 'big' folder. With no-store every
//      verify poll hits live state and converges on the FIRST poll
//      -> review closes, toast shows, folder row gone with NO
//      manual Refresh. Every verify-phase ref GET must be a live
//      hit (cacheHit false) and carry cache: 'no-store'.
//  (D2) GENUINE ref_moved: the ref settles on a DIFFERENT commit
//      whose tree STILL has the targets. The review must show the
//      error AND re-read the list (folder row stays = true state),
//      with exactly 1 commit + 1 PATCH (no second delete).
//  (D3) EMPTY-TREE truth check: the ref settles on a DIFFERENT
//      commit whose tree fetch 404s (empty tree) — the delete took
//      effect. Must SUCCEED.
//  (D4) LAG + CACHE together: the ref lags 3 live reads after the
//      PATCH (GitHub read lag) AND the cache is warm. Polls 1-3 see
//      the genuinely-lagging old head, the 4th converges -> success.
//      Proves polling + no-store work together.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3006';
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

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3006' }, stdio: 'ignore' });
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

// Strict mock for tester/test-azr-upload — the verify29 mock plus
// a cache-aware fetch wrapper installed in the page (see
// installCacheWrapper below). The route handler serves LIVE state
// always; the wrapper decides cache vs network, like a browser.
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

// Faithful browser-HTTP-cache simulation, installed before the app
// loads. A GET without `cache: 'no-store'` is served from the
// in-page cache map when the URL was fetched before (fresh, like
// max-age=60); a GET with `cache: 'no-store'` ALWAYS goes to the
// network. The cache is PRE-SEEDED with the old head — an earlier
// read cached it, exactly the live 17:24 CET incident. Setting
// window.__ignoreNoStore = true makes the wrapper serve cached
// responses even for no-store requests (the pre-round-30 app —
// the D0 control). Every fetch is logged to window.__fetchLog
// ({url, method, cache, cacheHit}) for the assertions.
async function installCacheWrapper(page) {
  await page.addInitScript(() => {
    window.__ghCache = new Map();
    window.__fetchLog = [];
    window.__ignoreNoStore = false;
    window.__ghCache.set('https://api.github.com/repos/tester/test-azr-upload/git/ref/heads/main', { status: 200, bodyText: JSON.stringify({ object: { sha: 'head-azr-1' } }) });
    const origFetch = window.fetch.bind(window);
    window.fetch = async (url, init = {}) => {
      const u = typeof url === 'string' ? url : url.url;
      const method = (init.method || 'GET').toUpperCase();
      const cacheMode = init.cache === undefined ? '(default)' : init.cache;
      const isGh = u.includes('api.github.com');
      if (!isGh || method !== 'GET') {
        window.__fetchLog.push({ url: u, method, cache: cacheMode, cacheHit: false });
        return origFetch(url, init);
      }
      const noStore = init.cache === 'no-store' && !window.__ignoreNoStore;
      if (!noStore) {
        const hit = window.__ghCache.get(u);
        if (hit) {
          window.__fetchLog.push({ url: u, method, cache: cacheMode, cacheHit: true });
          return new Response(hit.bodyText, { status: hit.status, headers: { 'Content-Type': 'application/json' } });
        }
      }
      const res = await origFetch(url, init);
      window.__fetchLog.push({ url: u, method, cache: cacheMode, cacheHit: false });
      if (!noStore) {
        try { const clone = res.clone(); const text = await clone.text(); window.__ghCache.set(u, { status: res.status, bodyText: text }); } catch {}
      }
      return res;
    };
  });
}
// Ref GETs in the fetch log AFTER the PATCH entry (the verify phase).
async function verifyPhaseRefGets(page) {
  const log = await page.evaluate(() => window.__fetchLog || []);
  const patchIdx = log.findIndex((e) => e.method === 'PATCH' && e.url.includes('/git/refs/heads/'));
  if (patchIdx < 0) return [];
  return log.slice(patchIdx + 1).filter((e) => e.method === 'GET' && e.url.includes('/git/ref/heads/'));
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

// --- Scenario D0: CONTROL — the wrapper ignores no-store (pre-round-30 app) ---
// Same warm cache, same delete — but every verify poll is served
// the cached old head 10 times, exactly the live incident. The
// review must stay open with the branch-moved error. Proves the
// cache simulation actually bites: without no-store, this flow
// fails; with it (D1), it succeeds.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0 };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await installCacheWrapper(page);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openDeleteReview(page, STR);
  await page.evaluate(() => { window.__ignoreNoStore = true; });
  await page.getByRole('button', { name: 'Commit changes' }).click();
  let errorShown = false;
  for (let i = 0; i < 80; i++) {
    const txt = await page.locator('.gh-del-review').innerText().catch(() => '');
    if (/moved/i.test(txt)) { errorShown = true; break; }
    await sleep(250);
  }
  check('D0 control: review stays open with the branch-moved error (cache ignored no-store)', errorShown && (await page.locator('.gh-del-review').count()) === 1, `reviewOpen=${await page.locator('.gh-del-review').count()}`);
  check('D0 control: exactly 1 commit + 1 PATCH (the delete landed; only the verify read failed)', counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  const vGets = await verifyPhaseRefGets(page);
  check('D0 control: verify polls were served FROM CACHE (10 stale reads, the live incident)', vGets.length >= 10 && vGets.every((g) => g.cacheHit === true), `verifyRefGets=${vGets.length} cacheHits=${vGets.filter((g) => g.cacheHit).length}`);
  check('D0 control: the files genuinely ARE gone from the repo (GitHub state — the delete landed)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  await ctx.close();
}

// --- Scenario D1: THE live incident (17:24 CET) — warm cache, no-store on ---
// Same warm cache, same delete — but every verify poll goes live
// and converges on the FIRST poll. Review closes, toast shows,
// folder row gone with NO manual Refresh.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0 };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await installCacheWrapper(page);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  check('D1 warm-cache: folder + other rows present at first', (await nameCount(page, 'big')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'README.md')) === 1);
  await openDeleteReview(page, STR);
  check('D1 warm-cache: delete review lists all 3 files', (await page.locator('.gh-del-file').count()) === 3, `files=${await page.locator('.gh-del-file').count()}`);
  const delT0 = Date.now();
  const watchPromise = watchStages(page, 20000);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const stagesSeen = await watchPromise;
  const closed = await waitReviewClosed(page, 20000);
  const delMs = Date.now() - delT0;
  check('D1 warm-cache: review closes after the commit (no ref_moved false alarm)', closed);
  // The verify converged on the FIRST poll, so the Verifying stage
  // lasted only milliseconds — below the watcher's 100ms sampling
  // resolution. Accept either the stage being observed, or the
  // delete completing in under 1s (verification too fast to sample).
  check('D1 warm-cache: stage indicator reached Verifying (or the delete was too fast to sample it)', stagesSeen.includes(STR.deleteStageVerifying) || delMs < 1000, `stages=${JSON.stringify(stagesSeen)} elapsed=${delMs}ms`);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'big')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D1 warm-cache: folder row + success message (immediate, no manual Refresh)', folderGone && dirToast, `folderGone=${folderGone} dirToast=${dirToast}`);
  check('D1 warm-cache: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  const vGets = await verifyPhaseRefGets(page);
  check('D1 warm-cache: verify polls went LIVE (zero served from cache)', vGets.length >= 1 && vGets.every((g) => g.cacheHit === false), `verifyRefGets=${vGets.length} cacheHits=${vGets.filter((g) => g.cacheHit).length}`);
  check('D1 warm-cache: every verify poll carried cache: no-store', vGets.length >= 1 && vGets.every((g) => g.cache === 'no-store'), JSON.stringify(vGets.map((g) => g.cache)));
  check('D1 warm-cache: converged on the FIRST verify poll (no polling loop needed) + 1 engine post-write read', vGets.length === 2, `verifyRefGets=${vGets.length}`);
  check('D1 warm-cache: delete completed fast despite the warm cache', delMs < 12000, `elapsed=${delMs}ms`);
  check('D1 warm-cache: all 3 files genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  const bodyText = await page.locator('body').innerText();
  check('D1 warm-cache: no ref_moved anywhere after the delete', !/ref_moved|branch main moved/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario D2: genuine ref_moved (390px EN, cache on) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyOtherKeep: true };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await installCacheWrapper(page);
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
  check('D2 genuine: review stays open with the branch-moved error', errorShown && (await page.locator('.gh-del-review').count()) === 1, `reviewOpen=${await page.locator('.gh-del-review').count()}`);
  check('D2 genuine: exactly 1 commit + 1 PATCH (no second delete)', counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D2 genuine: truth check RAN before judging (tree read at least twice)', counters.treeGets >= 2, `treeGets=${counters.treeGets}`);
  const vGets = await verifyPhaseRefGets(page);
  check('D2 genuine: the verify ref read was LIVE, not a cache hit (the move is real)', vGets.length >= 1 && vGets.every((g) => g.cacheHit === false), `verifyRefGets=${vGets.length} cacheHits=${vGets.filter((g) => g.cacheHit).length}`);
  let reloaded = false;
  for (let i = 0; i < 20; i++) {
    if (counters.contentsGets > contentsBefore) { reloaded = true; break; }
    await sleep(250);
  }
  check('D2 genuine: the list re-read from GitHub after the failure', reloaded, `contentsGets before=${contentsBefore} after=${counters.contentsGets}`);
  await page.getByRole('button', { name: 'Cancel changes' }).click();
  const closed = await waitReviewClosed(page, 15000);
  check('D2 genuine: review closes on Cancel', closed);
  check('D2 genuine: all 3 file rows STILL present (true state, delete did not land)', (await nameCount(page, 'file1.txt')) === 1 && (await nameCount(page, 'file2.txt')) === 1 && (await nameCount(page, 'file3.txt')) === 1, `file1=${await nameCount(page, 'file1.txt')} file2=${await nameCount(page, 'file2.txt')} file3=${await nameCount(page, 'file3.txt')}`);
  check('D2 genuine: all 3 files still in the repo (GitHub state)', state.files.filter((f) => f.path.startsWith('big/')).length === 3, `remaining=${state.files.length}`);
  await ctx.close();
}

// --- Scenario D3: empty-tree truth check (390px EN, cache on) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyOtherEmptyTree: true };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await installCacheWrapper(page);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openDeleteReview(page, STR);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const closed = await waitReviewClosed(page, 20000);
  check('D3 empty-tree: review closes (the 404 means the targets are gone, not an error)', closed);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'big')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D3 empty-tree: folder row gone + success message at once', folderGone && dirToast, `folderGone=${folderGone} dirToast=${dirToast}`);
  check('D3 empty-tree: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D3 empty-tree: truth check RAN (tree read at least twice: validation + truth)', counters.treeGets >= 2, `treeGets=${counters.treeGets}`);
  const vGets = await verifyPhaseRefGets(page);
  check('D3 empty-tree: verify polls went LIVE (zero served from cache)', vGets.length >= 1 && vGets.every((g) => g.cacheHit === false), `verifyRefGets=${vGets.length} cacheHits=${vGets.filter((g) => g.cacheHit).length}`);
  check('D3 empty-tree: all 3 files genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  const bodyText = await page.locator('body').innerText();
  check('D3 empty-tree: no ref_moved anywhere after the delete', !/ref_moved|branch main moved/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario D4: lag + cache together (390px EN) ---
// The ref lags 3 live reads after the PATCH AND the cache is warm.
// Polls 1-3 see the genuinely-lagging old head, the 4th converges.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', prevHead: 'head-azr-1', files: baseFiles(), commitDelayMs: 0, verifyLagReads: 3 };
  const counters = { treePosts: 0, commitPosts: 0, commitAttempts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, contentsGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await installCacheWrapper(page);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  await openDeleteReview(page, STR);
  const delT0 = Date.now();
  await page.getByRole('button', { name: 'Commit changes' }).click();
  const closed = await waitReviewClosed(page, 20000);
  const delMs = Date.now() - delT0;
  check('D4 lag+cache: review closes after the commit (polling + no-store together)', closed);
  let folderGone = false; let dirToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'big')) === 0;
    if (folderGone && dirToast) break;
    await sleep(250);
  }
  check('D4 lag+cache: folder row + success message at once', folderGone && dirToast, `folderGone=${folderGone} dirToast=${dirToast}`);
  check('D4 lag+cache: delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  const vGets = await verifyPhaseRefGets(page);
  check('D4 lag+cache: verify polled through the lag live (4 verify reads + 1 engine post-write read, zero from cache)', vGets.length === 5 && vGets.every((g) => g.cacheHit === false), `verifyRefGets=${vGets.length} cacheHits=${vGets.filter((g) => g.cacheHit).length}`);
  check('D4 lag+cache: the window really waited ~3s (no instant false success)', delMs >= 2800 && delMs < 15000, `elapsed=${delMs}ms`);
  check('D4 lag+cache: all 3 files genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('big/')) && state.files.length === 2, `remaining=${state.files.length}`);
  const bodyText = await page.locator('body').innerText();
  check('D4 lag+cache: no ref_moved anywhere after the delete', !/ref_moved|branch main moved/i.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the empty-tree SHA', bundle.includes('4b825dc642cb6eb9a060e54bf8d69288fbee4904'));
  check('bundle contains no-store (the round-30 fix)', bundle.includes('no-store'));
  check('bundle contains the delete stage keys', bundle.includes('deleteStageReading') && bundle.includes('deleteStageVerifying'));
  check('bundle contains the stage checklist class', bundle.includes('gh-del-stages'));
  check('bundle contains the ref verification', bundle.includes('ref_moved'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY30: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
