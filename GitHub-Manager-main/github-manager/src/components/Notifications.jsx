// Notifications inbox — real GitHub notifications (A-to-Z part 2).
// All/Unread tabs, "All caught up" empty state, search, Sort (Newest to
// oldest / Oldest to newest), Group by Date, "Mark all as read", and
// "Manage notifications" (Notification settings / Watched repositories /
// Subscriptions — the real github.com pages). Tapping a notification
// marks it read and opens its issue/PR. Demo mode shows sample items.
import { useEffect, useMemo, useState } from 'react';
import { STR } from '../i18n';
import {
  listNotifications, markAllNotificationsRead, markNotificationRead, relTime,
} from '../github';
import { DEMO_NOTIFICATIONS } from '../demo';
import { BottomSheet } from './Sheets';
import GitHubChrome from './GitHubChrome';
import { Icon } from '../icons';

function subjectUrl(n) {
  const api = n.subject?.url || '';
  if (!api) return n.repository ? `https://github.com/${n.repository.full_name}` : 'https://github.com/notifications';
  return api
    .replace('https://api.github.com/repos/', 'https://github.com/')
    .replace('/pulls/', '/pull/');
}

function dayGroup(iso, lang) {
  const d = new Date(iso);
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (diffDays <= 0) return 'today';
  if (diffDays === 1) return 'yesterday';
  if (diffDays < 7) return 'thisWeek';
  return 'earlier';
}

