// Round 23 headless verification — run: node verify23.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// PROVEN LIVE 2026-12-02 ~11:57 CET (direct GitHub API probe,
// throwaway repo test-empty-tree-409, created + deleted, nothing
// left): on an EMPTY repo, POST /git/trees with inline content and NO
// base_tree → 409 "Git Repository is empty." — the Git Data API
// cannot bootstrap an empty repo. PUT /contents/hello.txt → 201
// (first commit created), POST /git/trees with base_tree after HEAD
// exists → 201. The round-22 browser test (11:54–11:56 CET) and the
// user's phone screenshot confirmed it live: every file failing with
// "HTTP 409 ... (/repos/h4343513-source/test-publish-409/git/trees)".
// Fix (src/github.js, publishFilesBulk only): on an empty repo, the
// FIRST file is seeded via the Contents API (PUT /contents), then the
// rest go through the Git Data flow. First publish to an empty repo is
// TWO commits by GitHub's design; later publishes stay one commit.
// Drives the built app against a STRICT mock GitHub (like real
// GitHub): the tree POST 409s while the repo has no HEAD.
//  (U1) publish ONE file to a mocked EMPTY repo: first attempt
//      succeeds ("Publish complete"), exactly 1 Contents PUT, 0 tree
//      POSTs, 0 commits, 0 PATCH, 0 POST /git/refs; the file appears
//      in the list with no manual Refresh (390px EN+AR).
//  (U2) publish TWO files to a fresh mocked EMPTY repo: 1 Contents
//      PUT (first file) + 1 tree POST + 1 commit parented on the seed
//      + 1 PATCH; both files in the list (390px EN).
//  (D)  the PROVEN live sequence (test-azr-upload): delete the
//      Scs-main folder → row gone AT ONCE + "Directory deleted"
//      (even though the first re-fetch returns the stale pre-delete
//      list — real GitHub read lag), then delete Scs-main.zip right
//      after → succeeds, never 422. Immediacy is ASSERTED with
//      timing: row + message within 3s of Commit (her exact rule,
//      12:12 CET: "whatever I do in the app shows immediately").
//  (E)  second delete of an already-gone folder: plain
//      already-deleted state, ZERO writes, never a 422.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3005';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s, msg = 'Not Found') => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: msg }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120), mk(3, 'test-publish-409', null, 0, 0)];
const mockRepo409 = { ...mk(3, 'test-publish-409', null, 0, 0), full_name: 'tester/test-publish-409', name: 'test-publish-409' };
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

// Staged upload files (real files on disk for the file chooser).
writeFileSync('/tmp/verify23-a.txt', 'hello verify23 a\n');
writeFileSync('/tmp/verify23-b.txt', 'hello verify23 b\n');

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

