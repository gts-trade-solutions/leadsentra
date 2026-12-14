#!/usr/bin/env node
// Create (or re-point) the demo login: a normal account that may read only the
// newest few inbox messages, send only a handful of emails ever, and open only
// the portal pages it needs.
//
// Usage:
//   node scripts/create-demo-user.mjs demo@yourdomain.com
//   node scripts/create-demo-user.mjs demo@yourdomain.com 'ChosenPassw0rd!'
//   node scripts/create-demo-user.mjs demo@yourdomain.com --inbox 10 --send 5 \
//        --pages inbox,contacts,campaigns --name 'Demo User'
//   node scripts/create-demo-user.mjs demo@yourdomain.com --pages all
//   node scripts/create-demo-user.mjs demo@yourdomain.com --companies 10 --campaigns 3
//   node scripts/create-demo-user.mjs demo@yourdomain.com --reset
//
// With no password the script generates one and prints it. That print is the
// only time it is shown — the column stores a bcrypt hash, so a lost password
// means re-running with --reset-password, not recovering the old one.
//
// --companies N     the account opens N companies for free; the rest of its
//                   catalogue shows as locked rows that cost credits to open.
//                   Pass 'all' to lock nothing.
// --catalogue own   (default) the catalogue is what any account sees: its own
//                   companies, global ones, and ones it is a member of.
// --catalogue all   the catalogue is EVERY company in the database, locked
//                   except the free allowance. Read that again before using
//                   it: a shared demo password then shows the name, industry,
//                   size and town of every company your customers have loaded,
//                   and whoever holds the credits can buy their contacts.
//                   Use it when the catalogue is MEANT to be the whole book.
// --campaigns N     N campaign SENDS in total, whatever each one's audience is.
//                   Pass 'all' to lift the cap. Each run's audience is trimmed
//                   to --send, so three campaigns cannot mean three blasts at
//                   the whole database.
// --reset           puts the send and campaign allowances back to 0 used, so the same demo
//                   login can be handed to the next person.
// --reset-password  issues a fresh password for an existing demo account.
// --show            report the account as it stands and change nothing.
//                   Prints the database it is talking to, which is the thing
//                   to check first when a change does not appear in the app:
//                   a server with both .env.local and .env can point this
//                   script at one database and the running app at another.
// --credits N       sets the credit balance to exactly N (not a top-up).
//                   A demo account showing 999999 credits reads as an
//                   unmetered product; 50 looks like a real account. Credits
//                   and the send cap are separate gates and a send must pass
//                   both, so this changes what is on screen, not what the
//                   account may do.
//
// Safe to re-run: an existing account keeps its id (and anything attached to
// it) and only has its limits re-applied.
//
// Reads MYSQL_* from .env.local / .env in the project root, like the other
// scripts in this folder.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import mysql from "mysql2/promise";
import bcrypt from "bcryptjs";

function loadDotEnv(path) {
  try {
    const text = readFileSync(path, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2];
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  } catch {
    // ignore
  }
}

/** Which env files were actually found, reported by --show. */
const envFilesRead = [];
for (const f of [".env.local", ".env"]) {
  const p = resolve(process.cwd(), f);
  if (existsSync(p)) envFilesRead.push(f);
  loadDotEnv(p);
}
if (!envFilesRead.length) envFilesRead.push("(none found)");

if (!process.env.MYSQL_USER) {
  console.error("No MYSQL_USER found. Run from the repo root, where .env.local or .env lives.");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const key = a.slice(2);
    const valueless = ["reset", "reset-password", "allow-weak-password", "show", "help"];
    if (valueless.includes(key)) flags.set(key, true);
    else flags.set(key, argv[++i]);
  } else {
    positional.push(a);
  }
}

const email = (positional[0] || "").trim().toLowerCase();
if (!email || flags.has("help")) {
  console.error(
    "Usage: node scripts/create-demo-user.mjs <email> [password] " +
      "[--inbox 10] [--send 5] [--companies 10] [--campaigns 3] " +
      "[--pages inbox,contacts,campaigns] [--name 'Demo User'] " +
      "[--reset] [--reset-password] [--allow-weak-password] [--credits 50] [--show]"
  );
  process.exit(1);
}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error(`'${email}' is not a valid email address.`);
  process.exit(1);
}

