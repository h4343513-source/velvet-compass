// Round 28 Node tests — run: node gh-verify/test28.mjs
// TWO publish fixes in publishFilesBulk (src/github.js):
//
// FIX 1 — concurrent-update tree rebuild (ChatGPT Deep Review #3
// Problem 1, VERIFIED in the round-27 code by the parent): the old
// PATCH 422/409 retry called makeCommit(retryHeadSha) with the FIXED
// finalTreeSha built from the OLD base tree (the code comment even
// said "recreate the SAME tree as a new commit on the new HEAD"). A
// concurrent write landing during the upload therefore VANISHED from
// the branch tip (still in history via the parent, but gone from the
// tip). The fresh HEAD re-read before the first commit only fixed the
// PARENT, not the tree — so even the first commit could carry a stale
// tree. Fix: whenever HEAD is found to have moved — the fresh re-read
// before the commit AND the 422/409 retry — REBUILD the tree from the
// NEW head's tree, replaying only the entries that landed (okEntries)
// with their ALREADY-CREATED blob SHAs (never re-upload blobs). The
// recreated commit contains BOTH the concurrent changes AND my files.
// Mirrors commitDelete's round-23 rebuild. Exactly one rebuild+retry
// on 422/409; if HEAD did not move, the plain 422/409 surfaces.
//
// FIX 2 — empty-tree publish 404 (proven live 2026-12-02 15:06 CET,
// screenshot 43667_3_ebhj.png): silent-ember has 167 commits on main
// but its CURRENT tree is EMPTY (the user deleted the last files).
// Publish failed with HTTP 404 on .../git/trees/main?recursive=1
// before a single blob was created. Direct probes (throwaway repos,
// deleted after): trees/main on a repo WITH commits -> 200; on a repo
// with NO commits -> 409; on a repo WITH commits but an EMPTY tree ->
// 404 (even fetching by the empty-tree SHA 4b825dc... -> 404 —
// GitHub's trees endpoint cannot fetch the empty tree object at all).
// The ref read succeeds, so the seed path never triggers; the tree
// fetch for the mode map 404s and escapes as a batch-level error.
// Fix: catch the 404 on that fetch and treat it as an EMPTY mode map
// (everything new, default mode '100644'); baseTreeSha (the
// empty-tree SHA) stays the tree batches' base_tree. Probe-proven:
// tree POST with base_tree=empty SHA -> 201, commit -> 201, PATCH ->
// 200, file visible. Only the READ fails.
// Mocked GitHub only: no network, no token, no Heroku.
import { readFileSync } from 'node:fs';
import { publishFilesBulk, EMPTY_TREE_SHA } from '../github-manager/src/github.js';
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

