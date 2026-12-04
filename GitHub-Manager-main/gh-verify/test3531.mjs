// test3531.mjs — Round 35.3.1: the ChatGPT V35.3 review session/write
// fixes (approved by the user 2026-12-03, "ابداي الجولة 35.3.1").
//
// Five items, nothing else (no Octokit, no file-content cache, no
// webhook/SSE, no PWA/APK — rounds 36/37/38):
//  (1) Write gate loop + cancel (P0): awaitWriteGate computed `ms`
//      ONCE and slept once, never re-reading the gate — a second
//      write extending the pause left the first waiter firing early
//      (reproduced: sent at 1.059s with 2.192s remaining). And the
//      plain setTimeout sleep could not be cancelled, so a write
//      started under the old token fired AFTER logout (reproduced:
//      sent ~1.034s after logout). Now the wait is a LOOP that
//      re-reads writeGateUntil after every wake, and a session change
//      wakes the wait at once and throws session_changed — the write
//      never fires under the old token, and withRetry does NOT retry
//      session_changed, so the publish aborts with files staged.
//  (2) Queue isolation by GitHub user id (P1): the queue key never
//      carried the account, and UploadCentre showed EVERY queue
//      unfiltered — account B logging in saw A's staged queues with
//      their file contents. Now each queue records dest.ownerId (the
//      numeric id from GET /user at staging time) and only the
//      current user's queues are shown; a user's own queues survive
//      logout/login (never deleted); publishing another account's
//      queue is refused. Legacy queues (ownerId null) fall back to
//      the repo owner login, so the staged test-r33-b.txt stays
//      visible to its owner.
//  (3) Stale-result guard: listRepos .then in enterApp and the await
//      in refresh set the repo list unconditionally — a late
//      resolution after logout/login could overwrite the new
//      account's list. Now the session is captured at call time and
//      the result is dropped when it no longer matches.
//  (4) Cache isolation + await the clear: clearSyncCache is async
//      but signOut never awaited it, and cache keys had no account
//      identity. Now keys are scoped to the GitHub user id (set on
//      login, cleared on logout) and signOut awaits the wipe.
//  (5) Concurrent-write MEASUREMENT only: GitHub's docs recommend
//      sequential mutating requests with >=1s between them; the app
//      keeps blob concurrency 5 with no gap (the user's standing
//      SPEED RULE). This file measures the real behaviour and prints
//      the projections — it does NOT impose serialization or the gap.
//
// Node-level tests only (the live behaviour is verify3531.mjs).
// Mocked GitHub only: no network, no real token, no Heroku.
// Run: node gh-verify/test3531.mjs
import { readFileSync } from 'node:fs';
import {
  ghFetch, withRetry, isTransientError,
  getWriteGateState, setAuthSessionId, newAuthSessionId,
  sessionChangedError, publishFilesBulk,
} from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import {
  getCachedList, saveCachedList, getEtag, saveEtag,
  getMeta, saveMeta, clearSyncCache, setCacheOwnerId,
  rememberSeenShas, getSeenShas,
} from '../github-manager/src/storage/repoCache.js';
import {
  queueKey, queueVisibleTo, visibleQueues,
  loadQueues, saveQueues,
} from '../github-manager/src/pendingStore.js';
import { projectDir } from './paths.mjs';