const inboxLimit = Number(flags.get("inbox") ?? 10);
const sendLimit = Number(flags.get("send") ?? 5);

// undefined means "leave the balance alone", which is what a re-run should
// do; 0 is a real value and must not be mistaken for "not given".
const creditsRaw = flags.get("credits");
const credits = creditsRaw === undefined ? null : Number(creditsRaw);
if (credits !== null && (!Number.isFinite(credits) || credits < 0)) {
  console.error("--credits must be 0 or more.");
  process.exit(1);
}
// 'all' means no cap, spelled the way --pages spells it. Stored as NULL.
function capFlag(name, fallback) {
  const raw = flags.get(name);
  if (raw === undefined) return fallback;
  if (String(raw).trim().toLowerCase() === "all") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error("--" + name + " must be 0 or more, or 'all' to lift the cap.");
    process.exit(1);
  }
  return Math.floor(n);
}
const companyLimit = capFlag("companies", 10);

const catalogueRaw = flags.get("catalogue");
if (catalogueRaw !== undefined && !["own", "all"].includes(String(catalogueRaw).trim().toLowerCase())) {
  console.error("--catalogue must be 'own' or 'all'.");
  process.exit(1);
}
const catalogue = catalogueRaw === undefined ? null : String(catalogueRaw).trim().toLowerCase();
const campaignLimit = capFlag("campaigns", 3);

if (!Number.isFinite(inboxLimit) || inboxLimit < 1 || !Number.isFinite(sendLimit) || sendLimit < 0) {
  console.error("--inbox must be 1 or more and --send 0 or more.");
  process.exit(1);
}

// Keep this list in step with PORTAL_PAGE_KEYS in lib/accountLimits.ts. A key
// the app does not know would silently allow nothing.
const KNOWN_PAGES = [
  "activity", "ai-intelligence", "analytics", "billing", "campaigns",
  "catalogues", "cms", "companies", "company-access", "contact-id-manager",
  "contacts", "crm-automation", "data-intelligence", "data-marketplace",
  "enterprise", "import-failures", "inbox", "integrations", "invoices",
  "marketing", "mobile", "multi-channel", "offer-analytics", "offers",
  "orders", "pipeline", "platform-admin", "reporting", "scalability",
  "sequences", "settings", "share-close", "support", "users-roles",
];
// `--pages all` lifts the page restriction rather than listing every key:
// stored as NULL, which both AuthGuard and the sidebar already read as "no
// restriction". The email caps are unaffected — page access and the 10-read /
// 5-send limits are separate, so a demo can roam the whole portal and still
// only send five emails.
const allPages = String(flags.get("pages") ?? "").trim().toLowerCase() === "all";

const pages = allPages
  ? []
  : String(flags.get("pages") ?? "inbox,contacts,campaigns")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
const unknownPages = pages.filter((p) => !KNOWN_PAGES.includes(p));
if (unknownPages.length) {
  console.error(`Unknown page key(s): ${unknownPages.join(", ")}`);
  console.error(`Known keys: ${KNOWN_PAGES.join(", ")}`);
  process.exit(1);
}
if (pages.includes("platform-admin")) {
  console.error("Refusing to grant 'platform-admin' to a demo account.");
  process.exit(1);
}

// Generated passwords satisfy lib/password.ts: length plus upper, lower,
// digit and symbol. The symbols avoid quotes and backslashes so the password
// survives being pasted into a shell, a chat message or an email.
function generatePassword() {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%*?-_+=";
  const all = upper + lower + digits + symbols;
  const pick = (set) => set[randomBytes(1)[0] % set.length];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < 16) chars.push(pick(all));
  // Fisher-Yates, so the guaranteed characters are not always in front.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomBytes(1)[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

// Mirrors validatePassword() in lib/password.ts. A demo login is handed out
// more widely than any other, so it is held to the same bar the signup form
// enforces rather than a lower one.
function passwordProblem(pw) {
  if (pw.length < 12) return "must be at least 12 characters";
  if (!/[a-z]/.test(pw)) return "must contain a lowercase letter";
  if (!/[A-Z]/.test(pw)) return "must contain an uppercase letter";
  if (!/[0-9]/.test(pw)) return "must contain a number";
  return null;
}

