// test35.mjs — Round 35: sync reliability ONLY (the round-34 live
// failures, tests 4+5: the app hid the next real GitHub change).
//
// Node-level tests for the round-35 SyncEngine rewrite + the
// publishFilesBulk head-SHA return. Mocked GitHub only: no network,
// no token, no Heroku. Run: node gh-verify/test35.mjs
//
// Modelled on test34.mjs: same ok()/sleep()/check() helpers, same
// stateful-mock pattern with fetch counting, same repoCache in-memory
// fallback. Every scenario uses its own engine instance and stop()s
// it at the end; no real timer longer than ~3s per wait (sleep-poll
// loops, bounded). Distinct repo names ('tester35/...') so the shared
// in-memory cache never pollutes across scenarios.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { publishFilesBulk } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { createSyncEngine } from '../github-manager/src/sync/SyncEngine.js';
import { getMeta, saveMeta } from '../github-manager/src/storage/repoCache.js';
import { projectDir } from './paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = projectDir();
const T = 't-35';
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Bounded sleep-poll: true when fn() becomes true in time.
async function until(fn, tries = 60, ms = 50) {
  for (let i = 0; i < tries; i++) { if (fn()) return true; await sleep(ms); }
  return fn();
}

// --- A0: version + i18n (3 new keys this round) ----------------------
check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('A0 i18n: 537 keys EN+AR, identical sets (3 new round-35 keys)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  const keys = ['syncBranchMissing', 'syncLastCheck', 'syncLastSync'];
  check('A0 i18n: the 3 new keys exist in EN+AR, non-empty', keys.every((k) => typeof STR.en[k] === 'string' && STR.en[k].length > 0 && typeof STR.ar[k] === 'string' && STR.ar[k].length > 0), keys.map((k) => `${k}=${STR.en[k] || '?'} / ${STR.ar[k] || '?'}`).join(' | '));
}

// --- H1: hydration — start() before setTarget resolves fetches nothing
{
  let fetchCount = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      return ok(200, { object: { sha: 'head-1' } }, { ETag: '"e1"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: () => {} });
  const p = engine.setTarget('tester35/h1', 'main', '');
  engine.start(); // the app's REAL order: setTarget NOT awaited before start()
  check('H1 hydration: NO ref fetch before hydration completes (start called immediately)', fetchCount === 0, `fetches=${fetchCount}`);
  await p;
  await until(() => engine.getState().lastHeadSha === 'head-1');
  check('H1 hydration: exactly one check runs once hydration lands, and adopts the head', fetchCount === 1 && engine.getState().lastHeadSha === 'head-1', `fetches=${fetchCount} head=${engine.getState().lastHeadSha}`);
  engine.stop();
}

// --- H2: repo switch during an IndexedDB wait ------------------------
// A's meta load is still in flight when B's setTarget lands; A's late
// answer must NOT touch B's meta/state.
{
  await saveMeta('tester35/h2a', 'main', { lastHeadSha: 'head-A-old', lastSyncAt: Date.now() });
  let fetchCount = 0;
  globalThis.fetch = async () => { fetchCount += 1; return ok(404, { message: 'Not Found' }); };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: () => {} });
  const pA = engine.setTarget('tester35/h2a', 'main', '');
  const pB = engine.setTarget('tester35/h2b', 'main', ''); // before A's meta resolves
  await pA; await pB;
  check("H2 switch mid-meta: A's late meta load did NOT overwrite B's state", engine.getState().target?.repo === 'tester35/h2b' && engine.getState().lastHeadSha == null, `target=${engine.getState().target?.repo} head=${engine.getState().lastHeadSha}`);
  check("H2 switch mid-meta: A's meta is untouched", (await getMeta('tester35/h2a', 'main'))?.lastHeadSha === 'head-A-old', JSON.stringify(await getMeta('tester35/h2a', 'main')));
  check('H2 switch mid-meta: no fetch fired (engine never started)', fetchCount === 0, `fetches=${fetchCount}`);
  engine.stop();
}

