import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { STR } from './i18n';
import { DEMO_REPOS, DEMO_USER, demoTree } from './demo';
import {
  deleteRepo, errorText, extractZip, getUser, insertIntoDemo,
  listRepos, patchVisibility, putFile, readUploadFile, getRepo,
  setAuthSessionId, newAuthSessionId, getAuthSessionId,
} from './github';
import Repos from './components/Repos';
import RepoFiles from './components/RepoFiles';
import FileViewer from './components/FileViewer';
import CreateRepo from './components/CreateRepo';
import UploadCentre from './components/UploadCentre';
import Account from './components/Account';
import Issues from './components/Issues';
import Notifications from './components/Notifications';
import FileFinder from './components/FileFinder';
import UploadForm from './components/UploadForm';
import RepoSettings from './components/RepoSettings';
import { BottomSheet } from './components/Sheets';
import { Icon } from './icons';
import { loadQueues, saveQueues, queueKey, visibleQueues } from './pendingStore';
import { createSyncEngine } from './sync/SyncEngine';
import { clearSyncCache, setCacheOwnerId } from './storage/repoCache';

const PREFS_KEY = 'ghm.prefs.v1';
const AUTH_KEY = 'ghm.auth.v1';
const PLACE_KEY = 'gm_place_v1';

const DEFAULT_PREFS = { lang: 'en', themeMode: 'auto', accent: 'blue', tabSize: 4, mdMono: false };

function loadPrefs() {
  // Sanitise stored prefs: unknown values fall back to the defaults
  // (English, auto theme, blue accent) instead of ever producing an
  // Arabic login or an orange button on a fresh entry.
  const fallback = { ...DEFAULT_PREFS };
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { stored = {}; }
  const prefs = {
    lang: stored.lang === 'ar' || stored.lang === 'en' ? stored.lang : 'en',
    themeMode: ['auto', 'light', 'dark'].includes(stored.themeMode) ? stored.themeMode : 'auto',
    accent: ['blue', 'green', 'orange', 'pink', 'purple'].includes(stored.accent) ? stored.accent : 'blue',
    tabSize: [2, 4, 8].includes(stored.tabSize) ? stored.tabSize : 4,
    mdMono: stored.mdMono === true,
  };
  // No saved token (logged out / first entry): the login screen must
  // always open in English, whatever language was stored before.
  try {
    if (!localStorage.getItem(AUTH_KEY)) prefs.lang = 'en';
  } catch { /* ignore */ }
  return prefs;
}
function loadPlace() {
  try { return JSON.parse(sessionStorage.getItem(PLACE_KEY)) || null; } catch { return null; }
}

// Display hint for the stored token on the Account screen: the token
// type prefix + last 4 characters ONLY (e.g. "ghp_…10zM"). The full
// token is never rendered, logged or stored anywhere else — this is
// only so the user can check the app holds the token she pasted.
function tokenHintFor(token) {
  if (!token) return null;
  const prefix = token.startsWith('ghp_') ? 'ghp_' : token.startsWith('github_pat_') ? 'github_pat_' : '';
  return `${prefix}…${token.slice(-4)}`;
}

const ACCENT_MAP = {
  blue: { base: '#0a84ff', strong: '#0066d6', soft: '#dceeff', ink: '#0057b8' },
  green: { base: '#30d158', strong: '#22b455', soft: '#dcf5e3', ink: '#157a2e' },
  orange: { base: '#ff9f0a', strong: '#f58a00', soft: '#ffecd4', ink: '#9a5b00' },
  pink: { base: '#ff375f', strong: '#f72c5b', soft: '#ffe0e7', ink: '#b3123a' },
  purple: { base: '#bf5af2', strong: '#8e4de8', soft: '#f0e2fd', ink: '#6a1fb0' },
};

