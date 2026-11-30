import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { getLinkedInAccess } from "@/lib/linkedinToken";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CHANGE_LIMIT_DEFAULT = 2;

/**
 * GET /api/social/linkedin/status
 *
 * `connected` means "we can post right now", not merely "a row exists".
 * An access token that has aged out past its 60-day life reports as
 * disconnected with a `reason`, so the UI offers Reconnect instead of
 * showing a healthy green tick and failing at post time. Loading this
 * endpoint also renews the token when a refresh token is available, so
 * simply opening the page can repair a stale connection.
 */
export async function GET() {
  const session = await getUser();
  if (!session) return NextResponse.json({ connected: false }, { status: 401 });

  const access = await getLinkedInAccess(session.id);

  // Read-back for display: the member URN, and the expiry as it now
  // stands (getLinkedInAccess may just have refreshed it).
  const [accRows] = await db.execute(
    `SELECT member_urn, expires_at
       FROM social_accounts
      WHERE user_id = ? AND provider = 'linkedin'
      LIMIT 1`,
    [session.id]
  );
  const acc = (accRows as any[])[0] || null;

  const [usageRows] = await db.execute(
    `SELECT changes_used
       FROM social_connection_usage
      WHERE user_id = ? AND provider = 'linkedin'
      LIMIT 1`,
    [session.id]
  );
  const used = Number((usageRows as any[])[0]?.changes_used ?? 0);
  const changesLeft = Math.max(0, CHANGE_LIMIT_DEFAULT - used);

  return NextResponse.json({
    connected: access.ok,
    // Only explain an expiry. "Never connected" needs no prose — the UI
    // already says "Not connected" and shows a Connect button.
    reason: access.ok || access.code === "not_connected" ? null : access.reason,
    code: access.ok ? null : access.code,
    member_urn: acc?.member_urn ?? null,
    expires_at: acc?.expires_at ?? null,
    changes_limit: CHANGE_LIMIT_DEFAULT,
    changes_used: used,
    changes_left: changesLeft,
  });
}
