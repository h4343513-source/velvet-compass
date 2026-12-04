// test30.mjs — Round 30: delete-verify false alarm, ROOT CAUSE fix (HTTP cache).
//
// Live incidents (2026-12-02, her phone): THREE consecutive false
// alarms — 14:47 CET (round-25 build), 16:03 CET (round-28 build,
// silent-ember delete of 574 files, commit 2c8bd9b), 17:24 CET
// (round-29 build, delete of GitHub-Manager-main.zip, commit
// 72eda95). In ALL THREE the delete LANDED on GitHub (verified on
// github.com, confirmed by her in the app after Refresh) while the
// app's "Verifying the branch" step failed red with ref_moved.
// Lengthening the polling window did NOT help: round 27 set 4 reads
// x 700ms (~2-3s), round 29 set 10 reads x 1000ms (~10s) — the
// 17:24 failure happened on the round-29 build.
// THE CAUSE: GitHub's ref endpoint answers `Cache-Control: public,
// max-age=60, s-maxage=60` (verified by curl -sI, public repo, no
// auth). The app set NO cache option anywhere (grep "cache" in
// github.js = zero matches), so fetch()'s default cache mode can
// serve the SAME stale cached old-head answer to every verify poll
// — the phone never re-asks GitHub, and the polling window is
// irrelevant. Round 30: ghFetch defaults every request to
// `cache: 'no-store'` (app-wide — the app always needs fresh GitHub
// state; no measured downside, see S1).
//
// THE MOCK below simulates the browser HTTP cache FAITHFULLY: a GET
// whose init does NOT carry `cache: 'no-store'` is served from the
// cache when the URL was fetched before (fresh within the test,
// like max-age=60) and stored otherwise; a GET with
// `cache: 'no-store'` ALWAYS hits live state and is never stored.
// The mock records cache hits vs live hits, so the tests prove the
// fix by behaviour AND by the request init.
// Run: node gh-verify/test30.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { commitDelete, EMPTY_TREE_SHA, VERIFY_POLL_ATTEMPTS, VERIFY_POLL_DELAY_MS } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = join(__dirname, '..', 'github-manager');
const USER = 'h4343513-source'; const REPO = 'test-azr-upload'; const BRANCH = 'main';
const T = 't-30';
const BASE = { token: T, owner: USER, repo: REPO, branch: BRANCH };
let failures = 0; let passes = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
function err(status, message) { return ok(status, { message }); }

