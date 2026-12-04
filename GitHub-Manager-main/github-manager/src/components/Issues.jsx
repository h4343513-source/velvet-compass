// Issues and Pull Requests — real in-app screens (A-to-Z part 2).
// GitHub mobile-web issues/pulls tab: search box prefilled with
// "is:issue state:open" / "is:pr state:open", Open/Active/Closed counts
// (Open/Closed for PRs), empty state "No results matched your search.",
// green New issue / New pull request buttons (real API creation),
// density Comfortable/Compact, and the real filters (Author, Labels,
// Projects — plus Milestones, Reviews, Assignee and Sort Newest for PRs).
// Rows open an in-app detail sheet (body, comments, close/reopen, merge
// for PRs, View on GitHub). Demo mode uses the sample issues/PRs.
import { useEffect, useMemo, useState } from 'react';
import { STR } from '../i18n';
import {
  createIssue, createPull, listBranches, listIssueComments, listLabels,
  listMilestones, listProjects, listPullReviews, listRepoIssues,
  listRepoPulls, mergePull, postIssueComment, relTime, searchCount,
  updateIssue, updatePull,
} from '../github';
import { DEMO_ISSUES, DEMO_LABELS, DEMO_PULLS } from '../demo';
import { BottomSheet } from './Sheets';
import GitHubChrome from './GitHubChrome';
import { Icon } from '../icons';

