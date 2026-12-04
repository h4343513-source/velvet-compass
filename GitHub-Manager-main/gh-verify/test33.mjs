// test33.mjs — Round 33: V33-A foundation + V33-B SyncEngine.
//
// Node-level tests for the engine pieces. Component behaviour (queue
// switcher, conflict UI, partial refresh, cache-first open, sync pill,
// FileViewer editing notice) is driven in verify33.mjs against the
// built app. Mocked GitHub only: no network, no token, no Heroku.
// Run: node gh-verify/test33.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  publishFilesBulk, commitDelete, safeUpdateRef, pendingFingerprint,
  ghFetch, ghFetchConditional, ghFetchDedup, lastResponseEtag, queueGithubRequest, gitBlobSha,
  GH_PRIORITY_HIGH, GH_PRIORITY_LOW, getLatestCommitWithCount,
  isTransientError, withRetry, EMPTY_TREE_SHA,
} from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { loadQueues, saveQueues, queueKey } from '../github-manager/src/pendingStore.js';
import { getCachedList, saveCachedList, getEtag, saveEtag, getMeta, saveMeta } from '../github-manager/src/storage/repoCache.js';
import { createSyncEngine, SYNC_POLL_MS } from '../github-manager/src/sync/SyncEngine.js';
import { projectDir } from './paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = projectDir();
const REPO = 'tester/test-33';
const T = 't-33';
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);

// --- A8: no hardcoded home-dir literal anywhere in the suite ---
// (The literal itself must not appear in this file, so it is built
// from parts.)
{
  const HATCH_HOME = ['/home', 'hatch'].join('/');
  const files = readdirSync(__dirname).filter((f) => /^(test|verify|run-).*\.mjs$/.test(f) || f === 'paths.mjs');
  const bad = [];
  for (const f of files) {
    const src = readFileSync(join(__dirname, f), 'utf8');
    if (src.includes(HATCH_HOME)) bad.push(f);
  }
  check('A8 portable paths: no hardcoded home-dir literal in any suite file (test*/verify*/run-*/paths.mjs)', bad.length === 0, bad.join(','));
  check('A8 portable paths: paths.mjs resolves the project dir to the real project', PROJ.endsWith('github-manager') && JSON.parse(readFileSync(join(PROJ, 'package.json'), 'utf8')).name === 'github-manager', PROJ);
}

// --- A1: per-destination queues (pendingStore) ---
{
  check('A1 queueKey: same dest -> same key', queueKey({ repo: 'a/b', branch: 'main', basePath: '' }) === queueKey({ repo: 'a/b', branch: 'main', basePath: '' }));
  check('A1 queueKey: different branch -> different key', queueKey({ repo: 'a/b', branch: 'main', basePath: '' }) !== queueKey({ repo: 'a/b', branch: 'dev', basePath: '' }));
  check('A1 queueKey: different basePath -> different key', queueKey({ repo: 'a/b', branch: 'main', basePath: '' }) !== queueKey({ repo: 'a/b', branch: 'main', basePath: 'sub' }));
  check('A1 queueKey: different repo -> different key', queueKey({ repo: 'a/b', branch: 'main', basePath: '' }) !== queueKey({ repo: 'c/d', branch: 'main', basePath: '' }));
  // localStorage fallback (Node has no IndexedDB): the queues round-trip
  // through the LS fallback, and an old { dest, files } save migrates
  // to a single queue.
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const qA = { dest: { repo: 'a/b', branch: 'main', basePath: '' }, files: [{ name: 'x.txt', text: 'x' }] };
  const qB = { dest: { repo: 'c/d', branch: 'dev', basePath: 'sub' }, files: [{ name: 'y.txt', text: 'y' }] };
  await saveQueues([qA, qB]);
  const loaded = await loadQueues();
  check('A1 queues: two destinations round-trip as two queues', loaded.length === 2 && loaded[0].dest.repo === 'a/b' && loaded[1].dest.repo === 'c/d' && loaded[1].dest.branch === 'dev', JSON.stringify(loaded.map((q) => q.dest)));
  check('A1 queues: files survive the round-trip', loaded[0].files[0]?.name === 'x.txt' && loaded[1].files[0]?.name === 'y.txt');
  check('A1 queues: empty save clears the store', (await saveQueues([]), (await loadQueues()).length === 0));
  // Old shape migration: { dest, files } loads as ONE queue, same dest.
  globalThis.localStorage.setItem('gm_pending_v1', JSON.stringify({ dest: { repo: 'old/repo', branch: 'main', basePath: 'docs' }, files: [{ name: 'old.txt', text: 'o' }] }));
  const migrated = await loadQueues();
  check('A1 migration: old { dest, files } loads as a single queue with the same dest', migrated.length === 1 && migrated[0].dest.repo === 'old/repo' && migrated[0].dest.basePath === 'docs' && migrated[0].files[0]?.name === 'old.txt', JSON.stringify(migrated));
  await saveQueues([]);
}

// --- A4: stable fingerprint of pending content ---
{
  const a = [{ name: 'a.txt', size: 5, text: 'hello' }];
  const b = [{ name: 'a.txt', size: 5, text: 'hello' }];
  const swapped = [{ name: 'a.txt', size: 5, text: 'HELLO' }]; // same name + size, different content
  const other = [{ name: 'a.txt', size: 5, base64: Buffer.from('hello').toString('base64') }];
  check('A4 fingerprint: identical queues -> identical fingerprint', pendingFingerprint(a) === pendingFingerprint(b), `${pendingFingerprint(a)} vs ${pendingFingerprint(b)}`);
  check('A4 fingerprint: swapped file, same count/size -> DIFFERENT fingerprint (stale classification fixed)', pendingFingerprint(a) !== pendingFingerprint(swapped), `${pendingFingerprint(a)} vs ${pendingFingerprint(swapped)}`);
  check('A4 fingerprint: text vs base64 form of the same bytes -> different (content sampled, not just name/size)', pendingFingerprint(a) !== pendingFingerprint(other));
  check('A4 fingerprint: empty queue is stable', pendingFingerprint([]) === pendingFingerprint([]) && pendingFingerprint(null) === pendingFingerprint(undefined));
  check('A4 fingerprint: adding a file changes it', pendingFingerprint(a) !== pendingFingerprint([...a, { name: 'b.txt', size: 1, text: 'b' }]));
}

