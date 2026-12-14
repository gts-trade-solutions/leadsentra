-- Demo logins, part two: a company catalogue the account can only partly open,
-- and a cap on how many campaigns it may run.
--
-- Until now a restricted account was capped on mail only (inbox_limit,
-- send_limit). This adds the two gates a sales demo actually needs:
--
--   company_limit   how many companies the account may open for free. The
--                   rest of its catalogue shows as locked rows, and opening
--                   one costs credits — the same bargain the product already
--                   makes for contacts and company assets.
--   campaign_limit  how many campaigns it may ever send. Counted in RUNS, not
--                   recipients: "send 3 campaigns" is three sends of a
--                   campaign, whatever each one's audience is.
--   catalogue       'own' (default) or 'all'. 'all' puts every company in the
--                   database in the account's catalogue, locked except the
--                   free allowance, so a demo can show the size of the book it
--                   is selling access to. An explicit opt-in: it means a
--                   shared demo password shows the name, industry, size and
--                   town of every company any customer has loaded.
--
-- Idempotent: every ALTER is guarded by an information_schema lookup, so
-- re-running it is safe.

SET @s := DATABASE();

-- The table itself, for a database that never ran 2026-12-14_account_limits.sql.
CREATE TABLE IF NOT EXISTS account_limits (
  user_id     VARCHAR(64)   NOT NULL,
  inbox_limit INT           NULL,
  send_limit  INT           NULL,
  sends_used  INT           NOT NULL DEFAULT 0,
  pages       TEXT          NULL,
  note        VARCHAR(255)  NULL,
  created_at  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 1. company_limit — companies openable without paying. NULL = no cap.
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=@s AND TABLE_NAME='account_limits' AND COLUMN_NAME='company_limit');
SET @sql := IF(@col=0,
  'ALTER TABLE account_limits ADD COLUMN company_limit INT NULL AFTER sends_used',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2. campaign_limit — lifetime cap on campaign runs. NULL = no cap.
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=@s AND TABLE_NAME='account_limits' AND COLUMN_NAME='campaign_limit');
SET @sql := IF(@col=0,
  'ALTER TABLE account_limits ADD COLUMN campaign_limit INT NULL AFTER company_limit',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3. campaigns_used — runs spent so far, cleared when the demo is handed out again.
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=@s AND TABLE_NAME='account_limits' AND COLUMN_NAME='campaigns_used');
SET @sql := IF(@col=0,
  'ALTER TABLE account_limits ADD COLUMN campaigns_used INT NOT NULL DEFAULT 0 AFTER campaign_limit',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. catalogue — whose companies are in this account's catalogue.
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA=@s AND TABLE_NAME='account_limits' AND COLUMN_NAME='catalogue');
SET @sql := IF(@col=0,
  'ALTER TABLE account_limits ADD COLUMN catalogue VARCHAR(16) NULL AFTER campaigns_used',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5. Which companies an account has paid to open.
--
-- A separate table rather than another `asset` in company_assets_unlocks:
-- that table's key column is named contact_id while holding a company id (see
-- schema.sql), and adding a fourth meaning to it would bury this one too.
CREATE TABLE IF NOT EXISTS company_view_unlocks (
  user_id     VARCHAR(64) NOT NULL,
  company_id  VARCHAR(64) NOT NULL,
  credits     INT         NOT NULL DEFAULT 0,
  unlocked_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, company_id),
  KEY idx_company_view_unlocks_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 6. What opening one costs. INSERT IGNORE so an admin's own price survives.
INSERT IGNORE INTO credits_prices (feature, price) VALUES ('company_unlock', 5);
