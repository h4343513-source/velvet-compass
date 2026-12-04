# GitHub-Manager

GitHub-style repository browsing with folder, whole-folder and ZIP uploads —
as a Telegram Mini App, hosted on Heroku with JawsDB MySQL.

This is the **real** project, built 1:1 from the approved live preview
(Azr liquid-glass style, phone app grid first, glass token login).
It is **not** the rejected Invoke/Bento style.

## What it does

- Phone app grid first; tapping **GitHub Manager** opens the glass login.
- Sign in with a GitHub personal access token. The token is saved **on the
  device only** and is sent **only to GitHub** — it is never sent to this
  server and never stored in the database. Logout deletes only the token.
- Repos list (grid/list, All / Public / Private on one row), file browsing
  exactly like GitHub, file viewer (Preview / Code / Blame), create
  repository (with working .gitignore and license choices), create folder,
  upload files / a whole folder / a ZIP, extract a ZIP and upload it.
- **Upload Centre is a pre-publish review only**: destination on top, files
  classified New / Update / Identical-and-kept, Confirm / Cancel publish.
  Identical files are never re-uploaded; updates keep the original content.
- Repo ••• menu: Open repository, Open in GitHub, Copy repository name,
  Delete repository (with confirmation), and Make public / Make private —
  really applied via the GitHub API and re-read from GitHub.
- Notifications bell opens notifications only. Nothing is pinned at the top:
  everything scrolls together as one page. Default language is English,
  with a full Arabic/English toggle. Appearance and accent colour survive
  logout. The central + FAB follows the accent colour.

## Run locally

```bash
npm install
npm run build
npm start          # http://localhost:3000
```

Without `JAWSDB_URL` the server runs without a database (preferences stay
on the device). Copy `.env.example` to `.env` for local secrets — never
commit a real token.

## Deploy

See [DEPLOY-HEROKU.md](DEPLOY-HEROKU.md) and
[TELEGRAM-MINIAPP.md](TELEGRAM-MINIAPP.md).

## Files

| File | What it is |
| --- | --- |
| `server.js` | Express server: serves the app, verifies Telegram initData, prefs + upload-history API |
| `src/` | React frontend (Vite): `App.jsx`, `i18n.js`, `github.js`, `demo.js`, `components/` |
| `db/schema.sql` | JawsDB MySQL schema (`user_prefs`, `upload_history`, `admin_apps`) |
| `db/db.js` | MySQL pool from `JAWSDB_URL` |
| `Procfile` | Heroku web dyno: `web: npm start` |
| `app.json` | Heroku app manifest (adds JawsDB, requires `BOT_TOKEN`) |
| `.node-version` | Node 20.19.0 |
| `DEPLOY-HEROKU.md` | Step-by-step Heroku deploy |
| `TELEGRAM-MINIAPP.md` | BotFather / Mini App steps |
| `TEST-REPORT.md` | What was verified, and what was not live-tested |
