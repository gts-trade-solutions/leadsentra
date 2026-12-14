import { NextResponse } from "next/server";
import { db } from "@/lib/db";

/**
 * Restricted accounts — the demo-login mechanism.
 *
 * A demo account is an ordinary `user` row with one row in `account_limits`
 * saying how far it may go: how many inbox messages it may read, how many
 * emails it may ever send, and which portal pages it may open. Accounts with
 * no row are unrestricted, so adding this changed nothing for anyone already
 * signed up.
 *
 * Why a table and not a `demo` role: a new role would have to be taught to
 * every predicate in lib/roles.ts and every `role === 'user'` check in the
 * app, and the caps would then be the same for every demo account forever.
 * A row per account keeps the role system untouched and lets an admin hand
 * out a tighter or looser demo without a deploy.
 *
 * The send cap is a LIFETIME total, not per-day: a demo password gets passed
 * around, and a daily allowance would make it a small, renewable spam budget.
 * An admin clears `sends_used` when the account should be reusable again.
 */

/** Every top-level /portal page an allowlist can name. */
export const PORTAL_PAGE_KEYS = [
  "activity", "ai-intelligence", "analytics", "billing", "campaigns",
  "catalogues", "cms", "companies", "company-access", "contact-id-manager",
  "contacts", "crm-automation", "data-intelligence", "data-marketplace",
  "enterprise", "import-failures", "inbox", "integrations", "invoices",
  "marketing", "mobile", "multi-channel", "offer-analytics", "offers",
  "orders", "pipeline", "platform-admin", "reporting", "scalability",
  "sequences", "settings", "share-close", "support", "users-roles",
] as const;

export type PortalPageKey = typeof PORTAL_PAGE_KEYS[number];

/** What a demo account gets by default: read the mail, see who's in the CRM. */
export const DEMO_PAGES: PortalPageKey[] = ["inbox", "contacts", "campaigns"];

/** The caps a `create-demo-user` run applies. */
export const DEMO_INBOX_LIMIT = 10;
export const DEMO_SEND_LIMIT = 5;

export type AccountLimits = {
  userId: string;
  /** Most inbox messages the account may list and open. null = no cap. */
  inboxLimit: number | null;
  /** Lifetime cap on emails sent. null = no cap. */
  sendLimit: number | null;
  sendsUsed: number;
  /** Allowed /portal page keys. null = every page (cap mail only). */
  pages: PortalPageKey[] | null;
  note: string | null;
};

/**
 * Idempotently create the table. Called from every reader/writer below, the
 * same pattern lib/modPageAccess.ts uses, so a deploy that forgets the
 * migration still works rather than 500-ing every mail request.
 */
