import { NextResponse } from "next/server";
import { getUser, findUserById } from "@/lib/auth";
import { getModeratorPages } from "@/lib/modPageAccess";
import { getAccountLimits } from "@/lib/accountLimits";

export const dynamic = "force-dynamic";

/**
 * `dynamic` governs Next's own rendering, not the browser's HTTP cache, and
 * this route was sending no Cache-Control at all — which lets a browser
 * heuristically reuse the answer. Every caller is told not to, here rather
 * than only at the one call site, because what this returns (role, page
 * allowlist, account limits) decides what the portal lets someone do.
 */
const NO_STORE = { "Cache-Control": "no-store, max-age=0, must-revalidate" };

export async function GET() {
  const session = await getUser();
  if (!session) return NextResponse.json({ user: null }, { headers: NO_STORE });

  const user = await findUserById(session.id);
  if (!user) return NextResponse.json({ user: null }, { headers: NO_STORE });

  // For moderators, attach the page-access allowlist so AuthGuard can enforce
  // it client-side. null = full access (legacy default).
  let page_access: string[] | null = null;
  if (user.role === "moderator") {
    page_access = await getModeratorPages(user.id);
  }
  // Restrictions on a demo account: AuthGuard uses `pages` to keep the
  // account out of the rest of the portal, and the inbox uses the send
  // figures to tell the person how much of the allowance is left. These are
  // a convenience for the UI — every one of them is also enforced server
  // side, in lib/accountLimits.ts and the routes that call it.
  const limits = await getAccountLimits(user.id);

  return NextResponse.json({
    user: {
      ...user,
      page_access,
      limits: limits
        ? {
            inbox_limit: limits.inboxLimit,
            send_limit: limits.sendLimit,
            sends_used: limits.sendsUsed,
            sends_remaining:
              limits.sendLimit == null
                ? null
                : Math.max(0, limits.sendLimit - limits.sendsUsed),
            company_limit: limits.companyLimit,
            campaign_limit: limits.campaignLimit,
            campaigns_used: limits.campaignsUsed,
            campaigns_remaining:
              limits.campaignLimit == null
                ? null
                : Math.max(0, limits.campaignLimit - limits.campaignsUsed),
            pages: limits.pages,
          }
        : null,
    },
  }, { headers: NO_STORE });
}
