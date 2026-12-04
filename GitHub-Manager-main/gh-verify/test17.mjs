// Round 17 Node tests — copy to gh-verify/ and run: node test17.mjs
// Mocked GitHub only: no network, no token, no Heroku.
// Prerequisite: `npm install` inside github-manager/ (jszip must resolve
// from src/github.js). That install + the build need the user's go-ahead
// (execution-risk check on the project's package.json postinstall hook).
import {
  publishFilesBulk, splitTreeBatches, MAX_SINGLE_FILE_BYTES,
  isTransientError, withRetry,
} from '../github-manager/src/github.js';
import { STR } from '../github-manager/src/i18n.js';

const REPO = 'tester/test-azr-upload';
let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}
const b64 = (s) => Buffer.from(s).toString('base64');
// Binary fixtures MUST be invalid UTF-8: the app classifies by strict
// UTF-8 (round 15, never by extension/flag), so plain-ASCII "binary"
// content would be inlined as text and never exercise the blob path.
const b64bin = (s) => Buffer.concat([Buffer.from(s), Buffer.from([0xff, 0xfe, 0xfd])]).toString('base64');
const mkText = (target, text) => ({ name: target.split('/').pop(), target, text, base64: null, binary: false, size: text.length, status: 'new' });
const mkBin = (target, base64) => ({ name: target.split('/').pop(), target, text: null, base64, binary: true, size: Buffer.from(base64, 'base64').length, status: 'new' });

// Mocked api.github.com. `opts` scripts failures:
//   preflight401 — GET /repos returns 401 (token_expired, fail fast)
//   blobFail — { base64content: failuresLeft } (TypeError or 429)
//   blobFailMode — 'type' (throw TypeError, "Failed to fetch") or '429'
//   blobFailAll — every blob POST throws TypeError
//   treeFailFirst / treeFailMode — leading tree POSTs fail ('type' | '500')
//   treeFailIfBodyContains — any tree POST whose body contains this string throws
//   commitFailFirst — leading commit POSTs fail with 502
class MockGitHub {
  constructor(opts = {}) {
    this.opts = opts;
    this.calls = [];
    this.blobPosts = 0;
    this.blobByContent = new Map(); // base64 content -> attempts
    this.treePosts = 0;
    this.commitPosts = 0;
    this.refMoves = 0;
  }
  ok(status, json) { return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } }); }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    const body = options.body ? JSON.parse(options.body) : null;
    if (this.opts.preflight401 && method === 'GET' && path === `/repos/${REPO}`) return this.ok(401, { message: 'Bad credentials' });
    if (method === 'GET' && path === `/repos/${REPO}`) return this.ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return this.ok(200, { object: { sha: 'headsha' } });
    if (method === 'GET' && path.endsWith('/git/commits/headsha')) return this.ok(200, { tree: { sha: 'basetree' } });
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') return this.ok(200, { tree: [] });
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      this.blobPosts += 1;
      const content = body.content;
      const n = (this.blobByContent.get(content) || 0) + 1;
      this.blobByContent.set(content, n);
      const failLeft = this.opts.blobFail?.[content];
      if (typeof failLeft === 'number' && n <= failLeft) {
        if (this.opts.blobFailMode === '429') return this.ok(429, { message: 'rate limited' });
        throw new TypeError('Failed to fetch');
      }
      if (this.opts.blobFailAll) throw new TypeError('Failed to fetch');
      return this.ok(201, { sha: `blobsha-${this.blobPosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      if (this.opts.treeFailIfBodyContains && JSON.stringify(body).includes(this.opts.treeFailIfBodyContains)) throw new TypeError('Failed to fetch');
      if (this.opts.treeFailFirst && this.treePosts <= this.opts.treeFailFirst) {
        if (this.opts.treeFailMode === '500') return this.ok(500, { message: 'server error' });
        throw new TypeError('Failed to fetch');
      }
      return this.ok(201, { sha: `treesha-${this.treePosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.commitPosts += 1;
      if (this.opts.commitFailFirst && this.commitPosts <= this.opts.commitFailFirst) return this.ok(502, { message: 'bad gateway' });
      return this.ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    // Round 18: the PATCH target must be the PLURAL /git/refs/... path
    // (GitHub's "Update a reference" route). The singular /git/ref/...
    // path is GET-only — GitHub answers PATCH to it with 404, which
    // used to be misreported as "token cannot write". The mock is
    // strict like real GitHub: singular PATCH -> 404, plural -> 200.
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) { this.refMoves += 1; return this.ok(200, { object: { sha: 'commitsha' } }); }
    if (method === 'PATCH' && path.includes('/git/ref/heads/')) { this.singularRefPatches = (this.singularRefPatches || 0) + 1; return this.ok(404, { message: 'Not Found' }); }
    if (method === 'POST' && path.endsWith('/git/refs')) { this.refMoves += 1; return this.ok(201, {}); }
    return this.ok(404, { message: 'Not Found' });
  }
}