export async function ensureAccountLimitsTable(): Promise<void> {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS account_limits (
      user_id     VARCHAR(64)   NOT NULL,
      inbox_limit INT           NULL,
      send_limit  INT           NULL,
      sends_used  INT           NOT NULL DEFAULT 0,
      pages       TEXT          NULL,
      note        VARCHAR(255)  NULL,
      created_at  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

function parsePages(raw: unknown): PortalPageKey[] | null {
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return null;
    const known = new Set<string>(PORTAL_PAGE_KEYS);
    return parsed.filter((p): p is PortalPageKey => typeof p === "string" && known.has(p));
  } catch {
    return null;
  }
}

function toInt(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** The account's limits, or null when it is unrestricted. */
export async function getAccountLimits(userId: string): Promise<AccountLimits | null> {
  await ensureAccountLimitsTable();
  const [rows] = await db.execute(
    "SELECT user_id, inbox_limit, send_limit, sends_used, pages, note FROM account_limits WHERE user_id = ? LIMIT 1",
    [userId]
  );
  const row = (rows as any[])[0];
  if (!row) return null;
  return {
    userId: String(row.user_id),
    inboxLimit: toInt(row.inbox_limit),
    sendLimit: toInt(row.send_limit),
    sendsUsed: Number(row.sends_used || 0),
    pages: parsePages(row.pages),
    note: row.note ?? null,
  };
}

/**
 * Create or update an account's limits. Any field left undefined keeps its
 * current value, so an admin can lift the inbox cap without resetting the
 * send counter. `sendsUsed: 0` is how a demo account is handed out again.
 */
export async function setAccountLimits(
  userId: string,
  patch: {
    inboxLimit?: number | null;
    sendLimit?: number | null;
    sendsUsed?: number;
    pages?: PortalPageKey[] | string[] | null;
    note?: string | null;
  }
): Promise<AccountLimits | null> {
  await ensureAccountLimitsTable();

  const known = new Set<string>(PORTAL_PAGE_KEYS);
  const pagesJson =
    patch.pages === undefined
      ? undefined
      : patch.pages === null
      ? null
      : JSON.stringify(
          (patch.pages as string[]).filter((p) => typeof p === "string" && known.has(p))
        );

  // Insert the whole row, then update only the named columns. COALESCE on the
  // update side is wrong here — it cannot tell "leave alone" from "set to
  // NULL" — so the SET list is built from what the caller actually passed.
  const sets: string[] = [];
  const vals: any[] = [];
  if (patch.inboxLimit !== undefined) { sets.push("inbox_limit = ?"); vals.push(patch.inboxLimit); }
  if (patch.sendLimit !== undefined)  { sets.push("send_limit = ?");  vals.push(patch.sendLimit); }
  if (patch.sendsUsed !== undefined)  { sets.push("sends_used = ?");  vals.push(Math.max(0, Math.floor(patch.sendsUsed))); }
  if (pagesJson !== undefined)        { sets.push("pages = ?");       vals.push(pagesJson); }
  if (patch.note !== undefined)       { sets.push("note = ?");        vals.push(patch.note); }

  await db.execute(
    `INSERT INTO account_limits (user_id, inbox_limit, send_limit, sends_used, pages, note)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE ${sets.length ? sets.join(", ") : "user_id = user_id"}`,
    [
      userId,
      patch.inboxLimit ?? null,
      patch.sendLimit ?? null,
      Math.max(0, Math.floor(patch.sendsUsed ?? 0)),
      pagesJson ?? null,
      patch.note ?? null,
      ...vals,
    ]
  );
  return getAccountLimits(userId);
}

/** Lift every restriction — the account becomes a normal one again. */
export async function clearAccountLimits(userId: string): Promise<void> {
  await ensureAccountLimitsTable();
  await db.execute("DELETE FROM account_limits WHERE user_id = ?", [userId]);
}

// ---------------------------------------------------------------------------
// Inbox cap
// ---------------------------------------------------------------------------

/**
 * The number of messages this account may be shown, never more than it asked
 * for. Unrestricted accounts get `requested` back untouched.
 */
export async function cappedInboxLimit(userId: string, requested: number): Promise<number> {
  const limits = await getAccountLimits(userId);
  const want = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : 50;
  if (!limits?.inboxLimit) return want;
  return Math.min(want, limits.inboxLimit);
}

/**
 * Is this message one of the newest `inbox_limit` in the mailbox?
 *
 * Capping the list alone would be theatre: the demo account could still open
 * message 500 by typing its uid, because every single-message route takes the
 * uid straight from the URL. This is the check that makes "10 emails" the real
 * extent of the account. Unrestricted accounts skip the IMAP round-trip.
 *
 * `listUids` is injected rather than imported so this module stays free of
 * lib/imap (and of imapflow) for callers that only need the page allowlist.
 */
export async function isMessageWithinInboxCap(
  userId: string,
  uid: number,
  listUids: (limit: number) => Promise<number[]>
): Promise<{ allowed: true } | { allowed: false; limit: number }> {
  const limits = await getAccountLimits(userId);
  const cap = limits?.inboxLimit ?? null;
  if (!cap) return { allowed: true };
  const visible = await listUids(cap);
  return visible.includes(uid) ? { allowed: true } : { allowed: false, limit: cap };
}

/** 403 for a message outside the account's window. */
export function outsideInboxCapResponse(limit: number): NextResponse {
  return NextResponse.json(
    {
      error: `This demo account can only open the ${limit} most recent messages.`,
      code: "inbox_limit_reached",
      limit,
    },
    { status: 403 }
  );
}

// ---------------------------------------------------------------------------
// Send cap
// ---------------------------------------------------------------------------

export type SendReservation =
  | { ok: true; reserved: number; limited: boolean }
  | { ok: false; limit: number; used: number; remaining: number };

/**
 * Claim `count` sends against the account's lifetime allowance.
 *
 * The claim is one conditional UPDATE, so two sends racing cannot both pass
 * the last send in the budget — MySQL applies them one after the other and
 * the loser sees 0 affected rows. Mirrors chargeCredit/refundCredit in
 * lib/credits.ts: claim up front, hand back what the send did not use.
 */
export async function reserveSends(userId: string, count = 1): Promise<SendReservation> {
  if (count <= 0) return { ok: true, reserved: 0, limited: false };

  const limits = await getAccountLimits(userId);
  if (!limits || limits.sendLimit == null) return { ok: true, reserved: count, limited: false };

  const [res]: any = await db.execute(
    `UPDATE account_limits
        SET sends_used = sends_used + ?
      WHERE user_id = ?
        AND send_limit IS NOT NULL
        AND sends_used + ? <= send_limit`,
    [count, userId, count]
  );

  if (Number(res?.affectedRows || 0) > 0) {
    return { ok: true, reserved: count, limited: true };
  }

  // Re-read rather than trusting the figures from before the UPDATE: another
  // send may have spent the budget in between, and the error should say what
  // is actually left.
  const now = await getAccountLimits(userId);
  const limit = now?.sendLimit ?? limits.sendLimit;
  const used = now?.sendsUsed ?? limits.sendsUsed;
  return { ok: false, limit, used, remaining: Math.max(0, limit - used) };
}

/**
 * Hand back sends that were reserved but not spent — a batch that claimed 50
 * and sent 12, or a provider that rejected the message. Never throws: a
 * failed refund must not replace the real error the caller is reporting.
 */
export async function releaseSends(userId: string, count: number): Promise<void> {
  if (!Number.isFinite(count) || count <= 0) return;
  try {
    await db.execute(
      `UPDATE account_limits
          SET sends_used = GREATEST(0, sends_used - ?)
        WHERE user_id = ?`,
      [Math.floor(count), userId]
    );
  } catch (e) {
    console.error("[accountLimits] could not release reserved sends", e);
  }
}

/** How many sends are left, or null when the account is unrestricted. */
export async function remainingSends(userId: string): Promise<number | null> {
  const limits = await getAccountLimits(userId);
  if (!limits || limits.sendLimit == null) return null;
  return Math.max(0, limits.sendLimit - limits.sendsUsed);
}

/** 403 explaining that the demo allowance is spent. */
export function sendLimitResponse(r: { limit: number; used: number; remaining: number }): NextResponse {
  // Addressed to the person using the demo account, who cannot reset it
  // themselves — so it says who to ask, not which admin screen to open.
  const error =
    r.remaining > 0
      ? `This demo account has ${r.remaining} of its ${r.limit} emails left — too few for this send.`
      : `This demo account has used all ${r.limit} of the emails it may send. Ask the team to reset it to carry on.`;
  return NextResponse.json(
    { error, code: "send_limit_reached", limit: r.limit, used: r.used, remaining: r.remaining },
    { status: 403 }
  );
}

/**
 * Guard for the routes that send exactly one message. Returns the response to
 * return, or null to carry on.
 */
export async function guardSingleSend(userId: string): Promise<NextResponse | null> {
  const reservation = await reserveSends(userId, 1);
  return reservation.ok ? null : sendLimitResponse(reservation);
}
