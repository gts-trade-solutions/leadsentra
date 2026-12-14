import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { isStaff } from "@/lib/admin";
import { companyGate, companyUnlockPrice } from "@/lib/accountLimits";
import { canReachCompany } from "@/lib/memberships";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Open one locked company for credits.
 *
 * Mirrors /api/company-assets/unlock: balance checked and debited inside one
 * transaction with the unlock row, so a crash between the two cannot take the
 * credits without granting anything, or grant without charging.
 */
export async function POST(
  req: Request,
  { params }: { params: { company_id: string } }
) {
  const session = await getUser();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const companyId = params.company_id;
  if (!companyId) {
    return NextResponse.json({ error: "Missing company_id" }, { status: 400 });
  }

  // The company has to exist and be one this account is entitled to see at
  // all. Without this the route would sell an unlock for any id a caller
  // cared to type, including another customer's — and the catalogue is only
  // ever the rows the list route already shows.
  const [compRows] = await db.execute(
    `SELECT company_id, user_id, company_name FROM companies
      WHERE company_id = ? LIMIT 1`,
    [companyId]
  );
  const company = (compRows as any[])[0];
  if (!company) {
    return NextResponse.json({ error: "Company not found" }, { status: 404 });
  }
  const gate = await companyGate(session.id);

  // Only what the account's own catalogue holds can be bought. A demo set to
  // catalogue = "all" is browsing the whole book, so for it that is any company
  // that exists; for everyone else it is the rows the list would have shown.
  if (!isStaff(session.role) && gate?.scope !== "all") {
    const reachable = await canReachCompany(session.id, companyId);
    if (!reachable) {
      return NextResponse.json({ error: "Company not found" }, { status: 404 });
    }
  }

  // An unrestricted account has nothing to unlock: every company it can see is
  // already open, and charging it would be taking credits for nothing.
  if (!gate) {
    return NextResponse.json({
      ok: true,
      status: "already_open",
      message: "This account can already open every company it can see.",
      charged: 0,
    });
  }

  if (gate.open.has(companyId)) {
    return NextResponse.json({
      ok: true,
      status: "already_unlocked",
      message: "Already unlocked.",
      charged: 0,
      balance: await getBalance(session.id),
    });
  }

  // Staff bypass, as every other unlock route does: record the unlock, charge
  // nothing.
  if (isStaff(session.role)) {
    await db.execute(
      `INSERT IGNORE INTO company_view_unlocks (user_id, company_id, credits)
       VALUES (?, ?, 0)`,
      [session.id, companyId]
    );
    await grantContacts(db, session.id, companyId);
    return NextResponse.json({
      ok: true,
      status: "unlocked",
      staff_bypass: true,
      charged: 0,
      balance: await getBalance(session.id),
    });
  }

  const price = await companyUnlockPrice();

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [walletRows] = await conn.execute(
      "SELECT balance FROM credits_wallets WHERE user_id = ? FOR UPDATE",
      [session.id]
    );
    const balance = Number((walletRows as any[])[0]?.balance ?? 0);
    if (balance < price) {
      await conn.rollback();
      return NextResponse.json(
        {
          error: "INSUFFICIENT_CREDITS",
          code: "insufficient_credits",
          required: price,
          balance,
        },
        { status: 402 }
      );
    }

    // INSERT first: its primary key is what makes a double-click charge once.
    // A second request finds the row already there, fails the insert, and the
    // transaction rolls back with the balance untouched.
    await conn.execute(
      `INSERT INTO company_view_unlocks (user_id, company_id, credits)
       VALUES (?, ?, ?)`,
      [session.id, companyId, price]
    );
    await conn.execute(
      "UPDATE credits_wallets SET balance = balance - ?, updated_at = NOW() WHERE user_id = ?",
      [price, session.id]
    );
    // `wallet` is the legacy mirror the topbar reads; the asset-unlock route
    // keeps both in step and so must this one, or the balance on screen stops
    // matching the one being spent.
    await conn.execute(
      "UPDATE wallet SET balance = balance - ? WHERE user_id = ?",
      [price, session.id]
    );
    await conn.execute(
      `INSERT INTO credits_ledger (user_id, delta, kind, correlation_id, note)
       VALUES (?, ?, 'debit', ?, ?)`,
      [
        session.id,
        -price,
        `company_unlock:${companyId}`,
        `Unlock company ${String(company.company_name || companyId).slice(0, 180)}`,
      ]
    );

    // The company's people come with it, as they do with the management pack.
    // Without this the unlock buys a phone number and nothing else: every
    // contact-based campaign audience joins unlocked_contacts_v, so the people
    // on an "unlocked" company would still be unmailable and the 5 credits
    // would have bought a row the account could look at but not use.
    const contacts = await grantContacts(conn, session.id, companyId);

    await conn.commit();
    return NextResponse.json({
      ok: true,
      status: "unlocked",
      company_id: companyId,
      charged: price,
      balance: balance - price,
      contacts_unlocked: contacts,
    });
  } catch (e: any) {
    try {
      await conn.rollback();
    } catch {}
    // ER_DUP_ENTRY: two clicks landed together and the other one won. That is
    // a success from here — the company is open and was charged for once.
    if (e?.code === "ER_DUP_ENTRY" || e?.errno === 1062) {
      return NextResponse.json({
        ok: true,
        status: "already_unlocked",
        message: "Already unlocked.",
        charged: 0,
        balance: await getBalance(session.id),
      });
    }
    return NextResponse.json(
      { error: e?.message || "Unlock failed" },
      { status: 500 }
    );
  } finally {
    conn.release();
  }
}

/**
 * Unlock every contact at this company for this user.
 *
 * Writes both tables for the same reason /api/contacts/unlock does: the view
 * the campaign audience reads is built on unlocked_contacts, while
 * contacts_unlocks is what the rest of the app checks. One without the other
 * leaves a contact half-unlocked.
 *
 * Returns how many rows the first insert created.
 */
async function grantContacts(
  q: { execute: (sql: string, params: any[]) => Promise<any> },
  userId: string,
  companyId: string
): Promise<number> {
  const [res] = await q.execute(
    `INSERT IGNORE INTO unlocked_contacts (user_id, contact_id)
     SELECT ?, id FROM contacts WHERE company_id = ?`,
    [userId, companyId]
  );
  await q.execute(
    `INSERT IGNORE INTO contacts_unlocks (user_id, contact_id)
     SELECT ?, id FROM contacts WHERE company_id = ?`,
    [userId, companyId]
  );
  return Number((res as any)?.affectedRows || 0);
}

async function getBalance(userId: string): Promise<number> {
  const [rows] = await db.execute(
    "SELECT balance FROM credits_wallets WHERE user_id = ? LIMIT 1",
    [userId]
  );
  return Number((rows as any[])[0]?.balance ?? 0);
}
