// Round 33 (B) — SyncEngine: the app watches the OPEN repo+branch and
// updates the screen by itself when GitHub changes (like WhatsApp
// receiving messages — no manual Refresh). Cache-first + ETag/304: a
// 304 answer does NOT count against GitHub's primary rate limit, and
// the poll is one small ref GET per cycle. No webhook/SSE here
// (phase D, a later round). The token is passed in per call and never
// stored — it stays on the device only.
//
// States: idle → checking → synced | changed | offline | rate-limited
// | error | branch-missing. Only the open repo+branch is watched, never all repos.
// While hidden, polling stops (resume on return to foreground);
// after a local write the engine adopts the new HEAD silently (the UI
// already updated optimistically) instead of treating our own commit
// as an external change.
//
// Round 35 — the round-34 live failures (tests 4+5) were the old
// blind-suppression flag: it was set on EVERY filesTick change
// (including non-writes) and was never consumed by a 304, so it stayed
// armed and ate the next real GitHub change. It is gone: notifyLocalWrite
// now takes the EXPECTED head SHA, and only that exact SHA is adopted
// silently. A 304 or an unchanged head never consumes the expectation.
import { ghFetchConditional } from '../github.js';
import { getEtag, saveEtag, getMeta, saveMeta } from '../storage/repoCache.js';

export const SYNC_POLL_MS = 25000;
export const SYNC_STATES = ['idle', 'checking', 'synced', 'changed', 'offline', 'rate-limited', 'error', 'branch-missing'];

// Round 35 — unified rate-limit gate: when neither Retry-After nor
// Reset is present on a rate-limit error, wait 60s rather than
// hammering; a wake-up never sleeps longer than 15 minutes at a time.
const RATE_LIMIT_FLOOR_MS = 60_000;
const RATE_LIMIT_WAKEUP_CAP_MS = 15 * 60 * 1000;

function isOfflineError(e) {
  if (!e) return true;
  // Round 35: a 403/429 is a rate limit (or a scope denial), never
  // "offline" — labelling it offline sends the user to check the
  // connection for a problem the connection did not cause.
  if (e?.status === 403 || e?.status === 429) return false;
  return e instanceof TypeError || e?.code === 'timeout' || e?.code === 'network_error' || e?.status === 0;
}

