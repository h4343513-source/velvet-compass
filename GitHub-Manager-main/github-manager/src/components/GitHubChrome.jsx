// Official GitHub mobile-web chrome for the GitHub-exact screens:
// site header (hamburger, Octocat, •••, lock + repo switcher, search,
// inbox, avatar) + repo tabs (Code / Issues / Pull requests / More).
// Light GitHub theme, always — never the dark glass style.
// Every button does something real: the Issues / Pull requests tabs open
// the in-app lists (real API data); More → Settings opens the in-app
// repository settings; the avatar opens the profile menu (Create new…,
// Set status, Profile, Repositories, Stars, Gists, Organizations,
// Sponsors, Settings, Appearance, Accessibility, Sign out). Appearance
// is wired to the app's real appearance prefs (theme, tab size,
// Markdown monospace font). Web-only items open the real github.com page.
import { useEffect, useState } from 'react';
import { STR } from '../i18n';
import { downloadRepoZip, listBranches, listTags } from '../github';
import { BottomSheet } from './Sheets';
import { Icon } from '../icons';

export function BranchPicker({ repo, branch, lang, mode, token, onPick, onClose, toast }) {
  const t = STR[lang];
  const [branches, setBranches] = useState([repo.default_branch || 'main']);
  const [loading, setLoading] = useState(false);
  const [tags, setTags] = useState(null);
  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (mode !== 'real') { setTags([]); return; }
      setLoading(true);
      try {
        const list = await listBranches(token, repo.full_name);
        if (!cancelled && Array.isArray(list) && list.length) {
          setBranches(list.map((b) => b.name));
        }
      } catch { /* keep the default branch */ }
      try {
        const tl = await listTags(token, repo.full_name);
        if (!cancelled) setTags(Array.isArray(tl) ? tl : []);
      } catch { if (!cancelled) setTags([]); }
      if (!cancelled) setLoading(false);
    }
    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.full_name, mode]);
  return (
    <BottomSheet title={t.branches} onClose={onClose}>
      <div className="pick-list">
        {loading && <p className="sheet-text">…</p>}
        {branches.map((b) => (
          <button key={b} className="pick-item" onClick={() => { onPick(b); }}>
            <Icon name="branch" size={15} /> {b}
            {b === branch ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
            {b === (repo.default_branch || 'main') ? ` — ${t.defaultBranch}` : ''}
          </button>
        ))}
      </div>
      <h4 className="sheet-sub">{t.tags}</h4>
      {tags === null && <p className="sheet-text">…</p>}
      {tags !== null && tags.length === 0 && <p className="sheet-text">{t.noTags}</p>}
      {(tags || []).map((tg) => (
        <button key={tg.name} className="pick-item" onClick={() => window.open(`https://github.com/${repo.full_name}/releases/tag/${encodeURIComponent(tg.name)}`, '_blank')}>
          <Icon name="tag" size={15} /> {tg.name}
        </button>
      ))}
    </BottomSheet>
  );
}

