// test27.mjs — Round 27: verify sync fix — verifyRef polls until the
// ref read converges before declaring ref_moved, and the delete is
// judged by the TREE (targets gone = the delete took effect) even
// when the ref settles on a different commit.
//
// Live incident (2026-12-02 14:47–14:50 CET, her phone, round-25
// build): she deleted RippleFiles-FileManager-main/play-* files. All
// four delete stages went green, but the final "Verifying the branch"
// step failed with ref_moved — the delete had ACTUALLY landed on
// GitHub (she found the file gone there; a manual Refresh proved
// it). Round 25's verifyRef judged on a single immediate ref read,
// and GitHub's ref read lagged the just-landed write by ~1–2s
// (replication lag). Round 27: verifyRef polls while the ref still
// shows the OLD head (the lag signature) — VERIFY_POLL_ATTEMPTS
// reads, VERIFY_POLL_DELAY_MS apart (~10s total since round 29) — and, when the ref
// settles on a DIFFERENT sha, checks the TREE: targets gone = the
// delete took effect (success), targets present = genuine ref_moved
// (final, no second delete — the round-25 rule).
// Run: node gh-verify/test27.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { commitDelete, EMPTY_TREE_SHA, VERIFY_POLL_ATTEMPTS, VERIFY_POLL_DELAY_MS } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = join(__dirname, '..', 'github-manager');
const USER = 'h4343513-source'; const REPO = 'test-azr-upload'; const BRANCH = 'main';
const T = 't-27';
const BASE = { token: T, owner: USER, repo: REPO, branch: BRANCH };
let failures = 0; let passes = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
function err(status, message) { return ok(status, { message }); }

// --- Mock GitHub: extends test25's MockGitHub25 with two new modes ---
// verifyLagReads: after the PATCH, the first N ref GETs return the
// OLD head ('headsha-A') before the ref converges on the new commit.
// verifyOtherGone: after the PATCH, ref GETs return 'other-sha' AND
// the recursive tree GET returns the tree WITHOUT the deleted
// targets (the mock records them from the tree POST body) — the ref
// moved to someone else's commit, but the delete took effect.
class MockGitHub27 {
  constructor({ treePaths = ['Cargo.toml', 'README.md'], verifyLagReads = 0, verifyOtherGone = false, verifyMismatch = false, truncated = false, patchLost = false } = {}) {
    this.treePaths = treePaths; this.verifyLagReads = verifyLagReads; this.verifyOtherGone = verifyOtherGone; this.verifyMismatch = verifyMismatch; this.truncated = truncated; this.patchLost = patchLost;
    this.head = 'headsha-A'; this.deletedPaths = [];
    this.stepCalls = { ref: 0, tree: 0, treePost: 0, commit: 0, commitPost: 0, patch: 0, contentsDelete: 0 };
    this.commitParents = []; this.patchAttempts = 0;
  }
  treeJson() {
    const paths = this.verifyOtherGone && this.patchAttempts > 0
      ? this.treePaths.filter((p) => !this.deletedPaths.includes(p))
      : this.treePaths;
    return { sha: 'treesha', truncated: this.truncated, tree: paths.map((p) => ({ path: p, type: 'blob', mode: '100644', sha: `blob-${p}`, size: 100 })) };
  }
  async fetch(url, init = {}) {
    const u = new URL(url); const path = u.pathname; const method = (init.method || 'GET').toUpperCase();
    if (!u.hostname.includes('api.github.com')) return err(404, 'Not Found');
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.stepCalls.ref += 1;
      if (this.verifyMismatch && this.patchAttempts > 0) return ok(200, { object: { sha: 'other-sha' } });
      if (this.verifyOtherGone && this.patchAttempts > 0) return ok(200, { object: { sha: 'other-sha' } });
      if (this.verifyLagReads > 0 && this.patchAttempts > 0) { this.verifyLagReads -= 1; return ok(200, { object: { sha: 'headsha-A' } }); }
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: 'basetree-1' } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') { this.stepCalls.tree += 1; return ok(200, this.treeJson()); }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.stepCalls.treePost += 1;
      const body = JSON.parse(init.body || '{}');
      this.deletedPaths = (body.tree || []).filter((e) => e.sha === null).map((e) => e.path);
      return ok(201, { sha: 'treesha-new' });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.stepCalls.commitPost += 1; this.commitParents.push(JSON.parse(init.body || '{}').parents);
      return ok(201, { sha: 'commitsha-1' });
    }
    if (method === 'PATCH' && path.endsWith('/git/refs/heads/main')) {
      this.stepCalls.patch += 1;
      this.patchAttempts += 1;
      if (this.patchLost) {
        // The move LANDED but the response is lost on EVERY attempt
        // (like test25's P1): withRetry exhausts its 3 attempts, then
        // moveRefSafe re-reads the ref, sees the new head, and
        // reports success — exactly one commit, no blind re-PATCH.
        this.head = JSON.parse(init.body || '{}').sha;
        throw new TypeError('simulated network failure (PATCH response lost)');
      }
      this.head = JSON.parse(init.body || '{}').sha; return ok(200, { object: { sha: this.head } });
    }
    if (method === 'DELETE' && path.includes('/contents/')) { this.stepCalls.contentsDelete += 1; return ok(200, { commit: { sha: 'commitsha-1' } }); }
    return err(404, `unexpected ${method} ${path}`);
  }
}

