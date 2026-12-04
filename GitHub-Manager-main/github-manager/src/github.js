// GitHub REST API client (browser → api.github.com directly).
// The token never leaves the device: it is read from localStorage here in the
// browser and sent only in the Authorization header to GitHub.
import JSZip from 'jszip';
// Round 34 (1): the seen-SHA store (repoCache.js) — every blob SHA the
// app has observed per path, for the stale-staged-file guard. No
// circular import: repoCache imports nothing from this module.
import { rememberSeenShas, getSeenShas, seenHas } from './storage/repoCache.js';

const API = 'https://api.github.com';

// Write routes the app legitimately calls (round 18). A non-GET 404 on
// one of these is GitHub refusing the write (read-only token / no push
// access) and is reported as no_write_access. A non-GET 404 anywhere
// else is a request to a path GitHub does not route — a bug in OUR
// code, never the token — and is reported as a plain HTTP 404 with
// the path, so the real cause stays visible. (The all-day 404 was
// exactly this: the app PATCHed the singular /git/ref/... path, which
// GitHub does not route for PATCH; only /git/refs/... is valid.)
const WRITE_ROUTES = [
  /^\/user\/repos$/,
  /^\/repos\/[^/]+\/[^/]+$/,
  /^\/repos\/[^/]+\/[^/]+\/transfer$/,
  /^\/repos\/[^/]+\/[^/]+\/git\/refs$/,
  /^\/repos\/[^/]+\/[^/]+\/git\/refs\/heads\/.+$/,
  /^\/repos\/[^/]+\/[^/]+\/git\/blobs$/,
  /^\/repos\/[^/]+\/[^/]+\/git\/trees$/,
  /^\/repos\/[^/]+\/[^/]+\/git\/commits$/,
  /^\/repos\/[^/]+\/[^/]+\/contents\/.+$/,
  /^\/repos\/[^/]+\/[^/]+\/issues$/,
  /^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/,
  /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/,
  /^\/repos\/[^/]+\/[^/]+\/pulls$/,
  /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/,
  /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/,
  /^\/repos\/[^/]+\/[^/]+\/subscription$/,
];

export function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

// --- Round 33 (A6) — unified HTTP client: rate-limit state, ETag/304,
// in-flight deduplication, request priority ---
//
// RATE LIMIT. ghFetch reads X-RateLimit-Remaining / X-RateLimit-Reset
// on EVERY response (ok or error) and keeps the latest values here.
// When Remaining hits 0, GitHub's next 403 is the PRIMARY limit, not
// a scope problem: the error carries rateLimitRemaining: 0 and
// rateLimitResetMs (ms until the reset epoch), and withRetry waits
// until Reset instead of retrying early. The SyncEngine reads the same
// state to show "paused (rate limit)" instead of hammering. Never a
// token, never persisted — just the latest headers.
export const rateLimitState = { remaining: null, resetAt: null };
export function getRateLimitState() {
  return {
    remaining: rateLimitState.remaining,
    resetMs: rateLimitState.resetAt == null ? null : Math.max(0, rateLimitState.resetAt - Date.now()),
  };
}
export function readRateLimitHeaders(res) {
  try {
    const rem = res.headers?.get?.('X-RateLimit-Remaining');
    const rst = res.headers?.get?.('X-RateLimit-Reset');
    if (rem != null) {
      const n = Number(rem);
      if (Number.isFinite(n)) rateLimitState.remaining = n;
    }
    if (rst != null) {
      const s = Number(rst);
      if (Number.isFinite(s)) rateLimitState.resetAt = s * 1000;
    }
  } catch { /* headers unreadable: keep the previous state */ }
}