// ---------- Stateful mock GitHub ----------
// Models a repo as head -> tree-sha -> file list, so a rebuild can be
// checked for real: the final tree must contain BOTH the concurrent
// files (via the new base tree) AND the published files (via entries).
class MockPublish28 {
  constructor({ tree404 = false, headTreeSha = 'tree-A', patch422Once = false, patch422Always = false, moveHeadAfterRefGets = 0 } = {}) {
    this.calls = [];
    this.tree404 = tree404; // trees GET 404s (empty current tree)
    this.patch422Once = patch422Once;
    this.patch422Always = patch422Always;
    this.moveHeadAfterRefGets = moveHeadAfterRefGets; // flip state before answering this ref GET
    this.refGets = 0;
    this.head = 'headsha-A';
    // head sha -> tree sha; tree sha -> file paths in that tree.
    this.headTrees = { 'headsha-A': headTreeSha, 'headsha-B': 'tree-B' };
    this.treeFiles = { 'tree-A': ['README.md'], 'tree-B': ['README.md', 'other.txt'], [EMPTY_TREE_SHA]: [] };
    this.flipped = false;
    this.blobPosts = 0;
    this.blobBodies = [];
    this.treePosts = 0;
    this.treeBodies = [];
    this.treeShas = [];
    this.commitPosts = 0;
    this.commitBodies = [];
    this.patchAttempts = 0;
  }
  concurrentChange() {
    if (this.flipped) return;
    this.flipped = true;
    this.head = 'headsha-B'; // another writer landed: other.txt added
  }
  treePathsFor(sha) { return this.treeFiles[sha] || []; }
  finalTreePaths() {
    // The tree of the last published commit: its base's files + the
    // entries of the tree POST that produced it.
    const last = this.treeBodies[this.treeBodies.length - 1];
    if (!last) return [];
    const base = this.treePathsFor(last.base_tree || '');
    const added = (last.tree || []).map((e) => e.path);
    return [...new Set([...base, ...added])].sort();
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    this.calls.push({ method, path });
    if (method === 'GET' && path === `/repos/${REPO}`) {
      return ok(200, { full_name: REPO, default_branch: 'main' });
    }
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.refGets += 1;
      if (this.moveHeadAfterRefGets && this.refGets === this.moveHeadAfterRefGets) this.concurrentChange();
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) {
      const sha = path.split('/').pop();
      return ok(200, { tree: { sha: this.headTrees[sha] || 'tree-A' } });
    }
    if (method === 'GET' && path.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      if (this.tree404) return ok(404, { message: 'Not Found' });
      const files = this.treePathsFor(this.headTrees[this.head]);
      return ok(200, { tree: files.map((p) => ({ path: p, type: 'blob', mode: '100644', sha: `r-${p}`, size: 100 })) });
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
      const sha = `treesha-${this.treePosts}`;
      this.treeShas.push(sha);
      // Resolve the resulting file set (base files + entries) so the
      // final tree can be asserted for real, like GitHub would.
      const base = this.treePathsFor(body.base_tree || '');
      const added = (body.tree || []).map((e) => e.path);
      this.treeFiles[sha] = [...new Set([...base, ...added])];
      return ok(201, { sha });
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      this.commitPosts += 1;
      const body = JSON.parse(options.body || '{}');
      this.commitBodies.push(body);
      return ok(201, { sha: `commitsha-${this.commitPosts}` });
    }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      if (this.patch422Always) return ok(422, { message: 'Reference update failed', status: '422' });
      if (this.patch422Once && this.patchAttempts === 1) { this.concurrentChange(); return ok(422, { message: 'Reference update failed', status: '422' }); }
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head;
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) {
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
const BIG_BIN = Buffer.alloc(64, 0xff).toString('base64'); // invalid UTF-8 -> blob-POSTed

// ---------- (a) PATCH 422 retry rebuilds on the NEW base tree ----------
// The concurrent writer lands DURING the publish (first PATCH 422s
// after applying their change). The retry must rebuild the tree on
// tree-B (which carries other.txt), reuse the blob SHAs (no second
// blob POST), and publish ONE commit parented on the new HEAD.
{
  const mock = new MockPublish28({ patch422Once: true });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('proj/a.txt', 'hello a\n'), bin('proj/b.bin', BIG_BIN)];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('A1 patch-422 retry: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('A1 patch-422 retry: blob POSTed exactly ONCE (SHAs reused, never re-uploaded)', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('A1 patch-422 retry: 2 tree POSTs (initial + rebuild)', mock.treePosts === 2, `treePosts=${mock.treePosts}`);
  check('A1 patch-422 retry: initial tree built on the OLD base (tree-A)', mock.treeBodies[0]?.base_tree === 'tree-A', `base0=${mock.treeBodies[0]?.base_tree}`);
  check('A1 patch-422 retry: rebuilt tree built on the NEW base (tree-B)', mock.treeBodies[1]?.base_tree === 'tree-B', `base1=${mock.treeBodies[1]?.base_tree}`);
  check('A1 patch-422 retry: rebuilt tree carries only my entries (base carries the rest)', JSON.stringify((mock.treeBodies[1]?.tree || []).map((e) => e.path).sort()) === JSON.stringify(['proj/a.txt', 'proj/b.bin']), JSON.stringify(mock.treeBodies[1]?.tree));
  check('A1 patch-422 retry: 2 commits (stale + rebuilt)', mock.commitPosts === 2, `commits=${mock.commitPosts}`);
  check('A1 patch-422 retry: first commit parented on the OLD head', JSON.stringify(mock.commitBodies[0]?.parents) === JSON.stringify(['headsha-A']), JSON.stringify(mock.commitBodies[0]?.parents));
  check('A1 patch-422 retry: rebuilt commit parented on the NEW head', JSON.stringify(mock.commitBodies[1]?.parents) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitBodies[1]?.parents));
  check('A1 patch-422 retry: rebuilt commit points at the REBUILT tree (not the stale one)', mock.commitBodies[1]?.tree === 'treesha-2' && mock.commitBodies[0]?.tree === 'treesha-1', `trees=${mock.commitBodies.map((c) => c.tree).join(',')}`);
  check('A1 patch-422 retry: PATCH attempted exactly twice', mock.patchAttempts === 2, `patches=${mock.patchAttempts}`);
  check('A1 patch-422 retry: final tree contains the concurrent file AND my files', JSON.stringify(mock.finalTreePaths()) === JSON.stringify(['README.md', 'other.txt', 'proj/a.txt', 'proj/b.bin']), JSON.stringify(mock.finalTreePaths()));
}

