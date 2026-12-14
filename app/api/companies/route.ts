import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { isStaff } from "@/lib/admin";
import { cleanDepartments } from "@/lib/departments";
import { cleanPhone, cleanUrl } from "@/lib/validate";
import { getApprovedCompanyIds } from "@/lib/memberships";
import { companyGate, maskLockedCompany } from "@/lib/accountLimits";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const normStr = (v: unknown) =>
  typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : v ?? null;

export async function POST(req: NextRequest) {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const code = normStr(body.code) as string | null;
  const name = normStr(body.name) as string | null;

  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }

  // Phone and URL fields go through the shared cleaner: placeholder junk
  // ("not provided", "n/a", …) saves as NULL, malformed values are rejected.
  const phoneMain = cleanPhone(body.phone_main);
  const website = cleanUrl(body.website, undefined, "Website URL");
  const linkedin = cleanUrl(body.linkedin, "linkedin", "LinkedIn URL");
  const facebook = cleanUrl(body.facebook_url, "facebook", "Facebook URL");
  const instagram = cleanUrl(body.instagram_url, "instagram", "Instagram URL");
  const invalid = [phoneMain, website, linkedin, facebook, instagram].find((r) => r.error);
  if (invalid) {
    return NextResponse.json({ error: invalid.error }, { status: 400 });
  }

  const company_id = code || randomUUID();

  // Reject if this user already owns a company with that id
  const [dup] = await db.execute(
    "SELECT company_id FROM companies WHERE company_id = ? LIMIT 1",
    [company_id]
  );
  if ((dup as any[]).length) {
    return NextResponse.json(
      { error: "A company with that code already exists" },
      { status: 409 }
    );
  }

  // Fields that have proper SQL columns. Everything else (legal_name,
  // trading_name, head_office_address, postal_code, email_general, notes,
  // company_profile, financial_reports, forecast_value) is stored in the
  // meta JSON column so the form's full payload survives a round-trip.
  const meta: Record<string, any> = {};
  for (const key of [
    "legal_name",
    "trading_name",
    "head_office_address",
    "postal_code",
    "email_general",
    "notes",
    "company_profile",
    "financial_reports",
    "forecast_value",
  ] as const) {
    const v = normStr((body as any)[key]);
    if (v !== null) meta[key] = v;
  }

  // Departments (e.g. "LBI", "Research") are stored as a JSON array under
  // meta.departments. Trim, drop blanks, and de-dupe case-insensitively while
  // preserving the order the user entered them in.
  const depts = cleanDepartments((body as any).departments);
  if (depts.length) meta.departments = depts;

  await db.query(
    `INSERT INTO companies
       (company_id, user_id, company_name, industry, segment, size,
        website, linkedin, facebook_url, instagram_url, country, city_regency, phone_main, meta)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON))`,
    [
      company_id,
      session.id,
      name,
      normStr(body.type),
      normStr(body.segment),
      normStr(body.size),
      website.value,
      linkedin.value,
      facebook.value,
      instagram.value,
      normStr(body.country),
      normStr(body.city_regency),
      phoneMain.value,
      Object.keys(meta).length ? JSON.stringify(meta) : null,
    ]
  );

  const [rows] = await db.execute(
    "SELECT * FROM companies WHERE company_id = ? LIMIT 1",
    [company_id]
  );
  return NextResponse.json({ company: (rows as any[])[0] }, { status: 201 });
}

