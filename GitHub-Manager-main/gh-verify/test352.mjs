// test352.mjs — Round 35.2: the cancel-edit reload is gated on the
// PENDING HEAD, not on the notice (approved by the user 2026-12-03,
// "ابداي الجولة 35.2").
//
// The round-35.1 live test (2026-12-03 11:00–11:05 CET) failed test
// 3d: after dismissing the notice with "Keep editing" and then
// cancelling the edit, the viewer still showed the old y.txt (182 B)
// at ~5 s and ~9–10 s, updating only at the next poll. Root cause,
// pinned in code: FileViewer cancelEdit reloaded only
// `if (syncNotice && onSyncNoticeReload)` — and the dismiss clears
// the notice (App.jsx setSyncNotice(null)), so at Cancel time
// syncNotice is null and no reload fires. verify351 V2 passed only
// because it cancelled with the notice still visible (test gap).
//
// The fix: App.jsx mirrors the pending head in state (pendingHead)
// and passes a repo+branch-scoped `newerVersionPending` boolean to
// FileViewer; cancelEdit reloads when THAT is true. The Reload button
// still reloads itself (no double bump), the BottomSheet close uses
// the same handler, and a plain Cancel with nothing pending reloads
// nothing.
//
// Node-level source checks only (the live behaviour is verify352.mjs
// + the fixed verify351 V2). Mocked GitHub only: no network, no
// token, no Heroku. Run: node gh-verify/test352.mjs
import { readFileSync } from 'node:fs';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import { projectDir } from './paths.mjs';

const PROJ = projectDir();
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }

// --- A0: version + i18n (no new keys this round) ----------------------
check('A0 version: APP_VERSION is bumped for round 35.3.1', APP_VERSION === '35.3.1', `v=${APP_VERSION}`);
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('A0 i18n: 537 keys EN+AR, identical sets (+1 new key in 35.3.1: queueWrongAccount)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

// --- X: the pending-head gate ------------------------------------------
{
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  check('X source: App mirrors the pending head in state (pendingHead)', appSrc.includes('const [pendingHead, setPendingHead] = useState(null);'));
  check('X source: the pending-head state is set in onExternalChange', appSrc.includes('setPendingHead({ repo: r, branch: b, head, generation });'));
  check('X source: the pending-head state is cleared in confirmSyncApplied and on a head-moving save', (appSrc.match(/setPendingHead\(null\)/g) || []).length === 2);
  check('X source: FileViewer gets newerVersionPending, scoped to the open repo+branch', appSrc.includes('newerVersionPending={!!(pendingHead && repo && pendingHead.repo === repo.full_name && pendingHead.branch === branch)}'));

  const fvSrc = readFileSync(`${PROJ}/src/components/FileViewer.jsx`, 'utf8');
  check('X source: FileViewer destructures newerVersionPending (default false)', fvSrc.includes('newerVersionPending = false'));
  check('X source: cancelEdit gates on the pending head, NOT on the notice', fvSrc.includes('if (newerVersionPending && onSyncNoticeReload) onSyncNoticeReload();') && !fvSrc.includes('if (syncNotice && onSyncNoticeReload) onSyncNoticeReload();'));
  const cancelBlock = fvSrc.match(/const cancelEdit = \(\) => \{[\s\S]*?\n  \};/);
  check('X source: cancelEdit has exactly ONE reload call, guarded (no unconditional reload)', !!cancelBlock && (cancelBlock[0].match(/onSyncNoticeReload\(\)/g) || []).length === 1 && cancelBlock[0].includes('if (newerVersionPending && onSyncNoticeReload) onSyncNoticeReload();'), cancelBlock ? cancelBlock[0].replace(/\n/g, ' ') : 'no cancelEdit block');
  check('X source: the Reload button still reloads itself directly (no double bump)', fvSrc.includes("onClick={() => { setMenu(null); if (onSyncNoticeReload) onSyncNoticeReload(); }}"));
  check('X source: the edit-sheet close uses the same cancelEdit handler', fvSrc.includes('onClose={cancelEdit}'));

  const v351 = readFileSync(`${PROJ}/../gh-verify/verify351.mjs`, 'utf8');
  const v2 = v351.slice(v351.indexOf('--- Scenario V2:'), v351.indexOf('--- Scenario V3:'));
  check('X source: verify351 V2 covers dismiss-then-cancel (Keep editing before Cancel)', v2.includes("getByRole('button', { name: STR.keepEditing })") && v2.includes("getByRole('button', { name: STR.cancel })") && v2.indexOf("STR.keepEditing") < v2.indexOf("STR.cancel"));
}

console.log(`\nTEST352: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
