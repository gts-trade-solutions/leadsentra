-- ---------------------------------------------------------------------
-- Restricted (demo) accounts: per-account caps on what the portal shows
-- and how much mail the account may send.
--
-- A user with NO row here is unrestricted, which is every existing account.
-- A row is what makes an account a demo account:
--   inbox_limit  = most inbox messages the account may list AND open
--   send_limit   = lifetime cap on emails this account may send
--   sends_used   = how many of those have been spent (admin can reset to 0)
--   pages        = JSON array of allowed /portal/<key> pages; deny by default
--
-- NULL in inbox_limit / send_limit means "no cap on this one", so an account
-- can be capped on sending without being capped on reading, and vice versa.
-- ---------------------------------------------------------------------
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
