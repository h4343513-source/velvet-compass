// Round 17 headless verification — copy to gh-verify/ and run: node verify17.mjs
// Prerequisite: `npm run build` in github-manager/ first (needs the user's
// go-ahead — execution-risk check on the project's package.json postinstall
// hook). Playwright chromium at the path below (as in verify16.mjs).
//
// Scenario A — retry works in the real UI: blob POSTs abort twice with a
//   network failure, the first tree POST answers 500, then everything
//   succeeds. One commit, one ref move, job Done, no "Failed to fetch"
//   stamped on every line.
// Scenario B — Account shows the stored token's last 4 only
//   ("ghp_…10zM"), never the full token.
// Scenario C — one 101 MB file fails ALONE (named + sized) while a small
//   file publishes in the same commit (round 24: cap is 100 MiB).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';
import { join } from 'node:path';

const BASE = 'http://localhost:3003';
const PROJ = projectDir();
const TEST_UPLOAD = join(PROJ, '..', 'test-upload.txt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s) => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: 'x' }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120)];
const mockRepo = mockRepos[1];
const mockCommit = [{ sha: 'abc123', commit: { message: 'init', author: { name: 'tester', date: new Date(NOW - 3600000).toISOString() } }, author: { login: 'tester' } }];
const mockTree = { tree: [{ path: 'Cargo.toml', type: 'blob', size: 528, sha: 'c1' }, { path: 'README.md', type: 'blob', size: 100, sha: 'd1' }] };
const b64 = (s) => Buffer.from(s).toString('base64');

// Fixtures: a small binary file (invalid UTF-8 -> blob POST path) and a
// 101 MB binary (over the 100 MiB single-file cap — round 24).
writeFileSync('/tmp/verify17-blob.bin', Buffer.from([0, 1, 2, 255, 254, 0, 10, 13, 200, 201, ...Array.from({ length: 290 }, (_, i) => i % 251)]));
writeFileSync('/tmp/verify17-big.bin', Buffer.alloc(101 * 1024 * 1024));

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3003' }, stdio: 'ignore' });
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

// Counters shared with the route handler (fresh object per scenario).
function mockGitHub(page, counters, scenario) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/golden-orchard' && m === 'GET') return route.fulfill(jsonOk(mockRepo));
    if (p === '/repos/tester/golden-orchard/git/ref/heads/main' && m === 'GET') return route.fulfill(jsonOk({ object: { sha: 'headsha' } }));
    if (p === '/repos/tester/golden-orchard/git/commits/headsha') return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') return route.fulfill(jsonOk(mockTree));
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(mockCommit));
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') return route.fulfill(jsonOk([{ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 }, { name: 'README.md', path: 'README.md', type: 'file', size: 100 }]));
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    if (p.endsWith('/git/blobs') && m === 'POST') {
      counters.blobPosts += 1;
      if (scenario === 'retry' && counters.blobPosts <= 2) return route.abort('failed'); // network failure, twice
      return route.fulfill(jsonOk({ sha: `blobsha-${counters.blobPosts}` }));
    }
    if (p.endsWith('/git/trees') && m === 'POST') {
      counters.treePosts += 1;
      if (scenario === 'retry' && counters.treePosts === 1) return route.fulfill(jsonErr(500));
      return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` }));
    }
    if (p.endsWith('/git/commits') && m === 'POST') { counters.commitPosts += 1; return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` })); }
    // Round 18: strict like real GitHub — the PATCH target must be the
    // PLURAL /git/refs/... path. Singular PATCH -> 404 (the old bug).
    if (p.includes('/git/refs/heads/') && m === 'PATCH') { counters.refMoves += 1; return route.fulfill(jsonOk({ object: { sha: 'commitsha' } })); }
    if (p.includes('/git/ref/heads/') && m === 'PATCH') { counters.singularRefPatches = (counters.singularRefPatches || 0) + 1; return route.fulfill(jsonErr(404)); }
    if (p.endsWith('/git/refs') && m === 'POST') { counters.refMoves += 1; return route.fulfill(jsonOk({})); }
    return route.fulfill(jsonErr(404));
  });
}