export default function GitHubChrome({
  repo, user, lang, repos, mode, token, themeMode, activeTab, demoTree,
  onHome, onAccount, onNotifications, onRefresh, onToggleTheme, onToggleLang,
  onOpenRepo, onSearch, onIssues, onPulls, onSettings, onNewRepo, onSignOut,
  prefs, setThemeMode, setLang, setAccent, setTabSize, setMdMono, toast, onCodeTab,
  syncStatus = 'idle',
  // Round 35: last-check / last-sync times + latency for the line
  // under the pill, and the branch-picker opener for the
  // branch-missing pill (tapping it must open the branch picker).
  syncInfo = {},
  onBranchMissing,
}) {
  const t = STR[lang];
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [sheet, setSheet] = useState(null); // 'menu' | 'overflow' | 'repos' | 'more' | 'profile' | 'createNew' | 'appearance' | null
  const gh = (suffix) => `https://github.com/${repo.full_name}${suffix || ''}`;
  const openExternal = (url) => { setSheet(null); window.open(url, '_blank'); };
  const tab = activeTab || 'code';
  // The Code tab navigates to the repo code view. On the repo screens
  // that IS a refresh; on the sub-screens (issues, settings…) it goes
  // back to the repo home — the parent passes onCodeTab for that.
  const goCode = () => { setSheet(null); if (onCodeTab) onCodeTab(); else onRefresh(); };

  return (
    <>
      <header className="gh-site-header">
        <button className="gh-hdr-btn" aria-label="Menu" onClick={() => setSheet('menu')}>
          <Icon name="menu" size={22} />
        </button>
        <button className="gh-hdr-btn gh-octocat" aria-label="GitHub home" onClick={onHome}>
          <Icon name="github" size={30} />
        </button>
        <button className="gh-hdr-btn" aria-label="More" onClick={() => setSheet('overflow')}>
          <span className="gh-dots" aria-hidden="true">•••</span>
        </button>
        <span className="gh-hdr-sep" aria-hidden="true">/</span>
        <button className="gh-hdr-repo" dir="ltr" onClick={() => setSheet('repos')} title={repo.full_name}>
          <Icon name="lock" size={16} />
          <span className="gh-hdr-repo-name">{repo.name}</span>
          <Icon name="chevronDown" size={14} />
        </button>
        <button className="gh-hdr-btn gh-hdr-square" aria-label={t.goToFile} onClick={onSearch}>
          <Icon name="search" size={19} />
        </button>
        <button className="gh-hdr-btn gh-hdr-square" aria-label={t.notifications} onClick={onNotifications}>
          <Icon name="inbox" size={19} />
        </button>
        <button className="gh-hdr-avatar" aria-label={t.account} onClick={() => setSheet('profile')}>
          <img src={user.avatar_url} alt="" />
        </button>
      </header>

      <nav className="gh-repo-tabs" aria-label="Repository">
        <button className={tab === 'code' ? 'gh-repo-tab-active' : ''} onClick={goCode}>{t.code}</button>
        <button className={tab === 'issues' ? 'gh-repo-tab-active' : ''} onClick={() => { setSheet(null); onIssues ? onIssues() : openExternal(gh('/issues')); }}>{t.issues}</button>
        <button className={tab === 'pulls' ? 'gh-repo-tab-active' : ''} onClick={() => { setSheet(null); onPulls ? onPulls() : openExternal(gh('/pulls')); }}>{t.pullRequests}</button>
        <span className="gh-repo-tabs-sep" aria-hidden="true" />
        <button onClick={() => setSheet('more')}>{t.more} <Icon name="chevronDown" size={13} /></button>
      </nav>

      {/* Round 33 (B): sync status — updated now / checking / new update /
          offline / paused (rate limit) / error. Only while a repo is
          open (the engine watches the open repo+branch only).
          Round 35: 'branch-missing' is its own state — never an
          offline label — and the pill is a BUTTON that opens the
          branch picker when a handler is provided. Under the pill,
          the last-check / last-sync line (each part only when its
          value exists). */}
      {syncStatus && syncStatus !== 'idle' && (
        <div className="gh-sync-wrap">
          {syncStatus === 'branch-missing' && onBranchMissing ? (
            <button type="button" className={`gh-sync-pill gh-sync-${syncStatus}`} onClick={onBranchMissing}>
              <span className="gh-sync-dot" />
              {t.syncBranchMissing}
            </button>
          ) : (
            <div className={`gh-sync-pill gh-sync-${syncStatus}`}>
              <span className="gh-sync-dot" />
              {syncStatus === 'checking' ? t.syncChecking
                : syncStatus === 'synced' ? t.syncUpdated
                : syncStatus === 'changed' ? t.syncNewUpdate
                : syncStatus === 'offline' ? t.syncOffline
                : syncStatus === 'rate-limited' ? t.syncRateLimited
                : syncStatus === 'branch-missing' ? t.syncBranchMissing
                : t.syncError}
            </div>
          )}
          {(syncInfo?.lastCheckAt || syncInfo?.lastSyncAt) && (
            <div className="gh-sync-meta">
              {syncInfo.lastCheckAt ? `${t.syncLastCheck} ${new Date(syncInfo.lastCheckAt).toLocaleTimeString()}` : ''}
              {syncInfo.lastCheckAt && syncInfo.lastSyncAt ? ' · ' : ''}
              {syncInfo.lastSyncAt ? `${t.syncLastSync} ${new Date(syncInfo.lastSyncAt).toLocaleTimeString()}` : ''}
              {syncInfo.latencyMs != null ? ` · ${syncInfo.latencyMs} ms` : ''}
            </div>
          )}
        </div>
      )}

      {sheet === 'menu' && (
        <BottomSheet title={t.githubManager} onClose={() => setSheet(null)}>
          <div className="menu-list">
            <button onClick={() => { setSheet(null); onHome(); }}><Icon name="home" size={16} /> {t.myRepositories}</button>
            <button onClick={() => { setSheet(null); onAccount(); }}><Icon name="user" size={16} /> {t.account}</button>
            <button onClick={() => { setSheet(null); onNotifications(); }}><Icon name="bell" size={16} /> {t.notifications}</button>
            <button onClick={() => { setSheet(null); onRefresh(); }}><Icon name="refresh" size={16} /> {t.refreshDone}</button>
            <button onClick={() => { setSheet(null); onToggleTheme(); }}>
              <Icon name={themeMode === 'dark' ? 'sun' : 'moon'} size={16} /> {t.appearance}: {themeMode === 'dark' ? t.dark : themeMode === 'light' ? t.light : t.auto}
            </button>
            <button onClick={() => { setSheet(null); onToggleLang(); }}><Icon name="globe" size={16} /> {t.language}: {lang === 'ar' ? 'العربية' : 'English'}</button>
          </div>
        </BottomSheet>
      )}

      {sheet === 'overflow' && (
        <BottomSheet title={repo.name} onClose={() => setSheet(null)}>
          <div className="menu-list">
            <button onClick={() => openExternal(gh(''))}><Icon name="external" size={16} /> {t.openOnGithub}</button>
            <button onClick={() => { navigator.clipboard?.writeText(gh('')); setSheet(null); toast(t.repoUrlCopied); }}><Icon name="link" size={16} /> {t.copyRepoUrl}</button>
            <button disabled={downloadingZip} onClick={async () => {
              // In-app download (same as the Code sheet): fetch the
              // codeload ZIP as a blob and download it with an anchor —
              // never open the system browser for it.
              setDownloadingZip(true);
              try {
                await downloadRepoZip({ mode, token, repo, branch: repo.default_branch || 'main', demoTree });
                setSheet(null);
                toast(t.zipDownloaded);
              } catch (e) {
                toast(String(e.message || e));
              } finally {
                setDownloadingZip(false);
              }
            }}><Icon name="download" size={16} /> {downloadingZip ? t.downloadingZip : t.downloadZip}</button>
            <button onClick={() => { navigator.clipboard?.writeText(repo.name); setSheet(null); toast(t.repoNameCopied); }}><Icon name="copy" size={16} /> {t.copyRepoName}</button>
          </div>
        </BottomSheet>
      )}

      {sheet === 'repos' && (
        <BottomSheet title={t.myRepositories} onClose={() => setSheet(null)}>
          <div className="pick-list">
            {(repos || []).map((r) => (
              <button key={r.full_name} className="pick-item" onClick={() => { setSheet(null); if (r.full_name !== repo.full_name) onOpenRepo(r); }}>
                <Icon name="repo" size={15} /> {r.name}
                <small> · {r.private ? t.private : t.public}</small>
                {r.full_name === repo.full_name ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
            {(!repos || repos.length === 0) && <p className="sheet-text">—</p>}
          </div>
        </BottomSheet>
      )}

      {sheet === 'more' && (
        <BottomSheet title={t.more} onClose={() => setSheet(null)}>
          <div className="menu-list">
            <button onClick={() => openExternal(gh('/actions'))}><Icon name="activity" size={16} /> {t.actions}</button>
            <button onClick={() => openExternal(gh('/projects'))}><Icon name="grid" size={16} /> {t.projects}</button>
            <button onClick={() => openExternal(gh('/wiki'))}><Icon name="fileText" size={16} /> {t.wiki}</button>
            <button onClick={() => openExternal(gh('/security'))}><Icon name="lock" size={16} /> {t.security}</button>
            <button onClick={() => openExternal(gh('/graphs/traffic'))}><Icon name="activity" size={16} /> {t.insights}</button>
            <button onClick={() => { setSheet(null); onSettings && onSettings(); }}><Icon name="settings" size={16} /> {t.repoSettings}</button>
          </div>
        </BottomSheet>
      )}

      {sheet === 'profile' && (
        <BottomSheet title={user.name || user.login} onClose={() => setSheet(null)}>
          <div className="gh-profile-head">
            <img className="gh-profile-avatar" src={user.avatar_url} alt="" />
            <div>
              <b>{user.name || user.login}</b>
              <small>@{user.login}</small>
            </div>
          </div>
          <div className="menu-list">
            <button onClick={() => setSheet('createNew')}><Icon name="plus" size={16} /> {t.createNew}</button>
            <button onClick={() => { setSheet(null); toast(t.statusOnGithub); window.open('https://github.com', '_blank'); }}><Icon name="user" size={16} /> {t.setStatus}</button>
            <button onClick={() => { setSheet(null); onNewRepo && onNewRepo(); }}><Icon name="repo" size={16} /> {t.createNewRepository}</button>
            <button onClick={() => openExternal(`https://github.com/${user.login}`)}><Icon name="user" size={16} /> {t.profile}</button>
            <button onClick={() => { setSheet(null); onHome(); }}><Icon name="repo" size={16} /> {t.myRepositories}</button>
            <button onClick={() => openExternal(`https://github.com/${user.login}?tab=stars`)}><Icon name="star" size={16} /> {t.stars}</button>
            <button onClick={() => openExternal(`https://gist.github.com/${user.login}`)}><Icon name="fileText" size={16} /> {t.gists}</button>
            <button onClick={() => openExternal('https://github.com/settings/organizations')}><Icon name="people" size={16} /> {t.organizations}</button>
            <button onClick={() => openExternal('https://github.com/sponsors')}><Icon name="star" size={16} /> {t.sponsors}</button>
            <button onClick={() => { setSheet(null); onAccount(); }}><Icon name="settings" size={16} /> {t.settings}</button>
            <button onClick={() => setSheet('appearance')}><Icon name="sun" size={16} /> {t.appearanceSettings}</button>
            <button onClick={() => openExternal('https://github.com/settings/accessibility')}><Icon name="eye" size={16} /> {t.accessibility}</button>
            <button className="danger-text" onClick={() => { setSheet(null); onSignOut && onSignOut(); }}><Icon name="x" size={16} /> {t.signOut}</button>
          </div>
        </BottomSheet>
      )}

      {sheet === 'createNew' && (
        <BottomSheet title={t.createNew} onClose={() => setSheet(null)}>
          <div className="menu-list">
            <button onClick={() => { setSheet(null); onNewRepo && onNewRepo(); }}><Icon name="repo" size={16} /> {t.newRepository}</button>
            <button onClick={() => openExternal('https://gist.github.com')}><Icon name="fileText" size={16} /> {t.newGist}</button>
            <button onClick={() => openExternal('https://github.com/organizations/new')}><Icon name="people" size={16} /> {t.newOrganization}</button>
            <button onClick={() => openExternal('https://github.com/new/project')}><Icon name="grid" size={16} /> {t.newProject}</button>
          </div>
        </BottomSheet>
      )}

      {sheet === 'appearance' && prefs && (
        <BottomSheet title={t.appearanceSettings} onClose={() => setSheet(null)}>
          <div className="info-card">
            <div className="info-row">
              <span>{t.theme}</span>
              <div className="seg">
                <button className={prefs.themeMode === 'auto' ? 'seg-active' : ''} onClick={() => setThemeMode('auto')}>{t.syncWithSystem}</button>
                <button className={prefs.themeMode !== 'auto' ? 'seg-active' : ''} onClick={() => setThemeMode(prefs.themeMode === 'dark' ? 'dark' : 'light')}>{t.singleTheme}</button>
              </div>
            </div>
            <div className="info-row">
              <span>{t.lightTheme}</span>
              <div className="seg">
                <button className={prefs.themeMode === 'light' ? 'seg-active' : ''} onClick={() => setThemeMode('light')}>{t.light}</button>
              </div>
            </div>
            <div className="info-row">
              <span>{t.darkTheme}</span>
              <div className="seg">
                <button className={prefs.themeMode === 'dark' ? 'seg-active' : ''} onClick={() => setThemeMode('dark')}>{t.dark}</button>
              </div>
            </div>
            <div className="info-row">
              <span>{t.tabSize}</span>
              <div className="seg">
                {[2, 4, 8].map((n) => (
                  <button key={n} className={prefs.tabSize === n ? 'seg-active' : ''} onClick={() => setTabSize(n)}>{n}</button>
                ))}
              </div>
            </div>
            <div className="info-row">
              <span>{t.mdMonoFont}</span>
              <button className={`switch ${prefs.mdMono ? 'is-on' : ''}`} onClick={() => setMdMono(!prefs.mdMono)} aria-label={t.mdMonoFont}>
                <span className="switch-knob" />
              </button>
            </div>
          </div>
        </BottomSheet>
      )}
    </>
  );
}