const PROJ = projectDir();
const T = 't-3531';
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- A0: version + i18n (one new key this round: queueWrongAccount) ---
check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('A0 i18n: 537 keys EN+AR, identical sets (new key queueWrongAccount)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0 && !!STR.en.queueWrongAccount && !!STR.ar.queueWrongAccount, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

// --- S1: write gate loop + cancel --------------------------------------
{
  setAuthSessionId(newAuthSessionId()); // session A
  // (a) EXTENSION: a second write's 429 extends the pause while a
  // waiter sleeps — the waiter must fire only after the EXTENDED
  // pause, not the original one (old code fired at ~0.3s).
  let calls = 0;
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    if (method !== 'POST') return ok(200, {});
    calls += 1;
    if (calls === 1) return ok(429, { message: 'rate limited' }, { 'Retry-After': '0.3' });
    if (calls === 2) { await sleep(50); return ok(429, { message: 'rate limited' }, { 'Retry-After': '0.9' }); }
    return ok(201, { sha: 'w1' });
  };
  const tSeed = Date.now();
  const p1 = ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }).catch(() => {});
  const p2 = ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }).catch(() => {});
  await sleep(20); // let the seed 429 land: gate paused until ~+300ms
  check('S1 gate extension: the seed 429 paused the gate', getWriteGateState().paused === true, JSON.stringify(getWriteGateState()));
  const tW = Date.now();
  const pW = ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' });
  const rW = await pW;
  const firedAfter = Date.now() - tW;
  await Promise.allSettled([p1, p2]);
  // The extender's 429 lands at ~+50ms and pushes the gate to
  // ~+950ms; the waiter started at ~+20ms, so it must fire ~930ms
  // after its start — never at the original ~300ms.
  check('S1 gate extension: the waiter fires only after the EXTENDED pause', rW.sha === 'w1' && firedAfter >= 700 && firedAfter < 3000, `firedAfter=${firedAfter}ms`);
  check('S1 gate extension: the gate is clear once the pause expires', getWriteGateState().paused === false);
  // (b) CANCEL: a wait aborts on session change — no request sent.
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method || 'GET').toUpperCase() === 'POST') return ok(429, { message: 'rate limited' }, { 'Retry-After': '2' });
    return ok(200, {});
  };
  try { await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }); } catch { /* expected 429: gate paused ~2s */ }
  check('S1 gate cancel: the gate is paused ~2s before the switch', getWriteGateState().paused === true && getWriteGateState().pausedMs > 1500, JSON.stringify(getWriteGateState()));
  let wCalls = 0;
  globalThis.fetch = async () => { wCalls += 1; return ok(201, { sha: 'w' }); };
  const tCancel = Date.now();
  const pCancel = ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' });
  await sleep(100);
  setAuthSessionId(newAuthSessionId()); // the logout/login switch
  let cancelErr = null;
  try { await pCancel; } catch (e) { cancelErr = e; }
  const cancelMs = Date.now() - tCancel;
  check('S1 gate cancel: the wait aborts with session_changed', cancelErr?.code === 'session_changed', `code=${cancelErr?.code} message=${cancelErr?.message}`);
  check('S1 gate cancel: it aborts fast, well before the 2s gate expiry', cancelMs < 1000, `cancelMs=${cancelMs}`);
  check('S1 gate cancel: NO request was sent for the cancelled write', wCalls === 0, `wCalls=${wCalls}`);
  // (c) After the switch, a new write under the new session is not
  // blocked by the old gate (setAuthSessionId zeroes it).
  const tNew = Date.now();
  const rNew = await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' });
  check('S1 gate cancel: a write under the NEW session proceeds at once', rNew.sha === 'w' && Date.now() - tNew < 500 && wCalls === 1, `waited=${Date.now() - tNew}ms wCalls=${wCalls}`);
  // (d) session_changed is final: withRetry must NOT retry it (a
  // retry would re-send the old session's write under the new one).
  let attempts = 0;
  try {
    await withRetry(() => { attempts += 1; throw sessionChangedError(); }, { attempts: 3, baseDelayMs: 1 });
  } catch (e) { /* expected */ }
  check('S1 withRetry: session_changed is NOT retried (1 attempt)', attempts === 1, `attempts=${attempts}`);
  check('S1 isTransientError: session_changed is not transient', isTransientError(sessionChangedError()) === false);
}

