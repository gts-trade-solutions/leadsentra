import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { getMetaAccess, markExpired, parsePages } from "@/lib/metaToken";
import { graph, isAuthError } from "@/lib/metaApi";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/social/facebook/select-page  body { page_id }
 *
 * The user picked a different Page than the one auto-selected during OAuth.
 * Fetch a fresh page access token for it and store the selection.
 *
 * This also re-reads the Page's `instagram_business_account` and writes it
 * back into `page_ids`. Previously the switch fetched only `id,name,
 * access_token` and left `page_ids` exactly as OAuth had written it, so the
 * Instagram link status of a Page could never change after connecting — a user
 * who linked Instagram later stayed stuck on "no Instagram Business account
 * linked" no matter how often they switched Pages.
 */
export async function POST(req: Request) {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const pageId = String(body?.page_id || "").trim();
  if (!pageId) return NextResponse.json({ error: "page_id required" }, { status: 400 });

  const access = await getMetaAccess(session.id);
  // A missing Page selection is exactly what this route is here to fix, so
  // "no_page" is not a reason to refuse it.
  if (!access.ok && access.code !== "no_page") {
    return NextResponse.json(
      { error: access.reason, code: access.code },
      { status: access.code === "token_expired" ? 401 : 400 }
    );
  }

  const [tokenRows] = await db.execute(
    `SELECT access_token, page_ids FROM social_accounts
      WHERE user_id = ? AND provider = 'facebook' LIMIT 1`,
    [session.id]
  );
  const userToken = (tokenRows as any[])[0]?.access_token as string | undefined;
  if (!userToken) return NextResponse.json({ error: "Not connected" }, { status: 400 });

  // Fetch the Page's own token, name and Instagram link via the user token.
  const resp = await graph<{
    id: string;
    name?: string;
    access_token?: string;
    instagram_business_account?: { id: string };
  }>(pageId, {
    token: userToken,
    params: { fields: "id,name,access_token,instagram_business_account" },
  });

  if (!resp.ok) {
    if (isAuthError(resp.error)) await markExpired(session.id);
    return NextResponse.json({ error: resp.reason }, { status: 400 });
  }
  if (!resp.data?.access_token) {
    return NextResponse.json(
      {
        error:
          "Meta did not return a token for that Page — your account may no longer manage it. Press Refresh Pages.",
      },
      { status: 400 }
    );
  }

  const igId = resp.data.instagram_business_account?.id ?? null;

  // Merge the fresh facts for this Page into the stored list, so the Instagram
  // link we just read is what the status routes will see.
  const pages = parsePages((tokenRows as any[])[0]?.page_ids);
  const idx = pages.findIndex((p) => p.id === String(resp.data.id));
  const entry = {
    id: String(resp.data.id),
    name: resp.data.name ?? null,
    instagram_business_account_id: igId,
  };
  if (idx >= 0) pages[idx] = entry;
  else pages.push(entry);

  await db.execute(
    `UPDATE social_accounts
        SET selected_page_id   = ?,
            selected_page_name = ?,
            page_name          = ?,
            page_access_token  = ?,
            page_ids           = CAST(? AS JSON),
            updated_at         = NOW()
      WHERE user_id = ? AND provider = 'facebook'`,
    [
      entry.id,
      entry.name,
      entry.name,
      resp.data.access_token,
      JSON.stringify(pages),
      session.id,
    ]
  );

  return NextResponse.json({
    ok: true,
    page_id: entry.id,
    page_name: entry.name,
    instagram_user_id: igId,
    pages,
  });
}
