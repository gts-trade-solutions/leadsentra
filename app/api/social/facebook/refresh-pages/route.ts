import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { refreshPages } from "@/lib/metaToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/social/facebook/refresh-pages
 *
 * Re-reads the user's Pages from Meta and rewrites the stored list, picking up
 * Pages added since connecting and — the reason this exists — Instagram
 * Business accounts linked to a Page after the OAuth handshake.
 *
 * `page_ids` was written once during OAuth and never again, which made the
 * Instagram link effectively permanent: a user who connected Facebook before
 * linking Instagram to their Page had no way to tell the app about it short of
 * disconnecting and reconnecting. This is that way.
 */
export async function POST() {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const result = await refreshPages(session.id);
  if (!result.ok) {
    return NextResponse.json({ error: result.reason }, { status: 400 });
  }

  const withInstagram = result.pages.filter((p) => p.instagram_business_account_id).length;

  return NextResponse.json({
    ok: true,
    pages: result.pages,
    page_id: result.selectedPageId,
    instagram_user_id: result.instagramUserId,
    summary: `${result.pages.length} Page${result.pages.length === 1 ? "" : "s"}, ${withInstagram} with Instagram linked.`,
  });
}