const givenPassword = positional[1];
const wantsNewPassword = !!givenPassword || flags.has("reset-password");
const password = givenPassword || generatePassword();

if (givenPassword) {
  const problem = passwordProblem(givenPassword);
  if (problem && !flags.has("allow-weak-password")) {
    console.error(`That password ${problem}.`);
    console.error("Omit it and one will be generated, or pass --allow-weak-password to use it anyway.");
    process.exit(1);
  }
  if (problem) {
    // Deliberate: a memorable password for a demo that gets read aloud. The
    // account is capped on every side, but it can still read whatever
    // mailbox is connected to it — so connect a mailbox with nothing
    // confidential in it, and treat this login as public.
    console.warn(`WARNING: this password ${problem} — below the bar the signup form enforces.`);
    console.warn("         Anyone who guesses it can read this account's connected mailbox.");
  }
}
const fullName = flags.get("name") ?? "Demo User";

const conn = await mysql.createConnection({
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE,
});

try {
  await conn.execute(`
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

  // Columns added after the table. A deploy that ran the first demo migration
  // but not 2026-12-14_account_limits_catalogue.sql is missing them, and every
  // statement below names them.
  const [limitCols] = await conn.execute(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'account_limits'`
  );
  const haveCols = new Set(limitCols.map((c) => String(c.COLUMN_NAME)));
  for (const [name, clause] of [
    ["company_limit", "ADD COLUMN company_limit INT NULL AFTER sends_used"],
    ["campaign_limit", "ADD COLUMN campaign_limit INT NULL AFTER company_limit"],
    ["campaigns_used", "ADD COLUMN campaigns_used INT NOT NULL DEFAULT 0 AFTER campaign_limit"],
    ["catalogue", "ADD COLUMN catalogue VARCHAR(16) NULL AFTER campaigns_used"],
  ]) {
    if (haveCols.has(name)) continue;
    await conn.execute("ALTER TABLE account_limits " + clause);
  }
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS company_view_unlocks (
      user_id     VARCHAR(64) NOT NULL,
      company_id  VARCHAR(64) NOT NULL,
      credits     INT         NOT NULL DEFAULT 0,
      unlocked_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, company_id),
      KEY idx_company_view_unlocks_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // --show runs before any write, so it is always safe to run.
  if (flags.has("show")) {
    const [rows] = await conn.execute(
      `SELECT u.id, u.email, u.full_name, u.role, u.email_verified,
              w.balance AS credits,
              a.inbox_limit, a.send_limit, a.sends_used, a.pages,
              a.company_limit, a.campaign_limit, a.campaigns_used, a.catalogue,
              (SELECT COUNT(*) FROM companies) AS all_companies,
              (SELECT COUNT(*) FROM company_view_unlocks v WHERE v.user_id = u.id) AS unlocked_companies,
              (SELECT COUNT(*) FROM companies c WHERE c.user_id = u.id) AS owned_companies
         FROM users u
         LEFT JOIN credits_wallets w ON w.user_id = u.id
         LEFT JOIN account_limits  a ON a.user_id = u.id
        WHERE LOWER(u.email) = ? LIMIT 1`,
      [email]
    );
    const r = rows[0];
    console.log("");
    console.log("Database    " + (process.env.MYSQL_USER || "?") + "@" +
      (process.env.MYSQL_HOST || "?") + ":" + (process.env.MYSQL_PORT || 3306) +
      "/" + (process.env.MYSQL_DATABASE || "?"));
    console.log("Env read    " + envFilesRead.join(" then ") +
      "   (the first one to set a variable wins)");
    console.log("");
    if (!r) {
      console.log("No account with email " + email + " in THIS database.");
      console.log("");
      process.exit(0);
    }
    console.log("  email        " + r.email);
    console.log("  user id      " + r.id);
    console.log("  role         " + r.role);
    console.log("  credits      " + (r.credits == null ? "(no wallet row)" : r.credits));
    if (r.inbox_limit == null && r.send_limit == null && r.pages == null) {
      console.log("  limits       NONE - this account is not restricted");
    } else {
      console.log("  can read     the " + r.inbox_limit + " newest inbox messages");
      console.log("  can send     " + r.send_limit + " emails in total (" + r.sends_used +
        " used, " + Math.max(0, Number(r.send_limit) - Number(r.sends_used)) + " left)");
      const shownCatalogue = r.catalogue === "all" ? r.all_companies : r.owned_companies;
      console.log("  catalogue    " + (r.catalogue === "all"
        ? "EVERY company in the database (" + r.all_companies + ")"
        : "its own companies only (" + r.owned_companies + ")"));
      console.log("  can view     " + (r.company_limit == null
        ? "every company it can see (no company lock)"
        : r.company_limit + " companies free of " + shownCatalogue +
          " in its catalogue (" + r.unlocked_companies + " more unlocked with credits)"));
      console.log("  can run      " + (r.campaign_limit == null
        ? "any number of campaigns"
        : r.campaign_limit + " campaigns in total (" + r.campaigns_used +
          " used, " + Math.max(0, Number(r.campaign_limit) - Number(r.campaigns_used)) + " left)"));
      console.log("  can open     " + (r.pages ? JSON.parse(r.pages).map((p) => "/portal/" + p).join(", ") : "every page"));
    }
    console.log("");
    console.log("If the app shows something else, it is reading a different database,");
    console.log("or the page is stale - reload with Ctrl+Shift+R.");
    console.log("");
    process.exit(0);
  }

  const [existingRows] = await conn.execute(
    "SELECT id, email, role FROM users WHERE LOWER(email) = ? LIMIT 1",
    [email]
  );
  let user = existingRows[0] || null;
  let created = false;

  if (user && user.role !== "user") {
    console.error(
      `'${email}' is a '${user.role}' account. Refusing to cap a staff login — ` +
        "pick another address, or demote it first with scripts/promote-admin.mjs."
    );
    process.exit(2);
  }

  if (!user) {
    const id = randomUUID();
    const hash = await bcrypt.hash(password, 10);
    // email_verified = 1 so the demo login works without an OTP round-trip.
    await conn.execute(
      `INSERT INTO users (id, email, password_hash, full_name, role, email_verified)
       VALUES (?, ?, ?, ?, 'user', 1)`,
      [id, email, hash, fullName]
    );
    // Wallet rows so spend_credit() has something to debit, like the admin
    // "create user" route does. Balance 0: a demo account spends no credits.
    await conn.execute("INSERT IGNORE INTO credits_wallets (user_id, balance) VALUES (?, 0)", [id]);
    await conn.execute("INSERT IGNORE INTO wallet (user_id, balance) VALUES (?, 0)", [id]).catch(() => {});
    user = { id, email, role: "user" };
    created = true;
  } else if (wantsNewPassword) {
    const hash = await bcrypt.hash(password, 10);
    await conn.execute(
      "UPDATE users SET password_hash = ?, email_verified = 1, updated_at = NOW() WHERE id = ?",
      [hash, user.id]
    );
  }

  // Set the balance to exactly what was asked for, rather than adding to it:
  // the point is "make this account look like a normal one", and the starting
  // balance is whatever a previous demo or top-up left behind.
  //
  // Mirrors the admin top-up route: both wallet tables move together and the
  // movement is written to credits_ledger, so the balance still reconciles
  // against its history instead of appearing from nowhere.
  if (credits !== null) {
    await conn.execute("INSERT IGNORE INTO credits_wallets (user_id, balance) VALUES (?, 0)", [user.id]);
    await conn.execute("INSERT IGNORE INTO wallet (user_id, balance) VALUES (?, 0)", [user.id]).catch(() => {});
    const [walletRows] = await conn.execute(
      "SELECT balance FROM credits_wallets WHERE user_id = ? LIMIT 1",
      [user.id]
    );
    const current = Number(walletRows[0]?.balance ?? 0);
    const delta = credits - current;
    if (delta !== 0) {
      await conn.execute(
        "UPDATE credits_wallets SET balance = ?, updated_at = NOW() WHERE user_id = ?",
        [credits, user.id]
      );
      await conn.execute("UPDATE wallet SET balance = ? WHERE user_id = ?", [credits, user.id]).catch(() => {});
      await conn
        .execute(
          "INSERT INTO credits_ledger (user_id, delta, kind, correlation_id, note) VALUES (?, ?, ?, ?, ?)",
          [
            user.id,
            delta,
            delta > 0 ? "credit" : "debit",
            `demo-setup:${user.id}:${Date.now()}`,
            "Demo account balance set to " + credits,
          ]
        )
        .catch(() => {});
    }
  }

  // --reset on an existing account means "hand the allowance back"; a fresh
  // account starts at 0 used anyway.
  const resetSends = created || flags.has("reset");

  // The columns this run is allowed to touch on an account that already has
  // limits. Absent flag = not named = left as it is.
  const updateSets = [];
  const updateVals = [];
  if (flags.has("inbox")) { updateSets.push("inbox_limit = ?"); updateVals.push(inboxLimit); }
  if (flags.has("send")) { updateSets.push("send_limit = ?"); updateVals.push(sendLimit); }
  if (flags.has("companies")) { updateSets.push("company_limit = ?"); updateVals.push(companyLimit); }
  if (flags.has("catalogue")) { updateSets.push("catalogue = ?"); updateVals.push(catalogue); }
  if (flags.has("campaigns")) { updateSets.push("campaign_limit = ?"); updateVals.push(campaignLimit); }
  if (flags.has("pages")) { updateSets.push("pages = ?"); updateVals.push(allPages ? null : JSON.stringify(pages)); }
  if (resetSends) { updateSets.push("sends_used = 0"); updateSets.push("campaigns_used = 0"); }

  await conn.execute(
    // Only write what this run actually named.
    //
    // This used to write every column from the defaults, so `--credits 50` on
    // an existing account quietly reset its pages to inbox/contacts/campaigns
    // and its caps to 10/5 — undoing an earlier `--pages` without a word about
    // it. A flag that was not passed now means "leave that alone", which is
    // what re-running a setup script has to mean if it is safe to re-run at
    // all. A new row still gets the defaults from the VALUES list.
    `INSERT INTO account_limits
       (user_id, inbox_limit, send_limit, sends_used, company_limit, catalogue, campaign_limit, campaigns_used, pages, note)
     VALUES (?, ?, ?, 0, ?, ?, ?, 0, ?, 'Demo account')
     ON DUPLICATE KEY UPDATE ${updateSets.length ? updateSets.join(", ") : "user_id = user_id"}`,
    [
      user.id,
      inboxLimit,
      sendLimit,
      companyLimit,
      catalogue ?? "own",
      campaignLimit,
      allPages ? null : JSON.stringify(pages),
      ...updateVals,
    ]
  );

  // The free companies' people come with them.
  //
  // Every contact-based campaign audience joins unlocked_contacts_v, so a demo
  // whose contacts were never unlocked builds campaigns with zero recipients —
  // the campaign allowance would be unusable and the cap untestable. Unlocking
  // the free allowance's contacts here is what makes "view 10 companies" mean
  // ten companies you can actually work with. The ordering matches
  // companyGate() in lib/accountLimits.ts: oldest first, so the same ten.
  let contactsOpened = 0;
  if (companyLimit !== null && companyLimit > 0) {
    const [freeCompanies] = await conn.execute(
      `SELECT company_id FROM companies
        WHERE user_id = ?
        ORDER BY created_at ASC, company_id ASC
        LIMIT ${Math.floor(companyLimit)}`,
      [user.id]
    );
    const ids = freeCompanies.map((r) => r.company_id);
    if (ids.length) {
      const ph = ids.map(() => "?").join(",");
      const [res] = await conn.execute(
        `INSERT IGNORE INTO unlocked_contacts (user_id, contact_id)
         SELECT ?, id FROM contacts WHERE company_id IN (${ph})`,
        [user.id, ...ids]
      );
      await conn.execute(
        `INSERT IGNORE INTO contacts_unlocks (user_id, contact_id)
         SELECT ?, id FROM contacts WHERE company_id IN (${ph})`,
        [user.id, ...ids]
      );
      contactsOpened = Number(res?.affectedRows || 0);
    }
  }

  const [limitRows] = await conn.execute(
    `SELECT inbox_limit, send_limit, sends_used, pages,
            company_limit, campaign_limit, campaigns_used, catalogue
       FROM account_limits WHERE user_id = ? LIMIT 1`,
    [user.id]
  );
  const limits = limitRows[0] || {};

  const [ownedRows] = await conn.execute(
    "SELECT COUNT(*) AS c FROM companies WHERE user_id = ?",
    [user.id]
  );
  const ownedCompanies = Number(ownedRows[0]?.c || 0);
  const [paidRows] = await conn.execute(
    "SELECT COUNT(*) AS c FROM company_view_unlocks WHERE user_id = ?",
    [user.id]
  );
  const paidCompanies = Number(paidRows[0]?.c || 0);
  const [allRows] = await conn.execute("SELECT COUNT(*) AS c FROM companies");
  const allCompanies = Number(allRows[0]?.c || 0);

  console.log("");
  console.log(created ? "Created demo account" : "Updated demo account");
  console.log("  email        " + email);
  if (wantsNewPassword || created) {
    console.log("  password     " + password + "   <- shown once, store it now");
  } else {
    console.log("  password     unchanged (pass one, or --reset-password, to issue a new one)");
  }
  console.log("  user id      " + user.id);
  console.log("  role         user");
  console.log("  can read     the " + limits.inbox_limit + " newest inbox messages");
  console.log(
    "  can send     " + limits.send_limit + " emails in total (" +
      limits.sends_used + " used, " +
      Math.max(0, Number(limits.send_limit) - Number(limits.sends_used)) + " left)"
  );
  console.log(
    "  catalogue    " +
      (limits.catalogue === "all"
        ? "EVERY company in the database (" + allCompanies + ")"
        : "its own companies only (" + ownedCompanies + ")")
  );
  console.log(
    "  can view     " +
      (limits.company_limit == null
        ? "every company it can see (no company lock)"
        : Math.min(Number(limits.company_limit), ownedCompanies) +
          " companies free of " +
          (limits.catalogue === "all" ? allCompanies : ownedCompanies) +
          " in its catalogue" +
          (paidCompanies ? ", plus " + paidCompanies + " unlocked with credits" : "") +
          " — the rest cost credits to open")
  );
  if (contactsOpened) {
    console.log("  contacts     " + contactsOpened +
      " unlocked with the free companies, so a campaign can reach them");
  }
  console.log(
    "  can run      " +
      (limits.campaign_limit == null
        ? "any number of campaigns"
        : limits.campaign_limit + " campaigns in total (" +
          limits.campaigns_used + " used, " +
          Math.max(0, Number(limits.campaign_limit) - Number(limits.campaigns_used)) +
          " left)")
  );
  // Read back from the row, not from this run arguments: when --pages was
  // not passed the stored list is the one that matters, and printing the
  // defaults instead is how a silent reset stayed invisible.
  const storedPages = (() => {
    try { return JSON.parse(limits.pages || "null"); } catch { return null; }
  })();
  console.log(
    "  can open     " +
      (storedPages === null
        ? "every page (no page restriction)"
        : "/portal/" + storedPages.join(", /portal/"))
  );
  if (credits !== null) console.log("  credits      " + credits);
  console.log("");
  console.log("Connect a mailbox for it under Inbox -> Settings, or the inbox will be empty.");
  if (limits.company_limit != null && limits.catalogue !== "all" &&
      ownedCompanies <= Number(limits.company_limit)) {
    console.log("");
    console.log("NOTE: this account owns " + ownedCompanies + " companies and may open " +
      limits.company_limit + ", so nothing is locked yet. Seed more to show the");
    console.log("      unlock flow:  node scripts/seed-demo-data.mjs " + email + " --count 28");
  }
  console.log("");
  console.log("Reset the send and campaign allowances later with: node scripts/create-demo-user.mjs " + email + " --reset");
  console.log("");
} finally {
  await conn.end();
}
