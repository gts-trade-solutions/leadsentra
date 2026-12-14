import { NextResponse } from "next/server";
import { db } from "@/lib/db";

/**
 * Restricted accounts — the demo-login mechanism.
 *
 * A demo account is an ordinary `user` row with one row in `account_limits`
 * saying how far it may go: how many inbox messages it may read, how many
 * emails it may ever send, how many companies it may open, how many campaigns
 * it may run, and which portal pages it may see. Accounts with no row are
 * unrestricted, so adding this changed nothing for anyone already signed up.
 *
 * Why a table and not a `demo` role: a new role would have to be taught to
 * every predicate in lib/roles.ts and every `role === 'user'` check in the
 * app, and the caps would then be the same for every demo account forever.
 * A row per account keeps the role system untouched and lets an admin hand
 * out a tighter or looser demo without a deploy.
 *
 * The send and campaign caps are LIFETIME totals, not per-day: a demo password
 * gets passed around, and a daily allowance would make it a small, renewable
 * spam budget. An admin clears the counters when the account should be
 * reusable again.
 *
 * The company cap works differently from the others on purpose. It does not
 * hide the rest of the catalogue — it locks them. The account sees every
 * company it is entitled to see, opens `company_limit` of them for free, and
 * pays credits to open any of the others. That is the bargain the product
 * already makes for contacts (unlocked_contacts) and for company assets
 * (company_assets_unlocks); a demo that shows it is demonstrating the product
 * rather than a cut-down copy of it.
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
export const DEMO_COMPANY_LIMIT = 10;
export const DEMO_CAMPAIGN_LIMIT = 3;

/** Credits an unlock costs when `credits_prices` has no row for it. */
const COMPANY_UNLOCK_FALLBACK_PRICE = 5;

export type AccountLimits = {
  userId: string;
  /** Most inbox messages the account may list and open. null = no cap. */
  inboxLimit: number | null;
  /** Lifetime cap on emails sent. null = no cap. */
  sendLimit: number | null;
  sendsUsed: number;
  /** Companies openable without paying credits. null = no cap. */
  companyLimit: number | null;
  /**
   * Which companies are in this account's catalogue at all.
   *
   *   "own" — only what any user of this app sees: its own rows, global rows,
   *     and companies it is an approved member of. The default, and the only
   *     value that exposes nothing a normal account could not already see.
   *
   *   "all" — every company in the database, locked except the free allowance.
   *     An explicit opt-in, because it means a shared demo password shows the
   *     name, industry, size and town of every company any customer has
   *     loaded, and sells their contacts to whoever holds the credits. Set it
   *     only for a demo whose catalogue is MEANT to be the whole book.
   */
  catalogue: "own" | "all";
  /** Lifetime cap on campaign runs. null = no cap. */
  campaignLimit: number | null;
  campaignsUsed: number;
  /** Allowed /portal page keys. null = every page (cap the data only). */
  pages: PortalPageKey[] | null;
  note: string | null;
};

/**
 * Idempotently create the table and the columns added after it, the same
 * pattern lib/modPageAccess.ts uses, so a deploy that forgets the migration
 * still works rather than 500-ing every mail request.
 *
 * Memoised per process: this used to run a CREATE TABLE IF NOT EXISTS on every
 * single read, and the column check below would have doubled that. One pass
 * per boot is enough — nothing drops these tables while the server is up. A
 * failure clears the memo so the next request tries again.
 */
let ensured: Promise<void> | null = null;

export function ensureAccountLimitsTable(): Promise<void> {
  if (!ensured) {
    ensured = ensureSchema().catch((e) => {
      ensured = null;
      throw e;
    });
  }
  return ensured;
}

