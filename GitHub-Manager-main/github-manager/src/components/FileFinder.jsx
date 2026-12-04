// Go to file (File Finder) — the real GitHub file finder (A-to-Z part 2).
// Lists EVERY file in the repo recursively (from the git tree API), filters
// as you type ("erp" → only erp_data.json), arrow keys move the selection,
// Enter opens the file. Demo mode flattens the sample tree.
import { useEffect, useMemo, useRef, useState } from 'react';
import { STR } from '../i18n';
import { listTreeRecursive } from '../github';
import GitHubChrome from './GitHubChrome';
import { Icon } from '../icons';

function flattenDemo(tree, out = []) {
  for (const n of tree || []) {
    if (n.type === 'dir') flattenDemo(n.children || [], out);
    else out.push({ path: n.path, name: n.name, type: 'file', size: n.size, content: n.content });
  }
  return out;
}

export default function FileFinder({
  repo, user, lang, mode, token, demoTree, branch, repos, onOpenRepo, chrome,
  onOpenFile, onOpenFolder, onClose, toast,
}) {
  const t = STR[lang];
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState(null); // null = loading
  const [error, setError] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    let cancelled = false;
    async function load() {
      try {
        if (mode === 'demo') {
          if (!cancelled) setFiles(flattenDemo(demoTree));
          return;
        }
        const tree = await listTreeRecursive(token, repo.full_name, branch || repo.default_branch || 'main');
        if (cancelled) return;
        setFiles((tree.tree || []).filter((n) => n.type === 'blob').map((n) => ({
          path: n.path, name: n.path.split('/').pop(), type: 'file', sha: n.sha,
        })));
      } catch (e) {
        if (!cancelled) setError(String(e.message || e));
      }
    }
    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.full_name, mode, branch]);

  const filtered = useMemo(() => {
    const list = files || [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    // Match the path or the file name; consecutive matches rank first.
    const scored = list.map((f) => {
      const p = f.path.toLowerCase();
      const name = f.name.toLowerCase();
      let score = -1;
      if (name === q) score = 0;
      else if (name.startsWith(q)) score = 1;
      else if (p.includes(q)) score = 2;
      else if (name.includes(q)) score = 3;
      return { f, score };
    }).filter((x) => x.score >= 0);
    scored.sort((a, b) => a.score - b.score || a.f.path.localeCompare(b.f.path));
    return scored.map((x) => x.f);
  }, [files, query]);

  useEffect(() => { setSel(0); }, [query]);

  const openAt = (i) => {
    const f = filtered[i];
    if (!f) return;
    const parts = f.path.split('/');
    if (parts.length > 1) onOpenFolder(parts.slice(0, -1).join('/'));
    onOpenFile({ name: f.name, path: f.path, type: 'file', size: f.size, content: f.content || '' });
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(filtered.length - 1, s + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); openAt(sel); }
    else if (e.key === 'Escape') { onClose(); }
  };

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  return (
    <section className="gh-wrap">
      <GitHubChrome
        repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token}
        themeMode={chrome.themeMode} activeTab="code"
        onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={chrome.onNotifications}
        onRefresh={chrome.onRefresh} onCodeTab={onClose} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
        onOpenRepo={onOpenRepo} onSearch={() => {}} onIssues={chrome.onIssues}
        onPulls={chrome.onPulls} onSettings={chrome.onSettings} onNewRepo={chrome.onNewRepo}
        onSignOut={chrome.onSignOut} prefs={chrome.prefs} setThemeMode={chrome.setThemeMode}
        setLang={chrome.setLang} setAccent={chrome.setAccent} setTabSize={chrome.setTabSize}
        setMdMono={chrome.setMdMono} toast={toast}
      />
      <div className="gh-finder">
        <div className="gh-finder-head">
          <button className="gh-back-btn" onClick={onClose}>
            <Icon name="chevronLeft" size={18} /> {t.code}
          </button>
          <h2 className="gh-issues-title">{t.fileFinder}</h2>
        </div>
        <div className="gh-search-row">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t.finderPlaceholder}
            dir="ltr"
            aria-label={t.fileFinder}
          />
          {query && (
            <button className="gh-icon-btn" aria-label="Clear" onClick={() => setQuery('')}>
              <Icon name="x" size={15} />
            </button>
          )}
        </div>
        <p className="gh-finder-hint">{t.finderHint}</p>
        {files === null && !error && <p className="gh-loading">…</p>}
        {error && <p className="gh-error">{error}</p>}
        {files !== null && filtered.length === 0 && (
          <div className="gh-empty"><p>{t.noFilesMatch}</p></div>
        )}
        {filtered.length > 0 && (
          <div className="gh-finder-list" ref={listRef}>
            {filtered.slice(0, 100).map((f, i) => (
              <button
                key={f.path} data-idx={i}
                className={`gh-finder-row ${i === sel ? 'is-sel' : ''}`}
                onMouseEnter={() => setSel(i)}
                onClick={() => openAt(i)}
              >
                <Icon name="file" size={15} />
                <span className="gh-finder-path" dir="ltr">{f.path}</span>
              </button>
            ))}
          </div>
        )}
        {files !== null && filtered.length > 0 && (
          <p className="gh-finder-count" dir="ltr">{filtered.length} {t.files}</p>
        )}
      </div>
    </section>
  );
}
