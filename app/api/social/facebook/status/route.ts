import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { getMetaAccess } from "@/lib/metaToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/social/facebook/status
 *
 * Mirrors the shape returned by /api/social/linkedin/status so the
 * multi-channel UI can treat every provider uniformly.
 *
 * `connected` means "we can post right now". This route used to return
 * `connected: true` whenever a `page_access_token` was present, without ever
 * consulting `expires_at` or asking Meta whether the token still worked — the
 * same bug that was fixed for LinkedIn. getMetaAccess now owns that judgement
 * and supplies a `reason` for every unusable state.
 */
export async function GET() {
  const session = await getUser();
  if (!session) return NextResponse.json({ connected: false }, { status: 401 });

  const access = await getMetaAccess(session.id, { verify: true });

  // Read back the account identity for display — it survives an expired
  // token, so the UI can say whose connection needs renewing.
  const [rows] = await db.execute(
    `SELECT fb_user_id FROM social_accounts
      WHERE user_id = ? AND provider = 'facebook' LIMIT 1`,
    [session.id]
  );
  const fbUserId = (rows as any[])[0]?.fb_user_id ?? null;

  if (!access.ok) {
    return NextResponse.json({
      connected: false,
      reason: access.code === "not_connected" ? null : access.reason,
      code: access.code,
      fb_user_id: fbUserId,
      pages: access.pages,
      expires_at: access.expiresAt,
    });
  }

  return NextResponse.json({
    connected: true,
    reason: null,
    code: null,
    fb_user_id: fbUserId,
    page_id: access.pageId,
    page_name: access.pageName,
    pages: access.pages, // [{id, name, instagram_business_account_id}]
    expires_at: access.expiresAt,
  });
}