// --- Mock GitHub with a faithful browser HTTP cache ---
// Cache semantics (what a browser does with `Cache-Control: public,
// max-age=60`): a GET without `cache: 'no-store'` is served from
// the cache when the URL was fetched before (fresh — the test never
// lets it expire, like a 60s window around one delete); a GET with
// `cache: 'no-store'` ALWAYS goes to live state and stores nothing.
// Non-GET requests are never cached. Responses are rebuilt fresh
// from the stored body on every cache hit (a Response body can only
// be read once, like a real cache entry).
class MockGitHub30 {
  constructor({ treePaths = ['Cargo.toml', 'README.md'], verifyLagReads = 0, verifyMismatch = false, verifyOtherEmptyTree = false, truthTruncated = false, verifyRefFails = false, truncated = false, patchLost = false } = {}) {
    this.treePaths = treePaths; this.verifyLagReads = verifyLagReads; this.verifyMismatch = verifyMismatch; this.verifyOtherEmptyTree = verifyOtherEmptyTree; this.truthTruncated = truthTruncated; this.verifyRefFails = verifyRefFails; this.truncated = truncated; this.patchLost = patchLost;
    this.head = 'headsha-A'; this.deletedPaths = [];
    this.stepCalls = { ref: 0, tree: 0, treePost: 0, commit: 0, commitPost: 0, patch: 0, contentsDelete: 0 };
    this.commitParents = []; this.patchAttempts = 0;
    this.cache = new Map(); // url -> { status, bodyText }
    this.cacheHits = []; this.liveGets = []; this.getInitCache = [];
    this.verifyRefCacheHits = 0; this.verifyRefLiveGets = 0;
  }
  treeJson() {
    const paths = this.treePaths;
    return { sha: 'treesha', truncated: this.truncated, tree: paths.map((p) => ({ path: p, type: 'blob', mode: '100644', sha: `blob-${p}`, size: 100 })) };
  }
  // Live state for one request (no cache consulted). Returns { status, body }.
  live(url, init = {}) {
    const u = new URL(url); const path = u.pathname; const method = (init.method || 'GET').toUpperCase();
    if (!u.hostname.includes('api.github.com')) return { status: 404, body: { message: 'Not Found' } };
    if (method === 'GET' && path === `/repos/${REPO}`) return { status: 200, body: { full_name: REPO, default_branch: 'main' } };
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.stepCalls.ref += 1;
      if (this.verifyRefFails && this.patchAttempts > 0) return { status: 500, body: { message: 'Internal Server Error' } };
      if (this.verifyMismatch && this.patchAttempts > 0) return { status: 200, body: { object: { sha: 'other-sha' } } };
      if (this.verifyOtherEmptyTree && this.patchAttempts > 0) return { status: 200, body: { object: { sha: 'other-sha' } } };
      if (this.verifyLagReads > 0 && this.patchAttempts > 0) { this.verifyLagReads -= 1; return { status: 200, body: { object: { sha: 'headsha-A' } } }; }
      return { status: 200, body: { object: { sha: this.head } } };
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return { status: 200, body: { tree: { sha: 'basetree-1' } } };
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      this.stepCalls.tree += 1;
      if (this.verifyOtherEmptyTree && this.patchAttempts > 0) return { status: 404, body: { message: 'Not Found' } };
      if (this.truthTruncated && this.patchAttempts > 0) return { status: 200, body: { sha: 'treesha', truncated: true, tree: [] } };
      return { status: 200, body: this.treeJson() };
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.stepCalls.treePost += 1;
      const body = JSON.parse(init.body || '{}');
      this.deletedPaths = (body.tree || []).filter((e) => e.sha === null).map((e) => e.path);
      return { status: 201, body: { sha: 'treesha-new' } };
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.stepCalls.commitPost += 1; this.commitParents.push(JSON.parse(init.body || '{}').parents);
      return { status: 201, body: { sha: 'commitsha-1' } };
    }
    if (method === 'PATCH' && path.endsWith('/git/refs/heads/main')) {
      this.stepCalls.patch += 1;
      this.patchAttempts += 1;
      if (this.patchLost) {
        this.head = JSON.parse(init.body || '{}').sha;
        throw new TypeError('simulated network failure (PATCH response lost)');
      }
      this.head = JSON.parse(init.body || '{}').sha; return { status: 200, body: { object: { sha: this.head } } };
    }
    if (method === 'DELETE' && path.includes('/contents/')) { this.stepCalls.contentsDelete += 1; return { status: 200, body: { commit: { sha: 'commitsha-1' } } }; }
    return { status: 404, body: { message: `unexpected ${method} ${path}` } };
  }
  async fetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const isRef = url.includes('/git/ref/heads/main');
    if (method === 'GET') {
      this.getInitCache.push({ url, cache: init.cache === undefined ? '(default)' : init.cache });
      if (init.cache === 'no-store') {
        // Round 30: bypass the cache entirely — live state, never stored.
        this.liveGets.push(url);
        if (isRef && this.patchAttempts > 0) this.verifyRefLiveGets += 1;
        const { status, body } = this.live(url, init);
        return ok(status, body);
      }
      const hit = this.cache.get(url);
      if (hit) {
        this.cacheHits.push(url);
        if (isRef && this.patchAttempts > 0) this.verifyRefCacheHits += 1;
        return new Response(hit.bodyText, { status: hit.status, headers: { 'Content-Type': 'application/json' } });
      }
      const { status, body } = this.live(url, init);
      this.cache.set(url, { status, bodyText: JSON.stringify(body) });
      this.liveGets.push(url);
      if (isRef && this.patchAttempts > 0) this.verifyRefLiveGets += 1;
      return ok(status, body);
    }
    const { status, body } = this.live(url, init);
    return ok(status, body);
  }
  // Simulate an EARLIER read (repo open / review open) that warmed
  // the browser cache with the old head — exactly the live incident:
  // the ref was read before the PATCH, so the cache holds headsha-A
  // when the delete starts.
  async warmCache() {
    await this.fetch(`https://api.github.com/repos/${REPO}/git/ref/heads/main`, {});
    // Snapshot: the warm-up read is a SIMULATED EARLIER read (default
    // cache, no no-store) — assertions measure only the delete run.
    this.warmRefGets = this.stepCalls.ref;
    this.warmGetCount = this.getInitCache.length;
  }
}

