// Upload files — GitHub's own upload form (A-to-Z part 2).
// Drag zone ("Drag files here to add them to your repository") + "Or
// choose your files", commit summary prefilled "Add files via upload",
// optional extended description, radios "Commit directly to the main
// branch" (default) / "Create a new branch for this commit and start a
// pull request", Commit changes button, Cancel link. Publishing uses the
// bulk Git Data API path (parallel blobs, one tree/commit/ref) — the
// same fix that cured the 409 storm and the 236-file 7% crawl.
// Demo mode writes into the sample tree.
import { useRef, useState } from 'react';
import { STR } from '../i18n';
import {
  classifyPending, createBranch, errorText, getLatestCommit, insertIntoDemo,
  publishFilesBulk, readUploadFile,
} from '../github';
import GitHubChrome from './GitHubChrome';
import { Icon } from '../icons';

export default function UploadForm({
  repo, user, lang, mode, token, basePath, branch, demoTree, repos, onOpenRepo,
  chrome, onDone, onUploaded, toast,
}) {
  const t = STR[lang];
  const [files, setFiles] = useState([]); // readUploadFile results
  const [dragOver, setDragOver] = useState(false);
  const [summary, setSummary] = useState(t.addFilesViaUpload);
  const [description, setDescription] = useState('');
  const [target, setTarget] = useState('direct'); // direct | branch
  const [newBranch, setNewBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);

  const addPicked = async (list) => {
    const reads = [];
    for (const f of list) {
      const r = await readUploadFile(f);
      reads.push(r);
    }
    setFiles((prev) => [...prev, ...reads]);
  };

  const commit = async () => {
    if (!files.length) { setError(t.filesToUpload); return; }
    const msg = summary.trim() || t.addFilesViaUpload;
    const fullMsg = description.trim() ? `${msg}\n\n${description.trim()}` : msg;
    setError('');
    setBusy(true);
    try {
      let publishBranch = branch || repo.default_branch || 'main';
      if (target === 'branch') {
        const name = newBranch.trim();
        if (!name || name.includes(' ') || name.includes('..')) { setError(t.newBranchName); setBusy(false); return; }
        if (mode === 'demo') {
          publishBranch = name;
        } else {
          const head = await getLatestCommit(token, repo.full_name, publishBranch);
          await createBranch(token, repo.full_name, name, head.sha);
          publishBranch = name;
        }
      }
      const pending = files.map((f) => ({ ...f }));
      // Round 35: the publish's head SHA rides out through
      // onUploaded, so the app can tell the engine to adopt its own
      // commit silently. Demo mode has no head SHA (null).
      let headSha = null;
      if (mode === 'demo') {
        for (const f of pending) insertIntoDemo(demoTree, [basePath, f.name].filter(Boolean).join('/'), f.text ?? '');
      } else {
        // One recursive tree fetch classifies everything (never
        // file-by-file) — and the commit itself is the bulk Git Data
        // API path: text inline in the tree, binary blobs in parallel,
        // one commit/ref.
        const compared = await classifyPending({ mode, token, repo: repo.full_name, branch: publishBranch, basePath, pending, demoTree });
        const results = await publishFilesBulk({ mode, token, repo: repo.full_name, branch: publishBranch, message: fullMsg, files: compared, demoTree });
        const failed = results.filter((r) => !r.ok);
        if (failed.length) throw new Error(failed[0].error || 'Upload failed');
        headSha = results.headSha || null;
      }
      toast(t.uploadCommitted);
      if (target === 'branch' && mode === 'real') {
        window.open(`https://github.com/${repo.full_name}/compare/${branch || repo.default_branch || 'main'}...${newBranch.trim()}?expand=1`, '_blank');
      }
      onUploaded(headSha, publishBranch);
      onDone();
    } catch (e) {
      // One clear message (in the user's language for auth/access
      // failures), not a raw HTTP code.
      setError(errorText(e, t, repo.full_name));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="gh-wrap">
      <GitHubChrome
        repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token}
        themeMode={chrome.themeMode} activeTab="code"
        onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={chrome.onNotifications}
        onRefresh={chrome.onRefresh} onCodeTab={onDone} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
        onOpenRepo={onOpenRepo} onSearch={chrome.onFinder} onIssues={chrome.onIssues}
        onPulls={chrome.onPulls} onSettings={chrome.onSettings} onNewRepo={chrome.onNewRepo}
        onSignOut={chrome.onSignOut} prefs={chrome.prefs} setThemeMode={chrome.setThemeMode}
        setLang={chrome.setLang} setAccent={chrome.setAccent} setTabSize={chrome.setTabSize}
        setMdMono={chrome.setMdMono} toast={toast}
      />
      <div className="gh-form-page">
        <div className="gh-finder-head">
          <button className="gh-back-btn" onClick={onDone}>
            <Icon name="chevronLeft" size={18} /> {t.files}
          </button>
          <h2 className="gh-issues-title">{t.uploadFilesTitle}</h2>
        </div>

        <div
          className={`gh-dropzone ${dragOver ? 'is-over' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer?.files?.length) addPicked(e.dataTransfer.files); }}
          onClick={() => inputRef.current?.click()}
          role="button"
          tabIndex={0}
        >
          <Icon name="upload" size={28} />
          <b>{dragOver ? t.dropFilesNow : t.dragFilesHere}</b>
          <span>{t.orChooseFiles}</span>
          <span className="btn btn-ghost">{t.chooseFiles}</span>
        </div>
        <input ref={inputRef} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) addPicked(e.target.files); e.target.value = ''; }} />

        {files.length > 0 && (
          <div className="gh-picked-list">
            <h4 className="sheet-sub">{t.filesToUpload} ({files.length})</h4>
            {files.map((f, i) => (
              <div key={`${f.name}-${i}`} className="gh-picked-row">
                <Icon name="file" size={15} />
                <span dir="ltr">{f.name}</span>
                <button className="gh-icon-btn" aria-label="Remove" onClick={() => setFiles((p) => p.filter((_, j) => j !== i))}>
                  <Icon name="x" size={14} />
                </button>
              </div>
            ))}
          </div>
        )}

        <label className="field">
          <span>{t.commitSummary}</span>
          <input className="input" value={summary} onChange={(e) => setSummary(e.target.value)} dir="ltr" />
        </label>
        <label className="field">
          <span>{t.commitDescription}</span>
          <textarea className="input" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
        </label>

        <div className="gh-radio-group" role="radiogroup">
          <label className="gh-radio">
            <input type="radio" checked={target === 'direct'} onChange={() => setTarget('direct')} />
            <span>{t.commitDirectly.replace('{branch}', branch || repo.default_branch || 'main')}</span>
          </label>
          <label className="gh-radio">
            <input type="radio" checked={target === 'branch'} onChange={() => setTarget('branch')} />
            <span>{t.commitNewBranch}</span>
          </label>
          {target === 'branch' && (
            <input
              className="input" value={newBranch}
              onChange={(e) => setNewBranch(e.target.value)}
              placeholder={t.newBranchName} dir="ltr"
            />
          )}
        </div>

        {error && <p className="gh-error">{error}</p>}
        <div className="sheet-actions">
          <button className="btn btn-ghost" onClick={onDone}>{t.cancelChanges}</button>
          <button className="btn btn-create-repo" onClick={commit} disabled={busy || !files.length}>
            {busy ? '…' : t.commitChanges.replace('…', '')}
          </button>
        </div>
      </div>
    </section>
  );
}
