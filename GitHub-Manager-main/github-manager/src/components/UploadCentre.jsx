import { useEffect, useMemo, useState } from 'react';
import { STR } from '../i18n';
import { classifyPending, errorText, formatSize, isAuthOrAccessError, pendingFingerprint, publishFilesBulk, stagedBlobSha } from '../github';
import { queueKey, queueVisibleTo } from '../pendingStore';
import { Icon } from '../icons';

// Upload Centre — REVIEW ONLY. There are no + / create buttons inside it.
// Files arrive here only from the + FAB sheet.
//
// Like github.com's upload page, there is NO blocking comparison step:
// staged files appear in the list INSTANTLY (status 'pending'), and the
// new/update/identical labels are computed in the background from ONE
// recursive tree fetch (never file-by-file) and swapped in when ready.
// An empty destination repo marks everything new instantly — there is
// nothing to compare against. The list is never held behind a spinner.
//
//   new       — will be uploaded
//   update    — will be updated in place (original content is not deleted;
//               the PUT carries the existing sha)
//   identical — stays as it is, never re-uploaded, excluded from publish.
//
// The draft (commit summary + description) and the upload activity are
// SAVED to localStorage, so leaving Upload and coming back restores them
// instead of showing an empty screen. The staged files themselves are
// saved by the app (IndexedDB, see pendingStore.js).
//
// Round 21: the saved state is VERSION-GATED (see ucState.js) — after
// a new build lands, the activity (jobs) starts EMPTY so the page stays
// clean instead of piling up old operations. The draft text is NOT
// cleared, and the staged queue is untouched.
//
// Round 33 (A1): per-destination queues — the centre shows ONE queue
// at a time (the active one); when several destinations have staged
// files, a small switcher lists them. Each queue publishes to its own
// frozen destination, never to another queue's repo/branch.