// --- S2: queue isolation by GitHub user id -----------------------------
{
  const userA = { id: 111, login: 'alice' };
  const userB = { id: 222, login: 'bob' };
  const qA = { dest: { repo: 'alice/silent-ember', branch: 'main', basePath: '', owner: 'alice', repoName: 'silent-ember', ownerId: 111 }, files: [{ name: 'a.txt' }], status: 'staged', errors: null };
  const qB = { dest: { repo: 'bob/other', branch: 'main', basePath: '', owner: 'bob', repoName: 'other', ownerId: 222 }, files: [{ name: 'b.txt' }], status: 'staged', errors: null };
  // Legacy queue: staged before ownerId existed (the user's staged
  // test-r33-b.txt is exactly this shape).
  const qLegacy = { dest: { repo: 'alice/silent-ember', branch: 'main', basePath: '', owner: 'alice', repoName: 'silent-ember', ownerId: null }, files: [{ name: 'old.txt' }], status: 'staged', errors: null };
  check('S2 queueVisibleTo: ownerId match → visible to its owner', queueVisibleTo(qA, userA) === true);
  check('S2 queueVisibleTo: ownerId mismatch → hidden from the other account', queueVisibleTo(qA, userB) === false);
  check('S2 queueVisibleTo: legacy queue visible to the repo owner (fallback)', queueVisibleTo(qLegacy, userA) === true);
  check('S2 queueVisibleTo: legacy queue hidden from another account', queueVisibleTo(qLegacy, userB) === false);
  check('S2 queueVisibleTo: nothing visible with no user signed in', queueVisibleTo(qA, null) === false);
  const shown = visibleQueues([qA, qB, qLegacy], userA);
  check('S2 visibleQueues: A sees only A queues (stamped + legacy)', shown.length === 2 && shown.every((q) => q.dest.repo.startsWith('alice/')), `shown=${shown.map((q) => q.dest.repo).join(',')}`);
  const shownB = visibleQueues([qA, qB, qLegacy], userB);
  check('S2 visibleQueues: B sees only B queues', shownB.length === 1 && shownB[0].dest.repo === 'bob/other', `shown=${shownB.map((q) => q.dest.repo).join(',')}`);
  // Storage round-trip (Node has no IndexedDB/localStorage — polyfill
  // the localStorage fallback so the persisted shape is exercised).
  if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
  }
  await saveQueues([qA, qB, qLegacy]);
  const loaded = await loadQueues();
  check('S2 storage: ownerId survives a save/load round-trip', loaded.length === 3 && loaded.find((q) => q.dest.repo === 'alice/silent-ember' && q.dest.ownerId === 111) != null && loaded.find((q) => q.dest.repo === 'bob/other' && q.dest.ownerId === 222) != null, `loaded=${loaded.map((q) => `${q.dest.repo}:${q.dest.ownerId}`).join(',')}`);
  check('S2 storage: legacy ownerId null survives the round-trip', loaded.find((q) => q.files[0]?.name === 'old.txt')?.dest.ownerId === null);
  check('S2 storage: queueKey is UNCHANGED (repo@branch:path)', queueKey(qA.dest) === 'alice/silent-ember@main:');
  // Source wiring: App filters what UploadCentre receives, stamps
  // ownerId at staging, and UploadCentre refuses a foreign queue.
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  check('S2 wiring: App derives badge/active queue from VISIBLE queues only', appSrc.includes('visibleQueues(queues, user)') && appSrc.includes('queues={visible}'));
  check('S2 wiring: currentDest stamps the staging GitHub user id', appSrc.includes('ownerId: user?.id'));
  const ucSrc = readFileSync(`${PROJ}/src/components/UploadCentre.jsx`, 'utf8');
  check('S2 wiring: UploadCentre refuses a foreign queue before any publish', ucSrc.includes('queueVisibleTo(activeQueue, user)') && ucSrc.includes('t.queueWrongAccount'));
}

