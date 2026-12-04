// Round 26 Node tests — run: node --max-old-space-size=3072 test26.mjs
// (the 30–35 MB fixtures need the extra heap; details never print file
// contents, only ok flags and short error strings).
// LIVE EVIDENCE 2026-12-02 ~14:26 CET (her phone screenshot
// 43663_0_1n7b.png + direct API probes, throwaway repos, deleted after):
//   Azr-0.1.10.zip (30 MB) uploaded FINE (Done), while
//   RippleFiles-FileManager-main.zip (43.7 MB) failed with HTTP 422 on
//   POST /repos/h4343513-source/crimson-atlas/git/blobs.
//   Direct probes: 30 MB blob POST -> 201; 44 MB blob POST -> 422
//   "Sorry, your input was too large to process..."; 44 MB Contents
//   PUT -> 422 "Sorry, the file is too large to be processed...".
// ROUND-26 PROBES (this round, throwaway repos, deleted after):
//   blob POST: 35 MB -> 201, 40 MB -> 201, 42 MB -> 422.
//   Contents PUT: 35 MB -> 201, 38 MB -> 201, 40 MB -> 422.
//   The binding limit is the Contents path (the seed), which fails at
//   40 MB — so the cap is 35 MiB: proven on BOTH paths, with 5 MB
//   margin below the Contents failure point. Round 24's 100 MiB cap was
//   wrong: it copied the Git Data blob docs, but the API rejects ~40+
//   MB inputs. The 43.7 MB ZIP can NEVER go through the app — git push
//   from a computer only. The two libmega.so files (28.7/29.7 MB) are
//   under the proven-safe size.
// Fix: (1) MAX_SINGLE_FILE_BYTES 100 MiB -> 35 MiB (both paths respect
// it — the seed check runs before the seed PUT, so an over-cap file in
// the seed position fails alone with zero writes). (2) An over-cap file
// fails ALONE with an HONEST message (GitHub's API limit + the git-push
// remedy, EN+AR Fusha — fileTooLarge updated in place, no new keys).
// (3) ghFetch surfaces GitHub's REAL error message: a 422 (or any
// error with a message body) now shows GitHub's message instead of the
// generic "Something went wrong: HTTP 422 (path)" — the generic text
// hid the real cause twice (the 43.7 MB blob 422 and the empty-tree
// 422 "Invalid tree info"). Typed 401/403/404/409 messages are
// untouched. Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { MAX_SINGLE_FILE_BYTES, publishFilesBulk, ghFetch } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { projectDir } from './paths.mjs';

const REPO = 'tester/test-publish-409';
const PROJ = projectDir();
let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}
const ok = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });

// ---------- Mock GitHub with repo state + injectable failures ----------
class MockPublish26 {
  constructor({ ref = 'ok', preflight401 = false, blobFail422 = null, blobFail422NoMsg = false, treeFail422 = null } = {}) {
    this.calls = [];
    this.empty = ref !== 'ok';
    this.head = 'headsha-A';
    this.seedTree = 'seedtree';
    this.preflight401 = preflight401;
    this.blobFail422 = blobFail422; // { message } -> blob POST 422s with it
    this.blobFail422NoMsg = blobFail422NoMsg; // blob POST 422s with {} body
    this.treeFail422 = treeFail422; // { message } -> tree POST 422s with it
    this.contentsPuts = [];
    this.blobPosts = 0;
    this.blobBodies = [];
    this.treePosts = 0;
    this.treeBodies = [];
    this.commitPosts = 0;
    this.patchAttempts = 0;
    this.refsCreates = 0;
  }
  writes() {
    return this.calls.filter((c) => c.method !== 'GET').length;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) {
      if (this.preflight401) return ok(401, { message: 'Bad credentials' });
      return ok(200, { full_name: REPO, default_branch: 'main' });
    }
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      if (this.empty) return ok(409, { message: 'Git Repository is empty.' });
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
      this.contentsPuts.push({ path: target, message: body.message, contentB64: body.content, hasBranch: 'branch' in body });
      this.empty = false;
      this.head = 'seedsha';
      return ok(201, { content: { sha: 'seedblob', path: target }, commit: { sha: 'seedsha', message: body.message } });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      const body = JSON.parse(options.body || '{}');
      this.blobPosts += 1;
      this.blobBodies.push(Buffer.from(body.content || '', 'base64').length);
      if (this.blobFail422NoMsg) return ok(422, {});
      if (this.blobFail422) return ok(422, { message: this.blobFail422.message, status: '422' });
      return ok(201, { sha: `blob-${this.blobPosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      const body = JSON.parse(options.body || '{}');
      this.treeBodies.push(body);
      if (this.treeFail422) return ok(422, { message: this.treeFail422.message, status: '422' });
      return ok(201, { sha: `treesha-${this.treePosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.commitPosts += 1;
      return ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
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
const bin = (target, base64) => ({ target, base64, status: 'new' });

// Fixtures: 0xff bytes are invalid UTF-8, so the app treats them as
// binary and blob-POSTs them. CAP = 35 MiB exactly.
const CAP = 35 * 1024 * 1024; // 36,700,160 bytes
const BIG_30MB = 30 * 1024 * 1024;
const big30Buf = Buffer.alloc(BIG_30MB, 0xff);
const big30B64 = big30Buf.toString('base64');
const atCapBuf = Buffer.alloc(CAP, 0xff);
const atCapB64 = atCapBuf.toString('base64');
const overBuf = Buffer.alloc(CAP + 1, 0xff);
const overB64 = overBuf.toString('base64');

// ---------- (a) Cap boundary: exactly at cap publishes, 1 byte over fails ----------
{
  const mock = new MockPublish26({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('proj/README.md', 'readme\n'),
    bin('proj/big-at-cap.bin', atCapB64),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('A1 at-cap: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''} ok=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('A1 at-cap: exactly 1 blob POST carrying the full 35 MiB', mock.blobPosts === 1 && mock.blobBodies[0] === CAP, `blobPosts=${mock.blobPosts} blobBytes=${mock.blobBodies[0]}`);
  check('A1 at-cap: 1 commit + 1 PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}
{
  const mock = new MockPublish26({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('proj/README.md', 'readme\n'),
    bin('proj/big-over.bin', overB64),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const over = results?.find((r) => r.target.endsWith('big-over.bin'));
  const small = results?.find((r) => r.target.endsWith('README.md'));
  check('A2 over-cap-by-1: publish does not throw (per-file failure)', !!results && !err, `err=${err?.message || ''}`);
  check('A2 over-cap-by-1: small file still publishes', small?.ok === true, `small.ok=${small?.ok}`);
  check('A2 over-cap-by-1: over-cap file fails ALONE', over?.ok === false, `over.ok=${over?.ok}`);
  check('A2 over-cap-by-1: error names the file', over?.error?.includes('big-over.bin'), over?.error || '');
  check('A2 over-cap-by-1: error names its size (35.0 MB)', over?.error?.includes('35.0 MB'), over?.error || '');
  check('A2 over-cap-by-1: error says the cap is 35 MB', over?.error?.includes('35 MB') && !over?.error?.includes('100 MB'), over?.error || '');
  check('A2 over-cap-by-1: error names the git-push remedy', over?.error?.toLowerCase().includes('git'), over?.error || '');
  check('A2 over-cap-by-1: over-cap file is NEVER blob-POSTed', mock.blobPosts === 0, `blobPosts=${mock.blobPosts}`);
  check('A2 over-cap-by-1: rest still publish in 1 commit + 1 PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- (a3) A 30 MB binary (the libmega.so case) still publishes ----------
{
  const mock = new MockPublish26({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('RippleFiles-FileManager-main/README.md', 'readme\n'),
    bin('RippleFiles-FileManager-main/android/app/src/main/jniLibs/x86_64/libmega.so', big30B64),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('A3 30MB binary: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('A3 30MB binary: exactly 1 blob POST with the full 30 MB', mock.blobPosts === 1 && mock.blobBodies[0] === BIG_30MB, `blobPosts=${mock.blobPosts} blobBytes=${mock.blobBodies[0]}`);
  check('A3 30MB binary: 1 commit + 1 PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- (b) Over-cap file in the seed position (empty repo) ----------
{
  const mock = new MockPublish26({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [bin('proj/big-over.bin', overB64)];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const over = results?.[0];
  check('B1 seed-only-over-cap: publish does not throw', !!results && !err, `err=${err?.message || ''}`);
  check('B1 seed-only-over-cap: the file fails ALONE with the honest message', over?.ok === false && over?.error?.includes('35 MB') && over?.error?.toLowerCase().includes('git'), over?.error || '');
  check('B1 seed-only-over-cap: ZERO writes (no PUT, blob, tree, commit, ref)', mock.writes() === 0, `writes=${mock.writes()} calls=${JSON.stringify(mock.calls.map((c) => c.method + ' ' + c.path))}`);
}
{
  const mock = new MockPublish26({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    bin('proj/big-over.bin', overB64),
    txt('proj/README.md', 'readme\n'),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const over = results?.find((r) => r.target.endsWith('big-over.bin'));
  check('B2 seed-skip-over-cap: publish succeeds for the rest', !!results && !err && results.find((r) => r.target.endsWith('README.md'))?.ok === true, `err=${err?.message || ''}`);
  check('B2 seed-skip-over-cap: seed is the SMALL file, not the over-cap one', mock.contentsPuts.length === 1 && mock.contentsPuts[0].path.endsWith('README.md'), JSON.stringify(mock.contentsPuts.map((p) => p.path)));
  check('B2 seed-skip-over-cap: over-cap file fails ALONE', over?.ok === false && over?.error?.includes('35 MB'), over?.error || '');
  check('B2 seed-skip-over-cap: over-cap file is NEVER uploaded', mock.blobPosts === 0 && !mock.contentsPuts.some((p) => p.path.endsWith('big-over.bin')), `blobPosts=${mock.blobPosts}`);
}

// ---------- (c) GitHub's real 422 message is surfaced ----------
{
  const mock = new MockPublish26({ ref: 'ok', blobFail422: { message: 'Sorry, your input was too large to process. Consider creating the blob in a local clone of the repository and then pushing it to GitHub.' } });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('proj/README.md', 'readme\n'),
    bin('proj/big.bin', big30B64),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const big = results?.find((r) => r.target.endsWith('big.bin'));
  check('C1 blob-422: publish does not throw (per-file failure)', !!results && !err, `err=${err?.message || ''}`);
  check('C1 blob-422: failed line shows GitHub\'s message', big?.error?.includes('too large to process'), big?.error || '');
  check('C1 blob-422: generic "Something went wrong: HTTP 422" is gone', !(big?.error || '').includes('Something went wrong: HTTP 422'), big?.error || '');
  check('C1 blob-422: the failing path is still in the detail', big?.error?.includes('/git/blobs'), big?.error || '');
  check('C1 blob-422: blob POST attempted exactly once (422 is final, no retry)', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('C1 blob-422: the small file still publishes', results?.find((r) => r.target.endsWith('README.md'))?.ok === true, `readme.ok=${results?.find((r) => r.target.endsWith('README.md'))?.ok}`);
}
{
  const mock = new MockPublish26({ ref: 'ok', blobFail422NoMsg: true });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [bin('proj/big.bin', big30B64)];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const big = results?.[0];
  check('C2 blob-422-no-body: generic text is preserved when GitHub sends no message', big?.error?.includes('Something went wrong: HTTP 422'), big?.error || '');
}
{
  const mock = new MockPublish26({ ref: 'ok', treeFail422: { message: 'Invalid tree info' } });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('proj/README.md', 'readme\n')];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const small = results?.[0];
  check('C3 tree-422: failed line shows GitHub\'s "Invalid tree info"', small?.error?.includes('Invalid tree info'), small?.error || '');
  check('C3 tree-422: generic text is gone here too', !(small?.error || '').includes('Something went wrong: HTTP 422'), small?.error || '');
}
{
  // Typed 401 behaviour is untouched: GitHub's "Bad credentials" must
  // NOT replace the plain token_expired message.
  const mock = new MockPublish26({ ref: 'ok', preflight401: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await publishFilesBulk(pubOpts(mock, [txt('proj/a.txt', 'hello')])); } catch (e) { err = e; }
  check('C4 401: still typed token_expired, not GitHub\'s "Bad credentials"', err?.code === 'token_expired' && !(err?.message || '').includes('Bad credentials'), `code=${err?.code} msg=${err?.message || ''}`);
}

// Release the big fixtures before the cheap source guards run.
big30Buf.fill(0); atCapBuf.fill(0); overBuf.fill(0);

// ---------- (d) Cap value + source guards ----------
{
  check('D1 cap: MAX_SINGLE_FILE_BYTES is exactly 35 MiB', MAX_SINGLE_FILE_BYTES === 35 * 1024 * 1024, `cap=${MAX_SINGLE_FILE_BYTES}`);
  check('D1 cap: 30 MB < cap, 35 MiB allowed, 35 MiB + 1 over (strict >)', BIG_30MB < MAX_SINGLE_FILE_BYTES && CAP === MAX_SINGLE_FILE_BYTES && CAP + 1 > MAX_SINGLE_FILE_BYTES, `30MB=${BIG_30MB} cap=${MAX_SINGLE_FILE_BYTES}`);
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('D1 cap: exclusion uses strict > (exactly 35 MiB is allowed)', src.includes('if (n > MAX_SINGLE_FILE_BYTES) failed.set(f.target, tooLarge(f, n));'), 'strict > present');
  check('D1 cap: fallback error text is honest too (35 MB + git remedy, not 100)', src.includes('GitHub refuses files over 35 MB through its API') && src.includes('push a file this large from a computer with git instead') && !src.includes('A single file can be at most 100 MB.'), 'fallback honest present');
  check('D1 cap: probe evidence is recorded in the cap comment', src.includes('blob POST 35 MB -> 201') && src.includes('Contents PUT') && src.includes('38 MB -> 201') && src.includes('40 MB -> 422'), 'probe comment present');
  check('D1 cap: fileTooLarge EN says 35 MB + names the git remedy', STR.en.fileTooLarge.includes('35 MB') && STR.en.fileTooLarge.toLowerCase().includes('git') && !STR.en.fileTooLarge.includes('100 MB'), STR.en.fileTooLarge);
  check('D1 cap: fileTooLarge AR says 35 م.ب. + names the git remedy', STR.ar.fileTooLarge.includes('35 م.ب.') && STR.ar.fileTooLarge.includes('git') && !STR.ar.fileTooLarge.includes('100 م.ب.'), STR.ar.fileTooLarge);
  check('D1 cap: fileTooLarge keeps the {name} and {size} placeholders EN+AR', STR.en.fileTooLarge.includes('{name}') && STR.en.fileTooLarge.includes('{size}') && STR.ar.fileTooLarge.includes('{name}') && STR.ar.fileTooLarge.includes('{size}'), 'placeholders kept');
  check('D1 cap: ghFetch reads GitHub\'s message body on errors', src.includes('const errBody = await res.json();') && src.includes('errBody?.message'), 'body read present');
  check('D1 cap: 422 branch surfaces the message with the path', src.includes("if (res.status === 422) throw fail(422, 'http_422'") && src.includes('(HTTP 422, ${path})'), '422 branch present');
  check('D1 cap: generic fallback also uses GitHub\'s message when present', src.includes('ghMsg ? `${ghMsg} (HTTP ${res.status}, ${path})`'), 'generic fallback present');
  check('D1 cap: 401/403/404/409 typed branches are untouched', src.includes("if (res.status === 401) throw fail(401, 'token_expired'") && src.includes("if (res.status === 409) throw fail(409, 'conflict'"), 'typed branches present');
}

// ---------- Version + i18n ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (no new keys in round 26)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST26: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
