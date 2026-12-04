// Round 33 (B) — local cache for the SyncEngine: saved file lists and
// endpoint ETags in IndexedDB (memory fallback when IndexedDB is
// unavailable, e.g. Node tests). NEVER holds a token — only public
// repo state (lists, ETags, HEAD SHAs, timestamps). The token stays on
// the device only, in localStorage, and is never written here.
const DB_NAME = 'ghm-sync';
const DB_VERSION = 1;
const LISTS = 'lists';
const ETAGS = 'etags';
const META = 'meta';

export const CACHE_SCHEMA_VERSION = 1;

// In-memory fallback (Node tests, or a browser without IndexedDB).
const mem = new Map(); // "store:key" -> value
let idbSupported = null;

// Round 35.3.1 — the cache is scoped to the GitHub account that is
// signed in (the numeric id from GET /user, set by App.jsx on login
// and cleared on logout). Cache keys used to be repo/branch/path
// only, so a fast re-login could read the previous account's lists,
// ETags and seen SHAs — and signOut never awaited the wipe, so the
// IndexedDB entries could still be there when the new login read.
// Scoping the keys makes the new session's reads miss the old
// account's entries even if the wipe lags; the wipe itself still
// clears everything. With no owner (logged out, demo mode) the keys
// keep the old shape, so demo mode behaves exactly as before. Old
// unscoped entries become unreachable once an owner is set (a cache
// miss just re-fetches from GitHub) and are wiped on the next logout.
let cacheOwnerId = null;
export function setCacheOwnerId(id) { cacheOwnerId = id == null ? null : String(id); }
export function getCacheOwnerId() { return cacheOwnerId; }
const scopedKey = (store, key) => `${store}:${cacheOwnerId ? `u${cacheOwnerId}:` : ''}${key}`;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no-indexeddb')); return; }
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        for (const store of [LISTS, ETAGS, META]) {
          if (!req.result.objectStoreNames.contains(store)) req.result.createObjectStore(store, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (e) { reject(e); }
  });
}

async function idbGet(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(store, key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const req = tx.objectStore(store).put({ key, value });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function storeGet(store, key) {
  const sk = scopedKey(store, key);
  if (idbSupported !== false) {
    try {
      const v = await idbGet(store, sk);
      idbSupported = true;
      return v;
    } catch {
      idbSupported = false;
    }
  }
  const m = mem.get(sk);
  return m === undefined ? null : m;
}

async function storePut(store, key, value) {
  const sk = scopedKey(store, key);
  if (idbSupported !== false) {
    try {
      await idbPut(store, sk, value);
      idbSupported = true;
      return;
    } catch {
      idbSupported = false;
    }
  }
  mem.set(sk, value);
}

// --- Saved file lists (cache-first open) ---
export function listCacheKey(repo, branch, path) {
  return `${repo}@${branch}:${path || ''}`;
}

export async function getCachedList(repo, branch, path) {
  const v = await storeGet(LISTS, listCacheKey(repo, branch, path));
  if (!v || v.schemaVersion !== CACHE_SCHEMA_VERSION) return null;
  return v; // { entries, headSha, savedAt, schemaVersion }
}

export async function saveCachedList(repo, branch, path, entries, headSha = null) {
  await storePut(LISTS, listCacheKey(repo, branch, path), {
    entries, headSha, savedAt: Date.now(), schemaVersion: CACHE_SCHEMA_VERSION,
  });
}

// --- Endpoint ETags (conditional GETs) ---
// Round 35.3 — logout wipe for the SYNC/FILE caches only: cached
// repo lists, stored ETags and the meta store (applied heads,
// seen-SHA sets) belong to the signed-in account and must never
// survive into the next session — the next login re-reads them from
// GitHub. Best-effort: a rejected wipe is logged, never fatal. The
// STAGED UPLOAD QUEUES (pendingStore 'queues-v1') are deliberately
// NOT touched here: they are the user's unpublished work (the user
// currently has a staged file awaiting her decision), and logout
// must not destroy it. App.jsx signOut also keeps the queues state.
export async function clearSyncCache() {
  // In-memory fallback first (Node tests, or a browser without
  // IndexedDB): this file keeps ONE map, `mem`, keyed "store:key" —
  // drop every entry that belongs to the sync/file caches.
  for (const key of [...mem.keys()]) {
    if (key.startsWith(`${LISTS}:`) || key.startsWith(`${ETAGS}:`) || key.startsWith(`${META}:`)) mem.delete(key);
  }
  // IndexedDB stores, when available (openDb rejects in Node, where
  // the in-memory wipe above is the whole cache — not an error).
  try {
    const db = await openDb();
    for (const store of [LISTS, ETAGS, META]) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('clear failed'));
      });
    }
  } catch (e) {
    if (typeof indexedDB !== 'undefined') console.warn('[repoCache] clearSyncCache IDB wipe failed (non-fatal)', e);
  }
}

