// Round 18 headless verification — run: node verify18.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app's real delete flow (file viewer -> Delete file ->
// staged review -> Commit changes) against a STRICT mock GitHub (like
// real GitHub): PATCH to the singular /git/ref/... path -> 404, PATCH to
// the plural /git/refs/... path -> 200. The delete must succeed and the
// app must never attempt the singular PATCH. Mocked GitHub only: no
// network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3003';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });
const jsonErr = (s) => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: 'Not Found' }) });
const NOW = Date.now();
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120)];
const mockRepo = mockRepos[1];
const mockCommit = [{ sha: 'abc123', commit: { message: 'init', author: { name: 'tester', date: new Date(NOW - 3600000).toISOString() } }, author: { login: 'tester' } }];
const mockTree = { tree: [{ path: 'Cargo.toml', type: 'blob', size: 528, sha: 'c1' }, { path: 'README.md', type: 'blob', size: 100, sha: 'd1' }] };
const b64 = (s) => Buffer.from(s).toString('base64');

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

// Strict mock: singular PATCH -> 404 (real GitHub), plural PATCH -> 200.
function mockGitHub(page, counters) {
  // Round 25: the ref is stateful — a successful PATCH moves it to
  // the new commit, so the app's post-PATCH verification reads the
  // moved ref back (as real GitHub does).
  let refSha = 'headsha';
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/golden-orchard' && m === 'GET') return route.fulfill(jsonOk(mockRepo));
    if (p === '/repos/tester/golden-orchard/git/ref/heads/main' && m === 'GET') return route.fulfill(jsonOk({ object: { sha: refSha } }));
    if (p === '/repos/tester/golden-orchard/git/commits/headsha') return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') return route.fulfill(jsonOk(mockTree));
    if (p.includes('/commits') && m === 'GET') return route.fulfill(jsonOk(mockCommit));
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') return route.fulfill(jsonOk([{ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 }, { name: 'README.md', path: 'README.md', type: 'file', size: 100 }]));
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    if (p.endsWith('/git/trees') && m === 'POST') { counters.treePosts += 1; return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` })); }
    if (p.endsWith('/git/commits') && m === 'POST') { counters.commitPosts += 1; return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` })); }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') { counters.refMovesPlural += 1; const body = JSON.parse(route.request().postData() || '{}'); refSha = body.sha || refSha; return route.fulfill(jsonOk({ object: { sha: refSha } })); }
    if (p.includes('/git/ref/heads/') && m === 'PATCH') { counters.refMovesSingular += 1; return route.fulfill(jsonErr(404)); }
    return route.fulfill(jsonErr(404));
  });
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario E: delete Cargo.toml end-to-end in the real UI ---
{
  const counters = { treePosts: 0, commitPosts: 0, refMovesPlural: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: 'en', themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'ghp_testtoken10zM' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
  });
  await mockGitHub(page, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(400);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  const reviewTitle = await page.locator('.gh-del-title').textContent();
  check('E review: delete review opens for the file', (reviewTitle || '').includes('Deleting 1 file'), reviewTitle || '');
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // The toast lives 2.6s; poll for it, then wait for the review to close.
  let toastText = '';
  for (let i = 0; i < 10; i++) {
    const t = await page.locator('.toast').first().textContent().catch(() => '');
    if (t) { toastText = t; break; }
    await sleep(250);
  }
  await page.waitForSelector('.gh-del-review', { state: 'detached', timeout: 30000 });
  check('E delete: toast says "File deleted"', toastText.includes('File deleted'), toastText || '(no toast seen)');
  check('E delete: 1 tree POST + 1 commit POST', counters.treePosts === 1 && counters.commitPosts === 1, `trees=${counters.treePosts} commits=${counters.commitPosts}`);
  check('E delete: ref moved via the PLURAL path (1x)', counters.refMovesPlural === 1, `plural=${counters.refMovesPlural}`);
  check('E delete: zero PATCH attempts to the singular path', counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  await ctx.close();
}

// --- Bundle contains the plural ref path ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the plural PATCH path git/refs/heads', bundle.includes('git/refs/heads'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY18: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
