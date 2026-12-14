import { NextResponse } from "next/server";
import { requireRole } from "@/lib/admin";
import { db } from "@/lib/db";
import { graph, GRAPH_VERSION, IG_PUBLISH_SCOPE, META_SCOPES } from "@/lib/metaApi";
import { parsePages } from "@/lib/metaToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/social/facebook/diagnostics   (admin only)
 *
 * Answers "why can't my users connect Instagram?" with facts instead of
 * guesses. The Meta side of this app fails in several ways that look identical
 * from the outside — a retired API version, an app still in Development mode,
 * permissions stuck on Standard Access, a private S3 bucket — and each one is
 * invisible until something downstream breaks.
 *
 * Every check reports ok / warn / fail with the fix attached. Checks that need
 * a connected account are skipped, not failed, when the caller has none.
 *
 * Note on what cannot be detected: Meta exposes no field for "is this app in
 * Development or Live mode". The honest proxy is which permissions the
 * connected user actually holds — a user outside the app's roles cannot hold
 * the Instagram ones unless they were granted Advanced Access, so a missing
 * permission on a non-admin's account is the signal.
 */

type Status = "ok" | "warn" | "fail" | "skip";
type Check = { name: string; status: Status; detail: string; fix?: string };

/**
 * Permissions Instagram publishing needs, and what each is for.
 *
 * The publishing one is read from IG_PUBLISH_SCOPE rather than spelled out
 * here. This list named `instagram_business_content_publish` — the Instagram
 * Login flow's permission, which the Facebook Login flow this app uses never
 * grants — so the check reported it missing on every account ever connected,
 * including healthy ones, and sent people to re-accept a prompt that could not
 * have fixed it.
 */
const REQUIRED_SCOPES: Record<string, string> = {
  pages_show_list: "list the Pages the user manages",
  pages_read_engagement: "read the selected Page",
  pages_manage_posts: "publish posts to the Page",
  instagram_basic: "see the Instagram account linked to the Page",
  [IG_PUBLISH_SCOPE]: "publish posts to Instagram",
};