export async function getEtag(url) {
  const v = await storeGet(ETAGS, url);
  return v && typeof v.etag === 'string' ? v : null; // { etag, savedAt }
}

export async function saveEtag(url, etag) {
  if (!etag) return;
  await storePut(ETAGS, url, { etag, savedAt: Date.now() });
}

// --- Per-repo/branch sync meta (last known HEAD, last sync time) ---
export function metaKey(repo, branch) {
  return `${repo}@${branch}`;
}

export async function getMeta(repo, branch) {
  return storeGet(META, metaKey(repo, branch));
}

export async function saveMeta(repo, branch, value) {
  await storePut(META, metaKey(repo, branch), { ...value, schemaVersion: CACHE_SCHEMA_VERSION, updatedAt: Date.now() });
}

// --- Seen blob SHAs (round 34, item 1 — the stale-staged-file guard) ---
// Every blob SHA the app has OBSERVED for a path, per repo@branch:
// from directory listings, recursive trees, single-file reads and
// publishes. A SET per path, not one "last seen" SHA: the remote can
// move on between observations, and the old SHA must stay recorded —
// the stale check is "the staged content matches a version we have
// SEEN, while the remote now holds another one". One SHA per path
// would be overwritten by the next list reload and the signal would
// be lost exactly when it matters (live test 3, 2026-12-03). Caps:
// 8 SHAs per path (a file rarely has more recent versions worth
// remembering) and 1000 paths per repo@branch (oldest dropped first).
// Public repo state only — never a token. Same 'meta' store, no
// schema change: the key is prefixed `seen:`.
const SEEN_MAX_SHAS = 8;
const SEEN_MAX_PATHS = 1000;
export function seenKey(repo, branch) {
  return `seen:${repo}@${branch}`;
}

export async function rememberSeenShas(repo, branch, entries) {
  if (!repo || !branch || !entries) return;
  const key = seenKey(repo, branch);
  const cur = (await storeGet(META, key)) || {};
  let changed = false;
  // Entries arrive as a Map, an array of [path, sha] pairs, or a plain
  // { path: sha } object — never feed an array to Object.entries (it
  // would yield index keys, and every SHA would be silently dropped).
  const list = entries instanceof Map ? [...entries.entries()] : (Array.isArray(entries) ? entries : Object.entries(entries));
  for (const [path, sha] of list) {
    if (!path || typeof sha !== 'string' || !sha) continue;
    const prev = Array.isArray(cur[path]) ? cur[path] : [];
    if (prev.includes(sha)) continue;
    const next = [...prev, sha].slice(-SEEN_MAX_SHAS);
    cur[path] = next;
    changed = true;
  }
  if (!changed) return;
  const paths = Object.keys(cur);
  if (paths.length > SEEN_MAX_PATHS) {
    for (const p of paths.slice(0, paths.length - SEEN_MAX_PATHS)) delete cur[p];
  }
  await storePut(META, key, cur);
}

// Returns Map<path, Set<sha>> (empty Map when nothing was seen yet).
export async function getSeenShas(repo, branch) {
  const cur = (await storeGet(META, seenKey(repo, branch))) || {};
  const out = new Map();
  for (const [path, shas] of Object.entries(cur)) {
    if (Array.isArray(shas) && shas.length) out.set(path, new Set(shas));
  }
  return out;
}

export function seenHas(seen, path, sha) {
  if (!seen || !path || !sha) return false;
  const s = seen instanceof Map ? seen.get(path) : null;
  return !!s && s.has(sha);
}
