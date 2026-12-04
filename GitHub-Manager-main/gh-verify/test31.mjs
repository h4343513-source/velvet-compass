// test31.mjs — Round 31: selected-branch upload + 403 Retry-After.
//
// (1) BRANCH BUG (ChatGPT V29 review, verified line by line by the
//     parent in the real code): App.jsx staging saved
//     `branch: repo.default_branch || 'main'` (lines 620/638/658) and
//     UploadCentre classified (line 58) AND published (line 97) with
//     `repo.default_branch` — UploadCentre took NO branch prop at
//     all. A user who picked another branch in the BranchPicker saw
//     their files land in the DEFAULT branch. Round 31: staging saves
//     the SELECTED branch, App passes it to UploadCentre as a `branch`
//     prop (uploadBranch = pendingDest.branch, frozen at staging),
//     and UploadCentre classifies + publishes against destBranch.
//     createFolder had the same one-line bug (App.jsx putFile with
//     repo.default_branch) — fixed too. Deletes already used
//     `branch || repo.default_branch || 'main'` (RepoFiles, FileViewer)
//     and are untouched.
// (2) 403 WITH RETRY-AFTER (same review, verified): ghFetch read the
//     Retry-After header onto the error, but 403 threw `forbidden`
//     and withRetry treated `forbidden` as final — a GitHub secondary
//     rate limit was never retried. Round 31: a 403 WITH Retry-After
//     is transient (wait the full Retry-After, retry); a 403 WITHOUT
//     one stays final `forbidden`, zero retries. RETRY_AFTER_MAX_MS
//     60s -> 300s: GitHub can ask for a few minutes, and waiting only
//     60s of a 120s ask just earns another 403. Round 34: 300s -> 1h,
//     so a legitimate GitHub Retry-After is honoured in full. A 403
//     that exhausts its retries keeps code `forbidden` (not relabelled
//     'network_error') so the message stays accurate.
// (3) TEST-REPORT header refresh (was "Date: 2026-12-01. Build:
//     v1.0.0" + "live paths NOT tested with a real token" — both stale
//     since round 18 + the phone tests).
// (4) `npm test` / `npm run test:verify` scripts (package.json had
//     no test script).
// Run: node gh-verify/test31.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  ghFetch, withRetry, isTransientError, RETRY_AFTER_MAX_MS,
  classifyPending, publishFilesBulk, gitBlobSha,
} from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = join(__dirname, '..', 'github-manager');
const USER = 'tester'; const REPO = 'tester/test-azr-upload'; const T = 't-31';
let failures = 0; let passes = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }

// Blob SHAs for the mock trees (computed with the real gitBlobSha).
const DEV_NOTE_SHA = await gitBlobSha('dev note\n');
const CARGO_SHA = await gitBlobSha('[package]\n');
const README_SHA = await gitBlobSha('# test\n');