// --- Round 35.3 — auth-session isolation + single write gate ---
//
// AUTH SESSION. Every login mints a fresh random session id (never
// the token — a token value must never appear in a key, a log or an
// error). In-flight GET deduplication and the last-response ETag map
// are scoped to it, and a session change clears both plus the write
// gate below: without this, a GET started under token A could still
// be in flight when the user logs in with token B, and the dedup
// map (keyed by method+path only) would hand B the promise of A's
// request — B reading A's data (ChatGPT V35.2 review, issue 4 —
// verified true in code; the only dedup caller is the per-row commit
// read, RepoFiles.jsx). The window is narrow (the request must still
// be in flight across the logout/login), but session isolation is not
// negotiable. App.jsx mints the id on every real-mode login (enterApp)
// and on logout (signOut).
let authSessionId = null; // random per login; null before the first login
export function getAuthSessionId() { return authSessionId; }
export function newAuthSessionId() {
  try {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  } catch { /* fall through to the Math.random fallback */ }
  return `s-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
}
export function setAuthSessionId(id) {
  if (id === authSessionId) return;
  authSessionId = id || null;
  // The old session's in-flight work belongs to the old token: drop
  // it (a late resolution must never land in the new session) and
  // release any write pause the old account's limit imposed.
  inFlightGets.clear();
  lastResponseEtagByPath.clear();
  writeGateUntil = 0;
  // Round 35.3.1 — wake every gate waiter at once: a wait that
  // started under the old session must die here, not fire later.
  signalGateChange();
}

// WRITE GATE. All WRITES (non-GET ghFetch calls) pass through this
// one shared pause: when any write hits a rate limit, EVERY write
// path waits until the pause ends instead of each request retrying
// on its own and re-hitting the limit. Reads never set the gate and
// never wait on it: the SyncEngine already owns the read-side pause,
// and a read hitting a limit must not stall an unrelated write (the
// engine's 20-minute Reset test would otherwise freeze publishes
// for 20 minutes). Blob concurrency stays 5 and no 1s gap is added
// — the speed rule stands; the gate only ever WAITS when GitHub has
// already told us to wait. The wait is capped at RETRY_AFTER_MAX_MS
// (1h), the same cap withRetry uses; a Reset is honoured in full
// below that cap (round 33's rule).
let writeGateUntil = 0;
// Round 35.3.1 — gate waiters, woken on a session change. A plain
// setTimeout sleep cannot be cancelled: a write that started under
// the old token could fire AFTER logout (ChatGPT V35.3 review,
// reproduced: sent ~1.034s after logout with the old token).
// Every waiter registers a wake function here; setAuthSessionId
// calls signalGateChange(), which resolves all of them at once so
// the loop below re-checks the session immediately.
let gateWaiters = [];
function signalGateChange() {
  const rs = gateWaiters; gateWaiters = [];
  for (const r of rs) r();
}
export function sessionChangedError() {
  return Object.assign(new Error('Write cancelled: the account changed while waiting to send.'), { code: 'session_changed', status: 0 });
}
function noteWriteRateLimit(e) {
  if (!e) return;
  const isLimit = e.status === 429
    || (e.status === 403 && (e.retryAfterMs || 0) > 0)
    || (e.status === 403 && e.rateLimitRemaining === 0 && (e.rateLimitResetMs || 0) > 0);
  if (!isLimit) return;
  const wait = Math.min(Math.max(e.retryAfterMs || 0, e.rateLimitResetMs || 0), RETRY_AFTER_MAX_MS);
  if (wait > 0) writeGateUntil = Math.max(writeGateUntil, Date.now() + wait);
}
export function getWriteGateState() {
  const ms = Math.max(0, writeGateUntil - Date.now());
  return { paused: ms > 0, pausedMs: ms, pausedUntil: writeGateUntil || null };
}
async function awaitWriteGate() {
  // Round 35.3.1 — the wait is a LOOP, bound to the session that
  // started it. The old code computed `ms` once and slept once, and
  // never re-read the gate: a second write extending the pause
  // (noteWriteRateLimit takes the max) left the first waiter waking
  // early and firing while the pause was still live (ChatGPT V35.3
  // review, reproduced: sent at 1.059s with 2.192s of gate
  // remaining). And the plain sleep could not be cancelled, so a
  // write started under the old token fired after logout. Now every
  // wake re-reads writeGateUntil AND re-checks the session: an
  // extension delays the waiter for the full new pause, and a
  // session change wakes the wait at once and throws
  // session_changed — the write never fires under the old token.
  // withRetry does NOT retry session_changed (isTransientError: no
  // status, not a timeout), so the publish aborts with its files
  // still staged.
  const sessionAtEntry = authSessionId;
  for (;;) {
    if (authSessionId !== sessionAtEntry) throw sessionChangedError();
    const ms = writeGateUntil - Date.now();
    if (ms <= 0) return;
    await new Promise((resolve) => {
      let wake = null;
      const timer = setTimeout(() => {
        gateWaiters = gateWaiters.filter((w) => w !== wake);
        resolve();
      }, ms);
      wake = () => { clearTimeout(timer); resolve(); };
      gateWaiters.push(wake);
    });
  }
}

// ETag of the most recent ghFetch response (ok or error). A conditional
// GET needs it back on a 200 (the fresh etag) and on a 304 (the etag
// the server confirmed). Stored PER PATH, not in one global: the
// repo-open burst fires many concurrent fetches, and a response
// without an ETag (contents, commits) overwrote the ref GET's ETag
// before ghFetchConditional read it — proven live in verify33 B2
// (the engine saved the HEAD but never the ETag, so no poll ever
// sent If-None-Match). The old "single-threaded, read immediately"
// assumption was wrong: ghFetch awaits res.json() after recording
// the ETag, and other fetches' continuations run in that window.
// Same-path concurrent reads share one entry; the engine is the only
// conditional-GET caller and polls one at a time.
// Round 35.3 — the map is ALSO scoped to the auth session (see the
// session block above): an ETag is only a validator, and a 304
// reuses only data the app already holds for that repo+branch —
// which logout wipes (repoCache lists/etags/meta are cleared on
// signOut) — so the validator alone cannot leak data; scoping the
// in-memory map as well costs nothing and removes even the
// validator from a new session's first check.
const lastResponseEtagByPath = new Map();
const etagKey = (path) => `${authSessionId || 'none'}:${path}`;
export function lastResponseEtag(path) { return (path != null ? lastResponseEtagByPath.get(etagKey(path)) : undefined) ?? null; }

// Conditional GET (ETag / 304). ghFetch treats any non-ok status as an
// error, so 304 needs its own path: this sends If-None-Match when an
// etag is known and returns { status, etag, data } — 304 means
// "unchanged": data is null and the caller keeps its stored copy (a
// 304 answer does NOT count against GitHub's primary rate limit); 200
// returns the fresh data + the new etag. The etag itself lives in
// IndexedDB (repoCache.js), never in the browser HTTP cache — every
// request still sends cache: 'no-store', so this cannot re-introduce
// the round-30 stale-cache bug.
export async function ghFetchConditional(token, path, { etag = null, timeoutMs = REQUEST_TIMEOUT_MS, signal = null } = {}) {
  const headers = {};
  if (etag) headers['If-None-Match'] = etag;
  try {
    const data = await ghFetch(token, path, { headers, timeoutMs, signal });
    return { status: 200, etag: lastResponseEtag(path), data };
  } catch (e) {
    if (e?.status === 304) return { status: 304, etag: e.etag || etag, data: null };
    throw e;
  }
}

// In-flight GET deduplication. The same list/commit read can be
// requested twice during a fast navigation (two effects, same path):
// one network request serves both callers. GETs only — writes are
// never deduped. The entry is cleared on settle, so a later call
// re-fetches (no caching: freshness still comes from the network).
// Round 35.3 — the key is scoped to the auth session (see the
// session block above): the same path under a new login is a
// different request, never the old session's in-flight promise.
const inFlightGets = new Map();
export function ghFetchDedup(token, path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET') return ghFetch(token, path, options);
  const key = `${authSessionId || 'none'}:${method} ${path}`;
  const existing = inFlightGets.get(key);
  if (existing) return existing;
  const p = ghFetch(token, path, options).finally(() => { if (inFlightGets.get(key) === p) inFlightGets.delete(key); });
  inFlightGets.set(key, p);
  return p;
}

// A tiny priority lane for GitHub reads. The open list and the HEAD
// check are HIGH priority; per-row commit details are LOW: low work
// only runs while no high work is pending or running, so a repo open
// never waits behind ten row-detail requests. Writes never go through
// this queue (they run immediately via ghFetch/withRetry). Low jobs
// run one at a time, in order.
export const GH_PRIORITY_HIGH = 'high';
export const GH_PRIORITY_LOW = 'low';
let highPending = 0;
const lowQueue = [];
let lowRunning = false;
function drainLowQueue() {
  if (highPending > 0 || lowRunning || lowQueue.length === 0) return;
  lowRunning = true;
  const job = lowQueue.shift();
  job().finally(() => { lowRunning = false; drainLowQueue(); });
}
export function queueGithubRequest(fn, priority = GH_PRIORITY_HIGH) {
  if (priority !== GH_PRIORITY_LOW) {
    highPending += 1;
    return Promise.resolve().then(fn).finally(() => { highPending -= 1; drainLowQueue(); });
  }
  return new Promise((resolve, reject) => {
    lowQueue.push(() => Promise.resolve().then(fn).then(resolve, reject));
    drainLowQueue();
  });
}

export async function ghFetch(token, path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  // Round 35.3 — the single write scheduler: a write never starts
  // while the shared pause gate is closed (see the gate block
  // above). Reads never wait here.
  if (method !== 'GET') await awaitWriteGate();
  // Round 30 — NEVER let the browser cache a GitHub state read.
  // GitHub answers GET /git/ref/... with `Cache-Control: public,
  // max-age=60, s-maxage=60`, so fetch()'s default cache mode can
  // serve the SAME stale cached old-head answer to every verify
  // poll — the phone never re-asks GitHub, and no polling window
  // can help. That is what the three live false alarms were (14:47,
  // 16:03, 17:24 CET: the delete LANDED every time, the verify read
  // kept returning the cached old head). `cache: 'no-store'` forces
  // every request onto the network and stores nothing. App-wide in
  // ghFetch (not just the verify reads): the app always needs fresh
  // GitHub state — the immediate-sync rule — and there is no
  // measured downside: a single-user phone app is far below the
  // 5,000 req/hr limit, every ghFetch GET is a small JSON state
  // read, and file/blob downloads go through raw fetch, not ghFetch.
  // Callers may still override `cache` deliberately; none do today.
  // Round 25 — per-request timeout. GitHub answers in <2s normally; a
  // request that has not answered in 30s is STUCK (dead phone
  // connection, stalled proxy), not slow — abort it so the caller can
  // show an error and the button can unstick instead of hanging on
  // "Deleting..." forever (live screenshot 43661_2_nc2m.png). The
  // timeout is passed in by callers that carry a big body (blob/tree
  // POSTs scale with payload size — see timeoutForBytes below); the
  // default covers every small request. `timeoutMs` is stripped before
  // the options reach fetch (fetch would ignore it, but it is ours).
  const { timeoutMs = REQUEST_TIMEOUT_MS, cache = 'no-store', signal: externalSignal, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Round 35.3 — an external abort (the SyncEngine aborts a stale
  // generation's HEAD check on a branch switch) aborts this request
  // too, without waiting out its timeout. Wired manually (not
  // AbortSignal.any) so older webviews behave the same.
  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  let res;
  try {
    res = await fetch(API + path, {
      ...fetchOptions,
      cache,
      headers: { ...ghHeaders(token), ...(options.headers || {}) },
      signal: controller.signal,
    });
  } catch (e) {
    if (controller.signal.aborted || e?.name === 'AbortError') {
      throw Object.assign(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s (${method} ${path}). The connection may have stalled — check it and try again.`), { code: 'timeout', name: 'TimeoutError', status: 0 });
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (externalSignal && onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);
  }
  // Round 33: every response carries the rate-limit headers and the
  // response ETag (needed by the conditional GET on both 200 and 304).
  readRateLimitHeaders(res);
  lastResponseEtagByPath.set(etagKey(path), res.headers?.get?.('ETag') || null);
  if (!res.ok) {
    // Errors are typed (status + code) AND plain-spoken: a bare
    // "HTTP 404" toast tells the user nothing, and a 404 on a
    // secondary/background request used to surface with no clue which
    // request failed. GitHub also answers 404 when a token cannot see
    // a private repo, so the path is what lets the user (and us) tell
    // the two apart — but the message itself must say what happened
    // and what to do, not just the number.
    //
    // Two 404s mean two different things and must never be confused:
    //  - a 404 on a READ  = the thing does not exist, or the token
    //    cannot see it (private repo, wrong account);
    //  - a 404 on a WRITE (POST/PATCH/PUT/DELETE) = GitHub refusing
    //    the write. GitHub deliberately answers 404 instead of 403
    //    for tokens without write permission, so a token that READS
    //    fine but cannot WRITE shows up exactly as "HTTP 404" on the
    //    create-tree / create-blob call — after every read succeeded.
    //    That was the delete-review 404: the review page rendered
    //    (reads OK) and the Commit's POST /git/trees 404'd.
    //  - Round 18: a THIRD kind — a 404 on a write to a path GitHub
    //    does not route at all (e.g. PATCH to the singular
    //    /git/ref/... instead of the plural /git/refs/...). That is
    //    OUR bug, not the token: see WRITE_ROUTES above; such a 404
    //    is reported plainly as not_found, never as no_write_access.
    const repoMatch = path.match(/^\/repos\/([^/]+\/[^/?]+)/);
    const repoName = repoMatch ? repoMatch[1] : '';
    // Round 25 — honour GitHub's Retry-After on rate limits: when the
    // server says to wait, withRetry waits that long (capped) instead
    // of its own backoff. Read once here; the value rides on the error.
    const retryAfterMs = (() => {
      const raw = res.headers?.get?.('Retry-After');
      if (raw == null) return 0;
      const secs = Number(raw);
      if (!Number.isFinite(secs) || secs < 0) return 0;
      return Math.min(RETRY_AFTER_MAX_MS, secs * 1000);
    })();
    // Round 26 — surface GitHub's own error message. A bare
    // "HTTP 422 (path)" hid the real cause twice: the 43.7 MB blob
    // POST 422'd "Sorry, your input was too large to process" and the
    // empty-tree POST 422'd "Invalid tree info", and both showed only
    // the generic text. GitHub's error bodies carry a `message` — read
    // it once (best-effort; a non-JSON body falls back to generic) and
    // use it where no better typed message exists. The typed 401/403/
    // 404/409 messages stay as they are — they say more than GitHub's
    // own ("Bad credentials") and the codes are relied on elsewhere.
    let ghMsg = null;
    try {
      const errBody = await res.json();
      if (typeof errBody?.message === 'string' && errBody.message.trim()) ghMsg = errBody.message.trim();
    } catch { /* non-JSON error body: keep the generic text */ }
    // Round 33: the error also carries the response ETag (a 304's
    // confirmation) and the latest rate-limit state, so callers can
    // tell a primary-limit 403 (wait until Reset) from a scope 403.
    const fail = (status, code, message) => {
      const err = Object.assign(new Error(message), {
        status, code, repo: repoName || undefined, retryAfterMs,
        etag: res.headers?.get?.('ETag') || null,
        rateLimitRemaining: rateLimitState.remaining,
        rateLimitResetMs: rateLimitState.resetAt == null ? 0 : Math.max(0, rateLimitState.resetAt - Date.now()),
      });
      // Round 35.3 — a rate limit on a WRITE pauses every write path
      // at once (the shared gate above). Reads never set it (see the
      // gate block: a read's limit must not freeze publishes).
      if (method !== 'GET') noteWriteRateLimit(err);
      return err;
    };
    if (res.status === 401) throw fail(401, 'token_expired', `Your saved token has expired or is invalid (401). Log out and log in again with a fresh token. (${path})`);
    if (res.status === 403) throw fail(403, 'forbidden', `GitHub refused (403) — missing repo scope or rate limit — ${path}.`);
    if (res.status === 409) throw fail(409, 'conflict', `HTTP 409 — conflict: the file already exists with different content or the branch is out of date. Refresh and try again. (${path})`);
    if (res.status === 404 && method !== 'GET') {
      // Round 18: only blame the token when the request hit a real
      // write route. A 404 on a path GitHub does not route at all
      // (the old singular PATCH /git/ref/... was exactly this) is a
      // bug in OUR request, not a read-only token — it must say so
      // plainly instead of sending the user to mint a new token.
      const route = path.split('?')[0];
      if (WRITE_ROUTES.some((re) => re.test(route))) {
        throw fail(404, 'no_write_access', `This token cannot write to ${repoName || 'this repository'} (HTTP 404). The token may be read-only, or it may belong to another account without push access to this repository. Log in again with a token that has write access. (${path})`);
      }
      throw fail(404, 'not_found', `Something went wrong: HTTP 404 (${path})`);
    }
    if (res.status === 404 && /^\/repos\/[^/]+\/[^/]+$/.test(path)) {
      throw fail(404, 'repo_not_found', `Cannot reach repository ${repoName} (HTTP 404). The saved token cannot see this repository — it may be private, renamed, or the token may belong to another account. (${path})`);
    }
    if (res.status === 404) throw fail(404, 'not_found', `Something went wrong: HTTP 404 (${path})`);
    // Round 26: a 422 is GitHub saying the request itself is invalid
    // (too large an input, bad tree info) — its message names the
    // reason; the generic text never did. Code stays http_422 (422 is
    // final — isTransientError never retries it) and the path stays in
    // the detail so the failing request is identifiable.
    if (res.status === 422) throw fail(422, 'http_422', ghMsg ? `${ghMsg} (HTTP 422, ${path})` : `Something went wrong: HTTP 422 (${path})`);
    throw fail(res.status, `http_${res.status}`, ghMsg ? `${ghMsg} (HTTP ${res.status}, ${path})` : `Something went wrong: HTTP ${res.status} (${path})`);
  }
  return res.json();
}

// Map a typed API error to one clear message for the user.
// The English text is the fallback (toasts); the UI maps the same codes
// to the user's language with errorText() below. Unknown errors pass
// through unchanged.
export function describePublishError(e, repo) {
  if (!e) return { code: undefined, message: '' };
  const code = e.code || (e.status === 401 ? 'token_expired' : e.status === 403 ? 'forbidden' : undefined);
  const name = repo || e.repo || 'this repository';
  switch (code) {
    case 'token_expired':
      return { code, message: `Your saved token has expired or is invalid. Log out and log in again with a fresh token. (Repository: ${name}.)` };
    case 'network_error':
      return { code, message: `Network error — ${e.request || ''} (after ${e.attempts || RETRY_ATTEMPTS} attempts). Check the connection and try again.` };
    case 'no_write_access':
      return { code, message: `This token cannot write to ${name}. It may be read-only, or it may belong to another account without push access. Log in again with a token that has write access to this repository.` };
    case 'repo_not_found':
      return { code, message: `Cannot reach repository ${name}. The saved token cannot see this repository — it may be private, renamed, or the token may belong to another account.` };
    case 'branch_not_found':
      return { code, message: String(e.message || `Branch ${e.branch || ''} was not found in ${name}.`) };
    default:
      return { code, message: String(e.message || e) };
  }
}

// The same codes, in the user's language (t = STR[lang]). Returns null
// when the error has no dedicated message — the caller then falls back
// to the error's own (already plain-spoken) message.
export function localizeError(e, t, repo) {
  if (!e || !t) return null;
  const code = e.code || (e.status === 401 ? 'token_expired' : undefined);
  const name = repo || e.repo || '';
  if (code === 'token_expired') return t.tokenExpired || null;
  if (code === 'network_error') return (t.networkFailed || null)?.replace('{request}', e.request || '').replace('{attempts}', String(e.attempts || RETRY_ATTEMPTS));
  if (code === 'no_write_access') return (t.noWriteAccess || null)?.replace('{repo}', name);
  if (code === 'repo_not_found') return (t.repoNotFound || null)?.replace('{repo}', name);
  if (code === 'branch_not_found') return (t.branchNotFound || null)?.replace('{branch}', e.branch || '').replace('{repo}', name);
  if (code === 'already_deleted') return t.alreadyDeleted || null;
  return null;
}
export function errorText(e, t, repo) {
  return localizeError(e, t, repo) || String((e && e.message) || e);
}
// Auth / access failures are ONE problem, not one per file: a bulk
// operation that fails on the token must report a single line, never
// 236 identical per-file lines.
export function isAuthOrAccessError(e) {
  const code = e?.code || (e?.status === 401 ? 'token_expired' : e?.status === 403 ? 'forbidden' : undefined);
  return ['token_expired', 'no_write_access', 'repo_not_found', 'branch_not_found', 'forbidden'].includes(code);
}

// --- Round 17: retry with backoff for transient failures ---
// "Failed to fetch" is a NETWORK failure: fetch threw, GitHub never
// answered. It is NOT a token failure (token errors are 401/404 and
// name the repo). The 22:47 CET upload died this way: one hiccup on
// the phone killed all 236 files at once, with no retry, and the
// UploadCentre catch then stamped the one batch failure onto every
// file. Transient failures are: fetch throwing (TypeError), 429
// (rate limit) and 5xx (GitHub itself errored). Auth/access/conflict
// (401/403/404/409/422) are FINAL — retrying them can never succeed,
// and a 401 must still fail fast with zero blobs attempted. Round 31
// exception: a 403 that carries a Retry-After header IS transient —
// GitHub's secondary rate limit, which says to wait and retry —
// while a 403 without one stays final `forbidden` (missing scope).
// Round 35.3 exception: a BARE 403 (no Retry-After, Remaining > 0 /
// unknown) is transient ONCE — the first attempt only. GitHub's
// secondary limit can present exactly this way, and the docs say to
// wait at least a minute when there are no other signals. If the
// retry 403s bare again, it really is a scope denial — final
// `forbidden`. `attempt` is withRetry's 1-based attempt number
// (default 1: a direct isTransientError(e) call still grants the
// one chance); safeUpdateRef passes 2, because the error already
// had its chance inside moveRef's withRetry.
export function isBare403(e) {
  return !!e && e.status === 403 && !(e.retryAfterMs > 0) && e.rateLimitRemaining !== 0;
}
export function isTransientError(e, attempt = 1) {
  if (!e) return false;
  if (e instanceof TypeError) return true; // fetch threw: network failure
  // Round 25: a request timeout is a network failure too — the
  // connection stalled, GitHub never answered. It retries like any
  // transient error (and the UI can unstick + retry after it).
  if (e?.code === 'timeout' || e?.name === 'TimeoutError') return true;
  // Round 31: a 403 that carries Retry-After is GitHub's secondary
  // rate limit, not a permission denial — the server is telling us to
  // wait and retry, so it retries like any transient error. A 403
  // WITHOUT Retry-After never reaches this condition and stays final.
  if (e?.status === 403 && (e?.retryAfterMs || 0) > 0) return true;
  // Round 33: a 403 with Remaining 0 is the PRIMARY rate limit (the
  // reset epoch is on the error) — transient, wait until Reset. A 403
  // with Remaining > 0 and no Retry-After is still a scope denial.
  if (e?.status === 403 && e?.rateLimitRemaining === 0 && (e?.rateLimitResetMs || 0) > 0) return true;
  // Round 35.3: a bare 403 is transient on the FIRST attempt only.
  if (isBare403(e) && attempt <= 1) return true;
  const s = e.status;
  return s === 429 || (typeof s === 'number' && s >= 500);
}
// Request fingerprint for failure lines: method + path + payload size,
// so a failed line names exactly which request died — never a bare
// "Failed to fetch", never one failure stamped on every file.
export function requestDetail(method, path, bytes) {
  return `${method} ${path}${bytes != null ? `, ${formatSize(bytes)}` : ''}`;
}
const retrySleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Run fn() up to `attempts` times for transient failures only, with
// growing delays. Only the FAILED request is retried — never the whole
// batch. On the final failure the error carries .request (the
// fingerprint above), .attempts (how many tries were used) and, for
// transient failures, code 'network_error' so the UI can localise it.
export async function withRetry(fn, { attempts = RETRY_ATTEMPTS, baseDelayMs = RETRY_BASE_DELAY_MS, request = '', bare403FloorMs = BARE_403_FLOOR_MS } = {}) {
  let last;
  let used = 0;
  for (let i = 1; i <= attempts; i++) {
    used = i;
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isTransientError(e, i) || i === attempts) break;
      // Round 25: honour GitHub's Retry-After when it says to wait
      // longer than our own backoff (rate limit). Capped at
      // RETRY_AFTER_MAX_MS so a wild header cannot stall the app.
      // Round 33: the wait honours THREE signals. Retry-After is
      // capped at RETRY_AFTER_MAX_MS (a wild header cannot stall the
      // app); the primary-limit Reset is honoured IN FULL — GitHub's
      // reset epoch is authoritative, and waiting only part of it just
      // earns another 403. The 300s cap therefore bounds Retry-After
      // only, never the Reset.
      // Round 35.3: a bare 403's first retry waits the 60s floor
      // (GitHub's docs: wait at least a minute with no other signal).
      const retryAfterWait = Math.min(RETRY_AFTER_MAX_MS, Math.max(baseDelayMs * 2 ** (i - 1), e.retryAfterMs || 0));
      const bare403Wait = (isBare403(e) && i === 1) ? bare403FloorMs : 0;
      const wait = Math.max(retryAfterWait, e.rateLimitResetMs || 0, bare403Wait);
      await retrySleep(wait);
    }
  }
  if (request) last.request = request;
  last.attempts = used;
  // Round 31: a rate-limited 403 that exhausts its retries keeps its
  // `forbidden` code and message — relabelling it 'network_error'
  // would send the user to check the connection, and the auth/access
  // single-line handling must still see it as forbidden. Other
  // transient failures (429, 5xx, network) keep the network_error label.
  if (isTransientError(last) && last.status !== 403) last.code = 'network_error';
  throw last;
}

// Resolve the branch a write will use AND prove the token can see the
// repo, BEFORE any write is attempted. GET /repos/{repo} returns the
// real default_branch — a hardcoded 'main' is wrong for every repo
// whose default branch is not 'main' — and a 404 here means "this
// token cannot see this repository at all", which is a different
// problem from an empty branch (repo visible, branch ref missing) and
// must never be mistaken for it: the old code swallowed ANY 404 on
// the branch-ref read as "empty branch" and then marched on to fail
// every blob one by one.
export async function resolveWriteBranch({ token, repo, branch }) {
  // A network hiccup on this pre-flight read must not kill the upload:
  // retry it like any other request. 401/404 are not transient, so they
  // still fail fast here, before a single blob is created.
  const info = await withRetry(() => getRepo(token, repo), { request: requestDetail('GET', `/repos/${repo}`, null) }); // 401 -> token_expired, 404 -> repo_not_found
  const defaultBranch = info.default_branch || 'main';
  return { branch: branch || defaultBranch, defaultBranch, repoInfo: info };
}
function branchNotFoundError(branch, repo) {
  return Object.assign(new Error(`Branch ${branch} was not found in ${repo}.`), { status: 404, code: 'branch_not_found', branch, repo });
}

export const getUser = (token) => ghFetch(token, '/user');

// Round 32 — parent folder of a repo path ('a/b/c' -> 'a/b', 'a' -> '',
// '' -> ''). Single definition for every "go to the parent folder"
// site (RepoFiles navigation, the delete-success navigation, the
// vanished-folder auto-navigation); the inline expression used to be
// repeated in five places.
export function parentDirPath(p) {
  if (!p) return '';
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}
export const listRepos = (token) =>
  ghFetch(token, '/user/repos?per_page=100&sort=updated');
export const getRepo = (token, fullName) => ghFetch(token, `/repos/${fullName}`);
export async function listContents(token, fullName, path, ref) {
  const data = await ghFetch(token, `/repos/${fullName}/contents${path ? '/' + encodeURIComponent(path).split('%2F').join('/') : ''}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`);
  // Round 34 (1): a directory listing carries every file's blob SHA —
  // record what the app just SAW, so a later staged copy can be told
  // apart from the user's own edit (stale vs new content). Never
  // blocks the list: a storage failure is swallowed, and the write is
  // awaited so the seen-set is settled before the caller renders.
  if (ref) {
    try {
      const entries = Array.isArray(data)
        ? data.filter((n) => n?.type === 'file' && typeof n.sha === 'string').map((n) => [n.path, n.sha])
        : (data?.type === 'file' && typeof data.sha === 'string' ? [[data.path, data.sha]] : []);
      if (entries.length) await rememberSeenShas(fullName, ref, entries);
    } catch { /* seen-set is best-effort: the list itself already loaded */ }
  }
  return data;
}
export const listNotifications = (token, all = false) =>
  ghFetch(token, `/notifications?per_page=50${all ? '&all=true' : ''}`);
// Mark one notification thread as read.
export async function markNotificationRead(token, threadId) {
  const res = await fetch(API + `/notifications/threads/${threadId}`, {
    method: 'PATCH', headers: ghHeaders(token),
  });
  if (!res.ok && res.status !== 205) throw new Error(`Something went wrong: HTTP ${res.status} (/notifications/threads/${threadId})`);
  return true;
}
// Mark every notification as read.
export async function markAllNotificationsRead(token) {
  const res = await fetch(API + '/notifications', {
    method: 'PUT', headers: ghHeaders(token),
  });
  if (!res.ok && res.status !== 202 && res.status !== 205) throw new Error(`Something went wrong: HTTP ${res.status} (/notifications)`);
  return true;
}
export const listBranches = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/branches?per_page=100`);
// Organisations the user belongs to (owner dropdown on New repository).
export const listOrgs = (token) => ghFetch(token, '/user/orgs?per_page=100');
// Repositories the user owns that are templates (template dropdown).
export const listTemplates = async (token) => {
  const list = await ghFetch(token, '/user/repos?per_page=100&affiliation=owner');
  return (Array.isArray(list) ? list : []).filter((r) => r.is_template);
};
// Generic repository update — the Settings screen's toggles, rename,
// default-branch change, archive and visibility all go through this one
// PATCH, and the caller re-reads the repo to confirm the change.
export const patchRepo = (token, fullName, fields) =>
  ghFetch(token, `/repos/${fullName}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
// Transfer ownership to another user or organisation.
export const transferRepo = (token, fullName, newOwner) =>
  ghFetch(token, `/repos/${fullName}/transfer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ new_owner: newOwner }),
  });
// Create a new branch from a commit sha.
export const createBranch = (token, fullName, name, sha) =>
  ghFetch(token, `/repos/${fullName}/git/refs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: `refs/heads/${name}`, sha }),
  });

// --- Issues & pull requests (real lists, never placeholders) ---
// The /issues endpoint returns pull requests too — callers filter out
// items that carry a .pull_request field for the pure issues list.
export const listRepoIssues = (token, fullName, state = 'open') =>
  ghFetch(token, `/repos/${fullName}/issues?state=${state}&per_page=100`);
export const listRepoPulls = (token, fullName, state = 'open') =>
  ghFetch(token, `/repos/${fullName}/pulls?state=${state}&per_page=100`);
// Search-API totals for the Open/Closed counts.
export async function searchCount(token, q) {
  const d = await ghFetch(token, `/search/issues?q=${encodeURIComponent(q)}&per_page=1`);
  return typeof d?.total_count === 'number' ? d.total_count : null;
}
export const createIssue = (token, fullName, { title, body, labels }) =>
  ghFetch(token, `/repos/${fullName}/issues`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, labels }),
  });
export const updateIssue = (token, fullName, number, fields) =>
  ghFetch(token, `/repos/${fullName}/issues/${number}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
export const listIssueComments = (token, fullName, number) =>
  ghFetch(token, `/repos/${fullName}/issues/${number}/comments?per_page=100`);
export const postIssueComment = (token, fullName, number, body) =>
  ghFetch(token, `/repos/${fullName}/issues/${number}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  });
export const listLabels = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/labels?per_page=100`);
export const listMilestones = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/milestones?state=all&per_page=100`);
export const listProjects = async (token, fullName) => {
  try {
    const list = await ghFetch(token, `/repos/${fullName}/projects?per_page=100`);
    return Array.isArray(list) ? list : [];
  } catch { return []; }
};
export const createPull = (token, fullName, { title, body, head, base }) =>
  ghFetch(token, `/repos/${fullName}/pulls`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, head, base }),
  });
export const updatePull = (token, fullName, number, fields) =>
  ghFetch(token, `/repos/${fullName}/pulls/${number}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  });
export const mergePull = (token, fullName, number) =>
  ghFetch(token, `/repos/${fullName}/pulls/${number}/merge`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
export const listPullReviews = (token, fullName, number) =>
  ghFetch(token, `/repos/${fullName}/pulls/${number}/reviews?per_page=100`);
export const listCommits = (token, fullName, branch) =>
  ghFetch(token, `/repos/${fullName}/commits?per_page=10${branch ? `&sha=${encodeURIComponent(branch)}` : ''}`);
// The single latest commit on a branch — the only honest source for the
// commit bar's time. Never use repo.updated_at for this: it is the repo's
// last activity timestamp, not the last commit, and can be ~15h stale.
export const getLatestCommit = async (token, fullName, branch) => {
  const list = await ghFetch(token, `/repos/${fullName}/commits?per_page=1${branch ? `&sha=${encodeURIComponent(branch)}` : ''}`);
  return Array.isArray(list) && list.length ? list[0] : null;
};
// Last commit that touched one path (a file or folder).
export const listCommitsForPath = (token, fullName, path, branch) =>
  ghFetch(token, `/repos/${fullName}/commits?per_page=1${branch ? `&sha=${encodeURIComponent(branch)}` : ''}&path=${encodeURIComponent(path)}`);
// Commit history for one file (up to 10 entries, newest first).
export const listFileCommits = (token, fullName, path, branch) =>
  ghFetch(token, `/repos/${fullName}/commits?per_page=10${branch ? `&sha=${encodeURIComponent(branch)}` : ''}&path=${encodeURIComponent(path)}`);
export const listTags = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/tags?per_page=100`);
// Total commit count on a branch, from the Link header (per_page=1, read
// the "last" page number). Returns null when it cannot be determined.
export async function getCommitCount(token, fullName, branch) {
  const res = await fetch(API + `/repos/${fullName}/commits?per_page=1${branch ? `&sha=${encodeURIComponent(branch)}` : ''}`, {
    headers: ghHeaders(token),
  });
  if (!res.ok) return null;
  const link = res.headers.get('Link') || '';
  const m = link.match(/[?&]page=(\d+)>;\s*rel="last"/);
  if (m) return parseInt(m[1], 10);
  try {
    const body = await res.json();
    return Array.isArray(body) ? body.length : null;
  } catch { return null; }
}
// Round 33 (A7) — ONE request for the commit bar: the latest commit AND
// the total count. The old code fired getLatestCommit AND getCommitCount
// — two requests to the SAME URL (per_page=1 list), one for the body,
// one for the Link header. The count comes from the Link header's
// rel="last" page number, exactly like getCommitCount did; the commit
// is the list's first entry. Returns { commit, count } (count null
// when it cannot be determined). A 401/404 throws the same typed error
// shape ghFetch uses, so callers can tell "token dead" from "empty".
export async function getLatestCommitWithCount(token, fullName, branch) {
  const path = `/repos/${fullName}/commits?per_page=1${branch ? `&sha=${encodeURIComponent(branch)}` : ''}`;
  const res = await fetch(API + path, { cache: 'no-store', headers: ghHeaders(token) });
  if (!res.ok) {
    if (res.status === 401) throw Object.assign(new Error(`Your saved token has expired or is invalid (401). Log out and log in again with a fresh token. (${path})`), { status: 401, code: 'token_expired', repo: fullName });
    if (res.status === 404) throw Object.assign(new Error(`Something went wrong: HTTP 404 (${path})`), { status: 404, code: 'not_found', repo: fullName });
    throw Object.assign(new Error(`Something went wrong: HTTP ${res.status} (${path})`), { status: res.status, code: `http_${res.status}`, repo: fullName });
  }
  const link = res.headers.get('Link') || '';
  const m = link.match(/[?&]page=(\d+)>;\s*rel="last"/);
  let count = m ? parseInt(m[1], 10) : null;
  const body = await res.json().catch(() => null);
  const commit = Array.isArray(body) && body.length ? body[0] : null;
  if (count == null) count = Array.isArray(body) ? body.length : null;
  return { commit, count };
}
export const listReleases = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/releases?per_page=5`);
export const listContributors = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/contributors?per_page=100`);
export const listLanguages = (token, fullName) =>
  ghFetch(token, `/repos/${fullName}/languages`);
// Edit repository metadata (About gear): description, website, topics.
export const patchRepoMeta = (token, fullName, { description, homepage, topics }) =>
  ghFetch(token, `/repos/${fullName}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ description, homepage, topics }),
  });

