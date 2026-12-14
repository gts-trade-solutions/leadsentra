import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { GRAPH_VERSION, graph } from "@/lib/metaApi";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FB_VERSION = GRAPH_VERSION;

function appBase(): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ||
    "http://localhost:3000"
  );
}

function backWithError(msg: string) {
  return NextResponse.redirect(
    `${appBase()}/portal/multi-channel?fb_error=${encodeURIComponent(msg)}`
  );
}

/**
 * GET /api/facebook/callback?code=…&state=…
 *
 * Exchanges the short-lived code for a user access token, upgrades to a
 * long-lived token, fetches the user's Pages, picks the first one as
 * "selected" (the UI can later switch), and stores everything in social_accounts.
 */
/**
 * Every Page the token can see, following Meta's `paging.next` links.
 *
 * Capped at a few rounds: the point is to not lose a Page, not to march
 * through an agency account with thousands of them while a user waits on a
 * redirect.
 */
async function fetchAllPages(token: string): Promise<any[]> {
  const out: any[] = [];
  let url: string | null =
    `https://graph.facebook.com/${FB_VERSION}/me/accounts` +
    `?fields=id,name,access_token,instagram_business_account&limit=100` +
    `&access_token=${encodeURIComponent(token)}`;

  for (let round = 0; round < 10 && url; round++) {
    try {
      const resp: Response = await fetch(url, { cache: "no-store" });
      const json: any = await resp.json().catch(() => ({}));
      if (!resp.ok) break;
      if (Array.isArray(json?.data)) out.push(...json.data);
      url = typeof json?.paging?.next === "string" ? json.paging.next : null;
    } catch {
      break;
    }
  }
  return out;
}

/**
 * The comma-separated list of permissions Meta says are granted on this token.
 *
 * Falls back to an empty string rather than guessing: a wrong list here is
 * worse than none, because /status reads it to decide whether to warn that
 * publishing will fail.
 */
async function fetchGrantedScopes(token: string): Promise<string> {
  const perms = await graph<{ data: { permission: string; status: string }[] }>(
    "me/permissions",
    { token, timeoutMs: 8000 }
  );
  if (!perms.ok) return "";
  return (perms.data?.data ?? [])
    .filter((p) => p?.status === "granted" && p?.permission)
    .map((p) => p.permission)
    .join(",");
}