export default function Notifications({
  repo, user, lang, mode, token, repos, onOpenRepo, chrome, onBack, toast,
}) {
  const t = STR[lang];
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('all'); // all | unread
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('newest'); // newest | oldest
  const [groupByDate, setGroupByDate] = useState(true);
  const [sortSheet, setSortSheet] = useState(false);
  const [manageSheet, setManageSheet] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError('');
      try {
        if (mode === 'demo') {
          const all = DEMO_NOTIFICATIONS.map((n) => ({ ...n }));
          if (!cancelled) setItems(tab === 'unread' ? all.filter((n) => n.unread) : all);
          return;
        }
        const list = await listNotifications(token, tab === 'all');
        if (!cancelled) setItems(Array.isArray(list) ? list : []);
      } catch (e) {
        if (!cancelled) setError(String(e.message || e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, tab, tick]);

  const visible = useMemo(() => {
    let list = [...items];
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter((n) =>
        (n.subject?.title || '').toLowerCase().includes(q)
        || (n.repository?.full_name || '').toLowerCase().includes(q));
    }
    list.sort((a, b) => (sort === 'oldest'
      ? new Date(a.updated_at) - new Date(b.updated_at)
      : new Date(b.updated_at) - new Date(a.updated_at)));
    return list;
  }, [items, search, sort]);

  const groups = useMemo(() => {
    if (!groupByDate) return [{ key: 'all', items: visible }];
    const order = ['today', 'yesterday', 'thisWeek', 'earlier'];
    const buckets = {};
    visible.forEach((n) => {
      const g = dayGroup(n.updated_at, lang);
      (buckets[g] = buckets[g] || []).push(n);
    });
    return order.filter((k) => buckets[k]).map((k) => ({ key: k, items: buckets[k] }));
  }, [visible, groupByDate, lang]);

  const unreadCount = items.filter((n) => n.unread).length;

  const openNotif = async (n) => {
    try {
      if (mode === 'real') await markNotificationRead(token, n.id);
      setItems((list) => list.map((x) => (x.id === n.id ? { ...x, unread: false } : x)));
    } catch { /* still open the subject */ }
    window.open(subjectUrl(n), '_blank');
  };

  const markAll = async () => {
    try {
      if (mode === 'real') await markAllNotificationsRead(token);
      setItems((list) => list.map((x) => ({ ...x, unread: false })));
      toast(t.allMarkedRead);
    } catch (e) {
      toast(String(e.message || e));
    }
  };

  const content = (
    <>
      <div className="gh-notif-head">
        <button className="gh-back-btn" onClick={onBack}>
          <Icon name="chevronLeft" size={18} /> {t.code}
        </button>
        <h2 className="gh-issues-title">{t.inbox}</h2>
        <button className="btn btn-ghost" onClick={() => setManageSheet(true)}>{t.manageNotifications}</button>
      </div>

      <div className="gh-count-tabs" role="tablist">
        <button className={tab === 'all' ? 'is-on' : ''} onClick={() => setTab('all')}>
          {t.all} {items.length > 0 ? `(${items.length})` : ''}
        </button>
        <button className={tab === 'unread' ? 'is-on' : ''} onClick={() => setTab('unread')}>
          {t.unread} {unreadCount > 0 ? `(${unreadCount})` : ''}
        </button>
        <span className="gh-commit-spacer" />
        <button className="gh-btn" onClick={markAll}>{t.markAllRead}</button>
      </div>

      <div className="gh-search-row">
        <Icon name="search" size={16} />
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t.searchNotifications} />
      </div>

      <div className="gh-filter-bar">
        <button onClick={() => setSortSheet(true)}>
          {t.sort}: {sort === 'newest' ? t.sortNewestOldest : t.sortOldestNewest} <Icon name="chevronDown" size={13} />
        </button>
        <button onClick={() => setGroupByDate((v) => !v)}>
          <Icon name="calendar" size={15} /> {t.groupByDate}
          {groupByDate ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
        </button>
      </div>

      {loading && <p className="gh-loading">…</p>}
      {error && <p className="gh-error">{error}</p>}
      {!loading && !error && visible.length === 0 && (
        <div className="gh-empty">
          <Icon name="inbox" size={40} />
          <b>{t.allCaughtUp}</b>
          <p>{t.allCaughtUpSub}</p>
        </div>
      )}
      {!loading && !error && visible.length > 0 && groups.map((g) => (
        <div key={g.key}>
          {groupByDate && <h4 className="gh-notif-group">{t[g.key] || g.key}</h4>}
          {g.items.map((n) => (
            <button key={n.id} className={`gh-notif-row ${n.unread ? 'is-unread' : ''}`} onClick={() => openNotif(n)}>
              <span className="gh-notif-dot" aria-hidden="true" />
              <span className="gh-notif-main">
                <span className="gh-notif-title">{n.subject?.title}</span>
                <span className="gh-notif-meta">
                  {n.repository?.full_name} · {n.subject?.type} · {relTime(n.updated_at, lang)}
                </span>
              </span>
              <Icon name="chevronDown" size={14} className="gh-issue-chev" />
            </button>
          ))}
        </div>
      ))}

      {sortSheet && (
        <BottomSheet title={t.sort} onClose={() => setSortSheet(false)}>
          <div className="pick-list">
            {['newest', 'oldest'].map((s) => (
              <button key={s} className="pick-item" onClick={() => { setSort(s); setSortSheet(false); }}>
                {s === 'newest' ? t.sortNewestOldest : t.sortOldestNewest}
                {sort === s ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
              </button>
            ))}
          </div>
        </BottomSheet>
      )}

      {manageSheet && (
        <BottomSheet title={t.manageNotifications} onClose={() => setManageSheet(false)}>
          <div className="menu-list">
            <button onClick={() => window.open('https://github.com/settings/notifications', '_blank')}>
              <Icon name="bell" size={16} /> {t.notifSettings}
            </button>
            <button onClick={() => window.open('https://github.com/watching', '_blank')}>
              <Icon name="eye" size={16} /> {t.watchedRepos}
            </button>
            <button onClick={() => window.open('https://github.com/notifications/subscriptions', '_blank')}>
              <Icon name="inbox" size={16} /> {t.subscriptions}
            </button>
          </div>
        </BottomSheet>
      )}
    </>
  );

  if (!repo) {
    return (
      <section className="gh-wrap">
        <div className="gh-plain-top">
          <button className="gh-back-btn" onClick={onBack}>
            <Icon name="chevronLeft" size={18} /> {t.home}
          </button>
        </div>
        {content}
      </section>
    );
  }

  return (
    <section className="gh-wrap">
      <GitHubChrome
        repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token}
        themeMode={chrome.themeMode} activeTab="code"
        onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={() => setTick((x) => x + 1)}
        onRefresh={() => setTick((x) => x + 1)} onCodeTab={onBack} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
        onOpenRepo={onOpenRepo} onSearch={chrome.onFinder} onIssues={chrome.onIssues}
        onPulls={chrome.onPulls} onSettings={chrome.onSettings} onNewRepo={chrome.onNewRepo}
        onSignOut={chrome.onSignOut} prefs={chrome.prefs} setThemeMode={chrome.setThemeMode}
        setLang={chrome.setLang} setAccent={chrome.setAccent} setTabSize={chrome.setTabSize}
        setMdMono={chrome.setMdMono} toast={toast}
      />
      {content}
    </section>
  );
}
