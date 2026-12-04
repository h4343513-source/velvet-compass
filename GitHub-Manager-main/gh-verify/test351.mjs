// test351.mjs — Round 35.1: the ChatGPT V35 review fixes (approved by
// the user 2026-12-03, "ابداي الجولة 35.1").
//
// Node-level tests for:
//  (L) lastSyncAt means last APPLIED (SyncEngine): a 304 with a
//      pending head, an observed-but-unconfirmed head, and a
//      same-head re-fire must NOT move it; only confirmApplied, an
//      expected-head adoption, and a first-sight adoption advance it.
//      setTarget restores it from meta. (ChatGPT V35 issue 2 —
//      verified true in code; its issue 1, the "5-minute Retry-After
//      cap", was verified WRONG — no fix, no test.)
//  (T) getCompleteTree descends into a truncated subdirectory instead
//      of throwing at once; it still throws tree_truncated when the
//      descent cannot prove the tree. (ChatGPT V35 issue 4.)
//  (X) source facts for the App/RepoFiles/FileViewer pieces: the
//      notice ack (issue 3), the row-time refresh (5a), the
//      cancel-edit reload (5b).
//
// Mocked GitHub only: no network, no token, no Heroku. Run:
// node gh-verify/test351.mjs
//
// Modelled on test35.mjs: same ok()/sleep()/until() helpers, same
// stateful-mock pattern, same repoCache in-memory fallback. Every
// scenario uses its own engine instance and stop()s it at the end.
// Distinct repo names ('tester351/...') so the shared in-memory cache
// never pollutes across scenarios.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { createSyncEngine } from '../github-manager/src/sync/SyncEngine.js';
import { getCompleteTree } from '../github-manager/src/github.js';
import { getMeta, saveMeta } from '../github-manager/src/storage/repoCache.js';
import { projectDir } from './paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = projectDir();
const T = 't-351';
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Bounded sleep-poll: true when fn() becomes true in time.
async function until(fn, tries = 60, ms = 50) {
  for (let i = 0; i < tries; i++) { if (fn()) return true; await sleep(ms); }
  return fn();
}
const gitSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

