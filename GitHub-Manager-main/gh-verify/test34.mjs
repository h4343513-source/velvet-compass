// test34.mjs — Round 34: V33.1 safety fixes + the LIVE-PROVEN conflict hole.
// (Approved by the user 2026-12-03, "إيه، ابداي الجولة 34 بالنطاق الكامل".)
//
// Node-level tests for the round-34 engine pieces. Component behaviour
// (stale conflict UI, dedupe in the review, rate-limit pill, applied
// HEAD re-fire, truncated-tree error, "Upload files" button) is driven
// in verify34.mjs against the built app. Mocked GitHub only: no network,
// no token, no Heroku. Run: node gh-verify/test34.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  publishFilesBulk, commitDelete, getDeletePlan, classifyPending,
  getCompleteTree, stagedBlobSha, gitBlobSha, listContents,
  RETRY_AFTER_MAX_MS,
} from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { getSeenShas, seenHas } from '../github-manager/src/storage/repoCache.js';
import { createSyncEngine } from '../github-manager/src/sync/SyncEngine.js';
import { getMeta } from '../github-manager/src/storage/repoCache.js';
import { projectDir } from './paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = projectDir();
const T = 't-34';
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
check('A0 rate limit: RETRY_AFTER_MAX_MS is 1 hour (legitimate Retry-After honoured in full)', RETRY_AFTER_MAX_MS === 3600000, `ms=${RETRY_AFTER_MAX_MS}`);

// --- A0: i18n — 537 keys (three new round-35 keys + 1 round-35.3.1 key: syncBranchMissing, syncLastCheck, syncLastSync), identical sets ---
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (3 new round-35 keys)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  check('I1 i18n: conflictStale present in EN+AR, non-empty', typeof STR.en.conflictStale === 'string' && STR.en.conflictStale.length > 0 && typeof STR.ar.conflictStale === 'string' && STR.ar.conflictStale.length > 0, `${STR.en.conflictStale} / ${STR.ar.conflictStale}`);
  check('I1 i18n: the new Arabic string is Fusha (no dialect markers)', !/(دابا|دوكا)/.test(STR.ar.conflictStale), STR.ar.conflictStale);
}

