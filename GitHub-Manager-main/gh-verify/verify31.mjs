// Round 31 headless verification — run: node verify31.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT branch-aware mock GitHub
// for the selected-branch upload fix:
//  The repo tester/test-azr-upload has TWO branches: main
//  (head-main; Cargo.toml, README.md) and dev (head-dev;
//  dev-note.txt). The app must classify AND publish against the
//  branch the user SELECTED in the BranchPicker — never the default.
//  (D1) LIVE BUG (ChatGPT V29 review, verified in code): pick 'dev',
//      stage a file, publish — the classification tree fetch, the
//      ref read, the tree batch base, the commit parent AND the PATCH
//      must ALL be dev; nothing may touch main. The file must then
//      appear in dev's file list.
//  (D2) Default branch still works: stay on main, stage, publish —
//      PATCH to refs/heads/main, commit parent head-main.
//  (D3) Destination FROZEN at staging: stage on 'dev', switch the
//      repo view to 'main', publish from the Upload Centre — the
//      PATCH must STILL go to dev (the queue belongs to its staged
//      destination, not to the branch the user browsed to afterwards).
//  (D4) 403 secondary rate limit in the LIVE app: the mock answers
//      the first ref GET with 403 + Retry-After: 1 — the publish must
//      wait and retry (not fail fast as `forbidden`), then succeed.
//      A second scenario answers 403 WITHOUT Retry-After — the
//      publish must fail fast with the forbidden message and ZERO
//      blobs/trees/commits attempted.
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3007';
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

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3007' }, stdio: 'ignore' });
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

// --- Branch-aware mock state ---
function freshState() {
  return {
    heads: { main: 'head-main', dev: 'head-dev' },
    files: {
      main: [{ name: 'Cargo.toml', path: 'Cargo.toml', size: 528, text: '[package]\n' }, { name: 'README.md', path: 'README.md', size: 100, text: '# test\n' }],
      dev: [{ name: 'dev-note.txt', path: 'dev-note.txt', size: 9, text: 'dev note\n' }],
    },
  };
}
function treeOf(state, nameOrSha) {
  if (state.files[nameOrSha]) return state.files[nameOrSha];
  for (const [br, head] of Object.entries(state.heads)) if (head === nameOrSha) return state.files[br];
  return null;
}
function rootEntries(state, br) {
  return state.files[br].map((f) => ({ name: f.name, path: f.path, type: 'file', size: f.size }));
}