// Star / watch state. The star/watch endpoints answer 204 with no body,
// and 404 means "not starred / not watching", so they need raw fetch.
async function ghStatus(token, path) {
  const res = await fetch(API + path, { headers: ghHeaders(token) });
  if (res.status === 204) return true;
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`Something went wrong: HTTP ${res.status} (${path})`);
  return true;
}
export const getStarred = (token, fullName) => ghStatus(token, `/user/starred/${fullName}`);
export async function setStarred(token, fullName, star) {
  const res = await fetch(API + `/user/starred/${fullName}`, {
    method: star ? 'PUT' : 'DELETE', headers: ghHeaders(token),
  });
  if (!res.ok && res.status !== 204) throw new Error(`Something went wrong: HTTP ${res.status} (/user/starred/${fullName})`);
  return true;
}
export async function getWatching(token, fullName) {
  try {
    const d = await ghFetch(token, `/repos/${fullName}/subscription`);
    return !!d.subscribed;
  } catch (e) {
    if (/404/.test(String(e.message || e))) return false;
    throw e;
  }
}
export async function setWatching(token, fullName, watch) {
  if (watch) {
    await ghFetch(token, `/repos/${fullName}/subscription`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscribed: true }),
    });
  } else {
    const res = await fetch(API + `/repos/${fullName}/subscription`, {
      method: 'DELETE', headers: ghHeaders(token),
    });
    if (!res.ok && res.status !== 204) throw new Error(`Something went wrong: HTTP ${res.status} (/repos/${fullName}/subscription)`);
  }
  return true;
}

// GitHub's own file-size format: "814 Bytes", "1.79 KB".
export function formatGithubSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} Bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// --- Binary detection (round 19): from the raw BYTES, never from the
// extension. GitHub never renders a binary file as text: a ZIP page shows
// no contents at all, only "View raw" + Download. The app used to decode
// every file with TextDecoder (non-fatal, so invalid UTF-8 became
// replacement characters) and render the raw ZIP bytes as 783 lines of
// garbage. A file is binary when its first 8 KiB contain a NUL byte —
// the same heuristic git uses; ZIP archives always contain NULs in
// their headers, so no ZIP can slip through as text.
export function isBinaryBytes(bytes) {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}
export function isZipBytes(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
    && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08);
}
// Same checks for demo-mode content, which arrives as a JS string.
export function isBinaryText(str) { return typeof str === 'string' && str.includes('\0'); }
export function isZipText(str) {
  return typeof str === 'string' && str.length >= 4 && str.charCodeAt(0) === 0x50 && str.charCodeAt(1) === 0x4b
    && (str.charCodeAt(2) === 0x03 || str.charCodeAt(2) === 0x05 || str.charCodeAt(2) === 0x07)
    && (str.charCodeAt(3) === 0x04 || str.charCodeAt(3) === 0x06 || str.charCodeAt(3) === 0x08);
}

export async function getFileText(token, fullName, path, ref) {
  const data = await ghFetch(
    token,
    `/repos/${fullName}/contents/${path.split('/').map(encodeURIComponent).join('/')}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`,
  );
  if (data.type !== 'file' || !data.content) throw new Error('Not a file');
  // Round 34 (1): record the SHA just seen for this path.
  if (ref && typeof data.sha === 'string') {
    try { await rememberSeenShas(fullName, ref, { [data.path]: data.sha }); } catch { /* best-effort */ }
  }
  // Decode to bytes FIRST and decide binary from them: decoding straight
  // to text hides the evidence (TextDecoder replaces invalid sequences
  // with U+FFFD and the viewer then renders garbage as "code").
  const clean = data.content.replace(/\n/g, '');
  const bin = atob(clean);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const binary = isBinaryBytes(bytes);
  return {
    text: binary ? '' : new TextDecoder().decode(bytes),
    sha: data.sha, size: data.size, download_url: data.download_url, html_url: data.html_url,
    binary, isZip: isZipBytes(bytes), rawBase64: clean,
  };
}

export async function putFile(token, fullName, path, { message, content, sha, branch }) {
  return ghFetch(token, `/repos/${fullName}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content: encodeBase64(content), branch, sha }),
  });
}

export async function patchVisibility(token, fullName, makePrivate) {
  return ghFetch(token, `/repos/${fullName}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ private: makePrivate }),
  });
}

export async function deleteRepo(token, fullName) {
  const res = await fetch(API + `/repos/${fullName}`, {
    method: 'DELETE',
    headers: ghHeaders(token),
  });
  if (!res.ok) throw new Error(`Something went wrong: HTTP ${res.status} (/repos/${fullName})`);
  return true;
}

// Full recursive tree of a branch (blobs carry their sha). Round 34
// (1): records the observed SHAs into the seen-set (see listContents).
export async function listTreeRecursive(token, fullName, branch) {
  const tree = await ghFetch(token, `/repos/${fullName}/git/trees/${encodeURIComponent(branch || 'main')}?recursive=1`);
  try {
    if (Array.isArray(tree?.tree)) {
      const entries = tree.tree.filter((n) => n?.type === 'blob' && typeof n.sha === 'string').map((n) => [n.path, n.sha]);
      if (entries.length) await rememberSeenShas(fullName, branch || 'main', entries);
    }
  } catch { /* seen-set is best-effort */ }
  return tree;
}


// --- Staged deletes, exactly like github.com ---
// GitHub never deletes immediately and never shows a modal: "Delete
// directory" opens a review page ("Deleting 1 directory in shop-",
// "N changed files with 0 additions and D deletions", one card per file)
// and NOTHING is deleted until "Commit changes…" is used.
//
// getDeletePlan builds that review: the files that would be deleted, each
// with its size from the tree. Line counts are NOT fetched (they would
// need one blob fetch per file — the extra requests that produced the
// phantom "HTTP 404" toast on the review page); the review shows sizes
// and "N files will be deleted" instead.
// commitDelete then removes them ALL in ONE commit through the Git Data
// API (new tree without those paths → new commit → move the branch ref),
// so a delete is atomic: either everything is deleted or nothing is, and
// there is no 404 after a partial delete (the Contents API has no
// directory delete, and deleting files one by one first was exactly what
// produced the misleading "HTTP 404" toast).

