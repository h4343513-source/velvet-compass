// Persistent store for the staged Upload Centre queues.
//
// The queues must SURVIVE navigation and reloads: the user stages
// files, leaves Upload, comes back, and the same staged files must
// still be there. A queue holds full file contents (base64), so it can
// be big (a whole folder / a 236-file ZIP extract) — localStorage's
// ~5MB quota is too small, so this uses IndexedDB, with a localStorage
// fallback when IndexedDB is unavailable. In-memory state is untouched
// by this module; it only saves and restores.
//
// Round 33 (A1) — PER-DESTINATION queues. The old shape was a single
// queue: { dest, files } — staging files in repo A/main and then in
// repo B/dev published ALL of them to B/dev, because staging overwrote
// the one dest with no guard and nothing cleared the queue on a repo
// change. Queues are now keyed by owner/repo + branch + basePath, so
// switching repos/branches NEVER re-routes already-staged files. An
// old saved { dest, files } loads as a single queue (migration below).
const DB_NAME = 'ghm';
const STORE = 'pending';
const KEY = 'queues-v1';
const OLD_KEY = 'queue';
const LS_KEY = 'gm_pending_v1';

function openDb() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (e) { reject(e); }
  });
}

function idbGet(key) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  }));
}

function idbPut(key, value) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const req = tx.objectStore(STORE).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  }));
}

function idbDelete(key) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const req = tx.objectStore(STORE).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  }));
}

// The queue identity: owner/repo + branch + basePath. Branch names
// cannot contain ':' (git ref rules), so the key is unambiguous.
// Round 35.3.1 — the key NEVER carried the GitHub account: the
// owner login inside repo (full_name) keeps two owners' queues from
// colliding as keys, but nothing stopped account B, logging in on
// the same device, from SEEING account A's staged queues with their
// file contents (UploadCentre showed every queue, unfiltered).
// Each queue now also records dest.ownerId — the numeric GitHub
// user id from GET /user at staging time — and queueVisibleTo()
// decides what the CURRENT user may see. The key itself is
// unchanged, so old saved queues keep loading.
export function queueKey(dest) {
  return `${dest.repo || ''}@${dest.branch || 'main'}:${dest.basePath || ''}`;
}

// Round 35.3.1 — is this queue the current user's? `user` is the
// GET /user object { id, login } (demo mode: DEMO_USER, no id).
// A queue stamped with ownerId matches only that id. A LEGACY queue
// staged before ownerId existed (ownerId null) falls back to the
// repo owner login: the repo full_name starts with "<login>/" exactly
// when the staging account owned the repo — so the user's staged
// test-r33-b.txt (h4343513-source/silent-ember, staged in round 33)
// stays visible to her, and stays hidden from any other account.
// With no user signed in, nothing is visible.
export function queueVisibleTo(q, user) {
  if (!q || !q.dest || !user) return false;
  const ownerId = q.dest.ownerId;
  if (ownerId != null) return String(ownerId) === String(user.id);
  const ownerLogin = (q.dest.repo || '').split('/')[0];
  return !!ownerLogin && !!user.login && ownerLogin === user.login;
}

export function visibleQueues(queues, user) {
  return (queues || []).filter((q) => queueVisibleTo(q, user));
}

// dest shape: { repo, branch, basePath, owner?, repoName?, ownerId? }
// — owner / repoName are display-only; the key uses
// repo+branch+basePath. ownerId is the GitHub user id that staged
// the queue (round 35.3.1); null on legacy queues (see
// queueVisibleTo for the fallback).
function normalizeQueue(q) {
  const dest = q.dest || {};
  return {
    dest: {
      repo: dest.repo || '',
      branch: dest.branch || 'main',
      basePath: dest.basePath || '',
      owner: dest.owner || '',
      repoName: dest.repoName || '',
      ownerId: dest.ownerId ?? null,
    },
    files: Array.isArray(q.files) ? q.files : [],
    status: q.status || 'staged',
    errors: q.errors || null,
  };
}

function migrateShape(saved) {
  if (!saved) return [];
  // New shape: { version: 1, queues: [...] }
  if (Array.isArray(saved.queues)) return saved.queues.map(normalizeQueue);
  // Old shape: { dest, files } — one queue, same dest.
  if (saved.dest && Array.isArray(saved.files)) return [normalizeQueue(saved)];
  return [];
}

// Stored shape: { version: 1, queues: [{ dest, files, status, errors }] }
export async function loadQueues() {
  let saved = null;
  try {
    saved = (await idbGet(KEY)) ?? (await idbGet(OLD_KEY));
  } catch { /* fall through to localStorage */ }
  if (!saved) {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch { /* corrupted: start empty */ }
  }
  return migrateShape(saved);
}

export async function saveQueues(queues) {
  const list = (queues || []).map(normalizeQueue).filter((q) => q.files.length > 0);
  if (list.length === 0) {
    try { await idbDelete(KEY); } catch { /* ignore */ }
    try { await idbDelete(OLD_KEY); } catch { /* ignore */ }
    try { localStorage.removeItem(LS_KEY); } catch { /* ignore */ }
    return;
  }
  const payload = { version: 1, queues: list };
  try {
    await idbPut(KEY, payload);
    try { await idbDelete(OLD_KEY); } catch { /* ignore */ } // the old single-queue key is gone once the new shape lands
    try { localStorage.removeItem(LS_KEY); } catch { /* ignore */ }
  } catch {
    // IndexedDB unavailable: best-effort localStorage (may fail on quota
    // for very large queues — the in-memory queues still work this session).
    try { localStorage.setItem(LS_KEY, JSON.stringify(payload)); } catch { /* ignore */ }
  }
}

export async function clearQueues() { await saveQueues([]); }

// Backwards-compatible single-queue accessors: loadPending returns the
// first queue as { dest, files } (or null); savePending upserts one
// queue by its dest (savePending(null) clears everything, as before).
export async function loadPending() {
  const queues = await loadQueues();
  const q = queues[0];
  return q ? { dest: q.dest, files: q.files } : null;
}
export async function savePending(value) {
  if (!value || !value.files || !value.files.length) {
    if (!value) { await clearQueues(); return; }
    const queues = await loadQueues();
    const key = queueKey(value.dest || { repo: '', branch: 'main', basePath: '' });
    await saveQueues(queues.filter((q) => queueKey(q.dest) !== key));
    return;
  }
  const queues = await loadQueues();
  const key = queueKey(value.dest || { repo: '', branch: 'main', basePath: '' });
  const idx = queues.findIndex((q) => queueKey(q.dest) === key);
  if (idx >= 0) queues[idx] = { ...queues[idx], dest: value.dest, files: value.files };
  else queues.push({ dest: value.dest, files: value.files, status: 'staged', errors: null });
  await saveQueues(queues);
}