// --- Stateful mock GitHub for the publish/delete conflict + ref tests ---
// Models a repo as commit-sha -> tree entries, so the conflict check
// (tree fetch BY COMMIT SHA) can be answered exactly like GitHub would.
class Mock33 {
  constructor({ head = 'headsha-A', treeByCommit = null, patchBehavior = 'ok', seed422Once = false, moveHeadAfterPatch = null } = {}) {
    this.calls = [];
    this.head = head; // null = empty repo (ref GET 409s)
    this.treeByCommit = treeByCommit || {
      'headsha-A': [
        { path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 },
        { path: 'a.txt', type: 'blob', mode: '100644', sha: 'sha-NEW', size: 5 },
      ],
    };
    this.headTrees = { 'headsha-A': 'tree-A', 'headsha-B': 'tree-B', seedcommit: 'tree-seed' };
    this.blobPosts = 0; this.treePosts = 0; this.treeBodies = [];
    this.commitPosts = 0; this.commitBodies = [];
    this.patchAttempts = 0; this.patchBehavior = patchBehavior; // 'ok' | 'timeout'
    this.refsPosts = 0;
    this.seed422Once = seed422Once; this.seedPuts = 0; this.seedLanded = false;
    this.moveHeadAfterPatch = moveHeadAfterPatch;
    this.seedFile = null; this.seedContent = null;
  }
  treeEntriesFor(seg) {
    if (seg === 'main') return this.treeByCommit[this.head] || [];
    return this.treeByCommit[seg] ?? null;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      if (this.head == null) return ok(409, { message: 'Git Repository is empty' });
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) {
      const sha = decodeURIComponent(path.split('/').pop());
      return ok(200, { tree: { sha: this.headTrees[sha] || 'tree-A' } });
    }
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      const seg = decodeURIComponent(path.split('/git/trees/')[1]);
      const entries = this.treeEntriesFor(seg);
      if (entries == null) return ok(404, { message: 'Not Found' });
      return ok(200, { tree: entries, truncated: false });
    }
    if (method === 'GET' && path.includes(`/repos/${REPO}/contents/`)) {
      // getFileText (safe-seed verification): the seed file, if landed.
      if (this.seedLanded && this.seedFile) {
        return ok(200, { type: 'file', content: this.seedContent, sha: 'seedblob', size: 10 });
      }
      return ok(404, { message: 'Not Found' });
    }
    if (method === 'PUT' && path.includes(`/repos/${REPO}/contents/`)) {
      this.seedPuts += 1;
      const body = JSON.parse(options.body || '{}');
      if (this.seed422Once && this.seedPuts === 1) {
        // The lost-response case: the PUT landed, but the retry sees
        // 422 'already exists' (create without sha).
        this.seedLanded = true;
        this.seedFile = decodeURIComponent(path.split('/contents/')[1]);
        this.seedContent = body.content;
        this.head = 'seedcommit';
        return ok(422, { message: 'already exists' });
      }
      this.seedLanded = true;
      this.seedFile = decodeURIComponent(path.split('/contents/')[1]);
      this.seedContent = body.content;
      this.head = 'seedcommit';
      return ok(201, { commit: { sha: 'seedcommit' } });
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
      if (this.patchBehavior === 'timeout') {
        // The move LANDED but the response was lost (timeout): the ref
        // now points at the new sha — exactly the lost-response case
        // safeUpdateRef must resolve by re-reading the ref.
        this.head = body.sha || this.head;
        throw new TypeError('fetch failed');
      }
      if (this.moveHeadAfterPatch && this.patchAttempts === 1) {
        // Another writer landed on top of our commit right after our
        // PATCH: the ref now points at their head, not our commit.
        this.head = this.moveHeadAfterPatch;
      } else {
        this.head = body.sha || this.head;
      }
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) { this.refsPosts += 1; return ok(201, { object: { sha: 'commitsha' } }); }
    return ok(404, { message: `unexpected ${method} ${path}` });
  }
}
const pubOpts = (files, extra = {}) => ({
  mode: 'real', token: T, repo: REPO, branch: 'main',
  message: 'Add files via upload', files, demoTree: null,
  retryDelayMs: 1, concurrency: 5, ...extra,
});
const txt = (target, text, status = 'new', sha) => ({ target, text, status, ...(sha ? { sha } : {}) });

