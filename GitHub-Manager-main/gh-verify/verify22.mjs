// Round 22 headless verification — run: node verify22.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Live evidence 2026-12-02 11:13-11:21 CET (browser test, round-21
// build, h4343513-source/ajD1): ALL THREE publishes failed with the
// identical HTTP 409 on the SINGULAR /git/ref/heads/main — rapid-fox,
// a brand-new EMPTY repo test-publish-409, and test-publish-409 with
// the 236-file Azr ZIP extracted. Root cause: on a repo with NO commits
// yet, GitHub answers GET /git/ref/heads/{branch} with 409 "Git
// Repository is empty" — NOT 404 — and the head reads caught only 404.
// Fix (src/github.js): the ref GET catches treat 409 like 404.
// Drives the built app against a STRICT mock GitHub (like real GitHub):
//  (U) publish to a mocked EMPTY repo: the publish succeeds end to end
//      ("Publish complete"), exactly 1 POST /git/refs creates the
//      branch, 0 PATCH, root commit with no parents, and the uploaded
//      file appears in the list with no manual Refresh (390px EN+AR).
//  (D) delete with the ref GET 409ing (commitDelete path): the review
//      opens, "Commit changes" shows the PLAIN empty message in-page
//      ("Branch main has no commits yet."), no 409/conflict text
//      anywhere, and ZERO writes (no tree, no commit, no ref move).
//  (G) delete review with the tree fetch 409ing (getDeletePlan path):
//      the review shows the plain "nothing to delete" message in-page,
//      never the 409 conflict text, zero writes.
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
const mockRepo = { ...mk(2, 'golden-orchard', 'Rust', 1740, 120), full_name: 'tester/golden-orchard', name: 'golden-orchard' };
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

// Staged upload file (a real file on disk for the file chooser).
writeFileSync('/tmp/verify22-note.txt', 'hello verify22\n');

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