// --- H3: branch switch mid-HEAD-request ------------------------------
{
  const events = [];
  let fetchMain = 0; let fetchDev = 0;
  let resolveMain = null;
  const gateMain = new Promise((r) => { resolveMain = r; });
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/tester35/h3/git/ref/heads/main')) {
      fetchMain += 1;
      await gateMain; // the 'main' ref answer is gated mid-flight
      return ok(200, { object: { sha: 'head-main' } }, { ETag: '"em"' });
    }
    if (u.pathname.includes('/tester35/h3/git/ref/heads/dev')) {
      fetchDev += 1;
      return ok(200, { object: { sha: 'head-dev' } }, { ETag: '"ed"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget('tester35/h3', 'main', '');
  engine.start();
  await until(() => fetchMain === 1);
  check('H3 branch switch: the main check is in flight (fetch started)', fetchMain === 1, `fetches=${fetchMain}`);
  await engine.setTarget('tester35/h3', 'dev', ''); // switch mid-flight
  resolveMain(); // the late 'main' answer lands AFTER the switch
  await until(() => engine.getState().lastHeadSha === 'head-dev');
  await sleep(150);
  check("H3 branch switch: the late 'main' answer emitted NO event for 'dev'", events.length === 0, JSON.stringify(events));
  check("H3 branch switch: NO meta saved for 'main' under the new target", (await getMeta('tester35/h3', 'main')) == null);
  check("H3 branch switch: the engine now watches 'dev' and adopted its head", engine.getState().target?.branch === 'dev' && engine.getState().lastHeadSha === 'head-dev' && fetchDev === 1, `branch=${engine.getState().target?.branch} head=${engine.getState().lastHeadSha} devFetches=${fetchDev}`);
  engine.stop();
}

// --- N1: notifyLocalWrite suppresses ONLY the expected SHA -----------
{
  const REPO = 'tester35/n1';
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
  engine.notifyLocalWrite({ repo: REPO, branch: 'main', expectedHeadSha: 'head-2' });
  await sleep(150);
  check('N1 expected SHA: the notify check itself fires no event', events.length === 0 && engine.getState().lastHeadSha === 'head-1', `events=${events.length}`);
  head = 'head-2';
  await engine.checkNow();
  await until(() => engine.getState().lastHeadSha === 'head-2');
  check('N1 expected SHA: the expected head is adopted silently (NO event)', events.length === 0 && engine.getState().status === 'synced' && engine.getState().pendingHead == null, `events=${events.length} status=${engine.getState().status}`);
  head = 'head-3';
  await engine.checkNow();
  await until(() => events.length === 1);
  check('N1 expected SHA: the NEXT head after the expected one fires the event', events.length === 1 && events[0].head === 'head-3' && engine.getState().pendingHead === 'head-3', JSON.stringify(events));
  engine.stop();
}

// --- N2: notify, then 304, then an external push → the event FIRES ---
// (The old suppressNextChange bug: the flag survived 304s and ate the
// next change. The expected SHA is a DIFFERENT head than the push, so
// the push must fire — and the expectation dies with it.)
{
  const REPO = 'tester35/n2';
  const events = [];
  let head = 'head-1'; let etag = '"e1"';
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
  await engine.setTarget(REPO, 'main', '');
  engine.start();
  await until(() => engine.getState().lastHeadSha === 'head-1');
  engine.notifyLocalWrite({ repo: REPO, branch: 'main', expectedHeadSha: 'head-2' });
  await sleep(200); // the notify check answers 304 — the expectation must survive it unspent
  check('N2 304: the 304 after notify fires no event and keeps the head', events.length === 0 && engine.getState().lastHeadSha === 'head-1', `events=${events.length}`);
  head = 'head-3'; etag = '"e3"'; // an external push to a head that is NOT the expected one
  await engine.checkNow();
  await until(() => events.length === 1);
  check('N2 304: the external push after the 304 FIRES the event (the old flag would have eaten it)', events.length === 1 && events[0].head === 'head-3', JSON.stringify(events));
  engine.stop();
}

// --- N3: a WRONG expected SHA (or another repo) never suppresses -----
{
  const REPO = 'tester35/n3';
  const events = [];
  let head = 'head-1'; let fetchCount = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      return ok(200, { object: { sha: head } }, { ETag: `"${head}"` });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget(REPO, 'main', '');
  engine.start();
  await until(() => engine.getState().lastHeadSha === 'head-1');
  engine.notifyLocalWrite({ repo: REPO, branch: 'main', expectedHeadSha: 'head-X' });
  head = 'head-2';
  await engine.checkNow();
  await until(() => events.length === 1);
  check('N3 wrong SHA: head-2 with expected head-X FIRES the event', events.length === 1 && events[0].head === 'head-2', JSON.stringify(events));
  const before = fetchCount;
  engine.notifyLocalWrite({ repo: 'tester35/other', branch: 'main', expectedHeadSha: 'head-9' });
  await sleep(200);
  check('N3 other repo: notify for repo B while watching repo A is ignored entirely (no check triggered)', fetchCount === before, `fetches=${fetchCount} before=${before}`);
  check('N3 other repo: the pending head is untouched by the ignored notify', engine.getState().pendingHead === 'head-2' && events.length === 1, `pending=${engine.getState().pendingHead}`);
  engine.stop();
}

// --- N4: notify with NO expected SHA re-checks but suppresses nothing
// (also covers the plain-string form of notifyLocalWrite).
{
  const REPO = 'tester35/n4';
  const events = [];
  let head = 'head-1'; let fetchCount = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      return ok(200, { object: { sha: head } }, { ETag: `"${head}"` });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget(REPO, 'main', '');
  engine.start();
  await until(() => engine.getState().lastHeadSha === 'head-1');
  const before = fetchCount;
  engine.notifyLocalWrite(); // no arg: no suppression, but a check is triggered
  await until(() => fetchCount > before);
  check('N4 no SHA: notify with no expected SHA still triggers a check', fetchCount > before, `fetches=${fetchCount} before=${before}`);
  head = 'head-2';
  await engine.checkNow();
  await until(() => events.length === 1);
  check('N4 no SHA: the new head after a bare notify FIRES the event', events.length === 1 && events[0].head === 'head-2', JSON.stringify(events));
  const gen = engine.getGeneration();
  check('N4 no SHA: the pending head confirms via the bound object form', (await engine.confirmApplied({ repo: REPO, branch: 'main', head: 'head-2', generation: gen })) === true && engine.getState().lastHeadSha === 'head-2');
  engine.notifyLocalWrite('head-3'); // plain-string form: the expected SHA for the current target
  head = 'head-3';
  await engine.checkNow();
  await until(() => engine.getState().lastHeadSha === 'head-3');
  check('N4 string form: notifyLocalWrite("head-3") adopts that head silently', events.length === 1 && engine.getState().status === 'synced', `events=${events.length} status=${engine.getState().status}`);
  engine.stop();
}

// --- C1: stale confirmApplied after a switch / stop changes nothing --
{
  const heads = new Map([['tester35/c1a', 'head-1'], ['tester35/c1b', 'head-B1'], ['tester35/c1c', 'head-1']]);
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const m = u.pathname.match(/\/repos\/(tester35\/[^/]+)\/git\/ref\/heads\/main/);
    if (m) return ok(200, { object: { sha: heads.get(m[1]) || 'head-1' } }, { ETag: `"${heads.get(m[1]) || 'head-1'}"` });
    return ok(404, { message: 'Not Found' });
  };
  // Switch variant: pending head for A, then setTarget(B), then confirm for A.
  const events = [];
  const statuses = [];
  const engine = createSyncEngine({ token: T, onStatus: (s) => statuses.push(s), onExternalChange: (e) => events.push(e) });
  await engine.setTarget('tester35/c1a', 'main', '');
  await engine.checkNow();
  await until(() => engine.getState().lastHeadSha === 'head-1');
  heads.set('tester35/c1a', 'head-2');
  await engine.checkNow();
  await until(() => events.length === 1);
  const genA = engine.getGeneration();
  await engine.setTarget('tester35/c1b', 'main', '');
  const nStatus = statuses.length;
  const confirmed = await engine.confirmApplied({ repo: 'tester35/c1a', branch: 'main', head: 'head-2', generation: genA });
  check('C1 stale confirm (switch): confirmApplied for the old repo returns false', confirmed === false, `confirmed=${confirmed}`);
  check("C1 stale confirm (switch): B's state is untouched (still watching B, nothing pending)", engine.getState().target?.repo === 'tester35/c1b' && engine.getState().lastHeadSha == null && engine.getState().pendingHead == null, JSON.stringify(engine.getState().target));
  check("C1 stale confirm (switch): no 'synced' emitted for B by the stale confirm", !statuses.slice(nStatus).includes('synced'), statuses.slice(nStatus).join(','));
  engine.stop();
  // Stop variant: pending head, then stop(), then confirm for the same repo.
  const statuses2 = [];
  const engine2 = createSyncEngine({ token: T, onStatus: (s) => statuses2.push(s), onExternalChange: () => {} });
  await engine2.setTarget('tester35/c1c', 'main', '');
  await engine2.checkNow();
  await until(() => engine2.getState().lastHeadSha === 'head-1');
  heads.set('tester35/c1c', 'head-2');
  await engine2.checkNow();
  await until(() => engine2.getState().pendingHead === 'head-2');
  const genC = engine2.getGeneration();
  engine2.stop();
  const nStatus2 = statuses2.length;
  const confirmed2 = await engine2.confirmApplied({ repo: 'tester35/c1c', branch: 'main', head: 'head-2', generation: genC });
  check('C1 stale confirm (stop): confirmApplied after stop() returns false', confirmed2 === false, `confirmed=${confirmed2}`);
  check("C1 stale confirm (stop): no 'synced' emitted by the stale confirm", !statuses2.slice(nStatus2).includes('synced'), statuses2.slice(nStatus2).join(','));
}

// --- C2: a bound confirm works; wrong generation / head do not -------
{
  const REPO = 'tester35/c2';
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
  const gen = engine.getGeneration();
  check('C2 confirm: wrong generation returns false and changes nothing', (await engine.confirmApplied({ repo: REPO, branch: 'main', head: 'head-2', generation: gen + 99 })) === false && engine.getState().pendingHead === 'head-2');
  check('C2 confirm: wrong head returns false and changes nothing', (await engine.confirmApplied({ repo: REPO, branch: 'main', head: 'head-zzz', generation: gen })) === false && engine.getState().pendingHead === 'head-2');
  check('C2 confirm: the right {repo, branch, head, generation} confirms', (await engine.confirmApplied({ repo: REPO, branch: 'main', head: 'head-2', generation: gen })) === true);
  check('C2 confirm: after confirm the head is applied and nothing is pending', engine.getState().lastHeadSha === 'head-2' && engine.getState().pendingHead == null && engine.getState().status === 'synced', `applied=${engine.getState().lastHeadSha} pending=${engine.getState().pendingHead} status=${engine.getState().status}`);
  engine.stop();
}

// --- R1: the unified rate-limit gate (429 / 403+Retry-After / 403+Remaining 0)
async function rateCase(label, repo, limitedResponse) {
  let fetchCount = 0; let limited = true;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes(`/repos/${repo}/git/ref/heads/main`)) {
      fetchCount += 1;
      if (limited) return limitedResponse();
      return ok(200, { object: { sha: 'head-1' } }, { ETag: '"e1"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const statuses = [];
  const engine = createSyncEngine({ token: T, onStatus: (s) => statuses.push(s), onExternalChange: () => {} });
  await engine.setTarget(repo, 'main', '');
  engine.start();
  await until(() => statuses.includes('rate-limited'), 60, 50);
  check(`R1 ${label}: the engine reports rate-limited`, statuses.includes('rate-limited'), statuses.join(','));
  check(`R1 ${label}: the pause gate is visible in state`, engine.getState().paused === true);
  check(`R1 ${label}: exactly ONE ref fetch so far`, fetchCount === 1, `fetches=${fetchCount}`);
  await engine.checkNow(); // explicit trigger during the pause
  await sleep(100);
  check(`R1 ${label}: an explicit checkNow() during the pause does NOT fetch`, fetchCount === 1, `fetches=${fetchCount}`);
  limited = false; // the reset passed: the single re-check succeeds
  await until(() => fetchCount >= 2, 70, 100);
  check(`R1 ${label}: ONE re-check fires after the pause ends`, fetchCount === 2, `fetches=${fetchCount}`);
  await sleep(200);
  check(`R1 ${label}: no second re-check right after (the 25s interval owns the next poll)`, fetchCount === 2, `fetches=${fetchCount}`);
  await until(() => engine.getState().status === 'synced', 40, 50);
  check(`R1 ${label}: the engine recovers to synced and unpauses`, engine.getState().status === 'synced' && engine.getState().paused === false, `status=${engine.getState().status}`);
  engine.stop();
}
await rateCase('429', 'tester35/r1a', () => new Response(JSON.stringify({ message: 'Too Many Requests' }), { status: 429, headers: { 'Retry-After': '2' } }));
await rateCase('403+Retry-After', 'tester35/r1b', () => new Response(JSON.stringify({ message: 'You have exceeded a secondary rate limit' }), { status: 403, headers: { 'Retry-After': '2', 'X-RateLimit-Remaining': '42' } }));
await rateCase('403+Remaining 0', 'tester35/r1c', () => new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 2) } }));