// --- A2: SHA conflict on upload ---
{
  // (a) Changed target: classified with sha-OLD, latest tree has sha-NEW.
  const mock = new Mock33();
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await publishFilesBulk(pubOpts([txt('a.txt', 'mine\n', 'update', 'sha-OLD')])); } catch (e) { err = e; }
  check('A2 upload conflict: changed target -> publish_conflict (no silent overwrite)', err?.code === 'publish_conflict', `code=${err?.code}`);
  check('A2 upload conflict: the conflict names the path + kind + both SHAs', Array.isArray(err?.conflicts) && err.conflicts[0]?.path === 'a.txt' && err.conflicts[0]?.kind === 'changed' && err.conflicts[0]?.expectedSha === 'sha-OLD' && err.conflicts[0]?.remoteSha === 'sha-NEW', JSON.stringify(err?.conflicts));
  check('A2 upload conflict: ZERO commits and ZERO ref moves (nothing published)', mock.commitPosts === 0 && mock.patchAttempts === 0, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  // (b) Overwrite after explicit approval: forcePaths skips the check.
  const mock2 = new Mock33();
  globalThis.fetch = mock2.fetch.bind(mock2);
  let results = null; let err2 = null;
  try { results = await publishFilesBulk(pubOpts([txt('a.txt', 'mine\n', 'update', 'sha-OLD')], { forcePaths: ['a.txt'] })); } catch (e) { err2 = e; }
  check('A2 upload conflict: overwrite-after-approval publishes (forcePaths)', !!results && !err2 && results.every((r) => r.ok) && mock2.patchAttempts === 1, `err=${err2?.message || ''} patches=${mock2.patchAttempts}`);
  // (c) New file whose path now exists -> 'exists' conflict.
  const mock3 = new Mock33();
  globalThis.fetch = mock3.fetch.bind(mock3);
  let err3 = null;
  try { await publishFilesBulk(pubOpts([txt('a.txt', 'mine\n', 'new')])); } catch (e) { err3 = e; }
  check("A2 upload conflict: new file whose path now exists -> kind 'exists'", err3?.code === 'publish_conflict' && err3.conflicts[0]?.kind === 'exists', JSON.stringify(err3?.conflicts));
  // (d) Target gone since staging -> 'gone' conflict.
  const mock4 = new Mock33({ treeByCommit: { 'headsha-A': [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 }] } });
  globalThis.fetch = mock4.fetch.bind(mock4);
  let err4 = null;
  try { await publishFilesBulk(pubOpts([txt('a.txt', 'mine\n', 'update', 'sha-OLD')])); } catch (e) { err4 = e; }
  check("A2 upload conflict: target gone since staging -> kind 'gone'", err4?.code === 'publish_conflict' && err4.conflicts[0]?.kind === 'gone', JSON.stringify(err4?.conflicts));
  // (e) Unchanged target + changed NON-target: proceeds, non-target preserved.
  // NOTE (round 34): the staged content must be FRESH here — content
  // the app has never published/seen before in this process. The
  // seen-set is process-persistent (like the real app's IndexedDB),
  // and re-staging content published in (b) above while the remote
  // holds another version is exactly the STALE case now (test34 S1).
  const mock5 = new Mock33();
  globalThis.fetch = mock5.fetch.bind(mock5);
  let results5 = null; let err5 = null;
  try { results5 = await publishFilesBulk(pubOpts([txt('a.txt', 'mine-fresh\n', 'update', 'sha-NEW')])); } catch (e) { err5 = e; }
  check('A2 upload conflict: unchanged target proceeds (no conflict)', !!results5 && !err5 && results5.every((r) => r.ok), `err=${err5?.message || ''}`);
  check('A2 upload conflict: the tree is built on the head tree (non-target files preserved via base_tree)', mock5.treeBodies[0]?.base_tree === 'tree-A' && JSON.stringify(mock5.treeBodies[0]?.tree?.map((e) => e.path)) === JSON.stringify(['a.txt']), JSON.stringify(mock5.treeBodies[0]));
  // (f) OUR OWN files are not a conflict on rebuild (round-33 fix, proven
  // live in verify24): our PATCH landed, then the branch moved to a head
  // whose tree holds OUR blob SHA for the target (the other writer built
  // on our commit). The rebuild must skip it — not flag 'exists'.
  const ourSha = await gitBlobSha('mine v2\n');
  const mock6 = new Mock33({
    treeByCommit: {
      'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: 'sha-OLD', size: 5 }],
      'head-B': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: ourSha, size: 8 }],
    },
    moveHeadAfterPatch: 'head-B',
  });
  globalThis.fetch = mock6.fetch.bind(mock6);
  let results6 = null; let err6 = null;
  try { results6 = await publishFilesBulk(pubOpts([txt('a.txt', 'mine v2\n', 'update', 'sha-OLD')])); } catch (e) { err6 = e; }
  check('A2 own-files: rebuild after a genuine move does NOT flag our own just-published file', !!results6 && !err6 && results6.every((r) => r.ok), `err=${err6?.code || err6?.message || ''} ${JSON.stringify(err6?.conflicts || '')}`);
  check('A2 own-files: the rebuild commit is parented on the moved head (the other writer preserved)', JSON.stringify(mock6.commitBodies[1]?.parents) === JSON.stringify(['head-B']), JSON.stringify(mock6.commitBodies.map((c) => c.parents)));
  check('A2 own-files: exactly 2 PATCHes (ours + the rebuild), no extra rebuild loop', mock6.patchAttempts === 2 && mock6.commitPosts === 2, `patches=${mock6.patchAttempts} commits=${mock6.commitPosts}`);
  // (g) ...but a genuine overwrite by the other writer still conflicts.
  // NOTE (round 34): fresh staged content again — (f) above published
  // 'mine v2\n', so re-staging it here would trip the STALE check
  // before the move ever happens (test34 S1 covers that path).
  const mock7 = new Mock33({
    treeByCommit: {
      'headsha-A': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: 'sha-OLD', size: 5 }],
      'head-B': [{ path: 'a.txt', type: 'blob', mode: '100644', sha: 'other-sha', size: 9 }],
    },
    moveHeadAfterPatch: 'head-B',
  });
  globalThis.fetch = mock7.fetch.bind(mock7);
  let err7 = null;
  try { await publishFilesBulk(pubOpts([txt('a.txt', 'mine v3\n', 'update', 'sha-OLD')])); } catch (e) { err7 = e; }
  check('A2 own-files: a genuine overwrite by the other writer still conflicts (kind changed)', err7?.code === 'publish_conflict' && err7.conflicts[0]?.kind === 'changed' && err7.conflicts[0]?.remoteSha === 'other-sha', JSON.stringify(err7?.conflicts));
  check('A2 own-files: the conflict aborts before any second commit/PATCH (our file NOT overwritten)', mock7.commitPosts === 1 && mock7.patchAttempts === 1, `commits=${mock7.commitPosts} patches=${mock7.patchAttempts}`);
}

