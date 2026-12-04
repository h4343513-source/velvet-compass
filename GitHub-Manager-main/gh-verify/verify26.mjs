// Round 26 headless verification — run: node verify26.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// LIVE EVIDENCE 2026-12-02 ~14:26 CET (her phone screenshot
// 43663_0_1n7b.png + direct API probes, throwaway repos, deleted after):
//   Azr-0.1.10.zip (30 MB) uploaded FINE (Done), while
//   RippleFiles-FileManager-main.zip (43.7 MB) failed with HTTP 422 on
//   POST /repos/h4343513-source/crimson-atlas/git/blobs.
//   Probes: blob POST 35 MB -> 201, 40 MB -> 201, 42 MB -> 422;
//   Contents PUT 35 MB -> 201, 38 MB -> 201, 40 MB -> 422. The cap is
//   35 MiB now (proven on BOTH paths, 5 MB margin below the Contents
//   failure point); the over-cap error is honest (GitHub's API limit +
//   the git-push remedy); ghFetch surfaces GitHub's real 422 message
//   instead of the generic text.
// Drives the built app against a STRICT mock GitHub (non-empty repo):
//  (P)  stage ONE small text file + ONE ~30 MB binary + ONE ~36 MB
//       binary, Confirm publish → the 30 MB binary LANDS via a blob
//       POST, the 36 MB file fails ALONE with the named 35 MB error
//       (naming the git remedy) and stays staged, the header shows the
//       partial counts (never blanket "Failed"), the 2 published files
//       appear in the list with no manual Refresh (390px EN+AR).
//  (Q)  the mock blob POST 422s with GitHub's own message ("Sorry,
//       your input was too large to process...") → the failed line
//       shows THAT message, not the generic "Something went wrong:
//       HTTP 422", and the small file still publishes (390px EN+AR).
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
const mockRepos = [mk(1, 'test-azr-upload', null, 0, 57), mk(2, 'golden-orchard', 'Rust', 1740, 120), mk(3, 'test-publish-409', null, 0, 0)];
const mockRepo409 = { ...mk(3, 'test-publish-409', null, 0, 0), full_name: 'tester/test-publish-409', name: 'test-publish-409' };
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const b64 = (s) => Buffer.from(s).toString('base64');

// Staged upload files (real files on disk for the file chooser).
// 0xff bytes are invalid UTF-8, so the app treats them as binary.
const BIG30 = 30 * 1024 * 1024; // 31,457,280 bytes (like libmega.so)
const HUGE36 = 36 * 1024 * 1024; // 37,748,736 bytes — just over the 35 MiB cap
writeFileSync('/tmp/verify26-small.txt', 'hello verify26\n');
writeFileSync('/tmp/verify26-libmega.so', Buffer.alloc(BIG30, 0xff));
writeFileSync('/tmp/verify26-huge.bin', Buffer.alloc(HUGE36, 0xff));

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