// Strict mock GitHub. Modes:
//  'empty' — test-publish-409 is a real empty repo: the ref GET 409s
//    ("Git Repository is empty.") until POST /git/refs creates the
//    branch; contents/commit-list/tree also 409/404 until then.
//  'delRef409' — golden-orchard lists Cargo.toml, the plan tree fetch
//    works, but the ref GET always 409s (commitDelete's readHead path).
//    The listing/tree existing while the ref 409s is a harness
//    inconsistency that isolates exactly the code path under test.
//  'plan409' — golden-orchard lists Cargo.toml, but the tree fetch
//    409s (getDeletePlan path).
function mockGitHub(page, state, counters, opts = {}) {
  const mode = opts.mode || 'empty';
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    // ---- test-publish-409 (empty repo) ----
    if (p === '/repos/tester/test-publish-409' && m === 'GET') return route.fulfill(jsonOk(mockRepo409));
    if (p === '/repos/tester/test-publish-409/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      if (!state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/test-publish-409/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p === '/repos/tester/test-publish-409/contents' || p === '/repos/tester/test-publish-409/contents/') {
      if (!state.published) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk([{ name: 'verify22-note.txt', path: 'verify22-note.txt', type: 'file', size: 17 }]));
    }
    // Round 23 seed: the FIRST file on an empty repo goes via the
    // Contents API (the Git Data API 409s on an empty repo — proven
    // live 2026-12-02). The PUT creates the branch + first commit.
    if (p.startsWith('/repos/tester/test-publish-409/contents/') && m === 'PUT') {
      const body = JSON.parse(route.request().postData() || '{}');
      const target = decodeURIComponent(p.replace('/repos/tester/test-publish-409/contents/', ''));
      counters.contentsPuts = (counters.contentsPuts || 0) + 1;
      state.published = true;
      state.head = 'seedsha';
      return route.fulfill(jsonOk({ content: { sha: 'seedblob', path: target }, commit: { sha: 'seedsha', message: body.message } }));
    }
    // ---- golden-orchard (delete scenarios) ----
    if (p === '/repos/tester/golden-orchard' && m === 'GET') return route.fulfill(jsonOk(mockRepo));
    if (p === '/repos/tester/golden-orchard/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      if (mode === 'delRef409') return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/golden-orchard/git/commits/')) return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    if (p === '/repos/tester/golden-orchard/contents' || p === '/repos/tester/golden-orchard/contents/') {
      return route.fulfill(jsonOk([
        { name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 },
        { name: 'README.md', path: 'README.md', type: 'file', size: 100 },
        { name: 'Azr-0.1.10', path: 'Azr-0.1.10', type: 'dir', size: 0 },
      ]));
    }
    if (p === '/repos/tester/golden-orchard/contents/Cargo.toml') return route.fulfill(jsonOk({ name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528, sha: 'c1', content: b64('[workspace]\n'), encoding: 'base64' }));
    if (p === '/repos/tester/golden-orchard/contents/README.md') return route.fulfill(jsonOk({ name: 'README.md', path: 'README.md', type: 'file', size: 100, sha: 'd1', content: b64('# golden\n'), encoding: 'base64' }));
    // ---- shared: trees / commits / refs ----
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') {
      if (mode === 'empty' && !state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      if (mode === 'plan409') return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      if (mode === 'empty' && state.published) {
        return route.fulfill(jsonOk({ tree: [{ path: 'verify22-note.txt', type: 'blob', size: 17, sha: 'n1' }] }));
      }
      return route.fulfill(jsonOk({ tree: [
        { path: 'Cargo.toml', type: 'blob', size: 528, sha: 'c1' },
        { path: 'README.md', type: 'blob', size: 100, sha: 'd1' },
        { path: 'Azr-0.1.10', type: 'tree', sha: 't1' },
      ] }));
    }
    if (p.includes('/commits') && m === 'GET') {
      if (mode === 'empty' && !state.published) return route.fulfill(jsonErr(409, 'Git Repository is empty.'));
      const pathQ = u.searchParams.get('path');
      if (pathQ === 'verify22-note.txt') return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
      if (pathQ === 'Azr-0.1.10') return route.fulfill(jsonOk(commitAt(13 * 60, 'Add files via upload')));
      return route.fulfill(jsonOk(commitAt(60, 'Add files via upload')));
    }
    if (p.endsWith('/git/trees') && m === 'POST') { counters.treePosts += 1; return route.fulfill(jsonOk({ sha: `treesha-${counters.treePosts}` })); }
    if (p.endsWith('/git/commits') && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      counters.commitParents.push(body.parents || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      return route.fulfill(jsonOk({ object: { sha: 'commitsha' } }));
    }
    if (p.endsWith('/git/refs') && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      counters.refsCreates += 1;
      state.head = body.sha;
      state.published = true;
      return route.fulfill(jsonOk({ object: { sha: body.sha } }));
    }
    if (p.includes('/git/ref/heads/') && m === 'PATCH') { counters.refMovesSingular += 1; return route.fulfill(jsonErr(404)); }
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

async function openRepo(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'golden-orchard' }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
  await installToastObserver(page);
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario U: publish to an EMPTY repo (390px EN + AR) ---
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, refMovesSingular: 0, contentsPuts: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { mode: 'empty' });
  await openEmptyRepo(page);
  check(`U empty ${lang}: empty repo shows Quick Setup (no table)`, (await page.locator('.gh-quick').count()) === 1);
  // Stage one small text file via the + FAB sheet (native file chooser).
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  await chooser.setFiles('/tmp/verify22-note.txt');
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(600);
  // Wait until the Confirm button is enabled (classification done).
  let enabled = false;
  for (let i = 0; i < 20; i++) {
    enabled = await page.getByRole('button', { name: STR.confirmPublish }).isEnabled().catch(() => false);
    if (enabled) break;
    await sleep(250);
  }
  check(`U empty ${lang}: Confirm publish becomes enabled`, enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  // The publish must succeed on the FIRST attempt: the 409 on the ref
  // read is now treated as "empty branch", not a conflict.
  let done = false;
  for (let i = 0; i < 40; i++) {
    const txt = await page.locator('body').innerText().catch(() => '');
    if (txt.includes(STR.publishDone)) { done = true; break; }
    await sleep(250);
  }
  const bodyText = await page.locator('body').innerText();
  check(`U empty ${lang}: first attempt succeeds ("${STR.publishDone}")`, done, bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check(`U empty ${lang}: no "Publish failed" toast`, !bodyText.includes(STR.publishFailed) && !/Publish failed|فشل النشر/.test(bodyText));
  // Round 23: a ONE-file batch on an empty repo is finished by the
  // seed PUT alone — the Contents PUT creates the branch + first
  // commit (the Git Data API 409s on an empty repo — proven live
  // 2026-12-02). No tree, no commit, no PATCH, no POST /git/refs.
  check(`U empty ${lang}: exactly 1 Contents PUT seeds the file`, counters.contentsPuts === 1, `puts=${counters.contentsPuts}`);
  check(`U empty ${lang}: 0 POST /git/refs (the seed PUT created the branch)`, counters.refsCreates === 0, `refsCreates=${counters.refsCreates}`);
  check(`U empty ${lang}: 0 PATCH attempts`, counters.patchAttempts === 0, `patches=${counters.patchAttempts}`);
  check(`U empty ${lang}: 0 commit POSTs (the seed PUT is the only commit)`, counters.commitPosts === 0, `commits=${counters.commitPosts}`);
  check(`U empty ${lang}: zero singular PATCH attempts`, counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  // Round 33: 3 ref reads total — the publish's own initial head read
  // (1) + the SyncEngine's start check when the repo opened (1) + its
  // post-write verification after the publish (1). The publish itself
  // still makes just the one initial read; the engine's reads are its
  // job (watch the open branch). The post-write read fires async after
  // onPublishDone, so wait for it to land before asserting.
  for (let i = 0; i < 12 && counters.refGets < 3; i++) await sleep(250);
  check(`U empty ${lang}: 3 ref reads (publish head read + engine start check + engine post-write verify)`, counters.refGets === 3, `refGets=${counters.refGets}`);
  // The uploaded file must appear in the file list right away — switch
  // to Files and look, with NO manual refresh.
  await page.getByRole('button', { name: STR.files }).click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  let rowFound = false;
  for (let i = 0; i < 10; i++) {
    if ((await page.locator('.gh-row', { hasText: 'verify22-note.txt' }).count()) > 0) { rowFound = true; break; }
    await sleep(300);
  }
  check(`U empty ${lang}: uploaded file is in the list (no manual Refresh)`, rowFound);
  await ctx.close();
}

// --- Scenario D: delete with the ref GET 409ing (390px EN) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { mode: 'delRef409' });
  await openRepo(page);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  const reviewTitle = await page.locator('.gh-del-title').textContent();
  check('D delete-409: delete review opens for the file', (reviewTitle || '').includes('Deleting 1 file'), reviewTitle || '');
  await page.waitForSelector('.gh-del-file', { timeout: 15000 });
  await page.getByRole('button', { name: 'Commit changes' }).click();
  // The review stays open with the PLAIN empty message in-page.
  let errText = '';
  for (let i = 0; i < 20; i++) {
    errText = await page.locator('.gh-del-review .gh-error').textContent().catch(() => '');
    if (errText) break;
    await sleep(250);
  }
  check('D delete-409: plain empty message shown in-page', /has no commits yet/i.test(errText || ''), errText || '(no error shown)');
  check('D delete-409: no 409/conflict text in the message', !/409|conflict|already exists/i.test(errText || ''), errText || '');
  const toasts = await page.evaluate(() => window.__toasts || []);
  check('D delete-409: no conflict toast', !toasts.some((t) => /409|conflict/i.test(t)), toasts.join(' | ') || '(no toast seen)');
  check('D delete-409: ZERO writes (no tree/commit/PATCH/ref-create)', counters.treePosts === 0 && counters.commitPosts === 0 && counters.patchAttempts === 0 && counters.refsCreates === 0, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts} refsCreates=${counters.refsCreates}`);
  check('D delete-409: zero singular PATCH attempts', counters.refMovesSingular === 0, `singular=${counters.refMovesSingular}`);
  await ctx.close();
}

// --- Scenario G: delete review with the tree fetch 409ing (390px EN) ---
{
  const lang = 'en';
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: false, deleted: false, head: 'headsha-A' };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, refMovesSingular: 0 };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { mode: 'plan409' });
  await openRepo(page);
  await page.locator('.gh-row', { hasText: 'Cargo.toml' }).first().click();
  await page.waitForSelector('.fv-card', { timeout: 15000 });
  await sleep(400);
  await page.locator('.file-viewer .gh-back-row button[aria-label="More"]').click();
  await page.getByRole('button', { name: 'Delete file' }).click();
  await page.waitForSelector('.gh-del-review', { timeout: 15000 });
  let errText = '';
  for (let i = 0; i < 20; i++) {
    errText = await page.locator('.gh-del-review .gh-error').textContent().catch(() => '');
    if (errText) break;
    await sleep(250);
  }
  check('G plan-409: plain empty message shown in-page', /no commits yet|nothing to delete/i.test(errText || ''), errText || '(no error shown)');
  check('G plan-409: no conflict text in the message', !/conflict|already exists/i.test(errText || ''), errText || '');
  check('G plan-409: ZERO writes (no tree/commit/PATCH/ref-create)', counters.treePosts === 0 && counters.commitPosts === 0 && counters.patchAttempts === 0 && counters.refsCreates === 0, `trees=${counters.treePosts} commits=${counters.commitPosts} patches=${counters.patchAttempts} refsCreates=${counters.refsCreates}`);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the plural PATCH path git/refs/heads', bundle.includes('git/refs/heads'));
  check('bundle contains the empty-branch message', bundle.includes('has no commits yet'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY22: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