export default function App() {
  const [prefs, setPrefs] = useState(loadPrefs);
  const lang = prefs.lang;
  const t = STR[lang];
  const [screen, setScreen] = useState('launcher'); // launcher | login | app
  const [mode, setMode] = useState('demo'); // demo | real
  const [token, setToken] = useState(null);
  const [user, setUser] = useState(null);
  const [repos, setRepos] = useState([]);
  const [reposLoaded, setReposLoaded] = useState(false);
  const [tab, setTab] = useState('home'); // home | files | upload | account
  const [repo, setRepo] = useState(null);
  const [repoPath, setRepoPath] = useState('');
  const [branch, setBranch] = useState('main');
  const [filesTick, setFilesTick] = useState(0);
  // Round 33 (B) — SyncEngine: the app watches the open repo+branch
  // and updates the list by itself when GitHub changes (no manual
  // Refresh). syncTick bumps the RepoFiles reload; viewerReloadTick
  // re-fetches an open file (never while editing — then syncNotice
  // offers reload / keep editing instead).
  const [syncStatus, setSyncStatus] = useState('idle');
  // Round 35: the engine's last-check / last-sync times + latency,
  // from onStatus's info object — GitHubChrome renders them under
  // the sync pill.
  const [syncInfo, setSyncInfo] = useState({ lastSyncAt: null, lastCheckAt: null, latencyMs: null });
  const [syncTick, setSyncTick] = useState(0);
  const [viewerReloadTick, setViewerReloadTick] = useState(0);
  const [syncNotice, setSyncNotice] = useState(null); // { head, path } — a newer version arrived while editing
  // Round 34 (4): the last external change the UI has not confirmed
  // yet — { repo, branch, head, generation }. confirmSyncApplied
  // (below) hands it to the engine once the list/file reload for it
  // SUCCEEDS.
  const pendingSyncHeadRef = useRef(null);
  // Round 35.2 — state mirror of pendingSyncHeadRef: FileViewer needs
  // to know a head is pending even after the notice is dismissed (a
  // ref alone never re-renders). Set/cleared in exactly the same
  // places as the ref (onExternalChange, confirmSyncApplied, and a
  // head-moving save in notifyLocalWrite).
  const [pendingHead, setPendingHead] = useState(null);
  // Round 35.1 — the newer-version notice the user already dismissed
  // for one head ("Keep editing"): { path, head } or null. The engine
  // keeps re-firing the change event while the head is unconfirmed,
  // so without this the notice returned on the next poll (~25s) even
  // though the user chose to keep editing (ChatGPT V35 review,
  // issue 3 — verified true in code). Cleared on Reload, on a
  // head-moving save, on a new head, on confirm, and on file change.
  const acknowledgedRef = useRef(null);
  const syncRef = useRef(null);
  const viewerEditingRef = useRef(false);
  const syncStateRef = useRef({ openFile: null, viewerEditing: false });
  const [openFile, setOpenFile] = useState(null);
  // Paths deleted in the current repo, hidden OPTIMISTICALLY until a
  // fresh fetch confirms them gone (round 19). The list reload right
  // after a delete can still show the deleted row: the ref move has
  // just landed and the read can lag it by a second or two, so the row
  // lingered until a manual Refresh. Hiding the known-deleted paths
  // makes the entry disappear immediately; RepoFiles drops a path from
  // this list as soon as a fresh fetch no longer contains it.
  const [hiddenPaths, setHiddenPaths] = useState([]);
  // Paths just CREATED in the current repo (create folder), shown
  // OPTIMISTICALLY until a fresh fetch confirms them (round 20) —
  // the mirror of hiddenPaths above. Each entry carries its repo so
  // a row created in one repo can never leak into another repo's
  // list. RepoFiles merges them into the visible list and drops one
  // as soon as a fetch contains it.
  const [optimisticPaths, setOptimisticPaths] = useState([]);
  const [showCreateRepo, setShowCreateRepo] = useState(false);
  // GitHub-exact sub-screens inside a repo (issues / pulls / notifications /
  // settings / file finder / upload form). null = the repo home / file list.
  const [ghView, setGhView] = useState(null);
  const [view, setView] = useState('grid');
  const [filter, setFilter] = useState('all');
  // Round 33 (A1) — per-destination upload queues: [{ dest, files,
  // status, errors }], one queue per owner/repo + branch + basePath.
  // The old single pending+pendingDest let staging in repo B/dev
  // re-route files staged for repo A/main. Each queue keeps its own
  // dest, frozen at staging time; the active queue is the one the
  // Upload Centre shows. Queues persist in IndexedDB (pendingStore).
  const [queues, setQueues] = useState([]);
  const [activeQueueKey, setActiveQueueKey] = useState(null);
  const [pendingLoaded, setPendingLoaded] = useState(false);
  // Round 35.3.1 — the queues the CURRENT account may see. The
  // stored state keeps EVERY account's queues (they must survive
  // logout/login so A gets them back on return), but the badge, the
  // active queue (which drives the Upload Centre's repo context
  // below) and the list handed to UploadCentre are the visible ones
  // only — otherwise account B logging in would see A's badge count
  // and open Upload against A's repo with B's token.
  const visible = useMemo(() => visibleQueues(queues, user), [queues, user]);
  const activeQueue = visible.find((q) => queueKey(q.dest) === activeQueueKey) || visible[0] || null;
  const pendingCount = visible.reduce((n, q) => n + q.files.length, 0);
  const [uploadCount, setUploadCount] = useState(0);
  const [sheet, setSheet] = useState(null); // clock | calendar | settings | add | createFolder
  const [toastMsg, setToastMsg] = useState('');
  const [now, setNow] = useState(new Date());
  const [telegramUser, setTelegramUser] = useState(null);
  // Round 35.3 — the raw Telegram initData string, kept in a ref
  // (never in state, never logged): it is sent as the
  // X-Telegram-Init-Data header on the prefs/uploads calls so the
  // server can verify the session and use the SIGNED user id
  // (server.js requireTelegramSession). Empty outside Telegram.
  const initDataRef = useRef(null);
  const [trees, setTrees] = useState(() => ({ 'aaa4444a44-beep/aaa4444a44-beep': demoTree() }));
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [feat, setFeat] = useState(null); // folder | uploadFolder | zip | extractZip | null
  const tokenInputRef = useRef(null);
  const [showToken, setShowToken] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const zipInputRef = useRef(null);
  const [zipMode, setZipMode] = useState('zip'); // zip | extract
  const [folderName, setFolderName] = useState('');
  const [folderMsg, setFolderMsg] = useState('');

  const toast = useCallback((msg) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg(''), 2600);
  }, []);

  // ---- clock (Dynamic Island + launcher clock) ----
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 15000);
    return () => window.clearInterval(id);
  }, []);

  // Keep the engine callback's view of the open file / editing state
  // fresh without re-creating the engine on every render.
  useEffect(() => {
    syncStateRef.current = { openFile, viewerEditing: viewerEditingRef.current };
  });
  // A newer-version notice belongs to the file it was raised for —
  // opening another file clears it (and any dismissal recorded for it).
  useEffect(() => { setSyncNotice(null); acknowledgedRef.current = null; }, [openFile?.path]);

  // ---- SyncEngine (round 33 B) ----
  // Watches the OPEN repo+branch only. An external HEAD change bumps
  // syncTick (the list re-reads itself) — or, with a file open,
  // re-fetches the file, unless the user is editing it (then the
  // notice offers reload / keep editing instead of replacing text).
  useEffect(() => {
    if (mode !== 'real' || !token || !repo) {
      if (syncRef.current) { syncRef.current.stop(); syncRef.current = null; }
      setSyncStatus('idle');
      return;
    }
    const engine = createSyncEngine({
      token,
      // Round 35: onStatus also carries the info object (last check /
      // last sync times, latency) — stored so GitHubChrome can render
      // the last-sync line under the pill.
      onStatus: (s, info) => {
        setSyncStatus(s);
        if (info) setSyncInfo({ lastSyncAt: info.lastSyncAt ?? null, lastCheckAt: info.lastCheckAt ?? null, latencyMs: info.latencyMs ?? null });
      },
      onExternalChange: ({ repo: r, branch: b, head, generation }) => {
        if (r !== repo.full_name) return;
        // Round 34 (4) / 35: remember the observed change (repo +
        // branch + head + generation) until a reload confirms it
        // (confirmSyncApplied, called by RepoFiles / FileViewer after
        // their reload succeeds).
        pendingSyncHeadRef.current = { repo: r, branch: b, head, generation };
        // Round 35.2: mirror into state so FileViewer can gate its
        // cancel reload on the pending head (a ref never re-renders).
        setPendingHead({ repo: r, branch: b, head, generation });
        const { openFile: of, viewerEditing } = syncStateRef.current;
        if (of) {
          // Round 35.1: never re-show a notice the user already
          // dismissed for THIS head on THIS file — the engine re-fires
          // the event every poll while the head is unconfirmed. A
          // different head (or file) still shows its own notice.
          if (viewerEditing) {
            const ack = acknowledgedRef.current;
            if (!(ack && ack.path === of.path && ack.head === head)) setSyncNotice({ head, path: of.path });
          }
          else { setViewerReloadTick((x) => x + 1); setFilesTick((x) => x + 1); }
        } else {
          setSyncTick((x) => x + 1);
        }
      },
    });
    syncRef.current = engine;
    // Round 35: await hydration before starting — the first check
    // must not run before the cached head has loaded (the old code
    // started immediately and the first check could run on a null
    // head, then get overwritten by the stale cached one).
    let cancelled = false;
    engine.setTarget(repo.full_name, branch, repoPath).then(() => { if (!cancelled) engine.start(); });
    return () => { cancelled = true; engine.stop(); syncRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, token, repo?.full_name]);

  // Folder / branch navigation re-points the engine's target.
  // Round 35.3: the engine watches repo+branch ONLY (the path is
  // stored but never used by check()), so a folder navigation must
  // NOT re-run setTarget — it bumped the generation, cleared the
  // pending head and re-read the IndexedDB meta on EVERY folder
  // open (ChatGPT V35.2 review — verified true in code). Branch
  // changes still re-target (and abort the stale HEAD check via the
  // per-generation AbortController). The mount effect above handles
  // repo switches.
  useEffect(() => {
    if (syncRef.current && repo) syncRef.current.setTarget(repo.full_name, branch, repoPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branch]);

  // Round 35: notifyLocalWrite is a pass-through — callers pass the
  // write's expected head SHA (or nothing for a plain check). The old
  // filesTick → notifyLocalWrite effect is DELETED: filesTick also
  // bumps on non-write events (the external-change handler itself,
  // manual refresh, opening the Files tab), and each bump armed the
  // suppressor, hiding the next real GitHub change (round-34 live
  // tests 4+5). The filesTick bumps themselves stay — they drive list
  // reloads; only the link to notifyLocalWrite goes.
  const notifyLocalWrite = useCallback((arg) => {
    // Round 35.1: a write that MOVES the head supersedes any pending
    // head the user dismissed the notice for — the dismissal can never
    // legitimately suppress a notice for it again. Only a call
    // carrying a confirmed expected SHA for the CURRENT repo+branch
    // clears it; a bare re-check (no SHA) leaves it alone.
    if (arg && typeof arg === 'object' && typeof arg.expectedHeadSha === 'string' && arg.expectedHeadSha && repo
      && (arg.repo == null || arg.repo === repo.full_name) && (arg.branch == null || arg.branch === branch)) {
      acknowledgedRef.current = null;
      // Round 35.2: our own write supersedes the pending external
      // head — the engine adopts the expected head, so nothing is
      // pending for a later Cancel to reload. Keep the ref and the
      // state mirror in agreement.
      pendingSyncHeadRef.current = null;
      setPendingHead(null);
    }
    if (syncRef.current) syncRef.current.notifyLocalWrite(arg);
  }, [repo?.full_name, branch]);

  // Round 34 (4): the list/file reload for an external change
  // SUCCEEDED — tell the engine the head is APPLIED, so the pill goes
  // back to 'synced' and the next 304 stays silent instead of
  // re-firing the change. Until this runs, every poll re-fires the
  // event and the reload retries. Round 35: the stored object is
  // { repo, branch, head, generation }, so the confirmation is bound
  // to the target it was observed on.
  // Round 35.3 — confirm SNAPSHOT (ChatGPT V35.2 review — verified
  // true in code): the reload call sites pass the sync event they
  // loaded for ({ repo, branch, head, generation }) through
  // onSyncApplied(event); the confirm is AWAITED, and the pending
  // ref/state is cleared ONLY when the engine accepts it (confirmApplied
  // returns true) — and only for the matching event. The old code
  // fired-and-forgot confirmApplied and cleared the ref immediately,
  // so a reload for head A could confirm a newer head B. No event
  // (older callers) falls back to the ref. A failed confirm leaves
  // the pending head in place: the next poll re-fires the change
  // and the reload retries, as before.
  const confirmSyncApplied = useCallback(async (event) => {
    const obj = (event && typeof event === 'object' && event.head) ? event : pendingSyncHeadRef.current;
    if (!obj || !syncRef.current) return false;
    let ok = false;
    try { ok = await syncRef.current.confirmApplied(obj); } catch { ok = false; }
    if (!ok) return false;
    // Clear only the matching pending head — a newer one observed
    // while this reload ran must survive.
    if (pendingSyncHeadRef.current && pendingSyncHeadRef.current.head === obj.head
      && pendingSyncHeadRef.current.repo === obj.repo && pendingSyncHeadRef.current.branch === obj.branch) {
      pendingSyncHeadRef.current = null;
      setPendingHead(null);
    }
    // Round 35.1: the head is applied now — a dismissal recorded for
    // it is moot (the notice can never legitimately re-fire for it).
    acknowledgedRef.current = null;
    return true;
  }, []);

  // ---- apply prefs to the document (pre-paint defaults are in prefs) ----
  useEffect(() => {
    const root = document.documentElement;
    root.lang = lang;
    root.dir = lang === 'ar' ? 'rtl' : 'ltr';
    const dark = prefs.themeMode === 'dark'
      || (prefs.themeMode === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.setAttribute('data-accent', prefs.accent);
    const a = ACCENT_MAP[prefs.accent] || ACCENT_MAP.blue;
    root.style.setProperty('--amber', a.base);
    root.style.setProperty('--amber-strong', a.strong);
    root.style.setProperty('--amber-soft', a.soft);
    root.style.setProperty('--amber-ink', a.ink);
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  }, [prefs, lang]);

  // ---- Staged upload queues: SAVED, not just kept in memory. ----
  // Restore the queues saved by an earlier session so leaving Upload
  // and coming back — even after a reload — shows the same staged
  // files, grouped by destination. An old single-queue save migrates
  // to one queue (pendingStore). Until the restore finishes, nothing
  // is persisted.
  useEffect(() => {
    let alive = true;
    loadQueues().then((saved) => {
      if (!alive) return;
      setQueues(saved);
      if (saved.length) setActiveQueueKey(queueKey(saved[0].dest));
      setPendingLoaded(true);
    }).catch(() => { if (alive) setPendingLoaded(true); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!pendingLoaded) return;
    saveQueues(queues);
  }, [queues, pendingLoaded]);

  // Follow system theme changes while in Auto mode.
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setPrefs((p) => ({ ...p }));
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const setLang = (l) => setPrefs((p) => ({ ...p, lang: l }));
  const setThemeMode = (m) => setPrefs((p) => ({ ...p, themeMode: m }));
  const setAccent = (a) => setPrefs((p) => ({ ...p, accent: a }));
  const setTabSize = (n) => setPrefs((p) => ({ ...p, tabSize: n }));
  const setMdMono = (v) => setPrefs((p) => ({ ...p, mdMono: v }));

  // ---- Telegram Mini App: verify initData server-side, sync prefs ----
  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (!tg) return;
    tg.ready();
    tg.expand();
    const initData = tg.initData;
    if (!initData) return;
    // Round 35.3: keep the raw initData for the prefs/uploads calls
    // below (X-Telegram-Init-Data header) — the server verifies the
    // session and uses the SIGNED user id, ignoring any id in the
    // URL/body. The string itself is never logged or stored.
    initDataRef.current = initData;
    fetch('/api/telegram/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data?.ok || !data.user) return;
        setTelegramUser(data.user);
        return fetch(`/api/prefs/${data.user.id}`, { headers: initDataRef.current ? { 'X-Telegram-Init-Data': initDataRef.current } : {} }).then((r) => r.json()).then((p) => {
          if (p?.prefs && !localStorage.getItem(PREFS_KEY)) {
            // Restore theme and accent ONLY. Language always starts in
            // English (required default on first entry and after logout);
            // a stored Arabic preference must never flip the login
            // screen to Arabic by itself.
            setPrefs({
              lang: 'en',
              themeMode: p.prefs.theme_mode || 'auto',
              accent: p.prefs.accent || 'blue',
            });
          }
        }).catch(() => {});
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist prefs to the server (non-secret only) when a Telegram user is known.
  // Round 35.3: the initData header lets the server verify the
  // session and use the SIGNED user id (the URL id is ignored there).
  // A failed/ignored call changes nothing — prefs stay local.
  useEffect(() => {
    if (!telegramUser) return;
    fetch(`/api/prefs/${telegramUser.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(initDataRef.current ? { 'X-Telegram-Init-Data': initDataRef.current } : {}) },
      body: JSON.stringify({ lang: prefs.lang, theme_mode: prefs.themeMode, accent: prefs.accent }),
    }).catch(() => {});
  }, [prefs, telegramUser]);

  // ---- session restore: token + exact place after a reload ----
  useEffect(() => {
    const saved = loadPlace();
    let auth = null;
    try { auth = JSON.parse(localStorage.getItem(AUTH_KEY)); } catch { auth = null; }
    if (auth?.token) {
      // Round 17 — stale-restore guard. ROOT CAUSE of the "app sends
      // the wrong token" writes (proven token writes fine outside the
      // app, yet the app 404s on writes): this promise can resolve
      // AFTER the user has logged out and back in with a NEW token.
      // Without the check below, the late resolution would call
      // enterApp with the OLD token and silently clobber the fresh
      // login — reads still work while every write fails with a
      // misleading "cannot write" error. The stored token is the
      // single source of truth: only honour this resolution while
      // localStorage still holds exactly the token we validated.
      // The same guard on the catch branch stops a stale failure
      // from wiping a FRESH login's token and kicking the user out.
      const restoringToken = auth.token;
      const stillCurrent = () => {
        try { return JSON.parse(localStorage.getItem(AUTH_KEY))?.token === restoringToken; } catch { return false; }
      };
      getUser(auth.token).then((u) => {
        if (!stillCurrent()) return; // a newer login already replaced it
        enterApp('real', auth.token, u, saved);
      }).catch((e) => {
        if (!stillCurrent()) return; // a newer login already replaced it — never wipe it
        // The saved token is dead (expired/invalid): clear it and tell
        // the user on the login screen why they are back here, instead
        // of silently dropping them at login.
        localStorage.removeItem(AUTH_KEY);
        setLoginError(errorText(e, t, ''));
        setScreen('login');
      });
    } else if (saved?.mode === 'app') {
      // Demo session restore.
      enterApp('demo', null, DEMO_USER, saved);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const savePlace = useCallback((place) => {
    try { sessionStorage.setItem(PLACE_KEY, JSON.stringify(place)); } catch { /* ignore */ }
  }, []);

  const enterApp = useCallback((nextMode, nextToken, nextUser, place) => {
    setMode(nextMode);
    setToken(nextToken);
    setUser(nextUser);
    // Round 35.3 — a fresh auth session on every real-mode login:
    // in-flight GET dedup and the in-memory ETag map are scoped to
    // it, so a request started under the old token can never hand
    // its result to the new login. (Never the token itself — the id
    // is a random UUID.)
    if (nextMode === 'real') {
      setAuthSessionId(newAuthSessionId());
      // Round 35.3.1 — the sync/file cache is scoped to this GitHub
      // account from here on (repoCache owner id): the next login
      // reads its own entries, never the previous account's.
      setCacheOwnerId(nextUser?.id ?? null);
    } else {
      setCacheOwnerId(null);
    }
    if (nextMode === 'demo') {
      setRepos(DEMO_REPOS);
      setReposLoaded(true);
    } else {
      // Round 19: the saved place is restored ONLY against the fetched
      // repo list. The old code restored from a hard-coded empty list
      // in real mode (a no-op), and an unrestored stale file place
      // (e.g. a file from a repo that has since vanished) could leave
      // a viewer open on a file that does not belong to the current
      // repo — the "Delete target not found: Scs-main/bot.py" review.
      // The repo AND the file are restored together, and only when the
      // repo is really in the account's list.
      // Round 35.3.1 — stale-result guard (ChatGPT V35.3 review,
      // §3a, verified true): this .then used to set the repo list
      // unconditionally, so a listRepos started under token A and
      // resolving AFTER logout/login as B overwrote B's list with
      // A's. Capture the session at call time and drop the result
      // when it no longer matches — the same capture-and-compare
      // shape as the session-restore stillCurrent() guard above.
      // (Clearing the dedup map on a session change does NOT do
      // this: it only stops new requests joining the old promise;
      // it neither cancels the fetch nor guards this .then.)
      const sessionAtList = getAuthSessionId();
      listRepos(nextToken).then((list) => {
        if (getAuthSessionId() !== sessionAtList) return; // stale: a newer login already replaced it
        setRepos(list); setReposLoaded(true);
        if (place?.repo) {
          const r = list.find((x) => x.full_name === place.repo);
          if (r) {
            setRepo(r);
            setRepoPath(place.path || '');
            setTab('files');
            if (place.view === 'file' && place.file) {
              setOpenFile({ name: place.file.split('/').pop(), path: place.file, type: 'file', content: '', repo: r.full_name });
            }
          }
        }
      }).catch((e) => { if (getAuthSessionId() === sessionAtList) toast(String(e.message || e)); });
    }
    setScreen('app');
    if (nextMode === 'demo' && place?.repo) {
      const r = DEMO_REPOS.find((x) => x.full_name === place.repo);
      if (r) {
        setRepo(r);
        setRepoPath(place.path || '');
        setTab('files');
        if (place.view === 'file' && place.file) setOpenFile({ name: place.file.split('/').pop(), path: place.file, type: 'file', content: '', repo: r.full_name });
      }
    }
    savePlace({ mode: 'app', view: 'home' });
  }, [toast, savePlace]);

  const doLogin = async () => {
    const value = tokenInput.trim();
    if (!value) { setLoginError(t.tokenRequired); return; }
    setLoginBusy(true);
    setLoginError('');
    try {
      const u = await getUser(value);
      // Save, then RE-READ and verify the saved value is exactly what
      // was pasted: if the device storage silently kept an old token
      // (or refused the write), entering the app with the wrong token
      // would fail every write with a misleading 404. On any mismatch
      // the login is refused and the user stays here.
      try {
        localStorage.setItem(AUTH_KEY, JSON.stringify({ token: value }));
      } catch {
        setLoginError(t.tokenSaveFailed);
        return;
      }
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(AUTH_KEY)); } catch { saved = null; }
      if (saved?.token !== value) {
        try { localStorage.removeItem(AUTH_KEY); } catch { /* ignore */ }
        setLoginError(t.tokenSaveFailed);
        return;
      }
      enterApp('real', value, u, null);
    } catch (e) {
      setLoginError(errorText(e, t, ''));
    } finally {
      setLoginBusy(false);
    }
  };

  const signOut = async () => {
    // Logout deletes ONLY the token. Theme and accent survive, but the
    // language returns to English (the required default on first entry
    // and after logout/login); the user can switch to Arabic again.
    localStorage.removeItem(AUTH_KEY);
    try { sessionStorage.removeItem(PLACE_KEY); } catch { /* ignore */ }
    // Round 35.3 — the old session ends here: mint a new session id
    // (clears the in-flight GET dedup map, the in-memory ETag map
    // and the write gate) and wipe the sync/file caches (cached repo
    // lists, stored ETags, applied heads, seen SHAs) so the next
    // login re-reads everything from GitHub. The STAGED UPLOAD
    // QUEUES are deliberately KEPT (no setQueues([]) here): they are
    // the user's unpublished work, and the old code wiped them on
    // logout through the persist effect (setQueues([]) → saveQueues
    // deletes the IndexedDB keys) — the user currently has a staged
    // file awaiting her decision, and logout must not destroy it.
    // The queues state survives in memory for this session; the
    // persisted copy is untouched, so the next login restores them.
    // Round 35.3.1 — the cache owner is cleared too, and the wipe is
    // AWAITED (ChatGPT V35.3 review, §6): clearSyncCache is async
    // (IndexedDB .clear() per store) and the old call never awaited
    // it, so a fast re-login could read the previous account's cache
    // from IndexedDB before the wipe landed. The in-memory map is
    // cleared synchronously inside clearSyncCache, so in-memory
    // reads are safe at once; the await covers the IndexedDB wipe,
    // and the login screen below only shows once it has completed.
    setCacheOwnerId(null);
    setAuthSessionId(newAuthSessionId());
    await clearSyncCache();
    setPrefs((p) => ({ ...p, lang: 'en' }));
    setToken(null);
    setRepo(null);
    setRepos([]);
    setReposLoaded(false);
    setOpenFile(null);
    setGhView(null);
    setScreen('login');
  };

  const goHome = () => {
    try { sessionStorage.removeItem(PLACE_KEY); } catch { /* ignore */ }
    setRepo(null);
    setOpenFile(null);
    setShowCreateRepo(false);
    setGhView(null);
    setScreen('launcher');
  };

  // Round 19: { silent: true } skips the "Refreshed" toast. The delete
  // flow calls refresh() right after its own success toast, and the
  // refresh toast used to clobber it — the user saw only "Refreshed"
  // and never "File deleted".
  const refresh = async (opts = {}) => {
    setRefreshing(true);
    try {
      if (mode === 'real' && token) {
        // Round 35.3.1 — same stale-result guard as enterApp: a
        // refresh started under token A resolving after a
        // logout/login as B must not overwrite B's list or repo.
        const sessionAtRefresh = getAuthSessionId();
        const list = await listRepos(token);
        if (getAuthSessionId() !== sessionAtRefresh) return;
        setRepos(list);
        setReposLoaded(true);
        if (repo) {
          const fresh = await getRepo(token, repo.full_name);
          if (getAuthSessionId() !== sessionAtRefresh) return;
          setRepo(fresh);
        }
      }
      if (!opts.silent) toast(t.refreshDone);
    } catch (e) {
      toast(String(e.message || e));
    } finally {
      setRefreshing(false);
    }
  };

  // Notifications open the full in-app inbox (All/Unread, search, sort,
  // group by date, manage) — not the old one-line sheet.
  const openNotifications = () => { setOpenFile(null); setShowCreateRepo(false); setGhView('notifications'); };

  const openRepo = (r) => {
    setRepo(r);
    setBranch(r.default_branch || 'main');
    setRepoPath('');
    setOpenFile(null);
    setHiddenPaths([]);
    setShowCreateRepo(false);
    setGhView(null);
    setTab('files');
    savePlace({ mode: 'app', view: 'repo', repo: r.full_name, path: '' });
  };

  const onBranchChange = (b) => {
    setBranch(b);
    setRepoPath('');
    setOpenFile(null);
    if (repo) savePlace({ mode: 'app', view: 'repo', repo: repo.full_name, path: '' });
  };
  const goUpload = () => { setOpenFile(null); setShowCreateRepo(false); setTab('upload'); };
  // Props shared by the official-GitHub chrome (repo home / file list / file viewer).
  const chromeProps = {
    onHome: () => { setRepo(null); setOpenFile(null); setShowCreateRepo(false); setGhView(null); setTab('home'); },
    onAccount: () => { setOpenFile(null); setShowCreateRepo(false); setGhView(null); setTab('account'); },
    onNotifications: openNotifications,
    onRefresh: refresh,
    onToggleTheme: () => setThemeMode(prefs.themeMode === 'dark' ? 'light' : 'dark'),
    onToggleLang: () => setLang(lang === 'ar' ? 'en' : 'ar'),
    themeMode: prefs.themeMode,
    onIssues: () => { setOpenFile(null); setShowCreateRepo(false); setGhView('issues'); },
    onPulls: () => { setOpenFile(null); setShowCreateRepo(false); setGhView('pulls'); },
    onSettings: () => { setOpenFile(null); setShowCreateRepo(false); setGhView('settings'); },
    onFinder: () => { setOpenFile(null); setShowCreateRepo(false); setGhView('finder'); },
    onUploadForm: () => { setOpenFile(null); setShowCreateRepo(false); setGhView('uploadForm'); },
    onNewRepo: () => { setOpenFile(null); setGhView(null); setShowCreateRepo(true); },
    onSignOut: signOut,
    prefs,
    setThemeMode,
    setLang,
    setAccent,
    setTabSize,
    setMdMono,
  };
  // A GitHub-exact screen is showing: the official GitHub header replaces
  // the app's glass appbar there (its hamburger menu holds the same actions).
  const ghScreen = !!ghView || (!!repo && !showCreateRepo && tab !== 'upload' && tab !== 'account');

  // The Settings screen reports a changed repo (rename, visibility,
  // default branch, toggles) — keep the list and the open repo in sync.
  const handleRepoChanged = (fresh) => {
    setRepo(fresh);
    setRepos((list) => list.map((x) => (x.id === fresh.id || x.full_name === fresh.full_name || x.full_name === repo?.full_name ? fresh : x)));
  };
  // The Settings screen deleted (or transferred away) the repo.
  const handleRepoDeleted = (r) => {
    setRepos((list) => list.filter((x) => x.full_name !== r.full_name));
    setRepo(null);
    setOpenFile(null);
    setGhView(null);
    setTab('home');
  };
  // The File Finder opens a file: close the finder, show the viewer.
  // The viewer is coupled to its repo (round 19): openFile carries the
  // repo it belongs to, so a stale entry from another repo can never
  // reach the delete review.
  const openFileFromFinder = (f) => {
    setGhView(null);
    setOpenFile({ ...f, repo: repo?.full_name });
    savePlace({ mode: 'app', view: 'file', repo: repo.full_name, path: repoPath, file: f.path });
  };

  const renderGhView = () => {
    const base = {
      repo, user, lang, mode, token, repos, onOpenRepo: openRepo, chrome: chromeProps, toast,
    };
    const back = () => setGhView(null);
    switch (ghView) {
      case 'issues': return <Issues {...base} kind="issues" onBack={back} />;
      case 'pulls': return <Issues {...base} kind="pulls" onBack={back} />;
      case 'notifications': return <Notifications {...base} onBack={back} />;
      case 'settings': return <RepoSettings {...base} onBack={back} onRepoChanged={handleRepoChanged} onRepoDeleted={handleRepoDeleted} />;
      case 'finder': return (
        <FileFinder
          {...base} demoTree={currentTree} branch={branch}
          onOpenFile={openFileFromFinder}
          onOpenFolder={(p) => { setRepoPath(p); }}
          onClose={back}
        />
      );
      case 'uploadForm': return (
        <UploadForm
          {...base} basePath={repoPath} branch={branch} demoTree={currentTree}
          onDone={back} onUploaded={(headSha, publishBranch) => { setFilesTick((x) => x + 1); notifyLocalWrite({ repo: repo.full_name, branch: publishBranch, expectedHeadSha: headSha }); }}
        />
      );
      default: return null;
    }
  };

  const deleteRepoAction = async (r) => {
    try {
      if (mode === 'real') await deleteRepo(token, r.full_name);
      setRepos((list) => list.filter((x) => x.full_name !== r.full_name));
      // Round 19: deleting the open repo must also clear the open file.
      // The old code set repo to null and left openFile behind, so a
      // stale entry survived and could later reach a delete review for
      // a different repo ("Delete target not found: Scs-main/bot.py").
      if (repo?.full_name === r.full_name) { setRepo(null); setOpenFile(null); setHiddenPaths([]); setTab('home'); }
      toast(t.repoDeleted);
    } catch (e) {
      toast(String(e.message || e));
    }
  };

  const toggleVisibility = async (r) => {
    const targetPrivate = !r.private;
    try {
      if (mode === 'real') {
        await patchVisibility(token, r.full_name, targetPrivate);
        // Re-read from GitHub and update the badge/filter ONLY on success.
        const fresh = await getRepo(token, r.full_name);
        if (fresh.private !== targetPrivate) { toast(t.visibilityNotConfirmed); return; }
        setRepos((list) => list.map((x) => (x.full_name === r.full_name ? fresh : x)));
      } else {
        setRepos((list) => list.map((x) => (x.full_name === r.full_name ? { ...x, private: targetPrivate } : x)));
      }
      toast(t.visibilityChanged);
    } catch (e) {
      toast(String(e.message || e));
    }
  };

  const onRepoCreated = (newRepo) => {
    setRepos((list) => [newRepo, ...list]);
    setShowCreateRepo(false);
    openRepo(newRepo);
  };

  const demoTreeFor = (r) => (mode === 'demo' ? trees[r.full_name] || [] : null);

  // ---- + FAB add sheet actions ----
  const needRepo = () => {
    if (!repo) { toast(t.openRepoFirst); return false; }
    return true;
  };

  const createFolder = async () => {
    if (!needRepo()) return;
    const name = folderName.trim();
    if (!name || name.includes('..')) return;
    const path = [repoPath, name, '.gitkeep'].filter(Boolean).join('/');
    try {
      if (mode === 'demo') {
        setTrees((prev) => {
          const copy = { ...prev, [repo.full_name]: JSON.parse(JSON.stringify(prev[repo.full_name] || [])) };
          insertIntoDemo(copy[repo.full_name], path, '');
          return copy;
        });
      } else {
        const res = await putFile(token, repo.full_name, path, {
          message: folderMsg.trim() || `Create folder ${name}`,
          content: '',
          // Round 31: create the folder on the SELECTED branch — the
          // old code used repo.default_branch, so a folder created
          // while viewing another branch landed on the default one.
          branch: branch || repo.default_branch,
        });
        // Round 35: the folder create moved HEAD — tell the engine
        // the expected head so it adopts our own commit silently.
        // (Demo mode never reaches here; the engine ref is null
        // there anyway, so the call is a safe no-op.)
        notifyLocalWrite({ repo: repo.full_name, branch: branch || repo.default_branch, expectedHeadSha: res?.commit?.sha || null });
      }
      setFolderName('');
      setFolderMsg('');
      setSheet(null);
      // Round 20: the new folder must appear in the file list
      // IMMEDIATELY — official GitHub shows it at once, and the old
      // code never reloaded the list in real mode, so the folder only
      // appeared after a manual refresh / leaving and re-entering the
      // repo. The optimistic row renders instantly; the filesTick
      // reload fetches the fresh list to confirm it (RepoFiles drops
      // the optimistic row once the fetch contains it). No refresh()
      // call here: refresh() would toast "Refreshed" over the
      // success toast, and it reloads repos, not the file list.
      const folderPath = [repoPath, name].filter(Boolean).join('/');
      setOptimisticPaths((prev) => (prev.some((p) => p.path === folderPath && p.repo === repo.full_name) ? prev : [...prev, { path: folderPath, type: 'dir', repo: repo.full_name }]));
      setFilesTick((x) => x + 1);
      toast(t.saved);
    } catch (e) {
      toast(String(e.message || e));
    }
  };

  // Destination for staging right now: the repo/folder the user is
  // looking at, on the branch they SELECTED (round 31's frozen-branch
  // rule). owner/repoName are display-only; the queue key uses
  // repo+branch+basePath.
  const currentDest = (basePath) => ({
    repo: repo.full_name,
    branch: branch || repo.default_branch || 'main',
    basePath: basePath ?? repoPath,
    owner: repo.owner?.login || (repo.full_name || '').split('/')[0] || '',
    repoName: repo.name || (repo.full_name || '').split('/')[1] || '',
    // Round 35.3.1 — the GitHub user id that stages this queue, so
    // the Upload Centre shows it only to this account (see
    // queueVisibleTo in pendingStore).
    ownerId: user?.id ?? null,
  });

  // Round 34 (6): staging the same file twice REPLACES the old entry
  // (newest content wins) — never appends a duplicate path. A queue
  // with two entries for one path made GitHub reject the whole tree
  // POST with 422 (found in verify33 A4, not fixed there). The queue
  // dest fixes the base path, so `name` (relative path in the queue)
  // uniquely identifies the target.
  const stageFiles = useCallback((files, dest) => {
    const key = queueKey(dest);
    const fresh = [];
    for (const f of files || []) {
      const i = fresh.findIndex((x) => x.name === f.name);
      if (i >= 0) fresh[i] = f; else fresh.push(f);
    }
    setQueues((qs) => {
      const idx = qs.findIndex((q) => queueKey(q.dest) === key);
      if (idx >= 0) {
        const next = [...qs];
        const kept = next[idx].files.filter((old) => !fresh.some((f) => f.name === old.name));
        next[idx] = { ...next[idx], files: [...kept, ...fresh], status: 'staged', errors: null };
        return next;
      }
      return [...qs, { dest, files: fresh, status: 'staged', errors: null }];
    });
    setActiveQueueKey(key);
  }, []);

  // Update one queue's files (UploadCentre: remove a file, clear after
  // publish). Empty queues are dropped.
  const setQueueFiles = useCallback((key, nextFiles) => {
    setQueues((qs) => qs.map((q) => (queueKey(q.dest) === key
      ? { ...q, files: typeof nextFiles === 'function' ? nextFiles(q.files) : nextFiles }
      : q)).filter((q) => q.files.length > 0));
  }, []);

  const handlePickedFiles = async (fileList, isFolder) => {
    if (!needRepo()) return;
    const files = [];
    for (const f of fileList) {
      const rel = isFolder ? (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name : f.name;
      const read = await readUploadFile(f);
      files.push({ ...read, name: rel });
    }
    // Round 33 (found in testing): a hidden file input keeps its
    // value, so picking the SAME file twice fires no onChange and the
    // file silently never stages — the re-stage after a conflict
    // ("overwrite anyway") hit exactly this. Reset it once the files
    // are read (the FileList is already consumed above).
    const ref = isFolder ? folderInputRef : fileInputRef;
    if (ref.current) ref.current.value = '';
    stageFiles(files, currentDest(repoPath));
    setSheet(null);
    // The file viewer / create-repo form / GitHub views render above the
    // tab content — clear them too, or the tab switches while the old
    // screen stays visible and the staged files look lost.
    setOpenFile(null);
    setShowCreateRepo(false);
    setGhView(null);
    setTab('upload');
  };

  // "Extract here" from the file viewer (round 19): the ZIP already in
  // the repo is extracted on-device and its files are staged in the
  // Upload Centre at the ZIP's own folder, exactly like picking a ZIP
  // with "Extract ZIP & upload" from the + menu.
  const stageExtracted = (files, basePath) => {
    if (!files?.length) { toast(t.zipEmpty); return; }
    stageFiles(files, currentDest(basePath || ''));
    setOpenFile(null);
    setShowCreateRepo(false);
    setGhView(null);
    setTab('upload');
  };

  const handleZip = async (fileList) => {
    if (!needRepo()) return;
    const file = fileList[0];
    if (!file) return;
    try {
      if (zipMode === 'extract') {
        const extracted = await extractZip(file);
        if (!extracted.length) { toast(t.zipEmpty); return; }
        stageFiles(extracted, currentDest(repoPath));
      } else {
        const read = await readUploadFile(file);
        stageFiles([{ ...read, name: file.name }], currentDest(repoPath));
      }
      setSheet(null);
      // See handlePickedFiles: overlays render above the tab content.
      setOpenFile(null);
      setShowCreateRepo(false);
      setGhView(null);
      setTab('upload');
    } catch (e) {
      toast(e.message === 'empty' ? t.zipEmpty : `${t.zipExtractFail}${e.message || e}`);
    }
    // Round 33 (found in testing): same input-value reset as
    // handlePickedFiles — picking the same ZIP twice must stage again.
    if (zipInputRef.current) zipInputRef.current.value = '';
  };

  const logUpload = async (meta) => {
    setUploadCount((n) => n + 1);
    // Round 20 (audit): a successful publish must refresh the file
    // list the same way a delete does — the uploaded files have to be
    // visible in the list right away, with no manual refresh. (The
    // list also loads fresh on mount when the user opens Files, but
    // the tick covers every path, including a list that is already
    // mounted.) The commit bar and per-row times re-fetch with it:
    // both effects depend on the same reload tick.
    setFilesTick((x) => x + 1);
    // Round 35: tell the engine the publish's head, so it adopts our
    // own commit silently instead of treating it as an external
    // change. Without a head (demo mode / nothing committed) it is a
    // plain check with no suppression.
    if (meta?.headSha) notifyLocalWrite({ repo: meta.repo, branch: meta.branch, expectedHeadSha: meta.headSha });
    else notifyLocalWrite();
    if (telegramUser) {
      // Round 35.3: the initData header lets the server verify the
      // session and use the SIGNED user id (the body id is ignored
      // there). A failed/ignored call changes nothing.
      fetch('/api/uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(initDataRef.current ? { 'X-Telegram-Init-Data': initDataRef.current } : {}) },
        body: JSON.stringify({ telegram_user_id: String(telegramUser.id), ...meta }),
      }).catch(() => {});
    }
  };

  const clockStr = now.toLocaleTimeString(lang === 'ar' ? 'ar-EG' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
  const dateStr = now.toLocaleDateString(lang === 'ar' ? 'ar' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

  const currentTree = repo ? demoTreeFor(repo) : [];

  // Upload Centre destination: the staged queue belongs to the repo/folder
  // it was staged from. If the user has since left that repo (or opened a
  // different one), the queue still reviews against its saved destination
  // instead of rendering blank or against the wrong repo.
  // Round 31: the destination BRANCH is the one the files were staged
  // for (pendingDest.branch — the branch the user had selected when
  // staging), frozen at staging time. It is passed to UploadCentre
  // explicitly: the old code let UploadCentre read repo.default_branch
  // and publish there even when the user had picked another branch.
  // Round 33 (A1): the same rule, per queue — the ACTIVE queue's dest.
  const uploadRepo = (activeQueue && (!repo || repo.full_name !== activeQueue.dest.repo))
    ? { full_name: activeQueue.dest.repo, default_branch: activeQueue.dest.branch || 'main' }
    : repo;
  const uploadBase = uploadRepo === repo ? repoPath : (activeQueue ? activeQueue.dest.basePath || '' : '');
  const uploadBranch = activeQueue ? (activeQueue.dest.branch || 'main') : (branch || repo?.default_branch || 'main');

  return (
    <div className="device" data-screen={screen}>
      {/* Dynamic Island — fixed shell chrome */}
      <div className="island" aria-hidden="true">
        <span className="island-dot" />
        <span className="island-time">{clockStr}</span>
        <span className="island-date">{dateStr}</span>
      </div>

      {screen === 'launcher' && (
        <main className="launcher">
          <div className="launcher-clock">
            <div className="big-clock">{clockStr}</div>
            <div className="big-date">{now.toLocaleDateString(lang === 'ar' ? 'ar' : 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div>
          </div>
          <div className="app-grid">
            <button className="launcher-tile" onClick={() => setScreen('login')}>
              <span className="tile-icon tile-github"><Icon name="github" size={30} /></span>
              <span className="tile-label">{t.githubManager}</span>
            </button>
            <button className="launcher-tile" onClick={() => setSheet('clock')}>
              <span className="tile-icon tile-clock"><Icon name="clock" size={30} /></span>
              <span className="tile-label">{t.clock}</span>
            </button>
            <button className="launcher-tile" onClick={() => setSheet('calendar')}>
              <span className="tile-icon tile-calendar"><Icon name="calendar" size={30} /></span>
              <span className="tile-label">{t.calendar}</span>
            </button>
            <button className="launcher-tile" onClick={() => setSheet('settings')}>
              <span className="tile-icon tile-settings"><Icon name="settings" size={30} /></span>
              <span className="tile-label">{t.settings}</span>
            </button>
          </div>
          <p className="launcher-hint">{t.tapToOpen}</p>
        </main>
      )}

      {screen === 'login' && (
        <main className="login-screen">
          <div className="login-top">
            <span className="app-tag">{t.home}</span>
            <span className="spacer" />
            <button className="icon-btn" onClick={goHome} aria-label={t.home}><Icon name="grid" size={18} /></button>
            <button className="icon-btn lang-pill" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}>
              {lang === 'ar' ? 'EN' : 'ع'}
            </button>
            <button className="icon-btn" onClick={() => setThemeMode(prefs.themeMode === 'dark' ? 'light' : 'dark')} aria-label="Theme">
              {prefs.themeMode === 'dark' ? <Icon name="sun" size={18} /> : <Icon name="moon" size={18} />}
            </button>
          </div>

          <div className="login-hero">
            <div className="hero-icon"><Icon name="github" size={52} /></div>
            <h1>{t.heroTitle}</h1>
            <p>{t.heroSub}</p>
          </div>

          <div className="feat-strip">
            {[
              { key: 'folder', icon: 'folderPlus', label: t.folder, cls: 'f-green' },
              { key: 'uploadFolder', icon: 'uploadFolder', label: t.uploadFolder, cls: 'f-blue' },
              { key: 'zip', icon: 'archive', label: t.zip, cls: 'f-orange' },
              { key: 'extractZip', icon: 'archiveDown', label: t.extractZip, cls: 'f-purple' },
            ].map((f) => (
              <button key={f.label} className="feat-cell" onClick={() => setFeat(f.key)} aria-label={f.label}>
                <span className={`feat-tile ${f.cls}`}><Icon name={f.icon} size={22} /></span>
                <span className="feat-label">{f.label}</span>
              </button>
            ))}
          </div>

          <div className="token-card">
            <label>{t.tokenLabel}</label>
            <div className="token-row">
              <input
                ref={tokenInputRef}
                type={showToken ? 'text' : 'password'}
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="ghp_… / github_pat_…"
                dir="ltr"
                autoComplete="off"
              />
              <button className="icon-btn" onClick={() => setShowToken(!showToken)} aria-label={showToken ? t.hideToken : t.showToken}>
                {showToken ? <Icon name="eyeOff" size={18} /> : <Icon name="eye" size={18} />}
              </button>
            </div>
            <p className="muted small">{t.tokenHint}</p>
            {loginError && <p className="gh-error">{loginError}</p>}
            <button className="btn btn-primary btn-block" onClick={doLogin} disabled={loginBusy}>
              {loginBusy ? '…' : (<><Icon name="github" size={22} /> {t.signInGithub}</>)}
            </button>
            <ol className="token-steps">
              <li><a href="https://github.com/settings/tokens" target="_blank" rel="noreferrer">{t.step1}</a></li>
              <li>{t.step2}</li>
              <li>{t.step3}</li>
            </ol>
            <p className="muted small center">{t.footerNote}</p>
          </div>
        </main>
      )}

      {screen === 'app' && user && (
        <main className={ghScreen ? 'app-screen gh-screen' : 'app-screen'}>
          {!ghScreen && (<>
          {/* Appbar — NOT pinned: it scrolls with the page, like everything else */}
          <header className="appbar">
            <img className="appbar-avatar" src={user.avatar_url} alt="" />
            <div className="appbar-who" dir="ltr">
              <strong>{user.name || user.login}</strong>
              <span>@{user.login}</span>
            </div>
            {mode === 'demo' && <span className="preview-tag">{t.previewMode}</span>}
            <button className="icon-btn" onClick={goHome} aria-label={t.home}><Icon name="grid" size={18} /></button>
            <button className="icon-btn lang-pill" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}>
              {lang === 'ar' ? 'EN' : 'ع'}
            </button>
            <button className="icon-btn" onClick={() => setThemeMode(prefs.themeMode === 'dark' ? 'light' : 'dark')} aria-label="Theme">
              {prefs.themeMode === 'dark' ? <Icon name="sun" size={18} /> : <Icon name="moon" size={18} />}
            </button>
            <button className={`icon-btn ${refreshing ? 'spinning' : ''}`} onClick={refresh} aria-label="Refresh"><Icon name="refresh" size={18} /></button>
            <button className="icon-btn" onClick={openNotifications} aria-label="Notifications"><Icon name="bell" size={18} /></button>
          </header>

          </>)}

          <div className="app-content">
            {ghView ? renderGhView() : showCreateRepo ? (
              <CreateRepo
                user={user} lang={lang} mode={mode} token={token}
                onCreated={onRepoCreated}
                onCancel={() => setShowCreateRepo(false)}
                toast={toast}
              />
            ) : openFile && repo && (!openFile.repo || openFile.repo === repo.full_name) ? (
              <FileViewer
                repo={repo} entry={openFile} user={user} lang={lang} mode={mode} token={token}
                demoTree={currentTree}
                onClose={() => { setOpenFile(null); savePlace({ mode: 'app', view: 'repo', repo: repo.full_name, path: repoPath }); }}
                onFileDeleted={(paths) => { setOpenFile(null); setFilesTick((x) => x + 1); setHiddenPaths(paths || []); refresh({ silent: true }); }}
                onListRefresh={() => { setFilesTick((x) => x + 1); refresh({ silent: true }); }}
                onExtractZip={stageExtracted}
                onNavigate={(folderPath) => { setOpenFile(null); setRepoPath(folderPath); }}
                toast={toast}
                branch={branch} onBranchChange={onBranchChange}
                repos={repos} onOpenRepo={openRepo} chrome={chromeProps}
                tabSize={prefs.tabSize} mdMono={prefs.mdMono}
                syncStatus={syncStatus} reloadTick={viewerReloadTick} syncNotice={syncNotice}
                newerVersionPending={!!(pendingHead && repo && pendingHead.repo === repo.full_name && pendingHead.branch === branch)}
                onSyncNoticeReload={() => { acknowledgedRef.current = null; setSyncNotice(null); setViewerReloadTick((x) => x + 1); }}
                onSyncNoticeDismiss={() => { if (syncNotice) acknowledgedRef.current = { path: syncNotice.path, head: syncNotice.head }; setSyncNotice(null); }}
                onEditingChange={(v) => { viewerEditingRef.current = v; }}
                onLocalWrite={notifyLocalWrite}
                onSyncApplied={confirmSyncApplied}
                syncEvent={pendingHead}
                syncInfo={syncInfo}
              />
            ) : repo && tab === 'files' ? (
              <RepoFiles
                repo={repo} user={user} lang={lang} mode={mode} token={token}
                demoTree={currentTree} path={repoPath} setPath={(p) => { setRepoPath(p); savePlace({ mode: 'app', view: 'repo', repo: repo.full_name, path: p }); }}
                onOpenFile={(f) => { setOpenFile({ ...f, repo: repo.full_name }); savePlace({ mode: 'app', view: 'file', repo: repo.full_name, path: repoPath, file: f.path }); }}
                onBack={() => { setRepo(null); setTab('home'); }}
                toast={toast}
                branch={branch} onBranchChange={onBranchChange}
                repos={repos} onOpenRepo={openRepo} chrome={chromeProps}
                filesTick={filesTick} onUpload={goUpload}
                hiddenPaths={hiddenPaths} setHiddenPaths={setHiddenPaths}
                optimisticPaths={optimisticPaths} setOptimisticPaths={setOptimisticPaths}
                syncTick={syncTick} syncStatus={syncStatus} onLocalWrite={notifyLocalWrite}
                onSyncApplied={confirmSyncApplied} syncEvent={pendingHead} syncInfo={syncInfo}
              />
            ) : tab === 'upload' ? (
              <UploadCentre
                lang={lang} mode={mode} token={token} repo={uploadRepo} basePath={uploadBase}
                queues={visible} activeQueueKey={activeQueueKey} onSelectQueue={setActiveQueueKey}
                setQueueFiles={setQueueFiles} setQueues={setQueues} demoTree={currentTree}
                onPublishDone={logUpload} toast={toast} branch={uploadBranch} user={user}
              />
            ) : tab === 'account' ? (
              <Account
                user={user} lang={lang} setLang={setLang}
                themeMode={prefs.themeMode} setThemeMode={setThemeMode}
                accent={prefs.accent} setAccent={setAccent}
                tabSize={prefs.tabSize} setTabSize={setTabSize}
                mdMono={prefs.mdMono} setMdMono={setMdMono}
                mode={mode} uploadCount={uploadCount} repoCount={repos.length} reposLoaded={reposLoaded} onSignOut={signOut}
                tokenHint={tokenHintFor(mode === 'real' ? token : null)}
              />
            ) : (
              <Repos
                user={user} repos={repos} lang={lang} view={view} setView={setView}
                filter={filter} setFilter={setFilter} demo={mode === 'demo'}
                onOpenRepo={openRepo}
                onNewRepo={() => setShowCreateRepo(true)}
                onDeleteRepo={deleteRepoAction}
                onToggleVisibility={toggleVisibility}
                toast={toast}
              />
            )}
          </div>

          {/* Bottom Dock — fixed shell chrome; the centre FAB is the accent colour itself */}
          <nav className="tabbar">
            <button className={tab === 'home' && !repo ? 'tab-active' : ''} onClick={() => { setRepo(null); setOpenFile(null); setShowCreateRepo(false); setGhView(null); setTab('home'); }}>
              <span><Icon name="home" size={21} /></span><small>{t.home}</small>
            </button>
            <button className={tab === 'files' ? 'tab-active' : ''} onClick={() => { if (repo) { setOpenFile(null); setShowCreateRepo(false); setGhView(null); setTab('files'); setFilesTick((x) => x + 1); } else { setTab('home'); toast(t.openRepoFirst); } }}>
              <span><Icon name="fileText" size={21} /></span><small>{t.files}</small>
            </button>
            <button className="fab" aria-label={t.addToRepo} onClick={() => setSheet('add')}><Icon name="plus" size={26} /></button>
            <button className={tab === 'upload' ? 'tab-active' : ''} onClick={() => { setOpenFile(null); setShowCreateRepo(false); setGhView(null); setTab('upload'); }}>
              <span><Icon name="upload" size={21} /></span><small>{t.upload}</small>
              {pendingCount > 0 && <b className="tab-badge">{pendingCount}</b>}
            </button>
            <button className={tab === 'account' ? 'tab-active' : ''} onClick={() => { setOpenFile(null); setShowCreateRepo(false); setGhView(null); setTab('account'); }}>
              <span><Icon name="user" size={21} /></span><small>{t.account}</small>
            </button>
          </nav>
        </main>
      )}

      {/* Hidden file inputs for the + FAB sheet */}
      <input ref={fileInputRef} type="file" multiple hidden onChange={(e) => handlePickedFiles(e.target.files, false)} />
      <input ref={folderInputRef} type="file" multiple hidden webkitdirectory="" onChange={(e) => handlePickedFiles(e.target.files, true)} />
      <input ref={zipInputRef} type="file" accept=".zip" hidden onChange={(e) => handleZip(e.target.files)} />

      {sheet === 'clock' && (
        <BottomSheet title={t.clock} onClose={() => setSheet(null)}>
          <div className="big-clock center">{clockStr}</div>
          <p className="muted center">{dateStr}</p>
        </BottomSheet>
      )}
      {sheet === 'calendar' && (
        <BottomSheet title={t.calendar} onClose={() => setSheet(null)}>
          <MonthGrid now={now} />
        </BottomSheet>
      )}
      {sheet === 'settings' && (
        <BottomSheet title={t.settings} onClose={() => setSheet(null)}>
          <div className="info-card">
            <div className="info-row"><span>{t.theme}</span>
              <div className="seg">
                {['auto', 'light', 'dark'].map((m) => (
                  <button key={m} className={prefs.themeMode === m ? 'seg-active' : ''} onClick={() => setThemeMode(m)}>{t[m]}</button>
                ))}
              </div>
            </div>
            <div className="info-row"><span>{t.language}</span>
              <div className="seg">
                <button className={lang === 'ar' ? 'seg-active' : ''} onClick={() => setLang('ar')}>العربية</button>
                <button className={lang === 'en' ? 'seg-active' : ''} onClick={() => setLang('en')}>English</button>
              </div>
            </div>
            <div className="info-row"><span>{t.accentColour}</span>
              <div className="accent-dots">
                {['blue', 'green', 'orange', 'pink', 'purple'].map((a) => (
                  <button key={a} className={`accent-dot ${prefs.accent === a ? 'is-selected' : ''}`} style={{ background: ACCENT_MAP[a].base }} aria-label={a} onClick={() => setAccent(a)} />
                ))}
              </div>
            </div>
          </div>
        </BottomSheet>
      )}
      {sheet === 'add' && (
        <BottomSheet title={t.addToRepo} onClose={() => setSheet(null)}>
          <div className="menu-list">
            <button onClick={() => setSheet('createFolder')}><span className="menu-blob b-green"><Icon name="folderPlus" size={20} /></span> {t.createFolder}</button>
            <button onClick={() => fileInputRef.current?.click()}><span className="menu-blob b-blue"><Icon name="upload" size={20} /></span> {t.uploadFiles}</button>
            <button onClick={() => folderInputRef.current?.click()}><span className="menu-blob b-orange"><Icon name="uploadFolder" size={20} /></span> {t.uploadFolderTitle}</button>
            <button onClick={() => { setZipMode('zip'); zipInputRef.current?.click(); }}><span className="menu-blob b-purple"><Icon name="archive" size={20} /></span> {t.uploadZipTitle}</button>
            <button onClick={() => { setZipMode('extract'); zipInputRef.current?.click(); }}><span className="menu-blob b-pink"><Icon name="archiveDown" size={20} /></span> {t.extractZipTitle}</button>
          </div>
        </BottomSheet>
      )}
      {sheet === 'createFolder' && (
        <BottomSheet title={t.createFolder} onClose={() => setSheet(null)}>
          <input className="input" value={folderName} onChange={(e) => setFolderName(e.target.value)} placeholder={t.folderName} />
          <input className="input" value={folderMsg} onChange={(e) => setFolderMsg(e.target.value)} placeholder={t.commitMessage} />
          <p className="muted small">{t.folderHint}</p>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setSheet(null)}>{t.cancel}</button>
            <button className="btn btn-primary" onClick={createFolder}>{t.createFolder}</button>
          </div>
        </BottomSheet>
      )}

      {/* Login feature tiles — each opens a sheet explaining the feature. */}
      {feat && (
        <BottomSheet title={feat === 'folder' ? t.folder : feat === 'uploadFolder' ? t.uploadFolder : feat === 'zip' ? t.zip : t.extractZip} onClose={() => setFeat(null)}>
          <p className="sheet-text">{feat === 'folder' ? t.featFolderDesc : feat === 'uploadFolder' ? t.featUploadFolderDesc : feat === 'zip' ? t.featZipDesc : t.featExtractDesc}</p>
          <div className="sheet-actions">
            <button className="btn btn-ghost" onClick={() => setFeat(null)}>{t.close}</button>
            <button className="btn btn-primary" onClick={() => { setFeat(null); tokenInputRef.current?.focus(); }}>{t.featCta}</button>
          </div>
        </BottomSheet>
      )}

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}

function MonthGrid({ now }) {
  const year = now.getFullYear();
  const month = now.getMonth();
  const first = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < first; i++) cells.push(null);
  for (let d = 1; d <= days; d++) cells.push(d);
  return (
    <div className="month-grid">
      {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => <b key={i} className="month-dow">{d}</b>)}
      {cells.map((d, i) => (
        <span key={i} className={`month-day ${d === now.getDate() ? 'is-today' : ''}`}>{d || ''}</span>
      ))}
    </div>
  );
}