// --- Branch-aware mock GitHub ---
// main: head-main, tree [Cargo.toml, README.md]. dev: head-dev, tree
// [dev-note.txt]. Any other branch: 404 on the ref read (branch
// does not exist). Every request is recorded with method + url + body
// so the tests assert WHICH branch each step touched.
class MockGitHub31 {
  constructor() {
    this.heads = { main: 'head-main', dev: 'head-dev' };
    this.trees = {
      main: [{ path: 'Cargo.toml', type: 'blob', mode: '100644', sha: CARGO_SHA, size: 10 },
        { path: 'README.md', type: 'blob', mode: '100644', sha: README_SHA, size: 7 }],
      dev: [{ path: 'dev-note.txt', type: 'blob', mode: '100644', sha: DEV_NOTE_SHA, size: 9 }],
    };
    this.requests = [];
    this.treePosts = []; this.commitPosts = []; this.patchBranches = [];
  }
  treeFor(nameOrSha) {
    if (this.trees[nameOrSha]) return this.trees[nameOrSha];
    for (const [br, head] of Object.entries(this.heads)) if (head === nameOrSha) return this.trees[br];
    return null;
  }
  async fetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    this.requests.push({ method, url, body: init.body || null });
    const u = new URL(url); const path = u.pathname;
    if (!u.hostname.includes('api.github.com')) return ok(404, { message: 'Not Found' });
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    const refM = path.match(new RegExp(`^/repos/${REPO.replace('/', '\\/')}/git/ref/heads/(.+)$`));
    if (method === 'GET' && refM) {
      const br = decodeURIComponent(refM[1]);
      if (!this.heads[br]) return ok(404, { message: 'Not Found' });
      return ok(200, { object: { sha: this.heads[br] } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) {
      const sha = path.split('/').pop();
      return ok(200, { tree: { sha: `tree-${sha}` } });
    }
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      const name = decodeURIComponent(path.split('/git/trees/')[1]);
      const tree = this.treeFor(name);
      if (!tree) return ok(404, { message: 'Not Found' });
      return ok(200, { sha: `tree-${name}`, truncated: false, tree });
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) return ok(201, { sha: 'blob-new' });
    if (method === 'POST' && path.endsWith('/git/trees')) { this.treePosts.push(JSON.parse(init.body || '{}')); return ok(201, { sha: 'tree-new' }); }
    if (method === 'POST' && path.endsWith('/git/commits')) { this.commitPosts.push(JSON.parse(init.body || '{}')); return ok(201, { sha: 'commit-new' }); }
    const patchM = path.match(new RegExp(`^/repos/${REPO.replace('/', '\\/')}/git/refs/heads/(.+)$`));
    if (method === 'PATCH' && patchM) {
      const br = decodeURIComponent(patchM[1]);
      this.patchBranches.push(br);
      this.heads[br] = JSON.parse(init.body || '{}').sha;
      return ok(200, { object: { sha: this.heads[br] } });
    }
    if (method === 'PUT' && path.includes('/contents/')) return ok(201, { commit: { sha: 'seed-commit-1' } });
    return ok(404, { message: `unexpected ${method} ${path}` });
  }
  refGets(br) { return this.requests.filter((r) => r.method === 'GET' && r.url.includes(`/git/ref/heads/${br}`)); }
  treeGets(br) { return this.requests.filter((r) => r.method === 'GET' && r.url.includes(`/git/trees/${br}?recursive=1`)); }
  anyMainWrite() { return this.requests.some((r) => r.method !== 'GET' && (r.url.includes('/heads/main') || r.url.includes('/trees/main'))); }
}

const pubOpts = (mock, branch, files) => ({
  mode: 'real', token: T, repo: REPO, branch, message: 'Add files via upload',
  files, t: STR.en, retryDelayMs: 1, onProgress: () => {},
});
const textFile = (name, text, status = 'new') => ({ name, target: name, status, text, size: text.length });

// ---------- A1: publish to the SELECTED branch 'dev' ----------
{
  const mock = new MockGitHub31();
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [textFile('hello.txt', 'hello dev\n')];
  let results = null; let thrown = null;
  try { results = await publishFilesBulk(pubOpts(mock, 'dev', files)); } catch (e) { thrown = e; }
  check('A1 publish dev: succeeds, 1 file ok', thrown === null && results?.length === 1 && results[0].ok, `thrown=${thrown?.code || thrown?.message}`);
  check('A1 publish dev: ref GET went to heads/dev (never heads/main)', mock.refGets('dev').length >= 1 && mock.refGets('main').length === 0, `dev=${mock.refGets('dev').length} main=${mock.refGets('main').length}`);
  check('A1 publish dev: mode-map tree GET went to trees/dev', mock.treeGets('dev').length >= 1 && mock.treeGets('main').length === 0, `dev=${mock.treeGets('dev').length} main=${mock.treeGets('main').length}`);
  check('A1 publish dev: exactly 1 commit + 1 PATCH', mock.commitPosts.length === 1 && mock.patchBranches.length === 1, `commits=${mock.commitPosts.length} patches=${mock.patchBranches.length}`);
  check('A1 publish dev: PATCH moved refs/heads/dev (not main)', mock.patchBranches[0] === 'dev', `patched=${mock.patchBranches.join(',')}`);
  check('A1 publish dev: commit parent is dev head', mock.commitPosts[0]?.parents?.[0] === 'head-dev', `parents=${JSON.stringify(mock.commitPosts[0]?.parents)}`);
  check('A1 publish dev: tree batch built on dev base tree', mock.treePosts[0]?.base_tree === 'tree-head-dev', `base_tree=${mock.treePosts[0]?.base_tree}`);
  check('A1 publish dev: dev head is now the new commit', mock.heads.dev === 'commit-new' && mock.heads.main === 'head-main', `dev=${mock.heads.dev} main=${mock.heads.main}`);
}