const run = async (opts, paths) => {
  const mock = new MockGitHub27(opts);
  globalThis.fetch = mock.fetch.bind(mock);
  const sha = await commitDelete({ ...BASE, paths, message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} });
  return { sha, mock };
};

// ---------- L1: ref read lags once, then converges ----------
{
  const { sha, mock } = await run({ verifyLagReads: 1 }, ['Cargo.toml']);
  check('L1 lag-1: verify SUCCEEDS after one stale read (no ref_moved)', sha === 'commitsha-1', `sha=${sha}`);
  check('L1 lag-1: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('L1 lag-1: 4 ref GETs (head + fresh + 2 verify reads)', mock.stepCalls.ref === 4, `refs=${mock.stepCalls.ref}`);
}

// ---------- L2: ref read lags three times, still inside the window ----------
{
  const { sha, mock } = await run({ verifyLagReads: 3 }, ['Cargo.toml']);
  check('L2 lag-3: verify SUCCEEDS after three stale reads', sha === 'commitsha-1', `sha=${sha}`);
  check('L2 lag-3: exactly 1 commit + 1 PATCH', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('L2 lag-3: 6 ref GETs (head + fresh + 4 verify reads)', mock.stepCalls.ref === 6, `refs=${mock.stepCalls.ref}`);
}

// ---------- L3: ref read never converges inside the window ----------
// Round 29: the window is 10 reads x 1s, so a never-converging ref
// costs 12 ref GETs (head + fresh + 10 verify reads).
{
  const mock = new MockGitHub27({ verifyLagReads: 99 });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('L3 lag-never: ref_moved IS thrown after the full polling window', thrown?.code === 'ref_moved' && thrown?.status === 409, `code=${thrown?.code}`);
  check('L3 lag-never: still exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('L3 lag-never: 12 ref GETs (head + fresh + 10 verify reads)', mock.stepCalls.ref === 12, `refs=${mock.stepCalls.ref}`);
  check('L3 lag-never: truth check is SKIPPED while the ref still shows the old head (1 tree GET)', mock.stepCalls.tree === 1, `trees=${mock.stepCalls.tree}`);
}

// ---------- L4: ref settles on a DIFFERENT sha, but the targets are gone ----------
{
  const { sha, mock } = await run({ verifyOtherGone: true }, ['Cargo.toml']);
  check('L4 other-gone: SUCCESS (the delete took effect, whoever holds HEAD)', sha === 'other-sha', `sha=${sha}`);
  check('L4 other-gone: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('L4 other-gone: 3 ref GETs (head + fresh + 1 verify read)', mock.stepCalls.ref === 3, `refs=${mock.stepCalls.ref}`);
  check('L4 other-gone: truth check RAN (2 tree GETs: validation + truth)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
}

// ---------- L5: ref settles on a DIFFERENT sha AND the targets are still there ----------
{
  const mock = new MockGitHub27({ verifyMismatch: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('L5 other-present: genuine ref_moved (targets still present)', thrown?.code === 'ref_moved' && thrown?.status === 409, `code=${thrown?.code}`);
  check('L5 other-present: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('L5 other-present: truth check RAN before judging (2 tree GETs)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
  check('L5 other-present: 3 ref GETs (head + fresh + 1 verify read)', mock.stepCalls.ref === 3, `refs=${mock.stepCalls.ref}`);
}

// ---------- P1: PATCH response lost but the ref already moved (round-25 behaviour) ----------
{
  const { sha, mock } = await run({ patchLost: true }, ['Cargo.toml']);
  check('P1 patch-lost: success (ref already moved)', sha === 'commitsha-1', `sha=${sha}`);
  check('P1 patch-lost: exactly 1 commit, PATCH retried then the re-read confirmed the move', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 3 && mock.stepCalls.ref >= 2, `commits=${mock.stepCalls.commitPost} patchCalls=${mock.stepCalls.patch} refCalls=${mock.stepCalls.ref}`);
  check('P1 patch-lost: no double delete (1 commit, 1 effective move)', mock.patchAttempts === 3, `patchAttempts=${mock.patchAttempts}`);
}

// ---------- A1: already-deleted at commit time (round-23 behaviour) ----------
// commitDelete THROWS already_deleted (the UI treats this code as
// done — plain message, zero writes, never a 422, never an error
// toast); the throw is the contract, not a failure.
{
  const mock = new MockGitHub27({ treePaths: [] });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('A1 already-deleted: throws already_deleted', thrown?.code === 'already_deleted', `code=${thrown?.code}`);
  check('A1 already-deleted: message names the path', String(thrown?.message || '').includes('Cargo.toml'), thrown?.message || '');
  check('A1 already-deleted: ZERO writes', mock.stepCalls.treePost === 0 && mock.stepCalls.commitPost === 0 && mock.stepCalls.patch === 0 && mock.stepCalls.contentsDelete === 0, `treePosts=${mock.stepCalls.treePost} commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
}

// ---------- T5: truncated tree (round-25 behaviour) ----------
{
  const mock = new MockGitHub27({ truncated: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('T5 truncated: plain tree_truncated error, no delete from an incomplete list', thrown?.code === 'tree_truncated', `code=${thrown?.code}`);
  check('T5 truncated: ZERO writes', mock.stepCalls.treePost === 0 && mock.stepCalls.commitPost === 0 && mock.stepCalls.patch === 0 && mock.stepCalls.contentsDelete === 0, `treePosts=${mock.stepCalls.treePost} commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
}

// ---------- S1: source guards ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 constants: VERIFY_POLL_ATTEMPTS is 10 (round 29 — the 4-read window was outrun by GitHub lag on the live 15:55 CET delete)', VERIFY_POLL_ATTEMPTS === 10, `v=${VERIFY_POLL_ATTEMPTS}`);
  check('S1 constants: VERIFY_POLL_DELAY_MS is 1000ms (the lag window is ~10s)', VERIFY_POLL_DELAY_MS === 1000, `v=${VERIFY_POLL_DELAY_MS}`);
  check('S1 source: verifyRef polls (attempt loop over VERIFY_POLL_ATTEMPTS)', src.includes('for (let attempt = 0; attempt < VERIFY_POLL_ATTEMPTS'), 'poll loop present');
  check('S1 source: tree truth check exists (targetsGoneAt)', src.includes('targetsGoneAt') && src.includes('const targetsGoneAt'), 'targetsGoneAt present');
  check('S1 source: rebuild passes its own oldHead to moveRefSafe', src.includes('moveRefSafe(retryCommit.sha, retryHeadSha)'), 'retryHeadSha passed');
  check('S1 source: no force:true anywhere', !/force:\s*true/.test(src), 'no force:true');
  const repoFiles = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('S1 UI: RepoFiles re-reads the list on a genuine ref_moved', repoFiles.includes("if (e?.code === 'ref_moved' || lastStage === 'updating' || lastStage === 'verifying') setReloadTick"), 'RepoFiles ref_moved reload present');
  const fileViewer = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  check('S1 UI: FileViewer re-reads the list on a genuine ref_moved', fileViewer.includes("if ((e?.code === 'ref_moved' || lastStage === 'updating' || lastStage === 'verifying') && onListRefresh) onListRefresh()"), 'FileViewer ref_moved reload present');
  const app = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  check('S1 UI: App passes onListRefresh to FileViewer', app.includes('onListRefresh={() => { setFilesTick'), 'onListRefresh prop present');
}

// ---------- Version + i18n ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (no new keys — polling is invisible)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST27: ${passes} PASS, ${failures} FAIL`);
process.exit(failures ? 1 : 0);
