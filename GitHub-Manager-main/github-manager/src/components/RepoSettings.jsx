// Repository Settings — the real in-app settings screen (A-to-Z part 2).
// General (rename, description, template checkbox, default branch,
// social preview), Features toggles, Pull Requests toggles, Danger Zone
// (visibility, transfer, archive, delete — each confirmed, real API
// calls). Every PATCH toggle is verified by re-reading the repo: if
// GitHub did not apply the change, the toggle reverts and says so —
// toggles never lie. Deep GitHub-only sections (Actions, Webhooks,
// Copilot, Environments, Codespaces, Pages, Advanced Security, Deploy
// keys, Secrets, GitHub Apps) are listed and open the real github.com
// settings page for that section. Collaborators needs sudo re-auth on
// GitHub, so it opens the GitHub collaborators page. Sponsorships and
// "Preserve this repository" (Archive Program) are web-only settings on
// GitHub itself — their rows open the real pages and say so.
import { useEffect, useState } from 'react';
import { STR } from '../i18n';
import {
  deleteRepo, getRepo, listBranches, patchRepo, patchVisibility, transferRepo,
} from '../github';
import { BottomSheet, ConfirmSheet } from './Sheets';
import GitHubChrome from './GitHubChrome';
import { Icon } from '../icons';

const DEEP_SECTIONS = [
  { key: 'collaborators', icon: 'people', url: (f) => `https://github.com/${f}/settings/access`, hint: 'collaboratorsHint' },
  { key: 'actionsSection', icon: 'activity', url: (f) => `https://github.com/${f}/settings/actions` },
  { key: 'webhooks', icon: 'link', url: (f) => `https://github.com/${f}/settings/hooks` },
  { key: 'copilot', icon: 'copilot', url: (f) => `https://github.com/${f}/settings/copilot` },
  { key: 'environments', icon: 'globe', url: (f) => `https://github.com/${f}/settings/environments` },
  { key: 'codespaces', icon: 'code', url: (f) => `https://github.com/${f}/settings/codespaces` },
  { key: 'pages', icon: 'fileText', url: (f) => `https://github.com/${f}/settings/pages` },
  { key: 'advancedSecurity', icon: 'lock', url: (f) => `https://github.com/${f}/settings/security_analysis` },
  { key: 'deployKeys', icon: 'key', url: (f) => `https://github.com/${f}/settings/keys` },
  { key: 'secretsVars', icon: 'lock', url: (f) => `https://github.com/${f}/settings/secrets/actions` },
  { key: 'githubApps', icon: 'package', url: (f) => `https://github.com/${f}/settings/installations` },
];

function SwitchRow({ label, hint, on, onToggle, disabled }) {
  return (
    <div className="gh-set-row">
      <div className="gh-set-label">
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </div>
      <button
        className={`switch ${on ? 'is-on' : ''}`}
        onClick={onToggle}
        disabled={disabled}
        aria-label={label}
        aria-checked={on}
        role="switch"
      >
        <span className="switch-knob" />
      </button>
    </div>
  );
}