import { loadUcState, saveUcState } from '../ucState';
export default function UploadCentre({
  lang, mode, token, repo, basePath, queues, activeQueueKey, onSelectQueue,
  setQueueFiles, setQueues, demoTree, onPublishDone, toast, branch, user,
}) {
  const t = STR[lang];
  // Round 31: the branch this review publishes to. It arrives as a
  // prop from the app — the destination branch the files were staged
  // for, frozen at staging time. The old code read repo.default_branch
  // here instead, so files staged on another branch were classified
  // AND published against the default branch. Round 33 (A1): the same
  // rule, per queue — the ACTIVE queue's dest.
  const destBranch = branch || repo?.default_branch || 'main';
  // Round 33 (A1, fix): the active key must point at a queue that
  // still exists. After a queue is published (or its last file is
  // taken remotely) the App's saved key can dangle on the deleted
  // queue — and with one queue left the switcher is not rendered, so
  // a dangling key made the remaining queue unreachable in the UI.
  // Fall back to the first remaining queue instead.
  const activeKey = (activeQueueKey && queues.some((q) => queueKey(q.dest) === activeQueueKey))
    ? activeQueueKey
    : (queues.length ? queueKey(queues[0].dest) : null);
  const activeQueue = queues.find((q) => queueKey(q.dest) === activeKey) || null;
  const pending = activeQueue ? activeQueue.files : [];
  const [compared, setCompared] = useState(null); // classified list (null = none staged)
  const [classifying, setClassifying] = useState(false); // background labels still loading
  const [summary, setSummary] = useState(() => loadUcState().summary);
  const [desc, setDesc] = useState(() => loadUcState().desc);
  const [publishing, setPublishing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [jobs, setJobs] = useState(() => loadUcState().jobs); // { title, status, lines: [] }
  // Round 33 (A2): a publish conflict (some target changed on GitHub
  // since staging) stops the publish BEFORE any commit — the list
  // below is what changed, with "use GitHub's version" / "overwrite
  // anyway" choices. Nothing was published while a conflict is open.
  const [conflicts, setConflicts] = useState(null); // [{ path, kind, expectedSha, remoteSha }]
  // Round 34 (5): a tree too large to prove (tree_truncated) blocks
  // the review instead of guessing — the message below, with the
  // rows left unclassified and Confirm disabled.
  const [classifyError, setClassifyError] = useState(null);
  // Round 34 (1): one place for the conflict reason text — the job
  // line and the conflict block must never disagree.
  const conflictReason = (c) => c.kind === 'exists' ? (t.conflictExists || 'Already exists on GitHub')
    : c.kind === 'gone' ? (t.conflictGone || 'Deleted on GitHub since staging')
    : c.kind === 'stale' ? (t.conflictStale || 'Changed on GitHub after you downloaded it — your copy is older')
    : (t.conflictChanged || 'Changed on GitHub since staging');

  // Save the draft + activity on every change (latest 10 jobs).
  // Version-stamped by saveUcState, so the next build opens clean.
  useEffect(() => {
    saveUcState({ summary, desc, jobs });
  }, [summary, desc, jobs]);

  // Round 33 (A4): the classify trigger is a fingerprint of the staged
  // CONTENT, not just the count — swapping a file for another file
  // with the same count used to keep the old classification.
  const fingerprint = useMemo(() => pendingFingerprint(pending), [pending]);

  // The staged list appears INSTANTLY: pending files are shown at once
  // with status 'pending', then the background classification (one tree
  // fetch) swaps the labels in. Switching pages mid-classification is
  // safe — the effect re-runs and the queue is restored from storage.
  useEffect(() => {
    let cancelled = false;
    if (!pending.length || !repo) { setCompared(null); setClassifying(false); return undefined; }
    // Round 31: classify against the destination branch (destBranch),
    // not the repo's default branch.
    // Instant list: targets + sizes visible immediately, no spinner.
    setClassifyError(null);
    setCompared(pending.map((f) => ({
      ...f,
      target: [basePath, f.name].filter(Boolean).join('/'),
      status: 'pending',
    })));
    setClassifying(true);
    classifyPending({ mode, token, repo: repo.full_name, branch: destBranch, basePath, pending, demoTree })
      .then((list) => { if (!cancelled) setCompared(list); })
      .catch((e) => {
        if (cancelled) return;
        // Round 34 (5): an unprovable tree fails PLAINLY — the rows
        // stay unclassified ('pending', so Confirm stays disabled)
        // and the error is shown, instead of guessing "new" and
        // letting the publish overwrite blindly.
        if (e?.code === 'tree_truncated') { setClassifyError(errorText(e, t, repo.full_name)); return; }
        /* fallback: keep the instant list as 'new' */
        setCompared((prev) => (prev || []).map((f) => ({ ...f, status: 'new' })));
      })
      .finally(() => { if (!cancelled) setClassifying(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fingerprint, repo?.full_name, basePath, branch, token]);

  const counts = useMemo(() => {
    if (!compared) return { total: 0, nNew: 0, nUpd: 0, nSame: 0 };
    return {
      total: compared.length,
      nNew: compared.filter((f) => f.status === 'new').length,
      nUpd: compared.filter((f) => f.status === 'update').length,
      nSame: compared.filter((f) => f.status === 'identical').length,
    };
  }, [compared]);

  const clearActiveQueue = () => {
    if (activeKey) setQueueFiles(activeKey, []);
    setCompared(null);
    setConflicts(null);
  };

  // Round 33 (A2): `force` is the list of conflict targets the user
  // approved to overwrite — passed straight to publishFilesBulk, which
  // skips the SHA check for exactly those paths.
  const confirmPublish = async (force = []) => {
    if (!compared || !repo) return;
    // Round 35.3.1 — defense in depth: the centre only ever
    // receives the current user's queues (App.jsx filters them), but
    // refuse outright if the active queue is not this account's —
    // publishing another account's staged files with this session's
    // token must never happen silently. Zero writes.
    if (activeQueue && !queueVisibleTo(activeQueue, user)) {
      toast(t.queueWrongAccount || 'This staged queue belongs to a different GitHub account.');
      return;
    }
    // Round 35 (ask-before-attempt): a row ALREADY flagged stale must
    // be asked about BEFORE any publish is attempted — the round-34
    // live test-3 caveat was that the conflict choice appeared only
    // after Confirm first tried to upload and the publish failed.
    // With no force list, stale rows open the conflict UI directly
    // (Use GitHub's version / Overwrite anyway) and nothing is
    // attempted: zero writes. Overwrite anyway calls back with
    // forcePaths, which skips this pre-check and publishes.
    if (!force.length) {
      const staleRows = compared.filter((f) => f.stale);
      if (staleRows.length) {
        const preConflicts = [];
        for (const f of staleRows) {
          preConflicts.push({ path: f.target, kind: 'stale', expectedSha: await stagedBlobSha(f), remoteSha: f.sha || null });
        }
        setConflicts(preConflicts);
        toast(t.conflictTitle || 'Some files changed on GitHub');
        return;
      }
    }
    setPublishing(true);
    setProgress(0);
    setConflicts(null);
    const title = summary.trim() || 'Add files via upload';
    const job = { title, status: 'uploading', lines: [] };
    setJobs((j) => [job, ...j]);
    try {
      // Bulk publish (Git Data API, inline content): text files go
      // inline in the tree, binary files as parallel blob POSTs, then
      // batched tree POSTs + ONE commit + ONE ref move. Progress
      // advances per file.
      const results = await publishFilesBulk({
        mode, token, repo: repo.full_name, branch: destBranch,
        message: desc.trim() ? `${title}\n\n${desc.trim()}` : title,
        files: compared, demoTree, t, forcePaths: force,
        onProgress: (done, total) => setProgress(total ? Math.round((done / total) * 100) : 100),
      });
      const failed = results.filter((r) => !r.ok);
      // Round 24: the header must say what REALLY happened. A batch
      // where most files published and a few failed is PARTIAL — never
      // a blanket "Failed": the blanket header is what made a mostly
      // successful upload look like a total failure (live 2026-12-02:
      // the RippleFiles publish landed dozens of files, only the two
      // libmega.so binaries failed, yet the card said "Failed").
      // Counts ride on the job so the header survives reload.
      job.doneCount = results.length - failed.length;
      job.failedCount = failed.length;
      job.status = failed.length === 0 ? 'done' : failed.length === results.length ? 'failed' : 'partial';
      job.lines = results.map((r) => ({ name: r.target, ok: r.ok, error: r.error }));
      setJobs((j) => [job, ...j.slice(1)]);
      if (failed.length === 0) {
        toast(t.publishDone);
        if (activeKey) setQueueFiles(activeKey, []);
        setCompared(null);
        setSummary('');
        setDesc('');
        onPublishDone && onPublishDone({
          repo: repo.full_name,
          files_new: counts.nNew,
          files_updated: counts.nUpd,
          files_identical: counts.nSame,
          status: 'done',
          // Round 35: the head the ref move landed on, so the app can
          // tell the engine to adopt its own commit silently.
          headSha: results.headSha || null,
          branch: destBranch,
        });
      } else if (failed.length < results.length) {
        // PARTIAL success: the published files are in the repo now,
        // so they leave the review; the failed files STAY staged with
        // their own error, ready for a retry of just them. (The
        // classification effect re-runs on the shorter pending list.)
        // Round 33 (A3): a partial publish refreshes the repo list
        // too — onPublishDone with status 'partial', so the published
        // files appear in the list at once instead of waiting for a
        // manual Refresh.
        const failedTargets = new Set(failed.map((r) => r.target));
        if (activeKey) setQueueFiles(activeKey, (prev) => prev.filter((f) => failedTargets.has([basePath, f.name].filter(Boolean).join('/'))));
        setCompared((prev) => (prev || []).filter((f) => failedTargets.has(f.target)));
        toast((t.publishPartial || t.publishFailed)
          .replace('{done}', String(results.length - failed.length))
          .replace('{total}', String(results.length))
          .replace('{failed}', String(failed.length)));
        onPublishDone && onPublishDone({
          repo: repo.full_name,
          files_new: counts.nNew,
          files_updated: counts.nUpd,
          files_identical: counts.nSame,
          files_done: results.length - failed.length,
          files_failed: failed.length,
          status: 'partial',
          // Round 35: same head handover as the done path above.
          headSha: results.headSha || null,
          branch: destBranch,
        });
      } else {
        toast(`${t.publishFailed} (${failed.length})`);
      }
    } catch (e) {
      // Round 33 (A2): a publish conflict is not a batch failure —
      // nothing was published. Show the conflict list with its two
      // choices instead of a generic error.
      if (e?.code === 'publish_conflict' && Array.isArray(e.conflicts)) {
        job.status = 'failed';
        job.lines = e.conflicts.map((c) => ({ name: c.path, ok: false, error: conflictReason(c) }));
        setJobs((j) => [job, ...j.slice(1)]);
        setConflicts(e.conflicts);
        toast(t.conflictTitle || 'Some files changed on GitHub');
        return;
      }
      // A failure that escapes publishFilesBulk is batch-level
      // (pre-flight auth, commit, ref move): nothing was published.
      // Per-file failures never reach here — they come back in
      // `results` with their own error. Either way it is ONE line,
      // never one per file: the 22:47 CET upload stamped a single
      // "Failed to fetch" onto all 236 lines. The line names the repo;
      // the message names the request that actually died (method +
      // path + size, attempts).
      job.status = 'failed';
      const msg = errorText(e, t, repo.full_name);
      job.lines = [{ name: repo.full_name, ok: false, error: msg }];
      setJobs((j) => [job, ...j.slice(1)]);
      toast(isAuthOrAccessError(e) ? msg : `${t.publishFailed} — ${msg}`);
    } finally {
      setPublishing(false);
    }
  };

  // Round 33 (A2): "use GitHub's version" — drop the conflicted
  // targets from this queue; the remote versions stay as they are and
  // the review re-classifies the rest.
  const takeRemote = () => {
    if (!conflicts) return;
    const paths = new Set(conflicts.map((c) => c.path));
    if (activeKey) setQueueFiles(activeKey, (prev) => prev.filter((f) => !paths.has([basePath, f.name].filter(Boolean).join('/'))));
    setCompared((prev) => (prev || []).filter((f) => !paths.has(f.target)));
    setConflicts(null);
  };

  return (
    <section className="upload-centre">
      <h2>{t.uploadCenter}</h2>
      <p className="muted">{t.uploadCenterSub}</p>

      <div className="uc-context">
        {repo
          ? <>{t.uploadDest} <b>{repo.full_name}</b> — /{basePath || ''}</>
          : t.openRepoFirst}
      </div>

      {/* Round 33 (A1): one queue per destination. A single queue shows
          nothing extra; several queues get a switcher so each group
          reviews and publishes against its own destination. */}
      {queues.length > 1 && (
        <div className="uc-queues">
          {queues.map((q) => (
            <button
              key={queueKey(q.dest)}
              className={queueKey(q.dest) === activeKey ? 'uc-queue uc-queue-active' : 'uc-queue'}
              onClick={() => { onSelectQueue && onSelectQueue(queueKey(q.dest)); setConflicts(null); }}
            >
              {q.dest.repoName || q.dest.repo} · {q.dest.branch}{q.dest.basePath ? ` / ${q.dest.basePath}` : ''} ({q.files.length})
            </button>
          ))}
        </div>
      )}

      <div className="uc-review">
        <h3>{t.reviewFiles}</h3>
        <p className="muted">{t.reviewExplain}</p>
        <input
          className="input"
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          placeholder={t.commitSummary}
        />
        <input
          className="input"
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
          placeholder={t.commitDesc}
        />

        {conflicts && (
          <div className="uc-conflict">
            <h4>{t.conflictTitle}</h4>
            <p className="muted">{t.conflictExplain}</p>
            {conflicts.map((c) => (
              <div key={c.path} className="uc-row">
                <span className="uc-icon"><Icon name="x" size={20} /></span>
                <div className="uc-file">
                  <code>{c.path}</code>
                  <small>{conflictReason(c)}</small>
                </div>
              </div>
            ))}
            <div className="sheet-actions">
              <button className="btn btn-ghost" disabled={publishing} onClick={takeRemote}>
                {t.useRemote}
              </button>
              <button className="btn btn-primary" disabled={publishing} onClick={() => confirmPublish(conflicts.map((c) => c.path))}>
                {t.overwriteAnyway}
              </button>
            </div>
          </div>
        )}

        {classifyError && (
          <p className="gh-error">{classifyError}</p>
        )}

        {compared && (
          <>
            <div className="uc-pills">
              <span>{counts.total} {counts.total === 1 ? t.fileToReview : t.filesToReview}</span>
              <span className="pill-new">{counts.nNew} {t.newFiles}</span>
              <span className="pill-upd">{counts.nUpd} {t.updates}</span>
              <span className="pill-same">{counts.nSame} {t.identical}</span>
              {classifying && <span>{t.checkingFiles}</span>}
            </div>
            <div className="uc-list">
              {compared.map((f) => (
                <div key={f.target} className="uc-row">
                  <span className="uc-icon"><Icon name="file" size={20} /></span>
                  <div className="uc-file">
                    <code>{f.target}</code>
                    <small>{formatSize(f.size)}</small>
                    {/* Round 34 (1): early warning — this staged copy
                        is an OLD version of the file (GitHub moved on
                        since it was downloaded). The publish still
                        blocks it with the conflict screen. */}
                    {f.stale && <small>{t.conflictStale}</small>}
                  </div>
                  <span className={`uc-status st-${f.status}`}>
                    {f.status === 'pending' ? '…' : f.status === 'new' ? t.willUpload : f.status === 'update' ? t.willUpdate : t.staysAsIs}
                  </span>
                </div>
              ))}
            </div>
            {publishing && (
              <div className="uc-progress"><div style={{ width: `${progress}%` }} /></div>
            )}
            <div className="sheet-actions">
              <button className="btn btn-ghost" disabled={publishing} onClick={clearActiveQueue}>
                {t.cancelPublish}
              </button>
              <button className="btn btn-primary" disabled={publishing || classifying || counts.nNew + counts.nUpd === 0} onClick={() => confirmPublish()}>
                {publishing ? `${t.uploading} ${progress}%` : t.confirmPublish}
              </button>
            </div>
          </>
        )}
        {!compared && queues.length === 0 && (
          <p className="muted">{t.noUploadsYet}</p>
        )}
      </div>

      <h3>{t.uploadActivity}</h3>
      {jobs.length === 0 && <p className="muted">{t.noUploadsYet}</p>}
      {jobs.map((job, i) => (
        <div key={i} className="job-card">
          <div className="job-head"><b>{job.title}</b><span className={`job-status js-${job.status}`}>{job.status === 'uploading' ? t.uploading : job.status === 'done' ? t.done : job.status === 'partial' ? (t.partial || t.failed).replace('{done}', String(job.doneCount ?? job.lines.filter((l) => l.ok).length)).replace('{failed}', String(job.failedCount ?? job.lines.filter((l) => !l.ok).length)) : `${t.failed}`}</span></div>
          {job.lines.map((l, j) => (
            <div key={j} className="job-line">
              {l.ok ? <Icon name="check" size={14} /> : <Icon name="x" size={14} />} {l.name}{l.error ? ` — ${l.error}` : ''}
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}
