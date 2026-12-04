// Round 16 Node tests — run with: node test16.mjs
// Covers: formatRepoSize ("0 B" bug), 401 fail-fast (round 14),
// inline-content bulk upload (round 15), write-404 on delete commit
// (round 14), i18n parity, emoji scan, staging-from-overlay fix.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatRepoSize, formatSize, publishFilesBulk, commitDelete,
} from './src/github.js';
import { STR } from './src/i18n.js';

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name} ${extra}`); }
}

// ---------- 1. formatRepoSize: sub-KB repos must never show "0 B" ----------
check('size 0 -> "<1 KB"', formatRepoSize(0) === '<1 KB', formatRepoSize(0));
check('size undefined -> "<1 KB"', formatRepoSize(undefined) === '<1 KB');
check('size null -> "<1 KB"', formatRepoSize(null) === '<1 KB');
check('size 1 KB -> "1 KB"', formatRepoSize(1) === '1 KB', formatRepoSize(1));
check('size 251 KB -> "251 KB"', formatRepoSize(251) === '251 KB', formatRepoSize(251));
check('size 1740 KB -> "1.7 MB"', formatRepoSize(1740) === '1.7 MB', formatRepoSize(1740));
check('size 1024 KB -> "1.0 MB"', formatRepoSize(1024) === '1.0 MB', formatRepoSize(1024));
check('formatSize 528 B', formatSize(528) === '528 B', formatSize(528));
check('formatSize 0 B stays "0 B" for file sizes', formatSize(0) === '0 B');

// ---------- mocked fetch for the API tests ----------
const API = 'https://api.github.com';
function mockFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const path = String(url).replace(API, '');
    calls.push({ method, path, body: opts.body ? JSON.parse(opts.body) : null });
    const key = `${method} ${path}`;
    const route = routes[key] || routes[`${method} *`] || routes['*'];
    if (!route) return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
    const res = typeof route === 'function' ? route({ method, path, body: opts.body ? JSON.parse(opts.body) : null }) : route;
    return { ok: res.status < 300, status: res.status, json: async () => res.body ?? {} };
  };
  return calls;
}
const ok = (body) => ({ status: 200, body });
const err = (status) => ({ status, body: { message: 'x' } });

const repoInfo = { full_name: 'tester/golden-orchard', default_branch: 'main' };
const textFiles = [
  { target: 'a.txt', name: 'a.txt', text: 'hello\n', size: 6, status: 'new' },
  { target: 'b.txt', name: 'b.txt', text: 'world\n', size: 6, status: 'new' },
];

// ---------- 2. 401 fail-fast (round 14): pre-flight 401 aborts, 0 blobs ----------
{
  const calls = mockFetch({ 'GET /repos/tester/golden-orchard': err(401) });
  let caught = null;
  try {
    await publishFilesBulk({ mode: 'real', token: 'bad', repo: 'tester/golden-orchard', branch: 'main', message: 'Add files via upload', files: textFiles });
  } catch (e) { caught = e; }
  check('401 pre-flight throws token_expired', caught?.code === 'token_expired', caught?.code);
  check('401 pre-flight makes 0 blob POSTs', !calls.some((c) => c.method === 'POST' && c.path.endsWith('/git/blobs')));
  check('401 pre-flight makes 0 tree POSTs', !calls.some((c) => c.method === 'POST' && c.path.endsWith('/git/trees')));
  check('401 pre-flight makes exactly 1 request', calls.length === 1, `calls=${calls.length}`);
}

// ---------- 3. Inline content (round 15): text files, 0 blob POSTs, 1 commit + 1 ref ----------
{
  const calls = mockFetch({
    'GET /repos/tester/golden-orchard': ok(repoInfo),
    'GET /repos/tester/golden-orchard/git/ref/heads/main': ok({ object: { sha: 'headsha' } }),
    'GET /repos/tester/golden-orchard/git/commits/headsha': ok({ tree: { sha: 'basetree' } }),
    'GET /repos/tester/golden-orchard/git/trees/baserev': ok({ tree: [] }),
    'POST /repos/tester/golden-orchard/git/trees': ok({ sha: 'newtree' }),
    'POST /repos/tester/golden-orchard/git/commits': ok({ sha: 'newcommit' }),
    'PATCH /repos/tester/golden-orchard/git/refs/heads/main': ok({}),
  });
  // listTreeRecursive calls GET .../git/trees/<branch>?recursive=1 — catch-all for it
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/git/trees/') && u.includes('?recursive=1')) return { ok: true, status: 200, json: async () => ({ tree: [] }) };
    return origFetch(url, opts);
  };
  const results = await publishFilesBulk({ mode: 'real', token: 'good', repo: 'tester/golden-orchard', branch: 'main', message: 'Add files via upload', files: textFiles });
  check('inline publish returns ok for both files', results.length === 2 && results.every((r) => r.ok));
  const treePost = calls.find((c) => c.method === 'POST' && c.path.endsWith('/git/trees'));
  check('tree POST carries inline content for text files', !!treePost && treePost.body.tree.every((e) => typeof e.content === 'string'), JSON.stringify(treePost?.body?.tree));
  check('inline publish makes 0 blob POSTs', !calls.some((c) => c.method === 'POST' && c.path.endsWith('/git/blobs')));
  check('inline publish makes exactly 1 commit POST', calls.filter((c) => c.method === 'POST' && c.path.endsWith('/git/commits')).length === 1);
  check('inline publish makes exactly 1 ref PATCH', calls.filter((c) => c.method === 'PATCH').length === 1);
}

// ---------- 4. Write-404 on delete commit (round 14): typed no_write_access, no ref move ----------
{
  const calls = mockFetch({
    'GET /repos/tester/golden-orchard': ok(repoInfo),
    'GET /repos/tester/golden-orchard/git/ref/heads/main': ok({ object: { sha: 'headsha' } }),
    'GET /repos/tester/golden-orchard/git/commits/headsha': ok({ tree: { sha: 'basetree' } }),
    'POST /repos/tester/golden-orchard/git/trees': err(404),
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    // Round 19: commitDelete fetches the tree BY HEAD SHA, not by branch
    // name — match either form. The tree holds a second file on purpose:
    // with only Cargo.toml the delete would take the empty-tree Contents
    // fallback and never reach the POST /git/trees whose 404 this test
    // is about.
    if (u.includes('/git/trees/') && u.includes('?recursive=1')) return { ok: true, status: 200, json: async () => ({ tree: [{ path: 'Cargo.toml', type: 'blob', sha: 'c1' }, { path: 'README.md', type: 'blob', sha: 'd1' }] }) };
    return origFetch(url, opts);
  };
  let caught = null;
  try {
    await commitDelete({ mode: 'real', token: 'readonly', repo: 'tester/golden-orchard', branch: 'main', paths: ['Cargo.toml'], message: 'Delete Cargo.toml' });
  } catch (e) { caught = e; }
  check('delete write-404 throws no_write_access', caught?.code === 'no_write_access', caught?.code);
  check('delete write-404 makes no ref PATCH', !calls.some((c) => c.method === 'PATCH'));
  check('delete write-404 makes no commit POST', !calls.some((c) => c.method === 'POST' && c.path.endsWith('/git/commits')));
}

// ---------- 5. i18n parity ----------
{
  const en = Object.keys(STR.en || {});
  const ar = Object.keys(STR.ar || {});
  const missing = en.filter((k) => !STR.ar || !(k in STR.ar));
  const extra = ar.filter((k) => !(k in (STR.en || {})));
  check(`i18n parity: ${en.length} EN keys, ${ar.length} AR keys`, en.length === ar.length && missing.length === 0 && extra.length === 0, `missing=${missing.slice(0, 5)} extra=${extra.slice(0, 5)}`);
}

// ---------- 6. Emoji scan: 0 emoji in src ----------
{
  const emojiRe = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;
  const hits = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) { if (f !== 'node_modules') walk(p); continue; }
      if (!/\.(jsx?|css)$/.test(f)) continue;
      if (emojiRe.test(readFileSync(p, 'utf8'))) hits.push(p);
    }
  };
  walk(join(HERE, 'src'));
  check('emoji scan: 0 files contain emoji', hits.length === 0, hits.join(','));
}

// ---------- 7. Staging from an overlay must close the overlay (round 16) ----------
{
  const app = readFileSync(join(HERE, 'src/App.jsx'), 'utf8');
  const pick = app.slice(app.indexOf('const handlePickedFiles'), app.indexOf('const handleZip'));
  const zip = app.slice(app.indexOf('const handleZip'), app.indexOf('const logUpload'));
  check('handlePickedFiles clears openFile before setTab(upload)', pick.includes('setOpenFile(null)') && pick.indexOf('setOpenFile(null)') < pick.indexOf("setTab('upload')"));
  check('handlePickedFiles clears showCreateRepo + ghView', pick.includes('setShowCreateRepo(false)') && pick.includes('setGhView(null)'));
  check('handleZip clears openFile before setTab(upload)', zip.includes('setOpenFile(null)') && zip.indexOf('setOpenFile(null)') < zip.indexOf("setTab('upload')"));
  check('handleZip clears showCreateRepo + ghView', zip.includes('setShowCreateRepo(false)') && zip.includes('setGhView(null)'));
  const repos = readFileSync(join(HERE, 'src/components/Repos.jsx'), 'utf8');
  check('Repos.jsx uses formatRepoSize for the card size', repos.includes('formatRepoSize(repo.size)'));
}

console.log(`\nTEST16: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