export async function GET(req: NextRequest) {
  const session = await getUser();
  if (!session) return NextResponse.json({ data: [] }, { status: 401 });

  const url = new URL(req.url);
  // Default high enough that dropdowns/pickers receive the full company list
  // (they were silently capped at 5000 before). Hard ceiling guards the DB.
  const limit = Math.min(Number(url.searchParams.get("limit") || 100000), 100000);
  const staffBypass = isStaff(session.role);

  // The demo gate, read before the query because it can change WHICH rows the
  // query returns, not only how they are presented. null for every real
  // customer, and then nothing below behaves differently.
  const gate = await companyGate(session.id);

  // Staff (admin + moderator) see every company; regular users see rows they own,
  // legacy/global rows (user_id IS NULL), PLUS any company they're an approved
  // member of (the company-access / join-request flow).
  //
  // A capped account with catalogue = "all" is the one other case that reads
  // the whole table. It is not a privilege: every row past its free allowance
  // comes back locked, with the ways to reach it stripped out. It exists so a
  // demo can show the size of the book it is selling access to.
  let where = "";
  const params: any[] = [];
  if (!staffBypass && gate?.scope !== "all") {
    const approved = await getApprovedCompanyIds(session.id);
    const clauses = ["c.user_id = ?", "c.user_id IS NULL"];
    params.push(session.id);
    if (approved.length) {
      clauses.push(`c.company_id IN (${approved.map(() => "?").join(", ")})`);
      params.push(...approved);
    }
    where = `WHERE ${clauses.join(" OR ")}`;
  }

  // company_type is read through COALESCE: the importer fills `industry` and
  // `company_type` alike, the Add Company form fills only `industry`, and older
  // rows can carry only `company_type`. Reading one column alone hid the other's
  // rows from every filter dropdown built off this list.
  const [rows] = await db.query(
    `SELECT
        c.company_id,
        c.user_id,
        c.company_name,
        COALESCE(c.industry, c.company_type) AS company_type,
        c.segment,
        c.size,
        c.country,
        c.city_regency,
        c.phone_main,
        c.website,
        c.linkedin,
        c.facebook_url,
        c.instagram_url,
        c.meta,
        c.created_at,
        COALESCE(cc.contact_count, 0) AS contact_count
      FROM companies c
      LEFT JOIN company_contact_counts cc ON cc.company_id = c.company_id
      ${where}
      ORDER BY c.created_at DESC
      LIMIT ${limit}`,
    params
  );

  const data = (rows as any[]).map((row) => {
    const meta = (() => {
      try { return typeof row.meta === "string" ? JSON.parse(row.meta) : row.meta || {}; }
      catch { return {}; }
    })();
    // city_regency and phone_main now live on direct columns (the importer
    // writes there). Fall back to legacy `meta.*` so older rows that only
    // stored these inside the JSON blob still render.
    const cityRegency = row.city_regency ?? meta.city_regency ?? "";
    const phoneMain   = row.phone_main   ?? meta.phone_main   ?? "";
    const cityCountry = [cityRegency, row.country].filter(Boolean).join(", ");
    return {
      company_id: row.company_id,
      name: meta.trading_name || meta.legal_name || row.company_name || row.company_id,
      company_name: row.company_name,
      companyType: row.company_type ?? "",
      segment: row.segment ?? "",
      size: row.size ?? "",
      // Exposed as first-class fields so the table can render them without
      // re-parsing strings or meta JSON.
      city_regency: cityRegency,
      phone: phoneMain,
      location: cityCountry,
      country: row.country ?? "",
      website: row.website ?? "",
      linkedin: row.linkedin ?? "",
      facebook_url: row.facebook_url ?? "",
      instagram_url: row.instagram_url ?? "",
      contacts: Number(row.contact_count) || 0,
      created_at: row.created_at,
      owned: row.user_id === session.id,
    };
  });

  // DEMO CATALOGUE. A capped account keeps the whole list — hiding the rest
  // would leave it nothing to unlock — but every company past its free
  // allowance comes back locked, with the ways to reach it stripped out rather
  // than merely hidden in the table.
  if (!gate) return NextResponse.json({ data });

  const gated = data.map((c) =>
    gate.open.has(c.company_id)
      ? { ...c, locked: false }
      : { ...maskLockedCompany(c), locked: true, unlock_price: gate.price }
  );

  return NextResponse.json({
    data: gated,
    gate: {
      company_limit: gate.limit,
      scope: gate.scope,
      unlock_price: gate.price,
      // Counted off the rows actually returned, not off the open set: a
      // company bought while the catalogue was wider is still a purchase on
      // record but is no longer in a narrowed catalogue, and a banner reading
      // "11 of 28 open" over 10 openable rows is just wrong.
      open: gated.filter((c) => !c.locked).length,
      free_used: gate.freeUsed,
      /** Unlocks bought, whether or not all of them are in the catalogue now. */
      paid: gate.paidCount,
      locked: gated.filter((c) => c.locked).length,
    },
  });
}