// --- S3: stale-result guard (source checks — React is not run here) ----
{
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const enterApp = appSrc.slice(appSrc.indexOf('const enterApp ='), appSrc.indexOf('const doLogin ='));
  check('S3 guard: enterApp captures the session before listRepos', enterApp.includes('const sessionAtList = getAuthSessionId();'));
  check('S3 guard: enterApp drops a stale list resolution', enterApp.includes('if (getAuthSessionId() !== sessionAtList) return;'));
  check('S3 guard: enterApp also guards the listRepos failure toast', enterApp.includes('if (getAuthSessionId() === sessionAtList) toast('));
  const refresh = appSrc.slice(appSrc.indexOf('const refresh ='), appSrc.indexOf('// Notifications open'));
  check('S3 guard: refresh captures the session before listRepos', refresh.includes('const sessionAtRefresh = getAuthSessionId();'));
  check('S3 guard: refresh drops a stale list AND a stale repo refresh', (refresh.match(/if \(getAuthSessionId\(\) !== sessionAtRefresh\) return;/g) || []).length === 2, `guards=${(refresh.match(/if \(getAuthSessionId\(\) !== sessionAtRefresh\) return;/g) || []).length}`);
  check('S3 guard: getAuthSessionId is imported in App.jsx', appSrc.includes('getAuthSessionId,'));
}

// --- S4: cache isolation + await the clear ------------------------------
{
  // Owner 111 saves; owner 222 must see NOTHING of it, and 111 gets
  // its own entries back — the keys are scoped, not just wiped.
  setCacheOwnerId(111);
  await saveCachedList('o/a', 'main', '', [{ name: 'a.txt', path: 'a.txt', type: 'file' }]);
  await saveEtag('https://api.github.com/repos/o/a/git/ref/heads/main', '"e-111"');
  await saveMeta('o/a', 'main', { lastHeadSha: 'head-111', lastSyncAt: Date.now() });
  await rememberSeenShas('o/a', 'main', { 'a.txt': 'sha-111' });
  setCacheOwnerId(222);
  check('S4 cache isolation: another account sees NO cached list', (await getCachedList('o/a', 'main', '')) == null);
  check('S4 cache isolation: another account sees NO stored ETag', (await getEtag('https://api.github.com/repos/o/a/git/ref/heads/main')) == null);
  check('S4 cache isolation: another account sees NO sync meta', (await getMeta('o/a', 'main')) == null);
  check('S4 cache isolation: another account sees NO seen SHAs', (await getSeenShas('o/a', 'main')).size === 0);
  setCacheOwnerId(111);
  check('S4 cache isolation: the owner still reads its own list', (await getCachedList('o/a', 'main', '')) != null);
  check('S4 cache isolation: the owner still reads its own ETag', (await getEtag('https://api.github.com/repos/o/a/git/ref/heads/main'))?.etag === '"e-111"');
  check('S4 cache isolation: the owner still reads its own seen SHAs', (await getSeenShas('o/a', 'main')).get('a.txt')?.has('sha-111') === true);
  // The wipe still clears everything (both owners), as before.
  setCacheOwnerId(222);
  await saveCachedList('o/b', 'main', '', [{ name: 'b.txt', path: 'b.txt', type: 'file' }]);
  await clearSyncCache();
  setCacheOwnerId(111);
  check('S4 wipe: clearSyncCache still drops the first owner entries', (await getCachedList('o/a', 'main', '')) == null);
  setCacheOwnerId(222);
  check('S4 wipe: clearSyncCache still drops the second owner entries', (await getCachedList('o/b', 'main', '')) == null);
  setCacheOwnerId(null);
  // Source wiring: signOut awaits the wipe and clears the owner;
  // enterApp sets the owner on login.
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const signOut = appSrc.slice(appSrc.indexOf('const signOut ='), appSrc.indexOf('const goHome ='));
  check('S4 wiring: signOut AWAITS clearSyncCache', signOut.includes('await clearSyncCache();'));
  check('S4 wiring: signOut clears the cache owner', signOut.includes('setCacheOwnerId(null);'));
  check('S4 wiring: enterApp sets the cache owner from the login user', appSrc.includes('setCacheOwnerId(nextUser?.id'));
}

