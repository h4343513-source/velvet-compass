// GitHub-Manager server — Heroku web dyno.
//
// Serves the built frontend (dist/) and a small backend API used ONLY for:
//   1. Telegram Mini App initData verification (HMAC, server-side).
//   2. Persisting non-secret preferences and upload history in JawsDB MySQL.
//   3. A health check.
//
// The GitHub personal access token is NEVER sent to this server and NEVER
// stored in the database. All GitHub API calls are made directly from the
// user's browser to api.github.com with the token the user typed on their
// own device. If you are reading this file wondering where the token goes:
// nowhere here. That is deliberate.

import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, initDb } from './db/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));

// ---------------------------------------------------------------------------
// Telegram initData verification (official Telegram algorithm).
// secret_key = HMAC_SHA256(key = "WebAppData", message = BOT_TOKEN)
// hash       = HMAC_SHA256(key = secret_key, message = data_check_string)
// data_check_string = sorted "key=value" lines (excluding `hash`), joined by \n
// ---------------------------------------------------------------------------
export function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return { ok: false, reason: 'missing initData or BOT_TOKEN' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return { ok: false, reason: 'missing hash' };
  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key !== 'hash') pairs.push(`${key}=${value}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(hash, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'hash mismatch' };
  }
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    return { ok: false, reason: 'auth_date too old' };
  }
  let user = null;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    user = null;
  }
  return { ok: true, user };
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'github-manager', time: new Date().toISOString() });
});

// Verify a Telegram Mini App launch. Body: { initData }.
// Returns { ok, user } — the user object comes from Telegram's signed data,
// never from anything the client claims on its own.
app.post('/api/telegram/verify', (req, res) => {
  const result = verifyTelegramInitData(req.body?.initData, process.env.BOT_TOKEN);
  if (!result.ok) return res.status(401).json(result);
  res.json(result);
});

// Round 35.3 — SESSION BINDING (ChatGPT V35.2 review — verified
// true in code): /api/prefs and /api/uploads previously trusted any
// id in the URL/body — anyone who knew a telegramUserId could
// read/write that user's prefs or insert fake upload-history rows.
// The client now sends its Telegram initData in the
// X-Telegram-Init-Data header on every prefs/uploads call; this
// middleware verifies it with the official HMAC and the handlers
// use ONLY the SIGNED user id (req.telegramUser.id), ignoring any
// client-supplied id. /api/telegram/verify itself is unchanged (it
// takes initData in the body). No token is ever accepted here —
// rejectTokenField still guards the POST bodies. Fails closed: no
// header, a forged hash, or a missing BOT_TOKEN → 401 and nothing
// is stored. The app keeps working when storage is unavailable:
// prefs stay local (the client already ignores failures on these
// calls), and a missing DB pool still answers { ok: true,
// stored: false } — but only AFTER the session check, so an
// unauthenticated caller cannot even learn whether a user has
// stored prefs.
function requireTelegramSession(req, res, next) {
  const result = verifyTelegramInitData(req.get('X-Telegram-Init-Data'), process.env.BOT_TOKEN);
  if (!result.ok || !result.user) return res.status(401).json({ ok: false, reason: result.reason || 'unauthorized' });
  req.telegramUser = result.user;
  next();
}

// Preferences (language / theme / accent) for a Telegram user.
// Keyed by the SIGNED Telegram user id only (requireTelegramSession
// above). The :telegramUserId URL segment stays for compatibility
// but is IGNORED — the signed id wins. No GitHub token is ever
// accepted here — any request body containing a token field is
// rejected outright.
function rejectTokenField(req, res, next) {
  const body = req.body || {};
  if ('token' in body || 'github_token' in body || 'pat' in body) {
    return res.status(400).json({ ok: false, reason: 'tokens are never sent to the server' });
  }
  next();
}

app.get('/api/prefs/:telegramUserId', requireTelegramSession, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ ok: true, prefs: null, stored: false });
  try {
    const [rows] = await pool.execute(
      'SELECT lang, theme_mode, accent FROM user_prefs WHERE telegram_user_id = ?',
      [String(req.telegramUser.id)],
    );
    res.json({ ok: true, prefs: rows[0] || null, stored: true });
  } catch (err) {
    res.status(500).json({ ok: false, reason: String(err.message || err) });
  }
});

app.post('/api/prefs/:telegramUserId', rejectTokenField, requireTelegramSession, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ ok: true, stored: false });
  const { lang, theme_mode, accent } = req.body || {};
  try {
    await pool.execute(
      `INSERT INTO user_prefs (telegram_user_id, lang, theme_mode, accent)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE lang = VALUES(lang), theme_mode = VALUES(theme_mode), accent = VALUES(accent)`,
      [String(req.telegramUser.id), lang || 'en', theme_mode || 'auto', accent || 'blue'],
    );
    res.json({ ok: true, stored: true });
  } catch (err) {
    res.status(500).json({ ok: false, reason: String(err.message || err) });
  }
});

// Upload history (metadata only: repo, file count, status, time).
// No file contents and no tokens are stored here. The
// telegram_user_id in the body is IGNORED — the signed session id
// wins (requireTelegramSession above).
app.post('/api/uploads', rejectTokenField, requireTelegramSession, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ ok: true, stored: false });
  const { repo, files_new, files_updated, files_identical, status } = req.body || {};
  try {
    await pool.execute(
      `INSERT INTO upload_history (telegram_user_id, repo, files_new, files_updated, files_identical, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [String(req.telegramUser.id), repo || '', files_new || 0, files_updated || 0, files_identical || 0, status || 'done'],
    );
    res.json({ ok: true, stored: true });
  } catch (err) {
    res.status(500).json({ ok: false, reason: String(err.message || err) });
  }
});

// Static frontend (Vite build output). Must exist after `npm run build`
// (Heroku runs `npm run build` via the postinstall script).
app.use(express.static(path.join(__dirname, 'dist')));

// SPA fallback: any non-API route serves the app so Telegram can deep-link.
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`github-manager listening on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Database init failed (server still starts without a DB):', err.message);
    app.listen(PORT, () => {
      console.log(`github-manager listening on port ${PORT} (no database)`);
    });
  });