export default function RepoSettings({
  repo, user, lang, mode, token, repos, onOpenRepo, chrome,
  onBack, onRepoChanged, onRepoDeleted, toast,
}) {
  const t = STR[lang];
  const [name, setName] = useState(repo.name);
  const [description, setDescription] = useState(repo.description || '');
  const [branches, setBranches] = useState([repo.default_branch || 'main']);
  const [defaultBranch, setDefaultBranch] = useState(repo.default_branch || 'main');
  // Feature + PR toggles, initialised from the repo object GitHub returned.
  const [flags, setFlags] = useState({
    is_template: !!repo.is_template,
    has_wiki: repo.has_wiki !== false,
    has_issues: repo.has_issues !== false,
    has_projects: repo.has_projects !== false,
    has_discussions: !!repo.has_discussions,
    allow_merge_commit: repo.allow_merge_commit !== false,
    allow_squash_merge: repo.allow_squash_merge !== false,
    allow_rebase_merge: repo.allow_rebase_merge !== false,
    allow_update_branch: !!repo.allow_update_branch,
    allow_auto_merge: !!repo.allow_auto_merge,
    delete_branch_on_merge: !!repo.delete_branch_on_merge,
  });
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState(null); // visibility | transfer | archive | delete | null
  const [transferTo, setTransferTo] = useState('');
  const [deleteName, setDeleteName] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    if (mode === 'demo') return undefined;
    listBranches(token, repo.full_name).then((list) => {
      if (!cancelled && Array.isArray(list) && list.length) setBranches(list.map((b) => b.name));
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.full_name, mode]);

  // PATCH one boolean field, then re-read the repo to confirm GitHub
  // actually applied it. If the field did not change, revert the toggle
  // and say so — the toggle never shows a state GitHub disagrees with.
  const toggleFlag = async (field) => {
    const next = !flags[field];
    setFlags((f) => ({ ...f, [field]: next }));
    if (mode !== 'real') return;
    try {
      await patchRepo(token, repo.full_name, { [field]: next });
      const fresh = await getRepo(token, repo.full_name);
      if (fresh[field] !== next) {
        setFlags((f) => ({ ...f, [field]: fresh[field] ?? !next }));
        toast(t.settingNotApplied);
        return;
      }
      onRepoChanged(fresh);
      toast(t.settingsSaved);
    } catch (e) {
      setFlags((f) => ({ ...f, [field]: !next }));
      toast(String(e.message || e));
    }
  };

  const saveName = async () => {
    const next = name.trim();
    if (!next || next === repo.name || !/^[A-Za-z0-9._-]+$/.test(next)) return;
    setBusy(true);
    try {
      if (mode === 'real') {
        const fresh = await patchRepo(token, repo.full_name, { name: next });
        onRepoChanged(fresh);
      } else {
        onRepoChanged({ ...repo, name: next, full_name: `${repo.owner?.login || user.login}/${next}` });
      }
      toast(t.renameSaved);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const saveDescription = async () => {
    setBusy(true);
    try {
      if (mode === 'real') {
        const fresh = await patchRepo(token, repo.full_name, { description });
        onRepoChanged(fresh);
      } else {
        onRepoChanged({ ...repo, description });
      }
      toast(t.settingsSaved);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const changeDefaultBranch = async (next) => {
    setDefaultBranch(next);
    if (next === repo.default_branch) return;
    setBusy(true);
    try {
      if (mode === 'real') {
        const fresh = await patchRepo(token, repo.full_name, { default_branch: next });
        onRepoChanged(fresh);
      } else {
        onRepoChanged({ ...repo, default_branch: next });
      }
      toast(t.defaultBranchChanged);
    } catch (e) {
      setDefaultBranch(repo.default_branch || 'main');
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const changeVisibility = async () => {
    const makePrivate = !repo.private;
    setBusy(true);
    try {
      if (mode === 'real') {
        await patchVisibility(token, repo.full_name, makePrivate);
        const fresh = await getRepo(token, repo.full_name);
        if (fresh.private !== makePrivate) { toast(t.visibilityNotConfirmed); return; }
        onRepoChanged(fresh);
      } else {
        onRepoChanged({ ...repo, private: makePrivate });
      }
      setSheet(null);
      toast(t.visibilityChanged);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const doTransfer = async () => {
    const owner = transferTo.trim();
    if (!owner) return;
    setBusy(true);
    try {
      if (mode === 'real') await transferRepo(token, repo.full_name, owner);
      setSheet(null);
      toast(t.repoTransferred);
      onRepoDeleted(repo);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const doArchive = async () => {
    const next = !repo.archived;
    setBusy(true);
    try {
      if (mode === 'real') {
        const fresh = await patchRepo(token, repo.full_name, { archived: next });
        onRepoChanged(fresh);
      } else {
        onRepoChanged({ ...repo, archived: next });
      }
      setSheet(null);
      toast(next ? t.repoArchived : t.repoUnarchived);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (deleteName.trim() !== repo.full_name) { setError(t.typeRepoName); return; }
    setBusy(true);
    try {
      if (mode === 'real') await deleteRepo(token, repo.full_name);
      setSheet(null);
      toast(t.repoDeleted);
      onRepoDeleted(repo);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const openWebOnly = (url, hintKey) => {
    if (hintKey) toast(t[hintKey]);
    window.open(url, '_blank');
  };

  return (
    <section className="gh-wrap">
      <GitHubChrome
        repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token}
        themeMode={chrome.themeMode} activeTab="code"
        onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={chrome.onNotifications}
        onRefresh={chrome.onRefresh} onCodeTab={onBack} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
        onOpenRepo={onOpenRepo} onSearch={chrome.onFinder} onIssues={chrome.onIssues}
        onPulls={chrome.onPulls} onSettings={() => {}} onNewRepo={chrome.onNewRepo}
        onSignOut={chrome.onSignOut} prefs={chrome.prefs} setThemeMode={chrome.setThemeMode}
        setLang={chrome.setLang} setAccent={chrome.setAccent} setTabSize={chrome.setTabSize}
        setMdMono={chrome.setMdMono} toast={toast}
      />

      <div className="gh-set-head">
        <button className="gh-back-btn" onClick={onBack}>
          <Icon name="chevronLeft" size={18} /> {t.code}
        </button>
        <h2 className="gh-issues-title">{t.settingsTitle}</h2>
      </div>

      <h3 className="gh-set-section">{t.general}</h3>
      <div className="gh-set-card">
        <label className="field">
          <span>{t.repoName}</span>
          <div className="gh-inline-row">
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} dir="ltr" />
            <button className="btn btn-primary" onClick={saveName} disabled={busy || name.trim() === repo.name}>{t.rename}</button>
          </div>
        </label>
        <label className="field">
          <span>{t.description}</span>
          <textarea className="input" value={description} onChange={(e) => setDescription(e.target.value.slice(0, 350))} rows={2} />
          <div className="gh-inline-row">
            <small>{description.length} / 350</small>
            <span className="gh-commit-spacer" />
            <button className="btn btn-ghost" onClick={saveDescription} disabled={busy}>{t.saveDetails}</button>
          </div>
        </label>
        <SwitchRow label={t.templateRepo} hint={t.templateRepoHint} on={flags.is_template} onToggle={() => toggleFlag('is_template')} />
        <label className="field">
          <span>{t.defaultBranch}</span>
          <select value={defaultBranch} onChange={(e) => changeDefaultBranch(e.target.value)} disabled={busy}>
            {branches.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
          <small>{t.switchBranch}</small>
        </label>
        <div className="gh-set-row">
          <div className="gh-set-label">
            <b>{t.socialPreview}</b>
            <small>{t.socialPreviewHint}</small>
          </div>
          <button className="btn btn-ghost" onClick={() => openWebOnly(`https://github.com/${repo.full_name}/settings`, 'settingNeedsGithub')}>{t.addImage}</button>
        </div>
      </div>

      <h3 className="gh-set-section">{t.features}</h3>
      <div className="gh-set-card">
        <SwitchRow label={t.wikis} on={flags.has_wiki} onToggle={() => toggleFlag('has_wiki')} />
        <SwitchRow label={t.issues} on={flags.has_issues} onToggle={() => toggleFlag('has_issues')} />
        <div className="gh-set-row">
          <div className="gh-set-label"><b>{t.sponsorships}</b><small>{t.settingNeedsGithub}</small></div>
          <button className="btn btn-ghost" onClick={() => openWebOnly('https://github.com/sponsors', 'settingNeedsGithub')}>{t.openOnGithub}</button>
        </div>
        <SwitchRow label={t.projects} on={flags.has_projects} onToggle={() => toggleFlag('has_projects')} />
        <div className="gh-set-row">
          <div className="gh-set-label"><b>{t.preserveRepo}</b><small>{t.preserveRepoHint}</small></div>
          <button className="btn btn-ghost" onClick={() => openWebOnly(`https://github.com/${repo.full_name}/settings`, 'preserveRepoHint')}>{t.openOnGithub}</button>
        </div>
        <SwitchRow label={t.discussions} on={flags.has_discussions} onToggle={() => toggleFlag('has_discussions')} />
      </div>

      <h3 className="gh-set-section">{t.pullRequestsSection}</h3>
      <div className="gh-set-card">
        <SwitchRow label={t.allowMergeCommits} on={flags.allow_merge_commit} onToggle={() => toggleFlag('allow_merge_commit')} />
        <SwitchRow label={t.allowSquashMerge} on={flags.allow_squash_merge} onToggle={() => toggleFlag('allow_squash_merge')} />
        <SwitchRow label={t.allowRebaseMerge} on={flags.allow_rebase_merge} onToggle={() => toggleFlag('allow_rebase_merge')} />
        <SwitchRow label={t.suggestUpdatingBranches} on={flags.allow_update_branch} onToggle={() => toggleFlag('allow_update_branch')} />
        <SwitchRow label={t.autoMerge} on={flags.allow_auto_merge} onToggle={() => toggleFlag('allow_auto_merge')} />
        <SwitchRow label={t.updateBranch} on={flags.allow_update_branch} onToggle={() => toggleFlag('allow_update_branch')} />
        <SwitchRow label={t.deleteHeadBranch} on={flags.delete_branch_on_merge} onToggle={() => toggleFlag('delete_branch_on_merge')} />
      </div>

      <h3 className="gh-set-section danger">{t.dangerZone}</h3>
      <div className="gh-set-card danger">
        <div className="gh-set-row">
          <div className="gh-set-label"><b>{t.changeVisibility}</b><small>{repo.private ? t.private : t.public}</small></div>
          <button className="btn btn-ghost" onClick={() => setSheet('visibility')}>{t.changeVisibility}</button>
        </div>
        <div className="gh-set-row">
          <div className="gh-set-label"><b>{t.transferOwnership}</b></div>
          <button className="btn btn-ghost" onClick={() => setSheet('transfer')}>{t.transferOwnership}</button>
        </div>
        <div className="gh-set-row">
          <div className="gh-set-label"><b>{t.archiveRepo}</b><small>{t.archiveWarn}</small></div>
          <button className="btn btn-ghost" onClick={() => setSheet('archive')}>{repo.archived ? t.repoUnarchived : t.archiveRepo}</button>
        </div>
        <div className="gh-set-row">
          <div className="gh-set-label"><b>{t.deleteRepo}</b><small>{t.deleteRepoWarn}</small></div>
          <button className="btn btn-danger" onClick={() => setSheet('delete')}>{t.deleteRepo}</button>
        </div>
      </div>

      <h3 className="gh-set-section">{t.moreSettings}</h3>
      <div className="gh-set-card">
        {DEEP_SECTIONS.map((s) => (
          <button
            key={s.key}
            className="gh-set-link"
            onClick={() => openWebOnly(s.url(repo.full_name), s.hint)}
          >
            <Icon name={s.icon} size={16} /> {t[s.key]}
            <span className="gh-commit-spacer" />
            <Icon name="external" size={14} />
          </button>
        ))}
      </div>

      {sheet === 'visibility' && (
        <ConfirmSheet
          title={repo.private ? t.makePublicTitle : t.makePrivateTitle}
          warning={repo.private ? t.makePublicWarn : t.makePrivateWarn}
          confirmLabel={busy ? '…' : t.changeVisibility}
          onConfirm={changeVisibility}
          onClose={() => { if (!busy) setSheet(null); }}
        />
      )}
      {sheet === 'transfer' && (
        <BottomSheet title={t.transferOwnership} onClose={() => { if (!busy) setSheet(null); }}>
          <label className="field">
            <span>{t.newOwner}</span>
            <input className="input" value={transferTo} onChange={(e) => setTransferTo(e.target.value)} placeholder="username" dir="ltr" />
          </label>
          <p className="sheet-text">{t.transferTo} {repo.full_name}</p>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setSheet(null)}>{t.cancel}</button>
            <button className="btn btn-danger" onClick={doTransfer} disabled={busy || !transferTo.trim()}>{busy ? '…' : t.confirmTransfer}</button>
          </div>
        </BottomSheet>
      )}
      {sheet === 'archive' && (
        <ConfirmSheet
          title={repo.archived ? t.repoUnarchived : t.archiveRepo}
          warning={t.archiveWarn}
          confirmLabel={busy ? '…' : t.confirmArchive}
          onConfirm={doArchive}
          onClose={() => { if (!busy) setSheet(null); }}
        />
      )}
      {sheet === 'delete' && (
        <BottomSheet title={t.deleteRepo} onClose={() => { if (!busy) setSheet(null); }}>
          <p className="sheet-text">{t.deleteRepoWarn}</p>
          <label className="field">
            <span>{t.typeRepoName}</span>
            <input className="input" value={deleteName} onChange={(e) => setDeleteName(e.target.value)} placeholder={repo.full_name} dir="ltr" />
          </label>
          {error && <p className="gh-error">{error}</p>}
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setSheet(null)}>{t.cancel}</button>
            <button className="btn btn-danger" onClick={doDelete} disabled={busy || deleteName.trim() !== repo.full_name}>{busy ? '…' : t.deleteRepo}</button>
          </div>
        </BottomSheet>
      )}
    </section>
  );
}