// ---------- A2: classifyPending reads the SELECTED branch's tree ----------
{
  const mock = new MockGitHub31();
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [
    textFile('dev-note.txt', 'dev note\n'),
    textFile('new.txt', 'brand new\n'),
    textFile('Cargo.toml', '[package]\n'),
  ];
  const out = await classifyPending({ mode: 'real', token: T, repo: REPO, branch: 'dev', basePath: '', pending: files });
  const byName = Object.fromEntries(out.map((f) => [f.target, f.status]));
  check('A2 classify dev: tree fetch used trees/dev (not main)', mock.treeGets('dev').length === 1 && mock.treeGets('main').length === 0, `dev=${mock.treeGets('dev').length} main=${mock.treeGets('main').length}`);
  check('A2 classify dev: dev-note.txt (same sha) is identical', byName['dev-note.txt'] === 'identical', `got=${byName['dev-note.txt']}`);
  check('A2 classify dev: new.txt is new', byName['new.txt'] === 'new', `got=${byName['new.txt']}`);
  check('A2 classify dev: Cargo.toml (main-only) is new on dev — proves dev tree was read', byName['Cargo.toml'] === 'new', `got=${byName['Cargo.toml']}`);
}

// ---------- A3: publish to the default branch still works ----------
{
  const mock = new MockGitHub31();
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let thrown = null;
  try { results = await publishFilesBulk(pubOpts(mock, 'main', [textFile('hello.txt', 'hello main\n')])); } catch (e) { thrown = e; }
  check('A3 publish main: succeeds, PATCH to refs/heads/main', thrown === null && results?.[0]?.ok && mock.patchBranches[0] === 'main', `thrown=${thrown?.code} patched=${mock.patchBranches.join(',')}`);
  check('A3 publish main: commit parent is main head', mock.commitPosts[0]?.parents?.[0] === 'head-main', `parents=${JSON.stringify(mock.commitPosts[0]?.parents)}`);
}

// ---------- A4: no branch passed -> default branch fallback ----------
{
  const mock = new MockGitHub31();
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let thrown = null;
  try { results = await publishFilesBulk(pubOpts(mock, undefined, [textFile('hello.txt', 'hello\n')])); } catch (e) { thrown = e; }
  check('A4 publish undefined branch: falls back to default main', thrown === null && results?.[0]?.ok && mock.patchBranches[0] === 'main', `thrown=${thrown?.code} patched=${mock.patchBranches.join(',')}`);
}

// ---------- A5: unknown branch fails plainly with ZERO writes ----------
{
  const mock = new MockGitHub31();
  globalThis.fetch = mock.fetch.bind(mock);
  let thrown = null;
  try { await publishFilesBulk(pubOpts(mock, 'ghost', [textFile('hello.txt', 'hello\n')])); } catch (e) { thrown = e; }
  check('A5 publish ghost branch: branch_not_found', thrown?.code === 'branch_not_found', `code=${thrown?.code}`);
  check('A5 publish ghost branch: ZERO writes (no blob/tree/commit/PATCH)', mock.treePosts.length === 0 && mock.commitPosts.length === 0 && mock.patchBranches.length === 0, `trees=${mock.treePosts.length} commits=${mock.commitPosts.length} patches=${mock.patchBranches.length}`);
}

// ---------- B1: 403 WITH Retry-After is retried, then succeeds ----------
{
  let calls = 0;
  const fn = async () => {
    calls += 1;
    if (calls <= 2) throw Object.assign(new Error('GitHub refused (403)'), { status: 403, code: 'forbidden', retryAfterMs: 5 });
    return 'ok-after-rate-limit';
  };
  const out = await withRetry(fn, { attempts: 3, baseDelayMs: 1, request: 'GET /repos/x' });
  check('B1 403+Retry-After: retried and then succeeded', out === 'ok-after-rate-limit' && calls === 3, `out=${out} calls=${calls}`);
}

