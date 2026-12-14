import { db } from "@/lib/db";
import { graph, isAuthError, IG_PUBLISH_SCOPE } from "@/lib/metaApi";

/**
 * Meta connection custody — the single answer to "can this user post to
 * Facebook / Instagram right now?".
 *
 * This is the Facebook-side counterpart to lib/linkedinToken.ts, and it exists
 * for the same reason that file does: /status used to report `connected: true`
 * merely because a row existed in `social_accounts`. It never looked at
 * `expires_at` and never asked Meta whether the token still worked. A user
 * whose 60-day token had aged out, or who had changed their Facebook password,
 * or who had removed the app, saw a healthy green tick and only discovered the
 * truth when a post failed with a raw Graph error.
 *
 * Unlike LinkedIn, Meta issues no refresh token for this flow: a long-lived
 * user token lasts ~60 days and the only cure for an expired one is for the
 * user to reconnect. So this module cannot repair a connection — but it can
 * tell the truth about it, early, with a reason the user can act on.
 */

/**
 * Treat a token as unusable this far before its nominal expiry, so a post
 * cannot begin on a valid token and finish on a dead one. The Instagram path
 * makes up to four Graph calls (container, up to N status polls, publish).
 */
const EXPIRY_SKEW_MS = 10 * 60 * 1000;

/**
 * How long a successful live check is trusted before we ask Meta again.
 *
 * /status is polled by the multi-channel page on every load and after every
 * post, so verifying the token with Meta on each call would add a round-trip
 * to a hot path and burn rate limit. Within this window we trust the stored
 * state; past it, the next /status call re-verifies.
 */
const LIVE_CHECK_TTL_MS = 10 * 60 * 1000;

export type MetaPage = {
  id: string;
  name: string | null;
  instagram_business_account_id: string | null;
};

export type MetaAccess =
  | {
      ok: true;
      userToken: string;
      pageToken: string;
      pageId: string;
      pageName: string | null;
      pages: MetaPage[];
      instagramUserId: string | null;
      expiresAt: Date | null;
      /**
       * Permissions Meta reported as granted when this connection was made.
       * Empty when the grant could not be read — treated as "unknown", never
       * as "missing", so an unreadable list cannot invent a warning.
       */
      grantedScopes: string[];
      /**
       * True when the granted list is known AND does not contain the Instagram
       * publishing permission: the connection works for reading, and a post
       * will fail. A warning rather than a refusal, because an app on
       * "Login for Business" takes its permissions from a use case and may
       * legitimately report names this check does not know.
       */
      missingPublishScope: boolean;
    }
  | {
      ok: false;
      code: "not_connected" | "token_expired" | "no_page";
      reason: string;
      /** Known even when unusable, so the UI can still render the picker. */
      pages: MetaPage[];
      expiresAt: Date | null;
    };

function asDate(v: any): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Past, or close enough to it that we should not start a post on it.
 *
 * A NULL `expires_at` means "no stated expiry" — which is what Meta returns
 * for some page-token grants — and is deliberately NOT treated as expired.
 * Storing `now` for an unknown expiry would make a fresh connection look dead
 * the instant it was made.
 */
function isStale(expiresAt: Date | null): boolean {
  return !!expiresAt && expiresAt.getTime() - EXPIRY_SKEW_MS < Date.now();
}

/** Parses the `page_ids` JSON column, which may arrive as text or as JSON. */
export function parsePages(raw: any): MetaPage[] {
  let arr: any = raw;
  if (typeof raw === "string") {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p) => p && p.id)
    .map((p) => ({
      id: String(p.id),
      name: p.name ?? null,
      instagram_business_account_id: p.instagram_business_account_id ?? null,
    }));
}

/**
 * Resolves the user's Meta connection, optionally verifying it with Meta.
 *
 * `verify: true` spends one Graph call to confirm the page token still works —
 * worth it on /status (so the tick is honest) and skipped on /post (where the
 * post itself is the check, and a 190 is handled there).
 */
