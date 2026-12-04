// test353.mjs — Round 35.3: the ChatGPT V35.2 review safety/sync
// fixes (approved by the user 2026-12-03, "ابداي الجولة 35.3").
//
// Six fixes, nothing else (no Octokit, no file-content cache, no
// webhook/SSE, no APK — rounds 36/37/38):
//  (1) In-flight GET sharing across accounts (P0): ghFetchDedup keyed
//      by method+path only, no auth identity — a GET started under
//      token A could hand its result to token B after a switch.
//      Now scoped to a random per-login authSessionId; logout also
//      clears the sync/file caches (repoCache) but KEEPS the staged
//      upload queues (user data).
//  (2) Confirm snapshot: confirmApplied is async and App used to
//      fire-and-forget it and clear the pending ref at once, while
//      the call sites passed NO argument — a reload for head A could
//      confirm a newer head B. Now the event {repo, branch, head,
//      generation} travels from the reload call site through
//      onSyncApplied(event) into confirmApplied(event), is AWAITED,
//      and the pending ref/state clears ONLY on true, for the
//      matching event.
//  (3) setTarget only on repo/branch change: the App effect with deps
//      [repoPath, branch] re-ran setTarget on EVERY folder
//      navigation (bumping the generation, clearing the pending head,
//      re-reading the IndexedDB meta). Now deps [branch] only; plus
//      a per-generation AbortController so a branch switch aborts
//      the stale in-flight HEAD check immediately.
//  (4) Bare 403: a 403 with no Retry-After and Remaining > 0 was
//      final 'forbidden', but GitHub's secondary limit can present
//      exactly that way. Now transient ONCE with a 60s floor wait;
//      a repeat is the permissions error. The 1h Retry-After cap
//      (RETRY_AFTER_MAX_MS = 3600000) is UNCHANGED.
//  (5) Single write scheduler: all writes pass through ghFetch's one
//      shared pause-on-limit gate (pausedUntil from Retry-After /
//      X-RateLimit-Reset, same 1h cap). Reads never set it and never
//      wait on it. Blob concurrency stays 5, no 1s gap — the speed
//      rule stands; the gate only waits when GitHub told us to.
//  (6) Server session binding: /api/prefs and /api/uploads now
//      require the X-Telegram-Init-Data header, verified with the
//      official HMAC; handlers use ONLY the SIGNED user id.
//
// Node-level tests only (the live behaviour is verify353.mjs).
// Mocked GitHub only: no network, no real token, no Heroku — except
// S6, which spawns the REAL server.js as a child (port 3033) with a
// test BOT_TOKEN and no database. Run: node gh-verify/test353.mjs
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ghFetch, ghFetchDedup, withRetry, isTransientError, isBare403,
  RETRY_AFTER_MAX_MS, BARE_403_FLOOR_MS, getWriteGateState,
  setAuthSessionId, newAuthSessionId, lastResponseEtag,
  publishFilesBulk,
} from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { createSyncEngine } from '../github-manager/src/sync/SyncEngine.js';
import {
  getCachedList, saveCachedList, getEtag, saveEtag,
  getMeta, saveMeta, clearSyncCache,
} from '../github-manager/src/storage/repoCache.js';
import { projectDir } from './paths.mjs';

const PROJ = projectDir();
const T = 't-353';
// S1–S5 replace globalThis.fetch with mocks and never restore it;
// S6 needs the REAL fetch to talk to the spawned server — saved here.
const realFetch = globalThis.fetch;
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, tries = 60, ms = 50) {
  for (let i = 0; i < tries; i++) { if (fn()) return true; await sleep(ms); }
  return fn();
}

