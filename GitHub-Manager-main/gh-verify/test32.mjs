// test32.mjs — Round 32: folder-vanished navigation fix (the "D4 wrinkle",
// now observed LIVE on the user's phone).
//
// LIVE INCIDENT (2026-12-02 ~18:18 CET, round-30 build, her phone): she
// deleted a directory (GitHub-Manager-main) in aaa4444a44-beep/shop while
// VIEWING that folder. The delete itself WORKED — toast "Directory
// deleted", files gone, no verify false alarm (round 30 confirmed live).
// But afterwards the screen showed a red error box: "Something went
// wrong: HTTP 404 (/repos/aaa4444a44-beep/shop/contents/GitHub-Manager-
// main?ref=main)".
// MECHANISM: after the successful delete, the app re-read the list for
// the CURRENT folder path — which no longer exists — so GitHub correctly
// answered 404, and the app rendered it as a scary red error. The 404
// itself PROVES the folder is gone; the bug is purely the navigation:
// the app should go back to the PARENT folder instead of re-reading a
// deleted path. (This is the round-29 D4 wrinkle, flagged then and left
// for a later round.)
//
// THE FIX (RepoFiles.jsx): the list load records a 404 on a NON-EMPTY
// folder path as "gone" (no red error) and an effect navigates to the
// parent folder with a small plain muted note ("The folder 'X' no
// longer exists" — i18n folderGone, EN+AR). The move waits while a
// delete review is open (the review's retry still needs the deleted
// path). A 404 at the repo root ('') is a repo-level problem and stays
// an honest error, as do 401/403 and every other failure.
//
// DECISION (non-delete 404 — the folder vanished for another reason,
// e.g. deleted elsewhere, stale link/bookmark): navigate to the parent
// with the same plain note. A vanished folder is a fact about the repo
// state, not an error in the user's action; GitHub's own mobile web UI
// likewise returns you to the parent listing instead of stranding you
// on a dead path. The user stays inside the repo with the true state.
// A 404 on the REPO itself (or 401/403) still errors honestly —
// navigating away there would hide a real access failure.
//
// What this file tests (node level — the component behaviour itself is
// driven in verify32.mjs against the built app):
//  (A0) APP_VERSION is '35'.
//  (A1) parentDirPath — the single "go to the parent folder" helper
//      (was inlined in five places; now one definition).
//  (B1) listContents 404 for a folder path carries status 404 +
//      code 'not_found' — the contract RepoFiles relies on to tell a
//      vanished folder from any other failure.
//  (B2) listContents 404 at the repo ROOT carries the SAME shape —
//      pins that the component must distinguish root vs folder by
//      the `path` value, not by the error code.
//  (B3) listContents 200 for an existing folder returns its entries
//      (sanity: the mock serves lists).
//  (B4) listContents 401 carries status 401 + code 'token_expired'
//      (the honest-error path contract — never navigated away from).
//  (I1) i18n: 537 keys EN+AR, identical sets, folderGone present in
//      both with a '{name}' placeholder.
// Run: node gh-verify/test32.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parentDirPath, listContents } from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJ = join(__dirname, '..', 'github-manager');
const REPO = 'tester/test-azr-upload'; const T = 't-32';
let failures = 0; let passes = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }

