import { useEffect, useMemo, useRef, useState } from 'react';
import { GITIGNORE_BODIES, LICENSE_BODIES, STR } from '../i18n';
import {
  commitDelete, createBranch, downloadRepoZip, errorText, formatSize, getDeletePlan, getFileText, getLatestCommit, getLatestCommitWithCount, getStarred, getWatching, ghFetchDedup, insertIntoDemo,
  listCommits, listContents, listContributors, listLanguages, listReleases, listTags,
  parentDirPath, patchRepoMeta, putFile, queueGithubRequest, GH_PRIORITY_LOW, relTime, setStarred, setWatching,
} from '../github';
import { getCachedList, saveCachedList } from '../storage/repoCache';
import { DEMO_COMMITS } from '../demo';
import { BottomSheet } from './Sheets';
import DeleteReview from './DeleteReview';
import GitHubChrome, { BranchPicker } from './GitHubChrome';
import { Icon, LANG_DOT } from '../icons';

function findDemoDir(tree, path) {
  if (!path) return tree;
  const parts = path.split('/');
  let level = tree;
  for (const part of parts) {
    const dir = level.find((n) => n.name === part && n.type === 'dir');
    if (!dir) return [];
    level = dir.children || [];
  }
  return level;
}

// Narrow layout (phone column ≤ 1012px viewport): the commit-message
// column is REMOVED from the DOM entirely — official GitHub mobile does
// not render it, and a hidden-but-present <td> still reserves ~37% of
// the width in table-layout:fixed, starving the Name column (the RTL
// "هارب" blank left third). The `..` parent row drops its middle cell
// too — its unclassed <td> was what kept the column alive.
function useIsNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window === 'undefined' ? true : window.matchMedia('(max-width: 1012px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1012px)');
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

