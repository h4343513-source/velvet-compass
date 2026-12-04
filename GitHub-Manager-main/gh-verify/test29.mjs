// test29.mjs — Round 29: delete-verify false alarm fix.
//
// Live incident (2026-12-02 ~15:55 CET, her phone, round-28 build):
// she deleted RippleFiles-FileManager-main (574 files) from
// h4343513-source/silent-ember. The delete LANDED on GitHub (commit
// 2c8bd9b, 574 files, tree empty — verified on github.com and
// confirmed by her in the app after Refresh). But the app's
// "Verifying the branch" step failed red with ref_moved: verifyRef
// polled the ref only 4 times x 700ms (~2–3s) and GitHub's read
// lagged longer than that window, so it threw ref_moved without ever
// running the truth check. Round 29:
//  (1) longer window: 10 attempts x 1000ms (~10s);
//  (2) targetsGoneAt treats a 404 tree fetch as "targets gone" —
//      the head comes from the ref read, so the commit is real, and
//      a 404 on its tree means the tree is EMPTY (probe-proven
//      2026-12-02, /tmp/probe_tree_commit_sha.py: GET
//      /git/trees/<commit-sha> answers 200 on a non-empty tree, 404
//      on an empty tree);
//  (3) the UI re-reads the file list on ANY error thrown after the
//      commit + PATCH ('updating' / 'verifying'), not only ref_moved
//      — the delete may have landed while the verify read failed.
// Run: node gh-verify/test29.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { commitDelete, EMPTY_TREE_SHA, VERIFY_POLL_ATTEMPTS, VERIFY_POLL_DELAY_MS } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = join(__dirname, '..', 'github-manager');
const USER = 'h4343513-source'; const REPO = 'test-azr-upload'; const BRANCH = 'main';
const T = 't-29';
const BASE = { token: T, owner: USER, repo: REPO, branch: BRANCH };
let failures = 0; let passes = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
function err(status, message) { return ok(status, { message }); }

// --- Mock GitHub: test27's mock plus three round-29 modes ---
// verifyOtherEmptyTree: after the PATCH, ref GETs return
// 'other-sha' AND the recursive tree GET 404s (the tree at that
// head is EMPTY) — the truth check must answer "gone".
// truthTruncated: the recursive tree GET returns truncated: true
// only for the truth check (after the PATCH); the validation fetch
// before the commit is complete — a truncated truth check cannot
// prove absence, so it answers "not gone".
// verifyRefFails: after the PATCH, ref GETs answer 500 — the verify
// read itself fails (not a ref move, not a stale read).
class MockGitHub29 {
  constructor({ treePaths = ['Cargo.toml', 'README.md'], verifyLagReads = 0, verifyOtherGone = false, verifyMismatch = false, verifyOtherEmptyTree = false, truthTruncated = false, verifyRefFails = false, truncated = false, patchLost = false } = {}) {
    this.treePaths = treePaths; this.verifyLagReads = verifyLagReads; this.verifyOtherGone = verifyOtherGone; this.verifyMismatch = verifyMismatch; this.verifyOtherEmptyTree = verifyOtherEmptyTree; this.truthTruncated = truthTruncated; this.verifyRefFails = verifyRefFails; this.truncated = truncated; this.patchLost = patchLost;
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
      if (this.verifyRefFails && this.patchAttempts > 0) return err(500, 'Internal Server Error');
      if (this.verifyMismatch && this.patchAttempts > 0) return ok(200, { object: { sha: 'other-sha' } });
      if (this.verifyOtherGone && this.patchAttempts > 0) return ok(200, { object: { sha: 'other-sha' } });
      if (this.verifyOtherEmptyTree && this.patchAttempts > 0) return ok(200, { object: { sha: 'other-sha' } });
      if (this.verifyLagReads > 0 && this.patchAttempts > 0) { this.verifyLagReads -= 1; return ok(200, { object: { sha: 'headsha-A' } }); }
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: 'basetree-1' } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      this.stepCalls.tree += 1;
      if (this.verifyOtherEmptyTree && this.patchAttempts > 0) return err(404, 'Not Found');
      if (this.truthTruncated && this.patchAttempts > 0) return ok(200, { sha: 'treesha', truncated: true, tree: [] });
      return ok(200, this.treeJson());
    }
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
  const mock = new MockGitHub29(opts);
  globalThis.fetch = mock.fetch.bind(mock);
  const sha = await commitDelete({ ...BASE, paths, message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} });
  return { sha, mock };
};