// --- A0: version + i18n (no new keys this round) ----------------------
check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('A0 i18n: 537 keys EN+AR, identical sets (+1 new key in 35.3.1: queueWrongAccount)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

// --- L1: a 304 with a pending head must NOT move lastSyncAt ----------
// (And it must NOT wipe the stored meta value either — saveMeta
// replaces the whole object, so the pass-through matters.)
{
  const REPO = 'tester351/l1';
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
  const t1 = engine.getState().lastSyncAt;
  check('L1 adopt: first-sight adoption sets lastSyncAt', typeof t1 === 'number' && t1 > 0, `lastSyncAt=${t1}`);
  head = 'head-2'; etag = '"e2"'; // an external push
  await engine.checkNow();
  await until(() => events.length === 1);
  check('L1 observed head: the push fires the event and stays pending', events.length === 1 && engine.getState().pendingHead === 'head-2', JSON.stringify(events));
  check('L1 observed head: lastSyncAt does NOT move on observing the head', engine.getState().lastSyncAt === t1, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  await engine.checkNow(); // answers 304: must RE-FIRE, not advance the time
  await until(() => events.length === 2, 40, 50);
  check('L1 304+pending: the pending head re-fires on the 304', events.length === 2 && events[1].head === 'head-2' && engine.getState().pendingHead === 'head-2', `events=${events.length}`);
  check('L1 304+pending: lastSyncAt does NOT move on the 304', engine.getState().lastSyncAt === t1, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  check('L1 304+pending: the stored meta keeps the last applied time (not wiped)', (await getMeta(REPO, 'main'))?.lastSyncAt === t1, JSON.stringify(await getMeta(REPO, 'main')));
  const gen = engine.getGeneration();
  const confirmed = await engine.confirmApplied({ repo: REPO, branch: 'main', head: 'head-2', generation: gen });
  check('L1 confirm: confirmApplied advances lastSyncAt', confirmed === true && engine.getState().lastSyncAt > t1 && engine.getState().pendingHead == null, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  engine.stop();
}

// --- L2: a same-head 200 re-fire must NOT move lastSyncAt ------------
{
  const REPO = 'tester351/l2';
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
  const t1 = engine.getState().lastSyncAt;
  head = 'head-2'; etag = '"e2"';
  await engine.checkNow();
  await until(() => events.length === 1);
  check('L2 observed head: lastSyncAt does NOT move on observing', engine.getState().lastSyncAt === t1, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  etag = '"e2b"'; // same head, fresh ETag: the next check answers 200, same head
  await engine.checkNow();
  await until(() => events.length === 2, 40, 50);
  check('L2 same-head 200: the pending head re-fires on the 200', events.length === 2 && events[1].head === 'head-2' && engine.getState().pendingHead === 'head-2', `events=${events.length}`);
  check('L2 same-head 200: lastSyncAt does NOT move on the re-fire', engine.getState().lastSyncAt === t1, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  engine.stop();
}

// --- L3: a 304 with NO pending head does NOT advance lastSyncAt ------
// (Strict round-35.1 contract: nothing was applied this cycle, so the
// "last synced" time stays at the last real application. lastCheckAt
// is the per-check time and keeps moving — see L3b.)
{
  const REPO = 'tester351/l3';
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
  const t1 = engine.getState().lastSyncAt;
  const c1 = engine.getState().lastCheckAt;
  await sleep(10);
  await engine.checkNow(); // answers 304, nothing pending
  await until(() => engine.getState().status === 'synced', 40, 50);
  check('L3 304, no pending: status stays synced, no event', events.length === 0 && engine.getState().status === 'synced', `events=${events.length} status=${engine.getState().status}`);
  check('L3 304, no pending: lastSyncAt does NOT move', engine.getState().lastSyncAt === t1, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  check('L3 304, no pending: lastCheckAt DOES move (it is the per-check time)', engine.getState().lastCheckAt > c1, `lastCheckAt=${engine.getState().lastCheckAt} c1=${c1}`);
  engine.stop();
}

// --- L4: setTarget restores lastSyncAt from meta ----------------------
// (Without this, the pill would show a blank "last synced" after a
// reopen until the next real application, now that a 304 no longer
// advances it.)
{
  const REPO = 'tester351/l4';
  await saveMeta(REPO, 'main', { lastHeadSha: 'head-old', lastSyncAt: 123456789 });
  const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: () => {} });
  await engine.setTarget(REPO, 'main', '');
  check('L4 restore: setTarget restores the last applied time from meta (no fetch yet)', engine.getState().lastSyncAt === 123456789 && engine.getState().lastHeadSha === 'head-old', `lastSyncAt=${engine.getState().lastSyncAt} head=${engine.getState().lastHeadSha}`);
  engine.stop();
}

// --- L5: an expected-head adoption DOES advance lastSyncAt -----------
{
  const REPO = 'tester351/l5';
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
  const t1 = engine.getState().lastSyncAt;
  await sleep(10);
  engine.notifyLocalWrite({ repo: REPO, branch: 'main', expectedHeadSha: 'head-2' });
  head = 'head-2';
  await engine.checkNow();
  await until(() => engine.getState().lastHeadSha === 'head-2');
  check('L5 expected adoption: the expected head is adopted silently (no event)', events.length === 0 && engine.getState().status === 'synced', `events=${events.length} status=${engine.getState().status}`);
  check('L5 expected adoption: lastSyncAt advances (the head WAS applied)', engine.getState().lastSyncAt > t1, `lastSyncAt=${engine.getState().lastSyncAt} t1=${t1}`);
  engine.stop();
}

// --- T1: getCompleteTree descends into a truncated subdirectory ------
// Root: top.txt + sub/. sub's recursive fetch truncates; the descent
// reads sub non-recursively (deep/ + a.txt) and deep recursively
// (b.txt). All three levels must land with full paths.
{
  const REPO = 'tester351/t1';
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const p = u.pathname;
    const seg = decodeURIComponent(p.split('/git/trees/')[1] || '');
    const rec = u.searchParams.get('recursive') === '1';
    if (p === `/repos/${REPO}/git/trees/main` && !rec) {
      return ok(200, { tree: [
        { path: 'top.txt', type: 'blob', mode: '100644', sha: gitSha('top\n'), size: 4 },
        { path: 'sub', type: 'tree', mode: '040000', sha: 'sub-sha' },
      ], truncated: false });
    }
    if (seg === 'sub-sha' && rec) return ok(200, { tree: [], truncated: true }); // truncates: descend
    if (seg === 'sub-sha' && !rec) {
      return ok(200, { tree: [
        { path: 'deep', type: 'tree', mode: '040000', sha: 'deep-sha' },
        { path: 'a.txt', type: 'blob', mode: '100644', sha: gitSha('a\n'), size: 2 },
      ], truncated: false });
    }
    if (seg === 'deep-sha' && rec) {
      return ok(200, { tree: [{ path: 'b.txt', type: 'blob', mode: '100644', sha: gitSha('b\n'), size: 2 }], truncated: false });
    }
    return ok(404, { message: `unexpected ${p} rec=${rec}` });
  };
  const got = await getCompleteTree(T, REPO, 'main');
  const paths = got.tree.map((n) => n.path).sort();
  check('T1 descent: the truncated subdirectory is proven by descending (all 3 levels land)', got.truncated === false && paths.includes('top.txt') && paths.includes('sub/a.txt') && paths.includes('sub/deep/b.txt'), `paths=${paths.join(',')}`);
}

// --- T2: the descent cannot prove the tree → tree_truncated ----------
// Every recursive fetch truncates and every non-recursive fetch yields
// one more child tree: the depth cap terminates it with the same plain
// tree_truncated error (zero writes — getCompleteTree only reads).
{
  const REPO = 'tester351/t2';
  let calls = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const p = u.pathname;
    const seg = decodeURIComponent(p.split('/git/trees/')[1] || '');
    const rec = u.searchParams.get('recursive') === '1';
    calls += 1;
    if (rec) return ok(200, { tree: [], truncated: true });
    return ok(200, { tree: [{ path: 'd', type: 'tree', mode: '040000', sha: `sha-${calls}` }], truncated: false });
  };
  let err = null;
  try { await getCompleteTree(T, REPO, 'main'); } catch (e) { err = e; }
  check('T2 unprovable descent: the depth cap throws tree_truncated', err?.code === 'tree_truncated', `code=${err?.code} message=${err?.message}`);
  check('T2 unprovable descent: the descent is bounded (no runaway requests)', calls < 40, `calls=${calls}`);
}

// --- T3: a truncated ROOT still throws tree_truncated -----------------
{
  const REPO = 'tester351/t3';
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === `/repos/${REPO}/git/trees/main`) return ok(200, { tree: [], truncated: true });
    return ok(404, { message: 'Not Found' });
  };
  let err = null;
  try { await getCompleteTree(T, REPO, 'main'); } catch (e) { err = e; }
  check('T3 truncated root: still throws tree_truncated', err?.code === 'tree_truncated', `code=${err?.code}`);
}

// --- X: bundle-level source facts -------------------------------------
{
  const src = readFileSync(join(PROJ, 'src/sync/SyncEngine.js'), 'utf8');
  const n = src.match(/lastSyncAt = Date.now\(\)/g) || [];
  check('X source: lastSyncAt advances in exactly 3 places (expected adoption, first-sight adoption, confirmApplied)', n.length === 3, `assignments=${n.length}`);
  check('X source: setTarget restores lastSyncAt from meta', src.includes("if (meta?.lastSyncAt) lastSyncAt = meta.lastSyncAt"));
  const appSrc = readFileSync(join(PROJ, 'src/App.jsx'), 'utf8');
  check('X source: App holds the notice ack (acknowledgedRef) and checks it before showing', appSrc.includes('acknowledgedRef') && appSrc.includes('ack.head === head'));
  const ghSrc = readFileSync(join(PROJ, 'src/github.js'), 'utf8');
  check('X source: getCompleteTree descends via collectSubtree with a depth cap', ghSrc.includes('collectSubtree') && ghSrc.includes('COMPLETE_TREE_MAX_DEPTH'));
  const rfSrc = readFileSync(join(PROJ, 'src/components/RepoFiles.jsx'), 'utf8');
  check('X source: the row-commit effect tracks syncTick and invalidates visible rows on a sync run', rfSrc.includes('prevRowSyncTickRef') && rfSrc.includes('wasSyncTriggered'));
  const fvSrc = readFileSync(join(PROJ, 'src/components/FileViewer.jsx'), 'utf8');
  check('X source: cancelling the edit reloads when a newer version is pending (cancelEdit)', fvSrc.includes('cancelEdit') && fvSrc.includes('if (newerVersionPending && onSyncNoticeReload) onSyncNoticeReload()')); // round 35.2: gated on the pending head, not the notice
}

console.log(`\nTEST351: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