export function createSyncEngine({ token, onStatus, onExternalChange }) {
  let target = null; // { repo, branch, path }
  let timer = null;
  let inFlight = false;
  let stopped = true;
  // Round 34 (4) — OBSERVED vs APPLIED head. appliedHeadSha is the
  // head the UI has actually shown (the list reload succeeded);
  // pendingHead is a newer head the engine has OBSERVED but the UI
  // has not confirmed yet. The old code marked the head synced the
  // moment it was SEEN — if the list reload then failed, the next
  // 304 went silent and the UI stayed stale with no retry. Now the
  // head stays pending until the UI confirms it (confirmApplied), and
  // every poll re-fires the change event while it is pending.
  let appliedHeadSha = null;
  let pendingHead = null;
  let status = 'idle';
  // Round 35.1 — lastSyncAt means last APPLIED, never last observed:
  // it advances ONLY when a head is APPLIED (confirmApplied, an
  // expected-head adoption, or a first-sight adoption). A 304, an
  // observed-but-unconfirmed head, and a same-head re-fire must NOT
  // move it — the pill's "Last synced" time used to advance while
  // the list had NOT actually updated yet (ChatGPT V35 review,
  // issue 2 — verified true in code). lastCheckAt (below) is the
  // per-check time and keeps moving on every ref GET.
  let lastSyncAt = null;
  // Round 35 — last-check/latency: lastCheckAt is the time the ref
  // GET was issued (each check attempt); latencyMs is that GET's
  // round-trip in ms. Both ride on every onStatus emit.
  let lastCheckAt = null;
  let latencyMs = null;
  // Round 35 — branch-missing: the watched branch's ref GET 404'd
  // (the branch was deleted). Polling stops; the cache stays
  // read-only on that path until an explicit check re-attempts.
  let branchMissing = false;
  // Round 35 — EXPECTED head (replaces the old blind-suppression flag). After
  // the app's own write lands, notifyLocalWrite stores the head SHA
  // that write SHOULD have produced, bound to its repo+branch; only
  // that exact SHA is adopted silently. Anything else fires the
  // external-change event, and a 304 / unchanged head never consumes
  // the expectation (GitHub's read may lag our write).
  let expectedHeadSha = null;
  let expectedTarget = null; // { repo, branch }
  let rateLimitTimer = null;
  // Round 34 (3) — rate-limit pause: while pausedUntil is in the
  // future, check() returns early WITHOUT fetching (shared gate for
  // the interval, foreground/online triggers and checkNow alike).
  let pausedUntil = 0;
  // Round 34 (2) — generation counter: setTarget bumps it, and a
  // check bails out the moment its generation no longer matches, so
  // a check for repo A can never save meta / emit / fire for repo B
  // after the user switched mid-flight. `inFlight` alone is NOT
  // enough — setTarget can swap the target under a running check.
  let generation = 0;
  let checkQueued = false; // setTarget happened while a check was in flight
  // Round 35.3 — per-generation AbortController: setTarget/stop
  // abort the previous generation's controller, so a branch switch
  // kills the stale in-flight HEAD check immediately instead of
  // letting it wait out its timeout (its alive() guard would drop
  // the result anyway — the abort just stops the wait). The signal
  // travels check() → ghFetchConditional → ghFetch (combined with
  // the internal timeout controller there).
  let genController = null;
  // Round 35 — HYDRATION GATE. setTarget awaits the IndexedDB meta
  // load; while that load is in flight for the CURRENT generation
  // (hydratingGen === generation) check() sends NO request. The gate
  // is tagged with the generation (not a bare boolean) so a superseded
  // setTarget — or stop(), which bumps the generation — releases it
  // without a stale continuation clearing a newer target's gate.
  let hydratingGen = 0;

  const emitStatus = (s, info = {}) => {
    status = s;
    if (onStatus) onStatus(s, { lastSyncAt, lastCheckAt, latencyMs, ...info });
  };

  const refUrl = () => `/repos/${target.repo}/git/ref/heads/${encodeURIComponent(target.branch)}`;
  const isPaused = () => pausedUntil > 0 && Date.now() < pausedUntil;

  // A check that ran for a superseded target stops here: it must not
  // touch meta, status (beyond 'checking', already emitted) or the UI.
  const alive = (gen) => gen === generation;
  const isHydrating = () => hydratingGen !== 0 && hydratingGen === generation;
  const clearExpected = () => { expectedHeadSha = null; expectedTarget = null; };

  // Round 35 — UNIFIED RATE-LIMIT GATE. Applies to ANY rate-limit
  // error from the ref GET: 429, a 403 with Retry-After (secondary
  // limit), or a 403 with Remaining 0 (primary limit). retryAt honours
  // BOTH signals (Retry-After and Reset), with a 60s floor when
  // neither is present. The interval STOPS for the whole pause and a
  // single wake-up timer owns the next check: it fires at most 15
  // minutes out, and if the pause is longer it reschedules WITHOUT
  // fetching until the pause really ends.
  const isRateLimitError = (e) => e?.status === 429
    || (e?.status === 403 && (e?.retryAfterMs || 0) > 0)
    || (e?.status === 403 && e?.rateLimitRemaining === 0);
  function pauseForRateLimit(e) {
    const wait = Math.max(e?.retryAfterMs || 0, e?.rateLimitResetMs || 0) || RATE_LIMIT_FLOOR_MS;
    pausedUntil = Date.now() + wait;
    emitStatus('rate-limited', { rateLimitResetMs: wait });
    if (timer) { clearInterval(timer); timer = null; }
    scheduleWakeup(wait);
  }
  function scheduleWakeup(wait) {
    if (rateLimitTimer) clearTimeout(rateLimitTimer);
    rateLimitTimer = setTimeout(() => {
      rateLimitTimer = null;
      if (isPaused()) { scheduleWakeup(pausedUntil - Date.now()); return; } // still waiting: wake again, WITHOUT fetching
      pausedUntil = 0;
      // The ONE re-check runs even if the engine was never started
      // (checkNow-driven): the pause itself is why this timer exists,
      // and a never-started engine would otherwise stay paused forever
      // with a dead interval. Only the interval restart stays gated
      // on !stopped.
      if (!stopped) startTimer();
      check();
    }, Math.min(wait, RATE_LIMIT_WAKEUP_CAP_MS));
  }

  async function check() {
    if (!target || !token || inFlight) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { emitStatus('offline'); return; }
    // Round 34 (3): paused — no fetch at all, from any trigger.
    if (isPaused()) {
      emitStatus('rate-limited', { rateLimitResetMs: pausedUntil - Date.now() });
      return;
    }
    // Round 35 — hydration gate: never fetch before the meta load
    // for THIS target has completed. start() may have been called
    // before setTarget resolved; the first check waits here, and
    // setTarget's own completion runs it once hydration lands.
    if (isHydrating()) return;
    const gen = generation;
    const myTarget = { ...target };
    const myController = genController; // this check's own generation — its abort means the target moved under it
    inFlight = true;
    emitStatus('checking');
    try {
      const url = refUrl();
      const stored = await getEtag(url);
      if (!alive(gen)) return;
      const t0 = Date.now();
      lastCheckAt = t0; // the ref GET is issued now
      let res;
      try {
        res = await ghFetchConditional(token, url, { etag: stored?.etag || null, signal: myController?.signal || null });
      } finally {
        latencyMs = Date.now() - t0;
      }
      if (!alive(gen)) return;
      branchMissing = false; // a live answer means the branch exists
      if (res.status === 304) {
        // Unchanged: only the last-check time moves — UNLESS a head
        // is still pending (round 34 (4)): the UI never confirmed the
        // reload, so re-fire the change event instead of going silent
        // on 'synced'. The reload retries until it confirms. A 304
        // NEVER consumes the expected head (round 35): our write may
        // simply not be visible to GitHub's read yet.
        // Round 35.1: a 304 NEVER advances lastSyncAt either — not
        // with a pending head (nothing applied yet) and not without
        // one (nothing was applied this cycle). The stored value is
        // passed through unchanged: saveMeta REPLACES the whole meta
        // object, so omitting lastSyncAt would WIPE the last applied
        // time instead of keeping it.
        if (pendingHead) {
          await saveMeta(myTarget.repo, myTarget.branch, { lastHeadSha: appliedHeadSha, lastSyncAt });
          if (!alive(gen)) return;
          emitStatus('changed');
          if (onExternalChange) onExternalChange({ repo: myTarget.repo, branch: myTarget.branch, head: pendingHead, generation: gen });
        } else {
          await saveMeta(myTarget.repo, myTarget.branch, { lastHeadSha: appliedHeadSha, lastSyncAt });
          if (!alive(gen)) return;
          emitStatus('synced');
        }
        return;
      }
      const head = res.data?.object?.sha || null;
      if (res.etag) await saveEtag(url, res.etag);
      if (!alive(gen)) return;
      // Round 35 — expected-head adoption: ONLY the exact SHA our own
      // write was meant to produce is adopted silently (and the
      // expectation is consumed). Anything else fires as usual and
      // clears the expectation — our write is no longer the tip.
      const expectedMatches = head && expectedHeadSha && head === expectedHeadSha
        && expectedTarget?.repo === myTarget.repo && expectedTarget?.branch === myTarget.branch;
      if (expectedMatches) {
        clearExpected();
        appliedHeadSha = head;
        pendingHead = null;
        lastSyncAt = Date.now();
        await saveMeta(myTarget.repo, myTarget.branch, { lastHeadSha: appliedHeadSha, lastSyncAt });
        if (!alive(gen)) return;
        emitStatus('synced');
        return;
      }
      if (head && appliedHeadSha && head !== appliedHeadSha) {
        // A head that is NOT the expected one: our write (if any) is
        // no longer the tip — drop the expectation, then the normal
        // observed-vs-applied path.
        clearExpected();
        if (head === pendingHead) {
          // Still the same unconfirmed head: re-fire so the reload
          // retries (round 34 (4)) — never silently settle on it.
          // Round 35.1: observing it again is NOT an application —
          // lastSyncAt does not move.
          emitStatus('changed');
          if (onExternalChange) onExternalChange({ repo: myTarget.repo, branch: myTarget.branch, head, generation: gen });
        } else {
          // A NEW head the UI has not seen: observe it (pending) and
          // fire the change event. It is NOT marked synced yet —
          // confirmApplied (after the list reload succeeds) does that.
          // Round 35.1: lastSyncAt does not move until it confirms.
          pendingHead = head;
          emitStatus('changed');
          if (onExternalChange) onExternalChange({ repo: myTarget.repo, branch: myTarget.branch, head, generation: gen });
        }
      } else {
        // No change (head === applied): do NOT consume the expected
        // head — GitHub's read may lag our write. First sight
        // (applied null) adopts silently, as before; a stale
        // expectation dies here, since the observed tip is something
        // else entirely.
        // Round 35.1: only the first-sight adoption IS an
        // application (lastSyncAt advances); a no-change cycle
        // advances nothing — the stored value passes through so the
        // meta keeps the last applied time.
        if (head && head !== appliedHeadSha) {
          clearExpected();
          appliedHeadSha = head;
          pendingHead = null;
          lastSyncAt = Date.now();
        }
        if (pendingHead) {
          await saveMeta(myTarget.repo, myTarget.branch, { lastHeadSha: appliedHeadSha, lastSyncAt });
          if (!alive(gen)) return;
          emitStatus('changed');
          if (onExternalChange) onExternalChange({ repo: myTarget.repo, branch: myTarget.branch, head: pendingHead, generation: gen });
        } else {
          await saveMeta(myTarget.repo, myTarget.branch, { lastHeadSha: appliedHeadSha, lastSyncAt });
          if (!alive(gen)) return;
          emitStatus('synced');
        }
      }
    } catch (e) {
      if (!alive(gen)) return;
      if (isRateLimitError(e)) {
        // Round 35: 429, 403+Retry-After and 403+Remaining 0 ALL pause
        // (round 34 paused only the last one; the others errored and
        // the interval kept firing through the limit).
        pauseForRateLimit(e);
      } else if (e?.status === 404) {
        // Round 35 — branch-missing: the branch was deleted (or never
        // existed). Stop polling it and keep the cache read-only (no
        // meta writes on this path). A later explicit checkNow /
        // visibility / online check re-attempts the ref GET (the branch
        // may have been recreated).
        branchMissing = true;
        emitStatus('branch-missing');
        if (timer) { clearInterval(timer); timer = null; }
      } else if (isOfflineError(e)) {
        emitStatus('offline');
      } else {
        emitStatus('error');
      }
    } finally {
      inFlight = false;
      // A setTarget arrived while this check was in flight: run one
      // check for the NEW target now that the lane is free (the
      // setTarget's own check() call returned early on inFlight).
      if (checkQueued) {
        checkQueued = false;
        if (!stopped) check();
      }
    }
  }

  function startTimer() {
    if (timer) clearInterval(timer);
    // Round 34 (3): never restart the interval during a rate-limit
    // pause — the single re-check timer owns the next check.
    if (isPaused()) { timer = null; return; }
    timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') check();
    }, SYNC_POLL_MS);
  }

  function onVisibility() {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'visible') {
      // Return to foreground: restart polling + check immediately.
      startTimer();
      check();
    } else if (timer) {
      // Hidden: stop polling (heavily slowed = stopped here; the
      // foreground return re-checks immediately anyway).
      clearInterval(timer);
      timer = null;
    }
  }
  function onOnline() { check(); }
  function onOffline() { emitStatus('offline'); }

  function attachListeners() {
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
    }
  }
  function detachListeners() {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    }
  }

  return {
    // Point the engine at a repo+branch (and the folder being viewed).
    // Loads the last known HEAD from the cache; the first check after
    // that ADOPTS the head (no 'changed' event on first sight).
    // Round 34 (2): bumps the generation FIRST, so any check already
    // in flight for the old target bails out at its next await instead
    // of saving meta or firing for the old repo. If a check IS in
    // flight, its finally re-runs one check for this new target.
    // Round 35: the returned Promise resolves when the IndexedDB meta
    // load completes (the hydration gate) — start() may be called
    // before that, and check() sends no request until it resolves.
    async setTarget(repo, branch, path) {
      generation += 1;
      const gen = generation;
      // Round 35.3: abort the previous generation's in-flight HEAD
      // check now — the branch/repo moved, and waiting out its
      // timeout only delays the new target's check (its alive()
      // guard drops the stale result anyway).
      if (genController) genController.abort();
      genController = new AbortController();
      if (inFlight) checkQueued = true;
      target = { repo, branch, path: path || '' };
      clearExpected();
      branchMissing = false;
      appliedHeadSha = null;
      pendingHead = null;
      hydratingGen = gen;
      try {
        const meta = await getMeta(repo, branch);
        if (gen !== generation) return;
        if (meta?.lastHeadSha) appliedHeadSha = meta.lastHeadSha;
        // Round 35.1: restore the last APPLIED time too, so the pill
        // shows the last sync from the previous session instead of
        // blank until the next real application (a 304 no longer
        // advances it — see check()).
        if (meta?.lastSyncAt) lastSyncAt = meta.lastSyncAt;
      } catch { /* no meta yet: the first check adopts the head */ }
      if (gen !== generation) return;
      if (hydratingGen === gen) hydratingGen = 0;
      emitStatus('idle');
      if (!stopped) check();
    },

    start() {
      stopped = false;
      attachListeners();
      startTimer();
      // The hydration guard inside check() defers the first fetch
      // until setTarget's meta load completes — do NOT fetch here.
      check();
    },

    stop() {
      stopped = true;
      // Round 34 (2): invalidate any check already in flight. The app
      // REPLACES the whole engine on a repo switch (App.jsx creates a
      // new engine per repo), so the old engine's generation can never
      // be bumped by a setTarget — without this, its superseded check
      // resolves after the switch and emits 'changed' for the OLD repo
      // (its onStatus has no repo guard, so the pill flips on the NEW
      // repo's screen — proven live in verify34 S5). Bumping the
      // generation makes the in-flight check bail at its next alive()
      // guard, like a superseded setTarget does.
      generation += 1;
      hydratingGen = 0;
      clearExpected();
      branchMissing = false;
      // Round 35.3: abort the in-flight HEAD check too (its alive()
      // guard already drops the result; the abort stops the wait).
      if (genController) genController.abort();
      if (timer) { clearInterval(timer); timer = null; }
      if (rateLimitTimer) { clearTimeout(rateLimitTimer); rateLimitTimer = null; }
      pausedUntil = 0;
      detachListeners();
      emitStatus('idle');
    },

    // Round 35 — the app's own write just moved HEAD. arg is
    // { repo, branch, expectedHeadSha }, a plain string (the expected
    // SHA for the current target), or nothing (re-check, suppress
    // nothing). The expected SHA is stored ONLY when it is a
    // non-empty string for the CURRENT target (repo/branch omitted or
    // matching); a call for another repo/branch is ignored entirely
    // (no store, no check). Without a confirmed SHA, nothing is ever
    // suppressed — prefer a spurious extra update over hiding a real
    // GitHub change. Triggers one check when the engine is running.
    notifyLocalWrite(arg) {
      let expected = null;
      let forRepo = null;
      let forBranch = null;
      if (typeof arg === 'string') expected = arg;
      else if (arg && typeof arg === 'object') {
        expected = arg.expectedHeadSha ?? null;
        forRepo = arg.repo ?? null;
        forBranch = arg.branch ?? null;
      }
      if ((forRepo != null || forBranch != null) && target
        && ((forRepo != null && forRepo !== target.repo) || (forBranch != null && forBranch !== target.branch))) {
        return; // for another repo/branch: ignore entirely
      }
      // A new write supersedes any older expectation; without a
      // confirmed SHA, store nothing.
      clearExpected();
      if (typeof expected === 'string' && expected) {
        expectedHeadSha = expected;
        expectedTarget = target
          ? { repo: target.repo, branch: target.branch }
          : { repo: forRepo, branch: forBranch };
      }
      if (!stopped) check();
    },

    // Round 35 — the UI confirms the reload applied: the list (or
    // file) re-read for this head SUCCEEDED, so the head is now the
    // APPLIED one — the pill goes back to 'synced' and the next 304
    // stays silent. arg is { repo, branch, head, generation } (all
    // required). Confirms ONLY when the pending head, the target and
    // the generation all match; a stale confirm returns false and
    // changes nothing. After the meta save, generation/target are
    // re-checked before emitting 'synced' — a switch or stop in the
    // meantime owns the UI now, so no event is emitted for it.
    async confirmApplied(arg) {
      if (!arg || typeof arg !== 'object') return false;
      const { repo, branch, head, generation: gen } = arg;
      if (!repo || !branch || !head || gen == null) return false;
      if (!pendingHead || head !== pendingHead) return false;
      if (!target || target.repo !== repo || target.branch !== branch) return false;
      if (gen !== generation) return false;
      const done = pendingHead;
      pendingHead = null;
      appliedHeadSha = done;
      lastSyncAt = Date.now();
      try {
        await saveMeta(repo, branch, { lastHeadSha: appliedHeadSha, lastSyncAt });
      } catch { /* meta is best-effort */ }
      if (gen !== generation || !target || target.repo !== repo || target.branch !== branch) return true;
      emitStatus('synced');
      return true;
    },

    checkNow() { return check(); },
    getGeneration() { return generation; },
    getState() { return { status, lastHeadSha: appliedHeadSha, pendingHead, paused: isPaused(), lastSyncAt, lastCheckAt, latencyMs, generation, branchMissing, target }; },
  };
}