async function openApp(browser, counters, scenario, { width = 390, height = 844 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: 'en', themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'ghp_testtoken10zM' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  });
  // The mock MUST be registered before navigation: the first load
  // already calls GET /user and GET /user/repos.
  await mockGitHub(page, counters, scenario);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  return { ctx, page };
}

// Stage files from the file viewer (as in verify16), then open the repo.
async function stageFromViewer(page, files) {
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(400);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  for (const f of files) {
    await page.setInputFiles('input[type="file"] >> nth=0', f);
    await page.waitForSelector('.uc-row', { timeout: 15000 });
    await sleep(300);
  }
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
}

async function confirmPublish(page) {
  await page.getByRole('button', { name: /Confirm publish/ }).click();
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario A: retries in the real UI ---
{
  const counters = { blobPosts: 0, treePosts: 0, commitPosts: 0, refMoves: 0 };
  const { ctx, page } = await openApp(browser, counters, 'retry');
  await stageFromViewer(page, ['/tmp/verify17-blob.bin', TEST_UPLOAD]);
  const rows = await page.locator('.uc-row').count();
  check('A staged: 2 files in the review (binary + text)', rows === 2, `rows=${rows}`);
  await confirmPublish(page);
  await page.waitForSelector('.js-done', { timeout: 60000 });
  const jobText = await page.locator('.job-card').first().textContent();
  check('A retry: job Done after blob aborts + tree 500', !!jobText, jobText?.slice(0, 120) || '');
  check('A retry: no "Failed to fetch" stamped on the job', !jobText?.includes('Failed to fetch'), jobText?.slice(0, 200) || '');
  check('A retry: blob POSTed 3 times (2 aborts + success)', counters.blobPosts === 3, `blobPosts=${counters.blobPosts}`);
  check('A retry: tree POSTed twice (1x 500 + success)', counters.treePosts === 2, `treePosts=${counters.treePosts}`);
  check('A retry: exactly 1 commit + 1 ref move', counters.commitPosts === 1 && counters.refMoves === 1, `commits=${counters.commitPosts} refs=${counters.refMoves}`);

  // --- Scenario B: Account shows last-4 only ---
  await page.getByRole('button', { name: 'Account' }).click();
  await page.waitForSelector('.account-screen', { timeout: 10000 });
  const bodyText = await page.evaluate(() => document.body.innerText);
  check('B token hint: Account shows "ghp_…10zM"', bodyText.includes('ghp_…10zM'));
  check('B token hint: full token never appears in the page', !bodyText.includes('ghp_testtoken10zM'));
  await ctx.close();
}

// --- Scenario C: one 101 MB file fails alone, the small file publishes ---
// (Round 24: cap is 100 MiB; 1-of-2 failed → PARTIAL header with counts.)
{
  const counters = { blobPosts: 0, treePosts: 0, commitPosts: 0, refMoves: 0 };
  const { ctx, page } = await openApp(browser, counters, 'clean');
  await stageFromViewer(page, [TEST_UPLOAD, '/tmp/verify17-big.bin']);
  const rows = await page.locator('.uc-row').count();
  check('C staged: 2 files in the review (text + 101 MB)', rows === 2, `rows=${rows}`);
  await confirmPublish(page);
  await page.waitForSelector('.job-status.js-partial', { timeout: 120000 });
  const jobText = await page.locator('.job-card').first().textContent();
  check('C oversized: header shows partial counts, not blanket Failed', jobText?.includes('1 published · 1 failed') || false, jobText?.slice(0, 300) || '');
  check('C oversized: failed line names the big file', jobText?.includes('verify17-big.bin') || false, jobText?.slice(0, 300) || '');
  check('C oversized: failed line names its size', jobText?.includes('101.0 MB') || false, jobText?.slice(0, 300) || '');
  check('C oversized: small file published in 1 commit + 1 ref', counters.commitPosts === 1 && counters.refMoves === 1, `commits=${counters.commitPosts} refs=${counters.refMoves}`);
  check('C oversized: no blob POST for the big file', counters.blobPosts === 0, `blobPosts=${counters.blobPosts}`);
  await ctx.close();
}

// --- Scenario D: a stale session-restore must not clobber a fresh login ---
// ROOT CAUSE of the "app sends the wrong token" writes: the mount
// effect's getUser(oldToken) promise had no staleness guard — if it
// resolved after a logout + login with a new token, enterApp(oldToken)
// silently replaced the fresh login's token (reads still work, every
// write 404s). The fix ignores a restore resolution once localStorage
// no longer holds that token. Here the OLD token's /user is delayed
// 3s; the NEW login completes first; the stale resolution must change
// nothing. Tokens here are fake test values, never real tokens.
async function openAppStale(browser, { rejectOld = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: 'en', themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'ghp_oldtokenAAAA' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  });
  await page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname;
    const auth = (route.request().headers()['authorization']) || '';
    if (p === '/user') {
      if (auth.includes('ghp_oldtokenAAAA')) {
        await sleep(3000);
        if (rejectOld) return route.fulfill(jsonErr(401));
        return route.fulfill(jsonOk(mockUser));
      }
      return route.fulfill(jsonOk(mockUser));
    }
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    return route.fulfill(jsonErr(404));
  });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}