// ---------- A1: the live incident — ref lags ~5s, then converges ----------
// Five stale reads (5 x 1000ms of polling) then the ref shows our
// commit. Round 28's 4 x 700ms window would have thrown ref_moved
// here; round 29 must succeed.
{
  const t0 = Date.now();
  const { sha, mock } = await run({ verifyLagReads: 5 }, ['Cargo.toml']);
  const ms = Date.now() - t0;
  check('A1 lag-5s: verify SUCCEEDS after five stale reads (the live 15:55 CET case)', sha === 'commitsha-1', `sha=${sha}`);
  check('A1 lag-5s: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('A1 lag-5s: 8 ref GETs (head + fresh + 6 verify reads)', mock.stepCalls.ref === 8, `refs=${mock.stepCalls.ref}`);
  check('A1 lag-5s: the window really waited ~5s (no instant false success)', ms >= 4500 && ms < 15000, `elapsed=${ms}ms`);
}

// ---------- B1: ref settles on a third sha, tree fetch 404s (empty tree) ----------
{
  const { sha, mock } = await run({ verifyOtherEmptyTree: true }, ['Cargo.toml']);
  check('B1 empty-tree 404: SUCCESS (an empty tree means the targets are gone)', sha === 'other-sha', `sha=${sha}`);
  check('B1 empty-tree 404: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('B1 empty-tree 404: 3 ref GETs (head + fresh + 1 verify read)', mock.stepCalls.ref === 3, `refs=${mock.stepCalls.ref}`);
  check('B1 empty-tree 404: truth check RAN (2 tree GETs: validation + truth)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
}

// ---------- C1: genuine ref_moved — ref settles elsewhere, targets present ----------
{
  const mock = new MockGitHub29({ verifyMismatch: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('C1 other-present: genuine ref_moved (targets still present)', thrown?.code === 'ref_moved' && thrown?.status === 409, `code=${thrown?.code}`);
  check('C1 other-present: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('C1 other-present: truth check RAN before judging (2 tree GETs)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
  check('C1 other-present: ZERO Contents DELETEs (no sequential fallback)', mock.stepCalls.contentsDelete === 0, `contentsDeletes=${mock.stepCalls.contentsDelete}`);
}

// ---------- D1: truncated truth-check tree cannot prove absence ----------
// The validation fetch is complete (the delete starts); only the
// truth-check fetch is truncated — it must answer "not gone".
{
  const mock = new MockGitHub29({ verifyMismatch: true, truthTruncated: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('D1 truncated-truth: ref_moved (a truncated tree cannot prove the targets are gone)', thrown?.code === 'ref_moved' && thrown?.status === 409, `code=${thrown?.code}`);
  check('D1 truncated-truth: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('D1 truncated-truth: truth check RAN (2 tree GETs)', mock.stepCalls.tree === 2, `trees=${mock.stepCalls.tree}`);
}

// ---------- E1: verify read itself fails — NOT a ref move, NO second delete ----------
// The ref GETs answer 500 after the PATCH. verifyRef must surface
// the read failure honestly (network_error), never invent a
// ref_moved, and never build a second delete on top of it. The UI
// re-reads the list for this case (source guards in S1 below, live
// behaviour in verify29 D4).
{
  const mock = new MockGitHub29({ verifyRefFails: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await commitDelete({ ...BASE, paths: ['Cargo.toml'], message: 'Delete Cargo.toml', retryDelayMs: 1, timeoutMs: 30000, onProgress: () => {} }); } catch (e) { thrown = e; }
  check('E1 verify-500: error is a network failure, NOT ref_moved', thrown?.code === 'network_error' && thrown?.code !== 'ref_moved', `code=${thrown?.code} status=${thrown?.status}`);
  check('E1 verify-500: exactly 1 commit + 1 PATCH (no second delete)', mock.stepCalls.commitPost === 1 && mock.stepCalls.patch === 1, `commits=${mock.stepCalls.commitPost} patches=${mock.stepCalls.patch}`);
  check('E1 verify-500: ZERO Contents DELETEs', mock.stepCalls.contentsDelete === 0, `contentsDeletes=${mock.stepCalls.contentsDelete}`);
}

// ---------- S1: source guards ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 constants: VERIFY_POLL_ATTEMPTS is 10', VERIFY_POLL_ATTEMPTS === 10, `v=${VERIFY_POLL_ATTEMPTS}`);
  check('S1 constants: VERIFY_POLL_DELAY_MS is 1000ms (the lag window is ~10s)', VERIFY_POLL_DELAY_MS === 1000, `v=${VERIFY_POLL_DELAY_MS}`);
  check('S1 source: verifyRef polls (attempt loop over VERIFY_POLL_ATTEMPTS)', src.includes('for (let attempt = 0; attempt < VERIFY_POLL_ATTEMPTS'), 'poll loop present');
  check('S1 source: targetsGoneAt treats a 404 tree fetch as gone', src.includes('if (e?.status === 404) return true;'), '404 catch present');
  check('S1 source: truncated still answers not-gone', src.includes('if (t?.truncated) return false;'), 'truncated guard present');
  check('S1 source: verify failures stay final (ref_moved is rethrown, never rebuilt)', src.includes("if (e?.code === 'ref_moved') throw e;"), 'ref_moved final present');
  check('S1 source: no force:true anywhere', !/force:\s*true/.test(src), 'no force:true');
  check('S1 source: empty-tree SHA still used for last-files deletes', src.includes(EMPTY_TREE_SHA), 'empty-tree SHA present');
  const repoFiles = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('S1 UI: RepoFiles tracks the last delete stage locally', repoFiles.includes('let lastStage = null;') && repoFiles.includes("onProgress: (s) => { lastStage = s; setDeleteStage(s); }"), 'RepoFiles lastStage present');
  check('S1 UI: RepoFiles re-reads the list on a verify-stage failure (not only ref_moved)', repoFiles.includes("if (e?.code === 'ref_moved' || lastStage === 'updating' || lastStage === 'verifying') setReloadTick"), 'RepoFiles verify-failure reload present');
  check('S1 UI: RepoFiles still re-reads on a genuine ref_moved', repoFiles.includes("e?.code === 'ref_moved'"), 'RepoFiles ref_moved reload present');
  const fileViewer = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  check('S1 UI: FileViewer tracks the last delete stage locally', fileViewer.includes('let lastStage = null;') && fileViewer.includes("onProgress: (s) => { lastStage = s; setDeleteStage(s); }"), 'FileViewer lastStage present');
  check('S1 UI: FileViewer re-reads the list on a verify-stage failure (not only ref_moved)', fileViewer.includes("if ((e?.code === 'ref_moved' || lastStage === 'updating' || lastStage === 'verifying') && onListRefresh) onListRefresh();"), 'FileViewer verify-failure reload present');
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
  check('I1 i18n: 537 keys EN+AR, identical sets (no new keys — the fix reuses existing strings)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST29: ${passes} PASS, ${failures} FAIL`);
process.exit(failures ? 1 : 0);