async function publish(mock, files, extra = {}) {
  globalThis.fetch = mock.fetch.bind(mock);
  const progress = [];
  const results = await publishFilesBulk({
    mode: 'real', token: 'test-token', repo: REPO, branch: 'main',
    message: 'test upload', files, demoTree: null, t: STR.en,
    retryDelayMs: 5, onProgress: (d, tot) => progress.push([d, tot]), ...extra,
  });
  return { results, progress };
}

// 1. Blob POST fails twice with a network error, then succeeds.
{
  const bin = mkBin('img.bin', b64bin('B'.repeat(100)));
  const txt = mkText('a.txt', 'hello');
  const mock = new MockGitHub({ blobFail: { [bin.base64]: 2 } });
  const { results, progress } = await publish(mock, [bin, txt]);
  check('T1 retry: blob fails twice then succeeds, all files ok', results.every((r) => r.ok), JSON.stringify(results.map((r) => r.ok)));
  check('T1 retry: blob POSTed 3 times for the retried file', mock.blobByContent.get(bin.base64) === 3, `attempts=${mock.blobByContent.get(bin.base64)}`);
  check('T1 retry: exactly 1 commit + 1 ref move', mock.commitPosts === 1 && mock.refMoves === 1, `commits=${mock.commitPosts} refs=${mock.refMoves}`);
  check('T1 retry: progress reached 100%', progress.length > 0 && progress[progress.length - 1][0] === 2 && progress[progress.length - 1][1] === 2, JSON.stringify(progress.at(-1)));
}

// 2. Tree POST fails once with 500, retried, one commit + one ref.
{
  const mock = new MockGitHub({ treeFailFirst: 1, treeFailMode: '500' });
  const { results } = await publish(mock, [mkText('a.txt', 'hello'), mkText('b.txt', 'world')]);
  check('T2 tree 500 retried: all ok', results.every((r) => r.ok));
  check('T2 tree 500 retried: tree POSTed twice', mock.treePosts === 2, `treePosts=${mock.treePosts}`);
  check('T2 tree 500 retried: 1 commit + 1 ref', mock.commitPosts === 1 && mock.refMoves === 1);
}

// 3. One oversized binary fails alone; the rest publish.
// Round 26: the cap is 35 MiB now (was 100 MiB in round 24 — the
// docs number was wrong; probes proved the API rejects ~40+ MB) —
// so the oversized fixture is 36 MB (just over the cap).
{
  const big = mkBin('big.bin', Buffer.alloc(36 * 1024 * 1024).toString('base64'));
  const mock = new MockGitHub();
  const { results } = await publish(mock, [mkText('a.txt', 'hello'), mkText('b.txt', 'world'), big]);
  const failed = results.filter((r) => !r.ok);
  check('T3 oversized: cap is 35 MiB', MAX_SINGLE_FILE_BYTES === 35 * 1024 * 1024);
  check('T3 oversized: exactly the big file fails', failed.length === 1 && failed[0].target === 'big.bin', JSON.stringify(failed.map((f) => f.target)));
  check('T3 oversized: error names the file and its size', failed[0]?.error?.includes('big.bin') && failed[0]?.error?.includes('36.0 MB'), failed[0]?.error || '');
  check('T3 oversized: the rest publish in 1 commit + 1 ref', results.filter((r) => r.ok).length === 2 && mock.commitPosts === 1 && mock.refMoves === 1, `commits=${mock.commitPosts}`);
  check('T3 oversized: no blob POST for the big file', mock.blobPosts === 0, `blobPosts=${mock.blobPosts}`);
}

// 4. 401 fail-fast: 0 blobs.
{
  const mock = new MockGitHub({ preflight401: true });
  let err = null;
  try { await publish(mock, [mkText('a.txt', 'hello')]); } catch (e) { err = e; }
  check('T4 401 fail-fast: throws token_expired', err?.code === 'token_expired', `code=${err?.code}`);
  check('T4 401 fail-fast: 0 blob POSTs, 0 tree POSTs', mock.blobPosts === 0 && mock.treePosts === 0, `blobs=${mock.blobPosts} trees=${mock.treePosts}`);
}

// 5. Blob fails all 3 attempts: file excluded, rest publish, line names the request.
{
  const bin = mkBin('bad.bin', b64bin('C'.repeat(100)));
  const mock = new MockGitHub({ blobFailAll: true });
  const { results } = await publish(mock, [bin, mkText('a.txt', 'hello')]);
  const failed = results.filter((r) => !r.ok);
  check('T5 blob exhausted: only the failed file is failed', failed.length === 1 && failed[0].target === 'bad.bin');
  check('T5 blob exhausted: line names POST /git/blobs + size + attempts', failed[0]?.error?.includes('POST') && failed[0]?.error?.includes('/git/blobs') && failed[0]?.error?.includes('3'), failed[0]?.error || '');
  check('T5 blob exhausted: other file publishes, 1 commit + 1 ref', results.filter((r) => r.ok).length === 1 && mock.commitPosts === 1 && mock.refMoves === 1);
  check('T5 blob exhausted: blob retried exactly 3 times', mock.blobByContent.get(bin.base64) === 3, `attempts=${mock.blobByContent.get(bin.base64)}`);
}