// --- A2: SHA conflict on delete ---
{
  const delOpts = (extra = {}) => ({ mode: 'real', token: T, repo: REPO, branch: 'main', paths: ['a.txt'], message: 'Delete a.txt', demoTree: null, retryDelayMs: 1, ...extra });
  const mock = new Mock33();
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await commitDelete(delOpts({ expectedShas: { 'a.txt': 'sha-OLD' } })); } catch (e) { err = e; }
  check('A2 delete conflict: changed file -> delete_conflict, NOT deleted', err?.code === 'delete_conflict' && Array.isArray(err?.conflicts) && err.conflicts[0]?.path === 'a.txt', `code=${err?.code}`);
  check('A2 delete conflict: ZERO writes (no tree/commit/PATCH)', mock.treePosts === 0 && mock.commitPosts === 0 && mock.patchAttempts === 0, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  const mock2 = new Mock33();
  globalThis.fetch = mock2.fetch.bind(mock2);
  let head = null; let err2 = null;
  try { head = await commitDelete(delOpts({ expectedShas: { 'a.txt': 'sha-OLD' }, force: true })); } catch (e) { err2 = e; }
  check('A2 delete conflict: delete-anyway (force) deletes', !!head && !err2 && mock2.commitPosts === 1 && mock2.patchAttempts === 1, `err=${err2?.message || ''} head=${head}`);
  const mock3 = new Mock33();
  globalThis.fetch = mock3.fetch.bind(mock3);
  let head3 = null; let err3 = null;
  try { head3 = await commitDelete(delOpts({ expectedShas: { 'a.txt': 'sha-NEW' } })); } catch (e) { err3 = e; }
  check('A2 delete conflict: unchanged file deletes normally', !!head3 && !err3, `err=${err3?.message || ''}`);
}