async function loginFresh(page, token) {
  // The app starts on the phone-grid launcher; open the GitHub Manager
  // login from there. This must happen BEFORE the delayed stale restore
  // (3s) resolves, so the fresh login is in place first.
  await page.getByRole('button', { name: 'GitHub Manager' }).click();
  await page.waitForSelector('.token-card input', { timeout: 10000 });
  await page.locator('.token-card input').fill(token);
  await page.getByRole('button', { name: 'Sign in with GitHub' }).click();
  await page.waitForSelector('.repo-card', { timeout: 15000 });
}
{
  // D1: stale restore RESOLVES late — fresh login must survive it.
  const { ctx, page } = await openAppStale(browser, { rejectOld: false });
  await loginFresh(page, 'ghp_newtoken10zM');
  await sleep(4500); // let the 3s-delayed stale restore resolve
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('ghm.auth.v1') || '{}').token);
  check('D stale-resolve: localStorage still holds the NEW token', stored === 'ghp_newtoken10zM', `stored=${stored}`);
  await page.getByRole('button', { name: 'Account' }).click();
  await page.waitForSelector('.account-screen', { timeout: 10000 });
  const bodyText = await page.evaluate(() => document.body.innerText);
  check('D stale-resolve: Account shows the NEW token last-4', bodyText.includes('ghp_…10zM'));
  check('D stale-resolve: Account does NOT show the OLD token last-4', !bodyText.includes('ghp_…AAAA'));
  await ctx.close();
}
{
  // D2: stale restore REJECTS late — it must not wipe the fresh login.
  const { ctx, page } = await openAppStale(browser, { rejectOld: true });
  await loginFresh(page, 'ghp_newtoken10zM');
  await sleep(4500);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('ghm.auth.v1') || '{}').token);
  check('D stale-reject: localStorage still holds the NEW token', stored === 'ghp_newtoken10zM', `stored=${stored}`);
  const onDashboard = await page.locator('.repo-card').count();
  check('D stale-reject: still on the dashboard (not kicked to login)', onDashboard > 0, `cards=${onDashboard}`);
  await page.getByRole('button', { name: 'Account' }).click();
  await page.waitForSelector('.account-screen', { timeout: 10000 });
  const bodyText = await page.evaluate(() => document.body.innerText);
  check('D stale-reject: Account shows the NEW token last-4', bodyText.includes('ghp_…10zM'));
  await ctx.close();
}

// --- Bundle contains the round-17 strings ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the network-failure message', bundle.includes('Network error — '));
  check('bundle contains the too-large message', bundle.includes('is too large for GitHub'));
  check('bundle contains the token-in-use label', bundle.includes('Token in use'));
  check('bundle contains the Arabic token-in-use label', bundle.includes('التوكن المستخدم'));
  check('bundle contains the save-failed message', bundle.includes('could not be saved on this device'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY17: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
