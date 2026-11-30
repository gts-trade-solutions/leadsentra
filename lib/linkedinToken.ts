import { db } from "@/lib/db";

/**
 * LinkedIn token custody.
 *
 * LinkedIn member access tokens last 60 days. Until now the connect flow
 * stored one and never renewed it, so every connection quietly died two
 * months later: /post rejected on the stored `expires_at` while /status
 * still reported "connected", and the user only found out when a post
 * failed. This module is the single place that answers "do we have a
 * usable LinkedIn token for this user?" — renewing it first when it can.
 *
 * Renewal needs a refresh token, which LinkedIn only issues to apps
 * approved for the programmatic-refresh product. When the app isn't
 * approved, `refresh_token` stays NULL and we degrade to exactly the old
 * behaviour: an honest "reconnect" instead of a silent failure.
 */

const TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";

/**
 * Renew this far ahead of the real expiry, so a post cannot start with a
 * valid token and finish with a dead one (the image path makes three
 * LinkedIn calls and can take a while).
 */
const RENEW_SKEW_MS = 10 * 60 * 1000;

export type LinkedInAccess =
  | {
      ok: true;
      accessToken: string;
      memberUrn: string;
      expiresAt: Date | null;
      /** True when this call renewed the token rather than reusing it. */
      renewed: boolean;
    }
  | {
      ok: false;
      code: "not_connected" | "token_expired";
      reason: string;
    };

/**
 * Does `social_accounts.refresh_expires_at` exist yet?
 *
 * The column arrives with
 * migrations/2026-11-30_social_accounts_refresh_expires_at.sql. Probing
 * once per process (rather than assuming) means a deploy that lands
 * before the migration keeps posting instead of 500-ing on an unknown
 * column.
 */
let refreshExpiresCol: boolean | null = null;
export async function hasRefreshExpiresColumn(): Promise<boolean> {
  if (refreshExpiresCol !== null) return refreshExpiresCol;
  try {
    const [rows] = await db.execute(
      `SELECT COUNT(*) AS n
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME   = 'social_accounts'
          AND COLUMN_NAME  = 'refresh_expires_at'`
    );
    refreshExpiresCol = Number((rows as any[])[0]?.n ?? 0) > 0;
  } catch {
    refreshExpiresCol = false;
  }
  return refreshExpiresCol;
}

function asDate(v: any): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Past, or close enough to it that we should not start a post on it. */
function isStale(expiresAt: Date | null): boolean {
  return !!expiresAt && expiresAt.getTime() - RENEW_SKEW_MS < Date.now();
}

/**
 * Returns a LinkedIn access token that is good right now, renewing it
 * first if the stored one has aged out and a refresh token is available.
 *
 * Safe to call on every request — it only talks to LinkedIn when the
 * stored token is actually stale.
 */
export async function getLinkedInAccess(userId: string): Promise<LinkedInAccess> {
  const withRefreshExpiry = await hasRefreshExpiresColumn();

  const [rows] = await db.execute(
    `SELECT access_token, refresh_token, expires_at, member_urn
            ${withRefreshExpiry ? ", refresh_expires_at" : ""}
       FROM social_accounts
      WHERE user_id = ? AND provider = 'linkedin'
      LIMIT 1`,
    [userId]
  );
  const acc = (rows as any[])[0];

  if (!acc?.access_token || !acc?.member_urn) {
    return { ok: false, code: "not_connected", reason: "Connect LinkedIn first" };
  }

  const expiresAt = asDate(acc.expires_at);
  if (!isStale(expiresAt)) {
    return {
      ok: true,
      accessToken: acc.access_token,
      memberUrn: acc.member_urn,
      expiresAt,
      renewed: false,
    };
  }

  // Stale. Renew if we can.
  const refreshToken: string | null = acc.refresh_token || null;
  const refreshExpiresAt = withRefreshExpiry ? asDate(acc.refresh_expires_at) : null;

  if (!refreshToken) {
    return {
      ok: false,
      code: "token_expired",
      reason:
        "LinkedIn access expired — its tokens last 60 days. Reconnect LinkedIn to keep posting.",
    };
  }
  if (refreshExpiresAt && refreshExpiresAt.getTime() < Date.now()) {
    return {
      ok: false,
      code: "token_expired",
      reason:
        "LinkedIn access expired and can no longer be renewed automatically. Reconnect LinkedIn.",
    };
  }

  const renewed = await renewAccessToken(userId, refreshToken);
  if (!renewed) {
    return {
      ok: false,
      code: "token_expired",
      reason:
        "LinkedIn access expired and the automatic renewal was refused. Reconnect LinkedIn.",
    };
  }

  return {
    ok: true,
    accessToken: renewed.accessToken,
    memberUrn: acc.member_urn,
    expiresAt: renewed.expiresAt,
    renewed: true,
  };
}

/**
 * Exchanges a refresh token for a fresh access token and writes both back.
 * Returns null on any failure — the caller then asks the user to reconnect,
 * which is the only remaining cure.
 */
async function renewAccessToken(
  userId: string,
  refreshToken: string
): Promise<{ accessToken: string; expiresAt: Date | null } | null> {
  const clientId = process.env.LINKEDIN_CLIENT_ID;
  const clientSecret = process.env.LINKEDIN_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  try {
    const r = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    const text = await r.text();
    if (!r.ok) {
      console.error(`[linkedin/renew] status=${r.status} body=${text.slice(0, 300)}`);
      return null;
    }
    const tok = JSON.parse(text);
    const accessToken: string = tok.access_token;
    if (!accessToken) return null;

    const { expiresAt, refreshExpiresAt } = tokenExpiries(tok);
    await saveLinkedInTokens(userId, {
      accessToken,
      // LinkedIn may or may not rotate the refresh token; keep the old one
      // when it does not hand back a replacement.
      refreshToken: tok.refresh_token || refreshToken,
      expiresAt,
      refreshExpiresAt,
    });

    return { accessToken, expiresAt };
  } catch (e) {
    console.error("[linkedin/renew]", e);
    return null;
  }
}

/**
 * Reads the expiry fields off a LinkedIn token response.
 *
 * A missing or zero `expires_in` is treated as "unknown" (NULL) rather
 * than "expires right now" — storing `now` would make the connection look
 * dead the instant it was created.
 */
export function tokenExpiries(tok: any): {
  expiresAt: Date | null;
  refreshExpiresAt: Date | null;
} {
  const expiresIn = Number(tok?.expires_in ?? 0);
  const refreshExpiresIn = Number(tok?.refresh_token_expires_in ?? 0);
  return {
    expiresAt: expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
    refreshExpiresAt:
      refreshExpiresIn > 0 ? new Date(Date.now() + refreshExpiresIn * 1000) : null,
  };
}

/**
 * Writes token fields onto the user's LinkedIn row, skipping
 * `refresh_expires_at` when the migration has not been applied yet.
 */
export async function saveLinkedInTokens(
  userId: string,
  t: {
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    refreshExpiresAt: Date | null;
  }
): Promise<void> {
  const withRefreshExpiry = await hasRefreshExpiresColumn();
  await db.execute(
    `UPDATE social_accounts
        SET access_token  = ?,
            refresh_token = ?,
            expires_at    = ?
            ${withRefreshExpiry ? ", refresh_expires_at = ?" : ""},
            updated_at    = CURRENT_TIMESTAMP
      WHERE user_id = ? AND provider = 'linkedin'`,
    withRefreshExpiry
      ? [t.accessToken, t.refreshToken, t.expiresAt, t.refreshExpiresAt, userId]
      : [t.accessToken, t.refreshToken, t.expiresAt, userId]
  );
}