export async function GET() {
  const gate = await requireRole("admin");
  if (!("user" in gate)) return gate.response;
  const user = gate.user;

  const checks: Check[] = [];

  // ---- 1. App credentials -------------------------------------------------
  const appId = process.env.FACEBOOK_APP_ID;
  const appSecret = process.env.FACEBOOK_APP_SECRET;
  const configId = process.env.FACEBOOK_CONFIG_ID;

  if (!appId || !appSecret) {
    checks.push({
      name: "App credentials",
      status: "fail",
      detail: `FACEBOOK_APP_ID is ${appId ? "set" : "MISSING"}, FACEBOOK_APP_SECRET is ${
        appSecret ? "set" : "MISSING"
      }.`,
      fix: "Set both in the deployment environment. Without them the Connect button cannot start an OAuth flow at all.",
    });
  } else {
    checks.push({
      name: "App credentials",
      status: "ok",
      detail: `App ${appId} configured${configId ? " (Login for Business, via config_id)" : " (classic login, via scopes)"}.`,
    });
  }

  // ---- 2. Graph API version still served ----------------------------------
  // An app access token is id|secret and needs no user, so this works even
  // with nobody connected. A retired version 400s here.
  if (appId && appSecret) {
    const probe = await graph<{ id: string; name?: string; link?: string }>(appId, {
      token: `${appId}|${appSecret}`,
      params: { fields: "id,name,link,privacy_policy_url,app_type,category" },
    });

    if (probe.ok) {
      checks.push({
        name: `Graph API ${GRAPH_VERSION}`,
        status: "ok",
        detail: `Live. Meta answered for app "${probe.data?.name ?? appId}".`,
      });

      // Live mode needs a privacy policy URL on file; its absence means the
      // app cannot have been switched to Live yet.
      const privacy = (probe.data as any)?.privacy_policy_url;
      checks.push({
        name: "Privacy policy URL",
        status: privacy ? "ok" : "fail",
        detail: privacy ? String(privacy) : "Not set on the Meta app.",
        fix: privacy
          ? undefined
          : "Meta requires a privacy policy URL (and a data deletion URL, icon and category) before the App Mode toggle will move to Live.",
      });
    } else {
      const retired = /version|deprecat|unsupported/i.test(probe.error?.message || "");
      checks.push({
        name: `Graph API ${GRAPH_VERSION}`,
        status: "fail",
        detail: probe.reason,
        fix: retired
          ? "Set FACEBOOK_API_VERSION to a version Meta still serves — see developers.facebook.com/docs/graph-api/changelog/versions/"
          : "Check that FACEBOOK_APP_ID and FACEBOOK_APP_SECRET belong to the same app and are not rotated.",
      });
    }
  } else {
    checks.push({
      name: `Graph API ${GRAPH_VERSION}`,
      status: "skip",
      detail: "Needs app credentials to test.",
    });
  }

  // ---- 3. This admin's own connection -------------------------------------
  const [rows] = await db.execute(
    `SELECT access_token, page_ids, selected_page_id, selected_page_name, expires_at
       FROM social_accounts
      WHERE user_id = ? AND provider = 'facebook'
      LIMIT 1`,
    [user.id]
  );
  const acc = (rows as any[])[0];

  if (!acc?.access_token) {
    checks.push({
      name: "Your Facebook connection",
      status: "skip",
      detail: "You have not connected Facebook on this account, so per-user checks are skipped.",
      fix: "Connect Facebook from Multi-channel to test the permissions an end user would get.",
    });
  } else {
    // ---- 3a. Granted vs declined permissions ------------------------------
    const perms = await graph<{ data: { permission: string; status: string }[] }>(
      "me/permissions",
      { token: acc.access_token }
    );

    if (!perms.ok) {
      checks.push({
        name: "Granted permissions",
        status: "fail",
        detail: perms.reason,
        fix: "Reconnect Facebook. If this says the token expired, that is the expected cure.",
      });
    } else {
      const granted = new Set(
        (perms.data?.data ?? [])
          .filter((p) => p.status === "granted")
          .map((p) => p.permission)
      );
      const missing = Object.keys(REQUIRED_SCOPES).filter((s) => !granted.has(s));

      checks.push({
        name: "Granted permissions",
        status: missing.length ? "fail" : "ok",
        detail: missing.length
          ? `Missing: ${missing.map((m) => `${m} (${REQUIRED_SCOPES[m]})`).join(", ")}.`
          : `All ${Object.keys(REQUIRED_SCOPES).length} Instagram permissions granted.`,
        fix: missing.length
          ? "If you are an admin of the Meta app and these are missing, reconnect and accept every prompt. If they are granted for you but your users cannot connect, the app is in Development mode or these permissions are still on Standard Access — both are fixed in the Meta dashboard, under App Mode and App Review."
          : undefined,
      });
    }

    // ---- 3b. A Page with Instagram linked ---------------------------------
    const pages = parsePages(acc.page_ids);
    const linked = pages.filter((p) => p.instagram_business_account_id);
    checks.push({
      name: "Instagram-linked Page",
      status: linked.length ? "ok" : "fail",
      detail: pages.length
        ? `${pages.length} Page(s), ${linked.length} with an Instagram Business account.`
        : "No Pages on this account.",
      fix: linked.length
        ? undefined
        : "Link an Instagram Business or Creator account to the Page in Meta Business Suite, then press Refresh Pages.",
    });

    // ---- 3c. Token age ----------------------------------------------------
    const expiresAt = acc.expires_at ? new Date(acc.expires_at) : null;
    if (expiresAt) {
      const daysLeft = Math.round((expiresAt.getTime() - Date.now()) / 86_400_000);
      checks.push({
        name: "Token expiry",
        status: daysLeft <= 0 ? "fail" : daysLeft < 7 ? "warn" : "ok",
        detail:
          daysLeft <= 0
            ? `Expired ${Math.abs(daysLeft)} day(s) ago.`
            : `${daysLeft} day(s) left.`,
        fix: daysLeft < 7 ? "Reconnect Facebook — Meta tokens last about 60 days." : undefined,
      });
    }
  }

  // ---- 4. Image hosting ---------------------------------------------------
  // The check that was still open: Instagram refuses any image it cannot
  // fetch anonymously, and putObject cannot tell us whether it can.
  const bucket = process.env.AWS_S3_BUCKET_NAME;
  if (!bucket) {
    checks.push({
      name: "Image hosting",
      status: "fail",
      detail: "AWS_S3_BUCKET_NAME is not set, so social image uploads cannot work.",
      fix: "Set the bucket name and credentials in the environment.",
    });
  } else {
    const base = (
      process.env.NEXT_PUBLIC_S3_BUCKET_URL ||
      `https://${bucket}.s3.${process.env.AWS_REGION || "ap-south-1"}.amazonaws.com/`
    ).replace(/\/?$/, "/");

    // A missing object answers 404 on a public bucket and 403 on a private
    // one — which tells us what we need without uploading anything.
    const probeUrl = `${base}uploads/.diagnostics-probe-${Date.now()}`;
    let code = 0;
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 6000);
      const r = await fetch(probeUrl, { method: "HEAD", signal: controller.signal, cache: "no-store" });
      clearTimeout(t);
      code = r.status;
    } catch {
      code = 0;
    }

    checks.push({
      name: "Image hosting is public",
      status: code === 404 ? "ok" : code === 403 ? "fail" : "warn",
      detail:
        code === 404
          ? `Bucket answers anonymously (404 for a missing key) — Instagram will be able to fetch uploads.`
          : code === 403
          ? `Bucket returns 403 to anonymous requests. Instagram cannot download images from it.`
          : `Could not reach ${base} (status ${code || "no response"}).`,
      fix:
        code === 403
          ? "Add a bucket policy granting public s3:GetObject on the uploads/* prefix, or set S3_PUBLIC_ACL=true if this bucket still has ACLs enabled."
          : code === 404
          ? undefined
          : "Check NEXT_PUBLIC_S3_BUCKET_URL and that the bucket is reachable from this server.",
    });
  }

  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;

  return NextResponse.json({
    ok: failed === 0,
    requested_scopes: META_SCOPES,
    summary: failed
      ? `${failed} blocking problem${failed === 1 ? "" : "s"}${warned ? `, ${warned} warning${warned === 1 ? "" : "s"}` : ""}.`
      : warned
      ? `No blocking problems, ${warned} warning${warned === 1 ? "" : "s"}.`
      : "All checks passed.",
    graph_version: GRAPH_VERSION,
    checks,
    note: "Meta publishes no API for an app's Development/Live mode. If every check here passes but your users still see \"App not active\", the app is in Development mode — switch App Mode to Live and get Advanced Access for the Instagram permissions in App Review.",
  });
}