const run = async (opts, paths, { warm = false } = {}) => {
  const mock = new MockGitHub30(opts);
  globalThis.fetch = mock.fetch.bind(mock);
  if (warm) await mock.warmCache();
  // The warm-up read is a SIMULATED EARLIER read (default cache,
  // no no-store) — snapshot the counters so the assertions below
  // measure only the delete run itself.
  mock.warmRefGets = mock.stepCalls.ref;
  mock.warmGetCount = mock.getInitCache.length;
  // A thrown error is a TEST RESULT, not a crash: catch it so a
  // regression reports FAIL lines instead of killing the file (the
  // control run with cache='default' used to crash here with an
  // uncaught ref_moved before this guard existed).
  let sha = null; let thrown = null;
  try {
    sha = await commitDelete({ ...BASE, paths, message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} });
  } catch (e) { thrown = e; }
  return { sha, thrown, mock };
};
// GETs issued by the delete run itself (excluding the warm-up read).
const runGets = (mock) => mock.getInitCache.slice(mock.warmGetCount || 0);

// ---------- A1: THE live incident — warm stale cache, then delete ----------
// The cache already holds the old head (from an earlier read) when
// the delete starts. The PATCH moves the branch to our commit. With
// the pre-round-30 code (no cache option) every verify poll would
// be served the cached old head 10 times -> ref_moved. With
// no-store every poll hits live state and converges on the FIRST
// poll: success, exactly 1 commit + 1 PATCH, no ref_moved.
{
  const { sha, thrown, mock } = await run({}, ['Cargo.toml'], { warm: true });
  check('A1 warm-cache: verify SUCCEEDS (the live 17:24 CET incident — cache warm with the old head)', thrown === null && sha === 'commitsha-1', `thrown=${thrown?.code} sha=${sha}`);
  check('A1 warm-cache: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('A1 warm-cache: 4 ref GETs (warm-up + head + fresh + 1 verify read — converged at once)', mock.stepCalls.ref === 4, `refs=${mock.stepCalls.ref}`);
  check('A1 warm-cache: ZERO verify polls served from cache (every poll went live)', mock.verifyRefCacheHits === 0, `verifyCacheHits=${mock.verifyRefCacheHits} verifyLiveGets=${mock.verifyRefLiveGets}`);
  check('A1 warm-cache: the cache WAS warm and would have bitten (1 cacheable read stored it)', mock.cache.size >= 1, `cacheEntries=${mock.cache.size}`);
  check('A1 warm-cache: every ref GET in the delete run carried cache: no-store', runGets(mock).filter((g) => g.url.includes('/git/ref/')).every((g) => g.cache === 'no-store'), JSON.stringify(runGets(mock).filter((g) => g.url.includes('/git/ref/')).map((g) => g.cache)));
  check('A1 warm-cache: EVERY GET in the delete run carried cache: no-store', runGets(mock).every((g) => g.cache === 'no-store'), `nonNoStore=${runGets(mock).filter((g) => g.cache !== 'no-store').length}`);
  check('A1 warm-cache: only 1 tree GET (validation — converged on first poll, no truth check needed)', mock.stepCalls.tree === 1, `trees=${mock.stepCalls.tree}`);
}

// ---------- A2: cache + genuine GitHub read lag together ----------
// The ref lags 3 live reads AFTER the PATCH (GitHub's read lag)
// AND the cache is warm. no-store polls hit live state: the first
// 3 polls see the genuinely-lagging old head, the 4th converges.
// Proves polling + no-store work together — neither alone suffices.
{
  const t0 = Date.now();
  const { sha, thrown, mock } = await run({ verifyLagReads: 3 }, ['Cargo.toml'], { warm: true });
  const ms = Date.now() - t0;
  check('A2 lag+cache: verify SUCCEEDS after 3 genuinely-lagging live reads', thrown === null && sha === 'commitsha-1', `thrown=${thrown?.code} sha=${sha}`);
  check('A2 lag+cache: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('A2 lag+cache: 7 ref GETs (warm-up + head + fresh + 4 verify polls)', mock.stepCalls.ref === 7, `refs=${mock.stepCalls.ref}`);
  check('A2 lag+cache: ZERO verify polls served from cache', mock.verifyRefCacheHits === 0, `verifyCacheHits=${mock.verifyRefCacheHits} verifyLiveGets=${mock.verifyRefLiveGets}`);
  check('A2 lag+cache: the window really waited ~3s (no instant false success)', ms >= 2800 && ms < 12000, `elapsed=${ms}ms`);
}

// ---------- B1: genuine ref_moved — cache on, ref settles elsewhere ----------
// The ref settles on a third sha and the tree STILL has the targets:
// the delete genuinely did not take effect. Must throw ref_moved,
// final, with exactly 1 commit + 1 PATCH and zero extra writes.
// The verify read must have been LIVE (not a stale cache hit) —
// otherwise the "move" could be a cache artifact, not a real move.
{
  const mock = new MockGitHub30({ verifyMismatch: true });
  globalThis.fetch = mock.fetch.bind(mock);
  await mock.warmCache();
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('B1 other-present: genuine ref_moved (targets still present)', thrown?.code === 'ref_moved' && thrown?.status === 409, `code=${thrown?.code}`);
  check('B1 other-present: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('B1 other-present: ZERO Contents DELETEs (no sequential fallback)', mock.stepCalls.contentsDelete === 0, `contentsDeletes=${mock.stepCalls.contentsDelete}`);
  check('B1 other-present: truth check RAN before judging (2 tree GETs)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
  check('B1 other-present: the verify ref read was LIVE, not a cache hit (the move is real)', mock.verifyRefCacheHits === 0 && mock.verifyRefLiveGets >= 1, `verifyCacheHits=${mock.verifyRefCacheHits} verifyLiveGets=${mock.verifyRefLiveGets}`);
}

// ---------- C1: empty-tree truth check under the cache ----------
// The ref settles on a third sha and the tree fetch for that head
// 404s (empty tree) — the delete took effect. Must SUCCEED. The
// truth-check tree GET must be live (a cached tree from before the
// PATCH could wrongly show the targets as present).
{
  const mock = new MockGitHub30({ verifyOtherEmptyTree: true });
  globalThis.fetch = mock.fetch.bind(mock);
  await mock.warmCache();
  let sha = null; let thrown = null;
  try { sha = await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('C1 empty-tree 404: SUCCESS (an empty tree means the targets are gone)', thrown === null && sha === 'other-sha', `thrown=${thrown?.code} sha=${sha}`);
  check('C1 empty-tree 404: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('C1 empty-tree 404: truth check RAN (2 tree GETs: validation + truth)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
  check('C1 empty-tree 404: ZERO verify polls served from cache', mock.verifyRefCacheHits === 0, `verifyCacheHits=${mock.verifyRefCacheHits}`);
  check('C1 empty-tree 404: EVERY GET in the delete run carried cache: no-store', runGets(mock).every((g) => g.cache === 'no-store'), `nonNoStore=${runGets(mock).filter((g) => g.cache !== 'no-store').length}`);
}

// ---------- D1: truncated truth-check tree cannot prove absence (cache on) ----------
{
  const mock = new MockGitHub30({ verifyMismatch: true, truthTruncated: true });
  globalThis.fetch = mock.fetch.bind(mock);
  await mock.warmCache();
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('D1 truncated-truth: ref_moved (a truncated tree cannot prove the targets are gone)', thrown?.code === 'ref_moved' && thrown?.status === 409, `code=${thrown?.code}`);
  check('D1 truncated-truth: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('D1 truncated-truth: truth check RAN (2 tree GETs)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
}

// ---------- E1: verify read itself fails — NOT a ref move (cache on) ----------
{
  const mock = new MockGitHub30({ verifyRefFails: true });
  globalThis.fetch = mock.fetch.bind(mock);
  await mock.warmCache();
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('E1 verify-500: error is a network failure, NOT ref_moved', thrown?.code === 'network_error' && thrown?.code !== 'ref_moved', `code=${thrown?.code} status=${thrown?.status}`);
  check('E1 verify-500: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('E1 verify-500: ZERO Contents DELETEs', mock.stepCalls.contentsDelete === 0, `contentsDeletes=${mock.stepCalls.contentsDelete}`);
}

// ---------- S1: source guards ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 source: ghFetch defaults every request to cache: no-store', src.includes("cache = 'no-store'"), 'ghFetch default present');
  check('S1 source: the no-store default lives in ghFetch (app-wide, not one call site)', /export async function ghFetch[\s\S]{0,3000}cache = 'no-store'/.test(src), 'default inside ghFetch');
  const srcNoComments = src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const cacheUses = srcNoComments.match(/cache:\s*'[^']*'/g) || [];
  check('S1 source: exactly ONE cache: in code (no caller overrides the default)', cacheUses.length === 1, `occurrences=${cacheUses.length} (${cacheUses.join(', ')})`);
  check('S1 source: that one code use is no-store (the A7 raw fetch, round-30 rule)', cacheUses.length === 1 && cacheUses[0].includes("'no-store'"), cacheUses.join(', '));
  check('S1 constants: VERIFY_POLL_ATTEMPTS is still 10 (round 29 window kept)', VERIFY_POLL_ATTEMPTS === 10, `v=${VERIFY_POLL_ATTEMPTS}`);
  check('S1 constants: VERIFY_POLL_DELAY_MS is still 1000ms', VERIFY_POLL_DELAY_MS === 1000, `v=${VERIFY_POLL_DELAY_MS}`);
  check('S1 source: verifyRef polls (attempt loop over VERIFY_POLL_ATTEMPTS)', src.includes('for (let attempt = 0; attempt < VERIFY_POLL_ATTEMPTS'), 'poll loop present');
  check('S1 source: targetsGoneAt still treats a 404 tree fetch as gone', src.includes('if (e?.status === 404) return true;'), '404 catch present');
  check('S1 source: truncated still answers not-gone', src.includes('if (t?.truncated) return false;'), 'truncated guard present');
  check('S1 source: verify failures stay final (ref_moved is rethrown, never rebuilt)', src.includes("if (e?.code === 'ref_moved') throw e;"), 'ref_moved final present');
  check('S1 source: no force:true anywhere', !/force:\s*true/.test(src), 'no force:true');
  check('S1 source: empty-tree SHA still used for last-files deletes', src.includes(EMPTY_TREE_SHA), 'empty-tree SHA present');
  check('S1 source: the round-30 comment names the cause (max-age=60)', src.includes('max-age=60'), 'cause documented');
}

// ---------- Version + i18n ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (no new keys — the fix reuses existing strings)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST30: ${passes} PASS, ${failures} FAIL`);
process.exit(failures ? 1 : 0);