export default function RepoFiles({
  repo, user, lang, mode, token, demoTree, path, setPath,
  onOpenFile, onBack, toast, branch, onBranchChange,
  repos, onOpenRepo, chrome, filesTick, onUpload,
  hiddenPaths = [], setHiddenPaths,
  optimisticPaths = [], setOptimisticPaths,
  syncTick = 0, syncStatus = 'idle', onLocalWrite, onSyncApplied,
  syncEvent = null, syncInfo = {},
}) {
  const t = STR[lang];
  const narrow = useIsNarrow(); // phone column: no message column at all
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [starred, setStarred] = useState(false);
  const [watching, setWatching] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [menu, setMenu] = useState(null); // branches|goto|code|more|moreFiles|history|commit|create|watch|tags|null
  const [readme, setReadme] = useState(null);
  const [filesMode, setFilesMode] = useState(false); // false = repo home (43409), true = file list (43410)
  const [createName, setCreateName] = useState('');
  const [createText, setCreateText] = useState('');
  // Create-file form (GitHub's form): Edit/Preview tabs, Spaces/Tabs +
  // indent size + wrap dropdowns, commit sheet with message + branch radios.
  const [createTab, setCreateTab] = useState('edit'); // edit | preview
  const [indentKind, setIndentKind] = useState('spaces'); // spaces | tabs
  const [indentSize, setIndentSize] = useState(4);
  const [wrapMode, setWrapMode] = useState('nowrap'); // nowrap | wrap
  const [commitSheet, setCommitSheet] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');
  const [commitDesc, setCommitDesc] = useState('');
  const [commitTarget, setCommitTarget] = useState('direct'); // direct | branch
  const [commitBranchName, setCommitBranchName] = useState('');
  const [committing, setCommitting] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [commits, setCommits] = useState(null);
  // Real last commit on this branch (commit bar) + real last commit per
  // shown file/folder (file rows). Both come from the commits API — never
  // from repo.updated_at, which is the repo's activity timestamp and can
  // read "~15 hours ago" while the real last commit was minutes ago.
  const [latestCommit, setLatestCommit] = useState(null);
  const [entryCommits, setEntryCommits] = useState({}); // path -> { message, date }
  // Round 33 (A7): row-commit cache, per repo@branch:path — a row whose
  // commit was already fetched never re-fetches on a re-render.
  const entryCommitsCacheRef = useRef({});
  // Round 33 (B): cache-first — when the network revalidation fails
  // but a saved list exists, the saved list stays on screen with this
  // plain muted note ('offline') instead of a red error.
  const [cacheNote, setCacheNote] = useState(null);
  const [tags, setTags] = useState(null);
  const [centered, setCentered] = useState(false);
  // Staged delete review (GitHub's page, not a modal): { loading, plan, error } | null.
  // Nothing is deleted until "Commit changes…" — Cancel restores everything.
  const [deleteReview, setDeleteReview] = useState(null);
  const [deleting, setDeleting] = useState(false);
  // Round 25 — current delete stage for the review checklist
  // (DeleteReview shows where the delete is instead of a bare
  // "Deleting..."). Kept on failure so the failed stage stays visible.
  const [deleteStage, setDeleteStage] = useState(null);
  // Round 32 — the folder whose list load 404'd (the folder itself is
  // gone). The list re-read after a delete (round 29's verify-failure
  // refresh, or a stale link/bookmark) can 404 on a path that no
  // longer exists; that 404 is the TRUE state, not an error to shout
  // about — the app navigates to the parent folder instead (see the
  // effect below). The navigation waits while a delete review is
  // open: the review's retry still needs the (deleted) path.
  const [gonePath, setGonePath] = useState(null);
  // Round 32 — plain (muted, non-red) note shown in the parent folder
  // after the vanished-folder navigation: { folder, atPath, repo }.
  // Rendered only while the user is still on that parent folder of
  // that repo; any manual navigation clears it (goPathUser).
  const [goneNote, setGoneNote] = useState(null);
  // Commit count for the commit bar ("2 Commits") + whether the
  // latest-commit check finished (drives the empty-repo detection).
  const [commitCount, setCommitCount] = useState(null);
  const [commitCheckDone, setCommitCheckDone] = useState(false);
  // About gear — edit repository metadata (description / website / topics).
  const [metaSheet, setMetaSheet] = useState(null); // { description, website, topics } | null
  const [metaOverride, setMetaOverride] = useState(null); // demo-mode edits
  const [savingMeta, setSavingMeta] = useState(false);
  // Repo-home sections below the table: Releases / Contributors / Languages.
  const [homeInfo, setHomeInfo] = useState(null); // { releases, contributors, languages } | null

  useEffect(() => { setShowAll(false); }, [path]);
  // A filesTick change means an upload/delete happened: reload the list
  // and show it. The tick is compared against a ref so a REMOUNT with a
  // stale (already-applied) tick does NOT force the file list — otherwise
  // closing Settings/Issues/etc. with the Code tab after any upload would
  // land on the file list instead of the repo home.
  const filesTickRef = useRef(filesTick);
  // Round 34 (4): remembers the last syncTick this component saw, so
  // the load effect can tell a sync-triggered reload (external change)
  // from a navigation / manual refresh.
  const prevSyncTickRef = useRef(syncTick);
  // Round 35.1: the row-commit effect's own copy — the load effect
  // above updates prevSyncTickRef before this effect runs (effects
  // run in declaration order), so sharing it would never see a
  // sync-triggered run here.
  const prevRowSyncTickRef = useRef(syncTick);
  useEffect(() => {
    if (filesTick !== filesTickRef.current) {
      filesTickRef.current = filesTick;
      setFilesMode(true);
      setReloadTick((x) => x + 1);
    }
  }, [filesTick]);

  // Round 32 — vanished-folder navigation: when the list load 404s on
  // a folder, the folder is gone, so the view itself is invalid — go
  // to the parent folder (and say so plainly, in muted text, never a
  // red error) instead of stranding the user on a dead path with a
  // scary HTTP 404. The move waits while a delete review is open:
  // the review's Commit (retry) still addresses the deleted path,
  // and navigating underneath it would silently disable the retry
  // (commitDeleteReview returns early on an empty path). On Cancel
  // the review closes and this effect runs, landing the user on the
  // parent with the true list. A 404 on the parent navigates up
  // again; at the repo root the load error stays honest (see load()
  // below), so the chain always terminates.
  useEffect(() => {
    if (!gonePath || gonePath !== path || deleteReview) return;
    const parent = parentDirPath(gonePath);
    setGoneNote({ folder: gonePath.split('/').pop(), atPath: parent, repo: repo.full_name });
    setGonePath(null);
    goPath(parent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gonePath, path, deleteReview]);

  // Real star / watch state (demo mode keeps local toggles only).
  useEffect(() => {
    let cancelled = false;
    setStarred(false); setWatching(false);
    if (mode !== 'real') return undefined;
    getStarred(token, repo.full_name).then((v) => { if (!cancelled) setStarred(v); }).catch(() => {});
    getWatching(token, repo.full_name).then((v) => { if (!cancelled) setWatching(v); }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.full_name, mode]);

  useEffect(() => {
    let cancelled = false;
    // Round 34 (4): was THIS load triggered by a sync tick (an
    // external change), rather than navigation or a manual refresh?
    // Only a sync-triggered load confirms the head to the engine.
    const wasSyncTriggered = prevSyncTickRef.current !== syncTick;
    prevSyncTickRef.current = syncTick;
    // Round 35.3: the sync event THIS load is for — captured at load
    // start, so the confirm below names the head this load actually
    // re-read, never a newer head observed while it was running.
    // (syncEvent is set in the same onExternalChange batch as the
    // syncTick bump, so when wasSyncTriggered is true this is the
    // matching event.)
    const eventForThisLoad = syncEvent;
    async function load() {
      setLoading(true);
      setError('');
      setReadme(null);
      let cachedEntries = null; // Round 33 (B) — saved list for cache-first, read below.
      try {
        if (mode === 'demo') {
          const level = findDemoDir(demoTree, path);
          if (!cancelled) setEntries(level.map((n) => ({
            ...n,
            html_url: `https://github.com/${repo.full_name}/blob/main/${n.path}`,
          })));
          const rm = level.find((n) => n.name.toLowerCase() === 'readme.md');
          if (!path && rm) setReadme(rm.content);
        } else {
          // Round 33 (B) — cache-first: show the saved list IMMEDIATELY,
          // then revalidate in the background. The screen never waits
          // on the network for a list it already knows.
          try {
            const cached = await getCachedList(repo.full_name, branch, path);
            cachedEntries = cached?.entries || null;
          } catch { /* no cache: plain network load */ }
          if (cachedEntries && !cancelled) {
            setEntries(cachedEntries);
            setLoading(false);
            setGonePath(null);
          }
          const data = await listContents(token, repo.full_name, path, branch);
          const list = Array.isArray(data) ? data : [];
          list.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
          if (!cancelled) {
            // Update the screen ONLY if the data differs (round 33 B);
            // the saved list is refreshed for the next cache-first open.
            if (!cachedEntries || JSON.stringify(list) !== JSON.stringify(cachedEntries)) setEntries(list);
            setCacheNote(null);
            saveCachedList(repo.full_name, branch, path, list).catch(() => {});
            // Round 32 — this path exists: clear any vanished-folder
            // marker left over from an earlier 404 load.
            setGonePath(null);
            // Optimistic hiding (round 19): a path the user just deleted
            // stays hidden until a fresh fetch confirms it is gone; once
            // the fresh list no longer contains it, drop it from the
            // hidden list so later fetches behave normally.
            if (hiddenPaths.length && setHiddenPaths) {
              const gone = hiddenPaths.filter((p) => !list.some((n) => n.path === p));
              if (gone.length) setHiddenPaths(hiddenPaths.filter((p) => !gone.includes(p)));
            }
            // Optimistic creation (round 20): a path the user just
            // created is shown instantly; once a fresh fetch contains
            // it, the optimistic entry is dropped so the real entry
            // takes over (never a duplicate, never a lingering row).
            if (optimisticPaths.length && setOptimisticPaths) {
              const confirmed = optimisticPaths.filter((o) => o.repo === repo.full_name && list.some((n) => n.path === o.path));
              if (confirmed.length) setOptimisticPaths(optimisticPaths.filter((o) => !confirmed.includes(o)));
            }
            // Round 34 (4): this load was triggered by an external
            // change and it SUCCEEDED — the head is now applied, so
            // the engine can stop re-firing the change event. A
            // failed load (catch below) confirms nothing: the next
            // poll re-fires instead of going silent on 304.
            // Round 35.3: pass the event this load was for — a reload
            // for head A must never confirm a newer head B.
            if (wasSyncTriggered && onSyncApplied) onSyncApplied(eventForThisLoad);
          }
          // Round 33 (A7): the README loads in the background now (see
          // the README effect below) — the list no longer waits on it.
        }
      } catch (e) {
        // Round 32 — a 404 on a NON-EMPTY folder path means the folder
        // itself is gone (deleted here, deleted elsewhere, stale
        // link): record it and let the navigation effect take the
        // user to the parent folder with a plain note — never a red
        // "Something went wrong" for a folder that simply no longer
        // exists. A 404 at the repo root ('') is a repo-level problem
        // (repo deleted/renamed, or the token cannot see it) and
        // stays an honest error, as do 401/403 and every other
        // failure. (An empty repo answers 409 here, not 404, so the
        // empty-repo path is untouched.)
        if (!cancelled) {
          if (mode === 'real' && path && e?.status === 404) setGonePath(path);
          // Round 33 (B): a failed revalidation with a saved list on
          // screen is not an error — keep the saved list with a plain
          // offline note. Only a load with NO saved list shows red.
          else if (mode === 'real' && cachedEntries) { setCacheNote('offline'); setLoading(false); }
          else setError(String(e.message || e));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, repo.full_name, path, mode, branch, reloadTick, syncTick]);

  // Round 33 (A7): the README loads in the BACKGROUND, after the file
  // list — the old code awaited it inside load(), so the list waited
  // on the README fetch. Only at the repo root; a README is optional
  // and its failure is silent.
  useEffect(() => {
    let cancelled = false;
    setReadme(null);
    if (mode !== 'real' || path) return undefined;
    const rm = entries.find((n) => n.name.toLowerCase() === 'readme.md');
    if (!rm) return undefined;
    getFileText(token, repo.full_name, rm.path, branch)
      .then((f) => { if (!cancelled) setReadme(f.text); })
      .catch(() => { /* README is optional */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, path, mode, branch, repo.full_name]);

  // Real latest commit on this branch — drives the commit bar's time.
  // Re-runs on refresh (repo object) and on re-entering the repo.
  useEffect(() => {
    let cancelled = false;
    setLatestCommit(null);
    setCommitCount(null);
    setCommitCheckDone(false);
    if (mode !== 'real') {
      // Demo mode has no API: the sample commit count comes from the
      // demo history (6 entries), so the bar still shows "6 Commits".
      setCommitCount(DEMO_COMMITS.length);
      setCommitCheckDone(true);
      return undefined;
    }
    // Round 33 (A7): ONE request for the commit bar — the latest commit
    // AND the total count (the old code fired getLatestCommit AND
    // getCommitCount, two requests to the same URL).
    getLatestCommitWithCount(token, repo.full_name, branch).then(({ commit: c, count }) => {
      if (cancelled) return;
      if (c) {
        setLatestCommit({
          author: c.commit?.author?.name || c.author?.login || '',
          date: c.commit?.author?.date || c.commit?.committer?.date || null,
          message: c.commit?.message?.split('\n')[0] || '',
          sha: c.sha,
        });
      }
      if (count != null) setCommitCount(count);
    }).catch(() => { /* commit bar falls back to repo.updated_at */ })
      .finally(() => { if (!cancelled) setCommitCheckDone(true); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, repo.full_name, mode, branch, reloadTick, syncTick]);

  // Repo-home sections (Releases / Contributors / Languages): real API
  // data on repo home only. Demo mode shows the sample equivalents.
  useEffect(() => {
    if (path || filesMode) return undefined;
    let cancelled = false;
    setHomeInfo(null);
    if (mode !== 'real') {
      setHomeInfo({
        releases: [],
        contributors: [{ login: user.login, avatar_url: user.avatar_url, contributions: 1 }],
        languages: repo.language ? { [repo.language]: 100 } : {},
      });
      return undefined;
    }
    Promise.all([
      listReleases(token, repo.full_name).catch(() => []),
      listContributors(token, repo.full_name).catch(() => []),
      listLanguages(token, repo.full_name).catch(() => ({})),
    ]).then(([releases, contributors, languages]) => {
      if (!cancelled) setHomeInfo({ releases, contributors, languages });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.full_name, mode, branch, reloadTick, path, filesMode]);

  // Round 20: paths the user just created (create folder) are shown
  // optimistically — the row appears the instant the create succeeds,
  // before the fresh fetch returns. Only entries under the current
  // folder and for this repo are merged in, and only while the fresh
  // list does not already contain them (see load() above, which drops
  // a confirmed optimistic entry). The synthetic entry is a plain
  // { name, path, type } row: its time falls back to the repo's
  // updated_at until the per-row commit fetch lands, exactly like a
  // real entry whose commit is still loading.
  const shown = useMemo(() => {
    const merged = [...entries];
    for (const o of optimisticPaths) {
      if (o.repo !== repo.full_name) continue;
      const parent = o.path.includes('/') ? o.path.slice(0, o.path.lastIndexOf('/')) : '';
      if (parent !== (path || '')) continue;
      if (merged.some((e) => e.path === o.path)) continue;
      merged.push({ name: o.path.split('/').pop(), path: o.path, type: o.type || 'dir' });
    }
    merged.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    const visible = merged.filter((e) => !hiddenPaths.includes(e.path));
    if (showAll) return visible;
    return visible.slice(0, 10);
  }, [entries, showAll, hiddenPaths, optimisticPaths, path, repo.full_name]);
  const visibleCount = useMemo(() => {
    const known = new Set(entries.map((e) => e.path));
    const extra = optimisticPaths.filter((o) => {
      if (o.repo !== repo.full_name) return false;
      const parent = o.path.includes('/') ? o.path.slice(0, o.path.lastIndexOf('/')) : '';
      return parent === (path || '') && !known.has(o.path);
    }).length;
    return entries.filter((e) => !hiddenPaths.includes(e.path)).length + extra;
  }, [entries, hiddenPaths, optimisticPaths, path, repo.full_name]);

  // Real last commit per shown file/folder (reads only — parallel is safe:
  // GETs never move the branch). Only the rows on screen are fetched.
  // Round 33 (A7): LAZY + BOUNDED + DEDUPED. The old code fired all 10
  // row requests at once on every list load; now only VISIBLE rows
  // (shown, max 10) fetch, 3 at a time, through the LOW-priority lane
  // (a repo open never waits behind row details), identical in-flight
  // requests are deduped, and results are cached per repo@branch:path.
  useEffect(() => {
    let cancelled = false;
    if (mode !== 'real' || !shown.length) { setEntryCommits({}); return undefined; }
    const cache = entryCommitsCacheRef.current;
    const keyFor = (p) => `${repo.full_name}@${branch}:${p}`;
    const visible = shown.slice(0, 10);
    // Round 35.1: a sync-triggered run re-fetches the VISIBLE rows in
    // the SAME cycle as the list reload — the old code served their
    // times from the cache, so per-row times lagged the header (which
    // refreshes on syncTick) by one poll ("2 hours ago" under a
    // "just now" header — round-35 live test). Non-sync runs keep
    // the cache exactly as before.
    const wasSyncTriggered = prevRowSyncTickRef.current !== syncTick;
    prevRowSyncTickRef.current = syncTick;
    if (wasSyncTriggered) for (const e of visible) delete cache[keyFor(e.path)];
    const next = {};
    for (const e of visible) { const v = cache[keyFor(e.path)]; if (v) next[e.path] = v; }
    setEntryCommits(next);
    const missing = visible.filter((e) => !cache[keyFor(e.path)]);
    if (!missing.length) return undefined;
    let i = 0;
    let active = 0;
    const runNext = () => {
      if (cancelled) return;
      while (active < 3 && i < missing.length) {
        const e = missing[i]; i += 1; active += 1;
        const url = `/repos/${repo.full_name}/commits?per_page=1${branch ? `&sha=${encodeURIComponent(branch)}` : ''}&path=${encodeURIComponent(e.path)}`;
        queueGithubRequest(() => ghFetchDedup(token, url), GH_PRIORITY_LOW)
          .then((list) => {
            const c = Array.isArray(list) && list.length ? list[0] : null;
            if (c && !cancelled) {
              const v = {
                message: c.commit?.message?.split('\n')[0] || '',
                date: c.commit?.author?.date || c.commit?.committer?.date || null,
              };
              cache[keyFor(e.path)] = v;
              setEntryCommits((prev) => ({ ...prev, [e.path]: v }));
            }
          })
          .catch(() => { /* a row without a commit falls back to repo.updated_at */ })
          .finally(() => { active -= 1; runNext(); });
      }
    };
    runNext();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo.full_name, path, mode, branch, reloadTick, shown, syncTick]);

  // Real tags, loaded only when the Tags sheet opens.
  useEffect(() => {
    if (menu !== 'tags') return undefined;
    let cancelled = false;
    setTags(null);
    if (mode !== 'real') { setTags([]); return undefined; }
    listTags(token, repo.full_name).then((list) => {
      if (!cancelled) setTags(Array.isArray(list) ? list : []);
    }).catch(() => { if (!cancelled) setTags([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, repo.full_name, mode]);

  // Real commit history, loaded only when the History sheet opens.
  useEffect(() => {
    if (menu !== 'history') return undefined;
    let cancelled = false;
    if (mode === 'demo') { setCommits(null); return undefined; }
    setCommits(null);
    listCommits(token, repo.full_name, branch).then((list) => {
      if (cancelled) return;
      setCommits(list.map((c) => ({
        message: c.commit?.message?.split('\n')[0] || '',
        author: c.commit?.author?.name || c.author?.login || '',
        avatar: c.author?.avatar_url || repo.owner?.avatar_url || user.avatar_url,
        minutesAgo: c.commit?.author?.date ? Math.max(0, Math.round((Date.now() - new Date(c.commit.author.date).getTime()) / 60000)) : null,
        sha: c.sha,
      })));
    }).catch(() => { if (!cancelled) setCommits([]); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, repo.full_name, mode, branch]);

  // Round 20: rows stay visible while a reload is in flight. The old
  // `{!loading && ...}` gate hid the WHOLE table (including a just
  // created optimistic row) until the fresh fetch resolved, so the
  // "instant" folder only flashed for one frame between the optimistic
  // render and the loading render and then vanished until the fetch
  // came back — the folder did not look instant at all. The "…" is now
  // shown only when there is genuinely nothing to show yet (first load
  // of an empty list).
  const hasRows = shown.length > 0;

  const entryTime = (e) => {
    if (e.commit?.minutesAgo != null) return new Date(Date.now() - e.commit.minutesAgo * 60000).toISOString();
    if (entryCommits[e.path]?.date) return entryCommits[e.path].date;
    return repo.updated_at;
  };
  const entryMsg = (e) => entryCommits[e.path]?.message || e.commit?.message || (e.type === 'dir' ? '' : `Update ${e.name}`);

  const goPath = (p) => {
    setPath(p);
    if (p) setFilesMode(true);
  };
  // Round 32 — user-initiated navigation (row click, crumbs, back,
  // ".." row): the vanished-folder note explains ONE automatic move,
  // so any manual move clears it. The automatic move itself (the
  // effect above) and the delete-success navigation call raw goPath
  // and leave the note alone.
  const goPathUser = (p) => { setGoneNote(null); goPath(p); };
  const openEntry = (e) => {
    if (e.type === 'dir') goPathUser(e.path);
    else onOpenFile(e);
  };
  const starCount = (repo.stargazers_count || 0) + (starred ? 1 : 0);
  const watchCount = (repo.watchers_count || 0) + (watching ? 1 : 0);

  const toggleStar = async () => {
    const next = !starred;
    try {
      if (mode === 'real') await setStarred(token, repo.full_name, next);
      setStarred(next);
      toast(next ? t.starred : t.unstarred);
    } catch (e) { toast(String(e.message || e)); }
  };
  const toggleWatch = async () => {
    const next = !watching;
    try {
      if (mode === 'real') await setWatching(token, repo.full_name, next);
      setWatching(next);
      toast(next ? t.watching : t.unwatch);
    } catch (e) { toast(String(e.message || e)); }
  };

  // GitHub's create-file flow: the form collects name + contents, then
  // "Commit changes…" opens the commit sheet (message + direct-to-branch
  // or new-branch radios). The commit itself is a real Contents-API PUT.
  const createFile = async () => {
    const name = createName.trim();
    if (!name || name.includes('..')) return;
    const target = [path, name].filter(Boolean).join('/');
    const msg = commitMsg.trim() || `Create ${name}`;
    const fullMsg = commitDesc.trim() ? `${msg}\n\n${commitDesc.trim()}` : msg;
    setCommitting(true);
    try {
      let publishBranch = branch || repo.default_branch || 'main';
      if (commitTarget === 'branch') {
        const nb = commitBranchName.trim();
        if (!nb || nb.includes(' ') || nb.includes('..')) { setCommitting(false); return; }
        if (mode === 'demo') {
          publishBranch = nb;
        } else {
          const head = await getLatestCommit(token, repo.full_name, publishBranch);
          await createBranch(token, repo.full_name, nb, head.sha);
          publishBranch = nb;
        }
      }
      if (mode === 'demo') {
        insertIntoDemo(demoTree, target, createText);
      } else {
        const res = await putFile(token, repo.full_name, target, {
          message: fullMsg, content: createText, branch: publishBranch,
        });
        // Round 35: the create moved HEAD — tell the engine the
        // expected head so it adopts our own create silently. (A
        // publishBranch other than the watched branch is ignored by
        // the engine's target check — that is correct. Demo mode
        // never reaches here: no call.)
        if (onLocalWrite) onLocalWrite({ repo: repo.full_name, branch: publishBranch, expectedHeadSha: res?.commit?.sha || null });
      }
      setCommitSheet(false);
      setMenu(null);
      setCreateName(''); setCreateText(''); setCommitDesc(''); setCommitTarget('direct'); setCommitBranchName('');
      setReloadTick((x) => x + 1);
      toast(t.fileCommitted);
      if (commitTarget === 'branch' && mode === 'real') {
        window.open(`https://github.com/${repo.full_name}/compare/${branch || repo.default_branch || 'main'}...${commitBranchName.trim()}?expand=1`, '_blank');
      }
    } catch (e) {
      toast(t.couldntCreateFile);
    } finally {
      setCommitting(false);
    }
  };
  const openCommitSheet = () => {
    setCommitMsg(`Create ${createName.trim() || 'file'}`);
    setCommitDesc('');
    setCommitTarget('direct');
    setCommitBranchName('');
    setCommitSheet(true);
  };
  // Tab key inserts the chosen indent instead of moving focus.
  const onEditorKeyDown = (e) => {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    const el = e.target;
    const indent = indentKind === 'tabs' ? '\t' : ' '.repeat(indentSize);
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const next = createText.slice(0, start) + indent + createText.slice(end);
    setCreateText(next);
    requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = start + indent.length; });
  };
  const openCreate = (prefill) => {
    setCreateName(prefill || '');
    let content = '';
    if (prefill === 'README.md') content = `# ${repo.name}\n`;
    else if (prefill === '.gitignore') content = GITIGNORE_BODIES.default;
    else if (prefill === 'LICENSE') {
      content = (LICENSE_BODIES.MIT || '').replaceAll('{year}', String(new Date().getFullYear()))
        .replaceAll('{owner}', repo.owner?.login || user.login);
    }
    setCreateText(content);
    setMenu('create');
  };

  // Empty repository (no commits yet): GitHub shows Quick setup instead
  // of the file table, commit bar, branch selector and Watch/Fork/Star.
  const emptyRepo = !loading && !path && !filesMode && entries.length === 0
    && (mode === 'demo' ? true : (commitCheckDone && !latestCommit));

  // About metadata (demo edits live in a local override).
  const metaDesc = metaOverride?.description ?? repo.description;
  const metaSite = metaOverride?.website ?? repo.homepage;
  const metaTopics = metaOverride?.topics ?? repo.topics ?? [];

  const saveMeta = async () => {
    if (!metaSheet) return;
    const topics = metaSheet.topics.split(',').map((s) => s.trim()).filter(Boolean);
    setSavingMeta(true);
    try {
      if (mode === 'real') {
        await patchRepoMeta(token, repo.full_name, {
          description: metaSheet.description, homepage: metaSheet.website, topics,
        });
        setMetaSheet(null);
        toast(t.metaSaved);
        chrome.onRefresh();
      } else {
        setMetaOverride({ description: metaSheet.description, website: metaSheet.website, topics });
        setMetaSheet(null);
        toast(t.metaSaved);
      }
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setSavingMeta(false);
    }
  };

  // True permalink: github.com/{owner}/{repo}/tree/{commit-sha}/{path}.
  // Falls back to the branch URL if the commit cannot be read.
  const copyPermalink = async (isFile, targetPath) => {
    const br = branch || repo.default_branch || 'main';
    let url = `https://github.com/${repo.full_name}/${isFile ? 'blob' : 'tree'}/${br}${targetPath ? `/${targetPath}` : ''}`;
    if (mode === 'real') {
      try {
        const c = await getLatestCommit(token, repo.full_name, br);
        if (c?.sha) url = `https://github.com/${repo.full_name}/${isFile ? 'blob' : 'tree'}/${c.sha}${targetPath ? `/${targetPath}` : ''}`;
      } catch { /* keep the branch URL */ }
    }
    navigator.clipboard?.writeText(url);
    toast(t.copied);
  };

  // Staged delete (GitHub's way): "Delete directory" opens a review page
  // listing every file that would be deleted with its deletion count.
  // Nothing is deleted here — the actual delete happens only in
  // commitDeleteReview, as ONE commit, so it can never 404 halfway
  // through a half-deleted directory.
  const openDeleteReview = async () => {
    if (!path) return;
    setMenu(null);
    setDeleteReview({ loading: true, plan: null, error: '' });
    try {
      const plan = await getDeletePlan({ mode, token, repo: repo.full_name, path, branch, demoTree });
      setDeleteReview({ loading: false, plan, error: '' });
    } catch (e) {
      setDeleteReview({ loading: false, plan: null, error: errorText(e, t, repo.full_name) });
    }
  };

  // Round 33 (A2): `force` is set when the user approved "Delete
  // anyway" after a delete conflict — the SHA check is skipped for
  // exactly that attempt.
  const commitDeleteReview = async (force = false) => {
    const plan = deleteReview?.plan;
    if (!plan || !path) return;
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
        paths: plan.files.map((f) => f.path),
        message: `Delete ${path.split('/').pop()}`,
        demoTree,
        // Round 33 (A2): the plan's SHAs (recorded at preview time)
        // are compared with the fresh tree before deleting — a file
        // changed since the review opened is a conflict, not a
        // silent delete.
        expectedShas: Object.fromEntries(plan.files.map((f) => [f.path, f.sha]).filter(([, s]) => s != null)),
        force,
        onProgress: (s) => { lastStage = s; setDeleteStage(s); },
      });
      setDeleteReview(null);
      setMenu(null);
      goPath(parentDirPath(path));
      setReloadTick((x) => x + 1);
      // Hide the deleted files immediately (round 19): the reload can
      // still return the pre-delete list for a second after the ref
      // move, so the rows would linger until a manual Refresh.
      // Round 23: hide the DIRECTORY row itself too — the parent list
      // shows the folder as one dir row, not its files, so hiding only
      // the file paths left the folder looking stuck (the live
      // test-azr-upload case: deleted on GitHub, still visible in the
      // app until a much later refresh caught up).
      if (setHiddenPaths) setHiddenPaths([...plan.files.map((f) => f.path), path]);
      toast(t.dirDeleted);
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
      // Already deleted (round 23): the target vanished between the
      // review opening and the commit — an earlier operation deleted
      // it. Treat as done, never an error: close the review, hide the
      // rows, refresh the list, and say so plainly. Never a 422, never
      // an error toast.
      if (e?.code === 'already_deleted') {
        setDeleteReview(null);
        setMenu(null);
        goPath(parentDirPath(path));
        setReloadTick((x) => x + 1);
        if (setHiddenPaths) setHiddenPaths([...plan.files.map((f) => f.path), path]);
        toast(t.alreadyDeleted);
        if (onLocalWrite) onLocalWrite();
        return;
      }
      // Round 27 — a genuine ref_moved means the branch state is
      // uncertain: re-read the list from GitHub so the review shows
      // the TRUE state (files gone = deleted, present = not deleted)
      // instead of a stale row plus an error. The delete itself is
      // judged by the tree truth check in commitDelete; this refresh
      // only makes the list behind the review current, so when the
      // user cancels or retries they see GitHub as it really is.
      // Round 29 — the same refresh runs for ANY error thrown after
      // the commit + PATCH ('updating' / 'verifying'): the delete may
      // have landed while the verify read failed (lost response,
      // network stall), so the list must still show the true state.
      // The error is still shown honestly and the review stays open;
      // nothing here claims success.
      if (e?.code === 'ref_moved' || lastStage === 'updating' || lastStage === 'verifying') setReloadTick((x) => x + 1);
      // Show the failure ON the review page (in the user's language
      // for auth/access failures), not only as a floating toast over
      // the Cancel/Commit buttons: nothing was deleted, the user can
      // read why and retry or cancel.
      const msg = errorText(e, t, repo.full_name);
      setDeleteReview({ loading: false, plan, error: msg });
      toast(msg);
    } finally {
      setDeleting(false);
    }
  };

  const branchBtn = (
    <button className="gh-btn" onClick={() => setMenu('branches')}>
      <Icon name="branch" size={15} /> {branch || repo.default_branch || 'main'} <Icon name="chevronDown" size={13} />
    </button>
  );

  const commitBarEl = (
    <div className="gh-commit-bar">
      <button className="gh-commit-author" onClick={() => window.open(`https://github.com/${latestCommit?.author || repo.owner?.login || user.login}`, '_blank')} aria-label={latestCommit?.author || repo.owner?.login || user.login}>
        <img className="gh-mini-avatar" src={repo.owner?.avatar_url || user.avatar_url} alt="" />
        <span className="gh-author">{latestCommit?.author || repo.owner?.login || user.login}</span>
      </button>
      <span className="gh-commit-time">{relTime(latestCommit?.date || repo.updated_at, lang)}</span>
      {commitCount != null && (
        <button className="gh-commit-count" onClick={() => setMenu('history')}>
          {commitCount} {t.commits}
        </button>
      )}
      <span className="gh-commit-spacer" />
      <button className="gh-icon-btn" onClick={() => setMenu('commit')} aria-label="More">•••</button>
      <button className="gh-icon-btn" onClick={() => setMenu('history')} aria-label={t.history}>
        <Icon name="history" size={17} />
      </button>
    </div>
  );

  const rowEl = (e) => (
    <tr key={e.path} className="gh-row" onClick={() => openEntry(e)}>
      <td>
        <div className="gh-entry">
          <span className={e.type === 'dir' ? 'gh-folder' : 'gh-file'}>
            <Icon name={e.type === 'dir' ? 'folder' : 'file'} size={16} />
          </span>
          <span className="gh-entry-name" title={e.name}>{e.name}</span>
          {e._isNew && <span className="gh-new-tag">{t.newTag}</span>}
        </div>
        <span className="gh-meta-line" title={`${entryMsg(e)}${e.size != null ? ` · ${formatSize(e.size)}` : ''}`}>{entryMsg(e)}{e.size != null ? ` · ${formatSize(e.size)}` : ''}</span>
      </td>
      {!narrow && <td className="gh-msg">{entryMsg(e)}</td>}
      <td className="gh-date">{relTime(entryTime(e), lang)}</td>
    </tr>
  );

  const crumbs = path ? path.split('/') : [];

  const chromeEl = (
    <GitHubChrome
      repo={repo} user={user} lang={lang} repos={repos} mode={mode} token={token} demoTree={demoTree}
      themeMode={chrome.themeMode}
      onHome={chrome.onHome} onAccount={chrome.onAccount} onNotifications={chrome.onNotifications}
      onRefresh={chrome.onRefresh} onToggleTheme={chrome.onToggleTheme} onToggleLang={chrome.onToggleLang}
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
        title={t.deleteReviewDir.replace('{repo}', repo.full_name)}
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
    <section className={`gh-wrap${centered ? ' gh-centered' : ''}`}>
      {chromeEl}

      {!filesMode && !path ? (
        <>
          <div className="gh-repo-head">
            <img className="gh-avatar" src={repo.owner?.avatar_url || user.avatar_url} alt="" />
            <span className="gh-repo-name">{repo.name}</span>
            <span className={`gh-badge ${repo.private ? 'is-private' : 'is-public'}`}>
              {repo.private ? t.private : t.public}
            </span>
          </div>

          {!emptyRepo && (<div className="gh-watch-row">
            <button className={`gh-btn ${watching ? 'is-on' : ''}`} onClick={toggleWatch}>
              <Icon name="eye" size={15} /> {t.watch} <b>{watchCount}</b>
            </button>
            <button className="gh-btn gh-watch-chev" onClick={() => setMenu('watch')} aria-label={t.watchOptions}>
              <Icon name="chevronDown" size={13} />
            </button>
            <button className="gh-btn" onClick={() => window.open(`https://github.com/${repo.full_name}/fork`, '_blank')}>
              <Icon name="fork" size={15} /> {t.forkRepo} <b>{repo.forks_count || 0}</b>
            </button>
            <button className={`gh-btn gh-star-btn ${starred ? 'is-on' : ''}`} onClick={toggleStar} aria-label={t.star}>
              {starred ? <Icon name="starFilled" size={16} /> : <Icon name="star" size={16} />}
            </button>
          </div>)}

          <div className="gh-about">
            <div className="gh-about-head">
              <h4>{t.about}</h4>
              <button className="gh-icon-btn" aria-label={t.editRepoMeta} onClick={() => setMetaSheet({ description: metaDesc || '', website: metaSite || '', topics: (metaTopics || []).join(', ') })}>
                <Icon name="settings" size={17} />
              </button>
            </div>
            <p className={metaDesc ? '' : 'gh-about-empty'}>{metaDesc || t.noDescription}</p>
            {metaSite && (
              <a className="gh-about-row gh-about-link" href={metaSite} target="_blank" rel="noreferrer">
                <Icon name="link" size={15} /> {metaSite}
              </a>
            )}
            {metaTopics.length > 0 && (
              <div className="gh-topics">
                {metaTopics.map((tp) => (
                  <button key={tp} className="gh-topic" onClick={() => window.open(`https://github.com/search?q=topic:${encodeURIComponent(tp)}&type=repositories`, '_blank')}>{tp}</button>
                ))}
              </div>
            )}
            <button className="gh-about-row gh-about-link" onClick={() => window.open(`https://github.com/${repo.full_name}/pulse`, '_blank')}>
              <Icon name="activity" size={15} /> {t.activity}
            </button>
            <div className="gh-about-stats">
              <button className="gh-about-link" onClick={() => window.open(`https://github.com/${repo.full_name}/stargazers`, '_blank')}><Icon name="star" size={15} /> <b>{starCount}</b> {t.stars}</button>
              <button className="gh-about-link" onClick={() => window.open(`https://github.com/${repo.full_name}/watchers`, '_blank')}><Icon name="eye" size={15} /> <b>{watchCount}</b> {t.watching}</button>
              <button className="gh-about-link" onClick={() => window.open(`https://github.com/${repo.full_name}/network/members`, '_blank')}><Icon name="fork" size={15} /> <b>{repo.forks_count || 0}</b> {t.forks}</button>
            </div>
            {repo.language && (
              <div className="gh-about-row">
                <i className="lang-dot" style={{ background: LANG_DOT[repo.language] || '#8b949e' }} /> {repo.language}
              </div>
            )}
          </div>

          {!emptyRepo && (<>
          <div className="gh-toolbar">
            {branchBtn}
            <button className="gh-btn gh-code-btn" onClick={() => setMenu('code')}>{t.code} <Icon name="chevronDown" size={13} /></button>
            <button className="gh-btn" onClick={() => setMenu('more')} aria-label="More">•••</button>
          </div>

          <div className="gh-home-box">
            {commitBarEl}
            {loading && !hasRows && <p className="gh-loading">…</p>}
            {error && <p className="gh-error">{error}</p>}
            {goneNote && goneNote.repo === repo.full_name && path === goneNote.atPath && (
              <p className="gh-note">{t.folderGone.replace('{name}', goneNote.folder)}</p>
            )}
            {cacheNote && <p className="gh-note">{t.offlineSaved}</p>}
            {!error && (hasRows || !loading) && (
              <table className="gh-table gh-table-plain">
                <tbody>
                  {shown.map((e) => rowEl(e))}
                </tbody>
              </table>
            )}
            {!showAll && visibleCount > 10 && (
              <button className="gh-view-all" onClick={() => { setShowAll(true); setFilesMode(true); }}>{t.viewAllFiles}</button>
            )}
          </div>

          {!path && (
            <div className="gh-readme">
              <div className="gh-readme-head"><span className="gh-readme-tab">{t.readme}</span></div>
              {readme ? (
                <div className="gh-readme-body">{renderMarkdown(readme)}</div>
              ) : (
                <div className="gh-readme-empty">
                  <Icon name="home" size={40} />
                  <b>{t.addReadmeBtn}</b>
                  <p>{t.addReadmeSub}</p>
                  <button className="btn btn-ghost" onClick={() => openCreate('README.md')}>{t.addReadmeBtn}</button>
                </div>
              )}
            </div>
          )}

          <div className="gh-sections">
            <section className="gh-section">
              <h4>{t.releases}</h4>
              {homeInfo === null ? (<p className="gh-section-empty">…</p>) : homeInfo.releases.length === 0 ? (
                <>
                  <p className="gh-section-empty">{t.noReleases}</p>
                  <button className="btn btn-ghost" onClick={() => window.open(`https://github.com/${repo.full_name}/releases/new`, '_blank')}>{t.createRelease}</button>
                </>
              ) : homeInfo.releases.map((r) => (
                <button key={r.id} className="gh-release-row" onClick={() => window.open(r.html_url, '_blank')}>
                  <Icon name="tag" size={15} /> <b>{r.name || r.tag_name}</b> <small>{r.tag_name}</small>
                </button>
              ))}
            </section>
            <section className="gh-section">
              <h4>{t.packages}</h4>
              <p className="gh-section-empty">{t.noPackages}</p>
              <button className="btn btn-ghost" onClick={() => window.open(`https://github.com/${repo.full_name}/packages`, '_blank')}>{t.publishFirstPackage}</button>
            </section>
            <section className="gh-section">
              <h4>{t.contributors} {homeInfo ? `(${homeInfo.contributors.length})` : ''}</h4>
              {homeInfo && homeInfo.contributors.length > 0 && (
                <button className="gh-contrib-row" onClick={() => window.open(`https://github.com/${repo.full_name}/graphs/contributors`, '_blank')}>
                  <span className="gh-contrib-avatars">
                    {homeInfo.contributors.slice(0, 8).map((c) => (
                      <img key={c.login} className="gh-mini-avatar" src={c.avatar_url} alt={c.login} title={c.login} />
                    ))}
                  </span>
                </button>
              )}
            </section>
            <section className="gh-section">
              <h4>{t.languages}</h4>
              {homeInfo && Object.keys(homeInfo.languages).length > 0 && <LanguagesBlock languages={homeInfo.languages} />}
            </section>
          </div>
          </>)}

          {emptyRepo && (
            <div className="gh-quick">
              <h4>{t.quickSetup}</h4>
              <p className="gh-quick-text">
                {t.quickStart} <button className="gh-link-btn" onClick={() => openCreate('')}>{t.creatingNewFile}</button>
                {' '}{t.quickOr}{' '}
                <button className="gh-link-btn" onClick={() => onUpload()}>{t.uploadingExistingFile}</button>
                {'. '}
                {t.quickSetupText}
              </p>
              <div className="gh-quick-actions">
                <button className="btn btn-ghost" onClick={() => openCreate('README.md')}>{t.addReadme}</button>
                <button className="btn btn-ghost" onClick={() => openCreate('.gitignore')}>{t.addGitignore}</button>
                <button className="btn btn-ghost" onClick={() => openCreate('LICENSE')}>{t.addLicense}</button>
              </div>
              <button className="gh-about-link gh-quick-import" onClick={() => window.open('https://github.com/new/import', '_blank')}>{t.importCode}</button>
              <p className="gh-quick-text">{t.cliSetup}</p>
              <div className="gh-cli" dir="ltr">
                <pre>{`echo "# ${repo.name}" >> README.md\ngit init\ngit add README.md\ngit commit -m "first commit"\ngit branch -M ${branch || repo.default_branch || 'main'}\ngit remote add origin ${repo.html_url}.git\ngit push -u origin ${branch || repo.default_branch || 'main'}`}</pre>
                <button className="btn btn-ghost" onClick={() => { navigator.clipboard?.writeText(`${repo.html_url}.git`); toast(t.urlCopied); }}>{t.copyUrl}</button>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="gh-back-row">
            <button className="gh-back-btn" onClick={() => { if (path) goPathUser(parentDirPath(path)); else setFilesMode(false); }}>
              <Icon name="chevronLeft" size={18} /> {t.files}
            </button>
            {branchBtn}
            <span className="gh-commit-spacer" />
            <button className="gh-btn" onClick={() => setMenu('moreFiles')} aria-label="More">•••</button>
          </div>

          <div className="gh-crumb" dir="ltr">
            <button className="gh-crumb-link" onClick={() => window.open(`https://github.com/${repo.owner?.login || user.login}`, '_blank')}>
              {repo.owner?.login || user.login}
            </button>
            {' / '}
            <button className="gh-crumb-repo" onClick={() => { setPath(''); setFilesMode(false); }}>{repo.name}</button>
            {crumbs.map((c, i) => (
              <span key={i}>
                {' / '}
                <button className="gh-crumb-link" onClick={() => goPathUser(crumbs.slice(0, i + 1).join('/'))}>{c}</button>
              </span>
            ))}
            {' / '}
            <button className="gh-icon-btn gh-copy-path" aria-label="Copy path" onClick={() => { navigator.clipboard?.writeText([repo.owner?.login || user.login, repo.name, path].filter(Boolean).join('/')); toast(t.copied); }}>
              <Icon name="copy" size={16} />
            </button>
          </div>

          {commitBarEl}

          <div className="gh-table-card">
            {loading && !hasRows && <p className="gh-loading">…</p>}
            {error && <p className="gh-error">{error}</p>}
            {goneNote && goneNote.repo === repo.full_name && path === goneNote.atPath && (
              <p className="gh-note">{t.folderGone.replace('{name}', goneNote.folder)}</p>
            )}
            {cacheNote && <p className="gh-note">{t.offlineSaved}</p>}
            {!error && (hasRows || !loading) && (
              <table className="gh-table">
                <thead>
                  <tr><th>{t.name}</th>{!narrow && <th>{t.lastCommitMessage}</th>}<th>{t.lastCommitDate}</th></tr>
                </thead>
                <tbody>
                  {path && (
                    <tr className="gh-row" onClick={() => goPathUser(parentDirPath(path))}>
                      <td><div className="gh-entry"><span className="gh-folder"><Icon name="folder" size={16} /></span><span className="gh-entry-name">..</span></div></td>{!narrow && <td></td>}<td></td>
                    </tr>
                  )}
                  {shown.map((e) => rowEl(e))}
                </tbody>
              </table>
            )}
            {!showAll && visibleCount > 10 && (
              <button className="gh-view-all" onClick={() => setShowAll(true)}>{t.viewAllFiles}</button>
            )}
          </div>
        </>
      )}

      {menu === 'branches' && (
        <BranchPicker
          repo={repo} branch={branch || repo.default_branch || 'main'} lang={lang} mode={mode} token={token}
          onPick={(b) => { setMenu(null); onBranchChange(b); }}
          onClose={() => setMenu(null)} toast={toast}
        />
      )}

      {menu === 'code' && (
        <BottomSheet title={t.code} onClose={() => setMenu(null)}>
          <p className="sheet-text">HTTPS</p>
          <div className="clone-row">
            <code>{repo.html_url}.git</code>
            <button className="btn btn-ghost" onClick={() => { navigator.clipboard?.writeText(`${repo.html_url}.git`); toast(t.urlCopied); }}>{t.copyUrl}</button>
          </div>
          <div className="sheet-actions">
            <button className="btn btn-ghost" disabled={downloadingZip} onClick={async () => {
              // Download ZIP stays IN the app: the codeload URL is fetched
              // as a blob (token in the header) and downloaded with an
              // anchor — never window.open, which sends the user out to
              // the system browser. "Open on GitHub" below stays external
              // (it is an external link by nature).
              setDownloadingZip(true);
              try {
                await downloadRepoZip({ mode, token, repo, branch: branch || repo.default_branch || 'main', demoTree });
                setMenu(null);
                toast(t.zipDownloaded);
              } catch (e) {
                toast(String(e.message || e));
              } finally {
                setDownloadingZip(false);
              }
            }}>{downloadingZip ? t.downloadingZip : t.downloadZip}</button>
            <button className="btn btn-primary" onClick={() => { setMenu(null); window.open(repo.html_url, '_blank'); }}>{t.openOnGithub}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'more' && (
        <BottomSheet title={t.more} onClose={() => setMenu(null)}>
          <div className="menu-list">
            <button onClick={() => { setMenu(null); setMenu('branches'); }}><Icon name="branch" size={16} /> {t.branches}</button>
            <button onClick={() => { setMenu(null); setMenu('tags'); }}><Icon name="tag" size={16} /> {t.tags}</button>
            <button onClick={() => { setMenu(null); chrome.onFinder && chrome.onFinder(); }}><Icon name="search" size={16} /> {t.goToFile}</button>
            <button onClick={() => { setMenu(null); openCreate(''); }}><Icon name="filePlus" size={16} /> {t.createNewFile}</button>
            <button onClick={() => { setMenu(null); chrome.onUploadForm && chrome.onUploadForm(); }}><Icon name="upload" size={16} /> {t.uploadFile}</button>
            <button onClick={() => { setMenu(null); chrome.onSettings && chrome.onSettings(); }}><Icon name="settings" size={16} /> {t.repoSettings}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'moreFiles' && (
        <BottomSheet title={t.more} onClose={() => setMenu(null)}>
          <div className="menu-list">
            <button onClick={() => { setMenu(null); openCreate(''); }}><Icon name="filePlus" size={16} /> {t.createNewFile}</button>
            <button onClick={() => { setMenu(null); chrome.onUploadForm && chrome.onUploadForm(); }}><Icon name="upload" size={16} /> {t.uploadFiles}</button>
            <button onClick={() => { navigator.clipboard?.writeText(path || ''); setMenu(null); toast(t.copied); }}><Icon name="copy" size={16} /> {t.copyPath}</button>
            <button onClick={() => { setMenu(null); copyPermalink(false, path); }}><Icon name="link" size={16} /> {t.copyPermalink}</button>
            {path && (
              <button className="danger-text" onClick={openDeleteReview}><Icon name="trash" size={16} /> {t.deleteDirectory}</button>
            )}
          </div>
          <h4 className="sheet-sub">{t.viewOptions}</h4>
          <div className="menu-list">
            <button onClick={() => setCentered((v) => !v)}>
              <Icon name="centerContent" size={16} /> {t.centerContent}
              {centered ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
            </button>
          </div>
        </BottomSheet>
      )}

      {menu === 'commit' && (
        <BottomSheet title={t.commitHistory} onClose={() => setMenu(null)}>
          <div className="menu-list">
            <button onClick={() => { setMenu(null); if (latestCommit?.sha) window.open(`https://github.com/${repo.full_name}/commit/${latestCommit.sha}`, '_blank'); }}>
              <Icon name="external" size={16} /> {t.openCommitDetails}
            </button>
            <button onClick={() => { setMenu('history'); }}>
              <Icon name="history" size={16} /> {t.viewCommitHistory}
            </button>
            <button onClick={() => { navigator.clipboard?.writeText(`https://github.com/${repo.full_name}/commits/${branch || repo.default_branch || 'main'}`); setMenu(null); toast(t.copied); }}>
              <Icon name="link" size={16} /> {t.copyCommitUrl}
            </button>
          </div>
        </BottomSheet>
      )}

      {menu === 'history' && (
        <BottomSheet title={t.history} onClose={() => setMenu(null)}>
          <div className="pick-list">
            {mode === 'real' && commits === null && <p className="sheet-text">…</p>}
            {mode === 'real' && commits !== null && commits.length === 0 && <p className="sheet-text">{t.noCommits}</p>}
            {(mode === 'real' ? (commits || []) : DEMO_COMMITS).map((c, i) => (
              <div key={c.sha || i} className="history-row">
                <img className="gh-mini-avatar" src={c.avatar || repo.owner?.avatar_url || user.avatar_url} alt="" />
                <div>
                  <div>{c.message}</div>
                  <small>{c.author} · {c.minutesAgo != null ? relTime(new Date(Date.now() - c.minutesAgo * 60000), lang) : ''}</small>
                </div>
              </div>
            ))}
          </div>
        </BottomSheet>
      )}

      {menu === 'watch' && (
        <BottomSheet title={t.watchOptions} onClose={() => setMenu(null)}>
          <div className="menu-list">
            <button onClick={() => { setMenu(null); toggleWatch(); }}>
              <Icon name="eye" size={16} /> {watching ? t.watching : t.watch}
              {watching ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
            </button>
            <button onClick={() => { setMenu(null); if (watching) toggleWatch(); }}>
              <Icon name="eyeOff" size={16} /> {t.unwatch}
              {!watching ? (<span className="pick-check"><Icon name="check" size={15} /></span>) : ''}
            </button>
            <button onClick={() => { setMenu(null); window.open(`https://github.com/${repo.full_name}/watchers`, '_blank'); }}>
              <Icon name="external" size={16} /> {t.viewWatchers}
            </button>
          </div>
        </BottomSheet>
      )}

      {menu === 'tags' && (
        <BottomSheet title={t.tags} onClose={() => setMenu(null)}>
          <div className="pick-list">
            {tags === null && <p className="sheet-text">…</p>}
            {tags !== null && tags.length === 0 && <p className="sheet-text">{t.noTags}</p>}
            {(tags || []).map((tg) => (
              <button key={tg.name} className="pick-item" onClick={() => window.open(`https://github.com/${repo.full_name}/releases/tag/${encodeURIComponent(tg.name)}`, '_blank')}>
                <Icon name="tag" size={15} /> {tg.name}
              </button>
            ))}
          </div>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => { setMenu(null); window.open(`https://github.com/${repo.full_name}/tags`, '_blank'); }}>{t.viewAllTags}</button>
          </div>
        </BottomSheet>
      )}

      {menu === 'create' && (
        <BottomSheet title={t.createFile} onClose={() => setMenu(null)} wide>
          {/* GitHub's breadcrumb: repo / [Name your file…] in main */}
          <div className="gh-create-crumb" dir="ltr">
            <span className="gh-crumb-repo">{repo.name}</span>
            {' / '}
            <input
              className="gh-create-name"
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              placeholder={t.nameYourFile}
              dir="ltr"
            />
            {' '}{t.inBranch} <b>{branch || repo.default_branch || 'main'}</b>
          </div>
          <div className="gh-create-tabs">
            <div className="seg">
              <button className={createTab === 'edit' ? 'seg-active' : ''} onClick={() => setCreateTab('edit')}>{t.editTab}</button>
              <button className={createTab === 'preview' ? 'seg-active' : ''} onClick={() => setCreateTab('preview')}>{t.previewTab}</button>
            </div>
            <span className="gh-commit-spacer" />
            <select className="gh-mini-select" value={indentKind} onChange={(e) => setIndentKind(e.target.value)} aria-label={t.spaces}>
              <option value="spaces">{t.spaces}</option>
              <option value="tabs">{t.tabs}</option>
            </select>
            <select className="gh-mini-select" value={indentSize} onChange={(e) => setIndentSize(Number(e.target.value))} aria-label={t.indentSize}>
              {[2, 4, 8].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
            <select className="gh-mini-select" value={wrapMode} onChange={(e) => setWrapMode(e.target.value)} aria-label={t.noWrap}>
              <option value="nowrap">{t.noWrap}</option>
              <option value="wrap">{t.softWrap}</option>
            </select>
          </div>
          {createTab === 'edit' ? (
            <textarea
              className="input mono-area gh-create-editor"
              value={createText}
              onChange={(e) => setCreateText(e.target.value)}
              onKeyDown={onEditorKeyDown}
              rows={10}
              dir="ltr"
              placeholder={t.enterFileContents}
              wrap={wrapMode === 'wrap' ? 'soft' : 'off'}
              style={{ tabSize: indentSize }}
            />
          ) : (
            <div className="gh-create-preview">
              {createName.toLowerCase().endsWith('.md') || createText.startsWith('#')
                ? renderMarkdown(createText || `# ${createName || t.createFile}`)
                : <pre dir="ltr">{createText || t.enterFileContents}</pre>}
            </div>
          )}
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setMenu(null)}>{t.cancelChanges}</button>
            <button className="btn btn-create-repo" onClick={openCommitSheet} disabled={!createName.trim()}>
              {t.commitChanges}
            </button>
          </div>
        </BottomSheet>
      )}

      {commitSheet && (
        <BottomSheet title={t.commitChanges} onClose={() => { if (!committing) setCommitSheet(false); }}>
          <label className="field">
            <span>{t.commitSummary}</span>
            <input className="input" value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} dir="ltr" />
          </label>
          <label className="field">
            <span>{t.commitDescription}</span>
            <textarea className="input" value={commitDesc} onChange={(e) => setCommitDesc(e.target.value)} rows={2} />
          </label>
          <div className="gh-radio-group" role="radiogroup">
            <label className="gh-radio">
              <input type="radio" checked={commitTarget === 'direct'} onChange={() => setCommitTarget('direct')} />
              <span>{t.commitDirectly.replace('{branch}', branch || repo.default_branch || 'main')}</span>
            </label>
            <label className="gh-radio">
              <input type="radio" checked={commitTarget === 'branch'} onChange={() => setCommitTarget('branch')} />
              <span>{t.commitNewBranch}</span>
            </label>
            {commitTarget === 'branch' && (
              <input className="input" value={commitBranchName} onChange={(e) => setCommitBranchName(e.target.value)} placeholder={t.newBranchName} dir="ltr" />
            )}
          </div>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setCommitSheet(false)}>{t.cancel}</button>
            <button className="btn btn-create-repo" onClick={createFile} disabled={committing || !createName.trim()}>
              {committing ? '…' : t.commitChanges.replace('…', '')}
            </button>
          </div>
        </BottomSheet>
      )}

      {metaSheet && (
        <BottomSheet title={t.editRepoMeta} onClose={() => { if (!savingMeta) setMetaSheet(null); }}>
          <label className="sheet-sub">{t.description}</label>
          <input className="input" value={metaSheet.description} onChange={(e) => setMetaSheet({ ...metaSheet, description: e.target.value })} />
          <label className="sheet-sub">{t.website}</label>
          <input className="input" value={metaSheet.website} onChange={(e) => setMetaSheet({ ...metaSheet, website: e.target.value })} placeholder="https://…" dir="ltr" />
          <label className="sheet-sub">{t.topics}</label>
          <input className="input" value={metaSheet.topics} onChange={(e) => setMetaSheet({ ...metaSheet, topics: e.target.value })} placeholder="react, api, tools" dir="ltr" />
          <p className="sheet-text">{t.topicsHint}</p>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setMetaSheet(null)}>{t.cancel}</button>
            <button className="btn btn-primary" onClick={saveMeta} disabled={savingMeta}>{savingMeta ? '…' : t.saveDetails}</button>
          </div>
        </BottomSheet>
      )}
    </section>
  );
}

// Languages section: coloured share bar + per-language percentages,
// exactly like GitHub's Languages panel (e.g. "Procfile 100%").
function LanguagesBlock({ languages }) {
  const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
  const sorted = Object.entries(languages).sort((a, b) => b[1] - a[1]).slice(0, 6);
  return (
    <div>
      <div className="gh-lang-bar">
        {sorted.map(([name, bytes]) => (
          <span key={name} style={{ width: `${(bytes / total) * 100}%`, background: LANG_DOT[name] || '#8b949e' }} />
        ))}
      </div>
      <div className="gh-lang-list">
        {sorted.map(([name, bytes]) => {
          const pct = (bytes / total) * 100;
          return (
            <div key={name} className="gh-lang-row">
              <i className="lang-dot" style={{ background: LANG_DOT[name] || '#8b949e' }} /> {name}
              <span>{pct >= 99.5 ? '100%' : `${pct.toFixed(1)}%`}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Minimal Markdown rendering for README preview (#, ##, ###, lists, `code`).
export function renderMarkdown(text) {
  const lines = text.split('\n');
  const out = [];
  let list = [];
  const flush = () => {
    if (list.length) { out.push(<ul key={`ul-${out.length}`}>{list.map((li, i) => <li key={i}>{li}</li>)}</ul>); list = []; }
  };
  lines.forEach((line, i) => {
    if (line.startsWith('### ')) { flush(); out.push(<h3 key={i}>{line.slice(4)}</h3>); }
    else if (line.startsWith('## ')) { flush(); out.push(<h2 key={i}>{line.slice(3)}</h2>); }
    else if (line.startsWith('# ')) { flush(); out.push(<h1 key={i}>{line.slice(2)}</h1>); }
    else if (line.startsWith('- ')) { list.push(line.slice(2)); }
    else if (line.trim() === '') { flush(); }
    else { flush(); out.push(<p key={i}>{inlineCode(line)}</p>); }
  });
  flush();
  return out;
}

function inlineCode(line) {
  const parts = line.split(/(`[^`]+`)/g);
  return parts.map((p, i) => p.startsWith('`') ? <code key={i}>{p.slice(1, -1)}</code> : p);
}
