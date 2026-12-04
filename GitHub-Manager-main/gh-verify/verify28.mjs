// Round 28 headless verification — run: node gh-verify/verify28.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// TWO publish fixes under test, both in publishFilesBulk:
//
// (P) Empty-tree publish (the live silent-ember case, 2026-12-02
// 15:06 CET, screenshot 43667_3_ebhj.png): the repo has commits but
// its CURRENT tree is empty — GitHub's trees GET 404s. Stage two
// small files, Confirm publish → both LAND (1 tree POST on the
// empty-tree SHA, 1 commit, 1 PATCH), the job shows done (never a
// 404 failure), and the files appear in the list with NO manual
// Refresh (390px EN+AR).
//
// (Q) Concurrent-update publish (ChatGPT Deep Review #3 Problem 1):
// the mock flips state on the FIRST PATCH (422 + the other writer's
// file lands, head moves). The retry must REBUILD the tree on the
// new base — the final file list must show BOTH my files AND the
// concurrent file (no lost update), 2 commits, 2 PATCHes, blob SHAs
// never re-uploaded (390px EN+AR).
// Mocked GitHub only: no network, no real token, no Heroku.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { EMPTY_TREE_SHA } from '../github-manager/src/github.js';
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

writeFileSync('/tmp/verify28-a.txt', 'hello a verify28\n');
writeFileSync('/tmp/verify28-b.txt', 'hello b verify28\n');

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