export async function getDeletePlan({ mode, token, repo, path, branch, demoTree }) {
  // Real mode: ONE recursive tree fetch is the whole plan. The target's
  // kind (file vs directory) is read from that same tree — no extra
  // Contents fetch, and NO per-blob fetches for line counts. The counts
  // come from the tree's own blob sizes; the review shows sizes and
  // "N files will be deleted". Extra per-file fetches were the phantom
  // "HTTP 404" on the review page: the review itself rendered fine, but
  // a background fetch (a path that does not exist at the requested ref,
  // or a token that cannot see a private repo — GitHub masks that as
  // 404) surfaced as a toast floating over the Cancel/Commit buttons.
  // One fetch cannot fail halfway.
  //
  // The branch is never assumed to be 'main': when the caller did not
  // pass one, it is resolved from the repo's real default_branch first
  // (a tree fetch on a branch that does not exist 404s). When the
  // caller did pass a branch, it is used as-is — one tree fetch, as
  // before — and a 404 on it becomes a plain message naming the branch
  // instead of a raw "HTTP 404".
  let br = branch;
  if (mode !== 'demo' && !br) {
    // Round 25: this pre-flight read retries like any other request —
    // a transient hiccup must not kill the review before it loads.
    const info = await withRetry(() => getRepo(token, repo), { request: requestDetail('GET', `/repos/${repo}`, null) });
    br = info.default_branch || 'main';
  }
  if (mode === 'demo') {
    br = br || 'main';
    const node = findInDemo(demoTree, path);
    const files = [];
    const walk = (n) => {
      if (!n) return;
      if (n.type === 'file') {
        const content = n.content || '';
        files.push({
          path: n.path, name: n.name, size: n.size ?? new TextEncoder().encode(content).length,
          lines: content.includes('\0') ? null : (content ? content.split('\n').length - (content.endsWith('\n') ? 1 : 0) : 0),
        });
      } else if (n.children) n.children.forEach(walk);
    };
    if (node) walk(node);
    else {
      // A directory in the demo tree: walk its children.
      const dir = (() => {
        const parts = path.split('/');
        let level = demoTree;
        for (const part of parts) {
          const d = level.find((x) => x.name === part && x.type === 'dir');
          if (!d) return null;
          level = d.children || [];
        }
        return level;
      })();
      (dir || []).forEach(walk);
    }
    const deletions = files.reduce((s, f) => s + (f.lines ?? 0), 0);
    return { kind: files.length === 1 && files[0].path === path ? 'file' : 'directory', files, additions: 0, deletions, linesKnown: files.every((f) => f.lines != null) };
  }
  // Real mode: ONE recursive tree fetch is the whole plan. The target's
  // kind (file vs directory) is read from that same tree — no extra
  // Contents fetch, and NO per-blob fetches for line counts. The counts
  // come from the tree's own blob sizes; the review shows sizes and
  // "N files will be deleted". Extra per-file fetches were the phantom
  // "HTTP 404" on the review page: the review itself rendered fine, but
  // a background fetch (a path that does not exist at the requested ref,
  // or a token that cannot see a private repo — GitHub masks that as
  // 404) surfaced as a toast floating over the Cancel/Commit buttons.
  // One fetch cannot fail halfway.
  let tree;
  try {
    // Round 25: the plan fetch retries on transient failures, and a
    // truncated tree fails plainly here — a delete plan built from a
    // partial list could miss files. Zero writes either way.
    tree = await withRetry(() => listTreeRecursive(token, repo, br), { request: requestDetail('GET', `/repos/${repo}/git/trees/${br}?recursive=1`, null) });
    assertTreeComplete(tree, repo, br);
  } catch (e) {
    // Round 22: on a repo with no commits, the tree fetch 409s with
    // GitHub's "Git Repository is empty" — same as the 404: there is
    // nothing to delete. Plain message, never the 409 conflict text.
    if (e?.status === 404 || e?.status === 409) {
      throw Object.assign(new Error(`Cannot read the file list of ${repo} on branch ${br} (HTTP ${e?.status || 404}). The repository has no commits yet, so there is nothing to delete — or the branch may not exist, or the token may not be able to see this repository.`), { status: 404, code: 'not_found', repo, branch: br });
    }
    throw e;
  }
  const entries = tree.tree || [];
  const exact = entries.find((n) => n.path === path && n.type === 'blob');
  const under = entries.filter((n) => n.type === 'blob' && n.path.startsWith(path + '/'));
  if (exact && under.length === 0) {
    return {
      kind: 'file',
      // Round 33 (A2): the file's SHA rides on the plan so commitDelete
      // can check it against the fresh tree before deleting — a file
      // changed since the review opened is a conflict, not a silent
      // delete.
      files: [{ path, name: path.split('/').pop(), size: exact.size ?? 0, lines: null, sha: exact.sha }],
      additions: 0, deletions: 0, linesKnown: false,
    };
  }
  if (under.length > 0) {
    const files = under.map((b) => ({ path: b.path, name: b.path.split('/').pop(), size: b.size ?? 0, lines: null, sha: b.sha }));
    return { kind: 'directory', files, additions: 0, deletions: 0, linesKnown: false };
  }
  throw Object.assign(new Error(`Delete target not found: ${path} (branch ${br})`), { status: 404, code: 'not_found', repo, branch: br });
}

// Delete one or more paths in a SINGLE commit (Git Data API). Returns the
// new commit sha. Atomic: the branch ref moves once, only after the new
// commit exists — no half-deleted directory, no 404.
// Remove directory nodes that became empty after a demo delete, so a
// deleted directory disappears from its parent list instead of lingering
// as an empty folder.
function pruneEmptyDemoDirs(level) {
  for (let i = level.length - 1; i >= 0; i--) {
    const n = level[i];
    if (n.type === 'dir') {
      pruneEmptyDemoDirs(n.children || []);
      if (!n.children || n.children.length === 0) level.splice(i, 1);
    }
  }
}

// --- Round 33 (A5) — one shared safe ref-move for BOTH write paths ---
// The PATCH that moves a branch ref is idempotent (same sha), but its
// RESPONSE can be lost (timeout / network): the move landed and the
// caller never learns it. Never retry blindly — re-read the ref FIRST:
//  - HEAD == our sha  → the move landed; success, no second commit.
//  - HEAD == old head → the move never landed; one safe retry.
//  - HEAD == something else → another writer moved the branch:
//    onMoved(current) decides (delete: tree truth check; publish:
//    rebuild on the new head). It may return { ok: true, head },
//    { moved: current } (caller rebuilds), or throw.
// After a successful PATCH, `verify` (if given) polls until the ref
// shows our sha. safeUpdateRef never swallows a non-transient error
// (401/403/404/409/422): those rethrow unchanged, and the caller's
// own 422/409 rebuild still runs.
export async function safeUpdateRef({ token, repo, branch, sha, oldHead, moveRef, readHead, verify, onMoved, report }) {
  try {
    if (report) report('updating');
    await moveRef(sha);
  } catch (e) {
    // Round 35.3: the error already had its one bare-403 chance
    // inside moveRef's withRetry — at this level (attempt 2+) a bare
    // 403 is final, while 429/5xx/403+Retry-After stay transient.
    if (!isTransientError(e, 2)) throw e;
    const current = await readHead();
    if (current === sha) return { ok: true, head: sha };
    if (current !== oldHead) {
      if (onMoved) return onMoved(current);
      throw Object.assign(new Error(`The branch ${branch} moved while the update was being applied — the commit was created but the branch points elsewhere. Nothing was lost; try again.`), { status: 409, code: 'ref_moved', repo, branch });
    }
    await moveRef(sha);
  }
  if (verify) return verify(sha, oldHead);
  return { ok: true, head: sha };
}