// 6. One tree batch fails after retries: its files fail, the other batch publishes.
{
  const files = Array.from({ length: 60 }, (_, i) => mkText(`file-${String(i).padStart(2, '0')}.txt`, 'x'.repeat(100 * 1024)));
  const batches = splitTreeBatches(files.map((f) => ({ path: f.target, mode: '100644', type: 'blob', content: f.text })));
  const mock = new MockGitHub({ treeFailIfBodyContains: 'file-59.txt' });
  const { results } = await publish(mock, files);
  const failed = results.filter((r) => !r.ok);
  check('T6 batch isolation: 60 x 100KB files split into 2 batches', batches.length === 2, `batches=${batches.length}`);
  check('T6 batch isolation: only the failed batch files are failed', failed.length > 0 && failed.length < 60 && failed.every((f) => f.error?.includes('/git/trees')), `failed=${failed.length}`);
  check('T6 batch isolation: the good batch still commits once', mock.commitPosts === 1 && mock.refMoves === 1, `commits=${mock.commitPosts}`);
}

// 7. No re-upload of succeeded blobs.
{
  const a = mkBin('a.bin', b64bin('A'.repeat(100)));
  const b = mkBin('b.bin', b64bin('B'.repeat(100)));
  const mock = new MockGitHub({ blobFail: { [b.base64]: 2 } });
  const { results } = await publish(mock, [a, b]);
  check('T7 resume: succeeded blob POSTed once', mock.blobByContent.get(a.base64) === 1, `a=${mock.blobByContent.get(a.base64)}`);
  check('T7 resume: retried blob POSTed 3 times, all ok', mock.blobByContent.get(b.base64) === 3 && results.every((r) => r.ok), `b=${mock.blobByContent.get(b.base64)}`);
}

// 8. 429 on a blob POST is retried.
{
  const bin = mkBin('r.bin', b64bin('R'.repeat(100)));
  const mock = new MockGitHub({ blobFail: { [bin.base64]: 1 }, blobFailMode: '429' });
  const { results } = await publish(mock, [bin]);
  check('T8 429 retried: file ok after 2 attempts', results[0]?.ok && mock.blobByContent.get(bin.base64) === 2, `attempts=${mock.blobByContent.get(bin.base64)}`);
}

// 9. Commit POST fails once with 502, retried, still 1 ref move.
{
  const mock = new MockGitHub({ commitFailFirst: 1 });
  const { results } = await publish(mock, [mkText('a.txt', 'hello')]);
  check('T9 commit 502 retried: ok', results[0]?.ok);
  check('T9 commit 502 retried: 2 commit POSTs, 1 ref move', mock.commitPosts === 2 && mock.refMoves === 1, `commits=${mock.commitPosts} refs=${mock.refMoves}`);
}

// 10. i18n parity: EN and AR have identical key sets, new keys present.
{
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('T10 i18n: EN/AR key sets identical', missing.length === 0 && extra.length === 0, `missing in AR: ${missing.join(',')} | extra in AR: ${extra.join(',')}`);
  for (const k of ['tokenInUse', 'tokenSaveFailed', 'networkFailed', 'fileTooLarge', 'publishPartial']) {
    check(`T10 i18n: key ${k} exists in EN + AR`, typeof STR.en[k] === 'string' && typeof STR.ar[k] === 'string');
  }
}

// 11. Helpers: transient classification + withRetry behaviour.
{
  check('T11 transient: TypeError is transient', isTransientError(new TypeError('Failed to fetch')));
  check('T11 transient: 429/500/502 are transient', isTransientError({ status: 429 }) && isTransientError({ status: 500 }) && isTransientError({ status: 502 }));
  check('T11 transient: 401/404/409 are final', !isTransientError({ status: 401 }) && !isTransientError({ status: 404 }) && !isTransientError({ status: 409 }));
  // Round 35.3: a BARE 403 (no Retry-After, Remaining > 0) is
  // transient ONCE (attempt 1) — GitHub's secondary limit can
  // present exactly this way — then final from attempt 2.
  check('T11 transient (round 35.3): a bare 403 is transient once, then final', isTransientError({ status: 403 }) === true && isTransientError({ status: 403 }, 2) === false);
  let calls = 0;
  try { await withRetry(async () => { calls += 1; throw Object.assign(new Error('nope'), { status: 401 }); }, { baseDelayMs: 1 }); } catch { /* expected */ }
  check('T11 withRetry: 401 tried exactly once', calls === 1, `calls=${calls}`);
  calls = 0;
  let thrown = null;
  try { await withRetry(async () => { calls += 1; throw new TypeError('Failed to fetch'); }, { attempts: 3, baseDelayMs: 1, request: 'POST /x, 1 KB' }); } catch (e) { thrown = e; }
  check('T11 withRetry: transient tried 3 times, error carries attempts + request', calls === 3 && thrown?.attempts === 3 && thrown?.request === 'POST /x, 1 KB' && thrown?.code === 'network_error', `calls=${calls} attempts=${thrown?.attempts} code=${thrown?.code}`);
}

console.log(`\nTEST17: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
