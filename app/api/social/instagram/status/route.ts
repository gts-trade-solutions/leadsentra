import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { getMetaAccess } from "@/lib/metaToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/social/instagram/status
 *
 * Instagram has no OAuth of its own — it piggybacks on the Facebook
 * connection. A user can post to Instagram when all three hold:
 *   1. Facebook is connected and the token is still alive,
 *   2. a Page is selected,
 *   3. that Page has an Instagram Business account linked.
 *
 * `connected` means "we can post right now", not "a row exists". This route
 * used to report `connected: true` purely on the presence of a
 * selected_page_id, ignoring `expires_at` entirely, so an aged-out Meta token
 * showed a healthy tick and failed only at post time. getMetaAccess now checks
 * the expiry and verifies the token with Meta, and each failure carries a
 * `reason` the UI can show next to a Reconnect button.
 */
export async function GET() {
  const session = await getUser();
  if (!session) return NextResponse.json({ connected: false }, { status: 401 });

  const access = await getMetaAccess(session.id, { verify: true });

  if (!access.ok) {
    return NextResponse.json({
      connected: false,
      // "Never connected" needs no prose — the UI already says Not connected
      // and offers a Connect button. Only explain the surprising states.
      reason: access.code === "not_connected" ? null : access.reason,
      code: access.code,
      pages: access.pages,
      expires_at: access.expiresAt,
    });
  }

  if (!access.instagramUserId) {
    const linkable = access.pages.filter((p) => p.instagram_business_account_id);
    return NextResponse.json({
      connected: false,
      code: "no_instagram_account",
      reason: linkable.length
        ? `The selected Page${
            access.pageName ? ` (${access.pageName})` : ""
          } has no Instagram Business account. ${
            linkable.length === 1
              ? `"${linkable[0].name ?? linkable[0].id}" does — switch to it below.`
              : "Other Pages on this account do — switch below."
          }`
        : "No Page on this Facebook account has an Instagram Business account linked. Link one in Meta Business Suite, then press Refresh Pages.",
      page_name: access.pageName,
      pages: access.pages,
      expires_at: access.expiresAt,
    });
  }

  // Connected and able to read, but the grant on file does not include the
  // publishing permission — so a post will fail with a permission error at the
  // end of the flow instead of here. Reported as a warning beside a working
  // tick rather than as "not connected", because the account IS connected and
  // an app on "Login for Business" can hold the capability under a name this
  // check does not know.
  const warning = access.missingPublishScope
    ? "This connection was granted without Instagram publishing permission, so posts will be refused. Reconnect Facebook and accept the Instagram prompts."
    : null;

  return NextResponse.json({
    connected: true,
    reason: null,
    code: null,
    warning,
    granted_scopes: access.grantedScopes,
    page_name: access.pageName,
    page_id: access.pageId,
    instagram_user_id: access.instagramUserId,
    pages: access.pages,
    expires_at: access.expiresAt,
  });
}