export async function commitDelete({ mode, token, repo, branch, paths, message, demoTree, onProgress, timeoutMs = REQUEST_TIMEOUT_MS, retryDelayMs = RETRY_BASE_DELAY_MS, expectedShas = null, force = false }) {
  if (mode === 'demo') {
    for (const p of paths) removeFromDemo(demoTree, p);
    // Deleting a directory removes its files; the directory node itself
    // must go too, or the parent list would still show an empty folder.
    // (The Git Data API has no such problem: git trees cannot hold an
    // empty directory, so it vanishes automatically in real mode.)
    pruneEmptyDemoDirs(demoTree);
    return 'demo';
  }
  // Round 25 — delete stages for the UI (DeleteReview shows a stage
  // checklist instead of a bare "Deleting..."): reading → preparing →
  // committing → updating → verifying. The caller reports the stage
  // so a stall is visible (which step hung) instead of a dead button.
  const report = (stage) => { if (onProgress) onProgress(stage); };
  report('reading');
  // Write pre-flight first: resolve the real branch from the repo and
  // prove the token can see the repo (a 404 there is "no access", not
  // "empty branch"). Only then the ref read: a 404 on it means the
  // branch has no commits yet — or, when the branch is not the default,
  // that the branch does not exist at all. Either way the message is
  // plain. The create-tree POST below is the request that 404'd in the
  // live delete review: reads had all succeeded and GitHub refused the
  // WRITE (read-only token / no push access), which it masks as 404 —
  // ghFetch now reports that as code 'no_write_access' with the remedy.
  const { branch: br, defaultBranch } = await resolveWriteBranch({ token, repo, branch });
  // Read the branch ref. Factored out because commitDelete reads it
  // twice: once at the start, and once more FRESH immediately before
  // creating the commit (round 19). The live 422 on PATCH
  // /git/refs/heads/main (07:31 CET, folder delete of 6 files, tree +
  // commit both succeeded) is GitHub refusing a non-fast-forward ref
  // update: the commit's parent was the HEAD read at the start, and
  // HEAD had moved by the time the PATCH ran. The commit must be
  // parented on the HEAD that is current when it is created.
  const readHead = async () => {
    let ref;
    try {
      // Round 25: the ref read retries like every other request — a
      // transient hiccup on this read used to kill the whole delete.
      ref = await withRetry(() => ghFetch(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(br)}`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/ref/heads/${br}`, null) });
    } catch (e) {
      // Round 22: on a repo with NO commits yet, GitHub answers the
      // ref GET with 409 "Git Repository is empty" — NOT 404. The
      // live 2026-12-02 browser test (round-21 build) failed all
      // three publishes exactly this way, including on a brand-new
      // empty repo: the 409 killed the flow before a single write.
      // Treat 409 on the ref read exactly like a missing ref: the
      // branch has no commits yet, so there is nothing to delete —
      // fail early with the plain empty message, ZERO writes, never
      // no_write_access and never the 409 conflict text. A 409 never
      // means "branch not found": there are no branches at all yet.
      if (e?.status === 404 || e?.status === 409) {
        if (e?.status === 404 && br !== defaultBranch) throw branchNotFoundError(br, repo);
        throw Object.assign(new Error(`Branch ${br} has no commits yet.`), { status: 404, code: 'empty_branch', repo, branch: br });
      }
      throw e;
    }
    const sha = ref.object?.sha;
    if (!sha) throw Object.assign(new Error(`Branch ${br} has no commits yet.`), { status: 404, code: 'empty_branch', repo, branch: br });
    return sha;
  };
  let headSha = await readHead();
  // Fresh HEAD immediately before creating the commit. The earlier read
  // is only used for the initial tree fetch; everything the commit is
  // built on (base tree, entries, parent) comes from this fresh HEAD.
  const freshHeadSha = await readHead();
  if (freshHeadSha !== headSha) headSha = freshHeadSha;
  // Round 25: every delete step retries on transient failures (the
  // live hang was a stalled request with no timeout and no retry —
  // commitDelete used bare ghFetch everywhere). A truncated tree fails
  // plainly here: validating against a partial list could delete the
  // wrong set of files. Zero writes either way.
  const headCommit = await withRetry(() => ghFetch(token, `/repos/${repo}/git/commits/${headSha}`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/commits/${headSha}`, null) });
  const baseTreeSha = headCommit.tree?.sha;
  // Modes/types of the paths being removed (needed for the tree entry).
  // The tree is fetched BY THE HEAD SHA, not by branch name: the entries
  // must be validated against the exact base_tree they will be applied
  // to — if HEAD moved between the ref read and the tree fetch, entries
  // could name a path absent from base_tree, which GitHub 404s as
  // "delete a file that does not exist".
  const tree = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees/${encodeURIComponent(headSha)}?recursive=1`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/trees/${headSha}?recursive=1`, null) });
  assertTreeComplete(tree, repo, br);
  const byPath = new Map((tree.tree || []).map((n) => [n.path, n]));
  // Round 23 — re-validate against the FRESH tree immediately before
  // creating anything (not the possibly-stale render-time plan): a
  // target that vanished between the review opening and the commit —
  // deleted by an earlier operation, or a stale target from another
  // repo — must never reach the commit. If NOTHING the user asked to
  // delete is still there, the delete already happened: plain
  // already-deleted state, ZERO writes, never a 422, never an error
  // toast (the UI treats this code as done). If only SOME are gone,
  // delete the ones that are still there.
  const missing = paths.filter((p) => !byPath.has(p));
  const targets = paths.filter((p) => byPath.has(p));
  if (targets.length === 0) {
    throw Object.assign(new Error(`Already deleted: ${missing.join(', ')} (branch ${br})`), { status: 404, code: 'already_deleted', repo, branch: br });
  }
  // Round 33 (A2) — SHA conflict protection: the review's plan records
  // each file's SHA at preview time (getDeletePlan); compare with the
  // FRESH tree before deleting. A file changed since the review opened
  // is a conflict — never delete it silently. The window is only the
  // seconds between preview and commit (the plan is already rebuilt
  // from a fresh tree, round 23), but those seconds are exactly when a
  // concurrent edit lands. `force` (the user approved "delete anyway"
  // after seeing the conflict) skips the check.
  const checkDeleteConflicts = (map, list) => {
    if (force || !expectedShas) return;
    const conflicts = [];
    for (const p of list) {
      const expected = expectedShas instanceof Map ? expectedShas.get(p) : expectedShas[p];
      if (expected != null) {
        const current = map.get(p)?.sha || null;
        if (current !== expected) conflicts.push({ path: p, expectedSha: expected, remoteSha: current });
      }
    }
    if (conflicts.length) {
      throw Object.assign(new Error('Some files changed on GitHub since the delete review opened — review the conflicts before deleting.'), { status: 409, code: 'delete_conflict', conflicts, repo, branch: br });
    }
  };
  checkDeleteConflicts(byPath, targets);
  const entries = targets.map((p) => {
    const n = byPath.get(p);
    return { path: p, mode: n?.mode || '100644', type: n?.type || 'blob', sha: null };
  });
  report('preparing');
  // Round 25 — every write step retries on transient failures (tree
  // POST, commit POST, ref PATCH). Retrying a tree/commit POST is safe:
  // GitHub's objects are content-addressed, so a re-POST of the
  // identical tree/commit yields the identical SHA; at most one orphan
  // object is left behind, and only the ref move publishes a commit.
  // The PATCH is idempotent too (same sha), but its RESPONSE may be
  // lost — see moveRefSafe below, which verifies first instead of
  // retrying blindly.
  const makeCommit = (parentSha, treeSha) => withRetry(() => ghFetch(token, `/repos/${repo}/git/commits`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, tree: treeSha, parents: [parentSha] }), timeoutMs,
  }), { baseDelayMs: retryDelayMs, request: requestDetail('POST', `/repos/${repo}/git/commits`, null) });
  const moveRef = (sha) => withRetry(() => ghFetch(token, `/repos/${repo}/git/refs/heads/${encodeURIComponent(br)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sha }), timeoutMs,
  }), { baseDelayMs: retryDelayMs, request: requestDetail('PATCH', `/repos/${repo}/git/refs/heads/${br}`, null) });
  // Round 27 — the ref read can lag a just-landed write: never judge
  // on a single stale read. One withRetry-wrapped ref GET, reused by
  // the polling verify below.
  const readRefOnce = () => withRetry(() => ghFetch(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(br)}`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/ref/heads/${br}`, null) });
  const refMovedError = () => Object.assign(new Error(`The branch ${br} moved while the delete was being verified — the commit was created but the branch points elsewhere. Nothing was lost; try the delete again.`), { status: 409, code: 'ref_moved', repo, branch: br });
  // Round 27 — truth check: are ALL delete targets already gone from
  // the tree at the given head? If yes, the delete took effect
  // (whoever's commit is HEAD now) — report success, never an error,
  // never a second delete. A truncated tree cannot prove absence, so
  // it answers "not gone" (the ref_moved error then stands, and the
  // retry / already_deleted path resolves it).
  // Round 29 — a 404 on the tree fetch means the tree is EMPTY
  // (probe-proven 2026-12-02: GET /git/trees/<commit-sha> answers
  // 404 when that commit's tree is empty — /tmp/probe_tree_commit_sha.py).
  // The head came from the ref read, so the commit is real — and an
  // empty tree means the targets are certainly gone. Other errors
  // still throw.
  const targetsGoneAt = async (head) => {
    let t;
    try {
      t = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees/${encodeURIComponent(head)}?recursive=1`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/trees/${head}?recursive=1`, null) });
    } catch (e) {
      if (e?.status === 404) return true;
      throw e;
    }
    if (t?.truncated) return false;
    const present = new Set((t.tree || []).map((n) => n.path));
    return targets.every((p) => !present.has(p));
  };
  // Round 25 — NO success is claimed before the branch is verified:
  // after the PATCH, re-read the ref and confirm it points at the new
  // commit. Round 27 — poll while the ref still shows the OLD head
  // (oldHead, the commit's parent): that is the lag signature, not a
  // move. Up to VERIFY_POLL_ATTEMPTS reads, VERIFY_POLL_DELAY_MS
  // apart (about 10s total, round 29 — the 4 x 700ms window was
  // outrun by GitHub's read lag on the live 15:55 CET delete). A ref
  // that settles on our sha = success. A ref that settles on a
  // DIFFERENT sha is a genuine move — but the tree is checked first:
  // targets gone = the delete took effect, report success (returning
  // the current head). Only targets-still-present is a real ref_moved,
  // and it stays final (round 25): no second delete is ever built on
  // top of it.
  const verifyRef = async (sha, oldHead = headSha) => {
    let current = null;
    for (let attempt = 0; attempt < VERIFY_POLL_ATTEMPTS; attempt += 1) {
      const ref = await readRefOnce();
      current = ref.object?.sha;
      if (current === sha) return sha;
      if (current !== oldHead) break;
      if (attempt < VERIFY_POLL_ATTEMPTS - 1) await retrySleep(VERIFY_POLL_DELAY_MS);
    }
    if (current && current !== oldHead && (await targetsGoneAt(current))) return current;
    throw refMovedError();
  };
  // Round 33 (A5): the shared safe ref-move — same behaviour as the
  // old inline moveRefSafe, now unified with publish. The verify step
  // is STRICT here (delete): a ref that settles elsewhere with the
  // targets still present is a genuine ref_moved, final.
  const moveRefSafe = async (sha, oldHead = headSha) => {
    const res = await safeUpdateRef({
      token, repo, branch: br, sha, oldHead,
      moveRef, readHead,
      report,
      verify: (s, o) => { report('verifying'); return verifyRef(s, o).then((h) => ({ ok: true, head: h })); },
      onMoved: async (current) => {
        if (await targetsGoneAt(current)) return { ok: true, head: current };
        throw Object.assign(new Error(`The branch ${br} moved while the delete was being applied — the commit was created but the branch points elsewhere. Nothing was lost; try the delete again.`), { status: 409, code: 'ref_moved', repo, branch: br });
      },
    });
    return res.head;
  };
  // Round 25 — deleting the last file(s) of a repo is now ONE Git Data
  // commit, not the round-19 sequential Contents fallback (one commit
  // PER FILE, no progress, any stall hung the whole delete). The
  // fallback is DELETED: probe-proven 2026-12-02 (throwaway repos
  // test-empty-tree-25/25b, created + deleted) that a commit on the
  // well-known empty tree SHA succeeds (201) and the ref move empties
  // the repo (contents then lists []). POST /git/trees {"tree": []}
  // 422s, so the tree is never POSTed for this path — the commit
  // references EMPTY_TREE_SHA directly.
  const remainingBlobs = (tree.tree || []).filter((n) => n.type === 'blob' && !targets.includes(n.path));
  if (remainingBlobs.length === 0) {
    report('committing');
    const commit = await makeCommit(headSha, EMPTY_TREE_SHA);
    return moveRefSafe(commit.sha);
  }
  report('committing');
  const treeBody = JSON.stringify({ base_tree: baseTreeSha, tree: entries });
  const newTree = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: treeBody, timeoutMs: timeoutForBytes(treeBody.length),
  }), { baseDelayMs: retryDelayMs, request: requestDetail('POST', `/repos/${repo}/git/trees`, treeBody.length) });
  const commit = await makeCommit(headSha, newTree.sha);
  try {
    return await moveRefSafe(commit.sha);
  } catch (e) {
    // 422 or 409 on the ref move is a stale parent, not a token
    // problem: HEAD moved after the commit was created. GitHub answers
    // the same stale-HEAD race with 409 ("the branch is out of date")
    // as well as 422 — the live 10:47 CET publish to rapid-fox failed
    // exactly this way. Round 23: the ref READ can also lag a just-
    // landed write for a second or two (replication lag): the read
    // returns the pre-write HEAD, the commit is parented on it, the
    // PATCH 422s, and an immediate re-read returns the SAME stale
    // HEAD — the live second-delete 422. So wait briefly, then re-read
    // HEAD and REBUILD the delete from the fresh tree: entries are
    // re-validated against the new base tree, so a target that is
    // already gone is dropped instead of 422ing — and if nothing is
    // left to delete, return the current HEAD as an already-deleted
    // success (zero new writes). Rebuilding (not reusing the old
    // tree) also keeps files added to the new HEAD from being dropped
    // by the retry commit. If HEAD did not move even after the wait,
    // the 422/409 is real — surface it plainly with its path.
    // Round 25: a ref_moved verify failure is final — the ref DID
    // move to our commit and something else moved it after us.
    // Rebuilding here would commit a second delete for a file that
    // is already gone, and would hide the real error.
    // Round 27: the tree truth check already ran before this error
    // was thrown (targets still present), so there is nothing to
    // recover by rebuilding — the delete genuinely did not take
    // effect.
    if (e?.code === 'ref_moved') throw e;
    if (e?.status !== 422 && e?.status !== 409) throw e;
    await retrySleep(RETRY_BASE_DELAY_MS * 2);
    report('reading');
    const retryHeadSha = await readHead();
    if (retryHeadSha === headSha) throw e;
    const retryHeadCommit = await withRetry(() => ghFetch(token, `/repos/${repo}/git/commits/${retryHeadSha}`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/commits/${retryHeadSha}`, null) });
    const retryBaseTreeSha = retryHeadCommit.tree?.sha;
    const retryTree = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees/${encodeURIComponent(retryHeadSha)}?recursive=1`, { timeoutMs }), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/trees/${retryHeadSha}?recursive=1`, null) });
    assertTreeComplete(retryTree, repo, br);
    const retryByPath = new Map((retryTree.tree || []).map((n) => [n.path, n]));
    const stillThere = targets.filter((p) => retryByPath.has(p));
    if (stillThere.length === 0) return retryHeadSha; // already deleted by the earlier operation
    // Round 33 (A2): same conflict check on the REBUILT plan — the
    // seconds between the first commit attempt and the rebuild are
    // another window for a concurrent edit.
    checkDeleteConflicts(retryByPath, stillThere);
    const retryEntries = stillThere.map((p) => {
      const n = retryByPath.get(p);
      return { path: p, mode: n?.mode || '100644', type: n?.type || 'blob', sha: null };
    });
    report('preparing');
    const retryRemaining = (retryTree.tree || []).filter((n) => n.type === 'blob' && !stillThere.includes(n.path));
    if (retryRemaining.length === 0) {
      // Round 25: same empty-tree path as the main flow — one commit
      // on the well-known empty tree SHA, no sequential Contents loop.
      report('committing');
      const retryCommit = await makeCommit(retryHeadSha, EMPTY_TREE_SHA);
      return moveRefSafe(retryCommit.sha, retryHeadSha);
    }
    report('committing');
    const retryTreeBody = JSON.stringify({ base_tree: retryBaseTreeSha, tree: retryEntries });
    const retryTreeRes = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: retryTreeBody, timeoutMs: timeoutForBytes(retryTreeBody.length),
    }), { baseDelayMs: retryDelayMs, request: requestDetail('POST', `/repos/${repo}/git/trees`, retryTreeBody.length) });
    const retryCommit = await makeCommit(retryHeadSha, retryTreeRes.sha);
    return moveRefSafe(retryCommit.sha, retryHeadSha);
  }
}

// Remove a file or a whole directory from the demo tree (in place).
export function removeFromDemo(tree, targetPath) {
  const parts = targetPath.split('/');
  let level = tree;
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = level.find((n) => n.name === parts[i] && n.type === 'dir');
    if (!dir) return false;
    level = dir.children || [];
  }
  const idx = level.findIndex((n) => n.name === parts[parts.length - 1]);
  if (idx < 0) return false;
  level.splice(idx, 1);
  return true;
}

export async function createRepo(token, { name, description, isPrivate, autoInit }) {
  return ghFetch(token, '/user/repos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description, private: isPrivate, auto_init: autoInit }),
  });
}

// --- base64 (handles UTF-8 safely) ---
export function encodeBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
export function decodeBase64(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
export function encodeBytesBase64(uint8) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < uint8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// --- code folding helpers (pure, unit-tested) ---
// A line ending in "{" opens a foldable brace block; foldBlockEnd returns
// the line index of its matching "}" (or the last line if unbalanced).
export function foldBlockEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) { if (ch === '{') depth += 1; if (ch === '}') depth -= 1; }
    if (i > start && depth <= 0) return i;
  }
  return lines.length - 1;
}
export const isFoldableLine = (lines, i) =>
  lines[i].trimEnd().endsWith('{') && foldBlockEnd(lines, i) > i + 1;

// --- relative time (real, from a timestamp) ---
export function relTime(isoOrDate, lang) {
  const t = new Date(isoOrDate).getTime();
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  const ar = lang === 'ar';
  if (mins < 1) return ar ? 'الآن' : 'just now';
  if (mins === 1) return ar ? 'منذ دقيقة' : '1 minute ago';
  if (mins === 2) return ar ? 'منذ دقيقتين' : '2 minutes ago';
  if (mins < 60) return ar ? `منذ ${mins} دقائق` : `${mins} minutes ago`;
  const hours = Math.round(mins / 60);
  if (hours === 1) return ar ? 'منذ ساعة' : '1 hour ago';
  if (hours === 2) return ar ? 'منذ ساعتين' : '2 hours ago';
  if (hours < 24) return ar ? `منذ ${hours} ساعات` : `${hours} hours ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return ar ? 'منذ يوم' : '1 day ago';
  if (days === 2) return ar ? 'منذ يومين' : '2 days ago';
  if (days < 7) return ar ? `منذ ${days} أيام` : `${days} days ago`;
  const weeks = Math.round(days / 7);
  if (weeks === 1) return ar ? 'منذ أسبوع' : '1 week ago';
  return ar ? `منذ ${weeks} أسابيع` : `${weeks} weeks ago`;
}

export function formatSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Repo size as shown on a repo card. GitHub reports repo `size` in whole
// kilobytes, so a repo holding a single 528 B file reports size 0 —
// rendering "0 B" even though the repo is not empty. "<1 KB" is true
// for both a sub-KB repo and a genuinely empty one.
export function formatRepoSize(sizeKb) {
  if (!sizeKb) return '<1 KB';
  return formatSize(sizeKb * 1024);
}

// --- Upload Centre: classify pending files against the repo ---
// Returns the same list with status: 'new' | 'update' | 'identical'.
// Comparison is by SHA: GitHub returns the blob SHA for an existing file;
// for text we compute the git blob SHA locally (sha1 of "blob <len>\0<bytes>").
export async function sha1Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-1', data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// Git blob SHA of raw bytes (works for binary too — the base64 content is
// decoded back to bytes first, so binary identical detection is exact).
export async function gitBlobShaBytes(bytes) {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(header.length + bytes.length);
  all.set(header);
  all.set(bytes, header.length);
  const hash = await crypto.subtle.digest('SHA-1', all);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function gitBlobSha(text) {
  return gitBlobShaBytes(new TextEncoder().encode(text));
}

// Round 34 (1) — the git blob SHA of a STAGED file, exactly as the
// publish will create it: text files hash their text, binary files
// hash their decoded bytes. classifyPending and the publish conflict
// check must agree on this value, or the stale comparison lies.
export async function stagedBlobSha(f) {
  try {
    return f.binary
      ? await gitBlobShaBytes(base64ToBytes(f.base64 || ''))
      : await gitBlobSha(f.text ?? '');
  } catch {
    return null;
  }
}
function base64ToBytes(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  // Round 24: fill the array in a plain loop. The old
  // Uint8Array.from(bin, (c) => c.charCodeAt(0)) materialised a giant
  // intermediate JS Array (one element per byte) and OOM'd on ~100 MB
  // inputs — exactly the files the raised cap now allows. The loop
  // decodes 105 MB in ~0.4s at ~107 MB heap.
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Classify pending files — exactly ONE recursive tree fetch, never
// file-by-file. GitHub's own upload page has NO comparison step at all:
// files appear in the list instantly. Our review keeps the
// new/update/identical labels, but they are computed in the background
// from that single tree and must NEVER block the list: the caller shows
// the staged files immediately with status 'pending' and swaps the
// labels in when this resolves. An empty destination repo (tree 404)
// marks everything new instantly — there is nothing to compare against.
// Any other tree failure also falls back to 'new' for every file: the
// publish step re-fetches each file's sha fresh anyway, so nothing is
// lost and no error is shown for a background hint.
// Round 33 (A4) — a stable fingerprint of the staged queue's CONTENT,
// for the UploadCentre classify effect's deps. The old deps
// ([pending.length, repo, basePath, branch]) never saw a file SWAPPED
// for another file with the same count — the old classification stuck.
// A 32-bit FNV-1a over name + size + a sample of the content (text
// head / base64 head) changes on any swap. It is a re-classify
// TRIGGER, not an identity proof (classification itself re-fetches
// the tree), so a hash collision is harmless — it only delays a
// re-classify until the next dep change.
export function pendingFingerprint(pending) {
  let h = 0x811c9dc5;
  const mix = (s) => { for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } };
  for (const f of pending || []) {
    mix(`${f.name || ''}|${f.size ?? 0}|${(f.text || '').slice(0, 256)}|${(f.base64 || '').slice(0, 64)};`);
  }
  return `q${pending?.length || 0}:${h.toString(16)}`;
}

export async function classifyPending({ mode, token, repo, branch, basePath, pending, demoTree }) {
  const withTarget = pending.map((f) => ({ ...f, target: [basePath, f.name].filter(Boolean).join('/') }));
  if (mode === 'demo') {
    return withTarget.map((f) => {
      const found = findInDemo(demoTree, f.target);
      if (!found) return { ...f, status: 'new' };
      if (found.content === f.text) return { ...f, status: 'identical' };
      return { ...f, status: 'update' };
    });
  }
  let treeMap = null;
  try {
    let tree = await listTreeRecursive(token, repo, branch || 'main');
    // Round 34 (5): a truncated tree must NOT fall back to "everything
    // is new" any more — that hid the conflict check's blind spot
    // (classify said "new", the publish skipped the check). Walk the
    // tree subdirectory by subdirectory instead; if even that cannot
    // prove the target states, fail plainly (tree_truncated, zero
    // writes) exactly like delete already does.
    if (tree.truncated) tree = await getCompleteTree(token, repo, branch || 'main');
    treeMap = new Map((tree.tree || []).filter((n) => n.type === 'blob').map((n) => [n.path, n.sha]));
  } catch (e) {
    // A truncated tree that getCompleteTree could not prove either:
    // fail plainly — never classify against a partial list.
    if (e?.code === 'tree_truncated') throw e;
    // 404 = empty repo (no tree yet) or missing branch: everything is new.
    // Any other failure: same fallback — never block the review.
    treeMap = new Map();
  }
  // Round 34 (1): the seen SHAs for the stale check below.
  let seen = null;
  try { seen = await getSeenShas(repo, branch || 'main'); } catch { seen = null; }
  const out = [];
  for (const f of withTarget) {
    const remoteSha = treeMap.get(f.target);
    if (!remoteSha) { out.push({ ...f, status: 'new' }); continue; }
    try {
      const localSha = await stagedBlobSha(f);
      // Round 34 (1) — STALE: the staged content matches a version of
      // this path the app has SEEN before, while the remote now holds
      // another one. The staged copy is OLD, not the user's own edit
      // (a fresh edit has a SHA nobody has seen). The row warns early;
      // the publish-time conflict check below is what BLOCKS it.
      const stale = localSha != null && localSha !== remoteSha && seenHas(seen, f.target, localSha);
      out.push({ ...f, status: localSha === remoteSha ? 'identical' : 'update', sha: remoteSha, stale });
    } catch {
      out.push({ ...f, status: 'update', sha: remoteSha });
    }
  }
  return out;
}

export function findInDemo(tree, targetPath) {
  const parts = targetPath.split('/');
  let level = tree;
  for (let i = 0; i < parts.length; i++) {
    const node = level.find((n) => n.name === parts[i]);
    if (!node) return null;
    if (i === parts.length - 1) return node.type === 'file' ? node : null;
    level = node.children || [];
  }
  return null;
}

// --- Bulk publish, the way GitHub handles a big upload (round 15:
//     inline content in the tree) ---
// GitHub's own docs ("REST API endpoints for Git trees"): a tree entry
// takes EITHER `sha` OR `content` — "`content`: The content you want
// this file to have. GitHub will write this blob out and use that SHA
// for this entry." So text files go INLINE in POST /git/trees and GitHub
// creates their blobs server-side: no blob POST per text file at all.
// Binary files cannot use this path (`content` is a UTF-8 string) and
// still get individual blob POSTs with base64, whose SHAs go in the tree.
// Real implementations batch the tree entries (~400 entries / ~28 MiB
// per request) and chain the batches via base_tree; we cap at 200
// entries / 5 MiB of JSON payload per request — well under that — so a
// 236-file upload is a handful of tree POSTs instead of 236 blob POSTs.
// The end is still ONE commit + ONE ref move for the whole upload, and
// progress advances per FILE (per blob, then per batch), never per batch
// alone. Round 17: every request in this flow is retried on transient
// failures (network / 429 / 5xx) and a file fails only if its own
// request fails after retries — see withRetry above.
//
// The text/binary decision is made from the RAW BYTES, never from the
// extension or the staged .text: .text is a lenient UTF-8 decode
// (invalid bytes become U+FFFD), so sending it inline would silently
// corrupt a file whose bytes are not valid UTF-8. Strict decode fails
// → blob POST. Text over 1 MiB also goes by blob POST: one huge inline
// entry would eat a whole batch's payload budget.
export const MAX_INLINE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_TREE_ENTRIES = 200;
export const MAX_TREE_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5 MiB
// Round 17 — upload resilience caps. A tree POST is one big JSON body:
// 10 MiB bodies died with "Failed to fetch" on the phone, so batches
// are capped well below that now. Round 26: a single file over 35 MiB
// is failed ALONE with its name and size — it must never kill the
// other files. The cap is GitHub's REAL API input limit, probe-proven
// 2026-12-02 (throwaway repos, deleted after): blob POST 35 MB -> 201,
// 40 MB -> 201, 42 MB -> 422 "input was too large"; Contents PUT
// 35 MB -> 201, 38 MB -> 201, 40 MB -> 422 "file is too large". The
// binding limit is the Contents path (the seed), which fails at 40 MB
// — so the cap is 35 MiB: proven on BOTH paths, with 5 MB margin below
// the Contents failure point. Round 24's 100 MiB cap was wrong: it
// copied the Git Data blob docs, but the API rejects ~40+ MB inputs.
// Binaries over 1 MiB go one at a time, largest first, before the tree POSTs.
export const MAX_SINGLE_FILE_BYTES = 35 * 1024 * 1024; // 35 MiB raw
export const LARGE_BLOB_BYTES = 1024 * 1024; // 1 MiB raw
export const RETRY_ATTEMPTS = 3;
export const RETRY_BASE_DELAY_MS = 700; // 700ms, 1400ms, 2800ms
// Round 25 — request timeouts. GitHub answers in <2s normally; a
// request that has not answered in 30s is stuck (dead phone connection,
// stalled proxy), not slow — ghFetch aborts it so the UI can show an
// error and the button can unstick instead of hanging on "Deleting..."
// forever (live screenshot 43661_2_nc2m.png). A timeout is a NETWORK
// failure: it retries like any transient error. Large bodies need
// longer — a blob POST carrying tens of MB of base64 cannot finish in
// 30s on a phone — so body-carrying writes scale with payload size:
// 2 minutes base + 1s per MB, capped at 10 minutes. A 40 MB base64
// blob POST gets ~160s; a small tree POST stays near the base.
export const REQUEST_TIMEOUT_MS = 30000;
export const BODY_TIMEOUT_BASE_MS = 120000;
export const BODY_TIMEOUT_PER_MB_MS = 1000;
export const BODY_TIMEOUT_MAX_MS = 600000;
// Round 31: was 60s — GitHub's secondary rate limits usually ask
// for <=60s but can ask for a few minutes, and waiting only 60s of a
// 120s ask just earns another 403. Round 34: 1 hour — a legitimate
// GitHub Retry-After is now honoured in full; a wild header asking
// for days still caps here, so one retry can never stall the app
// longer than this.
export const RETRY_AFTER_MAX_MS = 3600000; // never wait out a rate limit longer than this per retry
// Round 35.3 — bare-403 floor: a 403 with no Retry-After and no
// Remaining-0 signal is treated as a possible secondary limit ONCE,
// waiting at least this long before the one retry (GitHub's docs
// say to wait at least a minute with no other signal). withRetry
// accepts a bare403FloorMs override so tests can pass a few ms;
// production callers never pass it.
export const BARE_403_FLOOR_MS = 60_000;
export function timeoutForBytes(bytes) {
  const mb = Math.ceil((bytes || 0) / (1024 * 1024));
  return Math.min(BODY_TIMEOUT_MAX_MS, BODY_TIMEOUT_BASE_MS + mb * BODY_TIMEOUT_PER_MB_MS);
}
// Round 27 — verify polling. GitHub's ref read can lag a just-landed
// write for a second or two (replication lag): the live 14:47 CET
// delete reported ref_moved on a delete that had actually landed
// (the file was gone from GitHub; a manual Refresh proved it).
// verifyRef therefore polls while the ref still shows the OLD head
// (the lag signature): VERIFY_POLL_ATTEMPTS reads,
// VERIFY_POLL_DELAY_MS apart — about 10s total including read
// latency — before it may declare ref_moved. A ref that settles on
// a DIFFERENT sha is a genuine move, but even then the TREE is
// checked first: if the targets are gone from that head, the delete
// took effect and success is reported, never an error.
// Round 29 — the window was 4 reads x 700ms (~2–3s) and the live
// 15:55 CET delete (574 files, silent-ember) STILL false-alarmed:
// GitHub's read lagged longer than the window, so verifyRef threw
// ref_moved without ever running the truth check. 10 reads x 1s
// covers the observed lag with margin; polling still stops the
// moment the ref converges, so a fast delete verifies just as
// quickly as before.
export const VERIFY_POLL_ATTEMPTS = 10;
export const VERIFY_POLL_DELAY_MS = 1000; // 1s
// Round 25 — the well-known empty tree SHA (4b825dc...). GitHub's Git
// Data API cannot CREATE an empty tree (POST /git/trees {"tree": []}
// 422s "Invalid tree info" — probe-proven 2026-12-02, throwaway repo
// test-empty-tree-25), but a commit can REFERENCE this universal empty
// tree object directly (probe-proven, throwaway repo
// test-empty-tree-25b: commit 201, ref move 200, contents then lists
// []). Deleting the last files of a repo is therefore ONE Git Data
// commit on this tree — the round-19 sequential Contents fallback
// (one commit per file) is deleted.
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
// Round 25 — GitHub caps a recursive tree read at 100k entries / 7 MB
// and answers truncated: true beyond that. A delete built from a
// truncated tree could MISS files (delete a partial list) or validate
// against a wrong tree — never proceed: fail plainly, zero writes.
// (Publish classification is only a hint: a truncated tree there just
// means "compare against nothing" — every file is new, which is safe:
// the publish uploads everything and overwrites nothing wrongly.)
export function treeTruncatedError(repo, branch) {
  return Object.assign(new Error(`The file list of ${repo} on branch ${branch} is too large to read in one go (GitHub's limit). Nothing was changed.`), { code: 'tree_truncated', repo, branch });
}
export function assertTreeComplete(tree, repo, branch) {
  if (tree?.truncated) {
    throw treeTruncatedError(repo, branch);
  }
}

// Round 34 (5) — a COMPLETE tree when the recursive read truncates.
// GitHub's recursive tree caps at 100k entries / 7 MB, but a
// non-recursive tree read has no such cap per directory: fetch the
// root non-recursively, then fetch each subdirectory recursively by
// its own SHA and prefix the paths. If ANY subdirectory still
// truncates, the tree cannot be proven — fail plainly with
// tree_truncated and ZERO writes (exactly like delete already does).
// `treeish` is a branch name or a commit SHA (the publish conflict
// check fetches by head SHA).
// Round 35.1 — recursive descent for a subdirectory whose recursive
// fetch truncates: fetch it non-recursively, then recurse into ITS
// subdirectories the same way. Bounded: at most
// COMPLETE_TREE_MAX_DEPTH levels below a top-level subdirectory and
// COMPLETE_TREE_MAX_ENTRIES entries total — beyond that the tree
// genuinely cannot be proven and tree_truncated is thrown with ZERO
// writes (as before). The depth cap also terminates a pathological
// cycle (a tree SHA that contains itself). `out` is filled in place;
// the caller throws away a partial `out` when this throws.
const COMPLETE_TREE_MAX_DEPTH = 8;
const COMPLETE_TREE_MAX_ENTRIES = 100000;
async function collectSubtree(token, fullName, treeish, sha, prefix, depth, out) {
  if (depth > COMPLETE_TREE_MAX_DEPTH) throw treeTruncatedError(fullName, treeish);
  const sub = await withRetry(() => ghFetch(token, `/repos/${fullName}/git/trees/${sha}?recursive=1`), { request: requestDetail('GET', `/repos/${fullName}/git/trees/${sha}?recursive=1`, null) });
  if (!sub?.truncated) {
    for (const s of sub.tree || []) {
      if (out.length >= COMPLETE_TREE_MAX_ENTRIES) throw treeTruncatedError(fullName, treeish);
      out.push({ ...s, path: `${prefix}/${s.path}` });
    }
    return;
  }
  // Truncated even recursively: descend one level deeper.
  const dir = await withRetry(() => ghFetch(token, `/repos/${fullName}/git/trees/${sha}`), { request: requestDetail('GET', `/repos/${fullName}/git/trees/${sha}`, null) });
  if (dir?.truncated) throw treeTruncatedError(fullName, treeish);
  for (const n of dir.tree || []) {
    if (n.type === 'tree') await collectSubtree(token, fullName, treeish, n.sha, `${prefix}/${n.path}`, depth + 1, out);
    else {
      if (out.length >= COMPLETE_TREE_MAX_ENTRIES) throw treeTruncatedError(fullName, treeish);
      out.push({ ...n, path: `${prefix}/${n.path}` });
    }
  }
}

export async function getCompleteTree(token, fullName, treeish, seenBranch = treeish) {
  const root = await withRetry(() => ghFetch(token, `/repos/${fullName}/git/trees/${encodeURIComponent(treeish)}`), { request: requestDetail('GET', `/repos/${fullName}/git/trees/${treeish}`, null) });
  if (root?.truncated) throw treeTruncatedError(fullName, treeish);
  const out = [];
  for (const n of root.tree || []) {
    if (n.type === 'tree') {
      await collectSubtree(token, fullName, treeish, n.sha, n.path, 1, out);
    } else {
      if (out.length >= COMPLETE_TREE_MAX_ENTRIES) throw treeTruncatedError(fullName, treeish);
      out.push(n);
    }
  }
  // The subtrees just fetched are observed state too — record them
  // under the BRANCH (when the tree was fetched by commit SHA, the
  // caller passes the branch so the seen-set stays findable).
  try {
    const entries = out.filter((n) => n?.type === 'blob' && typeof n.sha === 'string').map((n) => [n.path, n.sha]);
    if (entries.length) await rememberSeenShas(fullName, seenBranch, entries);
  } catch { /* seen-set is best-effort */ }
  return { tree: out, truncated: false };
}

// Strict UTF-8 decode: the string when the bytes are valid UTF-8, null
// otherwise (a binary file, or text in another encoding).
export function decodeUtf8Strict(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
}
function fileBytes(f) {
  if (f.base64 != null) return base64ToBytes(f.base64);
  return new TextEncoder().encode(f.text ?? '');
}

// Split tree entries into batches that stay under the caps above.
// Payload is estimated from the JSON size of each entry; the small
// wrapper overhead (base_tree + brackets) is negligible against the
// 10 MiB cap. A single entry can never exceed the payload cap on its
// own: inline content is capped at 1 MiB and blob entries are one sha.
export function splitTreeBatches(entries) {
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const e of entries) {
    const n = new TextEncoder().encode(JSON.stringify(e)).length;
    if (cur.length > 0 && (cur.length >= MAX_TREE_ENTRIES || curBytes + n > MAX_TREE_PAYLOAD_BYTES)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(e);
    curBytes += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export async function publishFilesBulk({ mode, token, repo, branch, message, files, demoTree, onProgress, t = null, retryDelayMs = RETRY_BASE_DELAY_MS, concurrency = 5, forcePaths = [] }) {
  const toPublish = files.filter((f) => f.status !== 'identical');
  // Round 35 — the landed head SHA. The return value stays the
  // per-file results ARRAY, but the SHA of the commit that actually
  // landed on the branch rides on it as results.headSha (string, or
  // null when nothing was committed) so the caller can tell the
  // SyncEngine exactly which head its own write produced — the engine
  // adopts ONLY that SHA silently. Set to the seed commit SHA after a
  // seed-only publish, to commit.sha after the main commit + ref move
  // lands (including a rebuildAndRetryMove), and to commit.sha on the
  // empty-branch POST /git/refs path. Early returns below carry
  // whatever has landed so far (possibly the seed SHA, or null).
  let landedHeadSha = null;
  const withHead = (arr) => { arr.headSha = landedHeadSha; return arr; };
  if (toPublish.length === 0) return withHead([]);
  if (mode === 'demo') {
    for (const f of toPublish) insertIntoDemo(demoTree, f.target, f.text ?? '');
    onProgress && onProgress(toPublish.length, toPublish.length);
    return withHead(toPublish.map((f) => ({ ...f, ok: true })));
  }
  // Round 17 — per-file results. A file fails ONLY if its OWN request
  // fails after retries (or it is oversized). The successful set still
  // publishes in ONE commit + ONE ref move; failed files are listed
  // with their own error and stay staged for a retry. A failure that
  // escapes this function is batch-level (pre-flight auth, commit, ref
  // move) and still THROWS — the caller records it as ONE line.
  const failed = new Map(); // target -> error string
  const failFile = (f, err) => failed.set(f.target, errorText(err, t, repo));
  const tooLarge = (f, bytes) => (t?.fileTooLarge || '{name} is too large for GitHub\'s API ({size}). GitHub refuses files over 35 MB through its API — push a file this large from a computer with git instead.')
    .replace('{name}', f.target).replace('{size}', formatSize(bytes));
  const finish = () => withHead(toPublish.map((f) => (failed.has(f.target) ? { ...f, ok: false, error: failed.get(f.target) } : { ...f, ok: true })));
  // Write pre-flight FIRST: resolve the real branch from the repo and
  // prove the token can see the repo, before a single blob is created.
  // An expired token (401) or an invisible repo (404) aborts here, at
  // once, with a plain message — never after 236 per-file failures.
  // Only once the repo is proven visible may a 404 on the branch ref
  // mean "empty branch" (the old code swallowed ANY ref 404 as empty,
  // including "token cannot see this repo", and then marched on to
  // fail every blob one by one). Round 22: a 409 on the ref read means
  // the same thing — GitHub's "Git Repository is empty" on a repo
  // with no commits yet.
  const { branch: br, defaultBranch } = await resolveWriteBranch({ token, repo, branch });
  // Head commit + base tree (none on an empty branch), and the mode map.
  // These reads are retried on transient failures, like every other
  // request in this publish; 401/404/409 pass straight through (not
  // transient) — 404/409 on the ref read mean "empty branch" and are
  // handled in the catch below, the rest still fail fast here.
  let headSha = null;
  let baseTreeSha = null;
  try {
    const ref = await withRetry(() => ghFetch(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(br)}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/ref/heads/${br}`, null) });
    headSha = ref.object?.sha || null;
  } catch (e) {
    // Round 22: on a repo with NO commits yet, GitHub answers the ref
    // GET with 409 "Git Repository is empty" — NOT 404. The live
    // 2026-12-02 browser test (round-21 build) failed all three
    // publishes exactly this way — rapid-fox AND a brand-new empty
    // repo: the 409 killed the publish before a single blob was
    // created, and ghFetch's generic 409 text made it look like a
    // content conflict. Treat 409 on the ref read exactly like a
    // missing ref: headSha stays null (empty branch) and the flow
    // proceeds normally — blobs, trees, root commit, then POST
    // /git/refs to create the branch. A 409 never means "branch not
    // found": there are no branches at all yet.
    if (e?.status === 404 || e?.status === 409) {
      if (e?.status === 404 && br !== defaultBranch) throw branchNotFoundError(br, repo);
      headSha = null; // genuinely empty branch: repo is visible, ref missing (404) or repo has no commits (409)
    } else throw e; // 401 etc: fail fast, no blobs attempted
  }
  const modeByPath = new Map();
  if (headSha) {
    const headCommit = await withRetry(() => ghFetch(token, `/repos/${repo}/git/commits/${headSha}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/commits/${headSha}`, null) });
    baseTreeSha = headCommit.tree?.sha || null;
    let tree = null;
    try {
      tree = await withRetry(() => listTreeRecursive(token, repo, br), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/trees/${br}?recursive=1`, null) });
    } catch (e) {
      // Round 28: GitHub's trees endpoint 404s when the current tree
      // is EMPTY — a repo WITH commits whose every file was deleted
      // (the live silent-ember case, 2026-12-02: 167 commits, empty
      // tree, publish failed with HTTP 404 on .../git/trees/main).
      // The ref read above SUCCEEDED, so this is not "repo not found":
      // there is simply nothing to compare against. Treat it as an
      // empty mode map (everything new, default mode) and carry on —
      // the tree batches below build on baseTreeSha (the empty-tree
      // SHA), which GitHub accepts: probe-proven (tree POST 201,
      // commit 201, PATCH 200, file visible). Any other failure still
      // fails fast here.
      if (e?.status === 404) tree = null;
      else throw e;
    }
    // Round 25: a truncated tree cannot be trusted for classification —
    // but classification is only a hint, so fall back to "everything is
    // new" (upload everything) instead of failing the publish. The
    // delete paths, where a partial list would be dangerous, fail
    // plainly instead — see assertTreeComplete.
    if (tree && !tree.truncated) for (const n of tree.tree || []) if (n.type === 'blob') modeByPath.set(n.path, n.mode);
  }
  // Round 24: the cap check must NOT decode the file first. Decoding a
  // >35 MB file just to learn it is oversized would allocate its full
  // byte array for nothing (and the old Uint8Array.from decoder OOM'd
  // on it). The byte length is computed cheaply — from the base64
  // length (exact for valid base64) or from the staged file's own
  // size — and only files under the cap are ever decoded into bytes
  // below. A single file over the cap fails ALONE: it is excluded
  // here, the rest publish, and its line names it and its size.
  const cheapByteLength = (f) => {
    if (f.base64 != null) {
      const clean = f.base64.replace(/\n/g, '');
      const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
      return Math.floor((clean.length * 3) / 4) - pad;
    }
    if (typeof f.size === 'number') return f.size;
    return new TextEncoder().encode(f.text ?? '').length;
  };
  for (const f of toPublish) {
    const n = cheapByteLength(f);
    if (n > MAX_SINGLE_FILE_BYTES) failed.set(f.target, tooLarge(f, n));
  }
  // 1. Text (inline) vs binary (blob POST), decided from raw bytes.
  // Only files under the cap reach here, so nothing oversized is decoded.
  const prepared = toPublish.filter((f) => !failed.has(f.target)).map((f) => {
    const bytes = fileBytes(f);
    let inline = null;
    if (bytes.length <= MAX_INLINE_BYTES) inline = decodeUtf8Strict(bytes);
    return { file: f, bytes, inline, mode: modeByPath.get(f.target) || '100644' };
  });
  let live = prepared;
  // Round 23 — seed an empty repo via the Contents API. GitHub's Git
  // Data API cannot bootstrap a repo with no commits: POST /git/trees
  // on an empty repo answers 409 "Git Repository is empty" (proven by
  // a direct API probe, 2026-12-02: tree POST 409, Contents PUT 201,
  // tree POST 201 once HEAD exists). Round 22 fixed the ref READ, but
  // the tree POST is where the live publish died next — every file
  // failing with ".../git/trees" — so the first publishable file goes
  // up through the Contents API instead: PUT /repos/{repo}/contents/
  // {path} with base64 content creates main + the first commit. The
  // remaining files then go through the normal Git Data flow (blobs →
  // trees → one commit → PATCH ref move). A one-file batch is finished
  // by the seed PUT alone. This makes the FIRST publish to an empty
  // repo TWO commits (unavoidable — GitHub forces it); every later
  // publish stays one commit. No `branch` is sent on the seed PUT:
  // the probe proved the branch-less PUT creates the first commit on
  // the repo's default branch. A failed seed PUT throws plainly (with
  // its path) and aborts before any Git Data work; the files stay
  // staged. The seed file is the first publishable file in the batch's
  // existing deterministic order (oversized files are already excluded
  // from `live`).
  let seededTarget = null;
  if (!headSha && live.length > 0) {
    const seed = live[0];
    const seedPath = `/repos/${repo}/contents/${seed.file.target.split('/').map(encodeURIComponent).join('/')}`;
    const seedBody = JSON.stringify({ message, content: encodeBytesBase64(seed.bytes) });
    const seedReq = requestDetail('PUT', seedPath, seedBody.length);
    let seedRes;
    try {
      seedRes = await withRetry(() => ghFetch(token, seedPath, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: seedBody, timeoutMs: timeoutForBytes(seedBody.length),
      }), { baseDelayMs: retryDelayMs, request: seedReq });
    } catch (e) {
      // Round 33 (A5) — safe seed: a lost response means the PUT may
      // have landed while withRetry (correctly) retried the same PUT
      // and hit 422 'already exists' (create without sha) — even
      // though the seed file is already there. On that 422, GET the
      // file and compare content: identical → the seed landed, carry
      // on as if the PUT had succeeded (the ref re-read below finds
      // the real commit). Anything else → the original error.
      if (e?.status !== 422) throw e;
      const existing = await getFileText(token, repo, seed.file.target).catch(() => null);
      const same = !!existing?.rawBase64 && existing.rawBase64 === encodeBytesBase64(seed.bytes);
      if (!same) throw e;
      seedRes = { commit: { sha: null } }; // the ref re-read below finds the real commit
    }
    let seedHeadSha = seedRes?.commit?.sha || null;
    if (!seedHeadSha) {
      // Defensive: the PUT succeeded but returned no commit SHA —
      // re-read the ref directly (same 404/409 → empty handling).
      try {
        const ref2 = await withRetry(() => ghFetch(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(br)}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/ref/heads/${br}`, null) });
        seedHeadSha = ref2.object?.sha || null;
      } catch (e) {
        if (e?.status === 404 || e?.status === 409) seedHeadSha = null;
        else throw e;
      }
    }
    if (!seedHeadSha) {
      // The seed PUT said yes but no HEAD exists: do not march on to
      // a tree POST that GitHub will 409 — fail plainly with the path.
      throw Object.assign(new Error(`Something went wrong: no commit was created for the first file (${seedPath})`), { status: 409, code: 'http_409', repo });
    }
    const seedCommit = await withRetry(() => ghFetch(token, `/repos/${repo}/git/commits/${seedHeadSha}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/commits/${seedHeadSha}`, null) });
    headSha = seedHeadSha;
    landedHeadSha = seedHeadSha; // the seed commit landed: a seed-only publish reports it
    baseTreeSha = seedCommit.tree?.sha || null;
    seededTarget = seed.file.target;
    live = live.filter((p) => p !== seed);
    onProgress && onProgress(1, toPublish.length);
  }
  const blobFiles = live.filter((p) => p.inline === null);
  // 2. Binary / oversized blobs. Blobs never move the branch ref, so a
  //    failed blob only costs its own file. Large binaries go ONE AT A
  //    TIME, largest first: a ~10 MB base64 POST on a flaky phone
  //    connection is the request most likely to die — discover that
  //    before the small ones are spent, and never have two huge POSTs
  //    in flight at once. Small binaries keep the bounded pool.
  //    A blob that already succeeded is never re-uploaded: its SHA is
  //    reused from blobShas, and a retry re-POSTs only that one file.
  //    A 401/404 here still aborts the whole publish at once.
  const blobShas = new Map();
  // Round 23: the seed file (if any) is already published — count it
  // so progress never restarts at 0 after the seed.
  let done = seededTarget ? 1 : 0;
  const postBlob = async (p) => {
    const content = p.file.base64 ?? encodeBase64(p.file.text ?? '');
    const body = JSON.stringify({ content, encoding: 'base64' });
    const req = requestDetail('POST', `/repos/${repo}/git/blobs`, body.length);
    const blob = await withRetry(() => ghFetch(token, `/repos/${repo}/git/blobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body, timeoutMs: timeoutForBytes(body.length),
    }), { baseDelayMs: retryDelayMs, request: req });
    blobShas.set(p.file.target, blob.sha);
    done += 1;
    onProgress && onProgress(done, toPublish.length);
  };
  const largeBlobs = blobFiles.filter((p) => p.bytes.length > LARGE_BLOB_BYTES).sort((a, b) => b.bytes.length - a.bytes.length);
  const smallBlobs = blobFiles.filter((p) => p.bytes.length <= LARGE_BLOB_BYTES);
  for (const p of largeBlobs) {
    try { await postBlob(p); }
    catch (e) {
      if (isAuthOrAccessError(e)) throw e; // token problem: abort everything
      failFile(p.file, e);
    }
  }
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(smallBlobs.length, 0)) }, async () => {
    while (next < smallBlobs.length) {
      const i = next; next += 1;
      try { await postBlob(smallBlobs[i]); }
      catch (e) {
        if (isAuthOrAccessError(e)) throw e; // token problem: abort everything
        failFile(smallBlobs[i].file, e);
      }
    }
  });
  await Promise.all(workers);
  // 3. Tree entries: inline `content` for text, `sha` for blob-POSTed
  //    files. Never both on one entry — GitHub rejects that. Failed
  //    and oversized files are left out here: they are reported in
  //    `finish()` and never reach the commit.
  const entries = live
    .filter((p) => !failed.has(p.file.target))
    .map((p) => (p.inline !== null
      ? { path: p.file.target, mode: p.mode, type: 'blob', content: p.inline }
      : { path: p.file.target, mode: p.mode, type: 'blob', sha: blobShas.get(p.file.target) }));
  if (entries.length === 0) {
    // Everything failed at the blob step (or was oversized): nothing
    // to commit. Report per file; no commit, no ref move.
    return finish();
  }
  // 4. Batched tree POSTs, chained via base_tree: batch 1 builds on the
  //    repo's base tree, batch 2 on batch 1's tree, and so on. Progress
  //    advances by the number of files in each batch as it lands.
  //    A batch that still fails after retries fails ALONE: its files
  //    are reported, and the next batch chains on the last GOOD base
  //    tree (currentBase is untouched), so the rest still publish.
  //
  // Round 28: this is a helper, not an inline loop, so a HEAD that
  // moved mid-publish can REBUILD the same entries on the NEW base
  // tree (see the fresh-head step and the 422/409 retry below): the
  // blob SHAs are reused, nothing is re-uploaded. It returns the final
  // tree sha (null when every batch failed) and the entries whose
  // batches actually landed — only those may be replayed on a rebuild.
  const postTreeBatches = async (batchEntries, baseSha, countProgress) => {
    let currentBase = baseSha;
    let finalSha = null;
    const okEntries = [];
    for (const batch of splitTreeBatches(batchEntries)) {
      const treeBody = { tree: batch };
      if (currentBase) treeBody.base_tree = currentBase;
      const bodyLen = JSON.stringify(treeBody).length;
      const req = requestDetail('POST', `/repos/${repo}/git/trees`, bodyLen);
      let newTree;
      try {
        newTree = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(treeBody), timeoutMs: timeoutForBytes(bodyLen),
        }), { baseDelayMs: retryDelayMs, request: req });
      } catch (e) {
        if (isAuthOrAccessError(e)) throw e; // token problem: abort everything
        for (const en of batch) {
          const f = toPublish.find((x) => x.target === en.path);
          if (f) failFile(f, e);
        }
        continue;
      }
      currentBase = newTree.sha;
      finalSha = newTree.sha;
      okEntries.push(...batch);
      if (countProgress) {
        // Only the INLINE entries in this batch are newly done: the blob
        // entries were already counted when their blob POSTs finished.
        // Counting the whole batch would double-count binary files.
        // A rebuild does not count again — its files were already
        // counted when they first landed.
        done += batch.filter((e) => 'content' in e).length;
        onProgress && onProgress(done, toPublish.length);
      }
    }
    return { finalTreeSha: finalSha, okEntries };
  };
  let { finalTreeSha, okEntries } = await postTreeBatches(entries, baseTreeSha, true);
  if (!finalTreeSha) {
    // Every tree batch failed: nothing to commit.
    return finish();
  }
  // Round 33 (A2) — SHA conflict protection. classifyPending records
  // the remote SHA each staged file had when it was classified
  // (f.sha; 'new' files have none). Before the commit is published,
  // every target is compared with the LATEST tree: a target whose blob
  // changed since staging is a CONFLICT — never silently overwritten
  // (the round-28 rebuild replayed okEntries onto the new head's tree
  // without this comparison, so a concurrent edit to the SAME file
  // vanished from the tip). New file whose path now exists → conflict;
  // target gone since staging → conflict; changed non-target file →
  // preserved (round-28 behaviour). forcePaths (targets the user
  // approved to overwrite after seeing the conflict) skip the check.
  // Round 34 (1) — STALE: a target whose STAGED content matches a
  // blob SHA the app has SEEN for this path, while the remote holds
  // another one, is a conflict too — the staged copy is OLD (the
  // GitHub edit happened BEFORE re-staging, so classify learned the
  // NEW sha as "expected"). Without this, the old content silently
  // overwrites the newer GitHub content (live test 3, 2026-12-03).
  // Round 34 (5) — a truncated tree no longer skips the check: the
  // tree is walked subdirectory by subdirectory (getCompleteTree),
  // and an unprovable tree fails plainly with tree_truncated.
  // The seed file is excluded — it was published by THIS flow, its
  // presence is expected.
  // Round 33 (A2, fix) — the SHAs THIS publish wrote, per target. A
  // rebuild's conflict check runs against a tree that may already
  // contain our own just-published files (our PATCH landed, then the
  // branch moved) — those are OURS, not a conflict. Without this,
  // every rebuild after a successful PATCH false-positived 'exists'
  // on our own files (proven live in verify24: the mock's PATCH
  // applies the tree, so the rebuild flagged both published files).
  // The map is built from the entries that landed (blob entries carry
  // their blob SHA; inline text entries get their git blob SHA).
  let publishedShas = new Map();
  const refreshPublishedShas = async () => {
    const m = new Map();
    for (const en of okEntries) {
      if (!en?.path) continue;
      if (en.sha) m.set(en.path, en.sha);
      else if (typeof en.content === 'string') m.set(en.path, await gitBlobSha(en.content));
    }
    publishedShas = m;
    // Round 34 (1): do NOT record these SHAs here. The conflict check
    // below reads the seen-set, and recording our own about-to-land
    // SHAs first would make EVERY normal update look stale (its own
    // staged SHA would already be "seen"). The SHAs are recorded once
    // the ref move lands, at the end of this function.
  };
  await refreshPublishedShas();
  const expectedByTarget = new Map(toPublish.map((f) => [f.target, f.sha || null]));
  const forceSet = new Set(forcePaths || []);
  const checkPublishConflicts = async (treeHeadSha) => {
    let tree;
    try {
      tree = await withRetry(() => ghFetch(token, `/repos/${repo}/git/trees/${encodeURIComponent(treeHeadSha)}?recursive=1`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/trees/${treeHeadSha}?recursive=1`, null) });
    } catch (e) {
      // Round 29: a 404 on a tree fetch by commit SHA means the tree
      // is EMPTY — every target is absent, so every update is a 'gone'
      // conflict and every new file is fine.
      if (e?.status === 404) tree = { tree: [], truncated: false };
      else throw e;
    }
    if (tree?.truncated) {
      // Round 34 (5): NEVER skip the check on a truncated tree — the
      // old code returned here (round-28 behaviour) and a publish
      // could silently overwrite on a partial list. Walk the tree
      // subdirectory by subdirectory instead; if even that cannot
      // prove the target states, getCompleteTree throws tree_truncated
      // and the publish aborts with ZERO writes.
      tree = await getCompleteTree(token, repo, treeHeadSha, br);
    }
    const byPath = new Map((tree.tree || []).map((n) => [n.path, n.sha]));
    // Round 34 (1): record the head tree just observed, and read the
    // seen-set for the stale check below.
    try {
      const entries = (tree.tree || []).filter((n) => n?.type === 'blob' && typeof n.sha === 'string').map((n) => [n.path, n.sha]);
      if (entries.length) await rememberSeenShas(repo, br, entries);
    } catch { /* best-effort */ }
    let seen = null;
    try { seen = await getSeenShas(repo, br); } catch { seen = null; }
    const conflicts = [];
    for (const f of toPublish) {
      if (failed.has(f.target) || forceSet.has(f.target)) continue;
      if (f.target === seededTarget) continue;
      const expected = expectedByTarget.get(f.target);
      const current = byPath.get(f.target) || null;
      // Our own file, landed by this publish (the rebuild runs after
      // our PATCH moved the ref): the new head's tree holds OUR blob
      // SHA for this path. Not a conflict — the other writer did not
      // touch it. A different SHA here means they DID overwrite it,
      // so the normal checks below still apply.
      const ours = publishedShas.get(f.target);
      if (ours != null && current === ours) continue;
      if (expected == null && current != null) conflicts.push({ path: f.target, kind: 'exists', remoteSha: current });
      else if (expected != null && current == null) conflicts.push({ path: f.target, kind: 'gone', expectedSha: expected });
      else if (expected != null && current !== expected) conflicts.push({ path: f.target, kind: 'changed', expectedSha: expected, remoteSha: current });
      else if (expected != null && current === expected) {
        // Round 34 (1) — STALE: classify and commit agree the remote
        // did not move since staging, but the STAGED content is an OLD
        // version of this file — it matches a blob SHA the app has
        // SEEN for this path, while the remote now holds another one.
        // The live 2026-12-03 failure: the GitHub-side edit happened
        // BEFORE re-staging, so classify learned the NEW sha as
        // "expected" and the old check passed — the staged old content
        // silently overwrote the newer GitHub content, with no
        // conflict screen at all. A fresh local edit has a SHA nobody
        // has seen, so it never trips this: only a known-old copy does.
        const stagedSha = await stagedBlobSha(f);
        if (stagedSha != null && stagedSha !== current && seenHas(seen, f.target, stagedSha)) {
          conflicts.push({ path: f.target, kind: 'stale', expectedSha: stagedSha, remoteSha: current });
        }
      }
    }
    if (conflicts.length) {
      throw Object.assign(new Error('Some files changed on GitHub since you staged them — review the conflicts before publishing.'), { status: 409, code: 'publish_conflict', conflicts, repo });
    }
  };
  // 5. ONE commit + ONE ref move for the whole upload (the successful
  //    set only). These are retried too — a network hiccup here must
  //    not lose a batch whose blobs and trees already landed.
  //
  // Round 20: HEAD is re-read FRESH immediately before the commit is
  // created — the same protection commitDelete got in round 19. The
  // publish spends a long time creating blobs and trees after the head
  // read at the start, and if HEAD moved in between (the user's own
  // earlier operations — a folder create, a delete, another publish),
  // a commit parented on the stale HEAD makes the PATCH 422: GitHub
  // refuses the non-fast-forward ref move. That was the live "first
  // publish fails with HTTP 422, the retry succeeds" on the 236-file
  // Azr upload and on ZIP extracts.
  const freshHead = async () => {
    let ref;
    try {
      ref = await withRetry(() => ghFetch(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(br)}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/ref/heads/${br}`, null) });
    } catch (e) {
      // Round 22: 409 on the ref read is GitHub's "Git Repository is
      // empty" — the branch has no commits yet, same as a 404. Never
      // branch-not-found: there are no branches at all yet.
      if (e?.status === 404 || e?.status === 409) {
        if (e?.status === 404 && br !== defaultBranch) throw branchNotFoundError(br, repo);
        return null; // branch still has no commits: genuinely empty
      }
      throw e;
    }
    return ref.object?.sha || null;
  };
  // Round 28: the tree SHA of a head commit — the base a rebuilt tree
  // must be chained from. (The initial flow reads the head commit
  // inline above; the rebuild paths below share this helper.)
  const headTreeSha = async (commitSha) => {
    const c = await withRetry(() => ghFetch(token, `/repos/${repo}/git/commits/${commitSha}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/commits/${commitSha}`, null) });
    return c.tree?.sha || null;
  };
  const freshHeadSha = await freshHead();
  if (freshHeadSha && freshHeadSha !== headSha) {
    // Round 28: HEAD moved during the blob/tree phase — the tree just
    // built is based on the OLD base tree. A commit parented on the new
    // HEAD but carrying the old tree would DROP the concurrent changes
    // from the branch tip (they stay in history via the parent, but
    // vanish from the tip) — ChatGPT Deep Review #3 Problem 1, verified
    // in this code: the old code "recreated the SAME tree as a new
    // commit on the new HEAD". Rebuild the tree on the NEW head's tree
    // instead, replaying only the entries that landed (okEntries) with
    // their already-created blob SHAs — no blob is ever re-uploaded.
    // The rebuilt commit then contains BOTH the concurrent changes AND
    // my files. If the rebuild fails entirely there is nothing to
    // commit: report per file (the failed files stay staged) — never
    // publish a stale tree.
    const newBase = await headTreeSha(freshHeadSha);
    const rebuilt = await postTreeBatches(okEntries, newBase, false);
    if (!rebuilt.finalTreeSha) return finish();
    finalTreeSha = rebuilt.finalTreeSha;
    okEntries = rebuilt.okEntries;
    headSha = freshHeadSha;
  } else if (freshHeadSha) {
    headSha = freshHeadSha;
  }
  const makeCommit = (parentSha, treeSha) => {
    const body = { message, tree: treeSha };
    if (parentSha) body.parents = [parentSha];
    const req = requestDetail('POST', `/repos/${repo}/git/commits`, JSON.stringify(body).length);
    return withRetry(() => ghFetch(token, `/repos/${repo}/git/commits`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), { baseDelayMs: retryDelayMs, request: req });
  };
  // NOTE: if the first commit POST actually landed but its response
  // was lost to a network failure, the retry creates a second,
  // identical commit object. That is harmless: only the ref move
  // below publishes a commit, and it points at exactly one of them;
  // the other stays an unreferenced object.
  const refPath = `/repos/${repo}/git/refs/heads/${encodeURIComponent(br)}`;
  const moveRef = (sha) => withRetry(() => ghFetch(token, refPath, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sha }),
  }), { baseDelayMs: retryDelayMs, request: requestDetail('PATCH', refPath, null) });
  // Round 33 (A5) — the publish path now uses the shared safe ref-move
  // (same as delete): a lost PATCH response is resolved by re-reading
  // the ref instead of a false failure. The verify step is LENIENT
  // here, unlike delete: the PATCH already returned 200, so the move
  // DID land — a ref read that still shows the old head after the
  // window is just lag, not a failure. A ref that settles on a
  // DIFFERENT head is a genuine move: the caller rebuilds (returns
  // { moved: head }).
  const publishVerify = async (sha, oldHead) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let current = null;
      try {
        const ref = await withRetry(() => ghFetch(token, `/repos/${repo}/git/ref/heads/${encodeURIComponent(br)}`), { baseDelayMs: retryDelayMs, request: requestDetail('GET', `/repos/${repo}/git/ref/heads/${br}`, null) });
        current = ref.object?.sha || null;
      } catch { current = null; }
      if (current === sha) return { ok: true, head: sha };
      if (current && current !== oldHead) return { moved: current };
      if (attempt < 2) await retrySleep(700);
    }
    // The PATCH returned 200 — the move landed; the read is lagging.
    return { ok: true, head: sha };
  };
  const publishMoveRefSafe = async (sha, oldHead) => safeUpdateRef({
    token, repo, branch: br, sha, oldHead,
    moveRef,
    // freshHead returns null on an empty branch; after our commit the
    // branch cannot be empty, so a null read is treated as "still the
    // old head" (one safe retry) rather than a move.
    readHead: async () => (await freshHead()) || oldHead,
    verify: publishVerify,
    onMoved: async (current) => ({ moved: current }),
  });
  // Rebuild the tree on a NEW head's tree and retry the move exactly
  // once — shared by the "branch moved after our PATCH" path and the
  // 422/409 stale-parent path. Never reuses the old tree (round 28):
  // the rebuilt commit contains BOTH the concurrent changes AND our
  // files. The conflict check runs again on the new head (a concurrent
  // edit to the SAME file during the rebuild window is still a
  // conflict). A failed rebuild reports per file via finish().
  const rebuildAndRetryMove = async (newHeadSha) => {
    const newBase = await headTreeSha(newHeadSha);
    const rebuilt = await postTreeBatches(okEntries, newBase, false);
    if (!rebuilt.finalTreeSha) return finish();
    await checkPublishConflicts(newHeadSha);
    const rebuiltCommit = await makeCommit(newHeadSha, rebuilt.finalTreeSha);
    const res = await publishMoveRefSafe(rebuiltCommit.sha, newHeadSha);
    if (res.moved) {
      throw Object.assign(new Error(`The branch ${br} moved again while publishing — nothing was lost; try the publish again.`), { status: 409, code: 'ref_moved', repo, branch: br });
    }
    landedHeadSha = rebuiltCommit.sha; // the rebuilt commit is the landed tip
    return null;
  };
  // Round 33 (A2): the conflict check runs BEFORE the commit is
  // created — a conflict must leave ZERO writes behind (no commit
  // object at all), not just an unreferenced one.
  if (headSha) await checkPublishConflicts(headSha);
  const commit = await makeCommit(headSha, finalTreeSha);
  if (headSha) {
    try {
      const moved = await publishMoveRefSafe(commit.sha, headSha);
      if (moved.moved) await rebuildAndRetryMove(moved.moved);
      else landedHeadSha = commit.sha; // the main commit + ref move landed
    } catch (e) {
      // 422 or 409 on the ref move is a stale parent, not a token
      // problem: HEAD moved after the commit was created. GitHub
      // answers the same stale-HEAD race with 409 ("the branch is out
      // of date") as well as 422 — the live 10:47 CET publish to
      // rapid-fox failed exactly this way. Re-read HEAD once and
      // rebuild on it (never reuse the old tree — round 28), then
      // retry the move exactly once. If HEAD did not move, the
      // 422/409 is real — surface it plainly with its path (neither
      // is a 404, never no_write_access).
      if (e?.status !== 422 && e?.status !== 409) throw e;
      const retryHeadSha = await freshHead();
      if (!retryHeadSha || retryHeadSha === headSha) throw e;
      await rebuildAndRetryMove(retryHeadSha);
    }
  } else {
    const refsPath = `/repos/${repo}/git/refs`;
    await withRetry(() => ghFetch(token, refsPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: `refs/heads/${br}`, sha: commit.sha }),
    }), { baseDelayMs: retryDelayMs, request: requestDetail('POST', refsPath, null) });
    landedHeadSha = commit.sha; // the branch was created at this commit
  }
  // Round 34 (1): the SHAs this publish WROTE are observed state now
  // that the ref move landed — a later staged copy matching one of
  // them is a KNOWN version, which is exactly what the stale check
  // needs. Recorded HERE, after the move — never before the conflict
  // check (see refreshPublishedShas above).
  try { if (publishedShas.size) await rememberSeenShas(repo, br, publishedShas); } catch { /* best-effort */ }
  return finish();
}