// --- S5: concurrent-write MEASUREMENT (no behaviour change) ------------
// GitHub's docs recommend sequential mutating requests with >=1s
// between them. The app deliberately keeps blob concurrency 5 with no
// gap (the user's standing SPEED RULE: a 1s gap would take a 236-file
// publish from seconds to minutes). This section MEASURES the real
// behaviour against the rule and prints the projections — it imposes
// nothing. The numbers are reported in TEST-REPORT for her decision.
{
  class MockPub {
    constructor(repo) {
      this.repo = repo; this.head = 'headsha-A';
      this.blobPosts = 0; this.treePosts = 0; this.commitPosts = 0; this.patchAttempts = 0;
      this.blobStarts = []; this.blobEnds = []; this.inFlight = 0; this.maxInFlight = 0;
      this.blobLatencyMs = 50;
    }
    async fetch(url, options = {}) {
      const u = new URL(url);
      const method = (options.method || 'GET').toUpperCase();
      const path = u.pathname;
      if (method === 'GET' && path === `/repos/${this.repo}`) return ok(200, { full_name: this.repo, default_branch: 'main' });
      if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: this.head } });
      if (method === 'GET' && path.startsWith(`/repos/${this.repo}/git/commits/`)) return ok(200, { tree: { sha: `tree-${this.head}` } });
      if (method === 'GET' && path.includes('/git/trees/')) return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 }], truncated: false });
      if (method === 'POST' && path.endsWith('/git/blobs')) {
        this.blobPosts += 1;
        const started = Date.now();
        this.blobStarts.push(started);
        this.inFlight += 1; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        await sleep(this.blobLatencyMs);
        this.blobEnds.push(Date.now());
        this.inFlight -= 1;
        return ok(201, { sha: `blob-${this.blobPosts}` });
      }
      if (method === 'POST' && path.endsWith('/git/trees')) { this.treePosts += 1; return ok(201, { sha: `treesha-${this.treePosts}` }); }
      if (method === 'POST' && path.endsWith('/git/commits')) { this.commitPosts += 1; return ok(201, { sha: `commitsha-${this.commitPosts}` }); }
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
  setAuthSessionId(newAuthSessionId());
  const REPO = 'tester3531/pub';
  const mock = new MockPub(REPO);
  globalThis.fetch = mock.fetch.bind(mock);
  const N = 10;
  const files = Array.from({ length: N }, (_, i) => ({ target: `f${i}.bin`, base64: '//4AAQ==', status: 'new', sha: null }));
  const t0 = Date.now();
  const results = await publishFilesBulk({ mode: 'real', token: T, repo: REPO, branch: 'main', message: 'Add files via upload', files, demoTree: null, retryDelayMs: 1 });
  const totalMs = Date.now() - t0;
  const gaps = mock.blobStarts.slice(1).map((s, i) => s - mock.blobStarts[i]);
  const medianGap = gaps.length ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : 0;
  const sequentialMs = N * mock.blobLatencyMs;
  const oneSecondGapMs = (N - 1) * 1000 + sequentialMs;
  console.log(`MEASURE concurrent writes: ${N} binary blobs, blob latency ${mock.blobLatencyMs}ms, default concurrency 5`);
  console.log(`MEASURE total publish: ${totalMs}ms | max concurrent blob POSTs: ${mock.maxInFlight} | median gap between blob sends: ${medianGap}ms`);
  console.log(`MEASURE projections: sequential (no overlap) ~= ${sequentialMs}ms | sequential + 1s gap ~= ${oneSecondGapMs}ms`);
  check('S5 measure: the publish succeeds (all files land)', results.length === N && results.every((r) => r.ok) && mock.commitPosts === 1 && mock.patchAttempts === 1, `ok=${results.filter((r) => r.ok).length}/${N}`);
  check('S5 measure: blob POSTs ARE concurrent (max in flight >= 2)', mock.maxInFlight >= 2, `maxInFlight=${mock.maxInFlight}`);
  check('S5 measure: NO 1s gap between blob sends (median gap < 500ms)', medianGap < 500, `medianGap=${medianGap}ms`);
  check('S5 measure: the whole publish is far faster than the 1s-gap projection', totalMs < oneSecondGapMs / 2, `totalMs=${totalMs} projection=${oneSecondGapMs}ms`);
}

console.log(`\nTEST3531: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
