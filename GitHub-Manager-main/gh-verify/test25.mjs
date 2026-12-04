// Round 25 Node tests — run: node test25.mjs
// Delete-engine V2 (ChatGPT plan, corrected): (1) ghFetch timeout +
// withRetry on every delete step + Retry-After, (2) bulk engine already
// existed — only the final ref verification is new, (3) truncated-tree
// guard, (4) empty-tree delete via the well-known empty-tree SHA (probe
// 2026-12-02: POST /git/trees {"tree": []} → 422, commit on
// 4b825dc… → 201, ref move → 200), PATCH-response-lost → re-read the
// ref first, (5) delete stage checklist + fixed preview wording.
// Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import {
  commitDelete, getDeletePlan, ghFetch, withRetry, isTransientError,
  EMPTY_TREE_SHA, REQUEST_TIMEOUT_MS, timeoutForBytes,
} from '../github-manager/src/github.js';
import { STR } from '../github-manager/src/i18n.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { projectDir } from './paths.mjs';

const REPO = 'tester/test-azr-upload';
const PROJ = projectDir();
let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}
const ok = (status, json, headers) => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json', ...(headers || {}) } });
const delOpts = (paths, extra = {}) => ({
  mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
  paths, message: 'Delete files', demoTree: null, timeoutMs: 5000, retryDelayMs: 1, ...extra,
});

