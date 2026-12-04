// Round 22 Node tests — run: node test22.mjs
// REAL root cause, proven live 2026-12-02 11:13-11:21 CET (browser test,
// round-21 build, h4343513-source/ajD1): ALL THREE publishes failed
// with the identical HTTP 409 — rapid-fox (2 small files, twice),
// brand-new EMPTY repo test-publish-409 (created via the app, no README,
// GitHub "Quick setup" page, zero files; 2 small files, twice), and
// test-publish-409 with the 236-file Azr ZIP extracted in-app. Exact
// error every time: "HTTP 409 — conflict: the file already exists with
// different content or the branch is out of date. Refresh and try
// again. (/repos/h4343513-source/<repo>/git/ref/heads/main)" — note the
// SINGULAR /git/ref/ path. The round-21 PATCH retry never ran: on a
// repo with NO commits yet, GitHub answers GET /git/ref/heads/{branch}
// with 409 "Git Repository is empty" — NOT 404 — and the publish
// flow's head reads caught ONLY 404 as "empty branch", so the 409
// killed the publish before a single blob was created.
// Fix (src/github.js only): the ref GET catches in publishFilesBulk's
// initial head read + freshHead(), commitDelete's readHead(), and
// getDeletePlan's tree fetch treat 409 exactly like 404 (empty repo /
// empty branch). A 409 never means "branch not found". withRetry's
// final-status list is UNCHANGED: a 409 on a blob/tree POST still
// fails fast (no retry).
// Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { publishFilesBulk, commitDelete, getDeletePlan } from '../github-manager/src/github.js';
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