// --- R2: a long wait splits into wake-ups WITHOUT fetching -----------
// (20 minutes out: no fetch may happen before retryAt. The first
// wake-up is capped at 15 minutes, so within a 2s observation the
// engine must stay paused and fetch nothing — the fetch behaviour
// itself is proven with the short waits in R1.)
{
  let fetchCount = 0;
  const resetSec = Math.floor(Date.now() / 1000) + 20 * 60;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetSec) } });
    }
    return ok(404, { message: 'Not Found' });
  };
  const statuses = [];
  const engine = createSyncEngine({ token: T, onStatus: (s) => statuses.push(s), onExternalChange: () => {} });
  await engine.setTarget('tester35/r2', 'main', '');
  engine.start();
  await until(() => statuses.includes('rate-limited'), 60, 50);
  check('R2 long wait: the engine reports rate-limited', statuses.includes('rate-limited') && fetchCount === 1, `fetches=${fetchCount}`);
  await sleep(2000);
  check('R2 long wait: NO fetch within 2s while paused with a far-future reset', fetchCount === 1, `fetches=${fetchCount}`);
  check('R2 long wait: still paused after 2s (the wake-up has not fired early)', engine.getState().paused === true && engine.getState().status === 'rate-limited', `paused=${engine.getState().paused} status=${engine.getState().status}`);
  engine.stop(); // clears the 15-min wake-up timer so the process can exit
}

