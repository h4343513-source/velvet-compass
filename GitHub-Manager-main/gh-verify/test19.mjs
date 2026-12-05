// Round 19 Node tests — run: node test19.mjs
// "Fix all of these" bundle: (1) home repo-grid layout (minmax tracks,
// min-width:0, RTL name padding), (2) binary/ZIP file viewer (bytes-based
// detection, GitHub-like binary screen), (3) folder-delete 422 retry with
// fresh HEAD, (4) empty-tree delete via the well-known empty-tree SHA
// (round 25: the sequential Contents-API fallback is gone), (5) stale openFile
// coupling, (6) delete success feedback (silent refresh + optimistic
// hiding). Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  commitDelete, getDeletePlan, getFileText, ghFetch,
  isBinaryBytes, isZipBytes, isBinaryText, isZipText, extractZip,
  EMPTY_TREE_SHA,
} from '../github-manager/src/github.js';
import { STR } from '../github-manager/src/i18n.js';
import { projectDir } from './paths.mjs';

const require = createRequire(import.meta.url);
const JSZip = require('../github-manager/node_modules/jszip');

const REPO = 'tester/test-azr-upload';
const PROJ = projectDir();
let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}
const ok = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
const b64 = (s) => Buffer.from(s).toString('base64');
const b64bytes = (u8) => Buffer.from(u8).toString('base64');