// STRICT mock GitHub for test-publish-409 (NON-empty repo: HEAD exists,
// ref GET 200s, no seed — the round-24 cap is the only thing under test).
function mockGitHub(page, state, counters, fail = {}) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(mockRepos));
    if (p === '/repos/tester/test-publish-409' && m === 'GET') return route.fulfill(jsonOk(mockRepo409));
    if (p === '/repos/tester/test-publish-409/git/ref/heads/main' && m === 'GET') {
      counters.refGets += 1;
      return route.fulfill(jsonOk({ object: { sha: state.head } }));
    }
    if (p.startsWith('/repos/tester/test-publish-409/git/commits/')) {
      return route.fulfill(jsonOk({ tree: { sha: 'basetree' } }));
    }
    if ((p === '/repos/tester/test-publish-409/contents' || p === '/repos/tester/test-publish-409/contents/') && m === 'GET') {
      return route.fulfill(jsonOk(state.files.map((f) => ({ name: f.name, path: f.path, type: 'file', size: f.size }))));
    }
    if (p.startsWith('/repos/tester/test-publish-409/contents/') && m === 'GET') {
      const target = decodeURIComponent(p.replace('/repos/tester/test-publish-409/contents/', ''));
      const f = state.files.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.name, path: f.path, type: 'file', size: f.size, sha: 'f1', content: b64(f.text || ''), encoding: 'base64' }));
    }
    if (p.startsWith('/repos/tester/test-publish-409/contents/') && m === 'PUT') {
      counters.contentsPuts += 1;
      return route.fulfill(jsonOk({ content: { sha: 'seedblob', path: 'x' }, commit: { sha: 'seedsha', message: 'seed' } }));
    }
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') {
      return route.fulfill(jsonOk({ tree: state.files.map((f) => ({ path: f.path, type: 'blob', size: f.size, sha: 'n1' })) }));
    }
    if (p.includes('/commits') && m === 'GET') {
      return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    }
    if (p.endsWith('/git/blobs') && m === 'POST') {
      const body = JSON.parse(route.request().postData() || '{}');
      counters.blobPosts += 1;
      counters.blobBodies.push(Buffer.from(body.content || '', 'base64').length);
      if (fail.blob422) return route.fulfill(jsonErr(422, fail.blob422));
      return route.fulfill(jsonOk({ sha: `blob-${counters.blobPosts}` }));
    }
    if (p.endsWith('/git/trees') && m === 'POST') {
      counters.treePosts += 1;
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

async function openRepo(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: 'test-publish-409' }).first().click();
  await page.locator('.fab').first().waitFor({ timeout: 15000 });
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
  // Staging reads whole files into base64 (a 36 MB file takes a moment).
  await sleep(1000);
  let enabled = false;
  for (let i = 0; i < 120; i++) {
    enabled = await page.getByRole('button', { name: STR.confirmPublish }).isEnabled().catch(() => false);
    if (enabled) break;
    await sleep(500);
  }
  return enabled;
}