// --- Stateful mock GitHub (repo-parameterised) ---
// Models one repo: ref head, tree by commit-sha, directory listings
// (with blob SHAs, like the real Contents API), plus the write path.
// The recursive-tree fetch can be made to truncate, and the root /
// sub-tree fetches answer like GitHub so getCompleteTree can be driven.
class Mock34 {
  constructor(repo, { head = 'headsha-A', treeByCommit = null, contents = [], truncRecursive = false, rootTree = null, subTrees = {}, subTruncated = false } = {}) {
    this.repo = repo;
    this.head = head;
    this.treeByCommit = treeByCommit || { 'headsha-A': [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 }] };
    this.contents = contents;
    this.truncRecursive = truncRecursive;
    this.rootTree = rootTree;
    this.subTrees = subTrees;
    this.subTruncated = subTruncated;
    this.calls = [];
    this.blobPosts = 0; this.treePosts = 0; this.treeBodies = [];
    this.commitPosts = 0; this.commitBodies = [];
    this.patchAttempts = 0; this.contentsGets = 0; this.treeGets = 0;
  }
  treeEntriesFor(seg) {
    if (seg === 'main') return this.treeByCommit[this.head] || [];
    return this.treeByCommit[seg] ?? null;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path: path + (u.search || '') });
    if (method === 'GET' && path === `/repos/${this.repo}`) return ok(200, { full_name: this.repo, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      if (this.head == null) return ok(409, { message: 'Git Repository is empty' });
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${this.repo}/git/commits/`)) {
      const sha = decodeURIComponent(path.split('/').pop());
      return ok(200, { tree: { sha: `tree-${sha}` } });
    }
    if (method === 'GET' && path.includes('/git/trees/')) {
      this.treeGets += 1;
      const seg = decodeURIComponent(path.split('/git/trees/')[1]);
      const recursive = u.searchParams.get('recursive') === '1';
      if (recursive) {
        if (this.subTrees[seg] != null) return ok(200, { tree: this.subTrees[seg], truncated: this.subTruncated });
        if (this.truncRecursive) return ok(200, { tree: [], truncated: true });
        const entries = this.treeEntriesFor(seg);
        if (entries == null) return ok(404, { message: 'Not Found' });
        return ok(200, { tree: entries, truncated: false });
      }
      if (this.rootTree) return ok(200, { tree: this.rootTree, truncated: false });
      const entries = this.treeEntriesFor(seg);
      if (entries == null) return ok(404, { message: 'Not Found' });
      const top = []; const dirs = new Set();
      for (const e of entries) {
        const [first, ...rest] = e.path.split('/');
        if (rest.length === 0) top.push(e);
        else if (!dirs.has(first)) { dirs.add(first); top.push({ path: first, type: 'tree', mode: '040000', sha: `tree-${first}` }); }
      }
      return ok(200, { tree: top, truncated: false });
    }
    if (method === 'GET' && path === `/repos/${this.repo}/contents`) {
      this.contentsGets += 1;
      return ok(200, this.contents);
    }
    if (method === 'GET' && path.startsWith(`/repos/${this.repo}/contents/`)) {
      this.contentsGets += 1;
      return ok(404, { message: 'Not Found' });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) { this.blobPosts += 1; return ok(201, { sha: `blob-${this.blobPosts}` }); }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      const body = JSON.parse(options.body || '{}');
      this.treeBodies.push(body);
      return ok(201, { sha: `treesha-${this.treePosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.commitPosts += 1;
      const body = JSON.parse(options.body || '{}');
      this.commitBodies.push(body);
      return ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) return ok(201, { object: { sha: 'commitsha' } });
    if (method === 'PUT' && path.includes(`/repos/${this.repo}/contents/`)) return ok(201, { commit: { sha: 'seedcommit' } });
    return ok(404, { message: `unexpected ${method} ${path}` });
  }
}
const pubOpts = (repo, files, extra = {}) => ({
  mode: 'real', token: T, repo, branch: 'main',
  message: 'Add files via upload', files, demoTree: null,
  retryDelayMs: 1, concurrency: 5, ...extra,
});