async function ensureSchema(): Promise<void> {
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

  await db.execute(`
    CREATE TABLE IF NOT EXISTS company_view_unlocks (
      user_id     VARCHAR(64) NOT NULL,
      company_id  VARCHAR(64) NOT NULL,
      credits     INT         NOT NULL DEFAULT 0,
      unlocked_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, company_id),
      KEY idx_company_view_unlocks_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Columns added by 2026-12-14_account_limits_catalogue.sql. A table that
  // predates it is missing them, and every SELECT below names them.
  const [cols] = await db.execute(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'account_limits'`
  );
  const have = new Set((cols as any[]).map((c) => String(c.COLUMN_NAME)));
  const additions: Array<[string, string]> = [
    ["company_limit", "ADD COLUMN company_limit INT NULL AFTER sends_used"],
    ["campaign_limit", "ADD COLUMN campaign_limit INT NULL AFTER company_limit"],
    ["campaigns_used", "ADD COLUMN campaigns_used INT NOT NULL DEFAULT 0 AFTER campaign_limit"],
    ["catalogue", "ADD COLUMN catalogue VARCHAR(16) NULL AFTER campaigns_used"],
  ];
  for (const [name, clause] of additions) {
    if (have.has(name)) continue;
    // Not fatal: a concurrent boot may have added it a moment ago.
    await db.execute(`ALTER TABLE account_limits ${clause}`).catch((e) => {
      console.error(`[accountLimits] could not add ${name}:`, e?.message || e);
    });
  }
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
    `SELECT user_id, inbox_limit, send_limit, sends_used,
            company_limit, campaign_limit, campaigns_used, catalogue, pages, note
       FROM account_limits WHERE user_id = ? LIMIT 1`,
    [userId]
  );
  const row = (rows as any[])[0];
  if (!row) return null;
  return {
    userId: String(row.user_id),
    inboxLimit: toInt(row.inbox_limit),
    sendLimit: toInt(row.send_limit),
    sendsUsed: Number(row.sends_used || 0),
    companyLimit: toInt(row.company_limit),
    catalogue: String(row.catalogue || "own") === "all" ? "all" : "own",
    campaignLimit: toInt(row.campaign_limit),
    campaignsUsed: Number(row.campaigns_used || 0),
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
    companyLimit?: number | null;
    catalogue?: "own" | "all";
    campaignLimit?: number | null;
    campaignsUsed?: number;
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
  if (patch.inboxLimit !== undefined)    { sets.push("inbox_limit = ?");    vals.push(patch.inboxLimit); }
  if (patch.sendLimit !== undefined)     { sets.push("send_limit = ?");     vals.push(patch.sendLimit); }
  if (patch.sendsUsed !== undefined)     { sets.push("sends_used = ?");     vals.push(Math.max(0, Math.floor(patch.sendsUsed))); }
  if (patch.companyLimit !== undefined)  { sets.push("company_limit = ?");  vals.push(patch.companyLimit); }
  if (patch.catalogue !== undefined)     { sets.push("catalogue = ?");      vals.push(patch.catalogue === "all" ? "all" : "own"); }
  if (patch.campaignLimit !== undefined) { sets.push("campaign_limit = ?"); vals.push(patch.campaignLimit); }
  if (patch.campaignsUsed !== undefined) { sets.push("campaigns_used = ?"); vals.push(Math.max(0, Math.floor(patch.campaignsUsed))); }
  if (pagesJson !== undefined)           { sets.push("pages = ?");          vals.push(pagesJson); }
  if (patch.note !== undefined)          { sets.push("note = ?");           vals.push(patch.note); }

  await db.execute(
    `INSERT INTO account_limits
       (user_id, inbox_limit, send_limit, sends_used,
        company_limit, catalogue, campaign_limit, campaigns_used, pages, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE ${sets.length ? sets.join(", ") : "user_id = user_id"}`,
    [
      userId,
      patch.inboxLimit ?? null,
      patch.sendLimit ?? null,
      Math.max(0, Math.floor(patch.sendsUsed ?? 0)),
      patch.companyLimit ?? null,
      patch.catalogue === "all" ? "all" : "own",
      patch.campaignLimit ?? null,
      Math.max(0, Math.floor(patch.campaignsUsed ?? 0)),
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

// ---------------------------------------------------------------------------
// Campaign cap
// ---------------------------------------------------------------------------

/**
 * What a campaign send is allowed to do, and how to hand back what it did not
 * use.
 *
 * There are two ways a restricted account can be metered, and the route must
 * not have to know which one it is under:
 *
 *   campaign_limit set — the unit is the RUN. One send of a campaign spends
 *     one of the account's campaigns however many people it reaches, and the
 *     run's audience is trimmed to `send_limit` so "3 campaigns" cannot mean
 *     three blasts at the whole database. The per-email counter is left alone;
 *     `send_limit` is the per-run ceiling here, not a shared budget, so the
 *     account's one-off emails (inbox replies, invoices, test sends) stay
 *     independent of its campaigns.
 *
 *   campaign_limit unset, send_limit set — the unit is the EMAIL, which is how
 *     this worked before campaigns were metered: the run claims as many sends
 *     as it means to make and returns the rest.
 *
 * `settle` is what closes either one out, and is safe to call more than once.
 */
export type CampaignSendGrant = {
  /** Most recipients this run may take, or null for no cap. */
  recipientCap: number | null;
  /** Hand back what the run did not use, given how many it actually sent. */
  settle(sent: number): Promise<void>;
};

export type CampaignSendDecision =
  | { ok: true; grant: CampaignSendGrant }
  | { ok: false; response: NextResponse };

const noopGrant: CampaignSendGrant = {
  recipientCap: null,
  settle: async () => {},
};

/**
 * Claim the allowance for one campaign send of up to `requested` recipients.
 *
 * Claimed BEFORE any recipient is marked sent: a batch that claimed rows first
 * and checked after would strand them as sent-but-never-mailed.
 */
export async function reserveCampaignSend(
  userId: string,
  requested: number
): Promise<CampaignSendDecision> {
  const limits = await getAccountLimits(userId);
  if (!limits) return { ok: true, grant: noopGrant };

  if (limits.campaignLimit != null) {
    // One conditional UPDATE, for the same reason reserveSends uses one: two
    // simultaneous sends must not both take the last campaign.
    const [res]: any = await db.execute(
      `UPDATE account_limits
          SET campaigns_used = campaigns_used + 1
        WHERE user_id = ?
          AND campaign_limit IS NOT NULL
          AND campaigns_used + 1 <= campaign_limit`,
      [userId]
    );

    if (!Number(res?.affectedRows || 0)) {
      const now = await getAccountLimits(userId);
      const limit = now?.campaignLimit ?? limits.campaignLimit;
      const used = now?.campaignsUsed ?? limits.campaignsUsed;
      return {
        ok: false,
        response: campaignLimitResponse({
          limit,
          used,
          remaining: Math.max(0, limit - used),
        }),
      };
    }

    let settled = false;
    return {
      ok: true,
      grant: {
        recipientCap: limits.sendLimit,
        settle: async (sent: number) => {
          if (settled) return;
          settled = true;
          // A run that reached nobody — an empty queue, a duplicate click, a
          // dry run — has not shown the demo anything, so it is not one of the
          // three. Only a send that actually went out costs a campaign.
          if (sent > 0) return;
          await releaseCampaignRun(userId);
        },
      },
    };
  }

  if (limits.sendLimit == null) return { ok: true, grant: noopGrant };

  // Legacy per-email metering. Math.max(..., 1) keeps the reservation from
  // asking for zero when the allowance is spent: asking for one and being
  // refused is what produces the "you have used all N" message with the
  // account's real figures in it.
  const want = Math.max(1, Math.min(requested, Math.max(limits.sendLimit - limits.sendsUsed, 1)));
  const reservation = await reserveSends(userId, want);
  if (!reservation.ok) return { ok: false, response: sendLimitResponse(reservation) };

  let settled = false;
  return {
    ok: true,
    grant: {
      recipientCap: reservation.reserved,
      settle: async (sent: number) => {
        if (settled) return;
        settled = true;
        await releaseSends(userId, Math.max(0, reservation.reserved - sent));
      },
    },
  };
}

/** Hand back a campaign run. Never throws, for the reason releaseSends does not. */
export async function releaseCampaignRun(userId: string): Promise<void> {
  try {
    await db.execute(
      `UPDATE account_limits
          SET campaigns_used = GREATEST(0, campaigns_used - 1)
        WHERE user_id = ?`,
      [userId]
    );
  } catch (e) {
    console.error("[accountLimits] could not release a reserved campaign run", e);
  }
}

/** How many campaign runs are left, or null when the account is unrestricted. */
export async function remainingCampaigns(userId: string): Promise<number | null> {
  const limits = await getAccountLimits(userId);
  if (!limits || limits.campaignLimit == null) return null;
  return Math.max(0, limits.campaignLimit - limits.campaignsUsed);
}

/** 403 explaining that the demo's campaigns are spent. */
export function campaignLimitResponse(r: {
  limit: number;
  used: number;
  remaining: number;
}): NextResponse {
  const error =
    r.remaining > 0
      ? `This demo account has ${r.remaining} of its ${r.limit} campaigns left.`
      : `This demo account has sent all ${r.limit} of the campaigns it may send. Ask the team to reset it to carry on.`;
  return NextResponse.json(
    { error, code: "campaign_limit_reached", limit: r.limit, used: r.used, remaining: r.remaining },
    { status: 403 }
  );
}

// ---------------------------------------------------------------------------
// Company catalogue
// ---------------------------------------------------------------------------

/** What opening a company costs this installation, in credits. */
export async function companyUnlockPrice(): Promise<number> {
  try {
    const [rows] = await db.execute(
      "SELECT price FROM credits_prices WHERE feature = 'company_unlock' LIMIT 1"
    );
    const p = Number((rows as any[])[0]?.price);
    return Number.isFinite(p) && p >= 0 ? p : COMPANY_UNLOCK_FALLBACK_PRICE;
  } catch {
    return COMPANY_UNLOCK_FALLBACK_PRICE;
  }
}

export type CompanyGate = {
  /** The cap in force, for the "10 of 28" line in the UI. */
  limit: number;
  /** Which companies are in the catalogue — see AccountLimits.catalogue. */
  scope: "own" | "all";
  /** Price of opening one more. */
  price: number;
  /** Company ids the account may open: its free allowance plus what it paid for. */
  open: Set<string>;
  /** How many of the free allowance are spoken for. */
  freeUsed: number;
  paidCount: number;
};

/**
 * Which companies a capped account may open, and which are locked.
 *
 * The free allowance is the account's own companies, oldest first, up to
 * `company_limit`. Oldest first so the set is STABLE: taking the newest would
 * silently re-lock a company the moment another was added, and a demo that
 * loses a page it was just looking at reads as a bug.
 *
 * Paid unlocks sit on top of the allowance rather than inside it — the point
 * of spending credits is to get further than the free ten, not to swap one
 * company for another.
 *
 * Returns null for an account with no company cap, which is every real
 * customer and the path that costs nothing.
 */
export async function companyGate(userId: string): Promise<CompanyGate | null> {
  const limits = await getAccountLimits(userId);
  if (!limits || limits.companyLimit == null) return null;

  const limit = Math.max(0, limits.companyLimit);

  const [freeRows] = await db.execute(
    `SELECT company_id FROM companies
      WHERE user_id = ?
      ORDER BY created_at ASC, company_id ASC
      LIMIT ${limit}`,
    [userId]
  );
  const [paidRows] = await db.execute(
    "SELECT company_id FROM company_view_unlocks WHERE user_id = ?",
    [userId]
  );

  const open = new Set<string>();
  for (const r of freeRows as any[]) open.add(String(r.company_id));
  const freeUsed = open.size;
  for (const r of paidRows as any[]) open.add(String(r.company_id));

  return {
    limit,
    scope: limits.catalogue,
    price: await companyUnlockPrice(),
    open,
    freeUsed,
    paidCount: (paidRows as any[]).length,
  };
}

/**
 * Fields a locked row must not carry.
 *
 * A locked company still shows what it is — name, industry, size, where it is,
 * how many people are on file — because that is what makes it worth opening.
 * What it withholds is every way to reach it. Blanking them server-side rather
 * than hiding them in the table is the point: a locked row's phone number must
 * not be sitting in the JSON for anyone who opens the network tab.
 */
export function maskLockedCompany<T extends Record<string, any>>(row: T): T {
  return {
    ...row,
    phone: "",
    phone_main: "",
    website: "",
    linkedin: "",
    facebook_url: "",
    instagram_url: "",
    email_general: "",
  };
}

/** 403 for a company this account has not opened. */
export function lockedCompanyResponse(price: number): NextResponse {
  return NextResponse.json(
    {
      error: `This company is locked. Unlock it for ${price} credit${price === 1 ? "" : "s"} to see its details.`,
      code: "company_locked",
      unlock_price: price,
    },
    { status: 403 }
  );
}

/**
 * Guard for the routes that return one company. Returns the response to
 * return, or null to carry on.
 */
export async function guardCompanyView(
  userId: string,
  companyId: string
): Promise<NextResponse | null> {
  const gate = await companyGate(userId);
  if (!gate) return null;
  if (gate.open.has(String(companyId))) return null;
  return lockedCompanyResponse(gate.price);
}
