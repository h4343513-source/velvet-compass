// Upload Centre persisted state (localStorage): the draft commit
// summary/description + the upload activity (jobs, latest 10).
// Version-gated (round 21): a saved state from an OLDER build opens
// with an EMPTY jobs list, so the activity page stays clean after each
// update instead of accumulating old operations. The draft text is NOT
// cleared — the user's in-progress summary/description survive an
// update. The staged queue lives elsewhere (IndexedDB, pendingStore.js)
// and is untouched by this gate.
import { APP_VERSION } from './version.js';

export const UC_STATE_KEY = 'gm_uc_state_v1';

export function loadUcState(storage = globalThis.localStorage) {
  try {
    const raw = storage.getItem(UC_STATE_KEY);
    if (!raw) return { summary: '', desc: '', jobs: [] };
    const s = JSON.parse(raw);
    const draft = {
      summary: typeof s.summary === 'string' ? s.summary : '',
      desc: typeof s.desc === 'string' ? s.desc : '',
    };
    // Old build — or a state saved before versioning (no `v` field):
    // the activity is stale, start clean. The draft survives.
    if (s.v !== APP_VERSION) return { ...draft, jobs: [] };
    return { ...draft, jobs: Array.isArray(s.jobs) ? s.jobs : [] };
  } catch { return { summary: '', desc: '', jobs: [] }; }
}

export function saveUcState(state, storage = globalThis.localStorage) {
  try {
    storage.setItem(UC_STATE_KEY, JSON.stringify({
      v: APP_VERSION,
      summary: state.summary || '',
      desc: state.desc || '',
      jobs: (state.jobs || []).slice(0, 10),
    }));
  } catch { /* storage unavailable: draft stays in memory this session */ }
}