// --- S1: stale staged file — the EXACT live test-3 scenario ----------
// 1. The app lists the repo (a.txt = 'original\n', SHA_OLD) — the
//    listing records the observed SHA in the seen-set.
// 2. GitHub-side edit: a.txt becomes 'github edit\n' (SHA_NEW). The
//    app re-lists (records SHA_NEW too — the seen-set KEEPS SHA_OLD).
// 3. The user re-stages the ORIGINAL file. Classify says 'update'
//    with stale === true (the old check would have said plain
//    'update' and the publish would have silently overwritten).
// 4. Publish MUST throw publish_conflict kind 'stale', ZERO writes.
// 5. Overwrite-after-approval publishes.
{
  const REPO = 'tester/test-34-stale';
  const SHA_OLD = await gitBlobSha('original\n');
  const SHA_NEW = await gitBlobSha('github edit\n');
  const mock = new Mock34(REPO, {
    treeByCommit: { 'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_OLD, size: 9 }] },
    contents: [{ name: 'a.txt', path: 'a.txt', type: 'file', sha: SHA_OLD, size: 9 }],
  });
  globalThis.fetch = mock.fetch.bind(mock);
  await listContents(T, REPO, '', 'main');
  const seenBefore = await getSeenShas(REPO, 'main');
  check('S1 stale: the directory listing records the observed SHA (seen-set)', seenHas(seenBefore, 'a.txt', SHA_OLD), JSON.stringify([...(seenBefore.get('a.txt') || [])]));
  // The GitHub-side edit happens elsewhere.
  mock.treeByCommit['headsha-A'] = [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_NEW, size: 12 }];
  mock.contents = [{ name: 'a.txt', path: 'a.txt', type: 'file', sha: SHA_NEW, size: 12 }];
  await listContents(T, REPO, '', 'main');
  const seenAfter = await getSeenShas(REPO, 'main');
  check('S1 stale: the seen-set KEEPS the old SHA after the remote moved on (a set, not one slot)', seenHas(seenAfter, 'a.txt', SHA_OLD) && seenHas(seenAfter, 'a.txt', SHA_NEW), JSON.stringify([...(seenAfter.get('a.txt') || [])]));
  // Re-stage the ORIGINAL file (the device copy).
  const classified = await classifyPending({ mode: 'real', token: T, repo: REPO, branch: 'main', basePath: '', pending: [{ name: 'a.txt', text: 'original\n', size: 9 }], demoTree: null });
  check('S1 stale: classify says update (staged != current remote)', classified[0]?.status === 'update' && classified[0]?.sha === SHA_NEW, JSON.stringify(classified.map((f) => ({ status: f.status, sha: f.sha, stale: f.stale }))));
  check('S1 stale: classify flags the row stale (staged SHA is a SEEN old version)', classified[0]?.stale === true, `stale=${classified[0]?.stale}`);
  check('S1 stale: stagedBlobSha agrees with the recorded old SHA', (await stagedBlobSha({ text: 'original\n' })) === SHA_OLD);
  let err = null;
  try { await publishFilesBulk(pubOpts(REPO, classified)); } catch (e) { err = e; }
  check('S1 stale: publish throws publish_conflict (never silently overwrites)', err?.code === 'publish_conflict', `code=${err?.code}`);
  check("S1 stale: the conflict kind is 'stale' with old + new SHAs", Array.isArray(err?.conflicts) && err.conflicts[0]?.path === 'a.txt' && err.conflicts[0]?.kind === 'stale' && err.conflicts[0]?.expectedSha === SHA_OLD && err.conflicts[0]?.remoteSha === SHA_NEW, JSON.stringify(err?.conflicts));
  check('S1 stale: ZERO commits and ZERO ref moves (nothing published)', mock.commitPosts === 0 && mock.patchAttempts === 0, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  // Overwrite after explicit approval.
  const mock2 = new Mock34(REPO, {
    treeByCommit: { 'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_NEW, size: 12 }] },
  });
  globalThis.fetch = mock2.fetch.bind(mock2);
  let results = null; let err2 = null;
  try { results = await publishFilesBulk(pubOpts(REPO, classified, { forcePaths: ['a.txt'] })); } catch (e) { err2 = e; }
  check('S1 stale: overwrite-after-approval publishes (forcePaths)', !!results && !err2 && results.every((r) => r.ok) && mock2.commitPosts === 1 && mock2.patchAttempts === 1, `err=${err2?.message || ''} commits=${mock2.commitPosts} patches=${mock2.patchAttempts}`);
}

// --- S2: a normal local edit is NOT a stale conflict -----------------
{
  const REPO = 'tester/test-34-normal';
  const SHA_REMOTE = await gitBlobSha('remote v1\n');
  const mock = new Mock34(REPO, {
    treeByCommit: { 'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_REMOTE, size: 10 }] },
  });
  globalThis.fetch = mock.fetch.bind(mock);
  const classified = await classifyPending({ mode: 'real', token: T, repo: REPO, branch: 'main', basePath: '', pending: [{ name: 'a.txt', text: 'my local edit\n', size: 14 }], demoTree: null });
  check('S2 normal update: a fresh local edit classifies as update, NOT stale', classified[0]?.status === 'update' && classified[0]?.stale === false, JSON.stringify(classified.map((f) => ({ status: f.status, stale: f.stale }))));
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(REPO, classified)); } catch (e) { err = e; }
  check('S2 normal update: the publish succeeds (no false conflict)', !!results && !err && results.every((r) => r.ok) && mock.commitPosts === 1 && mock.patchAttempts === 1, `err=${err?.code || err?.message || ''}`);
}

// --- S3: identical content stays identical, nothing publishes -------
{
  const REPO = 'tester/test-34-same';
  const SHA_SAME = await gitBlobSha('same\n');
  const mock = new Mock34(REPO, {
    treeByCommit: { 'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_SAME, size: 5 }] },
  });
  globalThis.fetch = mock.fetch.bind(mock);
  const classified = await classifyPending({ mode: 'real', token: T, repo: REPO, branch: 'main', basePath: '', pending: [{ name: 'a.txt', text: 'same\n', size: 5 }], demoTree: null });
  check('S3 identical: same content classifies identical, not stale', classified[0]?.status === 'identical' && classified[0]?.stale === false, JSON.stringify(classified.map((f) => ({ status: f.status, stale: f.stale }))));
  const results = await publishFilesBulk(pubOpts(REPO, classified));
  check('S3 identical: nothing to publish (empty result, zero writes)', results.length === 0 && mock.commitPosts === 0 && mock.patchAttempts === 0, `results=${results.length} commits=${mock.commitPosts}`);
}

// --- D: the DELETE path does NOT have the same hole -------------------
// Delete writes no content: deleting the CURRENT version is what the
// user asked for. A plan taken AFTER the edit records the NEW sha and
// deletes normally; a plan taken BEFORE the edit (stale preview sha)
// conflicts at commit time instead of deleting silently.
{
  const REPO = 'tester/test-34-del';
  const SHA_OLD = await gitBlobSha('original\n');
  const SHA_NEW = await gitBlobSha('github edit\n');
  const delOpts = (extra = {}) => ({ mode: 'real', token: T, repo: REPO, branch: 'main', paths: ['a.txt'], message: 'Delete a.txt', demoTree: null, retryDelayMs: 1, ...extra });
  // (a) Plan taken AFTER the edit: the plan records the NEW sha.
  const mock = new Mock34(REPO, {
    treeByCommit: { 'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_NEW, size: 12 }] },
  });
  globalThis.fetch = mock.fetch.bind(mock);
  const plan = await getDeletePlan({ mode: 'real', token: T, repo: REPO, branch: 'main', path: 'a.txt', demoTree: null });
  check('D delete: the plan records the CURRENT sha (post-edit)', plan.files[0]?.sha === SHA_NEW, `sha=${plan.files[0]?.sha}`);
  let head = null; let err = null;
  try { head = await commitDelete(delOpts({ expectedShas: { 'a.txt': plan.files[0].sha } })); } catch (e) { err = e; }
  check('D delete: deleting the current version proceeds normally (no stale hole for delete)', !!head && !err && mock.commitPosts === 1 && mock.patchAttempts === 1, `err=${err?.code || err?.message || ''}`);
  // (b) Plan taken BEFORE the edit (stale preview sha): conflict, zero writes.
  const mock2 = new Mock34(REPO, {
    treeByCommit: { 'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_NEW, size: 12 }] },
  });
  globalThis.fetch = mock2.fetch.bind(mock2);
  let err2 = null;
  try { await commitDelete(delOpts({ expectedShas: { 'a.txt': SHA_OLD } })); } catch (e) { err2 = e; }
  check('D delete: a stale preview SHA conflicts at commit time (delete_conflict)', err2?.code === 'delete_conflict' && err2.conflicts[0]?.path === 'a.txt', `code=${err2?.code}`);
  check('D delete: the conflict leaves ZERO writes', mock2.treePosts === 0 && mock2.commitPosts === 0 && mock2.patchAttempts === 0, `trees=${mock2.treePosts} commits=${mock2.commitPosts} patches=${mock2.patchAttempts}`);
}

// --- E: SyncEngine race — a mid-flight target switch -----------------
{
  const events = [];
  let resolveA = null;
  const gateA = new Promise((r) => { resolveA = r; });
  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      if (u.pathname.includes('/owner/A/')) { await gateA; return ok(200, { object: { sha: 'head-A2' } }, { ETag: '"ea2"' }); }
      return ok(200, { object: { sha: 'head-B1' } }, { ETag: '"eb1"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget('owner/A', 'main', '');
  engine.start();
  for (let i = 0; i < 40 && fetchCount < 1; i++) await sleep(25);
  check('E race: the A check is in flight (fetch started)', fetchCount === 1, `fetches=${fetchCount}`);
  await engine.setTarget('owner/B', 'main', ''); // switch mid-flight
  resolveA(); // A's ref answer lands AFTER the switch
  for (let i = 0; i < 60 && engine.getState().lastHeadSha !== 'head-B1'; i++) await sleep(25);
  check('E race: NO external-change event for the superseded target A', events.length === 0, JSON.stringify(events));
  check('E race: NO meta saved for A (the superseded check never wrote)', (await getMeta('owner/A', 'main')) == null);
  check('E race: the engine now watches B', engine.getState().target?.repo === 'owner/B', engine.getState().target?.repo);
  check("E race: B's check ran after the switch and adopted its head (no event on first sight)", engine.getState().lastHeadSha === 'head-B1' && events.length === 0, `head=${engine.getState().lastHeadSha}`);
  engine.stop();
  // The same race via stop() (the app REPLACES the whole engine on a
  // repo switch — App.jsx creates a new engine per repo — so the old
  // engine's generation can never be bumped by a setTarget; stop()
  // must invalidate its in-flight check itself, or the superseded
  // check resolves after the switch and flips the pill to 'changed'
  // for the old repo — proven live in verify34 S5).
  {
    const events2 = [];
    const statuses2 = [];
    let resolveA2 = null;
    const gateA2 = new Promise((r) => { resolveA2 = r; });
    let fetchCount2 = 0;
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/git/ref/heads/main')) {
        fetchCount2 += 1;
        if (u.pathname.includes('/owner/A/')) { await gateA2; return ok(200, { object: { sha: 'head-A2' } }, { ETag: '"ea2"' }); }
        return ok(200, { object: { sha: 'head-B1' } }, { ETag: '"eb1"' });
      }
      return ok(404, { message: 'Not Found' });
    };
    const engine2 = createSyncEngine({ token: T, onStatus: (s) => statuses2.push(s), onExternalChange: (e) => events2.push(e) });
    await engine2.setTarget('owner/A', 'main', '');
    engine2.start();
    for (let i = 0; i < 40 && fetchCount2 < 1; i++) await sleep(25);
    check('E race (stop): the A check is in flight (fetch started)', fetchCount2 === 1, `fetches=${fetchCount2}`);
    engine2.stop(); // repo switch: the app discards this engine mid-flight
    resolveA2(); // A's ref answer lands AFTER the stop
    await sleep(200);
    check('E race (stop): NO external-change event from the stopped engine', events2.length === 0, JSON.stringify(events2));
    check('E race (stop): NO "changed" status from the stopped engine', !statuses2.includes('changed'), statuses2.join(','));
    check('E race (stop): NO meta saved for A by the stopped engine', (await getMeta('owner/A', 'main')) == null);
  }
}

// --- F: rate-limit pause — zero fetches until Reset, one re-check ----
{
  let fetchCount = 0;
  let limited = true;
  const resetEpochSec = Math.floor(Date.now() / 1000) + 2;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      if (limited) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetEpochSec) } });
      }
      return ok(200, { object: { sha: 'head-1' } }, { ETag: '"e1"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const statuses = [];
  const engine = createSyncEngine({ token: T, onStatus: (s) => statuses.push(s), onExternalChange: () => {} });
  await engine.setTarget('owner/C', 'main', '');
  engine.start();
  for (let i = 0; i < 40 && !statuses.includes('rate-limited'); i++) await sleep(50);
  check('F rate-limit: the engine reports rate-limited', statuses.includes('rate-limited'), statuses.join(','));
  check('F rate-limit: the pause gate is visible in state', engine.getState().paused === true);
  check('F rate-limit: exactly ONE ref fetch so far', fetchCount === 1, `fetches=${fetchCount}`);
  await engine.checkNow(); // explicit trigger during the pause
  await sleep(100);
  check('F rate-limit: an explicit checkNow() during the pause does NOT fetch', fetchCount === 1, `fetches=${fetchCount}`);
  limited = false; // the reset passed: the single re-check succeeds
  for (let i = 0; i < 60 && fetchCount < 2; i++) await sleep(100);
  check('F rate-limit: ONE re-check fires after the pause ends', fetchCount === 2, `fetches=${fetchCount}`);
  for (let i = 0; i < 40 && engine.getState().status !== 'synced'; i++) await sleep(50);
  check('F rate-limit: the engine recovers to synced and unpauses', engine.getState().status === 'synced' && engine.getState().paused === false, `status=${engine.getState().status}`);
  engine.stop();
  // The same pause on a NEVER-STARTED engine (checkNow-driven only,
  // as in test33 B5/B6): the one re-check must still fire — a
  // !stopped gate on the timer would leave it paused forever with a
  // dead interval.
  {
    let fetchCount2 = 0;
    let limited2 = true;
    const reset2 = Math.floor(Date.now() / 1000) + 2;
    globalThis.fetch = async (url) => {
      const u = new URL(url);
      if (u.pathname.includes('/git/ref/heads/main')) {
        fetchCount2 += 1;
        if (limited2) {
          return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(reset2) } });
        }
        return ok(200, { object: { sha: 'head-1' } }, { ETag: '"e1"' });
      }
      return ok(404, { message: 'Not Found' });
    };
    const statuses2 = [];
    const engine2 = createSyncEngine({ token: T, onStatus: (s) => statuses2.push(s), onExternalChange: () => {} });
    await engine2.setTarget('owner/C2', 'main', '');
    await engine2.checkNow(); // never started: driven by checkNow only
    check('F rate-limit (never started): the pause still reports rate-limited', statuses2.includes('rate-limited'), statuses2.join(','));
    limited2 = false;
    for (let i = 0; i < 60 && fetchCount2 < 2; i++) await sleep(100);
    check('F rate-limit (never started): ONE re-check fires after the pause ends', fetchCount2 === 2, `fetches=${fetchCount2}`);
    for (let i = 0; i < 40 && engine2.getState().status !== 'synced'; i++) await sleep(50);
    check('F rate-limit (never started): the engine recovers to synced', engine2.getState().status === 'synced', `status=${engine2.getState().status}`);
    engine2.stop();
  }
}

