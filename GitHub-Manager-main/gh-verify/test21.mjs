// Round 21 Node tests — run: node test21.mjs
// Live failure 2026-12-02 ~10:47 CET (round-20 build, bundle
// index-BJ8C1KBB.js): publishing the 236-file Azr batch to
// h4343513-source/rapid-fox failed with HTTP 409 on PATCH
// /git/refs/heads/main — "conflict: the file already exists with
// different content or the branch is out of date. Refresh and try
// again." A previous activity had already landed files, so the branch
// HEAD had moved during/before this publish. The ref-move
// stale-parent retry only fired on 422; GitHub answers the SAME race
// with 409 as well as 422. Fix (src/github.js only): both ref-move
// catch blocks (publishFilesBulk + commitDelete) treat 409 exactly
// like 422. withRetry's final-status list is UNCHANGED: a 409 on a
// blob/tree POST still fails fast (no retry).
// Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { publishFilesBulk, commitDelete } from '../github-manager/src/github.js';
import { loadUcState, saveUcState, UC_STATE_KEY } from '../github-manager/src/ucState.js';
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

// ---------- Mock for publishFilesBulk flows (409 variants) ----------
// Stateful mock: HEAD can move on the first PATCH; PATCH 409 behaviour
// is configurable; blob POSTs can be made to 409.
class MockPublish21 {
  constructor({ head = 'headsha-A', patch = 'ok', blob409 = false } = {}) {
    this.calls = [];
    this.head = head; // null = empty branch (ref 404)
    this.patch = patch; // 'ok' | 'failFirst409' | 'failAlways409'
    this.blob409 = blob409;
    this.patchAttempts = 0;
    this.commitParents = [];
    this.commitPosts = 0;
    this.treePosts = 0;
    this.blobPosts = 0;
    this.refsCreates = 0;
    this.refGets = 0;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.refGets += 1;
      if (this.head === null) return ok(404, { message: 'Not Found' });
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: 'basetree' } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r1', size: 100 }] });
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
      if (this.patch === 'failAlways409') return ok(409, { message: 'Conflict' });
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

// P1: first PATCH 409s with a moved HEAD → retry succeeds, 2nd commit
// on the NEW head, exactly 2 PATCHes, all files published. This is the
// exact live rapid-fox case.
{
  const mock = new MockPublish21({ patch: 'failFirst409' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P1 409-retry: publish succeeds after the retry', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''} results=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('P1 409-retry: PATCH attempted exactly twice', mock.patchAttempts === 2, `attempts=${mock.patchAttempts}`);
  check('P1 409-retry: second commit parented on the NEW head', JSON.stringify(mock.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
  check('P1 409-retry: first commit parented on the OLD head', JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitParents));
  check('P1 409-retry: HEAD was re-read fresh (6 ref GETs: start + pre-commit + retry + 3 publishVerify polls)', mock.refGets === 6, `refGets=${mock.refGets}`);
  check('P1 409-retry: still ONE ref move per attempt, no extra commits', mock.commitPosts === 2, `commitPosts=${mock.commitPosts}`);
}

// P2: PATCH 409 with HEAD unmoved → the 409 is real: exactly one
// PATCH, one commit, plain error naming the path, never no_write_access.
{
  const mock = new MockPublish21({ patch: 'failAlways409' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P2 409-no-move: publish throws', !!err, `err=${err?.message || ''}`);
  check('P2 409-no-move: status is 409', err?.status === 409, `status=${err?.status}`);
  check('P2 409-no-move: code is conflict, never no_write_access', err?.code === 'conflict', `code=${err?.code}`);
  check('P2 409-no-move: message names the ref path', String(err?.message || '').includes('/git/refs/heads/main'), err?.message || '');
  check('P2 409-no-move: PATCH attempted exactly once (no retry loop)', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('P2 409-no-move: only one commit created', mock.commitPosts === 1, `commits=${mock.commitPosts}`);
}

// P3: 409 on a blob POST still fails FAST (no retry): the blob is
// attempted exactly once, that file alone fails with a 409 line, the
// other (text) file still publishes, and the publish returns.
{
  const mock = new MockPublish21({ blob409: true });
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
  check('P3 blob-409: publish returns (does not throw)', !!results && !err, `err=${err?.message || ''}`);
  check('P3 blob-409: blob POST attempted exactly once (no retry loop)', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('P3 blob-409: binary file fails alone with a 409 line', bin && !bin.ok && String(bin.error || '').includes('409'), JSON.stringify(bin));
  check('P3 blob-409: text file still publishes', txt && txt.ok, JSON.stringify(txt));
  check('P3 blob-409: surviving file still gets ONE commit + ONE PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- Mock for commitDelete flows (409 variants) ----------
class MockDelete21 {
  constructor({ treePaths = ['Cargo.toml', 'README.md'], patch409First = false, patch409Always = false } = {}) {
    this.calls = [];
    this.treePaths = treePaths;
    this.patch409First = patch409First;
    this.patch409Always = patch409Always;
    this.head = 'headsha-A';
    this.patchAttempts = 0;
    this.commitParents = [];
    this.treePosts = 0;
  }
  treeJson() {
    return { tree: this.treePaths.map((p, i) => ({ path: p, mode: '100644', type: 'blob', sha: `c${i + 1}`, size: 100 })) };
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path, body: options.body || null });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: this.head } });
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: `basetree-${path.split('/').pop()}` } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') return ok(200, this.treeJson());
    if (method === 'POST' && path.endsWith('/git/trees')) { this.treePosts += 1; return ok(201, { sha: `treesha-${this.treePosts}` }); }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      const body = JSON.parse(options.body || '{}');
      this.commitParents.push(body.parents);
      return ok(201, { sha: `commitsha-${this.commitParents.length}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      if (this.patch409Always) return ok(409, { message: 'Conflict' });
      if (this.patch409First && this.patchAttempts === 1) {
        this.head = 'headsha-B'; // HEAD moved while the first commit was built
        return ok(409, { message: 'Conflict' });
      }
      // Round 25: a successful PATCH moves the ref to the new commit
      // (as real GitHub does) so commitDelete's verification reads it back.
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    return ok(404, { message: 'Not Found' });
  }
}

const delOpts = (paths) => ({
  mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
  paths, message: 'Delete Cargo.toml', demoTree: null,
});

// D1: PATCH 409 with a moved HEAD → re-read HEAD, recreate the commit
// on the new HEAD, retry the PATCH once, succeed.
{
  const mock = new MockDelete21({ patch409First: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete(delOpts(['Cargo.toml']));
  } catch (e) { err = e; }
  check('D1 409-retry: delete succeeds after the retry', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('D1 409-retry: PATCH attempted exactly twice', mock.patchAttempts === 2, `attempts=${mock.patchAttempts}`);
  check('D1 409-retry: second commit parented on the NEW head', JSON.stringify(mock.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
  check('D1 409-retry: first commit parented on the OLD head', JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitParents));
}

// D2: PATCH 409 with HEAD unmoved → the 409 is real: exactly one PATCH
// attempt, plain error naming the path, never no_write_access.
{
  const mock = new MockDelete21({ patch409Always: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await commitDelete(delOpts(['Cargo.toml']));
  } catch (e) { err = e; }
  check('D2 409-no-move: delete throws', !!err, `err=${err?.message || ''}`);
  check('D2 409-no-move: status is 409', err?.status === 409, `status=${err?.status}`);
  check('D2 409-no-move: code is conflict, never no_write_access', err?.code === 'conflict', `code=${err?.code}`);
  check('D2 409-no-move: message names the ref path', String(err?.message || '').includes('/git/refs/heads/main'), err?.message || '');
  check('D2 409-no-move: PATCH attempted exactly once (no retry loop)', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('D2 409-no-move: only one commit created', mock.commitParents.length === 1, `commits=${mock.commitParents.length}`);
}

// ---------- Source-level guards: the fix is exactly the two catch blocks ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 fix: both ref-move catches treat 409 like 422', (src.match(/e\?\.status !== 422 && e\?\.status !== 409/g) || []).length === 2, `occurrences=${(src.match(/e\?\.status !== 422 && e\?\.status !== 409/g) || []).length}`);
  check('S1 fix: the only 422-only catch left is the safe-seed one (Contents PUT 422 already-exists, not a ref move)', (src.match(/if \(e\?\.status !== 422\) throw e;/g) || []).length === 1 && /safe seed[\s\S]{0,900}if \(e\?\.status !== 422\) throw e;/.test(src));
  check('S2 retry: 409 is still FINAL in withRetry (comment)', /Auth\/access\/conflict\s*\n\/\/ \(401\/403\/404\/409\/422\) are FINAL/.test(src));
  check('S2 retry: isTransientError is still 429 + 5xx only', /return s === 429 \|\| \(typeof s === 'number' && s >= 500\);/.test(src));
  check('S3 ghFetch: 409 still maps to plain conflict with path', src.includes("if (res.status === 409) throw fail(409, 'conflict'"));
}

// ---------- A: activity auto-clear on update (Fix 2) — Node ----------
// The Upload Centre activity (jobs) is version-gated: a state saved by
// an older build opens with an EMPTY jobs list. The draft text survives,
// and the staged queue (IndexedDB) is untouched by this gate.
const fakeStorage = (initial = {}) => {
  const store = { ...initial };
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    _store: store,
  };
};
const oldJob = { title: 'Add files via upload', status: 'done', lines: [{ name: 'old.txt', ok: true }] };

{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  // A1: stored jobs from an OLDER version → activity renders empty.
  const st = fakeStorage({ [UC_STATE_KEY]: JSON.stringify({ v: '20', summary: 'my draft', desc: 'notes', jobs: [oldJob] }) });
  const loaded = loadUcState(st);
  check('A1 old-version: jobs are cleared on load', loaded.jobs.length === 0, JSON.stringify(loaded.jobs));
  check('A1 old-version: draft summary survives the version change', loaded.summary === 'my draft', loaded.summary);
  check('A1 old-version: draft description survives the version change', loaded.desc === 'notes', loaded.desc);
  // A2: stored jobs from the CURRENT version → kept and shown.
  const st2 = fakeStorage({ [UC_STATE_KEY]: JSON.stringify({ v: APP_VERSION, summary: 's', desc: '', jobs: [oldJob] }) });
  const loaded2 = loadUcState(st2);
  check('A2 current-version: jobs are kept', loaded2.jobs.length === 1 && loaded2.jobs[0].title === 'Add files via upload', JSON.stringify(loaded2.jobs));
  check('A2 current-version: draft kept', loaded2.summary === 's', loaded2.summary);
  // A3: a state saved BEFORE versioning (no `v` field) → jobs cleared,
  // draft kept (every pre-round-21 install has this shape).
  const st3 = fakeStorage({ [UC_STATE_KEY]: JSON.stringify({ summary: 'old draft', desc: '', jobs: [oldJob, oldJob] }) });
  const loaded3 = loadUcState(st3);
  check('A3 unversioned: jobs are cleared on load', loaded3.jobs.length === 0, JSON.stringify(loaded3.jobs));
  check('A3 unversioned: draft summary survives', loaded3.summary === 'old draft', loaded3.summary);
  // A4: saving stamps the CURRENT version and keeps jobs + draft.
  const st4 = fakeStorage();
  saveUcState({ summary: 's2', desc: 'd2', jobs: [oldJob] }, st4);
  const saved = JSON.parse(st4._store[UC_STATE_KEY]);
  check('A4 save: stamps the current version', saved.v === APP_VERSION, `v=${saved.v}`);
  check('A4 save: jobs + draft are stored', saved.jobs.length === 1 && saved.summary === 's2' && saved.desc === 'd2', JSON.stringify(saved));
  // A5: a corrupt/empty state loads clean, never throws.
  const st5 = fakeStorage({ [UC_STATE_KEY]: '{not json' });
  const loaded5 = loadUcState(st5);
  check('A5 corrupt: loads as empty state', loaded5.jobs.length === 0 && loaded5.summary === '' && loaded5.desc === '', JSON.stringify(loaded5));
  const loaded6 = loadUcState(fakeStorage());
  check('A5 empty: loads as empty state', loaded6.jobs.length === 0 && loaded6.summary === '' && loaded6.desc === '', JSON.stringify(loaded6));
}

// ---------- i18n parity (no new strings in round 21) ----------
{
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST21: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