async function waitPartialHeader(page) {
  for (let i = 0; i < 80; i++) {
    if ((await page.locator('.job-status.js-partial').count()) > 0) return true;
    await sleep(500);
  }
  return false;
}

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario P: partial publish (390px EN + AR) ---
// Stage a small text file + a ~30 MB binary + a ~36 MB binary, Confirm
// publish → the 30 MB binary LANDS, the 36 MB file fails ALONE with the
// named 35 MB error and stays staged, the header shows the partial
// counts — never a blanket "Failed".
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: true, head: 'headsha-A', files: [] };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, blobPosts: 0, blobBodies: [], contentsPuts: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters);
  await openRepo(page);
  const enabled = await stageFiles(page, STR, ['/tmp/verify26-small.txt', '/tmp/verify26-libmega.so', '/tmp/verify26-huge.bin']);
  check(`P partial ${lang}: Confirm publish becomes enabled`, enabled);
  const expectedHeader = STR.partial.replace('{done}', '2').replace('{failed}', '1');
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const partialShown = await waitPartialHeader(page);
  check(`P partial ${lang}: partial header appears (no manual Refresh)`, partialShown);
  const headerText = partialShown ? (await page.locator('.job-status.js-partial').first().innerText()) : '';
  check(`P partial ${lang}: header shows the partial counts ("${expectedHeader}")`, headerText.trim() === expectedHeader.trim(), `header=${JSON.stringify(headerText)} expected=${JSON.stringify(expectedHeader)}`);
  check(`P partial ${lang}: header is NOT blanket Failed`, (await page.locator('.job-status.js-failed').count()) === 0, `failedBadges=${await page.locator('.job-status.js-failed').count()}`);
  const bodyText = await page.locator('body').innerText();
  check(`P partial ${lang}: 30 MB binary landed (blob POST with full 30 MB)`, counters.blobPosts === 1 && counters.blobBodies[0] === BIG30, `blobPosts=${counters.blobPosts} blobBytes=${JSON.stringify(counters.blobBodies)}`);
  check(`P partial ${lang}: huge file NEVER blob-POSTed`, !counters.blobBodies.some((n) => n > BIG30), `blobBodies=${JSON.stringify(counters.blobBodies)}`);
  check(`P partial ${lang}: 0 Contents PUTs (no seed on a non-empty repo)`, counters.contentsPuts === 0, `puts=${counters.contentsPuts}`);
  check(`P partial ${lang}: 1 commit + 1 PATCH for the published set`, counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check(`P partial ${lang}: tree has exactly the 2 published files`, counters.treeBodies[0]?.tree?.length === 2 && !JSON.stringify(counters.treeBodies).includes('verify26-huge.bin'), `entries=${JSON.stringify(counters.treeBodies[0]?.tree?.map((e) => e.path))}`);
  const hugeLine = bodyText.includes('verify26-huge.bin') && (bodyText.includes('35 MB') || bodyText.includes('35 م.ب.'));
  check(`P partial ${lang}: huge file line names the 35 MB cap`, hugeLine, bodyText.slice(bodyText.indexOf('verify26-huge'), bodyText.indexOf('verify26-huge') + 200).replace(/\n/g, ' | '));
  const hugeSlice = bodyText.slice(bodyText.indexOf('verify26-huge.bin'), bodyText.indexOf('verify26-huge.bin') + 400);
  check(`P partial ${lang}: huge file line names the git-push remedy`, lang === 'en' ? hugeSlice.includes('with git') : hugeSlice.includes('باستخدام git'), hugeSlice.replace(/\n/g, ' | '));
  const toasts = (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '';
  const expectedToast = STR.publishPartial.replace('{done}', '2').replace('{total}', '3').replace('{failed}', '1');
  check(`P partial ${lang}: partial toast shows ("${expectedToast}")`, toasts.includes(expectedToast), `toasts=${toasts}`);
  check(`P partial ${lang}: published files in the list (no manual Refresh)`, bodyText.includes('verify26-small.txt') && bodyText.includes('verify26-libmega.so'), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check(`P partial ${lang}: huge file stays staged (still in the review)`, bodyText.includes('verify26-huge.bin'), 'huge.bin still listed');
  await ctx.close();
}

// --- Scenario Q: a 422 from GitHub shows GitHub's own message ---
// The mock blob POST 422s with GitHub's "too large to process" text —
// the failed line must show THAT, not the generic "Something went
// wrong: HTTP 422", and the small file still publishes.
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { published: true, head: 'headsha-A', files: [] };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], refGets: 0, refsCreates: 0, blobPosts: 0, blobBodies: [], contentsPuts: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { blob422: 'Sorry, your input was too large to process. Consider creating the blob in a local clone of the repository and then pushing it to GitHub.' });
  await openRepo(page);
  const enabled = await stageFiles(page, STR, ['/tmp/verify26-small.txt', '/tmp/verify26-libmega.so']);
  check(`Q 422 ${lang}: Confirm publish becomes enabled`, enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const partialShown = await waitPartialHeader(page);
  check(`Q 422 ${lang}: partial header appears (no manual Refresh)`, partialShown);
  const bodyText = await page.locator('body').innerText();
  check(`Q 422 ${lang}: failed line shows GitHub's message`, bodyText.includes('too large to process'), bodyText.slice(bodyText.indexOf('verify26-libmega'), bodyText.indexOf('verify26-libmega') + 300).replace(/\n/g, ' | '));
  check(`Q 422 ${lang}: generic "Something went wrong: HTTP 422" is gone`, !bodyText.includes('Something went wrong: HTTP 422'), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  check(`Q 422 ${lang}: blob POST attempted exactly once (422 is final)`, counters.blobPosts === 1, `blobPosts=${counters.blobPosts}`);
  check(`Q 422 ${lang}: small file still publishes in 1 commit + 1 ref`, counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the honest 35 MB cap text', bundle.includes('refuses files over 35 MB'));
  check('bundle has no 100 MB cap text left', !bundle.includes('at most 100 MB'));
  check('bundle contains the partial header key', bundle.includes('published ·') || bundle.includes('partial'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY26: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