// --- A0: version + i18n (no new keys this round) ----------------------
check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('A0 i18n: 537 keys EN+AR, identical sets (+1 new key in 35.3.1: queueWrongAccount)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

// --- S1: session isolation — a GET in flight under A never lands in B
{
  setAuthSessionId(newAuthSessionId()); // session A
  let resolveA = null;
  const gateA = new Promise((r) => { resolveA = r; });
  globalThis.fetch = async () => { await gateA; return ok(200, { sha: 'aaa' }); };
  const pA = ghFetchDedup(T, '/repos/x/commits?per_page=1');
  setAuthSessionId(newAuthSessionId()); // session B — the switch clears the in-flight map
  globalThis.fetch = async () => ok(200, { sha: 'bbb' });
  const rB = await ghFetchDedup(T, '/repos/x/commits?per_page=1');
  check('S1 token switch: B makes its OWN request (no shared in-flight promise)', rB.sha === 'bbb', JSON.stringify(rB));
  resolveA();
  const rA = await pA;
  check("S1 token switch: A's late answer still resolves to A's own data", rA.sha === 'aaa', JSON.stringify(rA));
  // The ETag map is session-scoped too.
  globalThis.fetch = async () => ok(200, { object: { sha: 'h1' } }, { ETag: '"e1"' });
  await ghFetch(T, '/repos/x/git/ref/heads/main');
  check('S1 etag: the ref GET recorded its ETag under this session', lastResponseEtag('/repos/x/git/ref/heads/main') === '"e1"', String(lastResponseEtag('/repos/x/git/ref/heads/main')));
  setAuthSessionId(newAuthSessionId()); // session C
  check('S1 etag: a new session sees NO ETag from the old one', lastResponseEtag('/repos/x/git/ref/heads/main') === null, String(lastResponseEtag('/repos/x/git/ref/heads/main')));
  // Logout wipes the sync/file caches (lists, etags, meta) — in node
  // the in-memory fallback stands in for IndexedDB.
  await saveCachedList('tester353/s1', 'main', '', [{ name: 'a.txt', path: 'a.txt', type: 'file' }]);
  await saveEtag('https://api.github.com/repos/tester353/s1/git/ref/heads/main', '"e-s1"');
  await saveMeta('tester353/s1', 'main', { lastHeadSha: 'head-s1', lastSyncAt: Date.now() });
  await clearSyncCache();
  check('S1 logout: clearSyncCache drops the cached list', (await getCachedList('tester353/s1', 'main', '')) == null);
  check('S1 logout: clearSyncCache drops the stored ETag', (await getEtag('https://api.github.com/repos/tester353/s1/git/ref/heads/main')) == null);
  check('S1 logout: clearSyncCache drops the stored meta (applied head)', (await getMeta('tester353/s1', 'main')) == null);
  // ...but the staged queues are NOT the sync cache's business:
  // App.jsx signOut must not clear them (source check — the queues
  // live in pendingStore 'queues-v1', a different store entirely).
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const signOut = appSrc.slice(appSrc.indexOf('const signOut ='), appSrc.indexOf('const goHome ='));
  check('S1 logout: signOut keeps the staged queues (no setQueues([]) call there)', !/\n\s*setQueues\(\[\]\);\n/.test(signOut) && !/\n\s*setActiveQueueKey\(null\);\n/.test(signOut), signOut.replace(/\n/g, ' ').slice(0, 200));
  check('S1 logout: signOut mints a new session id + wipes the sync cache', signOut.includes('setAuthSessionId(newAuthSessionId())') && signOut.includes('clearSyncCache()'));
}

// --- S2: confirm snapshot — an old load must not confirm a newer head
{
  const REPO = 'tester353/c1';
  const events = [];
  let head = 'head-1';
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) return ok(200, { object: { sha: head } }, { ETag: `"${head}"` });
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget(REPO, 'main', '');
  engine.start();
  await until(() => engine.getState().lastHeadSha === 'head-1');
  head = 'head-2';
  await engine.checkNow();
  await until(() => events.length === 1);
  head = 'head-3';
  await engine.checkNow();
  await until(() => events.length === 2);
  const ev1 = events[0]; const ev2 = events[1];
  check('S2 two rapid heads: the first event is head-2, the second head-3', ev1.head === 'head-2' && ev2.head === 'head-3', JSON.stringify(events));
  const okOld = await engine.confirmApplied(ev1);
  check('S2 confirm snapshot: confirming the OLD head (head-2) returns false', okOld === false, `ok=${okOld}`);
  check('S2 confirm snapshot: the pending head is STILL head-3 after the stale confirm', engine.getState().pendingHead === 'head-3', `pending=${engine.getState().pendingHead}`);
  check('S2 confirm snapshot: a confirm with a wrong generation returns false', (await engine.confirmApplied({ repo: REPO, branch: 'main', head: 'head-3', generation: 999 })) === false);
  check('S2 confirm snapshot: a confirm with no argument returns false', (await engine.confirmApplied(null)) === false);
  const okNew = await engine.confirmApplied(ev2);
  check('S2 confirm snapshot: confirming the NEW head (head-3) returns true', okNew === true, `ok=${okNew}`);
  check('S2 confirm snapshot: the head is applied and nothing is pending', engine.getState().lastHeadSha === 'head-3' && engine.getState().pendingHead == null, `head=${engine.getState().lastHeadSha} pending=${engine.getState().pendingHead}`);
  engine.stop();
  // App-level wiring (source checks — App.jsx is JSX, not importable
  // in node): the confirm is awaited, clears only on true, and the
  // call sites pass the event they loaded for.
  const appSrc2 = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  check('S2 wiring: confirmSyncApplied takes the event and awaits confirmApplied', appSrc2.includes('const confirmSyncApplied = useCallback(async (event) => {') && appSrc2.includes('ok = await syncRef.current.confirmApplied(obj)'));
  check('S2 wiring: the pending ref/state clears ONLY when the confirm returns true', appSrc2.includes('if (!ok) return false;') && appSrc2.includes('if (pendingSyncHeadRef.current && pendingSyncHeadRef.current.head === obj.head'));
  const rfSrc = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('S2 wiring: RepoFiles captures the event at load start and passes it to onSyncApplied', rfSrc.includes('const eventForThisLoad = syncEvent;') && rfSrc.includes('onSyncApplied(eventForThisLoad)'));
  const fvSrc = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  check('S2 wiring: FileViewer captures the event at load start and passes it to onSyncApplied', fvSrc.includes('const eventForThisLoad = syncEvent;') && fvSrc.includes('onSyncApplied(eventForThisLoad)'));
}

