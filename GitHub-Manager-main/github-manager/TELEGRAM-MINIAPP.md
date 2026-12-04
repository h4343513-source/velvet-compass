# GitHub-Manager as a Telegram Mini App

## 1. Create the bot (5 minutes)

1. Open Telegram and talk to **@BotFather**.
2. Send `/newbot`, give it a name (e.g. `GitHub Manager`) and a username
   (e.g. `githubmanager_bot` — it must end in `bot`).
3. **Copy the token BotFather sends you.** This is the `BOT_TOKEN`.
   - Put it in Heroku only: `heroku config:set BOT_TOKEN=<token>`
   - Never paste it in the app, in chat, or in any file you share.
   - If it ever leaks, send `/revoke` to @BotFather and set the new token.

## 2. Attach the Mini App

1. In @BotFather send `/newapp` and choose your bot.
2. Title: `GitHub Manager`
3. Description: `Browse your GitHub repos and files, upload folders and ZIPs.`
4. Photo: any 640×360 image (optional — you can skip with `/empty` in
   newer BotFather versions, or send a screenshot of the app).
5. Web App URL: `https://githubmanager.herokuapp.com/`
   (your Heroku app URL — HTTPS is required by Telegram).
6. Short name: `github-manager`

## 3. Add a menu button (so users can open it from the chat)

In @BotFather:

1. `/mybots` → choose your bot → **Bot Settings** → **Menu Button**.
2. Choose **Configure Menu Button**.
3. Text: `Open GitHub Manager`
4. URL: `https://githubmanager.herokuapp.com/`

Now the bot's chat shows an **Open GitHub Manager** button that opens the
app full-screen inside Telegram.

## 4. How the Mini App works (security)

- Telegram injects `window.Telegram.WebApp.initData` when the app opens.
- The frontend sends that `initData` to the server (`POST /api/telegram/verify`).
- The server checks the signature with the official Telegram algorithm:
  `secret = HMAC_SHA256(key="WebAppData", message=BOT_TOKEN)`,
  `hash = HMAC_SHA256(key=secret, message=data_check_string)`,
  and rejects data older than 24 hours. **No client-only check is trusted.**
- The verified Telegram user id is used only as a key for preferences
  (language / theme / accent) and upload-history metadata.
- The **GitHub token is never involved**: users type it on their own device,
  it is stored in the browser's localStorage (`ghm.auth.v1`), sent only to
  `api.github.com`, and erased on sign-out.

## 5. Test it on your phone

1. Open the bot in Telegram on your phone.
2. Tap the menu button (or send `/start` and tap the app link).
3. The app should open full-screen: phone app grid → tap GitHub Manager →
   glass login.
4. Tap **Try the app — live preview, no token** to check the screens without
   a GitHub token, then sign in with a real token to check your real repos.
5. Close the Mini App and reopen it: it should return to the screen you
   were on (the app remembers the place for the session).

## 6. If the Mini App does not open

| Symptom | Fix |
| --- | --- |
| Telegram says the URL is not allowed | The URL must be HTTPS and must match the one set in `/newapp` exactly (no trailing path differences). |
| Blank white screen | Open the Heroku URL in a normal browser first — if it is blank there, the deploy is the problem, not Telegram. |
| "Bot token invalid" in Heroku logs | `BOT_TOKEN` is wrong or has a space — reset it with `heroku config:set BOT_TOKEN=…` and restart the dyno. |
| Preferences do not sync | The server needs `JAWSDB_URL` (JawsDB add-on). Without it, preferences still work — they just stay on the device only. |
