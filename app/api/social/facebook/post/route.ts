import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { getMetaAccess, markExpired } from "@/lib/metaToken";
import { graph, isAuthError } from "@/lib/metaApi";
import { chargeCredit, refundCredit } from "@/lib/credits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE_PER_POST = 1;

/**
 * POST /api/social/facebook/post
 * Body: { text: string, image_url?: string }
 *
 * Posts to the user's currently-selected Page using that Page's access token.
 * - text only:  POST /{page_id}/feed   { message }
 * - with image: POST /{page_id}/photos { url, caption }
 *
 * Credits: 1 per post (staff bypass), charged immediately before the Graph
 * call and refunded if it fails. The debit used to happen first and was never
 * returned, so every failed attempt cost the user a credit.
 */
export async function POST(req: Request) {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const text = String(body?.text || "").trim();
  const imageUrl = body?.image_url ? String(body.image_url).trim() : null;
  if (!text && !imageUrl) {
    return NextResponse.json({ error: "Empty post" }, { status: 400 });
  }
  if (imageUrl && !/^https:\/\//i.test(imageUrl)) {
    return NextResponse.json(
      { error: "The image must be a public https URL. Upload it first." },
      { status: 400 }
    );
  }

  const access = await getMetaAccess(session.id);
  if (!access.ok) {
    return NextResponse.json(
      { error: access.reason, code: access.code },
      { status: access.code === "token_expired" ? 401 : 400 }
    );
  }

  const charge = await chargeCredit(session, PRICE_PER_POST, "fb_post", "Post to Facebook");
  if (!charge.ok) {
    return NextResponse.json(
      { error: charge.error, code: charge.code },
      { status: charge.code === "insufficient_credits" ? 402 : 500 }
    );
  }

  const resp = imageUrl
    ? await graph<{ id?: string; post_id?: string }>(`${access.pageId}/photos`, {
        method: "POST",
        token: access.pageToken,
        params: { url: imageUrl, caption: text },
      })
    : await graph<{ id?: string; post_id?: string }>(`${access.pageId}/feed`, {
        method: "POST",
        token: access.pageToken,
        params: { message: text },
      });

  if (!resp.ok) {
    if (isAuthError(resp.error)) await markExpired(session.id);
    await refundCredit(
      session.id,
      PRICE_PER_POST,
      charge.correlationId,
      "Refund: Facebook post failed"
    );
    return NextResponse.json(
      {
        error: resp.reason,
        code: isAuthError(resp.error) ? "token_expired" : undefined,
        refunded: !!charge.correlationId,
      },
      { status: 502 }
    );
  }

  return NextResponse.json({
    ok: true,
    id: resp.data?.id || resp.data?.post_id || null,
  });
}
