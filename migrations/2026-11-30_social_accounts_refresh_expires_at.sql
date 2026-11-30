-- ---------------------------------------------------------------------
-- LinkedIn: remember when the REFRESH token dies, not just the access one.
--
-- LinkedIn member access tokens live 60 days. The connect flow stored
-- `expires_at` correctly but never kept a refresh token, so every
-- connection silently stopped working 60 days later and the only cure was
-- a manual re-authorise. We now persist `refresh_token` (the column
-- already existed) plus its own expiry, so lib/linkedinToken.ts can renew
-- the access token in the background.
--
-- LinkedIn only issues refresh tokens to apps approved for them; where it
-- doesn't, these columns simply stay NULL and behaviour is unchanged.
--
-- Guarded + idempotent (safe to re-run).
--
-- Apply with:
--   node scripts/apply-sql.mjs migrations/2026-11-30_social_accounts_refresh_expires_at.sql
-- ---------------------------------------------------------------------

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE()
              AND TABLE_NAME   = 'social_accounts'
              AND COLUMN_NAME  = 'refresh_expires_at');
SET @sql := IF(@c = 0,
  'ALTER TABLE social_accounts ADD COLUMN refresh_expires_at DATETIME NULL AFTER expires_at',
  'SELECT 1');
PREPARE s FROM @sql; EXECUTE s; DEALLOCATE PREPARE s;
