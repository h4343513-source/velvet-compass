import { STR } from '../i18n';
import { formatSize } from '../github';
import { Icon } from '../icons';

// GitHub's staged delete review — a dedicated page, NOT a modal:
// "Deleting 1 directory in shop-", "N changed files with 0 additions
// and D deletions", one card per file ("This file was deleted.").
// NOTHING is deleted until "Commit changes…" is used; "Cancel changes"
// closes the page and restores everything (nothing was ever deleted).
// The delete itself is then one commit (Git Data API), so it is atomic.
export default function DeleteReview({
  lang, title, plan, loading, error, committing, stage,
  onCommit, onCancel, chromeEl, conflict, onForceDelete,
}) {
  const t = STR[lang];
  // Round 25 — delete stages: the checklist shows where the delete is
  // (reading → preparing → committing → updating → verifying) instead
  // of a bare "Deleting...". When the delete fails, the stage it died
  // on is marked failed so the user can see exactly where it stopped.
  const STAGES = ['reading', 'preparing', 'committing', 'updating', 'verifying'];
  const stageLabel = (s) => ({
    reading: t.deleteStageReading,
    preparing: t.deleteStagePreparing,
    committing: t.deleteStageCommitting,
    updating: t.deleteStageUpdating,
    verifying: t.deleteStageVerifying,
  }[s]);
  const stageIdx = stage ? STAGES.indexOf(stage) : -1;
  const showStages = committing || (error && stageIdx >= 0);
  const summary = plan
    ? plan.linesKnown
      ? (plan.files.length === 1
        ? t.deleteReviewSummaryOne.replace('{d}', plan.deletions)
        : t.deleteReviewSummary.replace('{n}', plan.files.length).replace('{d}', plan.deletions))
      : (plan.files.length === 1
        ? t.deleteReviewSummaryNoLinesOne
        : t.deleteReviewSummaryNoLines.replace('{n}', plan.files.length))
    : '';
  return (
    <section className="gh-wrap">
      {chromeEl}
      <div className="gh-del-review">
        <h2 className="gh-del-title">{title}</h2>
        {loading && <p className="muted">{t.preparingDelete}</p>}
        {error && <p className="gh-error">{error}</p>}
        {/* Round 33 (A2): a delete conflict — some file changed on
            GitHub since the review opened. Nothing was deleted. The
            user can cancel, or delete anyway (the changed files are
            listed so the choice is informed). */}
        {conflict && conflict.length > 0 && (
          <div className="uc-conflict">
            <h4>{t.deleteConflictTitle}</h4>
            <p className="muted">{t.deleteConflictExplain}</p>
            {conflict.map((c) => (
              <div key={c.path} className="uc-row">
                <span className="uc-icon"><Icon name="x" size={20} /></span>
                <div className="uc-file">
                  <code dir="ltr">{c.path}</code>
                  <small>{t.conflictChanged || 'Changed on GitHub since the review opened'}</small>
                </div>
              </div>
            ))}
          </div>
        )}
        {plan && (
          <>
            <p className="gh-del-summary">{summary}</p>
            <div className="gh-del-list">
              {plan.files.map((f) => (
                <div key={f.path} className="gh-del-file">
                  <div className="gh-del-file-head">
                    <Icon name="file" size={16} />
                    <code dir="ltr">{f.path}</code>
                  </div>
                  <p>{t.fileWasDeleted}</p>
                  <small>
                    {f.lines != null
                      ? t.linesDeleted.replace('{n}', f.lines)
                      : formatSize(f.size)}
                  </small>
                </div>
              ))}
            </div>
          </>
        )}
        {showStages && (
          <ul className="gh-del-stages">
            {STAGES.map((s, i) => {
              const failed = !!error && s === stage;
              const state = failed ? 'failed' : stageIdx < 0 ? 'pending' : i < stageIdx ? 'done' : i === stageIdx ? 'current' : 'pending';
              return (
                <li key={s} className={`gh-del-stage gh-del-stage-${state}`}>
                  <span className="gh-del-stage-mark">{state === 'done' ? <i className="gh-del-stage-check" /> : state === 'failed' ? '×' : state === 'current' ? '…' : '•'}</span>
                  <span>{stageLabel(s)}</span>
                </li>
              );
            })}
          </ul>
        )}
        <div className="sheet-actions">
          <button className="btn btn-ghost" disabled={committing || loading} onClick={onCancel}>
            {t.cancelChanges}
          </button>
          {conflict && conflict.length > 0 && (
            <button className="btn btn-primary" disabled={committing || loading || !plan} onClick={onForceDelete}>
              {t.deleteAnyway}
            </button>
          )}
          <button
            className="btn btn-create-repo"
            disabled={committing || loading || !plan || plan.files.length === 0}
            onClick={onCommit}
          >
            {committing ? t.deleting : t.commitChanges.replace('…', '')}
          </button>
        </div>
      </div>
    </section>
  );
}