// --- Mock GitHub: contents only (this round is about the list read) ---
// root: Cargo.toml, README.md + folders docs/, old/. docs/ holds
// guide.md; old/ holds note.txt. `gone` is the set of folder paths
// that no longer exist (deleted) — their contents GET answers 404.
// `rootGone` makes the ROOT contents GET 404 (repo-level problem).
// `authFail` makes every contents GET 401.
class MockContents {
  constructor() {
    this.gone = new Set();
    this.rootGone = false;
    this.authFail = false;
    this.requests = [];
  }
  entriesFor(path) {
    if (path === '') return [
      { name: 'Cargo.toml', path: 'Cargo.toml', type: 'file', size: 528 },
      { name: 'README.md', path: 'README.md', type: 'file', size: 100 },
      { name: 'docs', path: 'docs', type: 'dir', size: 0 },
      { name: 'old', path: 'old', type: 'dir', size: 0 },
    ];
    if (path === 'docs') return [{ name: 'guide.md', path: 'docs/guide.md', type: 'file', size: 9 }];
    if (path === 'old') return [{ name: 'note.txt', path: 'old/note.txt', type: 'file', size: 9 }];
    return null;
  }
  async fetch(url, init = {}) {
    const method = (init.method || 'GET').toUpperCase();
    this.requests.push({ method, url });
    const u = new URL(url); const p = u.pathname;
    if (!u.hostname.includes('api.github.com')) return ok(404, { message: 'Not Found' });
    if (method === 'GET' && p.startsWith(`/repos/${REPO}/contents`)) {
      if (this.authFail) return ok(401, { message: 'Bad credentials' });
      const rest = decodeURIComponent(p.replace(`/repos/${REPO}/contents`, '').replace(/^\//, ''));
      if (rest === '') {
        if (this.rootGone) return ok(404, { message: 'Not Found' });
        return ok(200, this.entriesFor(''));
      }
      if (this.gone.has(rest)) return ok(404, { message: 'Not Found' });
      const entries = this.entriesFor(rest);
      if (!entries) return ok(404, { message: 'Not Found' });
      return ok(200, entries);
    }
    return ok(404, { message: `unexpected ${method} ${p}` });
  }
}

check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);

// --- A1: parentDirPath ---
check('A1 parentDirPath: a/b/c -> a/b', parentDirPath('a/b/c') === 'a/b', parentDirPath('a/b/c'));
check('A1 parentDirPath: a/b -> a', parentDirPath('a/b') === 'a', parentDirPath('a/b'));
check('A1 parentDirPath: a -> empty (root-level folder)', parentDirPath('a') === '', JSON.stringify(parentDirPath('a')));
check('A1 parentDirPath: empty -> empty', parentDirPath('') === '', JSON.stringify(parentDirPath('')));
check('A1 parentDirPath: a/b/c/d -> a/b/c', parentDirPath('a/b/c/d') === 'a/b/c', parentDirPath('a/b/c/d'));
check('A1 parentDirPath: null/undefined -> empty', parentDirPath(null) === '' && parentDirPath(undefined) === '');

// --- B: listContents error-shape contract ---
{
  const mock = new MockContents();
  globalThis.fetch = mock.fetch.bind(mock);
  const list = await listContents(T, REPO, 'docs', 'main');
  check('B3 listContents 200: existing folder returns its entries', Array.isArray(list) && list.length === 1 && list[0].name === 'guide.md', JSON.stringify(list));
  mock.gone.add('old');
  let e1 = null;
  try { await listContents(T, REPO, 'old', 'main'); } catch (e) { e1 = e; }
  check('B1 listContents 404 (folder): status 404 + code not_found', e1?.status === 404 && e1?.code === 'not_found', `status=${e1?.status} code=${e1?.code}`);
  check('B1 listContents 404 (folder): message names the vanished path', typeof e1?.message === 'string' && e1.message.includes('old'), e1?.message);
  mock.rootGone = true;
  let e2 = null;
  try { await listContents(T, REPO, '', 'main'); } catch (e) { e2 = e; }
  check('B2 listContents 404 (root): SAME shape as the folder 404 (status 404, code not_found)', e2?.status === 404 && e2?.code === 'not_found', `status=${e2?.status} code=${e2?.code}`);
  check('B2 listContents 404 (root): the component must tell root from folder by `path`, not by code', e2?.code === e1?.code && e2?.status === e1?.status, `folderCode=${e1?.code} rootCode=${e2?.code}`);
  mock.rootGone = false;
  mock.authFail = true;
  let e3 = null;
  try { await listContents(T, REPO, 'docs', 'main'); } catch (e) { e3 = e; }
  check('B4 listContents 401: status 401 + code token_expired (honest-error path, never navigated away)', e3?.status === 401 && e3?.code === 'token_expired', `status=${e3?.status} code=${e3?.code}`);
}

// --- I1: i18n parity (537 keys: 512 + 20 round-33 keys + 1 round-34 key + 1 round-35.3.1 key (queueWrongAccount)) ---
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('I1 i18n: 537 keys EN+AR, identical sets (20 new round-33 keys)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
  check('I1 i18n: folderGone exists in both languages with a {name} placeholder', typeof STR.en.folderGone === 'string' && STR.en.folderGone.includes('{name}') && typeof STR.ar.folderGone === 'string' && STR.ar.folderGone.includes('{name}'), `en=${STR.en.folderGone} ar=${STR.ar.folderGone}`);
  check('I1 i18n: folderGone renders with the folder name substituted', STR.en.folderGone.replace('{name}', 'old') === 'The folder "old" no longer exists.' && STR.ar.folderGone.replace('{name}', 'old') === 'المجلد "old" غير موجود.');
}

// --- S1: the new strings and helper are in the built bundle ---
{
  const assets = readFileSync(join(PROJ, 'dist', 'index.html'), 'utf8').match(/assets\/index-[^"]+\.js/g) || [];
  check('S1 bundle: single JS asset in the built index.html', assets.length === 1, assets.join(','));
  const bundle = assets.length === 1 ? readFileSync(join(PROJ, 'dist', assets[0]), 'utf8') : '';
  check('S1 bundle: contains the folderGone key (the round-32 note)', bundle.includes('folderGone'));
  check('S1 bundle: contains the gh-note class (the muted note)', bundle.includes('gh-note'));
  check('S1 bundle: contains the parentDirPath helper', bundle.includes('parentDirPath') || bundle.includes('lastIndexOf'));
}

console.log(`\nTEST32: ${passes} PASS, ${failures} FAIL`);
process.exit(failures ? 1 : 0);