// ---------- N1: grid CSS rules (Fix 1) ----------
{
  const css = readFileSync(`${PROJ}/src/styles.css`, 'utf8');
  check('N1 grid: .repo-list uses repeat(2, minmax(0, 1fr))', /\.repo-list\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/.test(css));
  check('N1 grid: 3-col rule uses repeat(3, minmax(0, 1fr))', /\.repo-list-grid\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/.test(css));
  check('N1 grid: .repo-card has min-width: 0', /\.repo-card\s*\{[^}]*min-width:\s*0/.test(css));
  check('N1 grid: RTL name reserves the menu side (padding-left 40px)', /\[dir="rtl"\]\s*\.repo-name\s*\{\s*padding-left:\s*40px/.test(css));
  check('N1 grid: RTL list name reserves the menu side (padding-left 48px)', /\[dir="rtl"\]\s*\.repo-list-list\s*\.repo-name\s*\{\s*padding-left:\s*48px/.test(css));
  check('N1 grid: repo-list rules have no bare 1fr tracks left', !/\.repo-list\s*\{[^}]*grid-template-columns:\s*1fr 1fr;/.test(css) && !/\.repo-list-grid\s*\{\s*grid-template-columns:\s*repeat\(3,\s*1fr\)/.test(css));
}

// ---------- N2: binary detection from bytes (Fix 2) ----------
const zipBytes = new Uint8Array([
  0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00,
  0x53, 0x63, 0x73, 0x2d, 0x6d, 0x61, 0x69, 0x6e, 0x2f, // "Scs-main/"
]);
const textBytes = new TextEncoder().encode('[workspace]\nname = "azr"\n');
{
  check('N2 bytes: ZIP bytes are binary (NUL in header)', isBinaryBytes(zipBytes) === true);
  check('N2 bytes: ZIP bytes detected as ZIP', isZipBytes(zipBytes) === true);
  check('N2 bytes: text bytes are NOT binary', isBinaryBytes(textBytes) === false);
  check('N2 bytes: text bytes are NOT a ZIP', isZipBytes(textBytes) === false);
  check('N2 bytes: empty input is not binary', isBinaryBytes(new Uint8Array(0)) === false);
  check('N2 text: NUL in a string is binary', isBinaryText('a\0b') === true);
  check('N2 text: plain string is not binary', isBinaryText('hello\n') === false);
  check('N2 text: PK header string is a ZIP', isZipText('PK\x03\x04garbage') === true);
  check('N2 text: plain string is not a ZIP', isZipText('hello') === false);
}

// Real ZIP built with JSZip (the same library the app uses): detection +
// extract round-trip.
{
  const zip = new JSZip();
  zip.file('Scs-main/notes.txt', 'web: npm start\n');
  zip.file('Scs-main/arial.ttf', new Uint8Array([0, 1, 0, 0, 0, 12, 0, 128, 0, 3, 0, 64]));
  const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
  check('N2 real zip: JSZip output is binary', isBinaryBytes(bytes) === true);
  check('N2 real zip: JSZip output detected as ZIP', isZipBytes(bytes) === true);
  const out = await extractZip(new Blob([bytes], { type: 'application/zip' }));
  check('N2 real zip: extractZip returns both files', out.length === 2 && out.some((f) => f.name === 'Scs-main/notes.txt') && out.some((f) => f.name === 'Scs-main/arial.ttf'), JSON.stringify(out.map((f) => f.name)));
  check('N2 real zip: extracted text file keeps text', out.find((f) => f.name === 'Scs-main/notes.txt')?.text === 'web: npm start\n');
  check('N2 real zip: extracted binary file is marked binary', out.find((f) => f.name === 'Scs-main/arial.ttf')?.binary === true);
}

// getFileText: binary files come back with binary/isZip/rawBase64 and NO text.
{
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/contents/Scs-main.zip')) {
      return ok(200, { type: 'file', content: b64bytes(zipBytes), sha: 'z1', size: zipBytes.length, download_url: 'https://x/z', html_url: 'https://x/z' });
    }
    if (u.pathname.endsWith('/contents/Cargo.toml')) {
      return ok(200, { type: 'file', content: b64('[workspace]\n'), sha: 'c1', size: 13, download_url: 'https://x/c', html_url: 'https://x/c' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const z = await getFileText('test-token', REPO, 'Scs-main.zip', 'main');
  check('N2 getFileText: ZIP is binary', z.binary === true);
  check('N2 getFileText: ZIP isZip', z.isZip === true);
  check('N2 getFileText: ZIP text is empty (no garbage rendered)', z.text === '');
  check('N2 getFileText: ZIP rawBase64 kept for download', typeof z.rawBase64 === 'string' && z.rawBase64.length > 0);
  const c = await getFileText('test-token', REPO, 'Cargo.toml', 'main');
  check('N2 getFileText: text file is NOT binary', c.binary === false && c.isZip === false);
  check('N2 getFileText: text file keeps its text', c.text === '[workspace]\n');
}

// ---------- Mock for commitDelete flows (Fixes 3 + 4) ----------
// Stateful mock: HEAD can move between reads; PATCH 422 behaviour is
// configurable; the tree can hold one file (empty-tree case) or two.
class MockGitHub19 {
  constructor({ treePaths = ['Cargo.toml', 'README.md'], patch422First = false, patch422Always = false } = {}) {
    this.calls = [];
    this.treePaths = treePaths;
    this.patch422First = patch422First;
    this.patch422Always = patch422Always;
    this.head = 'headsha-A';
    this.patchAttempts = 0;
    this.commitParents = [];
    this.commitTrees = [];
    this.treePosts = 0;
    this.contentsDeletes = [];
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
      this.commitTrees.push(body.tree);
      return ok(201, { sha: `commitsha-${this.commitParents.length}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      if (this.patch422Always) return ok(422, { message: 'Validation Failed' });
      if (this.patch422First && this.patchAttempts === 1) {
        this.head = 'headsha-B'; // HEAD moved while the first commit was built
        return ok(422, { message: 'Validation Failed' });
      }
      // Round 25: a successful PATCH moves the ref to the new commit
      // (as real GitHub does) so commitDelete's verification reads it back.
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'DELETE' && path.includes('/contents/')) {
      const body = JSON.parse(options.body || '{}');
      this.contentsDeletes.push({ path, body });
      return ok(200, { commit: { sha: `contents-commit-${this.contentsDeletes.length}` } });
    }
    return ok(404, { message: 'Not Found' });
  }
}

// N3: PATCH 422 with a moved HEAD → re-read HEAD, recreate the commit on
// the new HEAD, retry the PATCH once, succeed.
{
  const mock = new MockGitHub19({ treePaths: ['Scs-main/Procfile', 'Scs-main/arial.ttf', 'README.md'], patch422First: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths: ['Scs-main/Procfile', 'Scs-main/arial.ttf'], message: 'Delete Scs-main', demoTree: null });
  } catch (e) { err = e; }
  check('N3 422-retry: delete succeeds after the retry', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('N3 422-retry: PATCH attempted exactly twice', mock.patchAttempts === 2, `attempts=${mock.patchAttempts}`);
  check('N3 422-retry: second commit parented on the NEW head', JSON.stringify(mock.commitParents[1]) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitParents));
  check('N3 422-retry: first commit parented on the OLD head', JSON.stringify(mock.commitParents[0]) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitParents));
  check('N3 422-retry: tree fetched by head SHA, not branch name', mock.calls.some((c) => c.method === 'GET' && c.path.includes('/git/trees/headsha-')), JSON.stringify(mock.calls.filter((c) => c.path.includes('/git/trees/')).map((c) => c.path)));
}

// N4: PATCH 422 with HEAD unmoved → the 422 is real: exactly one PATCH
// attempt, plain error naming the path, never no_write_access.
{
  const mock = new MockGitHub19({ patch422Always: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await commitDelete({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths: ['Cargo.toml'], message: 'Delete Cargo.toml', demoTree: null });
  } catch (e) { err = e; }
  check('N4 422-no-move: delete throws', !!err, `err=${err?.message || ''}`);
  check('N4 422-no-move: status is 422', err?.status === 422, `status=${err?.status}`);
  check('N4 422-no-move: not mislabelled no_write_access', err?.code !== 'no_write_access', `code=${err?.code}`);
  check('N4 422-no-move: message names the ref path', String(err?.message || '').includes('/git/refs/heads/main'), err?.message || '');
  check('N4 422-no-move: PATCH attempted exactly once (no retry loop)', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('N4 422-no-move: only one commit created', mock.commitParents.length === 1, `commits=${mock.commitParents.length}`);
}

// N5 (round 25, REPLACES the old Contents fallback): deleting the
// repo's LAST file goes through the Git Data API on the well-known
// empty-tree SHA — one commit, one PATCH, zero Contents DELETEs.
// Probe-proven 2026-12-02: POST /git/trees {"tree": []} → 422, but a
// commit on 4b825dc… → 201 and the ref move → 200.
{
  const mock = new MockGitHub19({ treePaths: ['Cargo.toml'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths: ['Cargo.toml'], message: 'Delete Cargo.toml', demoTree: null });
  } catch (e) { err = e; }
  check('N5 empty-tree: delete succeeds', !!sha && !err, `sha=${sha} err=${err?.message || ''}`);
  check('N5 empty-tree: zero POST /git/trees', mock.treePosts === 0, `treePosts=${mock.treePosts}`);
  check('N5 empty-tree: exactly one commit, on the empty-tree SHA', mock.commitParents.length === 1 && mock.commitTrees[0] === EMPTY_TREE_SHA, `commits=${mock.commitParents.length} tree=${mock.commitTrees[0]}`);
  check('N5 empty-tree: exactly one PATCH', mock.patchAttempts === 1, `attempts=${mock.patchAttempts}`);
  check('N5 empty-tree: zero Contents DELETEs (no sequential fallback)', mock.contentsDeletes.length === 0, JSON.stringify(mock.contentsDeletes));
}

// N5b: non-empty repo still uses the Git Data API (fallback must not leak).
{
  const mock = new MockGitHub19({ treePaths: ['Cargo.toml', 'README.md'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let sha = null; let err = null;
  try {
    sha = await commitDelete({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths: ['Cargo.toml'], message: 'Delete Cargo.toml', demoTree: null });
  } catch (e) { err = e; }
  check('N5b non-empty: delete succeeds via Git Data API', !!sha && !err && mock.treePosts === 1 && mock.contentsDeletes.length === 0, `sha=${sha} trees=${mock.treePosts} contentsDeletes=${mock.contentsDeletes.length}`);
}

// N6: early plain error — a path missing from the tree fails BEFORE any
// write, naming the path and branch, code not_found.
{
  const mock = new MockGitHub19({ treePaths: ['Cargo.toml'] });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try {
    await commitDelete({ mode: 'real', token: 'test-token', repo: REPO, branch: 'main', paths: ['Scs-main/bot.py'], message: 'Delete bot.py', demoTree: null });
  } catch (e) { err = e; }
  check('N6 missing path: throws before any write', !!err, `err=${err?.message || ''}`);
  // Round 23: at COMMIT time a missing target is "already deleted"
  // (the target vanished between the review opening and the commit) —
  // a plain done-state, never a 422. The review-time pre-flight
  // (getDeletePlan, below) still reports not_found.
  check('N6 missing path: code is already_deleted', err?.code === 'already_deleted', `code=${err?.code}`);
  check('N6 missing path: message names path + branch', String(err?.message || '').includes('Scs-main/bot.py') && String(err?.message || '').includes('(branch main)'), err?.message || '');
  check('N6 missing path: zero writes attempted', mock.treePosts === 0 && mock.patchAttempts === 0 && mock.contentsDeletes.length === 0, `trees=${mock.treePosts} patches=${mock.patchAttempts} deletes=${mock.contentsDeletes.length}`);
  // Same check through getDeletePlan (the review's own pre-flight).
  let planErr = null;
  try { await getDeletePlan({ mode: 'real', token: 'test-token', repo: REPO, path: 'Scs-main/bot.py', branch: 'main', demoTree: null }); } catch (e) { planErr = e; }
  check('N6 getDeletePlan: missing target throws not_found', planErr?.code === 'not_found' && String(planErr?.message || '').includes('Scs-main/bot.py'), `code=${planErr?.code} msg=${planErr?.message || ''}`);
}

// ---------- N7: stale-openFile wiring (Fix 5) — source-level guards ----------
// React state logic cannot run in Node; these checks pin the wiring that
// the headless suite exercises end to end, so a future edit cannot
// silently reintroduce the stale-target hole.
{
  const app = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  const fv = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  const rf = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('N7 stale: deleteRepoAction clears the open file', /const deleteRepoAction[\s\S]*?setOpenFile\(null\)/.test(app));
  check('N7 stale: openFile carries its repo when opened', (app.match(/repo: (r\.full_name|repo\.full_name)/g) || []).length >= 3, `sites=${(app.match(/repo: (r\.full_name|repo\.full_name)/g) || []).length}`);
  check('N7 stale: viewer only renders when its repo matches', app.includes('(!openFile.repo || openFile.repo === repo.full_name)'));
  check('N7 stale: session-place restore validates against the fetched repo list', app.includes("list.find((x) => x.full_name === place.repo)"));
  check('N7 stale: FileViewer delete commits the PLAN paths, not the raw entry', fv.includes('plan.files.map((f) => f.path)') && !fv.includes('paths: [entry.path]'));
  check('N7 stale: RepoFiles hides just-deleted paths optimistically', rf.includes('hiddenPaths.includes(e.path)'));
  check('N7 stale: App refresh has a silent option (no toast clobber)', app.includes('opts.silent'));
}

// ---------- N8: i18n parity with the 5 new binary-viewer keys (Fix 2) ----------
{
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('N8 i18n: 536 keys EN+AR, identical sets', en.length === 536 && ar.length === 536 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  for (const k of ['viewRaw', 'extractHere', 'binaryFileTitle', 'binaryFileNotice', 'binaryZipNotice']) {
    check(`N8 i18n: key ${k} exists in EN + AR`, typeof STR.en[k] === 'string' && typeof STR.ar[k] === 'string');
  }
}

console.log(`\nTEST19: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