export async function GET(req: Request) {
  const clientId = process.env.FACEBOOK_APP_ID;
  const clientSecret = process.env.FACEBOOK_APP_SECRET;
  const redirectUri =
    process.env.FACEBOOK_REDIRECT_URI || `${appBase()}/api/facebook/callback`;
  if (!clientId || !clientSecret) {
    return backWithError("Facebook app not configured");
  }

  const url = new URL(req.url);

  // Meta redirects back with an `error` rather than a code when it refuses the
  // login or the user cancels. Reporting "Missing code or state" for that told
  // nobody anything — least of all when the refusal is a dashboard setting the
  // user cannot see, which is the usual cause.
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const reason = url.searchParams.get("error_reason") || "";
    const description = url.searchParams.get("error_description") || "";

    if (oauthError === "access_denied" && reason === "user_denied") {
      return backWithError("You cancelled the Facebook connection.");
    }
    return backWithError(
      description ||
        `Facebook refused the connection (${oauthError}). If it said "App not active", the Meta app is still in Development mode or its permissions are not approved for public use.`
    );
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return backWithError("Missing code or state");

  // Validate CSRF state → resolve user_id
  const [rows] = await db.execute(
    "SELECT user_id FROM social_oauth_states WHERE state = ? AND provider = 'facebook' LIMIT 1",
    [state]
  );
  const stateRow = (rows as any[])[0];
  if (!stateRow) return backWithError("State expired");
  const userId = stateRow.user_id as string;
  await db.execute("DELETE FROM social_oauth_states WHERE state = ?", [state]);

  // 1) Exchange code → short-lived user access token
  const tokenUrl = new URL(`https://graph.facebook.com/${FB_VERSION}/oauth/access_token`);
  tokenUrl.searchParams.set("client_id", clientId);
  tokenUrl.searchParams.set("client_secret", clientSecret);
  tokenUrl.searchParams.set("redirect_uri", redirectUri);
  tokenUrl.searchParams.set("code", code);
  const tokenResp = await fetch(tokenUrl.toString());
  const tokenJson: any = await tokenResp.json().catch(() => ({}));
  if (!tokenResp.ok || !tokenJson.access_token) {
    return backWithError(tokenJson?.error?.message || "Token exchange failed");
  }
  const shortToken = tokenJson.access_token as string;

  // 2) Upgrade to long-lived (60-day) user token.
  const llUrl = new URL(`https://graph.facebook.com/${FB_VERSION}/oauth/access_token`);
  llUrl.searchParams.set("grant_type", "fb_exchange_token");
  llUrl.searchParams.set("client_id", clientId);
  llUrl.searchParams.set("client_secret", clientSecret);
  llUrl.searchParams.set("fb_exchange_token", shortToken);
  const llResp = await fetch(llUrl.toString());
  const llJson: any = await llResp.json().catch(() => ({}));
  const longToken = (llJson?.access_token as string) || shortToken;
  const expiresInSec = Number(llJson?.expires_in || 0); // 0 means "never expires" for some grants

  // 3) Identify user
  const meResp = await fetch(
    `https://graph.facebook.com/${FB_VERSION}/me?fields=id,name&access_token=${encodeURIComponent(longToken)}`
  );
  const me: any = await meResp.json().catch(() => ({}));
  if (!meResp.ok || !me?.id) {
    return backWithError(me?.error?.message || "Failed to read user");
  }

  // 4) Get Pages this user manages.  Each Page comes with its OWN access token —
  //    that's what we use for posting (user-token can't post to a Page).
  //
  //    Read EVERY page of the result, not just the first. me/accounts is a
  //    paginated edge, and this read one page of it: an account managing more
  //    Pages than fit in one page had the rest silently dropped, so if the
  //    Instagram-linked Page was not among the first it never appeared in the
  //    picker and Instagram reported "no Instagram Business account linked"
  //    for a Page that had one.
  const pages: any[] = await fetchAllPages(longToken);

  // Auto-select a Page. Prefer one that has an Instagram Business account
  // linked, because Instagram can only post through such a Page — blindly
  // taking pages[0] meant a user whose second Page carried the Instagram link
  // connected "successfully" and then found Instagram reporting no linked
  // account. The user can still switch via /api/social/facebook/select-page.
  const preferred =
    pages.find((p) => p.instagram_business_account?.id) ?? pages[0];
  const selectedPageId = preferred?.id ?? null;
  const selectedPageName = preferred?.name ?? null;
  const pageAccessToken = preferred?.access_token ?? null;

  // 5) Upsert social_accounts row.
  const expiresAt = expiresInSec > 0 ? new Date(Date.now() + expiresInSec * 1000) : null;
  const pageIdsJson = JSON.stringify(pages.map((p) => ({
    id: p.id,
    name: p.name,
    instagram_business_account_id: p.instagram_business_account?.id ?? null,
  })));

  // Store the permissions Meta actually GRANTED, not the ones we asked for.
  // This column was a hardcoded string naming a permission the dialog never
  // granted, so nothing downstream could tell a complete grant from a partial
  // one — and a user who declined Instagram publishing looked fully connected
  // until a post failed.
  const grantedScopes = await fetchGrantedScopes(longToken);

  await db.execute(
    `INSERT INTO social_accounts
       (id, user_id, provider, access_token, scope, expires_at,
        fb_user_id, page_ids, page_name, page_access_token,
        selected_page_id, selected_page_name)
     VALUES (?, ?, 'facebook', ?, ?, ?, ?, CAST(? AS JSON), ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       access_token = VALUES(access_token),
       scope = VALUES(scope),
       expires_at = VALUES(expires_at),
       fb_user_id = VALUES(fb_user_id),
       page_ids = VALUES(page_ids),
       page_name = VALUES(page_name),
       page_access_token = VALUES(page_access_token),
       selected_page_id = VALUES(selected_page_id),
       selected_page_name = VALUES(selected_page_name),
       updated_at = NOW()`,
    [
      randomUUID(),
      userId,
      longToken,
      grantedScopes,
      expiresAt,
      me.id,
      pageIdsJson,
      selectedPageName,
      pageAccessToken,
      selectedPageId,
      selectedPageName,
    ]
  );

  return NextResponse.redirect(`${appBase()}/portal/multi-channel?fb_connected=1`);
}
