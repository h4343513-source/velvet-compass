// Round 18 Node tests — run: node test18.mjs
// Regression for the all-day 404: GitHub's "Update a reference" route is
// the PLURAL /git/refs/heads/..., while GET uses the singular
// /git/ref/heads/... The app PATCHed the singular path, GitHub answered
// 404, and ghFetch mislabelled it "token cannot write". These tests use
// a STRICT mock (like real GitHub): singular PATCH -> 404, plural -> 200.
// Mocked GitHub only: no network, no token, no Heroku.
import {
  commitDelete, publishFilesBulk, ghFetch,
} from '../github-manager/src/github.js';
import { STR } from '../github-manager/src/i18n.js';

const REPO = 'tester/test-azr-upload';
let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}
const mkText = (target, text) => ({ name: target.split('/').pop(), target, text, base64: null, binary: false, size: text.length, status: 'new' });

// Strict mock: behaves like real GitHub about the ref paths.
class MockGitHub18 {
  constructor() {
    this.calls = [];
    this.refMovesPlural = 0;
    this.refMovesSingular = 0;
    // Round 25: the ref is stateful — a successful PATCH moves it to
    // the new commit, so commitDelete's post-PATCH verification reads
    // the moved ref back (as real GitHub does).
    this.head = 'headsha';
  }
  ok(status, json) { return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } }); }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return this.ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return this.ok(200, { object: { sha: this.head } });
    if (method === 'GET' && path.endsWith('/git/commits/headsha')) return this.ok(200, { tree: { sha: 'basetree' } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      // Round 19: the tree holds a second file on purpose — with only
      // Cargo.toml, deleting it would take the empty-tree Contents
      // fallback and never reach the PATCH this test is about.
      return this.ok(200, { tree: [{ path: 'Cargo.toml', mode: '100644', type: 'blob', sha: 'c1', size: 528 }, { path: 'README.md', mode: '100644', type: 'blob', sha: 'd1', size: 100 }] });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) return this.ok(201, { sha: 'blobsha-1' });
    if (method === 'POST' && path.endsWith('/git/trees')) return this.ok(201, { sha: 'treesha-1' });
    if (method === 'POST' && path.endsWith('/git/commits')) return this.ok(201, { sha: 'commitsha-1' });
    // Plural PATCH is the only valid ref-move route; singular PATCH 404s.
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) { this.refMovesPlural += 1; const body = JSON.parse(options.body || '{}'); this.head = body.sha || this.head; return this.ok(200, { object: { sha: this.head } }); }
    if (method === 'PATCH' && path.includes('/git/ref/heads/')) { this.refMovesSingular += 1; return this.ok(404, { message: 'Not Found' }); }
    if (method === 'POST' && path.endsWith('/git/refs')) return this.ok(201, {});
    return this.ok(404, { message: 'Not Found' });
  }
}

// E1: commitDelete of one file succeeds end-to-end against the strict mock.
{
  const mock = new MockGitHub18();
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths: ['Cargo.toml'], message: 'Delete Cargo.toml', demoTree: null });
  } catch (e) { err = e; }
  check('E1 delete: commitDelete succeeds', sha === 'commitsha-1' && !err, `sha=${sha} err=${err?.message || ''}`);
  check('E1 delete: exactly 1 ref move, to the PLURAL path', mock.refMovesPlural === 1, `plural=${mock.refMovesPlural}`);
  check('E1 delete: zero PATCH attempts to the singular path', mock.refMovesSingular === 0, `singular=${mock.refMovesSingular}`);
  const patches = mock.calls.filter((c) => c.method === 'PATCH');
  check('E1 delete: the only PATCH went to /git/refs/heads/main', patches.length === 1 && patches[0].path === `/repos/${REPO}/git/refs/heads/main`, JSON.stringify(patches));
}

// E2: publishFilesBulk (small text publish) moves the ref via the plural path.
{
  const mock = new MockGitHub18();
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk({
      mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
      message: 'test upload', files: [mkText('a.txt', 'hello')], demoTree: null, t: STR.en,
      retryDelayMs: 5,
    });
  } catch (e) { err = e; }
  check('E2 publish: file publishes ok', !err && results?.every((r) => r.ok), `err=${err?.message || ''} results=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('E2 publish: exactly 1 ref move, to the PLURAL path', mock.refMovesPlural === 1, `plural=${mock.refMovesPlural}`);
  check('E2 publish: zero PATCH attempts to the singular path', mock.refMovesSingular === 0, `singular=${mock.refMovesSingular}`);
}

// E3-E6: ghFetch 404 mapping — the token is blamed only on real write routes.
async function ghFetch404(method, path) {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  let err = null;
  try { await ghFetch('test-token', path, { method }); } catch (e) { err = e; }
  return err;
}
{
  const err = await ghFetch404('PATCH', `/repos/${REPO}/git/ref/heads/main`);
  check('E3 route-404: PATCH singular /git/ref/... is NOT no_write_access', err?.code !== 'no_write_access', `code=${err?.code}`);
  check('E3 route-404: code is not_found and the message names the path', err?.code === 'not_found' && String(err?.message || '').includes('/git/ref/heads/main'), `code=${err?.code} msg=${err?.message || ''}`);
}
{
  const err = await ghFetch404('POST', `/repos/${REPO}/git/trees`);
  check('E4 real-route 404: POST /git/trees is still no_write_access', err?.code === 'no_write_access', `code=${err?.code}`);
}
{
  const err = await ghFetch404('PATCH', `/repos/${REPO}/git/refs/heads/main`);
  check('E5 real-route 404: PATCH plural /git/refs/... is still no_write_access', err?.code === 'no_write_access', `code=${err?.code}`);
}
{
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  let err = null;
  try { await ghFetch('test-token', `/repos/${REPO}/contents/nope.txt`); } catch (e) { err = e; }
  check('E6 GET 404: still not_found (unchanged)', err?.code === 'not_found', `code=${err?.code}`);
}

// E7: i18n parity unchanged (round 19 added 5 binary-viewer keys).
{
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('E7 i18n: 536 keys EN+AR, identical sets', en.length === 536 && ar.length === 536 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST18: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