// --- S3: folder navigation must NOT re-target; branch switch aborts ---
{
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const navEffect = appSrc.slice(appSrc.indexOf('// Folder / branch navigation'), appSrc.indexOf('// Round 35: notifyLocalWrite is a pass-through'));
  check('S3 folder nav: the re-target effect depends on branch ONLY (no repoPath)', navEffect.includes('}, [branch]);') && !navEffect.includes('[repoPath, branch]'), navEffect.replace(/\n/g, ' ').slice(0, 240));
  const engSrc = readFileSync(`${PROJ}/src/sync/SyncEngine.js`, 'utf8');
  check('S3 abort: the engine holds a per-generation AbortController', engSrc.includes('let genController = null;') && engSrc.includes('genController = new AbortController();'));
  check('S3 abort: setTarget and stop abort the previous generation', (engSrc.match(/genController\.abort\(\)/g) || []).length === 2);
  check('S3 abort: the HEAD check runs with the generation controller signal', engSrc.includes('signal: myController?.signal || null'));
  // Live abort proof: the main ref GET respects the signal and is
  // killed mid-flight when the branch switches (a real fetch rejects
  // on abort; the mock below does the same).
  let fetchMain = 0; let fetchDev = 0;
  let mainAborted = false; let mainSettled = false;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname.includes('/tester353/ab/git/ref/heads/main')) {
      fetchMain += 1;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { mainSettled = true; resolve(ok(200, { object: { sha: 'head-main' } }, { ETag: '"em"' })); }, 5000);
        options.signal?.addEventListener('abort', () => { clearTimeout(t); mainAborted = true; const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }, { once: true });
      });
    }
    if (u.pathname.includes('/tester353/ab/git/ref/heads/dev')) {
      fetchDev += 1;
      return ok(200, { object: { sha: 'head-dev' } }, { ETag: '"ed"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: () => {} });
  await engine.setTarget('tester353/ab', 'main', '');
  engine.start();
  await until(() => fetchMain === 1);
  const t0 = Date.now();
  await engine.setTarget('tester353/ab', 'dev', ''); // switch mid-flight
  const abortedInTime = await until(() => mainAborted, 40, 50); // <= ~2s, not the 5s delay
  check('S3 abort: the stale main HEAD check is ABORTED within ~2s of the switch', abortedInTime && Date.now() - t0 < 2500, `aborted=${mainAborted} elapsed=${Date.now() - t0}ms`);
  check('S3 abort: the aborted check never settled with data', mainSettled === false, `settled=${mainSettled}`);
  await until(() => engine.getState().lastHeadSha === 'head-dev');
  check("S3 abort: the engine adopted the dev head (no leak from 'main')", engine.getState().target?.branch === 'dev' && engine.getState().lastHeadSha === 'head-dev' && fetchDev === 1, `branch=${engine.getState().target?.branch} head=${engine.getState().lastHeadSha} devFetches=${fetchDev}`);
  engine.stop();
}

// --- S4: bare 403 — transient ONCE with a 60s floor, then forbidden ---
{
  check('S4 bare 403: isBare403 is true for a bare 403', isBare403({ status: 403, code: 'forbidden' }) === true);
  check('S4 bare 403: isBare403 is false with Retry-After or Remaining 0', isBare403({ status: 403, retryAfterMs: 1000 }) === false && isBare403({ status: 403, rateLimitRemaining: 0, rateLimitResetMs: 1000 }) === false);
  check('S4 bare 403: transient on attempt 1, final on attempt 2', isTransientError({ status: 403 }) === true && isTransientError({ status: 403 }, 2) === false);
  check('S4 bare 403: the 1h Retry-After cap is UNCHANGED', RETRY_AFTER_MAX_MS === 3600000 && BARE_403_FLOOR_MS === 60_000, `cap=${RETRY_AFTER_MAX_MS} floor=${BARE_403_FLOOR_MS}`);
  let calls = 0; let thrown = null;
  const t0 = Date.now();
  try {
    await withRetry(async () => { calls += 1; throw Object.assign(new Error('GitHub refused (403)'), { status: 403, code: 'forbidden' }); }, { attempts: 3, baseDelayMs: 1, bare403FloorMs: 20 });
  } catch (e) { thrown = e; }
  const elapsed = Date.now() - t0;
  check('S4 bare 403: retried ONCE (2 calls), then reported as the permissions error', calls === 2 && thrown?.code === 'forbidden' && thrown?.status === 403, `calls=${calls} code=${thrown?.code}`);
  check('S4 bare 403: the one retry waited the floor (not the 1ms backoff)', elapsed >= 18, `elapsed=${elapsed}ms`);
  let calls2 = 0;
  const out = await withRetry(async () => { calls2 += 1; if (calls2 === 1) throw Object.assign(new Error('x'), { status: 403, code: 'forbidden' }); return 'ok-after-bare-403'; }, { attempts: 3, baseDelayMs: 1, bare403FloorMs: 1 });
  check('S4 bare 403: a retry that then succeeds returns its value', out === 'ok-after-bare-403' && calls2 === 2, `out=${out} calls=${calls2}`);
}

// --- S5: single write scheduler — one shared pause-on-limit gate ------
{
  // (a) A READ 429 does NOT pause the write gate.
  globalThis.fetch = async () => ok(429, { message: 'rate limited' }, { 'Retry-After': '1' });
  try { await ghFetch(T, '/repos/x'); } catch { /* expected 429 */ }
  check('S5 write gate: a READ 429 does NOT pause the write gate', getWriteGateState().paused === false, JSON.stringify(getWriteGateState()));
  // (b) A WRITE 429 with Retry-After DOES pause it.
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    if (method === 'POST') return ok(429, { message: 'rate limited' }, { 'Retry-After': '0.3' });
    return ok(200, {});
  };
  try { await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }); } catch { /* expected 429 */ }
  const gate = getWriteGateState();
  check('S5 write gate: a WRITE 429 with Retry-After pauses the gate', gate.paused === true && gate.pausedMs > 200 && gate.pausedMs <= 300, `pausedMs=${gate.pausedMs}`);
  // (c) A read issued while the gate is paused does NOT wait.
  globalThis.fetch = async () => ok(200, { ok: true });
  const tRead = Date.now();
  await ghFetch(T, '/repos/x');
  check('S5 write gate: a read issued while paused returns at once', Date.now() - tRead < 200, `readMs=${Date.now() - tRead}`);
  // (d) A write issued while the gate is paused waits it out, then succeeds.
  let writeAt = 0;
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method || 'GET').toUpperCase() === 'POST') { writeAt = Date.now(); return ok(201, { sha: 'w1' }); }
    return ok(200, {});
  };
  const tGate = Date.now();
  await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' });
  check('S5 write gate: a write issued while paused waits out the pause', writeAt - tGate >= 250 && writeAt - tGate < 1500, `waited=${writeAt - tGate}ms`);
  check('S5 write gate: the gate is clear once the pause expires', getWriteGateState().paused === false);
  // (e) A big-batch publish routes its writes through the single
  // scheduler: pre-seed the gate with a direct write 429, then the
  // publish's FIRST write (blob POST, concurrency 1) must wait it
  // out — and the publish still succeeds.
  class MockPub {
    constructor(repo) {
      this.repo = repo; this.head = 'headsha-A';
      this.blobPosts = 0; this.treePosts = 0; this.commitPosts = 0; this.patchAttempts = 0;
      this.blobTimes = [];
    }
    async fetch(url, options = {}) {
      const u = new URL(url);
      const method = (options.method || 'GET').toUpperCase();
      const path = u.pathname;
      if (method === 'GET' && path === `/repos/${this.repo}`) return ok(200, { full_name: this.repo, default_branch: 'main' });
      if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: this.head } });
      if (method === 'GET' && path.startsWith(`/repos/${this.repo}/git/commits/`)) return ok(200, { tree: { sha: `tree-${this.head}` } });
      if (method === 'GET' && path.includes('/git/trees/')) return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 }], truncated: false });
      if (method === 'POST' && path.endsWith('/git/blobs')) { this.blobPosts += 1; this.blobTimes.push(Date.now()); return ok(201, { sha: `blob-${this.blobPosts}` }); }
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
  const REPO = 'tester353/pub';
  const mock = new MockPub(REPO);
  // Seed the gate: a direct write 429 (Retry-After 0.5s) right now.
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method || 'GET').toUpperCase() === 'POST') return ok(429, { message: 'rate limited' }, { 'Retry-After': '0.5' });
    return ok(200, {});
  };
  try { await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }); } catch { /* expected 429 */ }
  const tSeed = Date.now();
  check('S5 publish: the gate is paused before the publish starts', getWriteGateState().paused === true, JSON.stringify(getWriteGateState()));
  globalThis.fetch = mock.fetch.bind(mock);
  const results = await publishFilesBulk({ mode: 'real', token: T, repo: REPO, branch: 'main', message: 'Add files via upload', files: [{ target: 'a.bin', base64: '//4AAQ==', status: 'new', sha: null }], demoTree: null, retryDelayMs: 1, concurrency: 1 });
  check('S5 publish: the publish still succeeds through the gate', results.length === 1 && results[0].ok && mock.commitPosts === 1 && mock.patchAttempts === 1, `results=${JSON.stringify(results)} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('S5 publish: the first write waited out the shared pause', mock.blobTimes.length === 1 && mock.blobTimes[0] - tSeed >= 400 && mock.blobTimes[0] - tSeed < 1500, `firstBlobAfterSeed=${mock.blobTimes.length ? mock.blobTimes[0] - tSeed : 'none'}ms`);
  check('S5 publish: results.headSha === the landed commit SHA', results.headSha === 'commitsha-1', `headSha=${results.headSha}`);
}

// --- S6: server session binding — the REAL server.js, port 3033 ------
{
  const BOT_TOKEN = 'test-bot-token-353';
  const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3033', BOT_TOKEN }, stdio: 'ignore' });
  const BASE = 'http://localhost:3033';
  function makeInitData(userId, tokenOverride) {
    const user = JSON.stringify({ id: userId, first_name: 'Test', username: 'tester353' });
    const authDate = String(Math.floor(Date.now() / 1000));
    const pairs = [`auth_date=${authDate}`, `user=${user}`].sort();
    const secret = createHmac('sha256', 'WebAppData').update(tokenOverride || BOT_TOKEN).digest();
    const hash = createHmac('sha256', secret).update(pairs.join('\n')).digest('hex');
    return new URLSearchParams({ auth_date: authDate, user, hash }).toString();
  }
  try {
    // S5 left globalThis.fetch mocked to the GitHub mock — restore the
    // real fetch or the health poll below talks to the mock (404) and
    // never sees the server (proven manually: the server answers 200).
    globalThis.fetch = realFetch;
    let up = false;
    for (let i = 0; i < 30; i++) { try { const r = await fetch(`${BASE}/api/health`); if (r.ok) { up = true; break; } } catch {} await sleep(500); }
    check('S6 server: the spawned server answers /api/health', up);
    if (up) {
      const noHdr = await fetch(`${BASE}/api/prefs/123`);
      check('S6 session: GET /api/prefs WITHOUT the header → 401', noHdr.status === 401, `status=${noHdr.status}`);
      const noHdrPost = await fetch(`${BASE}/api/prefs/123`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: 'en' }) });
      check('S6 session: POST /api/prefs WITHOUT the header → 401', noHdrPost.status === 401, `status=${noHdrPost.status}`);
      const noHdrUp = await fetch(`${BASE}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ telegram_user_id: '123', repo: 'x/y' }) });
      check('S6 session: POST /api/uploads WITHOUT the header → 401', noHdrUp.status === 401, `status=${noHdrUp.status}`);
      const forged = makeInitData(111, 'wrong-bot-token');
      const forgedRes = await fetch(`${BASE}/api/prefs/111`, { headers: { 'X-Telegram-Init-Data': forged } });
      check('S6 session: a FORGED initData (wrong BOT_TOKEN) → 401', forgedRes.status === 401, `status=${forgedRes.status}`);
      const valid = makeInitData(111);
      const validRes = await fetch(`${BASE}/api/prefs/111`, { headers: { 'X-Telegram-Init-Data': valid } });
      const validJson = await validRes.json().catch(() => ({}));
      check('S6 session: a VALID initData → 200 (no DB: stored false)', validRes.status === 200 && validJson.ok === true && validJson.stored === false, `status=${validRes.status} body=${JSON.stringify(validJson)}`);
      // The signed id wins: a valid session for user 111 asking for
      // /api/prefs/999 (a DIFFERENT url id) is still accepted — the
      // URL id is not the access key; the server ignores it.
      const otherRes = await fetch(`${BASE}/api/prefs/999`, { headers: { 'X-Telegram-Init-Data': valid } });
      check('S6 session: a valid session for user 111 asking for url id 999 → 200 (URL id ignored)', otherRes.status === 200, `status=${otherRes.status}`);
      const upRes = await fetch(`${BASE}/api/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': valid }, body: JSON.stringify({ telegram_user_id: '999', repo: 'x/y', status: 'done' }) });
      const upJson = await upRes.json().catch(() => ({}));
      check('S6 session: a VALID initData on /api/uploads → 200 (stored false, no DB)', upRes.status === 200 && upJson.ok === true && upJson.stored === false, `status=${upRes.status} body=${JSON.stringify(upJson)}`);
    }
  } finally {
    server.kill();
  }
  // Source wiring: the handlers use ONLY the signed id, and the
  // client sends the header on all three calls.
  const srvSrc = readFileSync(`${PROJ}/server.js`, 'utf8');
  check('S6 wiring: requireTelegramSession exists and verifies with the HMAC helper', srvSrc.includes('function requireTelegramSession') && srvSrc.includes("verifyTelegramInitData(req.get('X-Telegram-Init-Data')"));
  check('S6 wiring: the prefs handlers use the SIGNED id, never the URL id', srvSrc.includes('req.telegramUser.id') && !srvSrc.includes('req.params.telegramUserId'));
  check('S6 wiring: the uploads handler uses the SIGNED id, never the body id', !srvSrc.includes('telegram_user_id || null') && srvSrc.includes('[String(req.telegramUser.id)'));
  check('S6 wiring: rejectTokenField still guards the POST bodies', srvSrc.includes('function rejectTokenField'));
  const appSrc3 = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  check('S6 wiring: the client sends X-Telegram-Init-Data on prefs GET/POST and uploads', (appSrc3.match(/'X-Telegram-Init-Data':/g) || []).length === 3, `header literals=${(appSrc3.match(/'X-Telegram-Init-Data':/g) || []).length}`);
}

console.log(`\nTEST353: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
