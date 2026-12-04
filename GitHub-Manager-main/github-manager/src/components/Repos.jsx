import { useMemo, useState } from 'react';
import { STR } from '../i18n';
import { formatRepoSize, relTime } from '../github';
import { BottomSheet, ConfirmSheet } from './Sheets';
import { Icon, LANG_DOT } from '../icons';

// Preview's language pastel repo blobs: Python/JS butter, HTML peach, CSS lavender.
const LANG_BLOB = { Python: 'blob-butter', JavaScript: 'blob-butter', HTML: 'blob-peach', CSS: 'blob-lav' };

function RepoCard({ repo, view, lang, onOpen, onMenu }) {
  const t = STR[lang];
  const updated = relTime(repo.updated_at, lang);
  const dot = repo.language ? LANG_DOT[repo.language] || '#8b949e' : null;
  return (
    <article className={`repo-card repo-${view}`}>
      <button className="repo-menu-btn" aria-label="Repository actions" onClick={(e) => { e.stopPropagation(); onMenu(repo); }}>⋮</button>
      <div className="repo-card-body" onClick={() => onOpen(repo)}>
        <div className={`repo-blob ${LANG_BLOB[repo.language] || 'blob-sky'}`} aria-hidden="true">
          <Icon name="repo" size={22} />
        </div>
        <h3 className="repo-name" title={repo.name}>{repo.name}</h3>
        {repo.description && <p className="repo-desc">{repo.description}</p>}
        <div className="repo-meta">
          <span><Icon name="file" size={13} /> {formatRepoSize(repo.size)}</span>
          {dot && <span><i className="lang-dot" style={{ background: dot }} />{repo.language}</span>}
          <span><Icon name="history" size={13} /> {updated}</span>
        </div>
        <span className={`visibility-pill ${repo.private ? 'is-private' : 'is-public'}`}>
          <Icon name={repo.private ? 'lock' : 'globe'} size={12} /> {repo.private ? t.private : t.public}
        </span>
      </div>
    </article>
  );
}

export default function Repos({
  user, repos, lang, view, setView, filter, setFilter, demo,
  onOpenRepo, onNewRepo, onDeleteRepo, onToggleVisibility, toast,
}) {
  const t = STR[lang];
  const [q, setQ] = useState('');
  const [menuRepo, setMenuRepo] = useState(null);
  const [confirm, setConfirm] = useState(null); // { kind: 'delete'|'visibility', repo }

  const filtered = useMemo(() => {
    let list = repos;
    if (filter === 'public') list = list.filter((r) => !r.private);
    if (filter === 'private') list = list.filter((r) => r.private);
    if (q.trim()) {
      const needle = q.trim().toLowerCase();
      list = list.filter((r) => r.name.toLowerCase().includes(needle));
    }
    return list;
  }, [repos, filter, q]);

  const totalStars = repos.reduce((n, r) => n + (r.stargazers_count || 0), 0);
  const totalForks = repos.reduce((n, r) => n + (r.forks_count || 0), 0);

  const doConfirm = async () => {
    if (!confirm) return;
    const { kind, repo } = confirm;
    setConfirm(null);
    setMenuRepo(null);
    if (kind === 'delete') await onDeleteRepo(repo);
    else await onToggleVisibility(repo);
  };

  return (
    <section className="home-screen">
      <div className="home-head">
        <div>
          <h2>{t.myRepos}</h2>
          <p className="muted">{t.tapRepo}</p>
        </div>
        <button className="btn btn-create" onClick={onNewRepo}><Icon name="plus" size={15} /> {t.newRepo}</button>
      </div>

      <label className="search-pill">
        <span aria-hidden="true"><Icon name="search" size={16} /></span>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t.searchRepos} />
      </label>

      <div className="stat-card">
        <div className="stat-top">
          <img className="stat-avatar" src={user.avatar_url} alt="" />
          <div className="stat-who">
            <strong dir="ltr" title={user.name || user.login}>{user.name || user.login}</strong>
            <span dir="ltr">@{user.login}</span>
          </div>
        </div>
        <div className="stat-numbers">
          <div><b>{repos.length}</b><span>{t.repos}</span></div>
          <div><b>{totalStars}</b><span>{t.stars}</span></div>
          <div><b>{totalForks}</b><span>{t.forks}</span></div>
        </div>
      </div>

      <div className="filter-row">
        <div className="seg" role="tablist">
          {['all', 'public', 'private'].map((f) => (
            <button key={f} className={filter === f ? 'seg-active' : ''} onClick={() => setFilter(f)}>
              {t[f]}
            </button>
          ))}
        </div>
        <div className="seg view-toggle" role="tablist" aria-label="View">
          <button className={view === 'grid' ? 'seg-active' : ''} onClick={() => setView('grid')} aria-label="Grid"><Icon name="grid" size={17} /></button>
          <button className={view === 'list' ? 'seg-active' : ''} onClick={() => setView('list')} aria-label="List"><Icon name="list" size={17} /></button>
        </div>
      </div>

      <div className={`repo-list repo-list-${view}`}>
        {filtered.map((repo) => (
          <RepoCard
            key={repo.id || repo.full_name}
            repo={repo}
            view={view}
            lang={lang}
            onOpen={onOpenRepo}
            onMenu={(r) => setMenuRepo(menuRepo && menuRepo.id === r.id ? null : r)}
          />
        ))}
        {filtered.length === 0 && <p className="empty">—</p>}
      </div>

      {menuRepo && (
        <BottomSheet title={menuRepo.name} onClose={() => setMenuRepo(null)}>
          <div className="menu-list">
            <button onClick={() => { setMenuRepo(null); onOpenRepo(menuRepo); }}>
              <span className="menu-blob b-blue"><Icon name="repo" size={20} /></span> {t.openRepo}
            </button>
            {menuRepo.html_url && (
              <button onClick={() => { setMenuRepo(null); window.open(menuRepo.html_url, '_blank'); }}>
                <span className="menu-blob b-orange"><Icon name="external" size={20} /></span> {t.openOnGithub}
              </button>
            )}
            <button onClick={() => {
              navigator.clipboard?.writeText(menuRepo.full_name).catch(() => {});
              setMenuRepo(null);
              toast(t.repoNameCopied);
            }}>
              <span className="menu-blob b-purple"><Icon name="copy" size={20} /></span> {t.copyRepoName}
            </button>
            <button onClick={() => setConfirm({ kind: 'visibility', repo: menuRepo })}>
              <span className="menu-blob b-green"><Icon name="globe" size={20} /></span> {menuRepo.private ? t.makePublic : t.makePrivate}
            </button>
            <button className="danger-text" onClick={() => setConfirm({ kind: 'delete', repo: menuRepo })}>
              <span className="menu-blob b-pink"><Icon name="trash" size={20} /></span> {t.deleteRepo}
            </button>
          </div>
        </BottomSheet>
      )}

      {confirm && confirm.kind === 'delete' && (
        <ConfirmSheet
          title={t.deleteRepoTitle}
          warning={t.deleteRepoWarn}
          confirmLabel={t.delete}
          danger
          onConfirm={doConfirm}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm && confirm.kind === 'visibility' && (
        <ConfirmSheet
          title={confirm.repo.private ? t.makePublicTitle : t.makePrivateTitle}
          warning={confirm.repo.private ? t.makePublicWarn : t.makePrivateWarn}
          confirmLabel={t.confirm}
          onConfirm={doConfirm}
          onClose={() => setConfirm(null)}
        />
      )}
    </section>
  );
}
