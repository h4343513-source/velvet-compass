// Round 23 Node tests — run: node test23.mjs
// PROVEN LIVE 2026-12-02 ~11:57 CET (direct GitHub API probe, throwaway
// repo test-empty-tree-409 under aaa4444a44-beep, created + deleted,
// nothing left): on an EMPTY repo, GET /git/ref/heads/main → 409 "Git
// Repository is empty." (round 22 handles this) AND POST /git/trees
// with inline content and NO base_tree → 409 "Git Repository is
// empty." — the Git Data API genuinely cannot bootstrap an empty repo.
// PUT /contents/hello.txt → 201 (first commit created), and POST
// /git/trees with base_tree AFTER that first commit → 201. The
// round-22 browser test (11:54–11:56 CET) and the user's own phone
// screenshot confirmed the same failure live: every file failing with
// "HTTP 409 ... (/repos/h4343513-source/test-publish-409/git/trees)".
// Fix (src/github.js, publishFilesBulk only): when headSha is null
// (empty repo), the FIRST publishable file is seeded via the Contents
// API (PUT /repos/{repo}/contents/{path}, base64 content, same
// message) — that creates main + the first commit. The remaining
// files go through the existing Git Data flow (blobs → batched trees
// with base_tree → one commit → PATCH ref move). A one-file batch is
// finished by the seed PUT alone. First publish to an empty repo is
// TWO commits (unavoidable — GitHub forces it); every later publish
// stays one commit. The non-empty path is untouched (no Contents PUT
// when headSha exists). A failed seed PUT throws plainly (with path)
// before any Git Data work; the files stay staged.
// Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { commitDelete, localizeError, publishFilesBulk } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { projectDir } from './paths.mjs';

const REPO = 'tester/test-azr-upload';
const PROJ = projectDir();
let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}
const ok = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });

// ---------- Mock GitHub with repo state ----------
// ref: '409always' (empty repo, ref GET 409s) | '404' (empty, ref 404s)
//   | 'ok' (non-empty repo, head 'headsha-A').
// contentsPut: 'ok' | 'fail401' | 'fail409'.
// treeFail: tree POSTs answer 409 (Git Data half fails after the seed).
// patchFail409: the PATCH ref move answers 409 with HEAD unmoved.
class MockPublish23 {
  constructor({ ref = '409always', contentsPut = 'ok', treeFail = false, patchFail409 = false } = {}) {
    this.calls = [];
    this.refMode = ref;
    this.contentsPut = contentsPut;
    this.treeFail = treeFail;
    this.patchFail409 = patchFail409;
    this.empty = ref !== 'ok';
    this.head = 'headsha-A';
    this.seedTree = 'seedtree';
    this.contentsPuts = []; // {path, message, contentB64, hasBranch}
    this.blobPosts = 0;
    this.treePosts = 0;
    this.treeBodies = [];
    this.commitPosts = 0;
    this.commitParents = [];
    this.patchAttempts = 0;
    this.refsCreates = 0;
    this.refGets = 0;
    this.repoFiles = new Set(); // files genuinely in the repo
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.refGets += 1;
      if (this.empty) {
        if (this.refMode === '404') return ok(404, { message: 'Not Found' });
        return ok(409, { message: 'Git Repository is empty.' });
      }
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) {
      const sha = path.split('/').pop();
      return ok(200, { tree: { sha: sha === 'seedsha' ? this.seedTree : 'basetree' } });
    }
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      if (this.empty) return ok(409, { message: 'Git Repository is empty.' });
      return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r1', size: 100 }] });
    }
    if (method === 'PUT' && path.includes('/contents/')) {
      const body = JSON.parse(options.body || '{}');
      const target = decodeURIComponent(path.replace(`/repos/${REPO}/contents/`, ''));
      if (this.contentsPut === 'fail401') return ok(401, { message: 'Bad credentials' });
      if (this.contentsPut === 'fail409') return ok(409, { message: 'Conflict' });
      this.contentsPuts.push({ path: target, message: body.message, contentB64: body.content, hasBranch: 'branch' in body });
      this.empty = false;
      this.head = 'seedsha';
      this.repoFiles.add(target);
      return ok(201, { content: { sha: 'seedblob', path: target }, commit: { sha: 'seedsha', message: body.message } });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      this.blobPosts += 1;
      return ok(201, { sha: `blob-${this.blobPosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      const body = JSON.parse(options.body || '{}');
      this.treeBodies.push(body);
      if (this.treeFail) return ok(409, { message: 'Git Repository is empty.' });
      return ok(201, { sha: `treesha-${this.treePosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      const body = JSON.parse(options.body || '{}');
      this.commitParents.push(body.parents || null);
      this.commitPosts += 1;
      return ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      if (this.patchFail409) return ok(409, { message: 'Conflict' });
      return ok(200, { object: { sha: 'commitsha' } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) {
      this.refsCreates += 1;
      this.empty = false;
      return ok(201, { object: { sha: 'commitsha' } });
    }
    return ok(404, { message: 'Not Found' });
  }
}

const pubOpts = (mock, files) => ({
  mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
  message: 'Add files via upload', files, demoTree: null,
  retryDelayMs: 1, concurrency: 5,
});
const txt = (target, text) => ({ target, text, status: 'new' });

// (a) Empty repo, ONE file → exactly 1 Contents PUT, 0 tree POSTs,
// 0 commits, 0 ref calls (no PATCH, no POST /git/refs). The seed PUT
// alone completes the publish.
{
  const mock = new MockPublish23({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock, [txt('Azr-0.1.10/notes.txt', 'hello\n')]));
  } catch (e) { err = e; }
  check('A1 seed-1file: publish succeeds', !!results && !err && results.length === 1 && results[0].ok, `err=${err?.message || ''} results=${JSON.stringify(results)}`);
  check('A1 seed-1file: exactly 1 Contents PUT', mock.contentsPuts.length === 1, `puts=${mock.contentsPuts.length}`);
  check('A1 seed-1file: PUT path is the file target', mock.contentsPuts[0]?.path === 'Azr-0.1.10/notes.txt', mock.contentsPuts[0]?.path || '');
  check('A1 seed-1file: PUT carries the same message', mock.contentsPuts[0]?.message === 'Add files via upload', mock.contentsPuts[0]?.message || '');
  check('A1 seed-1file: PUT content is the file bytes (base64)', Buffer.from(mock.contentsPuts[0]?.contentB64 || '', 'base64').toString() === 'hello\n', mock.contentsPuts[0]?.contentB64 || '');
  check('A1 seed-1file: PUT sends NO branch (probe-proven form)', mock.contentsPuts[0]?.hasBranch === false, `hasBranch=${mock.contentsPuts[0]?.hasBranch}`);
  check('A1 seed-1file: 0 tree POSTs', mock.treePosts === 0, `treePosts=${mock.treePosts}`);
  check('A1 seed-1file: 0 commit POSTs', mock.commitPosts === 0, `commitPosts=${mock.commitPosts}`);
  check('A1 seed-1file: 0 PATCH, 0 POST /git/refs', mock.patchAttempts === 0 && mock.refsCreates === 0, `patches=${mock.patchAttempts} refsCreates=${mock.refsCreates}`);
  check('A1 seed-1file: file is genuinely in the repo', mock.repoFiles.has('Azr-0.1.10/notes.txt'), [...mock.repoFiles].join(','));
  check('A1 seed-1file: no 409/conflict text in the result', !JSON.stringify(results).includes('409') && !JSON.stringify(results).includes('conflict'), JSON.stringify(results));
}

// (b) Empty repo, THREE text files → 1 Contents PUT (first file) +
// blobs/trees/commit/PATCH for the rest; all files present; exactly
// 2 commits total (seed + Git Data commit); tree chained on the seed.
{
  const mock = new MockPublish23({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('Azr-0.1.10/a.txt', 'a\n'), txt('Azr-0.1.10/b.txt', 'b\n'), txt('Azr-0.1.10/c.txt', 'c\n')];
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock, files));
  } catch (e) { err = e; }
  check('B1 seed-3files: publish succeeds, all files ok', !!results && !err && results.length === 3 && results.every((r) => r.ok), `err=${err?.message || ''} results=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('B1 seed-3files: exactly 1 Contents PUT, first file only', mock.contentsPuts.length === 1 && mock.contentsPuts[0].path === 'Azr-0.1.10/a.txt', JSON.stringify(mock.contentsPuts.map((p) => p.path)));
  check('B1 seed-3files: 1 tree POST for the remaining 2 files', mock.treePosts === 1 && mock.treeBodies[0]?.tree?.length === 2, `treePosts=${mock.treePosts} entries=${mock.treeBodies[0]?.tree?.length}`);
  check('B1 seed-3files: tree chained on the seed tree', mock.treeBodies[0]?.base_tree === 'seedtree', `base_tree=${mock.treeBodies[0]?.base_tree}`);
  check('B1 seed-3files: exactly 1 Git Data commit, parented on the seed', mock.commitPosts === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['seedsha']), `commits=${mock.commitPosts} parents=${JSON.stringify(mock.commitParents)}`);
  check('B1 seed-3files: exactly 1 PATCH, 0 POST /git/refs', mock.patchAttempts === 1 && mock.refsCreates === 0, `patches=${mock.patchAttempts} refsCreates=${mock.refsCreates}`);
  check('B1 seed-3files: exactly 2 commits total (seed + Git Data)', mock.contentsPuts.length + mock.commitPosts === 2, `total=${mock.contentsPuts.length + mock.commitPosts}`);
  check('B1 seed-3files: seed file genuinely in the repo', mock.repoFiles.has('Azr-0.1.10/a.txt'), [...mock.repoFiles].join(','));
}

// (c) Empty repo, FIRST file is binary → Contents PUT carries its
// raw bytes as base64; the rest go via Git Data (no blob POST for the
// seed file itself).
{
  const mock = new MockPublish23({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  const binBytes = [0x89, 0x50, 0x4e, 0x47, 0xff, 0x00];
  const binB64 = Buffer.from(binBytes).toString('base64');
  const files = [
    { target: 'Azr-0.1.10/icon.png', base64: binB64, status: 'new' },
    txt('Azr-0.1.10/notes.txt', 'hello\n'),
  ];
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock, files));
  } catch (e) { err = e; }
  check('C1 seed-binary: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('C1 seed-binary: Contents PUT carries the raw binary bytes', Buffer.from(mock.contentsPuts[0]?.contentB64 || '', 'base64').equals(Buffer.from(binBytes)), mock.contentsPuts[0]?.contentB64 || '');
  check('C1 seed-binary: 0 blob POSTs (seed file never blob-POSTed)', mock.blobPosts === 0, `blobPosts=${mock.blobPosts}`);
  check('C1 seed-binary: rest via Git Data (1 tree, 1 commit, 1 PATCH)', mock.treePosts === 1 && mock.commitPosts === 1 && mock.patchAttempts === 1, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// (d) Contents PUT fails (401) → plain error with the path, ZERO Git
// Data calls, files stay staged (no results returned, throw).
{
  const mock = new MockPublish23({ ref: '409always', contentsPut: 'fail401' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await publishFilesBulk(pubOpts(mock, [txt('Azr-0.1.10/a.txt', 'a\n'), txt('Azr-0.1.10/b.txt', 'b\n')]));
  } catch (e) { err = e; }
  check('D1 seed-401: publish throws (does not fake success)', !!err, `err=${err?.message || ''}`);
  check('D1 seed-401: error is the token error', err?.code === 'token_expired' || err?.status === 401, `code=${err?.code} status=${err?.status}`);
  check('D1 seed-401: error names the contents path', String(err?.message || '').includes('/contents/Azr-0.1.10/a.txt'), err?.message || '');
  check('D1 seed-401: ZERO Git Data calls (no tree/commit/blob/PATCH/refs)', mock.treePosts === 0 && mock.commitPosts === 0 && mock.blobPosts === 0 && mock.patchAttempts === 0 && mock.refsCreates === 0, `trees=${mock.treePosts} commits=${mock.commitPosts} blobs=${mock.blobPosts} patches=${mock.patchAttempts} refsCreates=${mock.refsCreates}`);
  check('D1 seed-401: nothing landed in the repo', mock.repoFiles.size === 0, [...mock.repoFiles].join(','));
}

// (e) Non-empty repo publish is UNCHANGED: 0 Contents PUTs, 1 commit
// parented on the head, 1 PATCH, 0 POST /git/refs.
{
  const mock = new MockPublish23({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('Azr-0.1.10/a.txt', 'a\n'), txt('Azr-0.1.10/b.txt', 'b\n')];
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock, files));
  } catch (e) { err = e; }
  check('E1 non-empty: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('E1 non-empty: 0 Contents PUTs', mock.contentsPuts.length === 0, `puts=${mock.contentsPuts.length}`);
  check('E1 non-empty: 1 commit parented on the head', mock.commitPosts === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), `commits=${mock.commitPosts} parents=${JSON.stringify(mock.commitParents)}`);
  check('E1 non-empty: exactly 1 PATCH, 0 POST /git/refs', mock.patchAttempts === 1 && mock.refsCreates === 0, `patches=${mock.patchAttempts} refsCreates=${mock.refsCreates}`);
}

// (f) Empty repo, Git Data half fails AFTER a successful seed (tree
// POST 409) → per-file results, NOT a throw: seed file ok:true, the
// rest failed with 409 lines and stay staged. No silent "all done".
{
  const mock = new MockPublish23({ ref: '409always', treeFail: true });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('Azr-0.1.10/a.txt', 'a\n'), txt('Azr-0.1.10/b.txt', 'b\n'), txt('Azr-0.1.10/c.txt', 'c\n')];
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock, files));
  } catch (e) { err = e; }
  const seed = results?.find((r) => r.target === 'Azr-0.1.10/a.txt');
  const rest = results?.filter((r) => r.target !== 'Azr-0.1.10/a.txt');
  check('F1 seed-then-treefail: publish returns per-file results (no throw)', !!results && !err, `err=${err?.message || ''}`);
  check('F1 seed-then-treefail: seed file is ok:true (it IS published)', seed?.ok === true, JSON.stringify(seed));
  check('F1 seed-then-treefail: remaining files failed with 409 lines', rest?.length === 2 && rest.every((r) => !r.ok && String(r.error || '').includes('409')), JSON.stringify(rest));
  check('F1 seed-then-treefail: seed file genuinely in the repo', mock.repoFiles.has('Azr-0.1.10/a.txt') && mock.repoFiles.size === 1, [...mock.repoFiles].join(','));
  check('F1 seed-then-treefail: no commit, no PATCH after the failed tree', mock.commitPosts === 0 && mock.patchAttempts === 0, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('F1 seed-then-treefail: NOT all done (a failed file is reported)', results?.some((r) => !r.ok) === true, JSON.stringify(results?.map((r) => r.ok)));
}

// (g) Empty repo, PATCH throws (409, HEAD unmoved) AFTER a successful
// seed → the publish throws, but the seed commit is genuinely in the
// repo — the error never claims "nothing published".
{
  const mock = new MockPublish23({ ref: '409always', patchFail409: true });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('Azr-0.1.10/a.txt', 'a\n'), txt('Azr-0.1.10/b.txt', 'b\n')];
  let err = null;
  try {
    await publishFilesBulk(pubOpts(mock, files));
  } catch (e) { err = e; }
  check('G1 seed-then-patchfail: publish throws the ref-move error', !!err, `err=${err?.message || ''}`);
  check('G1 seed-then-patchfail: error is the 409 with the ref path', err?.status === 409 && String(err?.message || '').includes('/git/refs/heads/main'), err?.message || '');
  check('G1 seed-then-patchfail: seed file is STILL in the repo (honest state)', mock.repoFiles.has('Azr-0.1.10/a.txt'), [...mock.repoFiles].join(','));
  check('G1 seed-then-patchfail: tree + commit happened before the PATCH', mock.treePosts === 1 && mock.commitPosts === 1, `trees=${mock.treePosts} commits=${mock.commitPosts}`);
}

// (h) Empty repo via the old 404 path (ref GET 404) seeds exactly the
// same way — the 404 and 409 empty branches are equivalent.
{
  const mock = new MockPublish23({ ref: '404' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('Azr-0.1.10/a.txt', 'a\n'), txt('Azr-0.1.10/b.txt', 'b\n')];
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock, files));
  } catch (e) { err = e; }
  check('H1 seed-404: publish succeeds via the seed', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('H1 seed-404: 1 Contents PUT + 1 commit + 1 PATCH', mock.contentsPuts.length === 1 && mock.commitPosts === 1 && mock.patchAttempts === 1, `puts=${mock.contentsPuts.length} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- Delete sync (round 23 addition) ----------
// PROVEN LIVE 2026-12-02 12:06–12:07 CET (github.com ground truth,
// test-azr-upload, 23 commits): ALL her deletes LANDED on GitHub —
// "Delete Azr-0.1.10" (236 files) 11:59, "Delete github-manager"
// 12:03, "Delete github-manager.zip" 12:06; Scs-main.zip also gone.
// The defect is purely the app's LATE sync: the delete succeeds
// server-side, the app's list still shows the folder, and the second
// delete then 422s on the stale target. Fix: commitDelete re-validates
// against a FRESH tree immediately before creating the commit; a
// target already gone is a plain already-deleted state (zero writes,
// never a 422); the PATCH retry waits out the ref-read lag and
// rebuilds from the fresh tree; the UI hides the folder row itself
// at once (not only its files).
class MockDelete23 {
  constructor({ treeFiles = null, patch422First = false, treeAfterMove = 'present' } = {}) {
    this.calls = [];
    this.treeFiles = treeFiles || [
      { path: 'Cargo.toml', mode: '100644', type: 'blob', sha: 'c1', size: 100 },
      { path: 'README.md', mode: '100644', type: 'blob', sha: 'c2', size: 100 },
    ];
    this.patch422First = patch422First;
    this.treeAfterMove = treeAfterMove;
    this.head = 'headsha-A';
    this.treePosts = 0;
    this.treeBodies = [];
    this.commitPosts = 0;
    this.commitParents = [];
    this.patchAttempts = 0;
    this.contentsDeletes = 0;
  }
  treeJson() { return { tree: this.treeFiles.map((f) => ({ ...f })) }; }
  writeCalls() { return this.calls.filter((c) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.method)).length; }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path, body: options.body || null });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: this.head } });
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: `basetree-${path.split('/').pop()}` } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      // After a HEAD move, the tree reflects the new HEAD: in the
      // 'gone' mode the delete target is already absent there.
      if (this.head === 'headsha-B' && this.treeAfterMove === 'gone') {
        return ok(200, { tree: this.treeFiles.filter((f) => f.path !== 'Cargo.toml').map((f) => ({ ...f })) });
      }
      return ok(200, this.treeJson());
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      this.treeBodies.push(JSON.parse(options.body || '{}'));
      return ok(201, { sha: `treesha-${this.treePosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      const body = JSON.parse(options.body || '{}');
      this.commitParents.push(body.parents);
      this.commitPosts += 1;
      return ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      if (this.patch422First && this.patchAttempts === 1) {
        this.head = 'headsha-B';
        return ok(422, { message: 'Validation Failed' });
      }
      // Round 25: a successful PATCH moves the ref to the new commit
      // (as real GitHub does) so commitDelete's verification reads it back.
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'DELETE' && path.includes('/contents/')) { this.contentsDeletes += 1; return ok(200, { commit: { sha: 'delsha' } }); }
    return ok(404, { message: 'Not Found' });
  }
}
const delOpts = (paths) => ({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths, message: 'Delete Cargo.toml', demoTree: null });

// (i) Delete of a target that is ALREADY GONE at commit time → plain
// already_deleted, ZERO writes (no tree, no commit, no PATCH, no
// Contents DELETE), never a 422. This is the second-delete case.
{
  const mock = new MockDelete23({ treeFiles: [{ path: 'README.md', mode: '100644', type: 'blob', sha: 'c2', size: 100 }] });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null; let sha = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('I1 already-gone: commitDelete throws (does not fake success)', !!err && !sha, `err=${err?.message || ''} sha=${sha}`);
  check('I1 already-gone: error code is already_deleted', err?.code === 'already_deleted', `code=${err?.code}`);
  check('I1 already-gone: error names the target path', String(err?.message || '').includes('Cargo.toml'), err?.message || '');
  check('I1 already-gone: ZERO writes (no tree/commit/PATCH/Contents)', mock.writeCalls() === 0 && mock.treePosts === 0 && mock.commitPosts === 0 && mock.patchAttempts === 0 && mock.contentsDeletes === 0, `writes=${mock.writeCalls()} trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts} contentsDeletes=${mock.contentsDeletes}`);
  check('I1 already-gone: localizes to the plain already-deleted message', localizeError(err, STR.en, REPO) === STR.en.alreadyDeleted && localizeError(err, STR.ar, REPO) === STR.ar.alreadyDeleted, `en=${localizeError(err, STR.en, REPO)} ar=${localizeError(err, STR.ar, REPO)}`);
}

// (j) SOME paths gone, some still there → deletes only the present
// ones, succeeds; the gone ones never block the rest.
{
  const mock = new MockDelete23();
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null; let sha = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml', 'Missing.txt'])); } catch (e) { err = e; }
  check('I2 partial-gone: delete succeeds for the present file', !!sha && !err, `err=${err?.message || ''} sha=${sha}`);
  check('I2 partial-gone: tree has exactly the present path', mock.treeBodies[0]?.tree?.length === 1 && mock.treeBodies[0]?.tree?.[0]?.path === 'Cargo.toml', JSON.stringify(mock.treeBodies[0]?.tree));
  check('I2 partial-gone: 1 tree, 1 commit, 1 PATCH', mock.treePosts === 1 && mock.commitPosts === 1 && mock.patchAttempts === 1, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// (k) PATCH 422 with HEAD moved AND the target already gone in the
// new tree → already-deleted success: returns the new HEAD, no
// second tree/commit/PATCH, no throw, no 422 surfaced.
{
  const mock = new MockDelete23({ patch422First: true, treeAfterMove: 'gone' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null; let sha = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('K1 retry-gone: returns the new HEAD as already-deleted success', sha === 'headsha-B' && !err, `err=${err?.message || ''} sha=${sha}`);
  check('K1 retry-gone: no second tree/commit/PATCH after the 422', mock.treePosts === 1 && mock.commitPosts === 1 && mock.patchAttempts === 1, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// (l) PATCH 422 with HEAD moved and the target STILL present → the
// retry REBUILDS from the fresh tree (new base_tree, second commit
// parented on the new HEAD) and succeeds; the old tree is not reused.
{
  const mock = new MockDelete23({ patch422First: true, treeAfterMove: 'present' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null; let sha = null;
  try { sha = await commitDelete(delOpts(['Cargo.toml'])); } catch (e) { err = e; }
  check('L1 retry-present: delete succeeds after the rebuild', !!sha && !err, `err=${err?.message || ''} sha=${sha}`);
  check('L1 retry-present: 2 tree POSTs, 2 commits, 2 PATCHes', mock.treePosts === 2 && mock.commitPosts === 2 && mock.patchAttempts === 2, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('L1 retry-present: retry tree is built on the NEW base tree', mock.treeBodies[1]?.base_tree === 'basetree-headsha-B', `base_tree=${mock.treeBodies[1]?.base_tree}`);
  check('L1 retry-present: retry commit is parented on the new HEAD', JSON.stringify(mock.commitParents[1]) === JSON.stringify(['headsha-B']), `parents=${JSON.stringify(mock.commitParents)}`);
  check('L1 retry-present: retry tree still deletes the target', mock.treeBodies[1]?.tree?.length === 1 && mock.treeBodies[1]?.tree?.[0]?.path === 'Cargo.toml' && mock.treeBodies[1]?.tree?.[0]?.sha === null, JSON.stringify(mock.treeBodies[1]?.tree));
}

// ---------- Source-level guards ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 seed: Contents PUT exists in publishFilesBulk', src.includes("method: 'PUT'") && src.includes('/contents/') && src.includes('encodeBytesBase64(seed.bytes)'), 'seed PUT present');
  check('S1 seed: seed is guarded by empty headSha only', /if \(!headSha && live\.length > 0\) \{/.test(src), 'guard present');
  check('S1 seed: no branch is sent on the seed PUT', !/seedBody = JSON\.stringify\(\{ message, content: encodeBytesBase64\(seed\.bytes\), branch/.test(src), 'no branch in seed body');
  check('S1 seed: seed reads the seed commit tree before the Git Data flow', src.includes('seedCommit.tree?.sha'), 'seed tree read present');
  check('S1 seed: progress counts the seed file', src.includes('let done = seededTarget ? 1 : 0;'), 'done init present');
  check('S2 untouched: non-empty path has no Contents PUT (guard is the only seed site)', (src.match(/if \(!headSha && live\.length > 0\)/g) || []).length === 1, `seed sites=${(src.match(/if \(!headSha && live\.length > 0\)/g) || []).length}`);
  check('S2 untouched: round-22 ref catches still treat 409 like 404 (4) + seed fallback (1) = 5', (src.match(/e\?\.status === 404 \|\| e\?\.status === 409/g) || []).length === 5, `occurrences=${(src.match(/e\?\.status === 404 \|\| e\?\.status === 409/g) || []).length}`);
  check('S2 untouched: PATCH retry still treats 409 like 422', (src.match(/e\?\.status !== 422 && e\?\.status !== 409/g) || []).length === 2, `occurrences=${(src.match(/e\?\.status !== 422 && e\?\.status !== 409/g) || []).length}`);
  check('S3 sync: commitDelete re-validates against the fresh tree (already_deleted guard)', src.includes("code: 'already_deleted'") && src.includes('const targets = paths.filter((p) => byPath.has(p));'), 'guard present');
  check('S3 sync: PATCH retry waits out the ref-read lag before re-reading HEAD', src.includes('await retrySleep(RETRY_BASE_DELAY_MS * 2);'), 'retry wait present');
  check('S3 sync: PATCH retry rebuilds from the fresh tree (not the old one)', src.includes('const stillThere = targets.filter((p) => retryByPath.has(p));') && src.includes('if (stillThere.length === 0) return retryHeadSha;'), 'retry rebuild present');
  check('S3 sync: localizeError maps already_deleted to the plain message', src.includes("if (code === 'already_deleted') return t.alreadyDeleted || null;"), 'localize case present');
  const repoFilesSrc = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('S3 sync: folder delete hides the DIRECTORY row itself at once', repoFilesSrc.includes('setHiddenPaths([...plan.files.map((f) => f.path), path])'), 'dir path hidden');
  check('S3 sync: folder delete treats already_deleted as done (no error toast)', repoFilesSrc.includes("if (e?.code === 'already_deleted')") && repoFilesSrc.includes('toast(t.alreadyDeleted);'), 'already-deleted UI present');
  const fileViewerSrc = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  check('S3 sync: file delete treats already_deleted as done (no error toast)', fileViewerSrc.includes("if (e?.code === 'already_deleted')") && fileViewerSrc.includes('toast(t.alreadyDeleted);'), 'already-deleted UI present');
  check('S3 sync: alreadyDeleted key exists in EN and AR', typeof STR.en.alreadyDeleted === 'string' && STR.en.alreadyDeleted.length > 0 && typeof STR.ar.alreadyDeleted === 'string' && STR.ar.alreadyDeleted.length > 0, `en=${STR.en.alreadyDeleted} ar=${STR.ar.alreadyDeleted}`);
}

// ---------- Version + i18n ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST23: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
