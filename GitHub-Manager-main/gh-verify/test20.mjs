// Round 20 Node tests — run: node test20.mjs
// (1) publishFilesBulk 422 retry: HEAD moved mid-publish → first PATCH
//     422s, the commit is recreated on the fresh HEAD and the retry
//     succeeds (mirrors commitDelete's round-19 protection); HEAD
//     unmoved → exactly one PATCH; 422 with unmoved HEAD → plain 422,
//     never no_write_access; empty branch still uses POST /git/refs.
// (2) create-folder / upload list refresh: createFolder inserts the
//     optimistic row + bumps filesTick; RepoFiles merges it and drops
//     it once a fetch confirms it; logUpload bumps filesTick too.
// (3) RTL file rows: name shrink-wraps next to its icon, date column
//     120px on phones. (4) Relative time: "13 hours" is genuinely
//     correct for the golden-orchard upload (Dec 1 20:26 CET → Dec 2
//     09:14 CET), and times re-fetch after mutations (reloadTick).
// Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import {
  publishFilesBulk, relTime,
} from '../github-manager/src/github.js';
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

// ---------- Mock for publishFilesBulk flows ----------
// Stateful mock: HEAD can move during the long blob/tree phase or on
// the first PATCH; PATCH 422 behaviour is configurable.
class MockGitHub20 {
  constructor({ head = 'headsha-A', patch = 'ok', moveHeadOn = null } = {}) {
    this.calls = [];
    this.head = head; // null = empty branch (ref 404)
    this.patch = patch; // 'ok' | 'failFirst' | 'failAlways'
    this.moveHeadOn = moveHeadOn; // null | 'tree'
    this.patchAttempts = 0;
    this.commitParents = [];
    this.commitPosts = 0;
    this.treePosts = 0;
    this.blobPosts = 0;
    this.refsCreates = 0;
    this.refGets = 0;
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
      if (this.head === null) return ok(404, { message: 'Not Found' });
      return ok(200, { object: { sha: this.head } });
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
    if (method === 'POST' && path.endsWith('/git/blobs')) { this.blobPosts += 1; return ok(201, { sha: `blob-${this.blobPosts}` }); }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      this.treePosts += 1;
      if (this.moveHeadOn === 'tree') this.head = 'headsha-B'; // HEAD moved mid-publish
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
      if (this.patch === 'failAlways') return ok(422, { message: 'Validation Failed' });
      if (this.patch === 'failFirst' && this.patchAttempts === 1) {
        this.head = 'headsha-B'; // HEAD moved while the first commit was built
        return ok(422, { message: 'Validation Failed' });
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

// P1: first PATCH 422s with a moved HEAD → retry succeeds, 2nd commit
// on the NEW head, exactly 2 PATCHes, all files published.
{
  const mock = new MockGitHub20({ patch: 'failFirst' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P1 422-retry: publish succeeds after the retry', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''} results=${JSON.stringify(results?.map((r) => r.ok))}`);
  check('P1 422-retry: PATCH attempted exactly twice', mock.patchAttempts === 2, `attempts=${mock.patchAttempts}`);
  check('P1 422-retry: second commit parented on the NEW head', JSON.stringify(mock.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
  check('P1 422-retry: first commit parented on the OLD head', JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitParents));
  check('P1 422-retry: HEAD was re-read fresh (6 ref GETs: start + pre-commit + retry + 3 publishVerify polls)', mock.refGets === 6, `refGets=${mock.refGets}`);
  check('P1 422-retry: still ONE ref move per attempt, no extra commits', mock.commitPosts === 2, `commitPosts=${mock.commitPosts}`);
}

// P2: HEAD moves DURING the blob/tree phase (before the commit) → the
// fresh pre-commit re-read parents the commit on the NEW head, and the
// single PATCH succeeds. This is the exact live case: her own earlier
// operation moved HEAD while the 236-file upload was still working.
{
  const mock = new MockGitHub20({ moveHeadOn: 'tree' });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P2 fresh-head: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('P2 fresh-head: exactly ONE PATCH (no 422 at all)', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('P2 fresh-head: the single commit is parented on the NEW head', mock.commitParents.length === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
}

// P3: HEAD unmoved → exactly 1 PATCH, 1 commit, parents [head-A].
{
  const mock = new MockGitHub20();
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P3 unmoved: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('P3 unmoved: exactly ONE PATCH', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('P3 unmoved: exactly ONE commit, parented on head-A', mock.commitPosts === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitParents));
}

// P4: PATCH 422 with HEAD unmoved → the 422 is real: exactly one
// PATCH, one commit, plain error naming the path, never no_write_access.
{
  const mock = new MockGitHub20({ patch: 'failAlways' });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P4 422-no-move: publish throws', !!err, `err=${err?.message || ''}`);
  check('P4 422-no-move: status is 422', err?.status === 422, `status=${err?.status}`);
  check('P4 422-no-move: not mislabelled no_write_access', err?.code !== 'no_write_access', `code=${err?.code}`);
  check('P4 422-no-move: message names the ref path', String(err?.message || '').includes('/git/refs/heads/main'), err?.message || '');
  check('P4 422-no-move: PATCH attempted exactly once (no retry loop)', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('P4 422-no-move: only one commit created', mock.commitPosts === 1, `commits=${mock.commitPosts}`);
}

// P5: empty branch still works — no HEAD at the start. Round 23:
// the Git Data API cannot bootstrap an empty repo (POST /git/trees
// 409s — proven live 2026-12-02), so the FIRST file is seeded via
// the Contents API (creates the branch + first commit) and the rest
// go via Git Data (1 tree chained on the seed, 1 commit parented on
// the seed, 1 PATCH, 0 POST /git/refs).
{
  const mock = new MockGitHub20({ head: null });
  globalThis.fetch = mock.fetch.bind(mock);
  let results = null; let err = null;
  try {
    results = await publishFilesBulk(pubOpts(mock));
  } catch (e) { err = e; }
  check('P5 empty-branch: publish succeeds', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('P5 empty-branch: exactly 1 Contents PUT seeds the first file', mock.contentsPuts.length === 1 && mock.contentsPuts[0].path === 'Azr-0.1.10/notes.txt', JSON.stringify(mock.contentsPuts.map((p) => p.path)));
  check('P5 empty-branch: 1 commit parented on the seed', mock.commitParents.length === 1 && JSON.stringify(mock.commitParents[0]) === JSON.stringify(['seedsha']), JSON.stringify(mock.commitParents));
  check('P5 empty-branch: 0 POST /git/refs (the seed PUT created the branch)', mock.refsCreates === 0, `refsCreates=${mock.refsCreates}`);
  check('P5 empty-branch: exactly 1 PATCH moves the ref', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
}

// ---------- P6: create-folder / upload list-refresh wiring (source) ----------
{
  const app = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const rf = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  const createFolder = /const createFolder = async \(\) => \{[\s\S]*?\n  \};/.exec(app)?.[0] || '';
  check('P6 create: createFolder inserts the optimistic folder row', createFolder.includes('setOptimisticPaths') && createFolder.includes("type: 'dir'"), createFolder.slice(0, 120).replace(/\n/g, ' '));
  check('P6 create: createFolder bumps filesTick (list reload)', createFolder.includes('setFilesTick((x) => x + 1)'));
  check('P6 create: createFolder does NOT toast "Refreshed" over the success toast', !/createFolder[\s\S]{0,1200}refresh\(\{/.test(app) || !createFolder.includes('refresh('));
  const logUpload = /const logUpload = async \(meta\) => \{[\s\S]*?\n  \};/.exec(app)?.[0] || '';
  check('P6 upload: logUpload (publish success) bumps filesTick', logUpload.includes('setFilesTick((x) => x + 1)'));
  check('P6 upload: App passes optimisticPaths into RepoFiles', app.includes('optimisticPaths={optimisticPaths}') && app.includes('setOptimisticPaths={setOptimisticPaths}'));
  check('P6 list: RepoFiles merges optimistic rows into the shown list', rf.includes('for (const o of optimisticPaths)') && rf.includes("merged.push({ name: o.path.split('/').pop(), path: o.path, type: o.type || 'dir' })"));
  check('P6 list: optimistic rows are scoped to the current folder + repo', rf.includes("if (o.repo !== repo.full_name) continue;") && rf.includes("if (parent !== (path || '')) continue;"));
  check('P6 list: confirmed optimistic rows are dropped once fetched', rf.includes('setOptimisticPaths(optimisticPaths.filter((o) => !confirmed.includes(o)))'));
  check('P6 times: commit-bar effect re-fetches on reloadTick (and syncTick)', rf.includes('}, [repo, repo.full_name, mode, branch, reloadTick, syncTick]);'));
  check('P6 times: per-row commit effect re-fetches on reloadTick + syncTick (lazy `shown` rows; round 35.1: visible rows re-fetch in the same sync cycle)', rf.includes('}, [repo.full_name, path, mode, branch, reloadTick, shown, syncTick]);'));
}

// ---------- P7: relative time — the "13 hours" is genuinely correct ----------
// golden-orchard's last real commit was Dec 1 20:26 CET ("Add files via
// upload", 123 commits); the screenshot was taken Dec 2 09:14 CET.
// 20:26 → 09:14 is 12h48m, which relTime rounds to 13 hours. The value
// is real — from getLatestCommit / listCommitsForPath — never faked.
{
  const realNow = Date.now;
  Date.now = () => new Date('2026-12-02T09:14:00+01:00').getTime();
  try {
    check('P7 time: Dec 1 20:26 CET → "منذ 13 ساعات" at Dec 2 09:14 CET (AR)', relTime('2026-12-01T20:26:00+01:00', 'ar') === 'منذ 13 ساعات', relTime('2026-12-01T20:26:00+01:00', 'ar'));
    check('P7 time: same instant as UTC "Z" → identical result (no timezone bug)', relTime('2026-12-01T19:26:00Z', 'ar') === 'منذ 13 ساعات', relTime('2026-12-01T19:26:00Z', 'ar'));
    check('P7 time: EN renders the same instant as "13 hours ago"', relTime('2026-12-01T20:26:00+01:00', 'en') === '13 hours ago', relTime('2026-12-01T20:26:00+01:00', 'en'));
    check('P7 time: a genuinely 3-minute-old commit renders as minutes', relTime('2026-12-02T09:11:00+01:00', 'ar') === 'منذ 3 دقائق', relTime('2026-12-02T09:11:00+01:00', 'ar'));
    check('P7 time: a just-now commit renders as "الآن"', relTime('2026-12-02T09:13:40+01:00', 'ar') === 'الآن', relTime('2026-12-02T09:13:40+01:00', 'ar'));
  } finally {
    Date.now = realNow;
  }
}

// ---------- P8: RTL file-row layout (Fix 3a) — CSS rules ----------
{
  const css = readFileSync(`${PROJ}/src/styles.css`, 'utf8');
  check('P8 row: .gh-entry-name shrink-wraps (flex: 0 1 auto)', /\.gh-entry-name\s*\{[^}]*flex:\s*0 1 auto/.test(css));
  check('P8 row: no flex:1 left on .gh-entry-name', !/\.gh-entry-name\s*\{[^}]*flex:\s*1 1 auto/.test(css));
  check('P8 row: phone date header column is 120px', /@media \(max-width: 1012px\)[\s\S]*?\.gh-table th:nth-child\(2\)\s*\{\s*width:\s*120px/.test(css));
  check('P8 row: phone date cell is 120px', /\.gh-table td\.gh-date\s*\{\s*width:\s*120px/.test(css));
  check('P8 row: name still ellipsizes (overflow hidden + nowrap)', /\.gh-entry-name\s*\{[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/.test(css));
}

// ---------- P10: rows stay visible while a reload is in flight (Fix 2b) ----------
// Found by the verify20 headless run: the optimistic folder row only
// flashed for one frame and then vanished until the confirming fetch
// resolved — both tables gated their rows on `{!loading && ...}`, so a
// reload hid the whole table including the just-created row. The gate
// must be "rows exist OR not loading", and the "…" only when there is
// genuinely nothing to show yet.
{
  const rf = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('P10 rows: hasRows is defined from the shown list', /const hasRows = shown\.length > 0;/.test(rf));
  check('P10 rows: the "…" shows only when there is nothing to show', (rf.match(/loading && !hasRows && <p className="gh-loading">/g) || []).length === 2, `occurrences=${(rf.match(/loading && !hasRows && <p className="gh-loading">/g) || []).length}`);
  check('P10 rows: no table is gated on {!loading && !error} any more', !rf.includes('{!loading && !error && ('), 'old gate still present');
  check('P10 rows: tables render when rows exist or not loading', (rf.match(/\{!error && \(hasRows \|\| !loading\) && \(/g) || []).length === 2, `occurrences=${(rf.match(/\{!error && \(hasRows \|\| !loading\) && \(/g) || []).length}`);
}

// ---------- P9: i18n parity (no new strings in round 20) ----------
{
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('P9 i18n: 536 keys EN+AR, identical sets', en.length === 536 && ar.length === 536 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST20: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