// --- G: observed vs applied HEAD — confirmApplied --------------------
{
  const events = [];
  let head = 'head-1';
  let etag = '"e1"';
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      const inm = options.headers?.['If-None-Match'];
      if (inm && inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      return ok(200, { object: { sha: head } }, { ETag: etag });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget('owner/D', 'main', '');
  engine.start();
  for (let i = 0; i < 40 && engine.getState().lastHeadSha !== 'head-1'; i++) await sleep(50);
  check('G applied: first check adopts the head silently (no event)', events.length === 0 && engine.getState().lastHeadSha === 'head-1', `events=${events.length} head=${engine.getState().lastHeadSha}`);
  head = 'head-2'; etag = '"e2"';
  await engine.checkNow();
  for (let i = 0; i < 40 && events.length < 1; i++) await sleep(50);
  check('G applied: a new head fires ONE external-change event', events.length === 1 && events[0].head === 'head-2', JSON.stringify(events));
  check('G applied: the head is PENDING (observed, not applied)', engine.getState().pendingHead === 'head-2' && engine.getState().lastHeadSha === 'head-1', `pending=${engine.getState().pendingHead} applied=${engine.getState().lastHeadSha}`);
  await engine.checkNow(); // next poll answers 304 — must RE-FIRE, not go silent
  for (let i = 0; i < 40 && events.length < 2; i++) await sleep(50);
  check('G applied: an unconfirmed head re-fires on the next 304 (never silent-synced)', events.length === 2 && events[1].head === 'head-2', `events=${events.length}`);
  // Round 35: confirmApplied takes the bound object form
  // { repo, branch, head, generation } — a stale confirm (wrong head,
  // wrong generation, wrong repo/branch) returns false and changes
  // nothing.
  const genD = engine.getGeneration();
  const confirmD = (head, generation = genD) => engine.confirmApplied({ repo: 'owner/D', branch: 'main', head, generation });
  check('G applied: confirmApplied with the wrong head is ignored', (await confirmD('head-zzz')) === false && engine.getState().pendingHead === 'head-2');
  check('G applied: confirmApplied with the wrong generation is ignored', (await confirmD('head-2', genD + 99)) === false && engine.getState().pendingHead === 'head-2');
  check('G applied: confirmApplied(head-2) confirms', (await confirmD('head-2')) === true);
  check('G applied: after confirm the head is applied and nothing is pending', engine.getState().lastHeadSha === 'head-2' && engine.getState().pendingHead == null, `applied=${engine.getState().lastHeadSha} pending=${engine.getState().pendingHead}`);
  await engine.checkNow(); // 304 again
  await sleep(150);
  check('G applied: after confirm the next 304 stays silent (no third event)', events.length === 2, `events=${events.length}`);
  check('G applied: confirmApplied with nothing pending returns false', (await confirmD('head-2')) === false);
  engine.stop();
}

// --- H: truncated-tree publish guard (getCompleteTree) ---------------
{
  const REPO = 'tester/test-34-trunc';
  const SHA_A_NEW = await gitBlobSha('a new\n');
  const SHA_TOP = await gitBlobSha('top\n');
  const truncOpts = (extra = {}) => ({
    truncRecursive: true,
    rootTree: [
      { path: 'dir', type: 'tree', mode: '040000', sha: 'tree-dir' },
      { path: 'top.txt', type: 'blob', mode: '100644', sha: SHA_TOP, size: 4 },
    ],
    subTrees: { 'tree-dir': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: SHA_A_NEW, size: 6 }] },
    treeByCommit: { 'headsha-A': [{ path: 'dir/a.txt', type: 'blob', mode: '100644', sha: SHA_A_NEW, size: 6 }, { path: 'top.txt', type: 'blob', mode: '100644', sha: SHA_TOP, size: 4 }] },
    ...extra,
  });
  // H1: classify proves the states via getCompleteTree.
  const mock = new Mock34(REPO, truncOpts());
  globalThis.fetch = mock.fetch.bind(mock);
  const complete = await getCompleteTree(T, REPO, 'main');
  check('H truncated: getCompleteTree flattens the subdirectories (full paths, no truncation)', complete.truncated === false && complete.tree.map((n) => n.path).sort().join(',') === 'dir/a.txt,top.txt', JSON.stringify(complete.tree.map((n) => n.path)));
  const classified = await classifyPending({ mode: 'real', token: T, repo: REPO, branch: 'main', basePath: '', pending: [{ name: 'dir/a.txt', text: 'a changed\n', size: 10 }, { name: 'top.txt', text: 'top\n', size: 4 }], demoTree: null });
  const byTarget = new Map(classified.map((f) => [f.target, f]));
  check('H truncated: classify proves states via getCompleteTree (update + identical, no guess)', byTarget.get('dir/a.txt')?.status === 'update' && byTarget.get('top.txt')?.status === 'identical', JSON.stringify(classified.map((f) => ({ t: f.target, s: f.status }))));
  check('H truncated: the complete tree was walked (non-recursive root + per-subdirectory fetch)', mock.calls.some((c) => c.path.includes('/git/trees/main') && !c.path.includes('recursive')) && mock.calls.some((c) => c.path.includes('/git/trees/tree-dir?recursive=1')), mock.calls.map((c) => c.path).join(' | '));
  // H2: publish proves the states the same way and lands.
  const mock2 = new Mock34(REPO, truncOpts());
  globalThis.fetch = mock2.fetch.bind(mock2);
  let results2 = null; let err2 = null;
  try { results2 = await publishFilesBulk(pubOpts(REPO, classified)); } catch (e) { err2 = e; }
  check('H truncated: the publish succeeds once the tree is proven (no skipped check)', !!results2 && !err2 && results2.every((r) => r.ok) && mock2.commitPosts === 1 && mock2.patchAttempts === 1, `err=${err2?.code || err2?.message || ''} commits=${mock2.commitPosts}`);
  // H3: a subdirectory that ALSO truncates -> fail plainly, zero writes.
  const mock3 = new Mock34(REPO, truncOpts({ subTruncated: true }));
  globalThis.fetch = mock3.fetch.bind(mock3);
  let err3 = null;
  try { await classifyPending({ mode: 'real', token: T, repo: REPO, branch: 'main', basePath: '', pending: [{ name: 'dir/a.txt', text: 'a changed\n', size: 10 }], demoTree: null }); } catch (e) { err3 = e; }
  check('H truncated: an unprovable tree fails classify plainly (tree_truncated)', err3?.code === 'tree_truncated', `code=${err3?.code}`);
  const mock4 = new Mock34(REPO, truncOpts({ subTruncated: true }));
  globalThis.fetch = mock4.fetch.bind(mock4);
  let err4 = null;
  try { await publishFilesBulk(pubOpts(REPO, [{ target: 'dir/a.txt', text: 'a changed\n', status: 'update', sha: SHA_A_NEW }])); } catch (e) { err4 = e; }
  check('H truncated: an unprovable tree fails the publish plainly (tree_truncated)', err4?.code === 'tree_truncated', `code=${err4?.code}`);
  check('H truncated: the failed publish leaves ZERO commits and ZERO ref moves', mock4.commitPosts === 0 && mock4.patchAttempts === 0, `commits=${mock4.commitPosts} patches=${mock4.patchAttempts}`);
}

