import { useEffect, useState } from 'react';
import { STR, GITIGNORE_TEMPLATES, LICENSES, GITIGNORE_BODIES, LICENSE_BODIES } from '../i18n';
import { createRepo, ghFetch, listOrgs, listTemplates, putFile } from '../github';
import { PickerSheet } from './Sheets';

// GitHub-exact create-repository form.
// Fidelity note (closed deliberately): the approved preview's .gitignore /
// license / hash pickers were UI-only — its POST sent only
// {name, description, private, auto_init}. This real build honours the
// choices with follow-up contents PUTs after the repo is created:
// .gitignore and LICENSE files are added when chosen. The hash algorithm
// is a display-only Preview feature on GitHub itself, so it stays a
// selection (SHA-1 default, SHA-256 with a Preview badge).
const SUGGESTED_NAMES = [
  'velvet-compass', 'quiet-harbor', 'lunar-notebook', 'amber-ledger',
  'silver-meadow', 'crimson-atlas', 'gentle-spark', 'iron-willow',
  'golden-orchard', 'misty-bridge', 'rapid-fox', 'silent-ember',
];

export default function CreateRepo({ user, lang, mode, token, onCreated, onCancel, toast }) {
  const t = STR[lang];
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isPrivate, setIsPrivate] = useState(false);
  const [addReadme, setAddReadme] = useState(false);
  const [gitignore, setGitignore] = useState(null);
  const [license, setLicense] = useState(null);
  const [hash, setHash] = useState('SHA-1');
  const [picker, setPicker] = useState(null); // 'gitignore' | 'license'
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Owner: the user, or one of their organisations (real API).
  const [owner, setOwner] = useState(user.login);
  const [owners, setOwners] = useState([user.login]);
  // Repository template: repos the user owns that are templates.
  const [template, setTemplate] = useState('');
  const [templates, setTemplates] = useState([]);

  useEffect(() => {
    if (mode !== 'real') return undefined;
    let cancelled = false;
    listOrgs(token).then((orgs) => {
      if (!cancelled && Array.isArray(orgs)) {
        setOwners([user.login, ...orgs.map((o) => o.login)]);
      }
    }).catch(() => {});
    listTemplates(token).then((tpls) => {
      if (!cancelled) setTemplates(Array.isArray(tpls) ? tpls : []);
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const suggestName = () => {
    const pick = SUGGESTED_NAMES[Math.floor(Math.random() * SUGGESTED_NAMES.length)];
    setName(pick);
  };

  const validName = /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..';

  const submit = async () => {
    if (!validName) { setError(t.invalidRepoName); return; }
    setError('');
    setBusy(true);
    try {
      if (mode === 'demo') {
        const repo = {
          id: Date.now(),
          name,
          full_name: `${owner}/${name}`,
          owner: { login: owner, avatar_url: user.avatar_url },
          description,
          language: null,
          size: 0,
          stargazers_count: 0,
          forks_count: 0,
          watchers_count: 0,
          private: isPrivate,
          default_branch: 'main',
          updated_at: new Date().toISOString(),
          html_url: `https://github.com/${owner}/${name}`,
          topics: [],
          _isNew: true,
        };
        onCreated(repo, { gitignore, license, addReadme });
        return;
      }
      // From a template: GitHub generates the repo from the template
      // (POST /repos/{template}/generate). Into an organisation: POST
      // /orgs/{org}/repos. Otherwise the usual POST /user/repos.
      let repo;
      if (template) {
        const [tOwner, tRepo] = template.split('/');
        repo = await ghFetch(token, `/repos/${tOwner}/${tRepo}/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ owner, name, description, private: isPrivate, include_all_branches: false }),
        });
      } else if (owner !== user.login) {
        repo = await ghFetch(token, `/orgs/${owner}/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, description, private: isPrivate, auto_init: addReadme }),
        });
      } else {
        repo = await createRepo(token, { name, description, isPrivate, autoInit: addReadme });
      }
      // Honour the pickers with follow-up file creation (see note above).
      const year = new Date().getFullYear();
      if (gitignore) {
        const body = (GITIGNORE_BODIES[gitignore] || GITIGNORE_BODIES.default);
        await putFile(token, repo.full_name, '.gitignore', { message: 'Add .gitignore', content: body, branch: repo.default_branch || 'main' }).catch(() => {});
      }
      if (license) {
        const tpl = LICENSE_BODIES[license] || LICENSE_BODIES.default;
        const body = tpl.replaceAll('{year}', String(year)).replaceAll('{owner}', user.login).replaceAll('{license}', license);
        await putFile(token, repo.full_name, 'LICENSE', { message: 'Add license', content: body, branch: repo.default_branch || 'main' }).catch(() => {});
      }
      onCreated(repo, { gitignore, license, addReadme });
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="gh-form">
      <h2>{t.createRepoTitle}</h2>
      <p className="muted">{t.createRepoSub}</p>

      <h3>{t.stepGeneral}</h3>
      <label className="field">
        <span>{t.owner}</span>
        <select value={owner} onChange={(e) => setOwner(e.target.value)}>
          {owners.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      </label>
      <label className="field">
        <span>{t.repoName}</span>
        <div className="gh-inline-row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="my-repo" dir="ltr" />
          <button className="btn btn-ghost" onClick={suggestName} type="button">{t.suggestedName}</button>
        </div>
      </label>
      <label className="field">
        <span>{t.repoTemplate}</span>
        <select value={template} onChange={(e) => setTemplate(e.target.value)}>
          <option value="">{t.noTemplate}</option>
          {templates.map((r) => <option key={r.full_name} value={r.full_name}>{r.full_name}</option>)}
        </select>
      </label>
      <label className="field">
        <span>{t.description}</span>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value.slice(0, 350))}
          maxLength={350}
          rows={3}
        />
        <small>{description.length} / 350 {t.chars}</small>
      </label>
      <label className="field">
        <span>{t.visibility}</span>
        <select value={isPrivate ? 'private' : 'public'} onChange={(e) => setIsPrivate(e.target.value === 'private')}>
          <option value="public">{t.public}</option>
          <option value="private">{t.private}</option>
        </select>
      </label>
      <p className="visibility-desc">{isPrivate ? t.privateDesc : t.publicDesc}</p>

      <h3>{t.stepConfig}</h3>
      <div className="switch-row">
        <span>{t.addReadme}</span>
        <button className={`switch ${addReadme ? 'is-on' : ''}`} onClick={() => setAddReadme(!addReadme)} aria-label="README">
          <span className="switch-knob" />
        </button>
        <b>{addReadme ? t.on : t.off}</b>
      </div>
      <div className="picker-row">
        <button className="btn btn-ghost" onClick={() => setPicker('gitignore')}>
          {t.addGitignore}: {gitignore || t.noGitignore}
        </button>
        <button className="btn btn-ghost" onClick={() => setPicker('license')}>
          {t.addLicense}: {license || t.noLicense}
        </button>
      </div>
      <div className="hash-row">
        <span>{t.hashAlgorithm}</span>
        <button className={`hash-btn ${hash === 'SHA-1' ? 'is-on' : ''}`} onClick={() => setHash('SHA-1')}>SHA-1</button>
        <button className={`hash-btn ${hash === 'SHA-256' ? 'is-on' : ''}`} onClick={() => setHash('SHA-256')}>
          SHA-256 <span className="preview-badge">Preview</span>
        </button>
      </div>

      {error && <p className="gh-error">{error}</p>}
      <div className="sheet-actions">
        <button className="btn btn-ghost" onClick={onCancel}>{t.cancel}</button>
        <button className="btn btn-create-repo" onClick={submit} disabled={busy || !validName}>
          {busy ? '…' : t.createRepoBtn}
        </button>
      </div>

      {picker === 'gitignore' && (
        <PickerSheet
          title={t.addGitignore}
          items={[t.noGitignore, ...GITIGNORE_TEMPLATES]}
          searchPlaceholder={t.searchTemplates}
          onPick={(v) => { setGitignore(v === t.noGitignore ? null : v); setPicker(null); }}
          onClose={() => setPicker(null)}
        />
      )}
      {picker === 'license' && (
        <PickerSheet
          title={t.addLicense}
          items={[t.noLicense, ...LICENSES]}
          searchPlaceholder={t.searchLicenses}
          onPick={(v) => { setLicense(v === t.noLicense ? null : v); setPicker(null); }}
          onClose={() => setPicker(null)}
        />
      )}
    </section>
  );
}