// --- A5: safeUpdateRef + safe seed ---
{
  const timeoutErr = () => Object.assign(new TypeError('fetch failed'), { code: 'timeout', name: 'TimeoutError' });
  // (1) Lost PATCH response, ref already moved -> success, no second PATCH.
  let patches = 0; let reads = 0; let verifies = 0;
  const r1 = await safeUpdateRef({
    token: T, repo: REPO, branch: 'main', sha: 'commit-1', oldHead: 'head-A',
    moveRef: async () => { patches += 1; throw timeoutErr(); },
    readHead: async () => { reads += 1; return 'commit-1'; },
    verify: async () => { verifies += 1; return { ok: true, head: 'commit-1' }; },
  });
  check('A5 safeUpdateRef: lost PATCH, ref already moved -> success', r1?.ok === true && r1?.head === 'commit-1', JSON.stringify(r1));
  check('A5 safeUpdateRef: no second PATCH after a landed move', patches === 1 && reads === 1 && verifies === 0, `patches=${patches} reads=${reads} verifies=${verifies}`);
  // (2) Lost PATCH response, ref still old -> one safe retry, then verify.
  patches = 0; reads = 0; verifies = 0;
  const r2 = await safeUpdateRef({
    token: T, repo: REPO, branch: 'main', sha: 'commit-1', oldHead: 'head-A',
    moveRef: async () => { patches += 1; if (patches === 1) throw timeoutErr(); },
    readHead: async () => { reads += 1; return 'head-A'; },
    verify: async (s) => { verifies += 1; return { ok: true, head: s }; },
  });
  check('A5 safeUpdateRef: lost PATCH, ref still old -> one retry then verify', r2?.ok === true && patches === 2 && reads === 1 && verifies === 1, `patches=${patches} reads=${reads} verifies=${verifies}`);
  // (3) Another writer moved the branch -> onMoved decides.
  const r3 = await safeUpdateRef({
    token: T, repo: REPO, branch: 'main', sha: 'commit-1', oldHead: 'head-A',
    moveRef: async () => { throw timeoutErr(); },
    readHead: async () => 'head-B',
    onMoved: async (current) => ({ moved: current }),
  });
  check('A5 safeUpdateRef: different head -> onMoved result returned', r3?.moved === 'head-B', JSON.stringify(r3));
  // (4) Non-transient error -> rethrown, no ref read.
  reads = 0;
  let err4 = null;
  try {
    await safeUpdateRef({
      token: T, repo: REPO, branch: 'main', sha: 'commit-1', oldHead: 'head-A',
      moveRef: async () => { throw Object.assign(new Error('bad token'), { status: 401, code: 'token_expired' }); },
      readHead: async () => { reads += 1; return 'head-A'; },
    });
  } catch (e) { err4 = e; }
  check('A5 safeUpdateRef: 401 rethrows unchanged, ref never re-read', err4?.status === 401 && reads === 0, `status=${err4?.status} reads=${reads}`);
  // (5) Publish with a lost PATCH response: 1 commit, PATCH retried by
  // withRetry, ref re-read shows our sha -> success, NO second commit.
  const mock = new Mock33({ patchBehavior: 'timeout' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err5 = null;
  try { results = await publishFilesBulk(pubOpts([txt('b.txt', 'hello b\n', 'new')])); } catch (e) { err5 = e; }
  check('A5 publish lost PATCH: success via safeUpdateRef (HEAD == our sha)', !!results && !err5 && results.every((r) => r.ok), `err=${err5?.message || ''}`);
  check('A5 publish lost PATCH: exactly ONE commit (no second commit)', mock.commitPosts === 1, `commits=${mock.commitPosts}`);
  check('A5 publish lost PATCH: PATCH attempted 3x by withRetry, then resolved by the ref re-read', mock.patchAttempts === 3, `patches=${mock.patchAttempts}`);
  // (6) Safe seed: seed PUT 422 'already exists' after a lost response,
  // identical content on GET -> success.
  const mock6 = new Mock33({ head: null, seed422Once: true });
  globalThis.fetch = mock6.fetch.bind(mock6);
  let results6 = null; let err6 = null;
  try { results6 = await publishFilesBulk(pubOpts([txt('seed.txt', 'hello seed\n', 'new'), txt('other.txt', 'other\n', 'new')])); } catch (e) { err6 = e; }
  check('A5 safe seed: 422-already-exists with identical content -> publish succeeds', !!results6 && !err6 && results6.every((r) => r.ok), `err=${err6?.message || ''}`);
  check('A5 safe seed: seed PUT attempted once (the 422 came from the retry)', mock6.seedPuts === 1, `seedPuts=${mock6.seedPuts}`);
  check('A5 safe seed: remaining files still published (commit + PATCH)', mock6.commitPosts === 1 && mock6.patchAttempts === 1, `commits=${mock6.commitPosts} patches=${mock6.patchAttempts}`);
}

// --- A3: partial publish result shape (the contract UploadCentre's
// partial branch keys off — per-file ok:false + error, succeeded ok:true) ---
{
  // One file's blob POST fails (500, retried, still 500); the other
  // publishes. publishFilesBulk returns per-file results — the caller
  // (UploadCentre) calls onPublishDone with status 'partial' on this
  // shape, which bumps filesTick so the list re-reads (verified live
  // in verify33 D3).
  class MockPartial extends Mock33 {
    async fetch(url, options = {}) {
      const u = new URL(url);
      if ((options.method || 'GET').toUpperCase() === 'POST' && u.pathname.endsWith('/git/blobs')) {
        const body = JSON.parse(options.body || '{}');
        // Fail the blob whose content decodes to 'FAILME'.
        if (Buffer.from(body.content || '', 'base64').toString('utf8').includes('FAILME')) {
          this.blobPosts += 1;
          return ok(500, { message: 'Internal Server Error' });
        }
      }
      return super.fetch(url, options);
    }
  }
  const mock = new MockPartial();
  globalThis.fetch = mock.fetch.bind(mock);
  // A binary blob (invalid UTF-8) that fails, plus a text file that succeeds.
  const badBin = Buffer.from([0xff, 0xfe, 0x46, 0x41, 0x49, 0x4c, 0x4d, 0x45]).toString('base64'); // contains FAILME bytes
  const files = [
    { target: 'good.txt', text: 'good\n', status: 'new' },
    { target: 'bad.bin', base64: badBin, status: 'new' },
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(files)); } catch (e) { err = e; }
  const good = results?.find((r) => r.target === 'good.txt');
  const bad = results?.find((r) => r.target === 'bad.bin');
  check('A3 partial: publish returns per-file results (no batch throw)', !!results && !err && results.length === 2, `err=${err?.message || ''}`);
  check('A3 partial: succeeded file is ok:true', good?.ok === true, JSON.stringify(good));
  check('A3 partial: failed file is ok:false WITH its own error', bad?.ok === false && typeof bad?.error === 'string' && bad.error.length > 0, JSON.stringify(bad));
  check('A3 partial: the failed file never reaches the commit (excluded from the tree)', !JSON.stringify(mock.treeBodies).includes('bad.bin') && JSON.stringify(mock.treeBodies).includes('good.txt'), JSON.stringify(mock.treeBodies));
}

// --- A6: conditional GET, rate limit, dedup, priority ---
{
  // (a) 304 -> { status: 304, data: null, etag kept }; 200 -> fresh data + new etag.
  let calls = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls += 1;
    const inm = init.headers?.['If-None-Match'];
    if (inm === '"v1"') return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
    return ok(200, { object: { sha: 'head-1' } }, { ETag: '"v2"' });
  };
  const r304 = await ghFetchConditional(T, `/repos/${REPO}/git/ref/heads/main`, { etag: '"v1"' });
  check('A6 conditional GET: 304 -> status 304, data null, etag kept', r304.status === 304 && r304.data === null && r304.etag === '"v1"', JSON.stringify(r304));
  const r200 = await ghFetchConditional(T, `/repos/${REPO}/git/ref/heads/main`, { etag: '"v0"' });
  check('A6 conditional GET: changed -> status 200, fresh data + new etag', r200.status === 200 && r200.data?.object?.sha === 'head-1' && r200.etag === '"v2"', JSON.stringify(r200));
  globalThis.fetch = async () => ok(404, { message: 'Not Found' });
  let err404 = null;
  try { await ghFetchConditional(T, `/repos/${REPO}/git/ref/heads/main`, {}); } catch (e) { err404 = e; }
  check('A6 conditional GET: non-304 error still throws typed (404 not_found)', err404?.status === 404 && err404?.code === 'not_found', `status=${err404?.status} code=${err404?.code}`);
  // (b) Rate limit: 403 with Remaining 0 + Reset is transient and
  // carries the wait; withRetry honours the FULL Reset (not the 5-min
  // Retry-After cap).
  const resetAt = Math.floor(Date.now() / 1000) + 2; // ~2s from now (a next-second boundary is only 0-1s away)
  globalThis.fetch = async () => ok(403, { message: 'API rate limit exceeded' }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetAt) });
  let err403 = null;
  try { await ghFetch(T, `/repos/${REPO}`); } catch (e) { err403 = e; }
  check('A6 rate limit: 403 with Remaining 0 carries rateLimitRemaining 0 + a Reset wait', err403?.status === 403 && err403?.rateLimitRemaining === 0 && (err403?.rateLimitResetMs || 0) > 0, `remaining=${err403?.rateLimitRemaining} resetMs=${err403?.rateLimitResetMs}`);
  check('A6 rate limit: that 403 IS transient (waits until Reset, not a scope denial)', isTransientError(err403) === true);
  let attempts = 0;
  const t0 = Date.now();
  const retried = await withRetry(async () => {
    attempts += 1;
    if (attempts === 1) throw err403;
    return 'second-try-ok';
  }, { attempts: 3, baseDelayMs: 1, request: 'GET /repos/x' });
  const waited = Date.now() - t0;
  check('A6 rate limit: withRetry waits until Reset (full duration, not truncated) then succeeds', retried === 'second-try-ok' && attempts === 2 && waited >= 900, `waited=${waited}ms attempts=${attempts}`);
  // Round 35.3: a 403 with Remaining > 0 and no Retry-After is a
  // BARE 403 — transient ONCE (first attempt), then final. The error
  // itself still carries code 'forbidden' (it is only RETRIED once).
  globalThis.fetch = async () => ok(403, { message: 'Forbidden' }, { 'X-RateLimit-Remaining': '4999' });
  let err403b = null;
  try { await ghFetch(T, `/repos/${REPO}`); } catch (e) { err403b = e; }
  check('A6 rate limit: 403 with Remaining > 0 and no Retry-After is transient ONCE, then final (scope denial)', isTransientError(err403b) === true && isTransientError(err403b, 2) === false, `code=${err403b?.code}`);
  // (c) In-flight dedup: two concurrent identical GETs -> ONE request.
  let netGets = 0;
  globalThis.fetch = async (url) => {
    netGets += 1;
    await sleep(20);
    return ok(200, { items: [1] });
  };
  const [d1, d2] = await Promise.all([
    ghFetchDedup(T, `/repos/${REPO}/contents/README.md`),
    ghFetchDedup(T, `/repos/${REPO}/contents/README.md`),
  ]);
  check('A6 dedup: two concurrent identical GETs -> one network request, same data', netGets === 1 && JSON.stringify(d1) === JSON.stringify(d2), `netGets=${netGets}`);
  const d3 = await ghFetchDedup(T, `/repos/${REPO}/contents/README.md`);
  check('A6 dedup: a later call re-fetches (no caching — the entry clears on settle)', netGets === 2 && JSON.stringify(d3) === JSON.stringify(d1), `netGets=${netGets}`);
  // (e) ETag race (round-33 fix, proven live in verify33 B2): a
  // concurrent fetch WITHOUT an ETag must not clobber the ref GET's
  // ETag. The ref's res.json() is slow (30ms); the other fetch
  // completes in that window. With a single module-global, the
  // conditional would come back with etag null; per-path it keeps
  // '"e1"'.
  {
    const slowJson = async () => { await sleep(30); return { object: { sha: 'head-1' } }; };
    globalThis.fetch = async (url) => {
      if (url.includes('/git/ref/heads/main')) {
        return { ok: true, status: 200, headers: new Headers({ ETag: '"e1"', 'Content-Type': 'application/json' }), json: slowJson };
      }
      return ok(200, { items: [1] }); // no ETag header
    };
    const [cond] = await Promise.all([
      ghFetchConditional(T, `/repos/${REPO}/git/ref/heads/main`, {}),
      ghFetch(T, `/repos/${REPO}/contents/README.md`),
    ]);
    check('A6 etag race: a concurrent no-ETag fetch does not clobber the conditional GET\'s etag', cond.status === 200 && cond.etag === '"e1"' && cond.data?.object?.sha === 'head-1', JSON.stringify(cond));
  }
  // (f) The per-path store itself: two paths keep separate ETags.
  {
    globalThis.fetch = async (url) => {
      if (url.includes('/git/ref/heads/main')) return ok(200, { object: { sha: 'head-1' } }, { ETag: '"e-ref"' });
      return ok(200, { items: [1] }, { ETag: '"e-other"' });
    };
    await ghFetch(T, `/repos/${REPO}/git/ref/heads/main`);
    await ghFetch(T, `/repos/${REPO}/contents/README.md`);
    check('A6 etag store: each path keeps its own last ETag', lastResponseEtag(`/repos/${REPO}/git/ref/heads/main`) === '"e-ref"' && lastResponseEtag(`/repos/${REPO}/contents/README.md`) === '"e-other"' && lastResponseEtag('/repos/x/y') === null, `ref=${lastResponseEtag(`/repos/${REPO}/git/ref/heads/main`)} other=${lastResponseEtag(`/repos/${REPO}/contents/README.md`)}`);
  }
  // (d) Priority lane: a low job queued while high work runs waits.
  const order = [];
  const slowHigh = () => new Promise((r) => setTimeout(() => { order.push('high1'); r('h1'); }, 30));
  const pHigh1 = queueGithubRequest(slowHigh, GH_PRIORITY_HIGH);
  const pLow = queueGithubRequest(() => { order.push('low'); return 'l'; }, GH_PRIORITY_LOW);
  const pHigh2 = queueGithubRequest(() => { order.push('high2'); return 'h2'; }, GH_PRIORITY_HIGH);
  await Promise.all([pHigh1, pLow, pHigh2]);
  check('A6 priority: low work runs only after high work finishes', JSON.stringify(order) === JSON.stringify(['high2', 'high1', 'low']), order.join(','));
}