// Stateful mock: the ref moves on a successful PATCH (as real GitHub
// does), so commitDelete's post-PATCH verification reads it back.
// failOnce throws a network error on ONE call of one step, then the
// step works — the retry path. patchLost moves the ref but loses the
// response on EVERY PATCH attempt. verifyMismatch moves the ref and
// then answers the verify read with a different sha.
class MockGitHub25 {
  constructor({ treePaths = ['Cargo.toml', 'README.md'], failOnce = {}, truncated = false, patchLost = false, verifyMismatch = false } = {}) {
    this.treePaths = treePaths;
    this.failOnce = { ...failOnce };
    this.truncated = truncated;
    this.patchLost = patchLost;
    this.verifyMismatch = verifyMismatch;
    this.head = 'headsha-A';
    this.calls = [];
    this.treePosts = 0; this.commitPosts = 0; this.patchAttempts = 0;
    this.commitTrees = []; this.commitParents = [];
    this.contentsDeletes = 0;
    this.stepCalls = { ref: 0, commit: 0, tree: 0, treePost: 0, commitPost: 0, patch: 0 };
  }
  treeJson() {
    return { truncated: this.truncated, tree: this.treePaths.map((p, i) => ({ path: p, mode: '100644', type: 'blob', sha: `c${i + 1}`, size: 100 })) };
  }
  maybeFail(step) {
    // Real fetch throws TypeError on a network failure — withRetry
    // only retries those (plus timeout/429/5xx), never a plain Error.
    if (this.failOnce[step]) { this.failOnce[step] = false; throw new TypeError(`simulated network failure (${step})`); }
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.stepCalls.ref += 1;
      this.maybeFail('ref');
      const sha = this.verifyMismatch && this.patchAttempts > 0 ? 'other-sha' : this.head;
      return ok(200, { object: { sha } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) {
      this.stepCalls.commit += 1; this.maybeFail('commit');
      return ok(200, { tree: { sha: `basetree-${path.split('/').pop()}` } });
    }
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      this.stepCalls.tree += 1; this.maybeFail('tree');
      return ok(200, this.treeJson());
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.stepCalls.treePost += 1; this.maybeFail('treePost');
      this.treePosts += 1; return ok(201, { sha: `treesha-${this.treePosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.stepCalls.commitPost += 1; this.maybeFail('commitPost');
      const body = JSON.parse(options.body || '{}');
      this.commitParents.push(body.parents); this.commitTrees.push(body.tree);
      this.commitPosts += 1; return ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.stepCalls.patch += 1;
      const body = JSON.parse(options.body || '{}');
      if (this.patchLost) {
        // The PATCH landed (ref moved) but the RESPONSE was lost:
        // every attempt throws a network error.
        this.head = body.sha || this.head;
        this.patchAttempts += 1;
        throw new TypeError('simulated network failure (PATCH response lost)');
      }
      this.maybeFail('patch');
      this.patchAttempts += 1;
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'DELETE' && path.includes('/contents/')) { this.contentsDeletes += 1; return ok(200, { commit: { sha: 'delsha' } }); }
    return ok(404, { message: 'Not Found' });
  }
}

// A fetch that never answers unless its signal aborts — the way a
// stalled real request behaves. The AbortController in ghFetch must
// cut it off instead of hanging forever.
const stallFetch = () => (url, options = {}) => new Promise((resolve, reject) => {
  options.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
});

// ---------- T1: timeout aborts a stalled request ----------
{
  globalThis.fetch = stallFetch();
  const t0 = Date.now();
  let err = null;
  try { await ghFetch('test-token', '/repos/tester/x', { timeoutMs: 50 }); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  check('T1 timeout: stalled request aborts with a timeout error', err?.code === 'timeout' && err?.name === 'TimeoutError', `code=${err?.code} name=${err?.name}`);
  check('T1 timeout: error says it timed out', /timed out after/i.test(String(err?.message || '')), err?.message || '');
  check('T1 timeout: aborts fast, no infinite hang', elapsed < 5000, `elapsed=${elapsed}ms`);
  check('T1 timeout: the error is transient (retryable)', isTransientError(err) === true, `transient=${isTransientError(err)}`);
}

// ---------- T2: withRetry exhausts attempts on a stalled request ----------
{
  globalThis.fetch = stallFetch();
  const t0 = Date.now();
  let err = null;
  try { await withRetry(() => ghFetch('test-token', '/repos/tester/x', { timeoutMs: 20 }), { baseDelayMs: 1 }); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  check('T2 withRetry: stalled request exhausts 3 attempts then throws', err?.attempts === 3, `attempts=${err?.attempts}`);
  check('T2 withRetry: final error is network_error (retryable, not final)', err?.code === 'network_error', `code=${err?.code}`);
  check('T2 withRetry: the timeout message survives', /timed out/i.test(String(err?.message || '')), err?.message || '');
  check('T2 withRetry: finishes fast (3 x 20ms + backoff)', elapsed < 5000, `elapsed=${elapsed}ms`);
}

// ---------- T3: Retry-After is honoured ----------
{
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return ok(429, { message: 'API rate limit exceeded' }, { 'Retry-After': '1' });
    return ok(200, { ok: true });
  };
  const t0 = Date.now();
  const res = await withRetry(() => ghFetch('test-token', '/repos/tester/x'), { baseDelayMs: 1 });
  const elapsed = Date.now() - t0;
  check('T3 Retry-After: 429 with Retry-After: 1 retries and succeeds', res?.ok === true && calls === 2, `calls=${calls}`);
  check('T3 Retry-After: waited at least 900ms (the header, not the backoff)', elapsed >= 900, `elapsed=${elapsed}ms`);
}

// ---------- R1: withRetry covers every delete step ----------
for (const step of ['ref', 'commit', 'tree', 'treePost', 'commitPost', 'patch']) {
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml', 'README.md'], failOnce: { [step]: true } });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check(`R1 retry-${step}: delete succeeds after one transient failure`, !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check(`R1 retry-${step}: exactly 1 tree + 1 commit + 1 PATCH`, mock.treePosts === 1 && mock.commitPosts === 1 && mock.patchAttempts === 1, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  // The ref is read three times per delete (head, fresh head, verify),
  // so its retry costs 4 calls; every other step costs 2 (fail once +
  // retry once).
  const expectedCalls = step === 'ref' ? 4 : 2;
  check(`R1 retry-${step}: the failed step was retried exactly once`, mock.stepCalls[step] === expectedCalls, `calls=${mock.stepCalls[step]}`);
}

// ---------- D1: delete of 10 / 100 / 500 files = exactly ONE commit ----------
for (const n of [10, 100, 500]) {
  const paths = Array.from({ length: n }, (_, i) => `folder/file${String(i).padStart(4, '0')}.txt`);
  const mock = new MockGitHub25({ treePaths: [...paths, 'README.md'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try { sha = await commitDelete(delOpts(paths)); } catch (e) { err = e; }
  check(`D1 delete-${n}: succeeds`, !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check(`D1 delete-${n}: exactly ONE commit`, mock.commitPosts === 1, `commits=${mock.commitPosts}`);
  check(`D1 delete-${n}: exactly 1 tree POST + 1 PATCH, no Contents DELETEs`, mock.treePosts === 1 && mock.patchAttempts === 1 && mock.contentsDeletes === 0, `trees=${mock.treePosts} patches=${mock.patchAttempts} contentsDeletes=${mock.contentsDeletes}`);
}

// ---------- D2: delete-all-files = one commit on the empty-tree SHA ----------
{
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('D2 empty-tree: delete succeeds', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('D2 empty-tree: zero POST /git/trees', mock.treePosts === 0, `treePosts=${mock.treePosts}`);
  check('D2 empty-tree: exactly one commit, on the empty-tree SHA', mock.commitPosts === 1 && mock.commitTrees[0] === EMPTY_TREE_SHA, `commits=${mock.commitPosts} tree=${mock.commitTrees[0]}`);
  check('D2 empty-tree: exactly one PATCH', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('D2 empty-tree: zero Contents DELETEs (no sequential fallback)', mock.contentsDeletes === 0, `contentsDeletes=${mock.contentsDeletes}`);
}

// ---------- D2b: delete-all of 500 files = still one empty-tree commit ----------
{
  const paths = Array.from({ length: 500 }, (_, i) => `folder/file${String(i).padStart(4, '0')}.txt`);
  const mock = new MockGitHub25({ treePaths: paths });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try { sha = await commitDelete(delOpts(paths)); } catch (e) { err = e; }
  check('D2b empty-500: delete succeeds', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('D2b empty-500: zero POST /git/trees, one commit on EMPTY_TREE_SHA', mock.treePosts === 0 && mock.commitPosts === 1 && mock.commitTrees[0] === EMPTY_TREE_SHA, `trees=${mock.treePosts} commits=${mock.commitPosts} tree=${mock.commitTrees[0]}`);
  check('D2b empty-500: exactly one PATCH, zero Contents DELETEs', mock.patchAttempts === 1 && mock.contentsDeletes === 0, `patches=${mock.patchAttempts} contentsDeletes=${mock.contentsDeletes}`);
}

// ---------- A1: already-deleted targets = zero writes, plain message ----------
{
  const mock = new MockGitHub25({ treePaths: ['README.md'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('A1 already-deleted: throws already_deleted', err?.code === 'already_deleted', `code=${err?.code}`);
  check('A1 already-deleted: message names the path', String(err?.message || '').includes('Cargo.toml'), err?.message || '');
  check('A1 already-deleted: ZERO writes', mock.treePosts === 0 && mock.commitPosts === 0 && mock.patchAttempts === 0 && mock.contentsDeletes === 0, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts} contentsDeletes=${mock.contentsDeletes}`);
}

// ---------- P1: PATCH response lost but ref already moved = success ----------
{
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml', 'README.md'], patchLost: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('P1 lost-PATCH: delete succeeds (ref already moved)', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('P1 lost-PATCH: returned sha is the commit sha', sha === 'commitsha-1', `sha=${sha}`);
  check('P1 lost-PATCH: exactly ONE commit (no double delete)', mock.commitPosts === 1, `commits=${mock.commitPosts}`);
  check('P1 lost-PATCH: PATCH was retried, then the re-read confirmed the move', mock.stepCalls.patch === 3 && mock.stepCalls.ref >= 2, `patchCalls=${mock.stepCalls.patch} refCalls=${mock.stepCalls.ref}`);
}

// ---------- P2: ref verify mismatch = error, no success claimed ----------
{
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml', 'README.md'], verifyMismatch: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null; let sha = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('P2 verify-mismatch: delete throws (no success claimed)', !!err && !sha, `err=${err?.message || ''} sha=${sha}`);
  check('P2 verify-mismatch: code is ref_moved, status 409', err?.code === 'ref_moved' && err?.status === 409, `code=${err?.code} status=${err?.status}`);
  check('P2 verify-mismatch: exactly one commit (no retry loop)', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- S1: stage sequence reported via onProgress ----------
{
  const stages = [];
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml', 'README.md'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'], { onProgress: (s) => stages.push(s) })); } catch (e) { err = e; }
  check('S1 stages: delete succeeds', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('S1 stages: reported in order reading → verifying', JSON.stringify(stages) === JSON.stringify(['reading', 'preparing', 'committing', 'updating', 'verifying']), JSON.stringify(stages));
}

// ---------- T4/T5: truncated tree = plain error, zero writes ----------
{
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml'], truncated: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await getDeletePlan({ mode: 'real', token: 'test-token', repo: REPO, path: 'Cargo.toml', branch: 'main', demoTree: null }); } catch (e) { err = e; }
  check('T4 truncated plan: throws tree_truncated', err?.code === 'tree_truncated', `code=${err?.code}`);
  check('T4 truncated plan: message is plain (no 409/conflict text)', !/409|conflict/i.test(String(err?.message || '')), err?.message || '');
}
{
  const mock = new MockGitHub25({ treePaths: ['Cargo.toml', 'README.md'], truncated: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('T5 truncated commit: throws tree_truncated', err?.code === 'tree_truncated', `code=${err?.code}`);
  check('T5 truncated commit: ZERO writes (never deletes from an incomplete list)', mock.treePosts === 0 && mock.commitPosts === 0 && mock.patchAttempts === 0 && mock.contentsDeletes === 0, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts} contentsDeletes=${mock.contentsDeletes}`);
}

// ---------- S2: source guards ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S2 source: ghFetch uses AbortController + timeout', src.includes('new AbortController()') && src.includes('controller.abort()') && src.includes('signal: controller.signal'), 'AbortController present');
  check('S2 source: default small-request timeout is 30s', REQUEST_TIMEOUT_MS === 30000, `REQUEST_TIMEOUT_MS=${REQUEST_TIMEOUT_MS}`);
  check('S2 source: body-scaled timeout exists (120s + 1s/MB, max 600s)', src.includes('BODY_TIMEOUT_BASE_MS = 120000') && src.includes('BODY_TIMEOUT_PER_MB_MS = 1000') && src.includes('BODY_TIMEOUT_MAX_MS = 600000'), 'body timeout constants present');
  check('S2 source: timeoutForBytes scales with payload', typeof timeoutForBytes === 'function' && timeoutForBytes(0) === 120000 && timeoutForBytes(1024 * 1024 * 100) === 220000 && timeoutForBytes(1024 * 1024 * 1000) === 600000, `0B=${timeoutForBytes(0)} 100MB=${timeoutForBytes(1024 * 1024 * 100)} 1GB=${timeoutForBytes(1024 * 1024 * 1000)}`);
  check('S2 source: EMPTY_TREE_SHA is the well-known empty tree', EMPTY_TREE_SHA === '4b825dc642cb6eb9a060e54bf8d69288fbee4904', EMPTY_TREE_SHA);
  check('S2 source: no force:true anywhere', !/force:\s*true/.test(src), 'no force:true');
  check('S2 source: Retry-After is read on error responses', src.includes("res.headers?.get?.('Retry-After')") && src.includes('retryAfterMs'), 'Retry-After present');
  const start = src.indexOf('export async function commitDelete');
  const end = src.indexOf('\nexport ', start + 10);
  const delSrc = src.slice(start, end);
  const retryUses = (delSrc.match(/withRetry\(/g) || []).length;
  check('S2 source: commitDelete wraps every step in withRetry', retryUses >= 8, `uses=${retryUses}`);
  check('S2 source: commitDelete verifies the ref after the PATCH', delSrc.includes('verifyRef') && delSrc.includes('moveRefSafe'), 'verifyRef + moveRefSafe present');
  check('S2 source: commitDelete has no Contents DELETE fallback', !delSrc.includes('/contents/'), 'no Contents path in commitDelete');
  check('S2 source: commitDelete reports stages via onProgress', delSrc.includes("report('reading')") && delSrc.includes("report('verifying')"), 'stage reports present');
}

// ---------- S3: UI wiring guards ----------
{
  const delReview = readFileSync(`${PROJ}/src/components/DeleteReview.jsx`, 'utf8');
  check('S3 UI: DeleteReview renders the stage checklist', delReview.includes('gh-del-stages') && delReview.includes('deleteStageReading'), 'checklist present');
  check('S3 UI: failed stage is marked with a cross', delReview.includes("'×'") && delReview.includes("'failed'") && delReview.includes('gh-del-stage-check'), 'failed mark present');
  check('S3 UI: DeleteReview accepts a stage prop', delReview.includes('stage,') || delReview.includes('stage }'), 'stage prop present');
  const repoFiles = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('S3 UI: RepoFiles passes onProgress + stage to DeleteReview', repoFiles.includes('onProgress: (s) => { lastStage = s; setDeleteStage(s); }') && repoFiles.includes('stage={deleteStage}'), 'RepoFiles wired');
  const fileViewer = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  check('S3 UI: FileViewer passes onProgress + stage to DeleteReview', fileViewer.includes('onProgress: (s) => { lastStage = s; setDeleteStage(s); }') && fileViewer.includes('stage={deleteStage}'), 'FileViewer wired');
  const css = readFileSync(`${PROJ}/src/styles.css`, 'utf8');
  check('S3 UI: stage styles exist', css.includes('.gh-del-stages') && css.includes('.gh-del-stage-current') && css.includes('.gh-del-stage-failed') && css.includes('.gh-del-stage-done'), 'stage CSS present');
}

// ---------- Version + i18n ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  check('I1 wording: preview says the file WILL be deleted (EN)', /will be deleted/i.test(STR.en.fileWasDeleted || ''), STR.en.fileWasDeleted);
  check('I1 wording: preview says the file WILL be deleted (AR Fusha)', (STR.ar.fileWasDeleted || '').includes('سيُحذف'), STR.ar.fileWasDeleted);
  for (const k of ['deleteStageReading', 'deleteStagePreparing', 'deleteStageCommitting', 'deleteStageUpdating', 'deleteStageVerifying']) {
    check(`I1 stage key ${k} exists EN+AR`, typeof STR.en[k] === 'string' && STR.en[k].length > 0 && typeof STR.ar[k] === 'string' && STR.ar[k].length > 0, `en=${STR.en[k]} ar=${STR.ar[k]}`);
  }
}

console.log(`\nTEST25: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
