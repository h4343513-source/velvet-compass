// Round 35.3.1 headless verification — run: node verify3531.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the round-35.3.1
// fixes (approved by the user 2026-12-03, "ابداي الجولة 35.3.1"):
//  (V1) Queue isolation in the Upload Centre: with three queues seeded
//      (two for the signed-in user, one for another account), the
//      centre shows ONLY the current user's queues — the other
//      account's repo name and files must be nowhere on screen, and
//      the tab badge counts only the visible files.
//  (V2) Gate extension, live in the app: a 10-binary-file publish
//      where blob POST 1 429s (Retry-After 0.3) and blob POST 2 429s
//      (Retry-After 2, delayed 100ms) — the last file's first blob
//      POST must wait for the EXTENDED pause (~2.1s), not the
//      original ~0.3s (the old code fired it at ~0.3s).
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3015 (verify353 uses 3014,
// verify352 uses 3013, verify351 uses 3012).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3015';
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
const gitSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3015' }, stdio: 'ignore' });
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

// --- Mock GitHub: one state object per repo (copied from verify353,
// plus blobPlan + blobSendLog for the V2 gate-extension timing) --------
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
    rowMins: null,
    // Round 35.3.1 V2: per-call plan for POST /git/blobs, indexed by
    // 1-based call number: { status, retryAfter, delayMs }.
    blobPlan: null,
    // Every blob POST send, in order: { t, b64 }.
    blobSendLog: [],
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
      st.blobSendLog.push({ t: Date.now(), b64: body.content || '' });
      const plan = st.blobPlan && st.blobPlan[c.blobPosts - 1];
      if (plan) {
        if (plan.delayMs > 0) await sleep(plan.delayMs);
        if (plan.status !== 201) {
          return route.fulfill({ status: plan.status, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'Retry-After': String(plan.retryAfter || 1), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After' } });
        }
      }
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

async function seedPage(page, lang, queues) {
  await page.addInitScript(({ l, q }) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: l, themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'test-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
    if (q) localStorage.setItem('gm_pending_v1', JSON.stringify({ version: 1, queues: q }));
  }, { l: lang, q: queues || null });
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

const browser = await chromium.launch(chromiumLaunchOptions());
const STR = (await import('../github-manager/src/i18n.js')).STR.en;

// --- Scenario V1: the Upload Centre shows ONLY the current user's queues
// (Seeded: two queues for tester (id 1) — main + dev — and one for
// another account (id 222). The old code showed all three; the badge
// counted all four files.)
{
  const queues = [
    { dest: { repo: 'tester/repo-a', branch: 'main', basePath: '', owner: 'tester', repoName: 'repo-a', ownerId: 1 }, files: [{ name: 'a1.txt', base64: b64('hello a1\n'), status: 'new', sha: null }], status: 'staged', errors: null },
    { dest: { repo: 'tester/repo-a', branch: 'dev', basePath: '', owner: 'tester', repoName: 'repo-a', ownerId: 1 }, files: [{ name: 'a2.txt', base64: b64('hello a2\n'), status: 'new', sha: null }], status: 'staged', errors: null },
    { dest: { repo: 'other/repo-b', branch: 'main', basePath: '', owner: 'other', repoName: 'repo-b', ownerId: 222 }, files: [{ name: 'b1.txt', base64: b64('hello b1\n'), status: 'new', sha: null }, { name: 'b2.txt', base64: b64('hello b2\n'), status: 'new', sha: null }], status: 'staged', errors: null },
  ];
  const st = repoState([{ path: 'README.md', text: '# repo-a\n' }, { path: 'a1.txt', text: 'old a1\n' }]);
  const repos = { 'tester/repo-a': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en', queues);
  await mockGitHub(page, repos, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  const badge = await page.locator('.tab-badge').innerText().catch(() => '');
  check('V1 badge: the Upload tab badge counts ONLY the visible queues (2, not 4)', badge.trim() === '2', `badge=${badge}`);
  await page.locator('.tab-badge').click();
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(800);
  const pills = await page.locator('.uc-queue').allInnerTexts();
  check('V1 switcher: exactly the two own queues are shown', pills.length === 2, `pills=${JSON.stringify(pills)}`);
  check('V1 switcher: both own queues are repo-a (main + dev)', pills.every((t) => t.includes('repo-a')) && pills.some((t) => t.includes('main')) && pills.some((t) => t.includes('dev')), `pills=${JSON.stringify(pills)}`);
  const bodyText = await page.locator('body').innerText();
  check('V1 hidden: the other account repo name is NOWHERE on screen', !bodyText.includes('repo-b'), 'repo-b found in body text');
  check('V1 hidden: the other account files are NOWHERE on screen', !bodyText.includes('b1.txt') && !bodyText.includes('b2.txt'), 'b1/b2 found in body text');
  check('V1 review: the active (main) queue shows its own file', bodyText.includes('a1.txt'), 'a1.txt missing');
  // Switch to the dev queue: its own file appears, the other account's
  // still does not.
  await page.locator('.uc-queue', { hasText: 'dev' }).click();
  await sleep(800);
  const bodyDev = await page.locator('body').innerText();
  check('V1 switch: the dev queue shows its own file', bodyDev.includes('a2.txt'), 'a2.txt missing after switching to dev');
  check('V1 switch: the other account stays hidden after switching', !bodyDev.includes('repo-b') && !bodyDev.includes('b1.txt'), 'foreign queue leaked after switching');
  await ctx.close();
}

// --- Scenario V2: the gate extension holds a live publish back --------
// (10 binary files; blob POST 1 429s with Retry-After 0.3, blob POST 2
// 429s with Retry-After 2 after a 100ms delay. The last file's first
// blob POST must fire at ~2.1s — the old single-sleep code fired it
// at ~0.3s, ignoring the extension.)
{
  // Distinct invalid-UTF-8 payloads so each file publishes via its
  // own blob POST and is identifiable in the mock's send log.
  const BIN_DIR = '/tmp/v3531-bins';
  mkdirSync(BIN_DIR, { recursive: true });
  const binPaths = [];
  const binB64 = [];
  for (let i = 0; i < 10; i++) {
    const p = `${BIN_DIR}/vbin-${i}.bin`;
    writeFileSync(p, Buffer.from([0x00, 0xff, 0xfe, i, 0x80, 0x81, 0x90 + i]));
    binPaths.push(p);
    binB64.push(Buffer.from([0x00, 0xff, 0xfe, i, 0x80, 0x81, 0x90 + i]).toString('base64'));
  }
  const st = repoState([{ path: 'README.md', text: '# test-3531\n' }]);
  st.blobPlan = [
    { status: 429, retryAfter: '0.3', delayMs: 0 },
    { status: 429, retryAfter: '2', delayMs: 100 },
    { status: 201, delayMs: 20 },
    { status: 201, delayMs: 20 },
    { status: 201, delayMs: 20 },
  ];
  const repos = { 'tester/test-3531': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-3531');
  const enabled = await stageFiles(page, STR, binPaths);
  check('V2 stage: all 10 binary files are ready to publish', enabled);
  const tPublish = Date.now();
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  check('V2 publish: the job ends done despite the two 429s', await waitJobStatus(page, 'js-done', 30000));
  const landed = repos['tester/test-3531'].files.filter((f) => f.path.startsWith('vbin-')).length;
  check('V2 publish: all 10 files landed in the mock repo', landed === 10, `landed=${landed}`);
  check('V2 publish: blob POST count is 12 (10 + 2 retries)', counters['tester/test-3531'].blobPosts === 12, `blobPosts=${counters['tester/test-3531'].blobPosts}`);
  const lastB64 = binB64[9];
  const firstLast = st.blobSendLog.find((e) => e.b64 === lastB64);
  const lastMs = firstLast ? firstLast.t - tPublish : null;
  check('V2 gate extension: the last file first POST waits for the EXTENDED pause (>= 1500ms)', lastMs !== null && lastMs >= 1500, `lastMs=${lastMs}`);
  check('V2 gate extension: the last file first POST is not held past the pause (< 4000ms)', lastMs !== null && lastMs < 4000, `lastMs=${lastMs}`);
  console.log(`MEASURE V2: last file first blob POST at ${lastMs}ms after Confirm (gate was 0.3s, extended to ~2.1s)`);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle is the 35.3.1 build (APP_VERSION literal present)', bundle.includes('35.3.1'));
  check('bundle carries the session_changed abort code', bundle.includes('session_changed'));
  check('bundle carries the queueWrongAccount string', bundle.includes('queueWrongAccount'));
  check('bundle sends the Telegram session header on prefs/uploads', bundle.includes('X-Telegram-Init-Data'));
  check('bundle does NOT contain the deleted suppressor (suppressNextChange)', !bundle.includes('suppressNextChange'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY3531: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