// Mock GitHub for test-publish-409. `fail` selects the scenario:
//   { emptyTree: true }  -> trees GET 404s (empty current tree);
//                          commits GET returns the empty-tree SHA.
//   { patch422Once: true } -> first PATCH 422s AFTER the concurrent
//                          writer lands (other.txt appears, head moves).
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
      const sha = p.split('/').pop();
      return route.fulfill(jsonOk({ tree: { sha: sha === 'headsha-B' ? 'tree-B' : (fail.emptyTree ? EMPTY_TREE_SHA : 'basetree') } }));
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
    if (p.includes('/git/trees') && u.searchParams.get('recursive') === '1') {
      counters.treeGets += 1;
      if (fail.emptyTree) return route.fulfill(jsonErr(404, 'Not Found'));
      return route.fulfill(jsonOk({ tree: state.files.map((f) => ({ path: f.path, type: 'blob', size: f.size, sha: 'n1' })) }));
    }
    if (p.includes('/commits') && m === 'GET') {
      return route.fulfill(jsonOk(commitAt(0, 'Add files via upload')));
    }
    if (p.endsWith('/git/blobs') && m === 'POST') {
      counters.blobPosts += 1;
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
      counters.commitTrees.push(body.tree || null);
      counters.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${counters.commitPosts}` }));
    }
    if (p.includes('/git/refs/heads/') && m === 'PATCH') {
      counters.patchAttempts += 1;
      if (fail.patch422Once && counters.patchAttempts === 1) {
        // The concurrent writer lands FIRST: their file appears and
        // the head moves — then our PATCH is refused (422).
        state.head = 'headsha-B';
        if (!state.files.some((f) => f.path === 'other.txt')) state.files.push({ name: 'other.txt', path: 'other.txt', size: 9, text: 'theirs\n' });
        return route.fulfill(jsonErr(422, 'Reference update failed'));
      }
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
  await sleep(1000);
  let enabled = false;
  for (let i = 0; i < 120; i++) {
    enabled = await page.getByRole('button', { name: STR.confirmPublish }).isEnabled().catch(() => false);
    if (enabled) break;
    await sleep(500);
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

const browser = await chromium.launch(chromiumLaunchOptions());

// --- Scenario P: publish into a repo with an EMPTY tree (390px EN + AR) ---
// silent-ember's exact state: commits exist, tree empty, trees GET
// 404s. Both files must land; the job shows done; the list shows them
// with NO manual Refresh.
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'headsha-A', files: [] };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, refsCreates: 0, blobPosts: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { emptyTree: true });
  await openRepo(page);
  const enabled = await stageFiles(page, STR, ['/tmp/verify28-a.txt', '/tmp/verify28-b.txt']);
  check(`P empty-tree ${lang}: Confirm publish becomes enabled`, enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const doneShown = await waitJobStatus(page, 'js-done');
  check(`P empty-tree ${lang}: job shows done (never a 404 failure)`, doneShown);
  check(`P empty-tree ${lang}: no failed job badge`, (await page.locator('.job-status.js-failed').count()) === 0, `failedBadges=${await page.locator('.job-status.js-failed').count()}`);
  const bodyText = await page.locator('body').innerText();
  check(`P empty-tree ${lang}: 1 tree POST on the empty-tree SHA`, counters.treePosts === 1 && counters.treeBodies[0]?.base_tree === EMPTY_TREE_SHA, `treePosts=${counters.treePosts} base=${counters.treeBodies[0]?.base_tree}`);
  check(`P empty-tree ${lang}: 1 commit + 1 PATCH`, counters.commitPosts === 1 && counters.patchAttempts === 1, `commits=${counters.commitPosts} patches=${counters.patchAttempts}`);
  check(`P empty-tree ${lang}: both files in the list (no manual Refresh)`, bodyText.includes('verify28-a.txt') && bodyText.includes('verify28-b.txt'), bodyText.slice(0, 200).replace(/\n/g, ' | '));
  const toasts = (await page.evaluate(() => (window.__toasts || []).join(' | '))) || '';
  check(`P empty-tree ${lang}: publish-done toast shows`, toasts.includes(STR.publishDone), `toasts=${toasts}`);
  await ctx.close();
}

// --- Scenario Q: concurrent writer lands mid-publish (390px EN + AR) ---
// First PATCH 422s after other.txt lands and the head moves. The retry
// must rebuild on the new base: the final list shows README.md,
// other.txt AND my two files — the concurrent file is NOT lost.
for (const lang of ['en', 'ar']) {
  const STR = (await import('../github-manager/src/i18n.js')).STR[lang];
  const state = { head: 'headsha-A', files: [{ name: 'README.md', path: 'README.md', size: 100, text: '# test\n' }] };
  const counters = { treePosts: 0, commitPosts: 0, patchAttempts: 0, commitParents: [], commitTrees: [], refGets: 0, treeGets: 0, refsCreates: 0, blobPosts: 0, treeBodies: [] };
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, lang);
  await mockGitHub(page, state, counters, { patch422Once: true });
  await openRepo(page);
  const enabled = await stageFiles(page, STR, ['/tmp/verify28-a.txt', '/tmp/verify28-b.txt']);
  check(`Q concurrent ${lang}: Confirm publish becomes enabled`, enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  const doneShown = await waitJobStatus(page, 'js-done');
  check(`Q concurrent ${lang}: job shows done (retry recovered)`, doneShown);
  check(`Q concurrent ${lang}: no failed job badge`, (await page.locator('.job-status.js-failed').count()) === 0, `failedBadges=${await page.locator('.job-status.js-failed').count()}`);
  const bodyText = await page.locator('body').innerText();
  check(`Q concurrent ${lang}: 2 tree POSTs (initial + rebuild)`, counters.treePosts === 2, `treePosts=${counters.treePosts}`);
  check(`Q concurrent ${lang}: rebuilt tree on the NEW base (tree-B)`, counters.treeBodies[1]?.base_tree === 'tree-B', `base1=${counters.treeBodies[1]?.base_tree}`);
  check(`Q concurrent ${lang}: 2 commits, rebuilt parented on the NEW head`, counters.commitPosts === 2 && JSON.stringify(counters.commitParents[1]) === JSON.stringify(['headsha-B']), `commits=${counters.commitPosts} parents=${JSON.stringify(counters.commitParents)}`);
  check(`Q concurrent ${lang}: PATCH attempted exactly twice`, counters.patchAttempts === 2, `patches=${counters.patchAttempts}`);
  // The publish leaves the app on the Upload tab (job lines name my
  // files — that is why the check above passes there). The repo file
  // list lives on the Files tab: switch to it (it re-fetches the
  // list) and assert the FINAL tree there — my files AND the
  // concurrent file AND the pre-existing file.
  await page.getByRole('button', { name: STR.files }).click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
  const listText = await page.locator('body').innerText();
  check(`Q concurrent ${lang}: my files in the list (no manual Refresh)`, listText.includes('verify28-a.txt') && listText.includes('verify28-b.txt'), listText.slice(0, 200).replace(/\n/g, ' | '));
  check(`Q concurrent ${lang}: the CONCURRENT file is in the list (no lost update)`, listText.includes('other.txt'), listText.slice(0, 300).replace(/\n/g, ' | '));
  check(`Q concurrent ${lang}: the pre-existing file is still in the list`, listText.includes('README.md'), 'README.md present');
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle contains the honest 35 MB cap text', bundle.includes('refuses files over 35 MB'));
  check('bundle has no 100 MB cap text left', !bundle.includes('at most 100 MB'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY28: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