// ---------- Mock for publishFilesBulk flows (empty-repo ref 409) ----------
// ref: 'ok' (head 'headsha-A') | '404' | '409always' | '409thenHead'
//   (first ref GET 409s, later ones return head 'headsha-B': someone else
//   created the first commit mid-publish)
// patch: 'ok' | 'failFirst409' (HEAD moves on the first PATCH)
// blob409: blob POSTs answer 409.
class MockPublish22 {
  constructor({ ref = 'ok', patch = 'ok', blob409 = false } = {}) {
    this.calls = [];
    this.refMode = ref;
    this.patch = patch;
    this.blob409 = blob409;
    this.head = 'headsha-A';
    this.refGets = 0;
    this.patchAttempts = 0;
    this.commitParents = [];
    this.commitPosts = 0;
    this.treePosts = 0;
    this.blobPosts = 0;
    this.refsCreates = 0;
    this.contentsPuts = []; // round 23: the seed PUT (first file on an empty repo)
    this.seedTree = 'seedtree';
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.refGets += 1;
      if (this.refMode === '404') return ok(404, { message: 'Not Found' });
      if (this.refMode === '409always') return ok(409, { message: 'Git Repository is empty.' });
      if (this.refMode === '409thenHead' && this.refGets === 1) return ok(409, { message: 'Git Repository is empty.' });
      return ok(200, { object: { sha: this.refMode === '409thenHead' ? 'headsha-B' : this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) {
      const sha = path.split('/').pop();
      return ok(200, { tree: { sha: sha === 'seedsha' ? this.seedTree : 'basetree' } });
    }
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r1', size: 100 }] });
    }
    // Round 23 seed: the FIRST file on an empty repo goes via the
    // Contents API (the Git Data API 409s on an empty repo — proven
    // live 2026-12-02). The PUT creates the branch + first commit.
    if (method === 'PUT' && path.includes('/contents/')) {
      const body = JSON.parse(options.body || '{}');
      const target = decodeURIComponent(path.replace(`/repos/${REPO}/contents/`, ''));
      this.contentsPuts.push({ path: target, message: body.message, contentB64: body.content, hasBranch: 'branch' in body });
      this.head = 'seedsha';
      return ok(201, { content: { sha: 'seedblob', path: target }, commit: { sha: 'seedsha', message: body.message } });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      this.blobPosts += 1;
      if (this.blob409) return ok(409, { message: 'Conflict' });
      return ok(201, { sha: `blob-${this.blobPosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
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
      if (this.patch === 'failFirst409' && this.patchAttempts === 1) {
        this.head = 'headsha-B'; // HEAD moved while the first commit was built
        return ok(409, { message: 'Conflict' });
      }
      return ok(200, { object: { sha: 'commitsha' } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) { this.refsCreates += 1; return ok(201, { object: { sha: 'commitsha' } }); }
    return ok(404, { message: 'Not Found' });
  }
}

const pubFiles = [
  { target: 'Azr-0.1.10/notes.txt', text: 'hello\n', status: 'new' },
  { target: 'Azr-0.1.10/app.py', text: 'x = 1\n', status: 'new' },
];
const pubOpts = (mock) => ({
  mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
  message: 'Add files via upload', files: pubFiles, demoTree: null,
  retryDelayMs: 1, concurrency: 5,
});

// E1 (a): publish to an EMPTY repo where the ref GET returns 409
// ("Git Repository is empty") → publish SUCCEEDS. Round 23: the Git
// Data API cannot bootstrap an empty repo (POST /git/trees 409s —
// proven live 2026-12-02), so the FIRST file is seeded via the
// Contents API (creates the branch + first commit) and the rest go
// via Git Data: 1 tree chained on the seed, 1 commit parented on the
// seed, exactly 1 PATCH, 0 POST /git/refs. This is the live
// test-publish-409 case.
{
  const mock = new MockPublish22({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('E1 empty-409: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''} results=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('E1 empty-409: exactly 1 Contents PUT seeds the first file', mock.contentsPuts.length === 1 && mock.contentsPuts[0].path === 'Azr-0.1.10/notes.txt', JSON.stringify(mock.contentsPuts.map((p) => p.path)));
  check('E1 empty-409: 1 commit parented on the seed', mock.commitParents.length === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['seedsha']), JSON.stringify(mock.commitParents));
  check('E1 empty-409: 0 POST /git/refs (the seed PUT created the branch)', mock.refsCreates === 0, `refsCreates=${mock.refsCreates}`);
  check('E1 empty-409: exactly 1 PATCH moves the ref', mock.patchAttempts === 1, `patches=${mock.patchAttempts}`);
  check('E1 empty-409: blobs/trees still happened (1 tree POST)', mock.treePosts === 1, `treePosts=${mock.treePosts}`);
  check('E1 empty-409: ref was read at least twice (start + fresh)', mock.refGets >= 2, `refGets=${mock.refGets}`);
  check('E1 empty-409: no 409/conflict text leaked into the result', !JSON.stringify(results).includes('409') && !JSON.stringify(results).includes('conflict'), JSON.stringify(results));
}

// E2 (b): ref GET 409s at the start, but by the fresh pre-commit read
// someone else created the first commit (HEAD now exists) → publish
// succeeds via PATCH on the new head, no POST /git/refs. Round 23:
// the seed PUT still runs first (headSha was null at the start), then
// the fresh HEAD read sees the other commit (headsha-B) and the Git
// Data commit parents on it.
{
  const mock = new MockPublish22({ ref: '409thenHead' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('E2 409-then-head: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('E2 409-then-head: commit parented on the NEW head', JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
  check('E2 409-then-head: exactly 1 PATCH, 0 POST /git/refs', mock.patchAttempts === 1 && mock.refsCreates === 0, `patches=${mock.patchAttempts} refsCreates=${mock.refsCreates}`);
}

// E3: ref GET 404 (the pre-round-22 empty-branch path) still works —
// round 23: the 404 empty branch seeds exactly like the 409 one
// (1 Contents PUT, then Git Data: 1 commit parented on the seed,
// exactly 1 PATCH, 0 POST /git/refs).
{
  const mock = new MockPublish22({ ref: '404' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('E3 empty-404: publish succeeds (seeded like the 409 path)', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('E3 empty-404: 1 Contents PUT + 1 commit on the seed + 1 PATCH, 0 POST /git/refs', mock.contentsPuts.length === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['seedsha']) && mock.patchAttempts === 1 && mock.refsCreates === 0, `puts=${mock.contentsPuts.length} parents=${JSON.stringify(mock.commitParents)} refsCreates=${mock.refsCreates} patches=${mock.patchAttempts}`);
}

// E4 (d): non-empty repo publish is unchanged — HEAD re-read, one
// commit on the head, one PATCH, no POST /git/refs.
{
  const mock = new MockPublish22({ ref: 'ok', patch: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('E4 non-empty: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('E4 non-empty: commit parented on the head', JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitParents));
  check('E4 non-empty: exactly 1 PATCH, 0 POST /git/refs', mock.patchAttempts === 1 && mock.refsCreates === 0, `patches=${mock.patchAttempts} refsCreates=${mock.refsCreates}`);
}

// E5 (e): a genuine 409 elsewhere (blob POST) still fails FAST — no
// retry, that file alone fails, the text file still publishes.
{
  const mock = new MockPublish22({ ref: 'ok', blob409: true });
  globalThis.fetch = mock.fetch.bind(mock);
  const binB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]).toString('base64');
  const files = [
    { target: 'Azr-0.1.10/icon.png', base64: binB64, status: 'new' },
    { target: 'Azr-0.1.10/notes.txt', text: 'hello\n', status: 'new' },
  ];
  let results = null; let err = null;
  try {
    results = await publishFilesBulk({ ...pubOpts(mock), files });
  } catch (e) { err = e; }
  const bin = results?.find((r) => r.target === 'Azr-0.1.10/icon.png');
  const txt = results?.find((r) => r.target === 'Azr-0.1.10/notes.txt');
  check('E5 blob-409: publish returns (does not throw)', !!results && !err, `err=${err?.message || ''}`);
  check('E5 blob-409: blob POST attempted exactly once (no retry loop)', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('E5 blob-409: binary file fails alone with a 409 line', bin && !bin.ok && String(bin.error || '').includes('409'), JSON.stringify(bin));
  check('E5 blob-409: text file still publishes', txt && txt.ok, JSON.stringify(txt));
}

// ---------- Mock for commitDelete + getDeletePlan flows ----------
class MockDelete22 {
  constructor({ ref = 'ok', tree409 = false, patch409First = false } = {}) {
    this.calls = [];
    this.refMode = ref; // 'ok' | '404' | '409'
    this.tree409 = tree409;
    this.patch409First = patch409First;
    this.head = 'headsha-A';
    this.patchAttempts = 0;
    this.commitParents = [];
    this.treePosts = 0;
    this.refsCreates = 0;
    this.contentsDeletes = 0;
  }
  treeJson() {
    return { tree: [
      { path: 'Cargo.toml', mode: '100644', type: 'blob', sha: 'c1', size: 100 },
      { path: 'README.md', mode: '100644', type: 'blob', sha: 'c2', size: 100 },
    ] };
  }
  writeCalls() {
    return this.calls.filter((c) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.method)).length;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path, body: options.body || null });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      if (this.refMode === '404') return ok(404, { message: 'Not Found' });
      if (this.refMode === '409') return ok(409, { message: 'Git Repository is empty.' });
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: `basetree-${path.split('/').pop()}` } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      if (this.tree409) return ok(409, { message: 'Git Repository is empty.' });
      return ok(200, this.treeJson());
    }
    if (method === 'POST' && path.endsWith('/git/trees')) { this.treePosts += 1; return ok(201, { sha: `treesha-${this.treePosts}` }); }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      const body = JSON.parse(options.body || '{}');
      this.commitParents.push(body.parents);
      return ok(201, { sha: `commitsha-${this.commitParents.length}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      if (this.patch409First && this.patchAttempts === 1) {
        this.head = 'headsha-B';
        return ok(409, { message: 'Conflict' });
      }
      // Round 25: a successful PATCH moves the ref to the new commit
      // (as real GitHub does) so commitDelete's verification reads it back.
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) { this.refsCreates += 1; return ok(201, { object: { sha: 'commitsha' } }); }
    if (method === 'DELETE' && path.includes('/contents/')) { this.contentsDeletes += 1; return ok(200, { commit: { sha: 'delsha' } }); }
    return ok(404, { message: 'Not Found' });
  }
}

const delOpts = (paths) => ({
  mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
  paths, message: 'Delete Cargo.toml', demoTree: null,
});

// D1 (c): delete on an EMPTY repo (ref GET 409) → plain empty message,
// ZERO writes: no tree POST, no commit, no ref move, no Contents DELETE.
{
  const mock = new MockDelete22({ ref: '409' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await commitDelete(delOpts(['Cargo.toml']));
  } catch (e) { err = e; }
  check('D1 empty-409: delete throws the plain empty message', !!err, `err=${err?.message || ''}`);
  check('D1 empty-409: code is empty_branch', err?.code === 'empty_branch', `code=${err?.code}`);
  check('D1 empty-409: status is 404 (plain, not 409)', err?.status === 404, `status=${err?.status}`);
  check('D1 empty-409: message says the branch has no commits yet', String(err?.message || '').includes('has no commits yet'), err?.message || '');
  check('D1 empty-409: message has no 409/conflict text', !/409|conflict/i.test(String(err?.message || '')), err?.message || '');
  check('D1 empty-409: never no_write_access', err?.code !== 'no_write_access', `code=${err?.code}`);
  check('D1 empty-409: ZERO writes (no tree/commit/ref/contents calls)', mock.writeCalls() === 0, `writeCalls=${mock.writeCalls()} calls=${JSON.stringify(mock.calls.map((c) => `${c.method} ${c.path}`))}`);
}

// D2: delete on an empty repo via the old 404 path → same plain empty
// message, zero writes (unchanged behaviour).
{
  const mock = new MockDelete22({ ref: '404' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await commitDelete(delOpts(['Cargo.toml']));
  } catch (e) { err = e; }
  check('D2 empty-404: delete throws empty_branch (unchanged)', !!err && err?.code === 'empty_branch', `err=${err?.message || ''} code=${err?.code}`);
  check('D2 empty-404: ZERO writes', mock.writeCalls() === 0, `writeCalls=${mock.writeCalls()}`);
}

// D3 (d): delete on a NON-EMPTY repo is unchanged — one commit on the
// head, one PATCH, row deleted.
{
  const mock = new MockDelete22({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete(delOpts(['Cargo.toml']));
  } catch (e) { err = e; }
  check('D3 non-empty: delete succeeds', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('D3 non-empty: exactly 1 PATCH, commit on the head', mock.patchAttempts === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), `patches=${mock.patchAttempts} parents=${JSON.stringify(mock.commitParents)}`);
}

// D4 (d): delete PATCH 409 with a moved HEAD still retries (round 21).
{
  const mock = new MockDelete22({ ref: 'ok', patch409First: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete(delOpts(['Cargo.toml']));
  } catch (e) { err = e; }
  check('D4 409-retry: delete succeeds after the retry', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('D4 409-retry: PATCH attempted exactly twice', mock.patchAttempts === 2, `attempts=${mock.patchAttempts}`);
  check('D4 409-retry: second commit parented on the NEW head', JSON.stringify(mock.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
}

// G1: getDeletePlan on an empty repo (tree fetch 409) → plain
// not_found message about the empty repo, never the 409 conflict text.
{
  const mock = new MockDelete22({ ref: 'ok', tree409: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await getDeletePlan({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', path: 'Cargo.toml', demoTree: null });
  } catch (e) { err = e; }
  check('G1 plan-409: plan throws a plain message', !!err, `err=${err?.message || ''}`);
  check('G1 plan-409: code is not_found', err?.code === 'not_found', `code=${err?.code}`);
  check('G1 plan-409: message says there is nothing to delete', /no commits yet|nothing to delete/i.test(String(err?.message || '')), err?.message || '');
  check('G1 plan-409: message has no conflict text', !/conflict|already exists/i.test(String(err?.message || '')), err?.message || '');
}

// G2: getDeletePlan tree 404 → same plain not_found (unchanged).
{
  const mock = new MockDelete22({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  // Force the tree fetch to 404 by overriding the mock for this case.
  const orig = mock.fetch.bind(mock);
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if ((options.method || 'GET').toUpperCase() === 'GET' && u.pathname.includes('/git/trees/')) {
      return ok(404, { message: 'Not Found' });
    }
    return orig(url, options);
  };
  let err = null;
  try {
    await getDeletePlan({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', path: 'Cargo.toml', demoTree: null });
  } catch (e) { err = e; }
  check('G2 plan-404: plan throws not_found (unchanged)', !!err && err?.code === 'not_found', `err=${err?.message || ''} code=${err?.code}`);
}

// ---------- Source-level guards: the fix is exactly the four catches ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 fix: four ref/tree catches treat 409 like 404 (4) + seed fallback (1) = 5', (src.match(/e\?\.status === 404 \|\| e\?\.status === 409/g) || []).length === 5, `occurrences=${(src.match(/e\?\.status === 404 \|\| e\?\.status === 409/g) || []).length}`);
  check('S1 fix: no 404-only branch-not-found catch remains', !/if \(e\?\.status === 404\) \{\s*\n\s*if \(br !== defaultBranch\) throw branchNotFoundError/.test(src));
  check('S1 fix: no 404-only plan catch remains', !/if \(e\?\.status === 404\) \{\s*\n\s*throw Object\.assign\(new Error\(`Cannot read the file list/.test(src));
  check('S2 retry: 409 is still FINAL in withRetry (comment)', /Auth\/access\/conflict\s*\n\/\/ \(401\/403\/404\/409\/422\) are FINAL/.test(src));
  check('S2 retry: isTransientError is still 429 + 5xx only', /return s === 429 \|\| \(typeof s === 'number' && s >= 500\);/.test(src));
  check('S3 ghFetch: 409 still maps to plain conflict with path', src.includes("if (res.status === 409) throw fail(409, 'conflict'"));
  check('S3 retry: both ref-move catches still treat 409 like 422', (src.match(/e\?\.status !== 422 && e\?\.status !== 409/g) || []).length === 2, `occurrences=${(src.match(/e\?\.status !== 422 && e\?\.status !== 409/g) || []).length}`);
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

console.log(`\nTEST22: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