// --- A7: merged commit call ---
{
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/commits')) {
      return new Response(JSON.stringify([{ sha: 'c1', commit: { author: { name: 'A', date: '2026-12-02T10:00:00Z' }, message: 'first' } }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', Link: '<https://api.github.com/repos/x/commits?per_page=1&page=2>; rel="next", <https://api.github.com/repos/x/commits?per_page=1&page=7>; rel="last"' },
      });
    }
    return ok(404, { message: 'Not Found' });
  };
  const { commit, count } = await getLatestCommitWithCount(T, REPO, 'main');
  check('A7 merged commit call: latest commit + count from ONE request', commit?.sha === 'c1' && count === 7, `sha=${commit?.sha} count=${count}`);
  globalThis.fetch = async () => ok(200, [{ sha: 'c1', commit: { author: { name: 'A' }, message: 'first' } }]);
  const r2 = await getLatestCommitWithCount(T, REPO, 'main');
  check('A7 merged commit call: no Link header -> count falls back to the list length', r2.count === 1 && r2.commit?.sha === 'c1', `count=${r2.count}`);
  globalThis.fetch = async () => ok(404, { message: 'Not Found' });
  let err = null;
  try { await getLatestCommitWithCount(T, REPO, 'main'); } catch (e) { err = e; }
  check('A7 merged commit call: 404 throws typed not_found', err?.status === 404 && err?.code === 'not_found', `status=${err?.status} code=${err?.code}`);
}

