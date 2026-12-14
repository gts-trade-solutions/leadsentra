import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireRole, isStaff } from "@/lib/admin";
import {
  PORTAL_PAGE_KEYS,
  DEMO_PAGES,
  DEMO_INBOX_LIMIT,
  DEMO_SEND_LIMIT,
  DEMO_COMPANY_LIMIT,
  DEMO_CAMPAIGN_LIMIT,
  getAccountLimits,
  setAccountLimits,
  clearAccountLimits,
} from "@/lib/accountLimits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Per-account limits — the demo-account controls.
 *
 *   GET    → current limits (null when the account is unrestricted)
 *   PUT    → set them; { reset_sends: true } puts the send counter back to 0
 *   DELETE → lift every restriction
 *
 * Admin-only. Staff accounts are refused a limits row on purpose: a capped
 * admin is a support ticket waiting to happen, and an admin can lift their own
 * cap anyway, so the cap would be decoration.
 */

async function loadUser(id: string) {
  const [rows] = await db.execute(
    "SELECT id, email, full_name, role FROM users WHERE id = ? LIMIT 1",
    [id]
  );
  return (rows as any[])[0] || null;
}

function view(limits: Awaited<ReturnType<typeof getAccountLimits>>) {
  if (!limits) return null;
  return {
    inbox_limit: limits.inboxLimit,
    send_limit: limits.sendLimit,
    sends_used: limits.sendsUsed,
    sends_remaining:
      limits.sendLimit == null ? null : Math.max(0, limits.sendLimit - limits.sendsUsed),
    company_limit: limits.companyLimit,
    catalogue: limits.catalogue,
    campaign_limit: limits.campaignLimit,
    campaigns_used: limits.campaignsUsed,
    campaigns_remaining:
      limits.campaignLimit == null
        ? null
        : Math.max(0, limits.campaignLimit - limits.campaignsUsed),
    pages: limits.pages,
    note: limits.note,
  };
}

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const gate = await requireRole("admin");
  if ("response" in gate) return gate.response;

  const target = await loadUser(params.id);
  if (!target) return NextResponse.json({ error: "Not found" }, { status: 404 });

  return NextResponse.json({
    user_id: params.id,
    email: target.email,
    role: target.role,
    limits: view(await getAccountLimits(params.id)),
    all_pages: PORTAL_PAGE_KEYS,
    demo_defaults: {
      inbox_limit: DEMO_INBOX_LIMIT,
      send_limit: DEMO_SEND_LIMIT,
      company_limit: DEMO_COMPANY_LIMIT,
      campaign_limit: DEMO_CAMPAIGN_LIMIT,
      pages: DEMO_PAGES,
    },
  });
}

/**
 * PUT body (every field optional, and anything omitted keeps its value):
 *   inbox_limit:     number | null   — null lifts the inbox cap
 *   send_limit:      number | null   — null lifts the send cap
 *   company_limit:   number | null   — null unlocks the whole catalogue
 *   catalogue:       "own" | "all"   — "all" puts every company in the
 *                                      database in the catalogue, locked
 *   campaign_limit:  number | null   — null lifts the cap on campaign runs
 *   pages:           string[] | null — null allows every page
 *   note:            string | null
 *   reset_sends:     true            — hand the email allowance back
 *   reset_campaigns: true            — hand the campaign allowance back
 *   demo:            true            — apply the standard demo preset
 */
export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const gate = await requireRole("admin");
  if ("response" in gate) return gate.response;

  const target = await loadUser(params.id);
  if (!target) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (isStaff(target.role)) {
    return NextResponse.json(
      { error: "Limits can only be set on a non-staff account. Change the role first." },
      { status: 400 }
    );
  }

  const body = await req.json().catch(() => ({} as any));

  // The demo preset, so the common case is one click and the numbers live in
  // one place (lib/accountLimits.ts) rather than in the UI.
  if (body?.demo === true) {
    const limits = await setAccountLimits(params.id, {
      inboxLimit: DEMO_INBOX_LIMIT,
      sendLimit: DEMO_SEND_LIMIT,
      sendsUsed: 0,
      companyLimit: DEMO_COMPANY_LIMIT,
      campaignLimit: DEMO_CAMPAIGN_LIMIT,
      campaignsUsed: 0,
      pages: DEMO_PAGES,
      note: body.note === undefined ? "Demo account" : body.note,
    });
    return NextResponse.json({ ok: true, limits: view(limits) });
  }

  const patch: Parameters<typeof setAccountLimits>[1] = {};

  for (const [key, field] of [
    ["inbox_limit", "inboxLimit"],
    ["send_limit", "sendLimit"],
    ["company_limit", "companyLimit"],
    ["campaign_limit", "campaignLimit"],
  ] as const) {
    if (body?.[key] === undefined) continue;
    if (body[key] === null) {
      (patch as any)[field] = null;
      continue;
    }
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < 0) {
      return NextResponse.json(
        { error: `${key} must be a number of 0 or more, or null to remove the cap.` },
        { status: 400 }
      );
    }
    (patch as any)[field] = Math.floor(n);
  }

  if (body?.pages !== undefined) {
    if (body.pages !== null && !Array.isArray(body.pages)) {
      return NextResponse.json(
        { error: "pages must be an array of page keys, or null for every page." },
        { status: 400 }
      );
    }
    if (Array.isArray(body.pages)) {
      const known = new Set<string>(PORTAL_PAGE_KEYS);
      const unknown = body.pages.filter((p: unknown) => typeof p !== "string" || !known.has(p));
      if (unknown.length) {
        return NextResponse.json(
          { error: `Unknown page keys: ${unknown.join(", ")}` },
          { status: 400 }
        );
      }
    }
    patch.pages = body.pages;
  }

  if (body?.catalogue !== undefined) {
    const v = String(body.catalogue).trim().toLowerCase();
    if (v !== "own" && v !== "all") {
      return NextResponse.json(
        { error: "catalogue must be 'own' or 'all'." },
        { status: 400 }
      );
    }
    patch.catalogue = v as "own" | "all";
  }

  if (body?.note !== undefined) {
    patch.note = body.note === null ? null : String(body.note).slice(0, 255);
  }
  if (body?.reset_sends === true) patch.sendsUsed = 0;
  else if (body?.sends_used !== undefined) {
    const n = Number(body.sends_used);
    if (!Number.isFinite(n) || n < 0) {
      return NextResponse.json({ error: "sends_used must be 0 or more." }, { status: 400 });
    }
    patch.sendsUsed = Math.floor(n);
  }

  if (body?.reset_campaigns === true) patch.campaignsUsed = 0;
  else if (body?.campaigns_used !== undefined) {
    const n = Number(body.campaigns_used);
    if (!Number.isFinite(n) || n < 0) {
      return NextResponse.json({ error: "campaigns_used must be 0 or more." }, { status: 400 });
    }
    patch.campaignsUsed = Math.floor(n);
  }

  if (!Object.keys(patch).length) {
    return NextResponse.json({ error: "No limits to change" }, { status: 400 });
  }

  const limits = await setAccountLimits(params.id, patch);
  return NextResponse.json({ ok: true, limits: view(limits) });
}

/** Lift every restriction — the account becomes an ordinary one. */
export async function DELETE(_req: Request, { params }: { params: { id: string } }) {
  const gate = await requireRole("admin");
  if ("response" in gate) return gate.response;

  const target = await loadUser(params.id);
  if (!target) return NextResponse.json({ error: "Not found" }, { status: 404 });

  await clearAccountLimits(params.id);
  return NextResponse.json({ ok: true, limits: null });
}