// ---------- (b) Fresh HEAD re-read finds a moved HEAD ----------
// HEAD moves between the initial tree build and the fresh re-read
// (2nd ref GET). The FIRST commit must already be built on the new
// base — exactly 1 commit, parented on the new HEAD, concurrent file
// preserved, blobs posted once.
{
  const mock = new MockPublish28({ moveHeadAfterRefGets: 2 });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('proj/a.txt', 'hello a\n'), bin('proj/b.bin', BIG_BIN)];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('B1 fresh-head moved: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('B1 fresh-head moved: blob POSTed exactly ONCE', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('B1 fresh-head moved: 2 tree POSTs (initial + rebuild before first commit)', mock.treePosts === 2, `treePosts=${mock.treePosts}`);
  check('B1 fresh-head moved: initial tree on OLD base, rebuilt on NEW base', mock.treeBodies[0]?.base_tree === 'tree-A' && mock.treeBodies[1]?.base_tree === 'tree-B', `bases=${mock.treeBodies.map((b) => b.base_tree).join(',')}`);
  check('B1 fresh-head moved: exactly ONE commit (no 422 path taken)', mock.commitPosts === 1, `commits=${mock.commitPosts}`);
  check('B1 fresh-head moved: the one commit is parented on the NEW head', JSON.stringify(mock.commitBodies[0]?.parents) === JSON.stringify(['headsha-B']), JSON.stringify(mock.commitBodies[0]?.parents));
  check('B1 fresh-head moved: the one commit points at the REBUILT tree', mock.commitBodies[0]?.tree === 'treesha-2', `tree=${mock.commitBodies[0]?.tree}`);
  check('B1 fresh-head moved: PATCH attempted exactly once', mock.patchAttempts === 1, `patches=${mock.patchAttempts}`);
  check('B1 fresh-head moved: final tree contains the concurrent file AND my files', JSON.stringify(mock.finalTreePaths()) === JSON.stringify(['README.md', 'other.txt', 'proj/a.txt', 'proj/b.bin']), JSON.stringify(mock.finalTreePaths()));
}