// --- B: repoCache (memory backend in Node) ---
{
  await saveCachedList('o/r', 'main', '', [{ name: 'a.txt', path: 'a.txt', type: 'file' }], 'head-1');
  const cached = await getCachedList('o/r', 'main', '');
  check('B repoCache: saved list round-trips with entries + headSha', cached?.entries?.[0]?.path === 'a.txt' && cached?.headSha === 'head-1' && typeof cached?.savedAt === 'number', JSON.stringify(cached));
  check('B repoCache: a different path has no cached list', (await getCachedList('o/r', 'main', 'sub')) === null);
  await saveEtag('/repos/o/r/git/ref/heads/main', '"etag-1"');
  const et = await getEtag('/repos/o/r/git/ref/heads/main');
  check('B repoCache: ETag round-trips', et?.etag === '"etag-1"', JSON.stringify(et));
  check('B repoCache: unknown URL has no ETag', (await getEtag('/repos/o/r/git/ref/heads/dev')) === null);
  await saveMeta('o/r', 'main', { lastHeadSha: 'head-9', lastSyncAt: 123 });
  const meta = await getMeta('o/r', 'main');
  check('B repoCache: sync meta round-trips', meta?.lastHeadSha === 'head-9' && meta?.lastSyncAt === 123, JSON.stringify(meta));
  check('B repoCache: unknown repo/branch has no meta', (await getMeta('o/r', 'dev')) === null);
}