// --- B1: branch-missing (404 on the ref GET) --------------------------
{
  const REPO = 'tester35/b1';
  await saveMeta(REPO, 'main', { lastHeadSha: 'head-old', lastSyncAt: Date.now() });
  const events = [];
  let fetchCount = 0; let gone = true;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.includes('/git/ref/heads/main')) {
      fetchCount += 1;
      if (gone) return ok(404, { message: 'Not Found' });
      return ok(200, { object: { sha: 'head-new' } }, { ETag: '"en"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
  await engine.setTarget(REPO, 'main', '');
  check('B1 branch-missing: the cached head loads from meta before the check', engine.getState().lastHeadSha === 'head-old', `head=${engine.getState().lastHeadSha}`);
  engine.start();
  await until(() => engine.getState().status === 'branch-missing', 60, 50);
  check("B1 branch-missing: status is 'branch-missing' (NOT offline, NOT error)", engine.getState().status === 'branch-missing' && engine.getState().branchMissing === true, `status=${engine.getState().status}`);
  check('B1 branch-missing: exactly ONE ref fetch so far', fetchCount === 1, `fetches=${fetchCount}`);
  await sleep(2000);
  check('B1 branch-missing: the interval is stopped (no ref GET for 2s after)', fetchCount === 1, `fetches=${fetchCount}`);
  check('B1 branch-missing: the cache is kept read-only (meta still holds the old head)', (await getMeta(REPO, 'main'))?.lastHeadSha === 'head-old' && engine.getState().lastHeadSha === 'head-old', `meta=${JSON.stringify(await getMeta(REPO, 'main'))}`);
  gone = false; // the branch was recreated: an explicit check re-attempts
  await engine.checkNow();
  await until(() => fetchCount >= 2, 40, 50);
  check('B1 branch-missing: a later checkNow() re-attempts the ref GET', fetchCount === 2, `fetches=${fetchCount}`);
  await until(() => engine.getState().pendingHead === 'head-new', 40, 50);
  check('B1 branch-missing: the recreated branch recovers (new head observed, branchMissing cleared)', engine.getState().pendingHead === 'head-new' && engine.getState().branchMissing === false, `pending=${engine.getState().pendingHead} branchMissing=${engine.getState().branchMissing}`);
  engine.stop();
}

// --- G1: a pending head survives a checkNow() that answers 304 ------
{
  const REPO = 'tester35/g1';
  const events = [];
  let head = 'head-1'; let etag = '"e1"';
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
  await engine.setTarget(REPO, 'main', '');
  engine.start();
  await until(() => engine.getState().lastHeadSha === 'head-1');
  head = 'head-2'; etag = '"e2"';
  await engine.checkNow();
  await until(() => events.length === 1);
  check('G1 pending re-fire: the external push fires ONE event and stays pending', events.length === 1 && engine.getState().pendingHead === 'head-2', JSON.stringify(events));
  await engine.checkNow(); // answers 304: must RE-FIRE, not go silent
  await until(() => events.length === 2, 40, 50);
  check('G1 pending re-fire: the pending head re-fires on the next 304 checkNow()', events.length === 2 && events[1].head === 'head-2' && engine.getState().pendingHead === 'head-2', `events=${events.length}`);
  engine.stop();
}

// --- X: bundle-level source facts -------------------------------------
{
  const src = readFileSync(join(PROJ, 'src/sync/SyncEngine.js'), 'utf8');
  check('X source: no suppressNextChange anywhere in SyncEngine', !src.includes('suppressNextChange'));
  check('X source: expectedHeadSha present', src.includes('expectedHeadSha'));
  check('X source: branch-missing present', src.includes('branch-missing'));
  check('X source: getGeneration present', src.includes('getGeneration'));
  check('X source: hydration gate present', src.includes('hydrat'));
  check('X source: branchMissing in getState', src.includes('branchMissing'));
  check('X source: lastCheckAt + latencyMs tracked', src.includes('lastCheckAt') && src.includes('latencyMs'));
  const ghSrc = readFileSync(join(PROJ, 'src/github.js'), 'utf8');
  check('X source: publishFilesBulk attaches .headSha (landedHeadSha)', ghSrc.includes('headSha = landedHeadSha') && ghSrc.includes('landedHeadSha'));
}

// --- P: live mock publish — results.headSha is the landed commit -----
class Mock35 {
  constructor(repo) {
    this.repo = repo;
    this.head = 'headsha-A';
    this.blobPosts = 0; this.treePosts = 0; this.commitPosts = 0; this.patchAttempts = 0;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    if (method === 'GET' && path === `/repos/${this.repo}`) return ok(200, { full_name: this.repo, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: this.head } });
    if (method === 'GET' && path.startsWith(`/repos/${this.repo}/git/commits/`)) return ok(200, { tree: { sha: `tree-${this.head}` } });
    if (method === 'GET' && path.includes('/git/trees/')) return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 }], truncated: false });
    if (method === 'POST' && path.endsWith('/git/blobs')) { this.blobPosts += 1; return ok(201, { sha: `blob-${this.blobPosts}` }); }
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
{
  const REPO = 'tester35/pub';
  const mock = new Mock35(REPO);
  globalThis.fetch = mock.fetch.bind(mock);
  const pubOpts = (files) => ({ mode: 'real', token: T, repo: REPO, branch: 'main', message: 'Add files via upload', files, demoTree: null, retryDelayMs: 1, concurrency: 5 });
  const results = await publishFilesBulk(pubOpts([{ target: 'a.txt', text: 'hello\n', status: 'new', sha: null }]));
  check('P publish: one file publishes in one commit + one ref move', results.length === 1 && results[0].ok && mock.commitPosts === 1 && mock.patchAttempts === 1, `results=${JSON.stringify(results)} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('P publish: results.headSha === the landed commit SHA', results.headSha === 'commitsha-1', `headSha=${results.headSha}`);
  const empty = await publishFilesBulk(pubOpts([{ target: 'a.txt', text: 'hello\n', status: 'identical', sha: null }]));
  check('P publish: nothing to publish → empty array with headSha null', empty.length === 0 && empty.headSha === null, `length=${empty.length} headSha=${empty.headSha}`);
}

console.log(`\nTEST35: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