// ---------- B2: 403 WITHOUT Retry-After is transient ONCE (round 35.3) ----------
// (Was: "fails immediately". GitHub's secondary limit can present as
// a bare 403, and the docs say to wait at least a minute with no
// other signal — so the first attempt retries with the 60s floor
// (bare403FloorMs: 1 here, so the test stays fast); a repeat is the
// permissions error, still code 'forbidden'.)
{
  let calls = 0;
  let thrown = null;
  try {
    await withRetry(async () => { calls += 1; throw Object.assign(new Error('GitHub refused (403)'), { status: 403, code: 'forbidden' }); }, { attempts: 3, baseDelayMs: 1, bare403FloorMs: 1 });
  } catch (e) { thrown = e; }
  check('B2 403 without Retry-After: retried ONCE, then reported as the permissions error', thrown?.code === 'forbidden' && calls === 2, `code=${thrown?.code} calls=${calls}`);
}

// ---------- B3: the wait honours Retry-After (not just the backoff) ----------
{
  let calls = 0;
  const t0 = Date.now();
  const out = await withRetry(async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('GitHub refused (403)'), { status: 403, code: 'forbidden', retryAfterMs: 60 });
    return 'ok';
  }, { attempts: 3, baseDelayMs: 1 });
  const elapsed = Date.now() - t0;
  check('B3 403+Retry-After 60ms: waited the full 60ms before retrying', out === 'ok' && elapsed >= 55 && elapsed < 2000, `elapsed=${elapsed}ms calls=${calls}`);
}

// ---------- B4: 403+Retry-After exhausting retries keeps `forbidden` ----------
{
  let calls = 0;
  let thrown = null;
  try {
    await withRetry(async () => { calls += 1; throw Object.assign(new Error('GitHub refused (403)'), { status: 403, code: 'forbidden', retryAfterMs: 5 }); }, { attempts: 3, baseDelayMs: 1 });
  } catch (e) { thrown = e; }
  check('B4 exhausted 403+Retry-After: code stays forbidden (not network_error)', thrown?.code === 'forbidden' && thrown?.attempts === 3 && calls === 3, `code=${thrown?.code} attempts=${thrown?.attempts} calls=${calls}`);
}

// ---------- B5/B6: 429 still transient, 401 still final ----------
{
  let calls = 0;
  const out = await withRetry(async () => { calls += 1; if (calls === 1) throw Object.assign(new Error('rate'), { status: 429 }); return 'ok429'; }, { attempts: 3, baseDelayMs: 1 });
  check('B5 429 still transient (retried, then ok)', out === 'ok429' && calls === 2, `calls=${calls}`);
  calls = 0;
  let thrown = null;
  try { await withRetry(async () => { calls += 1; throw Object.assign(new Error('bad creds'), { status: 401, code: 'token_expired' }); }, { attempts: 3, baseDelayMs: 1 }); } catch (e) { thrown = e; }
  check('B6 401 still final (zero retries)', thrown?.code === 'token_expired' && calls === 1, `code=${thrown?.code} calls=${calls}`);
}

// ---------- G: ghFetch parses Retry-After through the new cap ----------
{
  // 120s ask: honoured in full (old 60s cap would have cut it to 60s).
  globalThis.fetch = async () => ok(403, { message: 'API rate limit exceeded' }, { 'Retry-After': '120' });
  let e120 = null;
  try { await ghFetch(T, '/repos/x'); } catch (e) { e120 = e; }
  check('G1 ghFetch 403 + Retry-After 120s: retryAfterMs is 120000 (full, not capped to 60s)', e120?.retryAfterMs === 120000 && e120?.code === 'forbidden', `retryAfterMs=${e120?.retryAfterMs} code=${e120?.code}`);
  // 400s ask: honoured in full now (round 34 raised the cap to 1h —
  // the old 300s cap would have cut it to 300s).
  globalThis.fetch = async () => ok(403, { message: 'API rate limit exceeded' }, { 'Retry-After': '400' });
  let e400 = null;
  try { await ghFetch(T, '/repos/x'); } catch (e) { e400 = e; }
  check('G2 ghFetch 403 + Retry-After 400s: retryAfterMs is 400000 (full, not capped)', e400?.retryAfterMs === 400000, `retryAfterMs=${e400?.retryAfterMs}`);
  // Wild header (2h ask): capped at the new 1h cap — one retry can
  // never stall the app longer than an hour.
  globalThis.fetch = async () => ok(403, { message: 'API rate limit exceeded' }, { 'Retry-After': '7200' });
  let e7200 = null;
  try { await ghFetch(T, '/repos/x'); } catch (e) { e7200 = e; }
  check('G2b ghFetch 403 + Retry-After 7200s: retryAfterMs capped at 3600000 (1h)', e7200?.retryAfterMs === 3600000, `retryAfterMs=${e7200?.retryAfterMs}`);
  // No header: 0 (a plain permission 403 carries no wait).
  globalThis.fetch = async () => ok(403, { message: 'Resource not accessible by integration' });
  let e0 = null;
  try { await ghFetch(T, '/repos/x'); } catch (e) { e0 = e; }
  check('G3 ghFetch 403 without Retry-After: retryAfterMs is 0', e0?.retryAfterMs === 0 && e0?.code === 'forbidden', `retryAfterMs=${e0?.retryAfterMs}`);
}

