-- GitHub-Manager — JawsDB MySQL schema (Kitefin Shared – Free).
-- Run automatically by the server on start (db/db.js), or manually:
--   mysql "$JAWSDB_URL" < db/schema.sql
--
-- NOTE: no table here stores a GitHub token. Tokens stay on the user's
-- device/browser only (localStorage key ghm.auth.v1) and are never sent
-- to the server. These tables hold only non-secret metadata.

-- One row per Telegram user: the preferences that must survive logout
-- (language, appearance, accent colour). Logout deletes only the token
-- on the device; these rows are untouched by logout.
CREATE TABLE IF NOT EXISTS user_prefs (
  telegram_user_id VARCHAR(64) NOT NULL PRIMARY KEY,
  lang VARCHAR(8) NOT NULL DEFAULT 'en',
  theme_mode VARCHAR(16) NOT NULL DEFAULT 'auto',
  accent VARCHAR(32) NOT NULL DEFAULT 'blue',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- Upload history: metadata only (which repo, how many files were new /
-- updated / identical, and the outcome). No file contents, no tokens.
CREATE TABLE IF NOT EXISTS upload_history (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  telegram_user_id VARCHAR(64) NULL,
  repo VARCHAR(255) NOT NULL DEFAULT '',
  files_new INT NOT NULL DEFAULT 0,
  files_updated INT NOT NULL DEFAULT 0,
  files_identical INT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'done',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Apps the admin publishes to the phone app grid (future admin step).
-- Installed apps are listed from this table; users never install apps
-- themselves from an open store. Kept minimal for now.
CREATE TABLE IF NOT EXISTS admin_apps (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  slug VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(128) NOT NULL,
  url VARCHAR(512) NOT NULL,
  icon VARCHAR(64) NOT NULL DEFAULT 'app',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Seed the one app that exists today: GitHub-Manager itself.
INSERT IGNORE INTO admin_apps (slug, name, url, icon, enabled)
VALUES ('github-manager', 'GitHub Manager', '/', 'github', 1);