// --- L: layout — the local tree already matches the GitHub layout ----
// (The fresh-clone simulation itself runs after the push, against the
// pushed tree: it copies the GitHub layout to a temp dir and runs
// `npm test` + test33 there. These checks pin the shape it must have.)
{
  const HATCH_HOME = ['/home', 'hatch'].join('/');
  const files = readdirSync(__dirname).filter((f) => /^(test|verify|run-).*\.mjs$/.test(f) || f === 'paths.mjs');
  const bad = [];
  for (const f of files) {
    const src = readFileSync(join(__dirname, f), 'utf8');
    if (src.includes(HATCH_HOME)) bad.push(f);
  }
  check('L layout: no hardcoded home-dir literal in any suite file (test*/verify*/run-*/paths.mjs)', bad.length === 0, bad.join(','));
  check('L layout: gh-verify/ sits at the project root (same layout GitHub must have)', existsSync(join(__dirname, 'test34.mjs')) && existsSync(join(PROJ, '..', 'gh-verify', 'run-tests.mjs')));
  check('L layout: verify33-fixtures/ sits at the project root', existsSync(join(PROJ, '..', 'verify33-fixtures', 'a.txt')));
  check('L layout: NO nested gh-verify/ inside github-manager/ locally', !existsSync(join(PROJ, 'gh-verify')));
  check('L layout: NO nested verify33-fixtures/ inside github-manager/ locally', !existsSync(join(PROJ, 'verify33-fixtures')));
}

// --- S1: the new strings and helpers are in the built bundle --------
{
  const assets = readFileSync(join(PROJ, 'dist', 'index.html'), 'utf8').match(/assets\/index-[^"]+\.js/g) || [];
  check('S1 bundle: single JS asset in the built index.html', assets.length === 1, assets.join(','));
  const bundle = assets.length === 1 ? readFileSync(join(PROJ, 'dist', assets[0]), 'utf8') : '';
  check('S1 bundle: contains the round-34 pieces (conflictStale + tree_truncated + confirmApplied)', bundle.includes('conflictStale') && bundle.includes('tree_truncated') && bundle.includes('confirmApplied'));
  check('S1 bundle: still contains no-store (the round-30 fix)', bundle.includes('no-store'));
  check('S1 bundle: version is 35', bundle.includes('35'));
}

console.log(`\nTEST34: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
