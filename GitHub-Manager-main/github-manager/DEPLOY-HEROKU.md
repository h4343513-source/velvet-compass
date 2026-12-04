# Deploy GitHub-Manager on Heroku (with JawsDB MySQL)

App name on Heroku: **githubmanager**
Database: **JawsDB MySQL — Kitefin Shared – Free**

## 0. What you need

- The project folder `github-manager/` (or the ZIP `github-manager.zip`).
- A Heroku account, the Heroku CLI, and a git repository.
- A Telegram bot token (from @BotFather) — see `TELEGRAM-MINIAPP.md`.
  You do **not** need a GitHub token for the deploy itself: every user types
  their own GitHub token on their own device, and it never reaches the server.

## 1. Submit the JawsDB order form (do this first)

You already opened this screen (dashboard.heroku.com/apps/githubmanager):

1. In the Heroku dashboard, open your **githubmanager** app → **Resources**.
2. Find the **JawsDB MySQL** add-on, plan **Kitefin Shared – Free**.
3. Click **Submit Order Form**.
4. Wait until the add-on shows as attached. Heroku then sets the
   `JAWSDB_URL` config var automatically — **do not type it by hand**,
   and never share it: it contains the database password.

The free Kitefin plan is a shared MySQL database. It is enough for
preferences and upload history (small rows, no file contents). If it ever
fills up, the app keeps working — the server logs a warning and preferences
stay on the device.

## 2. Prepare the project

```bash
unzip github-manager.zip
cd github-manager
git init
git add .
git commit -m "GitHub-Manager v1.0.0"
```

Check that these files are present (the deploy fails without them):

- `Procfile` — must contain exactly: `web: npm start`
- `package.json` — has `start` and `postinstall` (`npm run build`)
- `.node-version` — `20.19.0`
- `server.js`, `db/schema.sql`, `src/App.jsx`, `index.html`

## 3. Create / connect the Heroku app

```bash
heroku login
heroku git:remote -a githubmanager
# If the app does not exist yet:
#   heroku create githubmanager
```

## 4. Set the environment variables

```bash
heroku config:set BOT_TOKEN=<token-from-BotFather>
heroku config:set NODE_ENV=production
```

- `BOT_TOKEN` — the Telegram bot token. **Server-side only.**
- `JAWSDB_URL` — set automatically by the JawsDB add-on. Check it exists:
  `heroku config:get JAWSDB_URL` (it prints a `mysql://…` URL).
- There is **no** GitHub token variable. Do not create one.

## 5. Deploy

```bash
git push heroku main
```

Heroku runs `npm install`, then `npm run build` (Vite builds the React app
into `dist/`), then starts the web dyno with `npm start`.

Watch the deploy:

```bash
heroku logs --tail
```

You should see:

```
Database schema ready.
github-manager listening on port <PORT>
```

If you see `JAWSDB_URL not set — running without database persistence`,
the add-on is not attached yet — go back to step 1.

## 6. Check it is live

```bash
curl https://githubmanager.herokuapp.com/api/health
# {"ok":true,"app":"github-manager","time":"..."}
```

Open `https://githubmanager.herokuapp.com/` in a browser: you should see
the phone app grid first, then the glass login when you tap GitHub Manager.

## 7. If the deploy fails

| Symptom | Fix |
| --- | --- |
| `Procfile` / no web process | Make sure `Procfile` is committed at the project root. |
| Build fails on `npm run build` | Run `npm run build` locally first; the error message names the file. |
| App crashes on start | `heroku logs --tail` — usually a missing `BOT_TOKEN` (the server still starts; Telegram verification just returns 401) or a bad `JAWSDB_URL`. |
| Blank page | Check the browser console and `heroku logs`. The app needs the `dist/` build output; never deploy only the `src/` folder. |
| HTTP 409 on upload | This is a GitHub-side conflict (the file changed on GitHub since it was read). Refresh the repo and publish again — see `TEST-REPORT.md`. |

## 8. Updating later

```bash
git add .
git commit -m "Describe the change"
git push heroku main
```

The database is **not** wiped by a redeploy: `db/schema.sql` uses
`CREATE TABLE IF NOT EXISTS` and `INSERT IGNORE`, so existing rows survive.