// ---------- S1: source guards — the wiring itself ----------
{
  const gh = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  const app = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const uc = readFileSync(`${PROJ}/src/components/UploadCentre.jsx`, 'utf8');
  check('S1 source: RETRY_AFTER_MAX_MS is 3600000 (1 hour, round 34)', RETRY_AFTER_MAX_MS === 3600000, `v=${RETRY_AFTER_MAX_MS}`);
  check('S1 source: isTransientError treats 403+Retry-After as transient', gh.includes("e?.status === 403 && (e?.retryAfterMs || 0) > 0"), 'check present');
  check('S1 source: withRetry does NOT relabel an exhausted 403 as network_error', gh.includes('last.status !== 403'), 'guard present');
  check('S1 source: currentDest saves the SELECTED branch (round-33 per-destination queues)', app.includes('branch: branch || repo.default_branch || \'main\',') && /const currentDest = \(basePath\) =>/.test(app), 'currentDest present');
  check('S1 source: all staging sites stage via stageFiles(currentDest(...))', (app.match(/stageFiles\((files|extracted|\[\{ \.\.\.read, name: file\.name \}\]), currentDest\(/g) || []).length >= 3, `sites=${(app.match(/stageFiles\((files|extracted|\[\{ \.\.\.read, name: file\.name \}\]), currentDest\(/g) || []).length}`);
  check('S1 source: no single setPendingDest remains', !app.includes('setPendingDest'), 'setPendingDest gone');
  check('S1 source: createFolder uses the SELECTED branch', app.includes('branch: branch || repo.default_branch,'), 'createFolder branch present');
  check('S1 source: App passes the frozen destination branch to UploadCentre', app.includes('branch={uploadBranch}'), 'branch prop present');
  check('S1 source: UploadCentre accepts a branch prop', /export default function UploadCentre\(\{\s*[^}]*branch,/.test(uc), 'prop present');
  check('S1 source: UploadCentre classifies against destBranch', uc.includes('branch: destBranch, basePath'), 'classify branch present');
  check('S1 source: UploadCentre publishes against destBranch', uc.includes('branch: destBranch,'), 'publish branch present');
  check('S1 source: UploadCentre no longer reads repo.default_branch for a write', !uc.includes('branch: repo.default_branch') && !uc.includes('const branch = repo.default_branch'), 'no default_branch write path');
  check('S1 source: no force:true anywhere', !/force:\s*true/.test(gh), 'no force:true');
}

// ---------- Version + i18n + package scripts + report header ----------
{
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (no new keys)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  const pkg = JSON.parse(readFileSync(`${PROJ}/package.json`, 'utf8'));
  check('P1 package.json: npm test runs the node suite', pkg.scripts?.test === 'node ../gh-verify/run-tests.mjs', `test=${pkg.scripts?.test}`);
  check('P2 package.json: npm run test:verify runs the Playwright suite', pkg.scripts?.['test:verify'] === 'node ../gh-verify/run-verify.mjs', `test:verify=${pkg.scripts?.['test:verify']}`);
  const report = readFileSync(`${PROJ}/TEST-REPORT.md`, 'utf8');
  check('R1 report header: Build v31, date 2026-12-02', report.includes('Build: v31') && report.includes('Date: 2026-12-02'), 'header current');
  check('R2 report header: stale "live paths NOT tested" sentence is gone', !report.includes('The live paths were NOT tested with a real GitHub token'), 'stale sentence removed');
  const reportAr = readFileSync(`${PROJ}/TEST-REPORT-AR.md`, 'utf8');
  check('R3 report AR header: v35, date 2026-12-03', reportAr.includes('الإصدار: v35') && reportAr.includes('2026-12-03'), 'AR header current');
}

console.log(`\nTEST31: ${passes} PASS, ${failures} FAIL`);
process.exit(failures ? 1 : 0);
