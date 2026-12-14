import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { resolveMailAccount, toImapConfig } from "@/lib/mailAccount";
import { describeImapError, listMessages } from "@/lib/imap";
import { cappedInboxLimit } from "@/lib/accountLimits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/mail/messages?limit=50&search=...
 * Lists the most recent INBOX messages for the connected mailbox.
 */
export async function GET(req: Request) {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const row = await resolveMailAccount(session.id, url.searchParams.get("account_id"));
  if (!row) {
    return NextResponse.json({ error: "No mailbox connected", connected: false }, { status: 409 });
  }

  // A demo account is capped at the newest few messages. cappedInboxLimit
  // hands back whatever was asked for when the account has no cap, so this
  // changes nothing for a normal user.
  const limit = await cappedInboxLimit(session.id, Number(url.searchParams.get("limit") || 50));
  const search = url.searchParams.get("search") || "";
  const mailbox = url.searchParams.get("mailbox") || "INBOX";

  try {
    const messages = await listMessages(toImapConfig(row), { mailbox, limit, search });
    return NextResponse.json({ messages });
  } catch (e: any) {
    // A rejected login is the usual cause, and it's fixable by the user — say
    // so, rather than passing on imapflow's bare "Command failed".
    const { detail, authFailed } = describeImapError(e);
    const error = authFailed
      ? `The mail server rejected the password for ${row.username}. Update it under Inbox → Settings.`
      : `Could not load messages: ${detail}`;
    return NextResponse.json({ error, authFailed }, { status: 502 });
  }
}
