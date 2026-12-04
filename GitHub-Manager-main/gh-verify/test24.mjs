// Round 24 Node tests — run: node --max-old-space-size=3072 test24.mjs
// (the >35 MB fixtures need the extra heap; details never print file
// contents, only ok flags and short error strings).
// ROUND 26 UPDATE: the 100 MiB cap from round 24 was WRONG — direct
// probes proved GitHub's API rejects ~40+ MB inputs (blob POST 40 MB
// -> 201, 42 MB -> 422; Contents PUT 38 MB -> 201, 40 MB -> 422), so
// the cap is 35 MiB now and the over-cap fixture is 35 MiB + 1. The
// 60 MB scenario became a 34 MB one (still under the cap, still
// exercises the loop decoder). The rest of this file (partial header,
// seed behaviour) is unchanged.
// LIVE EVIDENCE 2026-12-02 13:52–13:53 CET (her phone screenshots,
// round-23 build): she published the RippleFiles ZIP and the publish
// WORKS now — the 409 is gone, dozens of files show ✓. The ONLY
// failures are two native-library binaries over the app's per-file cap:
//   RippleFiles-FileManager-main/android/app/src/main/jniLibs/arm64-v8a/libmega.so — 28.7 MB
//   RippleFiles-FileManager-main/android/app/src/main/jniLibs/x86_64/libmega.so — 29.7 MB
// with "<path> is too large to upload (28.7 MB). A single file can be
// at most 25 MB." The activity card header said blanket "Failed" even
// though most files succeeded — that is what made her feel the whole
// upload had failed again.
// ROOT CAUSE: MAX_SINGLE_FILE_BYTES was 25 MiB (round 17), copied from
// GitHub's WEB-UI per-file limit. The app publishes through the Git
// Data API, whose real blob limit is 100 MB — a 28.7/29.7 MB file CAN
// be uploaded via the API (base64 ~38–40 MB POST). The 25 MB cap was
// wrong for this path.
// Fix: (1) cap raised to 100 MiB — files up to 100 MB go through the
// existing binary-blob path (large binaries already go sequential,
// largest first, round 17); a file genuinely over 100 MB still fails
// ALONE with the named + sized error, text updated to 100 MB (EN+AR).
// (Round 26: that 100 MiB cap was wrong — see the note above; the cap
// is 35 MiB now and the error text is honest about GitHub's limit.)
// (2) Activity header shows PARTIAL success honestly: some published +
// some failed → "X published · Y failed" (new `partial` key EN+AR),
// never a blanket "Failed". All-failed still says Failed; all-ok
// still says done. Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { MAX_SINGLE_FILE_BYTES, publishFilesBulk } from '../github-manager/src/github.js';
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