// ---------- (c) Publish into a repo with an EMPTY tree ----------
// silent-ember's exact state: head exists, commits exist, but the
// current tree is empty — GitHub's trees GET 404s. The publish must
// succeed: mode map empty (default mode), tree batches on the
// empty-tree SHA, 1 commit + 1 PATCH.
{
  const mock = new MockPublish28({ tree404: true, headTreeSha: EMPTY_TREE_SHA });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('proj/a.txt', 'hello a\n'), txt('proj/b.txt', 'hello b\n')];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('C1 empty tree: publish succeeds, all files ok (no 404 escape)', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('C1 empty tree: exactly 1 tree POST', mock.treePosts === 1, `treePosts=${mock.treePosts}`);
  check('C1 empty tree: tree POST built on the empty-tree SHA', mock.treeBodies[0]?.base_tree === EMPTY_TREE_SHA, `base=${mock.treeBodies[0]?.base_tree}`);
  check('C1 empty tree: entries use the default mode (no mode map to read)', (mock.treeBodies[0]?.tree || []).every((e) => e.mode === '100644'), JSON.stringify(mock.treeBodies[0]?.tree));
  check('C1 empty tree: 1 commit + 1 PATCH', mock.commitPosts === 1 && mock.patchAttempts === 1, `commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('C1 empty tree: final tree contains my files', JSON.stringify(mock.finalTreePaths()) === JSON.stringify(['proj/a.txt', 'proj/b.txt']), JSON.stringify(mock.finalTreePaths()));
}

// ---------- (d) HEAD genuinely unmoved on 422: plain error, no second commit ----------
{
  const mock = new MockPublish28({ patch422Always: true });
  globalThis.fetch = mock.fetch.bind(mock);
  let err = null;
  try { await publishFilesBulk(pubOpts(mock, [txt('proj/a.txt', 'hello a\n')])); } catch (e) { err = e; }
  check('D1 unmoved 422: publish throws (no silent success)', !!err, 'no error thrown');
  check('D1 unmoved 422: error is the plain 422 with its path (never no_write_access)', err?.status === 422 && err?.code !== 'no_write_access' && (err?.message || '').includes('/git/refs/heads/main'), `code=${err?.code} status=${err?.status} msg=${err?.message || ''}`);
  check('D1 unmoved 422: exactly ONE commit (no rebuild without a move)', mock.commitPosts === 1, `commits=${mock.commitPosts}`);
  check('D1 unmoved 422: PATCH attempted exactly once (422 is final)', mock.patchAttempts === 1, `patches=${mock.patchAttempts}`);
  check('D1 unmoved 422: no rebuild tree POST (only the initial build)', mock.treePosts === 1, `treePosts=${mock.treePosts}`);
}

// ---------- (e) Regression: no-move publish is unchanged ----------
{
  const mock = new MockPublish28({});
  globalThis.fetch = mock.fetch.bind(mock);
  const files = [txt('proj/a.txt', 'hello a\n'), bin('proj/b.bin', BIG_BIN)];
  let results = null; let err = null;
  try { results = await publishFilesBulk(pubOpts(mock, files)); } catch (e) { err = e; }
  check('E1 no-move: publish succeeds, all files ok', !!results && !err && results.every((r) => r.ok), `err=${err?.message || ''}`);
  check('E1 no-move: exactly 1 tree POST on the original base', mock.treePosts === 1 && mock.treeBodies[0]?.base_tree === 'tree-A', `treePosts=${mock.treePosts} base=${mock.treeBodies[0]?.base_tree}`);
  check('E1 no-move: 1 commit parented on the original head', mock.commitPosts === 1 && JSON.stringify(mock.commitBodies[0]?.parents) === JSON.stringify(['headsha-A']), `commits=${mock.commitPosts}`);
  check('E1 no-move: 1 PATCH, blob posted once', mock.patchAttempts === 1 && mock.blobPosts === 1, `patches=${mock.patchAttempts} blobs=${mock.blobPosts}`);
}

// ---------- Source guards + version + i18n ----------
{
  const src = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 rebuild: fresh-head path replays okEntries on the new base', src.includes('postTreeBatches(okEntries, newBase, false)'), 'fresh-head rebuild present');
  check('S1 rebuild: both rebuild paths replay okEntries on newBase (unified rebuildAndRetryMove)', (src.match(/postTreeBatches\(okEntries, newBase, false\)/g) || []).length === 2, `occurrences=${(src.match(/postTreeBatches\(okEntries, newBase, false\)/g) || []).length}`);
  check('S1 rebuild: makeCommit takes the tree explicitly (no fixed finalTreeSha)', src.includes('const makeCommit = (parentSha, treeSha) =>'), 'explicit tree param present');
  check('S1 rebuild: the old "recreate the SAME tree" instruction is gone as an instruction', !src.includes('recreate the SAME tree as a new commit on the new HEAD, and'), 'old instruction gone');
  check('S1 empty-tree: mode-map fetch catches the 404 as an empty map', src.includes('if (e?.status === 404) tree = null;'), '404 catch present');
  check('S1 empty-tree: truncated guard tolerates a null tree', src.includes('if (tree && !tree.truncated)'), 'null-tolerant guard present');
  check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
  const en = Object.keys(STR.en).sort();
  const ar = Object.keys(STR.ar).sort();
  const missing = en.filter((k) => !STR.ar[k]);
  const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (no new keys in round 28)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

console.log(`\nTEST28: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