function mockGitHub(page, state, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/test-azr-upload' && m === 'GET') return route.fulfill(jsonOk(mockRepoAzr));
    if (p === '/repos/tester/test-azr-upload/branches' && m === 'GET') return route.fulfill(jsonOk([{ name: 'main' }, { name: 'dev' }]));
    if (p === '/repos/tester/test-azr-upload/tags' && m === 'GET') return route.fulfill(jsonOk([]));
    if (p === '/repos/tester/test-azr-upload/git/ref/heads/main' && m === 'GET') {
      counters.refGets.main += 1;
      if (counters.ref403NoRetry) return route.fulfill(jsonErr(403, 'Resource not accessible by integration'));
      return route.fulfill(jsonOk({ object: { sha: state.heads.main } }));
    }
    if (p === '/repos/tester/test-azr-upload/git/ref/heads/dev' && m === 'GET') {
      counters.refGets.dev += 1;
      return route.fulfill(jsonOk({ object: { sha: state.heads.dev } }));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'tree-' + p.split('/').pop() } }));
    if (p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      const name = decodeURIComponent(p.split('/git/trees/')[1]);
      const tree = treeOf(state, name);
      if (!tree) return route.fulfill(jsonErr(404));
      const br = state.files[name] ? name : Object.keys(state.heads).find((b) => state.heads[b] === name);
      if (br) counters.treeGets[br] = (counters.treeGets[br] || 0) + 1;
      return route.fulfill(jsonOk({ tree: tree.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: 'n1', size: f.size })) }));
    }
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    if (p === '/repos/tester/test-azr-upload/contents' && m === 'GET') {
      const br = u.searchParams.get('ref') || 'main';
      counters.contentsGets[br] = (counters.contentsGets[br] || 0) + 1;
      return route.fulfill(jsonOk(rootEntries(state, br)));
    }
    if (p.startsWith('/repos/tester/test-azr-upload/contents/') && m === 'GET') {
      const br = u.searchParams.get('ref') || 'main';
      const target = decodeURIComponent(p.replace('/repos/tester/test-azr-upload/contents/', ''));
      const f = state.files[br]?.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.name, path: f.path, type: 'file', size: f.size, sha: 'f1', content: b64(f.text), encoding: 'base64' }));
    }
    if (p.endsWith('/git/blobs') && m === 'POST') { counters.blobPosts += 1; return route.fulfill(jsonOk({ sha: 'blob-new' })); }
    if (p.endsWith('/git/trees') && m === 'POST') {
      counters.treePosts += 1;
      counters.treeBodies.push(JSON.parse(route.request().postData() || '{}'));
      return route.fulfill(jsonOk({ sha: `tree-new-${counters.treePosts}` }));
    }
    if (p.endsWith('/git/commits') && m === 'POST') {
      counters.commitPosts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      return route.fulfill(jsonOk({ sha: `commit-new-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      const br = decodeURIComponent(p.split('/git/refs/heads/')[1]);
      counters.patchBranches.push(br);
      const body = JSON.parse(route.request().postData() || '{}');
      const lastTree = counters.treeBodies[counters.treeBodies.length - 1];
      for (const e of (lastTree?.tree || [])) {
        if (e.content != null) {
          const name = e.path.split('/').pop();
          const ex = state.files[br].find((f) => f.path === e.path);
          if (ex) { ex.text = e.content; ex.size = e.content.length; }
          else state.files[br].push({ name, path: e.path, size: e.content.length, text: e.content });
        }
      }
      state.heads[br] = body.sha || `head-${br}-${counters.patchBranches.length + 1}`;
      return route.fulfill(jsonOk({ object: { sha: state.heads[br] } }));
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
// Round 31 D4a: answer the FIRST main ref GET with 403 + Retry-After.
// PROVEN (probe403*.mjs, deleted after): page.route fulfill DROPS
// custom headers — a fulfilled 403 arrives in the page WITHOUT
// Retry-After, so the app (correctly) treats it as final. The only
// faithful way to deliver the header in the browser is an in-page
// fetch wrapper returning a real Response (headers survive there).
// The wrapper logs each interception to window.__ref403Log so the
// test can count attempts (the intercepted request never reaches the
// route handler, so the route counter alone would show only the retry).
async function installRef403Once(page) {
  await page.addInitScript(() => {
    window.__ref403Log = [];
    window.__ref403Armed = true;
    const origFetch = window.fetch.bind(window);
    window.fetch = async (url, init = {}) => {
      const u = typeof url === 'string' ? url : url.url;
      const method = (init.method || 'GET').toUpperCase();
      if (window.__ref403Armed && method === 'GET' && u.includes('/git/ref/heads/main')) {
        window.__ref403Armed = false;
        window.__ref403Log.push(u);
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
      }
      return origFetch(url, init);
    };
  });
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
const nameCount = (page, name) => page.locator('.gh-entry-name', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}$`) }).count();
async function pickBranch(page, name) {
  // The branch button shows the CURRENT branch — click whichever one exists.
  const mainBtn = page.locator('button.gh-btn', { hasText: 'main' });
  const devBtn = page.locator('button.gh-btn', { hasText: 'dev' });
  if ((await mainBtn.count()) > 0) await mainBtn.first().click();
  else await devBtn.first().click();
  await page.waitForSelector('.pick-item', { timeout: 15000 });
  await page.locator('.pick-item', { hasText: name }).first().click();
  await sleep(600);
}
async function stageFile(page, filePath) {
  await page.locator('input[type="file"]').first().setInputFiles(filePath);
  await page.waitForSelector('.uc-row', { timeout: 15000 });
}
async function waitConfirmEnabled(page, timeoutMs = 15000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    const btn = page.locator('.btn-primary').first();
    if ((await btn.count()) > 0 && await btn.isEnabled()) return true;
    await sleep(250);
  }
  return false;
}
async function waitUploadDone(page, timeoutMs = 30000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator('.uc-row').count()) === 0) return true;
    await sleep(250);
  }
  return false;
}
async function goFilesTab(page) {
  // Nav-scoped: getByRole(name 'Files') also matches other buttons;
  // the bottom nav is the only nav button with this text.
  await page.locator('nav button', { hasText: 'Files' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
}
async function goUploadTab(page) {
  // Nav-scoped: the repo ••• menu also has an "Upload files" button.
  await page.locator('nav button', { hasText: 'Upload' }).first().click();
  await page.waitForSelector('.uc-row', { timeout: 15000 });
  await sleep(300);
}

const STAGE_FILE = '/tmp/verify31-hello.txt';
writeFileSync(STAGE_FILE, 'hello dev\n');

const browser = await chromium.launch(chromiumLaunchOptions());

// ---------- D1: pick 'dev', stage, publish — everything must be dev ----------
{
  const state = freshState();
  const counters = { refGets: { main: 0, dev: 0 }, treeGets: {}, contentsGets: {}, blobPosts: 0, treePosts: 0, treeBodies: [], commitPosts: 0, commitParents: [], patchBranches: [] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockGitHub(page, state, counters);
  await seedPage(page, 'en');
  await openAzrRepo(page);
  await pickBranch(page, 'dev');
  const mainRefGetsAfterPick = counters.refGets.main;
  check('D1 branch switch: dev file list shows dev-note.txt (not Cargo.toml)', (await nameCount(page, 'dev-note.txt')) === 1 && (await nameCount(page, 'Cargo.toml')) === 0, `dev-note=${await nameCount(page, 'dev-note.txt')} cargo=${await nameCount(page, 'Cargo.toml')}`);
  check('D1 branch switch: file list was read with ref=dev', (counters.contentsGets.dev || 0) >= 1, `devContents=${counters.contentsGets.dev || 0}`);
  await stageFile(page, STAGE_FILE);
  check('D1 staged: Upload Centre shows the staged file', (await page.locator('.uc-row code', { hasText: 'verify31-hello.txt' }).count()) === 1);
  check('D1 classify: tree fetch went to trees/dev (never trees/main)', (counters.treeGets.dev || 0) >= 1 && (counters.treeGets.main || 0) === 0, `dev=${counters.treeGets.dev || 0} main=${counters.treeGets.main || 0}`);
  check('D1 classify: staged file labelled new (will be uploaded)', (await page.locator('.uc-status', { hasText: 'New — will be uploaded' }).count()) === 1);
  check('D1 confirm: button enables after classification', await waitConfirmEnabled(page));
  await page.locator('.btn-primary').first().click();
  check('D1 publish: completes, staged row leaves the review', await waitUploadDone(page));
  const toasts = await page.evaluate(() => window.__toasts || []);
  check('D1 publish: success toast shown', toasts.some((t) => t.includes('Publish complete')), `toasts=${JSON.stringify(toasts)}`);
  check('D1 publish: ref GET went to heads/dev only (no main read after the dev pick — the 1 main read before it is the engine start check on the then-open branch)', counters.refGets.dev >= 1 && counters.refGets.main === mainRefGetsAfterPick, `dev=${counters.refGets.dev} main=${counters.refGets.main} mainAfterPick=${mainRefGetsAfterPick}`);
  check('D1 publish: PATCH moved refs/heads/dev (not main)', counters.patchBranches.length === 1 && counters.patchBranches[0] === 'dev', `patched=${counters.patchBranches.join(',')}`);
  check('D1 publish: commit parent is the dev head', JSON.stringify(counters.commitParents[0]) === JSON.stringify(['head-dev']), `parents=${JSON.stringify(counters.commitParents[0])}`);
  check('D1 publish: tree batch built on the dev base tree', counters.treeBodies[0]?.base_tree === 'tree-head-dev', `base_tree=${counters.treeBodies[0]?.base_tree}`);
  check('D1 publish: tree batch carries the staged file with its content', (counters.treeBodies[0]?.tree || []).some((e) => e.path === 'verify31-hello.txt' && e.content === 'hello dev\n'), `entries=${JSON.stringify(counters.treeBodies[0]?.tree)}`);
  await goFilesTab(page);
  check('D1 landed: file visible in dev file list after publish', (await nameCount(page, 'verify31-hello.txt')) === 1);
  await page.close();
}

// ---------- D2: default branch still works ----------
{
  const state = freshState();
  const counters = { refGets: { main: 0, dev: 0 }, treeGets: {}, contentsGets: {}, blobPosts: 0, treePosts: 0, treeBodies: [], commitPosts: 0, commitParents: [], patchBranches: [] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockGitHub(page, state, counters);
  await seedPage(page, 'en');
  await openAzrRepo(page);
  await stageFile(page, STAGE_FILE);
  check('D2 classify on main: tree fetch went to trees/main', (counters.treeGets.main || 0) >= 1 && (counters.treeGets.dev || 0) === 0, `main=${counters.treeGets.main || 0} dev=${counters.treeGets.dev || 0}`);
  check('D2 confirm: button enables', await waitConfirmEnabled(page));
  await page.locator('.btn-primary').first().click();
  check('D2 publish: completes', await waitUploadDone(page));
  check('D2 publish: PATCH moved refs/heads/main', counters.patchBranches.length === 1 && counters.patchBranches[0] === 'main', `patched=${counters.patchBranches.join(',')}`);
  check('D2 publish: commit parent is the main head', JSON.stringify(counters.commitParents[0]) === JSON.stringify(['head-main']), `parents=${JSON.stringify(counters.commitParents[0])}`);
  await goFilesTab(page);
  check('D2 landed: file visible in main file list after publish', (await nameCount(page, 'verify31-hello.txt')) === 1);
  await page.close();
}

// ---------- D3: destination FROZEN at staging ----------
{
  const state = freshState();
  const counters = { refGets: { main: 0, dev: 0 }, treeGets: {}, contentsGets: {}, blobPosts: 0, treePosts: 0, treeBodies: [], commitPosts: 0, commitParents: [], patchBranches: [] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockGitHub(page, state, counters);
  await seedPage(page, 'en');
  await openAzrRepo(page);
  await pickBranch(page, 'dev');
  await stageFile(page, STAGE_FILE);
  check('D3 staged on dev: file in the review', (await page.locator('.uc-row code', { hasText: 'verify31-hello.txt' }).count()) === 1);
  // Go back to Files (still on dev), switch the repo view to 'main', then publish.
  await goFilesTab(page);
  check('D3 still on dev: list shows dev files before the switch', (await nameCount(page, 'dev-note.txt')) === 1 && (await nameCount(page, 'Cargo.toml')) === 0);
  await pickBranch(page, 'main');
  check('D3 switch to main: list shows main files again', (await nameCount(page, 'Cargo.toml')) === 1 && (await nameCount(page, 'dev-note.txt')) === 0);
  check('D3 switch to main: branch button now shows main', (await page.locator('button.gh-btn', { hasText: 'main' }).count()) >= 1);
  await goUploadTab(page);
  check('D3 staged file SURVIVES the branch switch (queue belongs to its staged destination)', (await page.locator('.uc-row code', { hasText: 'verify31-hello.txt' }).count()) === 1);
  check('D3 confirm: button enables', await waitConfirmEnabled(page));
  await page.locator('.btn-primary').first().click();
  check('D3 publish: completes', await waitUploadDone(page));
  check('D3 publish: PATCH STILL moved refs/heads/dev (frozen destination, not main)', counters.patchBranches.length === 1 && counters.patchBranches[0] === 'dev', `patched=${counters.patchBranches.join(',')}`);
  check('D3 publish: commit parent is still the dev head', JSON.stringify(counters.commitParents[0]) === JSON.stringify(['head-dev']), `parents=${JSON.stringify(counters.commitParents[0])}`);
  await page.close();
}

// ---------- D4: 403 secondary rate limit in the live app ----------
{
  // D4a: ref GET 403s ONCE with Retry-After: 1 — publish must wait, retry, succeed.
  const state = freshState();
  const counters = { refGets: { main: 0, dev: 0 }, treeGets: {}, contentsGets: {}, blobPosts: 0, treePosts: 0, treeBodies: [], commitPosts: 0, commitParents: [], patchBranches: [] };
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockGitHub(page, state, counters);
  await installRef403Once(page);
  await seedPage(page, 'en');
  await openAzrRepo(page);
  await stageFile(page, STAGE_FILE);
  check('D4a confirm: button enables', await waitConfirmEnabled(page));
  await page.locator('.btn-primary').first().click();
  check('D4a publish: completes DESPITE the 403+Retry-After on the ref read', await waitUploadDone(page, 45000));
  const ref403Log = await page.evaluate(() => window.__ref403Log || []);
  check('D4a publish: ref was retried after the rate limit (wrapper 403 once + route saw the retry)', ref403Log.length === 1 && counters.refGets.main >= 1, `wrapper403=${ref403Log.length} routeRefGets=${counters.refGets.main}`);
  check('D4a publish: PATCH still moved refs/heads/main', counters.patchBranches.length === 1 && counters.patchBranches[0] === 'main', `patched=${counters.patchBranches.join(',')}`);
  await page.close();

  // D4b: ref GET 403s WITHOUT Retry-After — round 35.3 treats a bare
  // 403 as transient ONCE (GitHub's docs: a secondary limit can show
  // as a bare 403): the publish waits ~60s, retries the ref read
  // once, and only then fails — ZERO writes, staged file stays.
  const state2 = freshState();
  const counters2 = { refGets: { main: 0, dev: 0 }, treeGets: {}, contentsGets: {}, blobPosts: 0, treePosts: 0, treeBodies: [], commitPosts: 0, commitParents: [], patchBranches: [], ref403NoRetry: true };
  const page2 = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockGitHub(page2, state2, counters2);
  await seedPage(page2, 'en');
  await openAzrRepo(page2);
  await stageFile(page2, STAGE_FILE);
  check('D4b confirm: button enables', await waitConfirmEnabled(page2));
  // Round 33: the engine's start check already read the main ref once
  // when the repo opened — snapshot it so this asserts the PUBLISH's
  // reads only.
  const mainBeforePublish = counters2.refGets.main;
  const tConfirm = Date.now();
  await page2.locator('.btn-primary').first().click();
  // Round 35.3: the first bare 403 is transient, so the forbidden
  // toast can only appear AFTER the ~60s wait + the one retry — the
  // toast's arrival (and its lateness) is the proof the retry fired.
  let toasts2 = [];
  let failed = false;
  for (let i = 0; i < 150; i++) {
    toasts2 = await page2.evaluate(() => window.__toasts || []);
    if (toasts2.some((t) => t.includes('403') || t.includes('refused'))) { failed = true; break; }
    await sleep(500);
  }
  const failedAfterMs = Date.now() - tConfirm;
  check('D4b publish: fails with the forbidden message (after the wait + one retry)', failed, `toasts=${JSON.stringify(toasts2)}`);
  check('D4b publish: the failure came only after the ~60s bare-403 wait (not fail-fast)', failedAfterMs >= 50000, `failedAfterMs=${failedAfterMs}`);
  check('D4b publish: ref was retried during the publish (main ref GETs after Confirm)', counters2.refGets.main - mainBeforePublish >= 2, `mainRefGets=${counters2.refGets.main} before=${mainBeforePublish}`);
  // (Exact-once is asserted at node level in test31 B2 — the engine's
  // 25s interval also reads the ref during the 60s wait, so the
  // browser counter cannot be exact here.)
  check('D4b publish: ZERO writes after the failed ref read (no blob/tree/commit/PATCH)', counters2.blobPosts === 0 && counters2.treePosts === 0 && counters2.commitPosts === 0 && counters2.patchBranches.length === 0, `blobs=${counters2.blobPosts} trees=${counters2.treePosts} commits=${counters2.commitPosts} patches=${counters2.patchBranches.length}`);
  check('D4b publish: staged file STAYS in the review for retry', (await page2.locator('.uc-row code', { hasText: 'verify31-hello.txt' }).count()) === 1);
  await page2.close();
}

// ---------- Bundle check ----------
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  check('B0 bundle: exactly one JS asset in the fresh build', assets.length === 1, `assets=${assets.join(',')}`);
  const bundle = readFileSync(`${PROJ}/dist/assets/${assets[0]}`, 'utf8');
  // esbuild minifies 3600000 to 36e5 — accept either spelling.
  check('B0 bundle: carries the round-34 Retry-After cap (3600000, minified as 36e5)', bundle.includes('3600000') || bundle.includes('36e5'), 'cap in bundle');
}

await browser.close();
server.kill();
console.log(`\nVERIFY31: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