// Download a repository ZIP without leaving the app. The old code did
// window.open(…/archive/refs/heads/….zip) — that sends the user OUT to
// the system browser. Instead the codeload URL is fetched as a blob with
// the token in the header (private repos need it) and the download is
// triggered with an anchor, staying in-app. "Open on GitHub" stays an
// external link (it is one by nature); Download ZIP never is. Demo mode
// zips the sample tree with JSZip so the flow is testable end to end.
export async function downloadRepoZip({ mode, token, repo, branch, demoTree }) {
  const br = branch || repo.default_branch || 'main';
  const filename = `${repo.name}-${br}.zip`;
  let blob;
  if (mode === 'demo') {
    const zip = new JSZip();
    const add = (nodes) => {
      for (const n of nodes || []) {
        if (n.type === 'file') zip.file(n.path, n.content || '');
        else if (n.children) add(n.children);
      }
    };
    add(demoTree || []);
    blob = await zip.generateAsync({ type: 'blob' });
  } else {
    const res = await fetch(`https://codeload.github.com/${repo.full_name}/zip/refs/heads/${encodeURIComponent(br)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) throw Object.assign(new Error(res.status === 401 ? `Your saved token has expired or is invalid (401). Log out and log in again with a fresh token. (codeload.github.com/${repo.full_name}/zip/refs/heads/${br})` : `Something went wrong: HTTP ${res.status} (codeload.github.com/${repo.full_name}/zip/refs/heads/${br})`), { status: res.status, code: res.status === 401 ? 'token_expired' : res.status === 404 ? 'no_write_access' : `http_${res.status}`, repo: repo.full_name });
    blob = await res.blob();
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  return filename;
}

export function insertIntoDemo(tree, targetPath, text) {
  const parts = targetPath.split('/');
  let level = tree;
  for (let i = 0; i < parts.length - 1; i++) {
    let dir = level.find((n) => n.name === parts[i] && n.type === 'dir');
    if (!dir) {
      dir = { name: parts[i], type: 'dir', path: parts.slice(0, i + 1).join('/'), children: [], commit: { message: 'Create folder', minutesAgo: 0 } };
      level.push(dir);
    }
    level = dir.children;
  }
  const name = parts[parts.length - 1];
  const existing = level.find((n) => n.name === name);
  if (existing && existing.type === 'file') {
    existing.content = text;
    existing.size = new TextEncoder().encode(text).length;
    existing.commit = { message: 'Update file', minutesAgo: 0 };
  } else {
    level.push({ name, type: 'file', path: targetPath, size: new TextEncoder().encode(text).length, content: text, commit: { message: 'Add file', minutesAgo: 0 } });
  }
}

// Read a File/Blob as text (utf-8) or base64 for binary.
export async function readUploadFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const isText = /\.(txt|md|json|js|jsx|ts|tsx|py|html|css|yml|yaml|toml|ini|cfg|csv|xml|sh|sql)$/i.test(file.name)
    || file.type.startsWith('text/');
  return {
    name: file.name,
    size: file.size,
    text: isText ? new TextDecoder().decode(buf) : null,
    base64: encodeBytesBase64(buf),
    binary: !isText,
  };
}

// Extract a ZIP on-device with JSZip. Returns [{ name, size, text, base64, binary }].
export async function extractZip(file) {
  if (typeof JSZip === 'undefined' && !JSZip) throw new Error('JSZip missing');
  const zip = await JSZip.loadAsync(file);
  const entries = Object.values(zip.files).filter((e) => !e.dir);
  if (entries.length === 0) throw new Error('empty');
  const out = [];
  for (const entry of entries) {
    const buf = new Uint8Array(await entry.async('uint8array'));
    const isText = /\.(txt|md|json|js|jsx|ts|tsx|py|html|css|yml|yaml|toml|ini|cfg|csv|xml|sh|sql)$/i.test(entry.name);
    out.push({
      name: entry.name,
      size: buf.length,
      text: isText ? new TextDecoder().decode(buf) : null,
      base64: encodeBytesBase64(buf),
      binary: !isText,
    });
  }
  return out;
}