// ---------- Mock GitHub with repo state (mirrors test23's mock) ----------
// ref: 'ok' (non-empty repo, head 'headsha-A') | '409always' (empty).
class MockPublish24 {
  constructor({ ref = 'ok' } = {}) {
    this.calls = [];
    this.empty = ref !== 'ok';
    this.head = 'headsha-A';
    this.seedTree = 'seedtree';
    this.contentsPuts = []; // {path, message, contentB64, hasBranch}
    this.blobPosts = 0;
    this.blobBodies = []; // decoded byte lengths of blob POST contents
    this.treePosts = 0;
    this.treeBodies = [];
    this.commitPosts = 0;
    this.commitParents = [];
    this.patchAttempts = 0;
    this.refsCreates = 0;
    this.refGets = 0;
    this.repoFiles = new Set();
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.refGets += 1;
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
      this.repoFiles.add(target);
      return ok(201, { content: { sha: 'seedblob', path: target }, commit: { sha: 'seedsha', message: body.message } });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      const body = JSON.parse(options.body || '{}');
      this.blobPosts += 1;
      this.blobBodies.push(Buffer.from(body.content || '', 'base64').length);
      return ok(201, { sha: `blob-${this.blobPosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      const body = JSON.parse(options.body || '{}');
      this.treeBodies.push(body);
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

// Big fixtures (built once, released after use): 0xff bytes are invalid
// UTF-8, so the app treats them as binary and blob-POSTs them.
const BIG_29MB = Math.floor(29.7 * 1024 * 1024); // 31,145,164 bytes
const big29Buf = Buffer.alloc(BIG_29MB, 0xff);
const big29B64 = big29Buf.toString('base64');
const HUGE = 35 * 1024 * 1024 + 1; // just over the 35 MiB cap
const hugeBuf = Buffer.alloc(HUGE, 0xff);
const hugeB64 = hugeBuf.toString('base64');

// ---------- (a) A 29.7 MB binary publishes OK (non-empty repo) ----------
{
  const mock = new MockPublish24({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('RippleFiles-FileManager-main/README.md', 'readme\n'),
    bin('RippleFiles-FileManager-main/android/app/src/main/jniLibs/x86_64/libmega.so', big29B64),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('A1 29.7MB binary: publish succeeds, all files ok', !!results && !err && results.length === 2 && results.every((r) => r.ok), `err=${err?.message || ''} ok=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('A1 29.7MB binary: no "too large" text anywhere', !results.some((r) => (r.error || '').includes('too large') || (r.error || '').includes('كبير')), results.map((r) => r.error || 'ok').join(' | '));
  check('A1 29.7MB binary: no "25 MB" text anywhere (old cap gone)', !results.some((r) => (r.error || '').includes('25 MB')), results.map((r) => r.error || 'ok').join(' | '));
  check('A1 29.7MB binary: exactly 1 blob POST', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('A1 29.7MB binary: blob POST carries the full 29.7 MB', mock.blobBodies[0] === BIG_29MB, `blobBytes=${mock.blobBodies[0]} expected=${BIG_29MB}`);
  check('A1 29.7MB binary: tree entry has the .so path with a blob sha', mock.treeBodies[0]?.tree?.some((e) => e.path.endsWith('libmega.so') && e.sha === 'blob-1'), JSON.stringify(mock.treeBodies[0]?.tree?.map((e) => e.path)));
  check('A1 29.7MB binary: 1 commit + 1 PATCH (one commit, like before)', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- (a2) A 29.7 MB binary as the FIRST file seeds an empty repo ----------
{
  const mock = new MockPublish24({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    bin('RippleFiles-FileManager-main/android/app/src/main/jniLibs/arm64-v8a/libmega.so', big29B64),
    txt('RippleFiles-FileManager-main/README.md', 'readme\n'),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('A2 seed-29.7MB: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('A2 seed-29.7MB: exactly 1 Contents PUT (the binary seeds)', mock.contentsPuts.length === 1 && mock.contentsPuts[0].path.endsWith('libmega.so'), JSON.stringify(mock.contentsPuts.map((p) => p.path)));
  check('A2 seed-29.7MB: seed PUT carries the full 29.7 MB bytes', Buffer.from(mock.contentsPuts[0]?.contentB64 || '', 'base64').length === BIG_29MB, `seedBytes=${Buffer.from(mock.contentsPuts[0]?.contentB64 || '', 'base64').length}`);
  check('A2 seed-29.7MB: 0 blob POSTs (seed file never blob-POSTed)', mock.blobPosts === 0, `blobPosts=${mock.blobPosts}`);
  check('A2 seed-29.7MB: rest via Git Data (1 tree, 1 commit, 1 PATCH)', mock.treePosts === 1 && mock.commitPosts === 1 && mock.patchAttempts === 1, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- (a3) A 34 MB binary publishes OK (loop decoder, no OOM) ----------
// Round 26: 60 MB is over the 35 MiB cap now, so the large-under-cap
// decoder case is 34 MB. The old Uint8Array.from decoder OOM'd on
// ~100 MB inputs; the loop decoder must handle large-but-under-cap
// files. Fixture is built locally so it can be GC'd after the scenario.
{
  const SIZE_34MB = 34 * 1024 * 1024;
  const buf34 = Buffer.alloc(SIZE_34MB, 0xff);
  const b64_34 = buf34.toString('base64');
  const mock = new MockPublish24({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('RippleFiles-FileManager-main/README.md', 'readme\n'),
    bin('RippleFiles-FileManager-main/android/app/src/main/jniLibs/arm64-v8a/libbig.so', b64_34),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('A3 34MB binary: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''} ok=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('A3 34MB binary: blob POST carries the full 34 MB', mock.blobBodies[0] === SIZE_34MB, `blobBytes=${mock.blobBodies[0]} expected=${SIZE_34MB}`);
  check('A3 34MB binary: 1 commit + 1 PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
}

// ---------- (b) A file just over 35 MB fails ALONE ----------
{
  const mock = new MockPublish24({ ref: 'ok' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    txt('RippleFiles-FileManager-main/README.md', 'readme\n'),
    bin('RippleFiles-FileManager-main/android/app/src/main/jniLibs/x86_64/libmega-huge.so', hugeB64),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const huge = results?.find((r) => r.target.endsWith('libmega-huge.so'));
  const small = results?.find((r) => r.target.endsWith('README.md'));
  check('B1 over-35MB: publish does not throw (per-file failure)', !!results && !err, `err=${err?.message || ''}`);
  check('B1 over-35MB: small file still publishes', small?.ok === true, `small.ok=${small?.ok}`);
  check('B1 over-35MB: huge file fails ALONE', huge?.ok === false, `huge.ok=${huge?.ok}`);
  check('B1 over-35MB: error names the file', huge?.error?.includes('libmega-huge.so'), huge?.error || '');
  check('B1 over-35MB: error names its size (35.0 MB)', huge?.error?.includes('35.0 MB'), huge?.error || '');
  check('B1 over-35MB: error says the cap is 35 MB + the git remedy (not 100)', huge?.error?.includes('35 MB') && huge?.error?.toLowerCase().includes('git') && !huge?.error?.includes('100 MB'), huge?.error || '');
  check('B1 over-35MB: huge file is NEVER blob-POSTed', mock.blobPosts === 0, `blobPosts=${mock.blobPosts}`);
  check('B1 over-35MB: 0 Contents PUTs (no seed on a non-empty repo)', mock.contentsPuts.length === 0, `puts=${mock.contentsPuts.length}`);
  check('B1 over-35MB: rest still publish in 1 commit + 1 PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('B1 over-35MB: failed file stays identifiable (target kept)', huge?.target?.endsWith('libmega-huge.so'), huge?.target || '');
}

// ---------- (b2) Oversized first file is skipped by the seed ----------
{
  const mock = new MockPublish24({ ref: '409always' });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    bin('RippleFiles-FileManager-main/android/app/src/main/jniLibs/x86_64/libmega-huge.so', hugeB64),
    txt('RippleFiles-FileManager-main/README.md', 'readme\n'),
  ];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  const huge = results?.find((r) => r.target.endsWith('libmega-huge.so'));
  check('B2 seed-skip: publish succeeds for the rest', !!results && !err && results.find((r) => r.target.endsWith('README.md'))?.ok === true, `err=${err?.message || ''}`);
  check('B2 seed-skip: seed is the SMALL file, not the huge one', mock.contentsPuts.length === 1 && mock.contentsPuts[0].path.endsWith('README.md'), JSON.stringify(mock.contentsPuts.map((p) => p.path)));
  check('B2 seed-skip: huge file fails ALONE with the 35 MB error', huge?.ok === false && huge?.error?.includes('35 MB'), huge?.error || '');
  check('B2 seed-skip: huge file is NEVER uploaded (0 blob POSTs, not seeded)', mock.blobPosts === 0 && !mock.contentsPuts.some((p) => p.path.endsWith('libmega-huge.so')), `blobPosts=${mock.blobPosts} puts=${JSON.stringify(mock.contentsPuts.map((p) => p.path))}`);
}

// Release the big fixtures before the cheap source guards run.
big29Buf.fill(0); hugeBuf.fill(0);

// ---------- (c) The 25–35 MB range is NOT rejected by the old cap ----------
{
  check('C1 cap: MAX_SINGLE_FILE_BYTES is exactly 35 MiB', MAX_SINGLE_FILE_BYTES === 35 * 1024 * 1024, `cap=${MAX_SINGLE_FILE_BYTES}`);
  check('C1 cap: 29.7 MB < cap, 35 MiB + 1 > cap (boundary is strict >)', BIG_29MB < MAX_SINGLE_FILE_BYTES && HUGE > MAX_SINGLE_FILE_BYTES, `29.7MB=${BIG_29MB} huge=${HUGE} cap=${MAX_SINGLE_FILE_BYTES}`);
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('C1 cap: exclusion uses strict > (exactly 35 MiB is allowed)', src.includes('if (n > MAX_SINGLE_FILE_BYTES) failed.set(f.target, tooLarge(f, n));'), 'strict > present');
  check('C1 cap: no "25 MB" left in github.js', !src.includes('25 MB') && !src.includes('25 MiB'), '25 MB gone from github.js');
  check('C1 cap: fallback error text is honest (35 MB + git remedy)', src.includes('GitHub refuses files over 35 MB through its API') && src.includes('push a file this large from a computer with git instead'), 'fallback honest present');
  check('C1 cap: fileTooLarge EN says 35 MB + git remedy', STR.en.fileTooLarge.includes('35 MB') && STR.en.fileTooLarge.toLowerCase().includes('git') && !STR.en.fileTooLarge.includes('100 MB'), STR.en.fileTooLarge);
  check('C1 cap: fileTooLarge AR says 35 م.ب. + git', STR.ar.fileTooLarge.includes('35 م.ب.') && STR.ar.fileTooLarge.includes('git') && !STR.ar.fileTooLarge.includes('100 م.ب.'), STR.ar.fileTooLarge);
  // C2 — the cap check must not decode oversized files, and the
  // decoder itself must not materialise a giant intermediate array.
  const fnStart = src.indexOf('function base64ToBytes');
  const fnBody = src.slice(fnStart, src.indexOf('\n}', fnStart));
  const fnCode = fnBody.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  check('C2 decoder: base64ToBytes fills in a plain loop', fnCode.includes('for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);') && !fnCode.includes('Uint8Array.from'), fnBody.slice(0, 120).replace(/\n/g, ' '));
  check('C2 decoder: cap check uses a cheap length, before any decode', src.includes('const cheapByteLength') && src.indexOf('cheapByteLength(f)') < src.indexOf('const prepared = toPublish.filter'), 'cheap length before prepared');
  check('C2 decoder: oversized files are excluded by cheap length, not decoded bytes', src.includes('if (n > MAX_SINGLE_FILE_BYTES) failed.set(f.target, tooLarge(f, n));') && !src.includes('p.bytes.length > MAX_SINGLE_FILE_BYTES'), 'no decode-first cap check');
  check('C2 decoder: only under-cap files reach fileBytes', src.includes('const prepared = toPublish.filter((f) => !failed.has(f.target)).map((f) => {'), 'prepared filters failed first');
}

// ---------- (d) Partial header: honest counts, never blanket "Failed" ----------
{
  const uc = readFileSync(`${PROJ}/src/components/UploadCentre.jsx`, 'utf8');
  check('D1 partial: status is three-way (done / failed / partial)', uc.includes("job.status = failed.length === 0 ? 'done' : failed.length === results.length ? 'failed' : 'partial';"), 'three-way status present');
  check('D1 partial: counts ride on the job (doneCount/failedCount)', uc.includes('job.doneCount = results.length - failed.length;') && uc.includes('job.failedCount = failed.length;'), 'counts stored');
  check('D1 partial: header renders the partial key with counts', uc.includes("job.status === 'partial'") && uc.includes("(t.partial || t.failed).replace('{done}'") && uc.includes(".replace('{failed}'"), 'partial render present');
  check('D1 partial: render falls back to per-line counts when counts are missing', uc.includes('job.lines.filter((l) => l.ok).length'), 'line-count fallback present');
  check('D1 partial: `partial` key exists EN+AR with {done} and {failed}', typeof STR.en.partial === 'string' && STR.en.partial.includes('{done}') && STR.en.partial.includes('{failed}') && typeof STR.ar.partial === 'string' && STR.ar.partial.includes('{done}') && STR.ar.partial.includes('{failed}'), `en=${STR.en.partial} ar=${STR.ar.partial}`);
  check('D1 partial: `partial` wording is short (badge-sized, not a sentence)', STR.en.partial.length <= 40 && STR.ar.partial.length <= 40, `en=${STR.en.partial.length} ar=${STR.ar.partial.length}`);
  const css = readFileSync(`${PROJ}/src/styles.css`, 'utf8');
  check('D1 partial: .js-partial has its own colour', css.includes('.js-partial'), 'js-partial style present');
}

// ---------- (e) All-failed and all-succeeded headers unchanged ----------
{
  const uc = readFileSync(`${PROJ}/src/components/UploadCentre.jsx`, 'utf8');
  check('E1 headers: all-ok still yields status done', uc.includes("failed.length === 0 ? 'done'"), 'done branch present');
  check('E1 headers: all-failed still yields status failed', uc.includes("failed.length === results.length ? 'failed'"), 'failed branch present');
  check('E1 headers: render still uses t.done for done', uc.includes("job.status === 'done' ? t.done"), 'done render present');
  check('E1 headers: render still uses t.failed for failed', uc.includes(': `${t.failed}`'), 'failed render present');
  check('E1 headers: batch-level catch still marks the job failed', uc.includes("job.status = 'failed';"), 'catch failed present');
  check('E1 headers: no blanket "failed" assignment left for partial results', !uc.includes("job.status = failed.length ? 'failed' : 'done';"), 'old blanket assignment gone');
}

// ---------- Version + i18n ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (505 + new `partial`)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST24: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