export default function Issues({
  repo, user, lang, mode, token, kind, repos, onOpenRepo, chrome, onBack, toast,
}) {
  const t = STR[lang];
  const isPR = kind === 'pulls';
  const [items, setItems] = useState([]); // open + closed, kind-filtered
  const [counts, setCounts] = useState({ open: null, closed: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState(isPR ? 'is:pr state:open' : 'is:issue state:open');
  const [tab, setTab] = useState('open'); // issues: open|active|closed — pulls: open|closed
  const [density, setDensity] = useState('comfortable');
  const [sort, setSort] = useState('newest');
  const [fAuthor, setFAuthor] = useState('');
  const [fLabel, setFLabel] = useState('');
  const [fProject, setFProject] = useState('');
  const [fMilestone, setFMilestone] = useState('');
  const [fAssignee, setFAssignee] = useState('');
  const [fReview, setFReview] = useState('');
  const [filterSheet, setFilterSheet] = useState(null); // author|labels|projects|milestones|reviews|assignee|sort|density|null
  const [labels, setLabels] = useState([]);
  const [milestones, setMilestones] = useState([]);
  const [projects, setProjects] = useState([]);
  const [reviewStates, setReviewStates] = useState({}); // pr number -> APPROVED|CHANGES_REQUESTED|PENDING
  const [showNew, setShowNew] = useState(false);
  const [detail, setDetail] = useState(null); // the open issue/PR
  const [tick, setTick] = useState(0);

  // Keep the search box in sync with the state tab (GitHub does this:
  // switching Open/Closed rewrites the "state:…" part of the query).
  useEffect(() => {
    setQuery((q) => q.replace(/state:(open|closed)/, `state:${tab === 'closed' ? 'closed' : 'open'}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError('');
      try {
        if (mode === 'demo') {
          const all = (isPR ? DEMO_PULLS : DEMO_ISSUES).map((x) => ({ ...x }));
          if (!cancelled) {
            setItems(all);
            setCounts({
              open: all.filter((x) => x.state === 'open').length,
              closed: all.filter((x) => x.state !== 'open').length,
            });
            setLabels(DEMO_LABELS);
            setMilestones([]);
            setProjects([]);
          }
          return;
        }
        const [openList, closedList] = await Promise.all([
          (isPR ? listRepoPulls(token, repo.full_name, 'open') : listRepoIssues(token, repo.full_name, 'open')),
          (isPR ? listRepoPulls(token, repo.full_name, 'closed') : listRepoIssues(token, repo.full_name, 'closed')),
        ]);
        const clean = (list) => (Array.isArray(list) ? list : []).filter((x) => (isPR ? !x.pull_request : !x.pull_request));
        // /issues returns PRs too — the issues list must exclude them.
        const openItems = isPR ? clean(openList) : clean(openList);
        const closedItems = isPR ? clean(closedList) : clean(closedList);
        if (cancelled) return;
        setItems([...openItems, ...closedItems]);
        const [openCount, closedCount] = await Promise.all([
          searchCount(token, `repo:${repo.full_name} type:${isPR ? 'pr' : 'issue'} state:open`).catch(() => null),
          searchCount(token, `repo:${repo.full_name} type:${isPR ? 'pr' : 'issue'} state:closed`).catch(() => null),
        ]);
        if (!cancelled) {
          setCounts({
            open: openCount ?? openItems.length,
            closed: closedCount ?? closedItems.length,
          });
        }
        const [lb, ms, pj] = await Promise.all([
          listLabels(token, repo.full_name).catch(() => []),
          isPR ? listMilestones(token, repo.full_name).catch(() => []) : Promise.resolve([]),
          listProjects(token, repo.full_name).catch(() => []),
        ]);
        if (!cancelled) {
          setLabels(Array.isArray(lb) ? lb : []);
          setMilestones(Array.isArray(ms) ? ms : []);
          setProjects(Array.isArray(pj) ? pj : []);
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
  }, [repo.full_name, mode, kind, tick]);

  // Reviews filter: fetch each listed PR's latest review state lazily,
  // only while the filter is active.
  useEffect(() => {
    if (!isPR || !fReview || mode !== 'real') return undefined;
    let cancelled = false;
    const openPrs = items.filter((x) => x.state === 'open').slice(0, 10);
    Promise.all(openPrs.map(async (pr) => {
      try {
        const revs = await listPullReviews(token, repo.full_name, pr.number);
        const last = Array.isArray(revs) && revs.length ? revs[revs.length - 1] : null;
        return [pr.number, last ? last.state : 'PENDING'];
      } catch { return [pr.number, 'PENDING']; }
    })).then((pairs) => {
      if (cancelled) return;
      const map = {};
      pairs.forEach(([n, s]) => { map[n] = s; });
      setReviewStates(map);
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fReview, items.length, mode, kind]);

  const freeText = useMemo(() => {
    const cleaned = query.replace(/is:(issue|pr)\s*/gi, '').replace(/state:(open|closed)\s*/gi, '').trim().toLowerCase();
    return cleaned;
  }, [query]);

  const visible = useMemo(() => {
    let list = items.filter((x) => (tab === 'closed' ? x.state !== 'open' : x.state === 'open'));
    if (tab === 'active') list = list.filter((x) => (x.comments || 0) > 0);
    if (freeText) {
      list = list.filter((x) =>
        x.title.toLowerCase().includes(freeText)
        || (x.body || '').toLowerCase().includes(freeText)
        || (x.user?.login || '').toLowerCase().includes(freeText));
    }
    if (fAuthor) list = list.filter((x) => x.user?.login === fAuthor);
    if (fLabel) list = list.filter((x) => (x.labels || []).some((l) => (l.name || l) === fLabel));
    if (fMilestone) list = list.filter((x) => x.milestone?.title === fMilestone);
    if (fAssignee) list = list.filter((x) => (x.assignees || []).some((a) => a.login === fAssignee));
    if (fReview && isPR) {
      list = list.filter((x) => {
        const s = reviewStates[x.number] || 'PENDING';
        if (fReview === 'approved') return s === 'APPROVED';
        if (fReview === 'changes') return s === 'CHANGES_REQUESTED';
        return s === 'PENDING';
      });
    }
    const byCreated = (a, b) => new Date(b.created_at) - new Date(a.created_at);
    if (sort === 'oldest') list = [...list].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    else if (sort === 'mostCommented') list = [...list].sort((a, b) => (b.comments || 0) - (a.comments || 0));
    else if (tab === 'active') list = [...list].sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
    else list = [...list].sort(byCreated);
    return list;
  }, [items, tab, freeText, fAuthor, fLabel, fMilestone, fAssignee, fReview, reviewStates, sort, isPR]);

  const authors = useMemo(() => [...new Set(items.map((x) => x.user?.login).filter(Boolean))], [items]);
  const assignees = useMemo(() => [...new Set(items.flatMap((x) => (x.assignees || []).map((a) => a.login)))], [items]);
  const activeCount = useMemo(() => items.filter((x) => x.state === 'open' && (x.comments || 0) > 0).length, [items]);

  const reload = () => setTick((x) => x + 1);

  return (
    <section className="gh-wrap">
      <GitHubChrome
        repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token}
        themeMode={chrome.themeMode} activeTab={kind}
        onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={chrome.onNotifications}
        onRefresh={reload} onCodeTab={onBack} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
        onOpenRepo={onOpenRepo} onSearch={chrome.onFinder} onIssues={chrome.onIssues}
        onPulls={chrome.onPulls} onSettings={chrome.onSettings} onNewRepo={chrome.onNewRepo}
        onSignOut={chrome.onSignOut} prefs={chrome.prefs} setThemeMode={chrome.setThemeMode}
        setLang={chrome.setLang} setAccent={chrome.setAccent} setTabSize={chrome.setTabSize}
        setMdMono={chrome.setMdMono} toast={toast}
      />

      <div className="gh-issues-head">
        <button className="gh-back-btn" onClick={onBack}>
          <Icon name="chevronLeft" size={18} /> {t.code}
        </button>
        <h2 className="gh-issues-title">{isPR ? t.pullRequests : t.issues}</h2>
        <button className="btn btn-create-repo" onClick={() => setShowNew(true)}>
          <Icon name="plus" size={16} /> {isPR ? t.newPullRequest : t.newIssue}
        </button>
      </div>

      <div className="gh-search-row">
        <Icon name="search" size={16} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          dir="ltr"
          aria-label={isPR ? t.pullRequests : t.issues}
          placeholder={isPR ? 'is:pr state:open' : 'is:issue state:open'}
        />
      </div>

      <div className="gh-count-tabs" role="tablist">
        <button className={tab === 'open' ? 'is-on' : ''} onClick={() => setTab('open')}>
          <Icon name={isPR ? 'pull' : 'issue'} size={15} /> {counts.open ?? '—'} {t.open}
        </button>
        {!isPR && (
          <button className={tab === 'active' ? 'is-on' : ''} onClick={() => setTab('active')}>
            <Icon name="activity" size={15} /> {activeCount} {t.active}
          </button>
        )}
        <button className={tab === 'closed' ? 'is-on' : ''} onClick={() => setTab('closed')}>
          <Icon name="check" size={15} /> {counts.closed ?? '—'} {t.closed}
        </button>
      </div>

      <div className="gh-filter-bar">
        <button onClick={() => setFilterSheet('author')}>{t.author}{fAuthor ? `: ${fAuthor}` : ''} <Icon name="chevronDown" size={13} /></button>
        <button onClick={() => setFilterSheet('labels')}>{t.labels}{fLabel ? `: ${fLabel}` : ''} <Icon name="chevronDown" size={13} /></button>
        <button onClick={() => setFilterSheet('projects')}>{t.projects}{fProject ? `: ${fProject}` : ''} <Icon name="chevronDown" size={13} /></button>
        {isPR && <button onClick={() => setFilterSheet('milestones')}>{t.milestone}{fMilestone ? `: ${fMilestone}` : ''} <Icon name="chevronDown" size={13} /></button>}
        {isPR && <button onClick={() => setFilterSheet('reviews')}>{t.reviews}{fReview ? `: ${t[fReview === 'approved' ? 'approved' : fReview === 'changes' ? 'changesRequested' : 'awaitingReview']}` : ''} <Icon name="chevronDown" size={13} /></button>}
        {isPR && <button onClick={() => setFilterSheet('assignee')}>{t.assignee}{fAssignee ? `: ${fAssignee}` : ''} <Icon name="chevronDown" size={13} /></button>}
        <button onClick={() => setFilterSheet('sort')}>{t.sort}: {t[sort === 'newest' ? 'newest' : sort === 'oldest' ? 'oldest' : 'mostCommented']} <Icon name="chevronDown" size={13} /></button>
        <button onClick={() => setFilterSheet('density')}>{t.density}: {t[density]} <Icon name="chevronDown" size={13} /></button>
      </div>

      {loading && <p className="gh-loading">…</p>}
      {error && <p className="gh-error">{error}</p>}
      {!loading && !error && visible.length === 0 && (
        <div className="gh-empty">
          <Icon name={isPR ? 'pull' : 'issue'} size={40} />
          <p>{t.noResultsMatched}</p>
        </div>
      )}
      {!loading && !error && visible.length > 0 && (
        <div className={`gh-issue-list ${density === 'compact' ? 'is-compact' : ''}`}>
          {visible.map((x) => (
            <button key={x.id || x.number} className="gh-issue-row" onClick={() => setDetail(x)}>
              <Icon name={isPR ? 'pull' : 'issue'} size={17} className={x.state === 'open' ? 'gh-issue-open' : 'gh-issue-closed'} />
              <span className="gh-issue-main">
                <span className="gh-issue-title">{x.title}</span>
                <span className="gh-issue-meta">
                  #{x.number} · {x.user?.login} · {relTime(x.created_at, lang)}
                  {(x.comments || 0) > 0 && <> · {x.comments} {t.comments.toLowerCase()}</>}
                </span>
                {(x.labels || []).length > 0 && (
                  <span className="gh-issue-labels">
                    {(x.labels || []).map((l) => (
                      <span key={l.name || l} className="gh-label" style={{ background: `#${(l.color || '8b949e').replace('#', '')}22`, color: `#${(l.color || '8b949e').replace('#', '')}`, borderColor: `#${(l.color || '8b949e').replace('#', '')}55` }}>
                        {l.name || l}
                      </span>
                    ))}
                  </span>
                )}
              </span>
              <Icon name="chevronDown" size={14} className="gh-issue-chev" />
            </button>
          ))}
        </div>
      )}

      {filterSheet === 'author' && (
        <BottomSheet title={t.author} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            <button className="pick-item" onClick={() => { setFAuthor(''); setFilterSheet(null); }}>{t.anyAuthor}</button>
            {authors.map((a) => (
              <button key={a} className="pick-item" onClick={() => { setFAuthor(a); setFilterSheet(null); }}>
                {a}{fAuthor === a ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'labels' && (
        <BottomSheet title={t.labels} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            <button className="pick-item" onClick={() => { setFLabel(''); setFilterSheet(null); }}>{t.anyLabel}</button>
            {labels.length === 0 && <p className="sheet-text">—</p>}
            {labels.map((l) => (
              <button key={l.id || l.name} className="pick-item" onClick={() => { setFLabel(l.name); setFilterSheet(null); }}>
                <span className="gh-label" style={{ background: `#${(l.color || '8b949e').replace('#', '')}22`, color: `#${(l.color || '8b949e').replace('#', '')}` }}>{l.name}</span>
                {fLabel === l.name ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'projects' && (
        <BottomSheet title={t.projects} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            <button className="pick-item" onClick={() => { setFProject(''); setFilterSheet(null); }}>{t.projects}</button>
            {projects.length === 0 && <p className="sheet-text">{t.noProjects}</p>}
            {projects.map((p) => (
              <button key={p.id} className="pick-item" onClick={() => { setFProject(p.name); setFilterSheet(null); }}>{p.name}</button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'milestones' && (
        <BottomSheet title={t.milestone} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            <button className="pick-item" onClick={() => { setFMilestone(''); setFilterSheet(null); }}>{t.anyMilestone}</button>
            {milestones.length === 0 && <p className="sheet-text">—</p>}
            {milestones.map((m) => (
              <button key={m.id} className="pick-item" onClick={() => { setFMilestone(m.title); setFilterSheet(null); }}>{m.title}</button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'reviews' && (
        <BottomSheet title={t.reviews} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            <button className="pick-item" onClick={() => { setFReview(''); setFilterSheet(null); }}>{t.anyReview}</button>
            {['approved', 'changes', 'awaiting'].map((r) => (
              <button key={r} className="pick-item" onClick={() => { setFReview(r); setFilterSheet(null); }}>
                {t[r === 'approved' ? 'approved' : r === 'changes' ? 'changesRequested' : 'awaitingReview']}
                {fReview === r ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'assignee' && (
        <BottomSheet title={t.assignee} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            <button className="pick-item" onClick={() => { setFAssignee(''); setFilterSheet(null); }}>{t.anyAssignee}</button>
            {assignees.length === 0 && <p className="sheet-text">—</p>}
            {assignees.map((a) => (
              <button key={a} className="pick-item" onClick={() => { setFAssignee(a); setFilterSheet(null); }}>{a}</button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'sort' && (
        <BottomSheet title={t.sort} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            {['newest', 'oldest', 'mostCommented'].map((s) => (
              <button key={s} className="pick-item" onClick={() => { setSort(s); setFilterSheet(null); }}>
                {t[s]}{sort === s ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}
      {filterSheet === 'density' && (
        <BottomSheet title={t.density} onClose={() => setFilterSheet(null)}>
          <div className="pick-list">
            {['comfortable', 'compact'].map((d) => (
              <button key={d} className="pick-item" onClick={() => { setDensity(d); setFilterSheet(null); }}>
                {t[d]}{density === d ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}

      {showNew && (
        <NewItemSheet
          repo={repo} user={user} lang={lang} mode={mode} token={token} kind={kind}
          labels={labels} onClose={() => setShowNew(false)} toast={toast}
          onCreated={(created) => {
            setItems((list) => [created, ...list]);
            setCounts((c) => ({ ...c, open: (c.open ?? 0) + 1 }));
            setShowNew(false);
            toast(isPR ? t.pullCreated : t.issueCreated);
          }}
        />
      )}

      {detail && (
        <DetailSheet
          item={detail} repo={repo} user={user} lang={lang} mode={mode} token={token}
          kind={kind} toast={toast} onClose={() => setDetail(null)}
          onChanged={(updated) => {
            setItems((list) => list.map((x) => (x.number === updated.number ? { ...x, ...updated } : x)));
            setDetail((d) => (d ? { ...d, ...updated } : d));
          }}
        />
      )}
    </section>
  );
}

// --- New issue / New pull request ---
function NewItemSheet({ repo, user, lang, mode, token, kind, labels, onClose, onCreated, toast }) {
  const t = STR[lang];
  const isPR = kind === 'pulls';
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [pickedLabels, setPickedLabels] = useState([]);
  const [base, setBase] = useState(repo.default_branch || 'main');
  const [head, setHead] = useState('');
  const [branches, setBranches] = useState([repo.default_branch || 'main']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isPR) return undefined;
    let cancelled = false;
    if (mode === 'demo') {
      setBranches(['main', 'fix/upload-speed', 'feature/file-viewer']);
      setHead('fix/upload-speed');
      return undefined;
    }
    listBranches(token, repo.full_name).then((list) => {
      if (cancelled || !Array.isArray(list) || !list.length) return;
      const names = list.map((b) => b.name);
      setBranches(names);
      setHead(names.find((n) => n !== (repo.default_branch || 'main')) || names[0]);
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPR, mode, repo.full_name]);

  const submit = async () => {
    if (!title.trim()) { setError(t.issueTitle); return; }
    if (isPR && (!head || head === base)) { setError(t.headBranch); return; }
    setError('');
    setBusy(true);
    try {
      if (mode === 'demo') {
        const created = {
          id: Date.now(), number: Math.floor(Math.random() * 900) + 10, title: title.trim(),
          body, state: 'open', user: { login: user.login, avatar_url: user.avatar_url },
          labels: labels.filter((l) => pickedLabels.includes(l.name)),
          assignees: [], milestone: null, requested_reviewers: [], comments: 0,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
          html_url: `https://github.com/${repo.full_name}/${isPR ? 'pull' : 'issues'}/${Date.now() % 1000}`,
          ...(isPR ? { merged: false, head: { ref: head }, base: { ref: base } } : {}),
        };
        onCreated(created);
        return;
      }
      const created = isPR
        ? await createPull(token, repo.full_name, { title: title.trim(), body, head, base })
        : await createIssue(token, repo.full_name, { title: title.trim(), body, labels: pickedLabels });
      onCreated(created);
    } catch (e) {
      setError(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet title={isPR ? t.newPullTitle : t.newIssueTitle} onClose={onClose} wide>
      {isPR && (
        <>
          <h4 className="sheet-sub">{t.compareBranches}</h4>
          <label className="field">
            <span>{t.baseBranch}</span>
            <select value={base} onChange={(e) => setBase(e.target.value)}>
              {branches.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </label>
          <label className="field">
            <span>{t.headBranch}</span>
            <select value={head} onChange={(e) => setHead(e.target.value)}>
              {branches.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </label>
        </>
      )}
      <label className="field">
        <span>{t.issueTitle}</span>
        <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={isPR ? t.newPullRequest : t.newIssue} />
      </label>
      <label className="field">
        <span>{t.comments}</span>
        <textarea className="input" value={body} onChange={(e) => setBody(e.target.value)} placeholder={t.issueBody} rows={5} />
      </label>
      {!isPR && labels.length > 0 && (
        <>
          <h4 className="sheet-sub">{t.labels}</h4>
          <div className="gh-label-picks">
            {labels.map((l) => (
              <button
                key={l.id || l.name}
                className={`gh-label-pick ${pickedLabels.includes(l.name) ? 'is-on' : ''}`}
                onClick={() => setPickedLabels((p) => (p.includes(l.name) ? p.filter((x) => x !== l.name) : [...p, l.name]))}
              >
                <span className="gh-label" style={{ background: `#${(l.color || '8b949e').replace('#', '')}22`, color: `#${(l.color || '8b949e').replace('#', '')}` }}>{l.name}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {error && <p className="gh-error">{error}</p>}
      <div className="sheet-actions">
        <button className="btn btn-ghost" onClick={onClose}>{t.cancel}</button>
        <button className="btn btn-create-repo" onClick={submit} disabled={busy || !title.trim()}>
          {busy ? '…' : isPR ? t.createPullRequest : t.createIssue}
        </button>
      </div>
    </BottomSheet>
  );
}

// --- Detail sheet: body, comments, close/reopen, merge, view on GitHub ---
function DetailSheet({ item, repo, user, lang, mode, token, kind, toast, onClose, onChanged }) {
  const t = STR[lang];
  const isPR = kind === 'pulls';
  const [comments, setComments] = useState(null);
  const [commentText, setCommentText] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (mode === 'demo') {
      setComments(item.comments > 0 ? [
        { id: 1, user: { login: user.login, avatar_url: user.avatar_url }, body: 'Thanks for reporting this — looking into it.', created_at: item.updated_at },
      ] : []);
      return undefined;
    }
    listIssueComments(token, repo.full_name, item.number).then((list) => {
      if (!cancelled) setComments(Array.isArray(list) ? list : []);
    }).catch(() => { if (!cancelled) setComments([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.number, mode, repo.full_name]);

  const toggleState = async () => {
    const next = item.state === 'open' ? 'closed' : 'open';
    setBusy(true);
    try {
      if (mode === 'real') {
        if (isPR) await updatePull(token, repo.full_name, item.number, { state: next });
        else await updateIssue(token, repo.full_name, item.number, { state: next });
      }
      onChanged({ state: next });
      toast(next === 'closed' ? (isPR ? t.pullClosed : t.issueClosed) : t.issueReopened);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const doMerge = async () => {
    setBusy(true);
    try {
      if (mode === 'real') await mergePull(token, repo.full_name, item.number);
      onChanged({ state: 'closed', merged: true });
      toast(t.pullMerged);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const postComment = async () => {
    const body = commentText.trim();
    if (!body) return;
    setBusy(true);
    try {
      if (mode === 'real') {
        const c = await postIssueComment(token, repo.full_name, item.number, body);
        setComments((list) => [...(list || []), c]);
      } else {
        setComments((list) => [...(list || []), { id: Date.now(), user: { login: user.login, avatar_url: user.avatar_url }, body, created_at: new Date().toISOString() }]);
      }
      setCommentText('');
      onChanged({ comments: (item.comments || 0) + 1 });
      toast(t.commentPosted);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet title={`#${item.number} · ${isPR ? t.pullNumber : t.issueNumber}`} onClose={onClose} wide>
      <div className="gh-detail-head">
        <Icon name={isPR ? 'pull' : 'issue'} size={18} className={item.state === 'open' ? 'gh-issue-open' : 'gh-issue-closed'} />
        <b>{item.title}</b>
      </div>
      <p className="gh-detail-meta">
        {item.merged ? t.merged : item.state === 'open' ? t.open : t.closed}
        {' · '}{item.user?.login} · {relTime(item.created_at, lang)}
      </p>
      {(item.labels || []).length > 0 && (
        <div className="gh-issue-labels">
          {(item.labels || []).map((l) => (
            <span key={l.name || l} className="gh-label" style={{ background: `#${(l.color || '8b949e').replace('#', '')}22`, color: `#${(l.color || '8b949e').replace('#', '')}` }}>{l.name || l}</span>
          ))}
        </div>
      )}
      {item.body && <p className="sheet-text">{item.body}</p>}
      <h4 className="sheet-sub">{t.comments} ({comments === null ? '…' : comments.length})</h4>
      {comments === null && <p className="sheet-text">…</p>}
      {(comments || []).map((c) => (
        <div key={c.id} className="gh-comment">
          <img className="gh-mini-avatar" src={c.user?.avatar_url || user.avatar_url} alt="" />
          <div>
            <b>{c.user?.login}</b> <small>{relTime(c.created_at, lang)}</small>
            <p>{c.body}</p>
          </div>
        </div>
      ))}
      <div className="gh-comment-box">
        <input
          className="input" value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
          placeholder={t.commentPlaceholder}
        />
        <button className="btn btn-primary" onClick={postComment} disabled={busy || !commentText.trim()}>{t.postComment}</button>
      </div>
      <div className="sheet-actions">
        <button className="btn btn-ghost" onClick={() => window.open(item.html_url, '_blank')}>{t.openOnGithub}</button>
        {isPR && item.state === 'open' && !item.merged && (
          <button className="btn btn-create-repo" onClick={doMerge} disabled={busy}>{t.mergePull}</button>
        )}
        <button className="btn btn-primary" onClick={toggleState} disabled={busy}>
          {item.state === 'open' ? (isPR ? t.closePull : t.closeIssue) : (isPR ? t.reopenPull : t.reopenIssue)}
        </button>
      </div>
    </BottomSheet>
  );
}