// --- B: SyncEngine (mock fetch + memory cache) ---
{
  check('B SyncEngine: poll interval is 20-30s', SYNC_POLL_MS >= 20000 && SYNC_POLL_MS <= 30000, `${SYNC_POLL_MS}ms`);
  // Mock ref GET: honours If-None-Match (304 when it matches the stored
  // etag), otherwise 200 with the current head + a fresh etag. failMode
  // simulates the rate limit / offline cases.
  const mkEngineMock = () => {
    const m = {
      head: 'h1', etag: '"e1"', failMode: null, calls: [],
      async fetch(url, init = {}) {
        this.calls.push({ url, inm: init.headers?.['If-None-Match'] || null });
        if (this.failMode === 'rate-limit') {
          const resetAt = Math.floor(Date.now() / 1000) + 2;
          return ok(403, { message: 'API rate limit exceeded' }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetAt) });
        }
        if (this.failMode === 'offline') throw new TypeError('fetch failed');
        if (init.headers?.['If-None-Match'] === this.etag) {
          return new Response(null, { status: 304, headers: { ETag: this.etag } });
        }
        return ok(200, { object: { sha: this.head } }, { ETag: this.etag });
      },
    };
    return m;
  };
  // B1: first check adopts the head (no external-change event).
  {
    const m = mkEngineMock();
    globalThis.fetch = m.fetch.bind(m);
    const events = [];
    const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
    await engine.setTarget('o/r-b1', 'main', '');
    await engine.checkNow();
    check('B1 SyncEngine: first check adopts the head, no external-change event', events.length === 0 && engine.getState().lastHeadSha === 'h1' && engine.getState().status === 'synced', `events=${events.length} state=${JSON.stringify(engine.getState())}`);
    engine.stop();
  }
  // B2: external HEAD change -> event + 'changed'; B3 (round 34):
  // a 304 while the head is UNCONFIRMED re-fires the change event
  // (never silent-synced); after confirmApplied the 304 stays silent.
  {
    const m = mkEngineMock();
    globalThis.fetch = m.fetch.bind(m);
    const events = [];
    const statuses = [];
    const engine = createSyncEngine({ token: T, onStatus: (s) => statuses.push(s), onExternalChange: (e) => events.push(e) });
    await engine.setTarget('o/r-b2', 'main', '');
    await engine.checkNow(); // adopt h1
    m.head = 'h2'; m.etag = '"e2"';
    await engine.checkNow(); // head moved
    check('B2 SyncEngine: external HEAD change fires onExternalChange with the new head', events.length === 1 && events[0]?.head === 'h2' && events[0]?.repo === 'o/r-b2', JSON.stringify(events));
    check('B2 SyncEngine: status goes to changed on an external change', statuses.includes('changed'), statuses.join(','));
    await engine.checkNow(); // If-None-Match matches e2 -> 304
    check('B3 SyncEngine: 304 with an UNCONFIRMED head re-fires the change (never silent-synced)', events.length === 2 && events[1]?.head === 'h2' && engine.getState().status === 'changed', `events=${events.length} status=${engine.getState().status}`);
    check('B3 SyncEngine: confirmApplied(head) confirms the pending head', (await engine.confirmApplied({ repo: 'o/r-b2', branch: 'main', head: 'h2', generation: engine.getGeneration() })) === true && engine.getState().lastHeadSha === 'h2' && engine.getState().pendingHead == null, JSON.stringify(engine.getState()));
    await engine.checkNow(); // 304 again, head confirmed
    check('B3 SyncEngine: 304 after confirm stays silent (no third event, status synced)', events.length === 2 && engine.getState().status === 'synced', `events=${events.length} status=${engine.getState().status}`);
    engine.stop();
  }
  // B4: our own write -> adopted silently, no event.
  {
    const m = mkEngineMock();
    globalThis.fetch = m.fetch.bind(m);
    const events = [];
    const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: (e) => events.push(e) });
    await engine.setTarget('o/r-b4', 'main', '');
    await engine.checkNow(); // adopt h1
    m.head = 'h3'; m.etag = '"e3"';
    // Round 35: a bare notifyLocalWrite() suppresses NOTHING — the
    // expected head must be passed, or the new head fires as an
    // external change. Our write's commit is h3.
    engine.notifyLocalWrite({ repo: 'o/r-b4', branch: 'main', expectedHeadSha: 'h3' });
    await engine.checkNow();
    check('B4 SyncEngine: notifyLocalWrite + head change -> adopted silently, no event', events.length === 0 && engine.getState().lastHeadSha === 'h3' && engine.getState().status === 'synced', `events=${events.length} head=${engine.getState().lastHeadSha}`);
    engine.stop();
  }
  // B5: rate limit -> 'rate-limited'; B6: offline -> 'offline'.
  // Round 34 (3): the rate-limit PAUSES the engine until Reset — a
  // checkNow() during the pause must NOT fetch, so the offline mode
  // is only observable after the pause ends, when the single re-check
  // timer fires (~2s) and the mock fails with a network error.
  {
    const m = mkEngineMock();
    globalThis.fetch = m.fetch.bind(m);
    const statuses = [];
    const engine = createSyncEngine({ token: T, onStatus: (s) => statuses.push(s), onExternalChange: () => {} });
    await engine.setTarget('o/r-b5', 'main', '');
    m.failMode = 'rate-limit';
    await engine.checkNow();
    check('B5 SyncEngine: 403 Remaining 0 -> status rate-limited', statuses.includes('rate-limited'), statuses.join(','));
    m.failMode = 'offline';
    for (let i = 0; i < 100 && !statuses.includes('offline'); i++) await sleep(50);
    check('B6 SyncEngine: network failure -> status offline (after the rate-limit pause ends)', statuses.includes('offline'), statuses.join(','));
    engine.stop();
  }
  // B7: stop() clears timers and returns to idle.
  {
    const m = mkEngineMock();
    globalThis.fetch = m.fetch.bind(m);
    const engine = createSyncEngine({ token: T, onStatus: () => {}, onExternalChange: () => {} });
    await engine.setTarget('o/r-b7', 'main', '');
    engine.start();
    await sleep(20);
    engine.stop();
    check('B7 SyncEngine: stop() returns the engine to idle', engine.getState().status === 'idle', engine.getState().status);
  }
}

// --- I1: i18n parity (537 keys: 512 + 20 round-33 keys + 1 round-34 key + 1 round-35.3.1 key (queueWrongAccount)) ---
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (20 new round-33 keys)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  const NEW = ['conflictTitle', 'conflictExplain', 'conflictChanged', 'conflictExists', 'conflictGone', 'useRemote', 'overwriteAnyway', 'deleteConflictTitle', 'deleteConflictExplain', 'deleteAnyway', 'conflictStale', 'syncChecking', 'syncUpdated', 'syncNewUpdate', 'syncOffline', 'syncRateLimited', 'syncError', 'offlineSaved', 'newerVersionAvailable', 'keepEditing', 'reloadFile'];
  check('I1 i18n: all 21 round-33+34 keys present in EN+AR, non-empty', NEW.every((k) => typeof STR.en[k] === 'string' && STR.en[k].length > 0 && typeof STR.ar[k] === 'string' && STR.ar[k].length > 0), NEW.filter((k) => !STR.en[k] || !STR.ar[k]).join(','));
  check('I1 i18n: Arabic sync strings are Fusha (no dialect markers)', !/(دابا|دوكا)/.test(STR.ar.syncChecking + STR.ar.syncUpdated + STR.ar.offlineSaved), STR.ar.syncChecking);
}

// --- S1: the new strings and helpers are in the built bundle ---
{
  const assets = readFileSync(join(PROJ, 'dist', 'index.html'), 'utf8').match(/assets\/index-[^"]+\.js/g) || [];
  check('S1 bundle: single JS asset in the built index.html', assets.length === 1, assets.join(','));
  const bundle = assets.length === 1 ? readFileSync(join(PROJ, 'dist', assets[0]), 'utf8') : '';
  check('S1 bundle: contains the round-33 i18n keys (conflict + sync)', bundle.includes('conflictTitle') && bundle.includes('syncUpdated') && bundle.includes('newerVersionAvailable'));
  check('S1 bundle: contains the SyncEngine (sync states + poll)', bundle.includes('rate-limited') && bundle.includes('notifyLocalWrite'));
  check('S1 bundle: version is 35', bundle.includes('35'));
}

console.log(`\nTEST33: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