export async function getMetaAccess(
  userId: string,
  opts: { verify?: boolean } = {}
): Promise<MetaAccess> {
  const [rows] = await db.execute(
    `SELECT access_token, page_access_token, expires_at,
            selected_page_id, selected_page_name, page_ids, scope, updated_at
       FROM social_accounts
      WHERE user_id = ? AND provider = 'facebook'
      LIMIT 1`,
    [userId]
  );
  const acc = (rows as any[])[0];

  const pages = parsePages(acc?.page_ids);
  const expiresAt = asDate(acc?.expires_at);

  if (!acc?.access_token) {
    return {
      ok: false,
      code: "not_connected",
      reason: "Connect Facebook first — Instagram posts through the same connection.",
      pages,
      expiresAt,
    };
  }

  if (isStale(expiresAt)) {
    return {
      ok: false,
      code: "token_expired",
      reason:
        "Meta access expired — its tokens last about 60 days. Reconnect Facebook to keep posting to Facebook and Instagram.",
      pages,
      expiresAt,
    };
  }

  if (!acc.selected_page_id || !acc.page_access_token) {
    return {
      ok: false,
      code: "no_page",
      reason:
        "No Facebook Page is selected. Pick a Page — posting to Facebook and Instagram both run through one.",
      pages,
      expiresAt,
    };
  }

  const selected = pages.find((p) => p.id === acc.selected_page_id);

  const grantedScopes = String(acc.scope || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const access: MetaAccess = {
    ok: true,
    grantedScopes,
    missingPublishScope:
      grantedScopes.length > 0 && !grantedScopes.includes(IG_PUBLISH_SCOPE),
    userToken: acc.access_token,
    pageToken: acc.page_access_token,
    pageId: acc.selected_page_id,
    pageName: acc.selected_page_name ?? null,
    pages,
    instagramUserId: selected?.instagram_business_account_id ?? null,
    expiresAt,
  };

  if (!opts.verify) return access;

  // Skip the live check if we verified recently (see LIVE_CHECK_TTL_MS).
  const checkedAt = asDate(acc.updated_at);
  if (checkedAt && Date.now() - checkedAt.getTime() < LIVE_CHECK_TTL_MS) {
    return access;
  }

  const probe = await graph<{ id: string }>(acc.selected_page_id, {
    token: acc.page_access_token,
    params: { fields: "id" },
    timeoutMs: 8000,
  });

  if (!probe.ok && isAuthError(probe.error)) {
    // The token is genuinely dead. Record that so /post fails fast and the UI
    // stops advertising a working connection.
    await markExpired(userId);
    return {
      ok: false,
      code: "token_expired",
      reason:
        "Meta has revoked this connection — the password may have changed, or the app was removed from the account. Reconnect Facebook.",
      pages,
      expiresAt,
    };
  }

  if (probe.ok) await touchChecked(userId);

  // A non-auth failure (rate limit, Meta outage) is not evidence the
  // connection is broken, so report it as usable and let /post surface the
  // real error if it persists.
  return access;
}

/**
 * Marks the stored connection as expired by back-dating `expires_at`.
 *
 * The row is kept rather than deleted: `fb_user_id` and `page_ids` still tell
 * the UI which account and Page to re-select after reconnecting.
 */
export async function markExpired(userId: string): Promise<void> {
  await db.execute(
    `UPDATE social_accounts
        SET expires_at = (NOW() - INTERVAL 1 MINUTE), updated_at = NOW()
      WHERE user_id = ? AND provider = 'facebook'`,
    [userId]
  );
}

/** Records that the token was verified with Meta just now. */
async function touchChecked(userId: string): Promise<void> {
  await db.execute(
    `UPDATE social_accounts SET updated_at = NOW()
      WHERE user_id = ? AND provider = 'facebook'`,
    [userId]
  );
}

/**
 * Re-reads the user's Pages from Meta and rewrites `page_ids`.
 *
 * This is what makes a newly-linked Instagram account visible. `page_ids` was
 * previously written once, during OAuth, and never again — so a user who
 * linked their Instagram Business account to the Page *after* connecting was
 * stuck on "The selected Facebook Page has no Instagram Business account
 * linked" for ever, with disconnect-and-reconnect as the only way out.
 *
 * Also refreshes the selected Page's own token, and re-points the selection if
 * the selected Page has disappeared from the account.
 */
export async function refreshPages(
  userId: string
): Promise<
  | { ok: true; pages: MetaPage[]; selectedPageId: string | null; instagramUserId: string | null }
  | { ok: false; reason: string }
> {
  const [rows] = await db.execute(
    `SELECT access_token, selected_page_id
       FROM social_accounts
      WHERE user_id = ? AND provider = 'facebook'
      LIMIT 1`,
    [userId]
  );
  const acc = (rows as any[])[0];
  if (!acc?.access_token) return { ok: false, reason: "Facebook is not connected." };

  // limit=100 and follow paging.next: this asked for one page of a paginated
  // edge, so an account with more Pages than fit in it lost the rest — and
  // "press Refresh Pages" is the advice given to exactly the person whose
  // Instagram-linked Page went missing that way.
  const resp = await graph<{ data: any[]; paging?: { next?: string } }>("me/accounts", {
    token: acc.access_token,
    params: { fields: "id,name,access_token,instagram_business_account", limit: 100 },
  });

  if (!resp.ok) {
    if (isAuthError(resp.error)) await markExpired(userId);
    return { ok: false, reason: resp.reason };
  }

  const fetched = Array.isArray(resp.data?.data) ? [...resp.data.data] : [];
  let next = resp.data?.paging?.next;
  for (let round = 0; round < 10 && next; round++) {
    try {
      const page: Response = await fetch(next, { cache: "no-store" });
      const json: any = await page.json().catch(() => ({}));
      if (!page.ok) break;
      if (Array.isArray(json?.data)) fetched.push(...json.data);
      next = typeof json?.paging?.next === "string" ? json.paging.next : undefined;
    } catch {
      break;
    }
  }
  if (!fetched.length) {
    return {
      ok: false,
      reason:
        "This Facebook account manages no Pages. Instagram posting needs a Page with an Instagram Business account linked to it.",
    };
  }

  const pages: MetaPage[] = fetched.map((p) => ({
    id: String(p.id),
    name: p.name ?? null,
    instagram_business_account_id: p.instagram_business_account?.id ?? null,
  }));

  // Keep the current selection when it still exists; otherwise fall back to a
  // Page that has Instagram linked, and only then to the first Page.
  const stillThere = fetched.find((p: any) => String(p.id) === acc.selected_page_id);
  const chosen =
    stillThere ??
    fetched.find((p: any) => p.instagram_business_account?.id) ??
    fetched[0];

  await db.execute(
    `UPDATE social_accounts
        SET page_ids            = CAST(? AS JSON),
            selected_page_id    = ?,
            selected_page_name  = ?,
            page_name           = ?,
            page_access_token   = COALESCE(?, page_access_token),
            updated_at          = NOW()
      WHERE user_id = ? AND provider = 'facebook'`,
    [
      JSON.stringify(pages),
      chosen.id,
      chosen.name ?? null,
      chosen.name ?? null,
      chosen.access_token ?? null,
      userId,
    ]
  );

  return {
    ok: true,
    pages,
    selectedPageId: String(chosen.id),
    instagramUserId: chosen.instagram_business_account?.id ?? null,
  };
}