// STRICT mock GitHub for test-publish-409 (empty repo), behaving like
// the REAL GitHub API on an empty repo (probe-proven):
//  - ref GET 409s ("Git Repository is empty.") until a HEAD exists.
//  - POST /git/trees 409s while the repo has no HEAD (the round-23
//    bug: the Git Data API cannot bootstrap an empty repo).
//  - PUT /contents/{path} 201s and creates the first commit (HEAD).
//  - After the seed, tree/commit/PATCH all work normally.
function mockGitHub(page, state, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/test-publish-409' && m === 'GET') return route.fulfill(jsonOk(mockRepo409));
    if (p === '/repos/tester/test-publish-409/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      if (!state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/test-publish-409/git/commits/')) {
      const sha = p.split('/').pop();
      return route.fulfill(jsonOk({ tree: { sha: sha === 'seedsha' ? 'seedtree' : 'basetree' } }));
    }
    if ((p === '/repos/tester/test-publish-409/contents' || p === '/repos/tester/test-publish-409/contents/') && m === 'GET') {
      if (!state.published) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk(state.files.map((f) => ({ name: f.name, path: f.path, type: 'file', size: f.size }))));
    }
    if (p.startsWith('/repos/tester/test-publish-409/contents/') && m === 'GET') {
      const target = decodeURIComponent(p.replace('/repos/tester/test-publish-409/contents/', ''));
      const f = state.files.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.name, path: f.path, type: 'file', size: f.size, sha: 'f1', content: b64(f.text), encoding: 'base64' }));
    }
    if (p.startsWith('/repos/tester/test-publish-409/contents/') && m === 'PUT') {
      const body = JSON.parse(route.request().postData() || '{}');
      const target = decodeURIComponent(p.replace('/repos/tester/test-publish-409/contents/', ''));
      counters.contentsPuts += 1;
      counters.contentsPutBodies.push(body);
      const text = Buffer.from(body.content || '', 'base64').toString();
      state.files.push({ name: target.split('/').pop(), path: target, size: text.length, text });
      state.published = true;
      state.head = 'seedsha';
      return route.fulfill(jsonOk({ content: { sha: 'seedblob', path: target }, commit: { sha: 'seedsha', message: body.message } }));
    }
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') {
      if (!state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      return route.fulfill(jsonOk({ tree: state.files.map((f) => ({ path: f.path, type: 'blob', size: f.size, sha: 'n1' })) }));
    }
    if (p.includes('/commits') && m === 'GET') {
      // While the repo has no HEAD, the commits list 409s like the
      // real GitHub API — the app uses this to decide the repo is
      // empty (Quick Setup). Answering a commit here would make the
      // app think the repo already has history.
      if (!state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    }
    if (p.endsWith('/git/blobs') && m === 'POST') { counters.blobPosts += 1; return route.fulfill(jsonOk({ sha: `blob-${counters.blobPosts}` })); }
    if (p.endsWith('/git/trees') && m === 'POST') {
      counters.treePosts += 1;
      if (!state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      const body = JSON.parse(route.request().postData() || '{}');
      counters.treeBodies.push(body);
      return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` }));
    }
    if (p.endsWith('/git/commits') && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      // The Git Data commit lands: the tree entries from the tree
      // POST(s) are now files in the repo (the mock's contents/tree
      // reads must reflect them, or the app would correctly show only
      // the seeded file).
      for (const tb of counters.treeBodies) for (const e of tb.tree || []) {
        if (!state.files.some((f) => f.path === e.path)) {
          state.files.push({ name: e.path.split('/').pop(), path: e.path, size: (e.content || '').length, text: e.content || '' });
        }
      }
      // Round 33: like the real GitHub API, the ref lands on the sha
      // from the PATCH body (the commit just created) — a fixed
      // 'commitsha' made publishVerify report a false "moved" on every
      // publish, triggering a wasteful rebuild.
      const patchBody = JSON.parse(route.request().postData() || '{}');
      state.head = patchBody.sha || 'commitsha';
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.endsWith('/git/refs') && m === 'POST') {
      counters.refsCreates += 1;
      state.published = true;
      return route.fulfill(jsonOk({ object: { sha: 'commitsha' } }));
    }
    return route.fulfill(jsonErr(404));
  });
}

async function seedPage(page, lang, uc = null) {
  await page.addInitScript(({ l, ucState }) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: l, themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'test-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
    if (ucState) localStorage.setItem('gm_uc_state_v1', JSON.stringify(ucState));
  }, { l: lang, ucState: uc });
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

async function openEmptyRepo(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'test-publish-409' }).first().click();
  await page.waitForSelector('.gh-quick', { timeout: 15000 });
  await sleep(500);
  await installToastObserver(page);
}

async function stageFiles(page, STR, files) {
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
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

async function waitPublishDone(page, STR) {
  let done = false;
  for (let i = 0; i < 40; i++) {
    const txt = await page.locator('body').innerText().catch(() => '');
    if (txt.includes(STR.publishDone)) { done = true; break; }
    await sleep(250);
  }
  return done;
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario U1: ONE file to an EMPTY repo (390px EN + AR) ---
// The seed PUT alone must complete the publish: 1 Contents PUT, 0
// tree POSTs, 0 commits, 0 PATCH, 0 POST /git/refs.
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, head: 'headsha-A', files: [] };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, blobPosts: 0, contentsPuts: 0, contentsPutBodies: [], treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters);
  await openEmptyRepo(page);
  check(`U1 seed-1file ${lang}: empty repo shows Quick Setup (no table)`, (await page.locator('.gh-quick').count()) === 1);
  const enabled = await stageFiles(page, STR, ['/tmp/verify23-a.txt']);
  check(`U1 seed-1file ${lang}: Confirm publish becomes enabled`, enabled);
  const pubT0 = Date.now();
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitPublishDone(page, STR);
  const pubMs = Date.now() - pubT0;
  // Immediacy (her exact rule, 12:12 CET): whatever she does in the
  // app shows immediately — the publish completes and the file shows
  // in the same step, zero delay, not eventually.
  check(`U1 seed-1file ${lang}: publish completes within 5s of Confirm (immediate)`, done && pubMs < 5000, `elapsed=${pubMs}ms`);
  const bodyText = await page.locator('body').innerText();
  check(`U1 seed-1file ${lang}: first attempt succeeds ("${STR.publishDone}")`, done, bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check(`U1 seed-1file ${lang}: no "Publish failed" toast`, !bodyText.includes(STR.publishFailed) && !/Publish failed|فشل النشر/.test(bodyText));
  check(`U1 seed-1file ${lang}: exactly 1 Contents PUT`, counters.contentsPuts === 1, `puts=${counters.contentsPuts}`);
  check(`U1 seed-1file ${lang}: seed PUT carries the file bytes`, Buffer.from(counters.contentsPutBodies[0]?.content || '', 'base64').toString() === 'hello verify23 a\n', counters.contentsPutBodies[0]?.content || '');
  check(`U1 seed-1file ${lang}: 0 tree POSTs`, counters.treePosts === 0, `treePosts=${counters.treePosts}`);
  check(`U1 seed-1file ${lang}: 0 commit POSTs`, counters.commitPosts === 0, `commitPosts=${counters.commitPosts}`);
  check(`U1 seed-1file ${lang}: 0 PATCH, 0 POST /git/refs`, counters.patchAttempts === 0 && counters.refsCreates === 0, `patches=${counters.patchAttempts} refsCreates=${counters.refsCreates}`);
  await page.getByRole('button', { name: STR.files }).click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  let rowFound = false;
  for (let i = 0; i < 10; i++) {
    if ((await page.locator('.gh-row', { hasText: 'verify23-a.txt' }).count()) > 0) { rowFound = true; break; }
    await sleep(300);
  }
  check(`U1 seed-1file ${lang}: uploaded file is in the list (no manual Refresh)`, rowFound);
  await ctx.close();
}

// --- Scenario U2: TWO files to a fresh EMPTY repo (390px EN) ---
// 1 Contents PUT (first file) + 1 tree POST + 1 commit parented on
// the seed + 1 PATCH; both files listed.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, head: 'headsha-A', files: [] };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, blobPosts: 0, contentsPuts: 0, contentsPutBodies: [], treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters);
  await openEmptyRepo(page);
  const enabled = await stageFiles(page, STR, ['/tmp/verify23-a.txt', '/tmp/verify23-b.txt']);
  check('U2 seed-2files: Confirm publish becomes enabled', enabled);
  const pubT0 = Date.now();
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const done = await waitPublishDone(page, STR);
  const pubMs = Date.now() - pubT0;
  check('U2 seed-2files: publish completes within 5s of Confirm (immediate)', done && pubMs < 5000, `elapsed=${pubMs}ms`);
  const bodyText = await page.locator('body').innerText();
  check(`U2 seed-2files: first attempt succeeds ("${STR.publishDone}")`, done, bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check('U2 seed-2files: no "Publish failed" toast', !bodyText.includes(STR.publishFailed) && !/Publish failed|فشل النشر/.test(bodyText));
  check('U2 seed-2files: exactly 1 Contents PUT (first file)', counters.contentsPuts === 1, `puts=${counters.contentsPuts}`);
  check('U2 seed-2files: 1 tree POST for the remaining file', counters.treePosts === 1, `treePosts=${counters.treePosts}`);
  check('U2 seed-2files: tree chained on the seed tree', counters.treeBodies[0]?.base_tree === 'seedtree', `base_tree=${counters.treeBodies[0]?.base_tree}`);
  check('U2 seed-2files: 1 commit parented on the seed', counters.commitPosts === 1 && JSON.stringify(counters.commitParents[0]) === JSON.stringify(['seedsha']), `commits=${counters.commitPosts} parents=${JSON.stringify(counters.commitParents)}`);
  check('U2 seed-2files: exactly 1 PATCH, 0 POST /git/refs', counters.patchAttempts === 1 && counters.refsCreates === 0, `patches=${counters.patchAttempts} refsCreates=${counters.refsCreates}`);
  check('U2 seed-2files: exactly 2 commits total (seed + Git Data)', counters.contentsPuts + counters.commitPosts === 2, `total=${counters.contentsPuts + counters.commitPosts}`);
  await page.getByRole('button', { name: STR.files }).click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  let rowsFound = 0;
  for (let i = 0; i < 10; i++) {
    rowsFound = await page.locator('.gh-row', { hasText: 'verify23-' }).count();
    if (rowsFound >= 2) break;
    await sleep(300);
  }
  check('U2 seed-2files: both files are in the list (no manual Refresh)', rowsFound >= 2, `rows=${rowsFound}`);
  await ctx.close();
}

// --- Stateful mock for tester/test-azr-upload (the live 422 case) ---
// Root: Azr-0.1.10/ (LICENSE.md), Scs-main/ (Procfile, arial.ttf),
// Scs-main.zip, Cargo.toml. Like real GitHub after a write, the
// FIRST root-contents read after a ref move returns the PRE-delete
// list (replication lag, contentsLag=1) — the app must still drop
// the row AT ONCE (optimistic hiding), and the fresh list confirms
// it on the next fetch.
const mockRepoAzr = { ...mk(1, 'test-azr-upload', null, 0, 57), full_name: 'tester/test-azr-upload', name: 'test-azr-upload' };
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
      if (state.contentsLag > 0) { state.contentsLag -= 1; return route.fulfill(jsonOk(state.staleRoot)); }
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
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      // The delete lands on "GitHub": remove every path the last
      // tree deleted (sha:null entries), advance HEAD, and arm ONE
      // stale contents read (real GitHub read lag after a write).
      const deleted = (counters.treeBodies[counters.treeBodies.length - 1]?.tree || []).filter((e) => e.sha === null).map((e) => e.path);
      state.staleRoot = azrRootEntries(state);
      state.files = state.files.filter((f) => !deleted.includes(f.path));
      state.contentsLag = 1;
      state.head = body.sha || `head-azr-${counters.patchAttempts + 1}`;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    return route.fulfill(jsonErr(404));
  });
}
function azrInitialFiles() {
  return [
    { name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\nname = "azr"\n' },
    { name: 'LICENSE.md', path: 'Azr-0.1.10/LICENSE.md', size: 4563, text: 'MIT License\n' },
    { name: 'Procfile', path: 'Scs-main/Procfile', size: 22, text: 'web: npm start\n' },
    { name: 'arial.ttf', path: 'Scs-main/arial.ttf', size: 403800, text: 'fake-ttf-bytes' },
    { name: 'Scs-main.zip', path: 'Scs-main.zip', size: 229030, text: 'PK\0\0zip-bytes' },
  ];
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

// --- Scenario D: the PROVEN live sequence (test-azr-upload, 390px EN) ---
// Ground truth 2026-12-02 12:06–12:07 CET: her deletes ALL landed on
// GitHub ("Delete Azr-0.1.10" 11:59, "Delete github-manager" 12:03,
// "Delete github-manager.zip" 12:06) — the defect is purely the app's
// LATE sync. So: delete the Scs-main folder → the row must drop AT
// ONCE (even though the first re-fetch returns the pre-delete list —
// real GitHub read lag), with a clear success message and NO manual
// Refresh. Then delete Scs-main.zip right after → succeeds, never 422.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', files: azrInitialFiles(), contentsLag: 0, staleRoot: null };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeBodies: [], contentsDeletes: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHubAzr(page, state, counters);
  await openAzrRepo(page);
  check('D sync-seq: folder + ZIP + other rows present at first', (await nameCount(page, 'Scs-main')) === 1 && (await nameCount(page, 'Scs-main.zip')) === 1 && (await nameCount(page, 'Azr-0.1.10')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1);
  // Enter the folder, open its ••• menu, delete it.
  await page.locator('.gh-row', { hasText: 'Scs-main' }).first().click();
  await page.locator('.gh-row', { hasText: 'Procfile' }).waitFor({ timeout: 15000 });
  await page.locator('.gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: STR.deleteDirectory }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  check('D sync-seq: delete review lists the folder files (2)', (await page.locator('.gh-del-file').count()) === 2, `files=${await page.locator('.gh-del-file').count()}`);
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // Wait for the review to close (the commit lands, the app
  // navigates back to the parent list) BEFORE asserting anything:
  // while the review is open there are no .gh-row elements at all,
  // so a bare "row count is 0" check would pass vacuously.
  const delT0 = Date.now();
  for (let i = 0; i < 40; i++) {
    if ((await page.locator('.gh-del-review').count()) === 0 && (await page.locator('.gh-table').count()) > 0) break;
    await sleep(250);
  }
  // The folder row must drop AT ONCE — no manual Refresh — even
  // though the first re-fetch returns the stale pre-delete list.
  // Immediacy (her exact rule, 12:12 CET): the row is gone in the
  // SAME step as the successful delete — zero delay, not eventually,
  // not after a minute or two. Measured from the Commit click.
  let folderGone = false; let dirToast = false; let othersPresent = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.dirDeleted)) dirToast = true;
    folderGone = (await nameCount(page, 'Scs-main')) === 0;
    othersPresent = (await nameCount(page, 'Scs-main.zip')) === 1 && (await nameCount(page, 'Azr-0.1.10')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1;
    if (folderGone && dirToast && othersPresent) break;
    await sleep(250);
  }
  const delMs = Date.now() - delT0;
  check('D sync-seq: folder row + success message within 3s of Commit (immediate, not eventual)', folderGone && dirToast && delMs < 3000, `elapsed=${delMs}ms`);
  check('D sync-seq: success message "Directory deleted" shows at once', dirToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('D sync-seq: folder row gone AT ONCE (no manual Refresh, stale re-fetch)', folderGone, `Scs-main rows=${await nameCount(page, 'Scs-main')}`);
  check('D sync-seq: other rows still there (ZIP, Azr-0.1.10, Cargo.toml)', (await nameCount(page, 'Scs-main.zip')) === 1 && (await nameCount(page, 'Azr-0.1.10')) === 1 && (await nameCount(page, 'Cargo.toml')) === 1);
  check('D sync-seq: folder delete is 1 tree + 1 commit + 1 PATCH', counters.treePosts === 1 && counters.commitPosts === 1 && counters.patchAttempts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D sync-seq: folder genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path.startsWith('Scs-main/')), state.files.map((f) => f.path).join(','));
  let bodyText = await page.locator('body').innerText();
  check('D sync-seq: no 422 anywhere after the folder delete', !/422/.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  // Re-enter the repo (fresh fetch) — the folder must STILL be gone
  // (the fresh list confirms the delete; it was not just hidden).
  await page.getByRole('button', { name: STR.home }).click().catch(() => {});
  await page.waitForSelector('.repo-card', { timeout: 15000 }).catch(() => {});
  await page.locator('.repo-card', { hasText: 'test-azr-upload' }).first().click().catch(() => {});
  await page.waitForSelector('.gh-table', { timeout: 15000 }).catch(() => {});
  await sleep(800);
  check('D sync-seq: folder STILL gone after re-entering the repo (fresh fetch confirms)', (await nameCount(page, 'Scs-main')) === 0);
  // Now delete the ZIP file right after, in the same repo — it must
  // succeed cleanly, never 422.
  await page.locator('.gh-row', { hasText: 'Scs-main.zip' }).first().click();
  await page.waitForSelector('.file-viewer', { timeout: 15000 });
  await sleep(400);
  await page.locator('.file-viewer button[aria-label="More file actions"]').click().catch(async () => {
    await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  });
  await page.getByRole('button', { name: STR.deleteFile }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // Wait for the review to close before asserting (see the folder
  // delete above — a bare row-count check would pass vacuously while
  // the review is open).
  const zipT0 = Date.now();
  for (let i = 0; i < 40; i++) {
    if ((await page.locator('.gh-del-review').count()) === 0 && (await page.locator('.gh-table').count()) > 0) break;
    await sleep(250);
  }
  let zipGone = false; let fileToast = false;
  for (let i = 0; i < 20; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.fileDeleted)) fileToast = true;
    if ((await nameCount(page, 'Scs-main.zip')) === 0) zipGone = true;
    if (zipGone && fileToast) break;
    await sleep(250);
  }
  const zipMs = Date.now() - zipT0;
  check('D sync-seq: ZIP row + success message within 3s of Commit (immediate, not eventual)', zipGone && fileToast && zipMs < 3000, `elapsed=${zipMs}ms`);
  check('D sync-seq: ZIP delete shows "File deleted" at once', fileToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('D sync-seq: ZIP row gone AT ONCE (no manual Refresh)', zipGone, `Scs-main.zip rows=${await nameCount(page, 'Scs-main.zip')}`);
  check('D sync-seq: ZIP delete is a second 1 tree + 1 commit + 1 PATCH', counters.treePosts === 2 && counters.commitPosts === 2 && counters.patchAttempts === 2, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check('D sync-seq: ZIP genuinely gone from the repo (GitHub state)', !state.files.some((f) => f.path === 'Scs-main.zip'), state.files.map((f) => f.path).join(','));
  bodyText = await page.locator('body').innerText();
  check('D sync-seq: no 422 anywhere after the ZIP delete', !/422/.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Scenario E: second delete of an already-gone folder (390px EN) ---
// The review opens from a render-time plan; before Commit, the
// folder vanishes from GitHub (the earlier operation did it). Commit
// must show a plain already-deleted state, ZERO writes, never a 422.
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'head-azr-1', files: azrInitialFiles(), contentsLag: 0, staleRoot: null };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, treeBodies: [], contentsDeletes: 0 };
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
  // The folder vanishes from GitHub BEFORE Commit is pressed (the
  // earlier operation already deleted it).
  state.files = state.files.filter((f) => !f.path.startsWith('Azr-0.1.10/'));
  await page.getByRole('button', { name: 'Commit changes' }).click();
  let alreadyToast = false; let reviewClosed = false;
  for (let i = 0; i < 16; i++) {
    const toasts = await page.evaluate(() => window.__toasts || []);
    if (toasts.includes(STR.alreadyDeleted)) alreadyToast = true;
    if ((await page.locator('.gh-del-review').count()) === 0) { reviewClosed = true; break; }
    await sleep(250);
  }
  check('E already-deleted: review closes (treated as done, not an error page)', reviewClosed);
  check('E already-deleted: plain "already deleted" message shows', alreadyToast, (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '(no toast seen)');
  check('E already-deleted: ZERO writes (no tree/commit/PATCH/Contents)', counters.treePosts + counters.commitPosts + counters.patchAttempts + counters.contentsDeletes === writesBefore, `writes=${counters.treePosts + counters.commitPosts + counters.patchAttempts + counters.contentsDeletes} before=${writesBefore}`);
  check('E already-deleted: folder row gone from the list', (await nameCount(page, 'Azr-0.1.10')) === 0);
  const bodyText = await page.locator('body').innerText();
  check('E already-deleted: no 422 anywhere', !/422/.test(bodyText), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the seed-failure guard text', bundle.includes('no commit was created for the first file'));
  check('bundle contains the plural PATCH path git/refs/heads', bundle.includes('git/refs/heads'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY23: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
