import { useEffect, useMemo, useRef, useState } from 'react';
import { STR } from '../i18n';
import { commitDelete, errorText, extractZip, foldBlockEnd, formatGithubSize, getDeletePlan, getFileText, getLatestCommit, isBinaryText, isFoldableLine, isZipText, listCommitsForPath, listFileCommits, putFile, relTime } from '../github';
import { BottomSheet } from './Sheets';
import DeleteReview from './DeleteReview';
import { renderMarkdown } from './RepoFiles';
import GitHubChrome, { BranchPicker } from './GitHubChrome';
import { Icon } from '../icons';

// GitHub-style highlighting: tag names and attribute names blue,
// strings dark blue, comments grey italic, numbers blue.
function highlight(line) {
  const parts = line.split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|<!--[\s\S]*?-->|\/\/.*$)/g);
  return parts.map((tok, i) => {
    if (!tok) return null;
    if (/^<!--/.test(tok) || /^\/\//.test(tok)) return <span key={i} className="tok-comment">{tok}</span>;
    if (/^["']/.test(tok)) return <span key={i} className="tok-string">{tok}</span>;
    // Plain code: colour HTML tag names and attribute names blue.
    const sub = tok.split(/(<\/?[a-zA-Z][\w-]*)|([\w-]+)(?==)/g);
    return (
      <span key={i}>
        {sub.map((s, j) => {
          if (s == null || s === '') return null;
          if (/^<\/?[a-zA-Z]/.test(s)) return <span key={j} className="tok-tag">{s}</span>;
          if (/^[\w-]+$/.test(s) && (sub[j + 1] || '').startsWith('=')) return <span key={j} className="tok-attr">{s}</span>;
          if (/^\d+$/.test(s)) return <span key={j} className="tok-number">{s}</span>;
          if (/^(const|let|var|function|return|import|export|from|class|if|else|for|while|def|async|await|try|except|print|new|this|null|true|false)\b/.test(s)) {
            return <span key={j} className="tok-kw">{s}</span>;
          }
          return <span key={j}>{s}</span>;
        })}
      </span>
    );
  });
}

export default function FileViewer({
  repo, entry, user, lang, mode, token, demoTree, onClose, onNavigate, toast,
  branch, onBranchChange, repos, onOpenRepo, chrome, onFileDeleted, onExtractZip, tabSize, mdMono, onListRefresh,
  syncStatus = 'idle', reloadTick = 0, syncNotice = null, onSyncNoticeReload, onSyncNoticeDismiss, onEditingChange, onLocalWrite, onSyncApplied,
  newerVersionPending = false, syncEvent = null, syncInfo = {},
}) {
  const t = STR[lang];
  const [tab, setTab] = useState(entry.name.endsWith('.md') ? 'preview' : 'code');
  const [text, setText] = useState('');
  const [sha, setSha] = useState(null);
  const [size, setSize] = useState(entry.size || 0);
  // Round 19: binary files (ZIP archives and friends) are NEVER rendered
  // as text — GitHub shows no contents at all for them, only "View raw"
  // + Download. `binary`/`isZip` come from the raw bytes (see
  // getFileText), never from the extension alone.
  const [binary, setBinary] = useState(false);
  const [isZip, setIsZip] = useState(false);
  const [rawBase64, setRawBase64] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [menu, setMenu] = useState(null); // 'more' | 'outline' | 'edit' | 'editMenu' | 'branches' | 'viewOpts' | 'jump' | 'fileHistory'
  const [editText, setEditText] = useState('');
  const [rawView, setRawView] = useState(false);
  const [fileCommitDate, setFileCommitDate] = useState(null);
  // View options, defaults as on GitHub: folding on, wrap off, center off,
  // open-symbols-on-click on.
  const [viewOpts, setViewOpts] = useState({ folding: true, wrap: false, centered: false, symbols: true });
  const [folded, setFolded] = useState(new Set());
  // Staged delete review (GitHub's page, not a modal): { loading, plan, error } | null.
  const [deleteReview, setDeleteReview] = useState(null);
  const [deleting, setDeleting] = useState(false);
  // Round 25 — current delete stage for the review checklist.
  const [deleteStage, setDeleteStage] = useState(null);
  const [jumpLine, setJumpLine] = useState('');
  const [fileCommits, setFileCommits] = useState(null);
  // Round 33 (B5): whether the user is editing — the app must never
  // replace their text with a newer remote version. Tracked in a ref
  // so the load effect can read it without re-running on menu changes.
  const editingRef = useRef(false);
  // Round 34 (4): remembers the last reloadTick seen, so the load
  // effect can tell a sync-triggered re-fetch (external change) from
  // an open / branch change.
  const prevReloadTickRef = useRef(reloadTick);
  useEffect(() => {
    editingRef.current = menu === 'edit';
    if (onEditingChange) onEditingChange(menu === 'edit');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu]);

  useEffect(() => {
    let cancelled = false;
    // Round 34 (4): was THIS load triggered by a sync tick (an
    // external change)? Only a sync-triggered load confirms the head.
    const wasSyncTriggered = prevReloadTickRef.current !== reloadTick;
    prevReloadTickRef.current = reloadTick;
    // Round 35.3: the sync event THIS load is for — captured at load
    // start, so the confirm below names the head this load actually
    // re-read, never a newer head observed while it was running.
    const eventForThisLoad = syncEvent;
    async function load() {
      // Round 33 (B5): never replace the text the user is editing —
      // an external change while editing shows the "newer version"
      // notice instead (syncNotice), with explicit reload / keep
      // choices. The reloadTick still triggers this effect; it just
      // returns early while editing.
      if (editingRef.current) return;
      setLoading(true);
      setError('');
      try {
        if (mode === 'demo') {
          if (!cancelled) {
            const c = entry.content || '';
            setText(isBinaryText(c) ? '' : c);
            setSize(entry.size || 0);
            setBinary(isBinaryText(c));
            setIsZip(isZipText(c));
            setRawBase64(null);
          }
        } else {
          const f = await getFileText(token, repo.full_name, entry.path, branch);
          if (!cancelled) {
            setText(f.text); setSha(f.sha); setSize(f.size); setBinary(!!f.binary); setIsZip(!!f.isZip); setRawBase64(f.rawBase64 || null);
            // Round 34 (4): this re-fetch was triggered by an external
            // change and it SUCCEEDED — the head is now applied.
            // Round 35.3: pass the event this load was for — a reload
            // for head A must never confirm a newer head B.
            if (wasSyncTriggered && onSyncApplied) onSyncApplied(eventForThisLoad);
          }
        }
      } catch (e) {
        if (!cancelled) setError(String(e.message || e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.path, branch, reloadTick]);

  // Real last-commit date for THIS file (commits API, per path) — the
  // commit bar must never show repo.updated_at as the file's time.
  useEffect(() => {
    let cancelled = false;
    setFileCommitDate(null);
    if (mode !== 'real') return undefined;
    listCommitsForPath(token, repo.full_name, entry.path, branch).then((list) => {
      const c = Array.isArray(list) && list.length ? list[0] : null;
      if (!cancelled && c?.commit?.author?.date) setFileCommitDate(c.commit.author.date);
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.path, branch, mode]);

  // Real commit history for THIS file, loaded only when the History
  // sheet opens (commits API, per path — never repo.updated_at).
  useEffect(() => {
    if (menu !== 'fileHistory') return undefined;
    let cancelled = false;
    setFileCommits(null);
    if (mode === 'demo') {
      setFileCommits([{
        message: entry.commit?.message || `Update ${entry.name}`,
        author: repo.owner?.login || user.login,
        avatar: repo.owner?.avatar_url || user.avatar_url,
        minutesAgo: entry.commit?.minutesAgo ?? null,
        sha: null,
      }]);
      return undefined;
    }
    listFileCommits(token, repo.full_name, entry.path, branch).then((list) => {
      if (cancelled) return;
      setFileCommits((Array.isArray(list) ? list : []).map((c) => ({
        message: c.commit?.message?.split('\n')[0] || '',
        author: c.commit?.author?.name || c.author?.login || '',
        avatar: c.author?.avatar_url || repo.owner?.avatar_url || user.avatar_url,
        minutesAgo: c.commit?.author?.date ? Math.max(0, Math.round((Date.now() - new Date(c.commit.author.date).getTime()) / 60000)) : null,
        sha: c.sha,
      })));
    }).catch(() => { if (!cancelled) setFileCommits([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, entry.path, branch, mode]);

  const lines = useMemo(() => text.split('\n'), [text]);
  const loc = useMemo(() => lines.filter((l) => l.trim() !== '').length, [lines]);
  const isMd = entry.name.endsWith('.md');

  // --- code folding: a line ending in "{" opens a foldable brace block ---
  const foldEnd = (start) => foldBlockEnd(lines, start);
  const isFoldable = (i) => isFoldableLine(lines, i);
  const hiddenByFold = useMemo(() => {
    const hidden = new Set();
    folded.forEach((start) => { const end = foldEnd(start); for (let i = start + 1; i <= end; i++) hidden.add(i); });
    return hidden;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folded, lines]);
  const toggleFold = (i) => {
    setFolded((prev) => { const next = new Set(prev); if (next.has(i)) next.delete(i); else next.add(i); return next; });
  };

  // "Open symbols on click": click a word in the code to search for that
  // symbol in this repo on GitHub.
  const onCodeClick = (e) => {
    if (!viewOpts.symbols) return;
    try {
      const range = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
      if (!range || !range.startContainer || range.startContainer.nodeType !== 3) return;
      const nodeText = range.startContainer.textContent || '';
      let s = range.startOffset, en = range.startOffset;
      while (s > 0 && /[\w$]/.test(nodeText[s - 1])) s -= 1;
      while (en < nodeText.length && /[\w$]/.test(nodeText[en])) en += 1;
      const word = nodeText.slice(s, en);
      if (word.length < 2) return;
      window.open(`https://github.com/search?q=${encodeURIComponent(word)}+repo:${repo.full_name}&type=code`, '_blank');
    } catch { /* ignore */ }
  };

  const copyPermalink = async () => {
    const br = branch || repo.default_branch || 'main';
    let url = `https://github.com/${repo.full_name}/blob/${br}/${entry.path}`;
    if (mode === 'real') {
      try {
        const c = await getLatestCommit(token, repo.full_name, br);
        if (c?.sha) url = `https://github.com/${repo.full_name}/blob/${c.sha}/${entry.path}`;
      } catch { /* keep the branch URL */ }
    }
    navigator.clipboard?.writeText(url);
    toast(t.copied);
  };

  // Staged delete (GitHub's way): "Delete file" opens a review page with
  // the file and its deletion count. Nothing is deleted until "Commit
  // changes…" — that commit is a single Git Data API commit, so a delete
  // can never fail halfway with a misleading error.
  const openDeleteReview = async () => {
    setMenu(null);
    setDeleteReview({ loading: true, plan: null, error: '' });
    try {
      const plan = await getDeletePlan({ mode, token, repo: repo.full_name, path: entry.path, branch, demoTree });
      setDeleteReview({ loading: false, plan, error: '' });
    } catch (e) {
      setDeleteReview({ loading: false, plan: null, error: errorText(e, t, repo.full_name) });
    }
  };

  // Round 33 (A2): `force` is set when the user approved "Delete
  // anyway" after a delete conflict.
  const commitDeleteReview = async (force = false) => {
    const plan = deleteReview?.plan;
    if (!plan) return;
    // Round 19: commit the PLAN's paths (validated against the fresh
    // tree), never the raw viewer entry. The viewer entry comes from
    // App-level state and can be stale — a file from another repo —
    // which is exactly how "Delete target not found: Scs-main/bot.py"
    // reached a review for test-azr-upload. Declared here (not inside
    // the try) so the already-deleted catch can hide the same paths.
    const paths = plan.files.map((f) => f.path);
    setDeleting(true);
    setDeleteStage(null);
    // Round 29 — track the last reported stage LOCALLY (the state
    // value would be stale inside this async closure): if the failure
    // happens after the commit + PATCH ('updating' / 'verifying'),
    // the delete may have landed, so the list is re-read even when
    // the error is NOT ref_moved.
    let lastStage = null;
    try {
      const br = branch || repo.default_branch || 'main';
      // Round 35: commitDelete returns the head the ref move landed
      // on (or 'demo' in demo mode) — hand it to the engine so it
      // adopts our own delete silently. Only a real SHA suppresses.
      const head = await commitDelete({
        mode, token, repo: repo.full_name, branch: br,
        paths,
        message: `Delete ${entry.name}`,
        demoTree,
        // Round 33 (A2): the plan's SHAs (recorded at preview time)
        // are compared with the fresh tree before deleting.
        expectedShas: Object.fromEntries(plan.files.map((f) => [f.path, f.sha]).filter(([, s]) => s != null)),
        force,
        onProgress: (s) => { lastStage = s; setDeleteStage(s); },
      });
      setDeleteReview(null);
      setMenu(null);
      toast(t.fileDeleted);
      // The deleted paths travel with the callback so the list can hide
      // them immediately (round 19, Fix 6).
      if (onFileDeleted) onFileDeleted(paths);
      else onClose();
      if (onLocalWrite && typeof head === 'string' && head !== 'demo') onLocalWrite({ repo: repo.full_name, branch: br, expectedHeadSha: head });
    } catch (e) {
      // Round 33 (A2): a delete conflict — some file changed on GitHub
      // since the review opened. Nothing was deleted; the review shows
      // the conflict with a "Delete anyway" choice (DeleteReview).
      if (e?.code === 'delete_conflict') {
        const msg = errorText(e, t, repo.full_name);
        setDeleteReview({ loading: false, plan, error: msg, conflict: e.conflicts });
        toast(msg);
        return;
      }
      // Already deleted (round 23): the file vanished between the
      // review opening and the commit. Treat as done — hide the row,
      // refresh the list, say so plainly. Never a 422, never an error
      // toast.
      if (e?.code === 'already_deleted') {
        setDeleteReview(null);
        setMenu(null);
        toast(t.alreadyDeleted);
        if (onFileDeleted) onFileDeleted(paths);
        else onClose();
        if (onLocalWrite) onLocalWrite();
        return;
      }
      // Round 27 — same as RepoFiles: a genuine ref_moved means the
      // branch state is uncertain, so re-read the list from GitHub
      // (without closing the viewer — the review stays open for a
      // retry) so it shows the TRUE state when the user goes back.
      // Round 29 — the same refresh runs for ANY error thrown after
      // the commit + PATCH ('updating' / 'verifying'): the delete may
      // have landed while the verify read failed, so the list must
      // still show the true state. The error is still shown honestly
      // and the review stays open; nothing here claims success.
      if ((e?.code === 'ref_moved' || lastStage === 'updating' || lastStage === 'verifying') && onListRefresh) onListRefresh();
      // Show the failure ON the review page (in the user's language
      // for auth/access failures), not only as a floating toast:
      // nothing was deleted, the user can read why and retry or cancel.
      const msg = errorText(e, t, repo.full_name);
      setDeleteReview({ loading: false, plan, error: msg });
      toast(msg);
    } finally {
      setDeleting(false);
    }
  };

  const segments = entry.path.split('/');
  const crumbs = segments.map((seg, i) => ({ name: seg, path: segments.slice(0, i + 1).join('/') }));
  const commitsUrl = `https://github.com/${repo.full_name}/commits/${branch || repo.default_branch || 'main'}/${entry.path}`;

  const saveEdit = async () => {
    try {
      if (mode === 'demo') {
        entry.content = editText;
        entry.size = new TextEncoder().encode(editText).length;
        setText(editText);
        setSize(entry.size);
      } else {
        const res = await putFile(token, repo.full_name, entry.path, {
          message: `Update ${entry.name}`,
          content: editText,
          sha,
          branch: branch || repo.default_branch,
        });
        setText(editText);
        // Round 35: the edit moved HEAD — tell the engine the
        // expected head so it adopts our own save silently. (Demo
        // mode never reaches here: no call.)
        if (onLocalWrite) onLocalWrite({ repo: repo.full_name, branch: branch || repo.default_branch, expectedHeadSha: res?.commit?.sha || null });
      }
      setMenu(null);
      toast(t.saved);
    } catch (e) {
      toast(String(e.message || e));
    }
  };

  // Round 35.2: closing the edit sheet WITHOUT saving discards the
  // edits — if a newer version is pending, reload the file NOW
  // instead of showing the old version until the next poll (~25s,
  // the round-35 live-test lag). The gate is the PENDING HEAD, not
  // the notice: round 35.1 gated on syncNotice, but "Keep editing"
  // dismisses the notice, so in the dismiss-then-cancel flow Cancel
  // never reloaded (round 35.1 live test 3d FAIL). A plain Cancel
  // with nothing pending reloads nothing. The Reload button below
  // does NOT use this (it already reloads itself — no double bump).
  const cancelEdit = () => {
    setMenu(null);
    if (newerVersionPending && onSyncNoticeReload) onSyncNoticeReload();
  };

  const headings = useMemo(() => {
    const out = [];
    lines.forEach((line, i) => {
      if (isMd) {
        const m = line.match(/^(#{1,3})\s+(.*)/);
        if (m) out.push({ label: m[2], line: i + 1 });
      } else {
        const m = line.match(/^\s*(def|class|function|const|let)\s+([\w$]+)/);
        if (m) out.push({ label: `${m[1]} ${m[2]}`, line: i + 1 });
      }
    });
    return out;
  }, [lines, isMd]);

  const copyFile = () => {
    navigator.clipboard?.writeText(text);
    setMenu(null);
    toast(t.fileCopied);
  };

  const downloadFile = () => {
    // Binary files download from their RAW bytes, never from the (empty
    // for binary) text: building a Blob from decoded text would corrupt
    // the archive.
    if (binary) {
      let blob = null;
      try {
        if (rawBase64) {
          const bin = atob(rawBase64);
          blob = new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type: 'application/octet-stream' });
        } else if (entry.content) {
          blob = new Blob([entry.content], { type: 'application/octet-stream' });
        }
      } catch { blob = null; }
      if (blob) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = entry.name;
        a.click();
        setMenu(null);
        return;
      }
    }
    const blob = new Blob([text], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = entry.name;
    a.click();
    setMenu(null);
  };

  // GitHub's "View raw" for a binary file opens the raw bytes (the
  // browser downloads them). Same here: open the raw-bytes object URL.
  const viewRawFile = () => {
    if (!binary) { setMenu(null); setRawView(true); setTab('code'); return; }
    try {
      let blob = null;
      if (rawBase64) {
        const bin = atob(rawBase64);
        blob = new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type: 'application/octet-stream' });
      } else if (entry.content) {
        blob = new Blob([entry.content], { type: 'application/octet-stream' });
      }
      if (blob) { window.open(URL.createObjectURL(blob), '_blank'); setMenu(null); return; }
    } catch { /* fall through to the raw URL */ }
    if (mode === 'real') window.open(`https://raw.githubusercontent.com/${repo.full_name}/${branch || repo.default_branch || 'main'}/${entry.path}`, '_blank');
    setMenu(null);
  };

  // "Extract here" (round 19): extract the ZIP already in the repo and
  // stage its files in the Upload Centre at this file's folder — the
  // app's own unzip feature, applied to a repo file instead of a picked
  // file. Only for real ZIP archives in real mode (demo content is
  // never a real archive).
  const extractHere = async () => {
    if (!isZip || mode !== 'real' || !onExtractZip) return;
    setMenu(null);
    try {
      let file = null;
      if (rawBase64) {
        const bin = atob(rawBase64);
        file = new File([Uint8Array.from(bin, (c) => c.charCodeAt(0))], entry.name, { type: 'application/zip' });
      }
      if (!file) { toast(t.zipExtractFail); return; }
      const extracted = await extractZip(file);
      if (!extracted.length) { toast(t.zipEmpty); return; }
      const dir = entry.path.includes('/') ? entry.path.split('/').slice(0, -1).join('/') : '';
      onExtractZip(extracted, dir);
    } catch (e) {
      toast(e.message === 'empty' ? t.zipEmpty : `${t.zipExtractFail}${e.message || e}`);
    }
  };

  // Jump to line: scroll the code view to the requested line number.
  const doJump = () => {
    const n = Math.max(1, Math.min(lines.length, parseInt(jumpLine, 10) || 1));
    setMenu(null);
    setTab('code');
    setRawView(false);
    window.setTimeout(() => {
      document.getElementById(`fv-line-${n}`)?.scrollIntoView({ block: 'center' });
    }, 60);
  };

  const chromeEl = (
    <GitHubChrome
      repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token} demoTree={demoTree}
      themeMode={chrome.themeMode}
      onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={chrome.onNotifications}
      onRefresh={chrome.onRefresh} onCodeTab={onClose} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
      onOpenRepo={onOpenRepo} onSearch={chrome.onFinder} onIssues={chrome.onIssues}
      onPulls={chrome.onPulls} onSettings={chrome.onSettings} onNewRepo={chrome.onNewRepo}
      onSignOut={chrome.onSignOut} prefs={chrome.prefs} setThemeMode={chrome.setThemeMode}
      setLang={chrome.setLang} setAccent={chrome.setAccent} setTabSize={chrome.setTabSize}
      setMdMono={chrome.setMdMono} toast={toast} syncStatus={syncStatus}
      syncInfo={syncInfo} onBranchMissing={() => setMenu('branches')}
    />
  );

  // Staged delete review replaces the whole screen (GitHub's own page).
  if (deleteReview) {
    return (
      <DeleteReview
        lang={lang}
        title={t.deleteReviewFile.replace('{repo}', repo.full_name)}
        plan={deleteReview.plan}
        loading={deleteReview.loading}
        error={deleteReview.error}
        committing={deleting}
        stage={deleteStage}
        conflict={deleteReview.conflict}
        onCommit={commitDeleteReview}
        onForceDelete={() => commitDeleteReview(true)}
        onCancel={() => { if (!deleting) setDeleteReview(null); }}
        chromeEl={chromeEl}
      />
    );
  }

  return (
    <section className={`gh-wrap file-viewer${viewOpts.centered ? ' gh-centered' : ''}`}>
      {chromeEl}

      <div className="gh-back-row">
        <button className="gh-back-btn" onClick={onClose}>
          <Icon name="chevronLeft" size={18} /> {t.files}
        </button>
        <button className="gh-btn" onClick={() => setMenu('branches')}>
          <Icon name="branch" size={15} /> {branch || repo.default_branch || 'main'} <Icon name="chevronDown" size={13} />
        </button>
        <span className="gh-commit-spacer" />
        <button className="gh-btn" onClick={() => setMenu('more')} aria-label="More">•••</button>
      </div>

      <div className="fv-crumb" dir="ltr">
        <button className="fv-crumb-link" onClick={() => window.open(`https://github.com/${repo.owner?.login || user.login}`, '_blank')}>
          {repo.owner?.login || user.login}
        </button>
        {' / '}
        <button className="fv-crumb-link" onClick={onClose}>{repo.name}</button>
        {crumbs.map((c, i) => (
          <span key={c.path}>
            {' / '}
            {i < crumbs.length - 1 ? (
              <button className="fv-crumb-link" onClick={() => onNavigate(c.path)}>{c.name}</button>
            ) : (
              <strong>{c.name}</strong>
            )}
          </span>
        ))}
        <button className="fv-copy-path" aria-label="Copy path" onClick={() => { navigator.clipboard?.writeText(entry.path); toast(t.copied); }}><Icon name="copy" size={16} /></button>
      </div>

      <div className="gh-commit-bar">
        <img className="gh-mini-avatar" src={repo.owner?.avatar_url || user.avatar_url} alt="" />
        <span className="gh-author">{repo.owner?.login || user.login}</span>
        <span className="gh-commit-time">{fileCommitDate ? relTime(fileCommitDate, lang) : entry.commit?.minutesAgo != null ? relTime(new Date(Date.now() - entry.commit.minutesAgo * 60000), lang) : relTime(repo.updated_at, lang)}</span>
        <span className="gh-commit-spacer" />
        <button className="gh-icon-btn" onClick={() => setMenu('more')} aria-label="More">•••</button>
        <button className="gh-icon-btn" onClick={() => setMenu('fileHistory')} aria-label={t.history}>
          <Icon name="history" size={17} />
        </button>
      </div>

      <div className="fv-meta">
        {binary ? (
          <span>{formatGithubSize(size)}</span>
        ) : (
          <span>{lines.length} {t.lines} ({loc} {t.loc}) · {formatGithubSize(size)}</span>
        )}
      </div>

      <div className="fv-card">
        <div className="fv-tabs">
          <span className="fv-seg">
            {isMd && !binary && <button className={tab === 'preview' ? 'fv-tab-active' : ''} onClick={() => setTab('preview')}>{t.preview}</button>}
            {!binary && <button className={tab === 'code' ? 'fv-tab-active' : ''} onClick={() => setTab('code')}>{t.code}</button>}
            {!binary && <button className={tab === 'blame' ? 'fv-tab-active' : ''} onClick={() => setTab('blame')}>{t.blame}</button>}
            {binary && <strong className="fv-binary-name">{entry.name}</strong>}
          </span>
          <span className="fv-spacer" />
          {!binary && <button className="fv-icon-btn" onClick={() => setMenu('outline')} aria-label={t.symbolsBtn}><Icon name="code" size={16} /></button>}
          {!binary && <button className="fv-icon-btn" onClick={() => setMenu('editMenu')} aria-label={t.editFile}><Icon name="edit" size={16} /></button>}
          <button className="fv-icon-btn fv-more-btn" onClick={() => setMenu('more')} aria-label="More file actions" title="More file actions">•••</button>
        </div>
        {loading && <p className="gh-loading">…</p>}
        {error && <p className="gh-error">{error}</p>}
        {!loading && !error && binary && (
          <div className="fv-binary">
            <div className="fv-binary-icon"><Icon name="archive" size={40} /></div>
            <h3>{entry.name}</h3>
            <p>{isZip ? t.binaryZipNotice : t.binaryFileNotice}</p>
            <p>{formatGithubSize(size)}</p>
            <div className="fv-binary-actions">
              <button className="btn btn-primary" onClick={downloadFile}><Icon name="download" size={16} /> {t.download}</button>
              <button className="btn btn-ghost" onClick={viewRawFile}>{t.viewRaw}</button>
              {isZip && mode === 'real' && <button className="btn btn-ghost" onClick={extractHere}><Icon name="archive" size={16} /> {t.extractHere}</button>}
            </div>
          </div>
        )}
        {!loading && !error && !binary && tab === 'preview' && isMd && (
          <div className={`fv-md${mdMono ? ' fv-md-mono' : ''}`}>{renderMarkdown(text)}</div>
        )}
        {!loading && !error && !binary && rawView && (
          <div className="fv-raw-wrap">
            <button className="btn btn-ghost" onClick={() => setRawView(false)}>← {t.backToCode}</button>
            <pre className="fv-raw" dir="ltr">{text}</pre>
          </div>
        )}
        {!loading && !error && !binary && tab === 'code' && !rawView && (
          <div className={`fv-code${viewOpts.wrap ? ' fv-wrap' : ''}`} dir="ltr" onClick={onCodeClick} style={{ tabSize: tabSize || 4 }}>
            {lines.map((line, i) => {
              if (hiddenByFold.has(i)) return null;
              const foldable = viewOpts.folding && isFoldable(i);
              const isFolded = folded.has(i);
              const foldedCount = isFolded ? foldEnd(i) - i : 0;
              return (
                <div key={i} id={`fv-line-${i + 1}`}>
                  <div className="fv-line">
                    <span className="fv-lno">
                      {foldable && (
                        <button className="fv-fold-btn" aria-label={isFolded ? 'Unfold' : 'Fold'} onClick={(e) => { e.stopPropagation(); toggleFold(i); }}>
                          <span style={{ display: 'inline-block', transform: isFolded ? 'rotate(-90deg)' : 'none', lineHeight: 0 }}>
                            <Icon name="chevronDown" size={11} />
                          </span>
                        </button>
                      )}
                      {i + 1}
                    </span>
                    <code>{highlight(line) || ' '}</code>
                  </div>
                  {isFolded && (
                    <button className="fv-folded-row" onClick={() => toggleFold(i)}>
                      … {foldedCount} {t.lines} · {t.tapToExpand}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {!loading && !error && !binary && tab === 'blame' && (
          <div className="fv-blame" dir="ltr">
            {lines.map((line, i) => (
              <div key={i} className="fv-line">
                <span className="fv-blame-author">{repo.owner?.login || user.login}</span>
                <span className="fv-lno">{i + 1}</span>
                <code>{line || ' '}</code>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="fv-actions">
        {mode === 'real' && entry.html_url && (
          <button className="btn btn-ghost" onClick={() => window.open(entry.html_url, '_blank')}>{t.viewOnGithub}</button>
        )}
        <button className="btn btn-ghost" onClick={onClose}><Icon name="x" size={15} /> {t.closeFile}</button>
      </div>

      {menu === 'branches' && (
        <BranchPicker
          repo={repo} branch={branch || repo.default_branch || 'main'} lang={lang} mode={mode} token={token}
          onPick={(b) => { setMenu(null); onBranchChange(b); }}
          onClose={() => setMenu(null)} toast={toast}
        />
      )}

      {menu === 'more' && (
        <BottomSheet title={entry.name} onClose={() => setMenu(null)}>
          <h4 className="sheet-sub">{t.rawFile}</h4>
          <div className="menu-list">
            <button onClick={viewRawFile}><Icon name="code" size={16} /> {binary ? t.viewRaw : t.rawFile}</button>
            <button onClick={downloadFile}><Icon name="download" size={16} /> {t.download}</button>
            {isZip && mode === 'real' && <button onClick={extractHere}><Icon name="archive" size={16} /> {t.extractHere}</button>}
            <button onClick={() => setMenu('jump')}><Icon name="search" size={16} /> {t.jumpToLine}</button>
            <button onClick={() => { navigator.clipboard?.writeText(entry.path); setMenu(null); toast(t.copied); }}><Icon name="copy" size={16} /> {t.copyPath}</button>
            <button onClick={() => { setMenu(null); copyPermalink(); }}><Icon name="link" size={16} /> {t.copyPermalink}</button>
            <button onClick={() => setMenu('viewOpts')}><Icon name="eye" size={16} /> {t.viewOptions}</button>
            <button className="danger-text" onClick={openDeleteReview}><Icon name="trash" size={16} /> {t.deleteFile}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'editMenu' && (
        <BottomSheet title={t.edit} onClose={() => setMenu(null)}>
          <div className="menu-list">
            <button onClick={() => { setEditText(text); setMenu('edit'); }}>
              <Icon name="edit" size={16} /> {t.editInPlace} <small>{t.editInPlaceSub}</small>
            </button>
            <button onClick={() => { setMenu(null); window.open(`https://github.dev/${repo.full_name}`, '_blank'); }}>
              <Icon name="external" size={16} /> {t.openWithGithubDev}
            </button>
          </div>
          <h4 className="sheet-sub">{t.rawFile}</h4>
          <div className="menu-list">
            <button onClick={copyFile}><Icon name="copy" size={16} /> {t.copy}</button>
            <button onClick={() => { setMenu(null); setRawView(true); setTab('code'); }}><Icon name="code" size={16} /> {t.view}</button>
            <button onClick={downloadFile}><Icon name="download" size={16} /> {t.download}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'jump' && (
        <BottomSheet title={t.jumpToLine} onClose={() => setMenu(null)}>
          <label className="sheet-sub">{t.lineNumber}</label>
          <input className="input" type="number" min={1} max={lines.length} value={jumpLine} onChange={(e) => setJumpLine(e.target.value)} placeholder={`1 – ${lines.length}`} dir="ltr" />
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setMenu(null)}>{t.cancel}</button>
            <button className="btn btn-primary" onClick={doJump}>{t.goToLine}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'fileHistory' && (
        <BottomSheet title={t.fileHistoryTitle} onClose={() => setMenu(null)}>
          <div className="pick-list">
            {fileCommits === null && <p className="sheet-text">…</p>}
            {fileCommits !== null && fileCommits.length === 0 && <p className="sheet-text">{t.noCommits}</p>}
            {(fileCommits || []).map((c, i) => (
              <div key={c.sha || i} className="history-row">
                <img className="gh-mini-avatar" src={c.avatar || repo.owner?.avatar_url || user.avatar_url} alt="" />
                <div>
                  <div>{c.message}</div>
                  <small>{c.author}{c.minutesAgo != null ? ` · ${relTime(new Date(Date.now() - c.minutesAgo * 60000), lang)}` : ''}</small>
                </div>
              </div>
            ))}
          </div>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => { setMenu(null); window.open(commitsUrl, '_blank'); }}>{t.viewOnGithub}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'viewOpts' && (
        <BottomSheet title={t.viewOptions} onClose={() => setMenu(null)}>
          <div className="menu-list">
            {[
              { key: 'folding', label: t.showFolding },
              { key: 'wrap', label: t.wrapLines },
              { key: 'centered', label: t.centerContent },
              { key: 'symbols', label: t.openSymbols },
            ].map((opt) => (
              <button key={opt.key} onClick={() => setViewOpts((v) => ({ ...v, [opt.key]: !v[opt.key] }))}>
                {opt.label}
                {viewOpts[opt.key] ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}

      {menu === 'outline' && (
        <BottomSheet title={t.outline} onClose={() => setMenu(null)}>
          <div className="pick-list">
            {headings.length === 0 && <p className="sheet-text">—</p>}
            {headings.map((h, i) => (
              <button key={i} className="pick-item" onClick={() => setMenu(null)}>{h.label} <small>· {h.line}</small></button>
            ))}
          </div>
        </BottomSheet>
      )}

      {menu === 'edit' && (
        <BottomSheet title={t.editFile} onClose={cancelEdit} wide>
          {/* Round 33 (B5, fix): the newer-version notice lives INSIDE
              the edit sheet, not in the main viewer section — the
              sheet is modal (its backdrop covers the page), so a
              notice rendered underneath it could be seen but never
              tapped. The notice only ever appears while editing, so
              nothing is lost by moving it here. */}
          {syncNotice && (
            <div className="uc-conflict">
              <p className="muted">{t.newerVersionAvailable}</p>
              <div className="sheet-actions">
                <button className="btn btn-ghost" onClick={onSyncNoticeDismiss}>{t.keepEditing}</button>
                {/* Reload exits edit mode FIRST (setMenu(null) flips the
                    editing ref before the reload tick lands), so the fresh
                    fetch is not skipped by the editing guard. */}
                <button className="btn btn-primary" onClick={() => { setMenu(null); if (onSyncNoticeReload) onSyncNoticeReload(); }}>{t.reloadFile}</button>
              </div>
            </div>
          )}
          <textarea className="input mono-area" value={editText} onChange={(e) => setEditText(e.target.value)} rows={14} />
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={cancelEdit}>{t.cancel}</button>
            <button className="btn btn-primary" onClick={saveEdit}>{t.saveChanges}</button>
          </div>
        </BottomSheet>
      )}
    </section>
  );
}
