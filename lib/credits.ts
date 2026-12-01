import { db } from "@/lib/db";
import { isStaff } from "@/lib/admin";

/**
 * Credit charging for actions that can fail after the debit.
 *
 * The social post routes all followed the same shape: call spend_credit(),
 * then call the provider, then return the provider's error. When the provider
 * failed — an expired token, an image Instagram would not accept, a retired
 * API version — the credit stayed spent. Every retry cost another one, so a
 * user hitting a systemic failure could burn their balance without publishing
 * anything.
 *
 * `chargeCredit` + `refundCredit` close that hole. The pairing is deliberately
 * explicit rather than a wrapper around the whole post: the Instagram flow has
 * several failure points and needs to refund at each.
 *
 * Note on the ledger: spend_credit() writes `-amount` to credits_ledger
 * regardless of the `kind` argument it is passed, so a refund cannot be
 * expressed by calling it again with kind='credit' — that would debit twice.
 * refundCredit therefore reverses the debit directly, mirroring what
 * spend_credit did (credits_wallets + a credits_ledger row) with the sign
 * flipped.
 */

export type ChargeResult =
  | { ok: true; correlationId: string | null }
  | { ok: false; code: "insufficient_credits"; error: string }
  | { ok: false; code: "error"; error: string };

/**
 * Debits `amount` credits for `action`, returning the correlation id needed to
 * refund it. Staff are not charged and get `correlationId: null`, which
 * refundCredit treats as a no-op.
 */
export async function chargeCredit(
  user: { id: string; role?: string | null },
  amount: number,
  action: string,
  note: string
): Promise<ChargeResult> {
  if (isStaff(user.role)) return { ok: true, correlationId: null };

  const correlationId = `${action}:${user.id}:${Date.now()}`;

  try {
    await db.query("CALL spend_credit(?, ?, ?, ?, ?)", [
      user.id,
      amount,
      "debit",
      correlationId,
      note,
    ]);
    return { ok: true, correlationId };
  } catch (e: any) {
    const msg = String(e?.message || e);
    if (msg.includes("insufficient_credits")) {
      return { ok: false, code: "insufficient_credits", error: "Insufficient credits" };
    }
    return { ok: false, code: "error", error: msg };
  }
}

/**
 * Returns credits taken by `chargeCredit` when the action it paid for failed.
 *
 * Idempotent: the refund writes a ledger row keyed on `refund:<correlationId>`
 * and does nothing if that row already exists, so a double call (a retry, two
 * error paths both refunding) cannot credit twice.
 *
 * Never throws. A refund failure must not replace the real error the caller is
 * about to report — it is logged and swallowed.
 */
export async function refundCredit(
  userId: string,
  amount: number,
  correlationId: string | null,
  note: string
): Promise<void> {
  if (!correlationId || amount <= 0) return;

  const refundId = `refund:${correlationId}`;
  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();

    const [existing] = await conn.execute(
      "SELECT id FROM credits_ledger WHERE correlation_id = ? LIMIT 1",
      [refundId]
    );
    if ((existing as any[]).length) {
      await conn.rollback();
      return;
    }

    await conn.execute(
      `INSERT INTO credits_ledger (user_id, delta, kind, correlation_id, note)
       VALUES (?, ?, 'refund', ?, ?)`,
      [userId, amount, refundId, note]
    );

    // Mirror of spend_credit's debit, which only touches credits_wallets.
    await conn.execute(
      `INSERT INTO credits_wallets (user_id, balance) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE balance = balance + VALUES(balance),
                               updated_at = NOW()`,
      [userId, amount]
    );

    await conn.commit();
  } catch (e) {
    try {
      await conn.rollback();
    } catch {}
    console.error(`[credits/refund] failed for ${refundId}:`, e);
  } finally {
    conn.release();
  }
}
