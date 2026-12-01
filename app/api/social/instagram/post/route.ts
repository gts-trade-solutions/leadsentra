import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { getMetaAccess, markExpired } from "@/lib/metaToken";
import { graph, isAuthError } from "@/lib/metaApi";
import { chargeCredit, refundCredit } from "@/lib/credits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE_PER_POST = 1;

/** Instagram's publishing API accepts JPEG only — not PNG, WebP or GIF. */
const JPEG_EXT = /\.jpe?g(?:\?|#|$)/i;

/** Container polling: Meta fetches the image on its own schedule. */
const POLL_ATTEMPTS = 8;
const POLL_DELAY_MS = 1200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * POST /api/social/instagram/post
 * Body: { text: string, image_url: string (required) }
 *
 * Instagram publishes in two steps, both against the IG Business account that
 * hangs off the selected Facebook Page, using that Page's access token:
 *
 *   1) POST /{ig-user}/media         { image_url, caption } -> container id
 *   2) POST /{ig-user}/media_publish { creation_id }        -> post id
 *
 * Between them the container has to actually finish: Meta downloads the image
 * from `image_url` on its own servers, asynchronously, after step 1 returns.
 * Publishing straight away — as this route used to — races that download and
 * fails intermittently with "Media ID is not available", more often the larger
 * the image. So step 1.5 polls the container until it reports FINISHED.
 *
 * Credits are charged once, immediately before step 1, and refunded on every
 * failure after that point. Previously the debit happened before any Graph
 * call and was never returned, so a user hitting a systemic failure (expired
 * token, non-JPEG image, retired API version) paid a credit per attempt and
 * published nothing.
 */
export async function POST(req: Request) {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const text = String(body?.text || "").trim();
  const imageUrl = body?.image_url ? String(body.image_url).trim() : null;

  // ---- Validate the image before spending anything -----------------------
  if (!imageUrl) {
    return NextResponse.json(
      { error: "Instagram requires an image — attach one or generate with AI." },
      { status: 400 }
    );
  }
  if (!/^https:\/\//i.test(imageUrl)) {
    return NextResponse.json(
      {
        error:
          "Instagram needs a public https image URL. Upload the image first so it has one.",
      },
      { status: 400 }
    );
  }
  // Catch the wrong format here rather than paying a credit to learn it from
  // Meta as error 36001. The uploader converts to JPEG, so a non-JPEG URL now
  // means an image from somewhere else (an older post, a pasted link).
  if (!JPEG_EXT.test(imageUrl)) {
    return NextResponse.json(
      {
        error:
          "Instagram only accepts JPEG images. Re-upload this picture — it will be converted to JPEG automatically.",
        code: "not_jpeg",
      },
      { status: 400 }
    );
  }

  // ---- Resolve the connection -------------------------------------------
  const access = await getMetaAccess(session.id);
  if (!access.ok) {
    return NextResponse.json(
      { error: access.reason, code: access.code },
      { status: access.code === "token_expired" ? 401 : 400 }
    );
  }

  const igId = access.instagramUserId;
  if (!igId) {
    return NextResponse.json(
      {
        error: `The selected Page${
          access.pageName ? ` (${access.pageName})` : ""
        } has no Instagram Business account linked. Link one in Meta Business Suite, then press Refresh Pages here.`,
        code: "no_instagram_account",
      },
      { status: 400 }
    );
  }

  // ---- Charge, then publish ---------------------------------------------
  const charge = await chargeCredit(session, PRICE_PER_POST, "ig_post", "Post to Instagram");
  if (!charge.ok) {
    return NextResponse.json(
      { error: charge.error, code: charge.code },
      { status: charge.code === "insufficient_credits" ? 402 : 500 }
    );
  }
  const { correlationId } = charge;

  /** Give the credit back, then report why the post failed. */
  const fail = async (reason: string, status: number, code?: string) => {
    await refundCredit(session.id, PRICE_PER_POST, correlationId, "Refund: Instagram post failed");
    return NextResponse.json(
      { error: reason, code, refunded: !!correlationId },
      { status }
    );
  };

  // Step 1 — create the media container.
  const created = await graph<{ id: string }>(`${igId}/media`, {
    method: "POST",
    token: access.pageToken,
    params: { image_url: imageUrl, caption: text },
  });

  if (!created.ok) {
    if (isAuthError(created.error)) await markExpired(session.id);
    return fail(created.reason, 502, isAuthError(created.error) ? "token_expired" : undefined);
  }

  const containerId = created.data?.id;
  if (!containerId) {
    return fail("Instagram did not return a media container id.", 502);
  }

  // Step 1.5 — wait for Meta to finish fetching the image.
  const ready = await waitForContainer(containerId, access.pageToken);
  if (!ready.ok) return fail(ready.reason, 502, ready.code);

  // Step 2 — publish.
  const published = await graph<{ id: string }>(`${igId}/media_publish`, {
    method: "POST",
    token: access.pageToken,
    params: { creation_id: containerId },
  });

  if (!published.ok) {
    if (isAuthError(published.error)) await markExpired(session.id);
    return fail(published.reason, 502);
  }

  if (!published.data?.id) {
    return fail("Instagram did not confirm the post was published.", 502);
  }

  return NextResponse.json({ ok: true, id: published.data.id });
}

/**
 * Polls a media container until Meta has finished fetching its image.
 *
 * `status_code` moves IN_PROGRESS -> FINISHED on success, or to ERROR /
 * EXPIRED when Meta could not use the media. ERROR is where a private storage
 * bucket or an unusable image actually surfaces, so its `status` text is worth
 * passing through — that is the message that tells the user what to fix.
 */
async function waitForContainer(
  containerId: string,
  token: string
): Promise<{ ok: true } | { ok: false; reason: string; code?: string }> {
  let lastStatus = "";

  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    const probe = await graph<{ status_code?: string; status?: string }>(containerId, {
      token,
      params: { fields: "status_code,status" },
      timeoutMs: 10_000,
    });

    if (!probe.ok) {
      // A failed poll is not a failed post; keep trying until we run out.
      lastStatus = probe.reason;
      await sleep(POLL_DELAY_MS);
      continue;
    }

    const code = probe.data?.status_code || "";
    lastStatus = probe.data?.status || code;

    if (code === "FINISHED") return { ok: true };

    if (code === "ERROR") {
      return {
        ok: false,
        reason:
          probe.data?.status ||
          "Instagram could not process the image. Check that it is a JPEG and that its URL is publicly reachable.",
        code: "media_error",
      };
    }

    if (code === "EXPIRED") {
      return {
        ok: false,
        reason: "The Instagram upload expired before it could be published. Try again.",
        code: "media_expired",
      };
    }

    // IN_PROGRESS (or an empty status_code on the first poll) — keep waiting.
    await sleep(POLL_DELAY_MS);
  }

  return {
    ok: false,
    reason: `Instagram is still processing the image after ${
      (POLL_ATTEMPTS * POLL_DELAY_MS) / 1000
    }s${lastStatus ? ` (${lastStatus})` : ""}. Try again in a moment.`,
    code: "media_timeout",
  };
}
