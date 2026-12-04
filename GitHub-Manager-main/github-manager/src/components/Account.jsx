import { STR } from '../i18n';
import { Icon } from '../icons';

const ACCENTS = [
  { id: 'blue', color: '#0a84ff' },
  { id: 'green', color: '#30d158' },
  { id: 'orange', color: '#ff9f0a' },
  { id: 'pink', color: '#ff375f' },
  { id: 'purple', color: '#bf5af2' },
];

export default function Account({
  user, lang, setLang, themeMode, setThemeMode, accent, setAccent,
  tabSize, setTabSize, mdMono, setMdMono,
  mode, uploadCount, repoCount, reposLoaded, onSignOut, tokenHint,
}) {
  const t = STR[lang];
  return (
    <section className="account-screen">
      <div className="account-hero">
        <img className="account-avatar" src={user.avatar_url} alt="" />
        <div>
          <h2>{user.name || user.login}</h2>
          <p>@{user.login}</p>
          {mode === 'demo' && <span className="preview-tag">{t.previewTag}</span>}
        </div>
      </div>

      <div className="info-card">
        <div className="info-row">
          <span className="info-blob b-blue"><Icon name="globe" size={20} /></span>
          <span>{t.connectionMode}</span>
          <b>{mode === 'demo' ? t.livePreview : t.connectedReal}</b>
        </div>
        {tokenHint && (
          <div className="info-row">
            <span className="info-blob b-purple"><Icon name="lock" size={20} /></span>
            <span>{t.tokenInUse}</span>
            <b><code>{tokenHint}</code></b>
          </div>
        )}
        <div className="info-row">
          <span className="info-blob b-green"><Icon name="repo" size={20} /></span>
          <span>{t.repos}</span>
          {/* Total repos from the loaded repo list (GET /user/repos,
              public + private). public_repos is 0 for private-only
              accounts, so it must never be shown as the count. */}
          <b>{reposLoaded ? repoCount : '—'}</b>
        </div>
        <div className="info-row">
          <span className="info-blob b-orange"><Icon name="upload" size={20} /></span>
          <span>{t.uploadsThisSession}</span>
          <b>{uploadCount}</b>
        </div>
      </div>

      <div className="info-card">
        <div className="info-row">
          <span className="info-blob b-purple"><Icon name="fileText" size={20} /></span>
          <span>{t.language}</span>
          <div className="seg">
            <button className={lang === 'ar' ? 'seg-active' : ''} onClick={() => setLang('ar')}>العربية</button>
            <button className={lang === 'en' ? 'seg-active' : ''} onClick={() => setLang('en')}>English</button>
          </div>
        </div>
        <div className="info-row">
          <span className="info-blob b-pink"><Icon name="sun" size={20} /></span>
          <span>{t.theme}</span>
          <div className="seg">
            {['auto', 'light', 'dark'].map((m) => (
              <button key={m} className={themeMode === m ? 'seg-active' : ''} onClick={() => setThemeMode(m)}>
                {t[m]}
              </button>
            ))}
          </div>
        </div>
        <div className="info-row">
          <span className="info-blob b-blue"><Icon name="sun" size={20} /></span>
          <span>{t.accentColour}</span>
          <div className="accent-dots">
            {ACCENTS.map((a) => (
              <button
                key={a.id}
                className={`accent-dot ${accent === a.id ? 'is-selected' : ''}`}
                style={{ background: a.color }}
                aria-label={a.id}
                onClick={() => setAccent(a.id)}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="info-card">
        <div className="info-row">
          <span className="info-blob b-green"><Icon name="code" size={20} /></span>
          <span>{t.tabSize}</span>
          <div className="seg">
            {[2, 4, 8].map((n) => (
              <button key={n} className={tabSize === n ? 'seg-active' : ''} onClick={() => setTabSize(n)}>{n}</button>
            ))}
          </div>
        </div>
        <div className="info-row">
          <span className="info-blob b-orange"><Icon name="fileText" size={20} /></span>
          <span>{t.mdMonoFont}</span>
          <button className={`switch ${mdMono ? 'is-on' : ''}`} onClick={() => setMdMono(!mdMono)} aria-label={t.mdMonoFont}>
            <span className="switch-knob" />
          </button>
        </div>
      </div>

      <button className="btn btn-danger-block" onClick={onSignOut}>{t.signOut}</button>
      <p className="muted center">{t.signOutHint}</p>
    </section>
  );
}
