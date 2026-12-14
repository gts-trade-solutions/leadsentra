#!/usr/bin/env node
// Give a demo account something to show: sample companies and contacts that
// belong to it, so the Companies and Contacts pages are populated without
// putting any real customer record behind a shared demo password.
//
// Usage:
//   node scripts/seed-demo-data.mjs demo@leadsentra.com            # 28 companies
//   node scripts/seed-demo-data.mjs demo@leadsentra.com --count 6
//   node scripts/seed-demo-data.mjs demo@leadsentra.com --remove   # take them away
//   node scripts/seed-demo-data.mjs demo@leadsentra.com --mailbox sales@yourdomain.com
//   node scripts/seed-demo-data.mjs demo@leadsentra.com --example-domains
//
// Everything written here is owned by the demo account, so only that account
// (and your staff, who see every company) can see it. Nothing touches rows
// belonging to anyone else.
//
// Re-running is safe: rows are keyed DEMO001..DEMOnnn and replaced in place,
// so the demo can be reset between showings without piling up duplicates.
//
// The companies and people are invented, and so are their web domains, which
// use the reserved .example TLD (RFC 2606) so none of them can ever point at a
// real business.
//
// Their EMAIL addresses are different, and the reason is worth knowing. They
// used to be on those .example domains too, which looked tidy and made the
// demo's campaigns impossible: lib/validate.ts refuses reserved TLDs outright,
// so every seeded contact was dropped while the audience was being built and a
// campaign came out with zero recipients. A demo that cannot send a campaign
// cannot demonstrate the campaign cap.
//
// So the addresses are plus-addressed on the demo account's own mailbox —
// demo+ananya.rao@yourdomain.com. That address passes validation, resolves
// through a domain you already own, and delivers to you: a campaign fired
// during a demo arrives in your own inbox and can reach nobody else. Pass
// --mailbox to send them somewhere else, or --example-domains to go back to
// unroutable .example addresses and give up on sending.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import mysql from "mysql2/promise";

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
loadDotEnv(resolve(process.cwd(), ".env.local"));
loadDotEnv(resolve(process.cwd(), ".env"));

if (!process.env.MYSQL_USER) {
  console.error("No MYSQL_USER found. Run from the repo root, where .env.local or .env lives.");
  process.exit(1);
}

const argv = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const key = a.slice(2);
    if (["remove", "help"].includes(key)) flags.set(key, true);
    else flags.set(key, argv[++i]);
  } else positional.push(a);
}

const email = (positional[0] || "").trim().toLowerCase();
if (!email || flags.has("help")) {
  console.error("Usage: node scripts/seed-demo-data.mjs <demo email> [--count 10] [--remove]");
  process.exit(1);
}

/** Company id prefix. Everything this script owns starts with it, which is
 *  what makes --remove precise instead of a guess at what was seeded. */
const ID_PREFIX = "DEMO";

// ---------------------------------------------------------------------------
// The sample set. Commercial-vehicle and components firms, to sit naturally
// next to the real data in this product without imitating any actual company.
// ---------------------------------------------------------------------------
const COMPANIES = [
  {
    name: "Northwind Drivetrain Works", industry: "Commercial Vehicle Manufacturer",
    size: "Enterprise", city: "Pune", country: "India", domain: "northwinddrivetrain.example",
    people: [
      ["Ananya Rao", "Head of Procurement", "procurement"],
      ["Vikram Shetty", "Fleet Operations Manager", "operations"],
      ["Meera Krishnan", "Finance Controller", "finance"],
    ],
  },
  {
    name: "Clearline Axle Components", industry: "Auto Components",
    size: "Large", city: "Chennai", country: "India", domain: "clearlineaxle.example",
    people: [
      ["Rahul Venkatesh", "Purchase Lead", "procurement"],
      ["Divya Nair", "Quality Assurance Head", "quality"],
    ],
  },
  {
    name: "Summit Haulage Group", industry: "Logistics & Fleet",
    size: "Enterprise", city: "Mumbai", country: "India", domain: "summithaulage.example",
    people: [
      ["Imran Qureshi", "Fleet Director", "operations"],
      ["Sneha Patil", "Maintenance Manager", "operations"],
      ["Arjun Desai", "Category Buyer", "procurement"],
    ],
  },
  {
    name: "Beacon Tyre Technologies", industry: "Tyres & Rubber",
    size: "Medium", city: "Coimbatore", country: "India", domain: "beacontyretech.example",
    people: [
      ["Lakshmi Iyer", "Sales Director", "sales"],
      ["Karthik Subramanian", "R&D Manager", "engineering"],
    ],
  },
  {
    name: "Ironvale Chassis Systems", industry: "Chassis & Body Building",
    size: "Large", city: "Ahmedabad", country: "India", domain: "ironvalechassis.example",
    people: [
      ["Nilesh Thakkar", "Plant Head", "operations"],
      ["Reema Shah", "Supply Chain Manager", "procurement"],
    ],
  },
  {
    name: "Pacific Cold Chain Transport", industry: "Logistics & Fleet",
    size: "Medium", city: "Kochi", country: "India", domain: "pacificcoldchain.example",
    people: [
      ["Joseph Mathew", "Managing Director", "executive"],
      ["Anita George", "Procurement Officer", "procurement"],
    ],
  },
  {
    name: "Granite Ridge Mining Logistics", industry: "Mining & Heavy Haul",
    size: "Large", city: "Hyderabad", country: "India", domain: "graniteridgelogistics.example",
    people: [
      ["Suresh Reddy", "Equipment Head", "operations"],
      ["Pooja Varma", "Vendor Manager", "procurement"],
    ],
  },
  {
    name: "Westgate Bus Lines", industry: "Passenger Transport",
    size: "Medium", city: "Bengaluru", country: "India", domain: "westgatebuslines.example",
    people: [
      ["Harish Gowda", "Operations Director", "operations"],
      ["Fatima Sheikh", "Workshop Manager", "operations"],
    ],
  },
  {
    name: "Alder & Finch Engineering", industry: "Auto Components",
    size: "Small", city: "Jamshedpur", country: "India", domain: "alderfinch.example",
    people: [
      ["Debashish Roy", "Founder", "executive"],
      ["Priyanka Sen", "Business Development Lead", "sales"],
    ],
  },
  {
    name: "Harbour Point Freight", industry: "Logistics & Fleet",
    size: "Enterprise", city: "Visakhapatnam", country: "India", domain: "harbourpointfreight.example",
    people: [
      ["Ravi Shankar", "Chief Operating Officer", "executive"],
      ["Nandini Bose", "Fleet Procurement Manager", "procurement"],
      ["Sameer Khan", "Logistics Planner", "operations"],
    ],
  },
  {
    name: "Keystone Trailer Systems", industry: "Trailer & Body Builder",
    size: "Large", city: "Indore", country: "India", domain: "keystonetrailer.example",
    people: [
      ["Harpreet Gill", "Plant Head", "operations"],
      ["Shalini Dube", "Sourcing Manager", "procurement"],
    ],
  },
  {
    name: "Verdant Agri Machinery", industry: "Agriculture Equipment",
    size: "Medium", city: "Nashik", country: "India", domain: "verdantagri.example",
    people: [
      ["Mahesh Patil", "Managing Director", "executive"],
      ["Anjali Deshmukh", "Dealer Network Manager", "sales"],
    ],
  },
  {
    name: "Copperline Brake Systems", industry: "Auto Components",
    size: "Large", city: "Faridabad", country: "India", domain: "copperlinebrake.example",
    people: [
      ["Sanjay Malhotra", "Head of Engineering", "engineering"],
      ["Rupal Mehta", "Supply Chain Lead", "procurement"],
      ["Arvind Kapoor", "Finance Manager", "finance"],
    ],
  },
  {
    name: "Silverbirch Bus Works", industry: "Bus & Coach Manufacturer",
    size: "Enterprise", city: "Dharwad", country: "India", domain: "silverbirchbus.example",
    people: [
      ["Girish Hegde", "Operations Director", "operations"],
      ["Latha Murthy", "Procurement Head", "procurement"],
    ],
  },
  {
    name: "Tidewater Port Logistics", industry: "Logistics & Fleet",
    size: "Large", city: "Mangaluru", country: "India", domain: "tidewaterport.example",
    people: [
      ["Joseph Pinto", "Terminal Manager", "operations"],
      ["Sneha Kamath", "Commercial Lead", "sales"],
    ],
  },
  {
    name: "Ferroline Castings", industry: "Foundry & Castings",
    size: "Medium", city: "Belagavi", country: "India", domain: "ferrolinecastings.example",
    people: [
      ["Prakash Jadhav", "Works Manager", "operations"],
      ["Kavitha Rao", "Quality Head", "quality"],
    ],
  },
  {
    name: "Brightmoor Cold Logistics", industry: "Cold Chain Logistics",
    size: "Medium", city: "Guwahati", country: "India", domain: "brightmoorcold.example",
    people: [
      ["Bhaskar Dutta", "Regional Head", "executive"],
      ["Rimi Choudhury", "Fleet Supervisor", "operations"],
    ],
  },
  {
    name: "Orchard Lane Tractors", industry: "Agriculture Equipment",
    size: "Large", city: "Ludhiana", country: "India", domain: "orchardlanetractors.example",
    people: [
      ["Jaspreet Dhillon", "Sales Director", "sales"],
      ["Amanpreet Kaur", "Service Network Manager", "service"],
      ["Tarun Bajaj", "Purchase Manager", "procurement"],
    ],
  },
  {
    name: "Stonebridge Tipper Bodies", industry: "Trailer & Body Builder",
    size: "Small", city: "Raipur", country: "India", domain: "stonebridgetipper.example",
    people: [
      ["Manoj Agrawal", "Proprietor", "executive"],
      ["Sunita Verma", "Accounts Lead", "finance"],
    ],
  },
  {
    name: "Lighthouse Fleet Services", industry: "Fleet Maintenance",
    size: "Medium", city: "Surat", country: "India", domain: "lighthousefleet.example",
    people: [
      ["Hiren Desai", "Service Head", "service"],
      ["Payal Trivedi", "Parts Procurement", "procurement"],
    ],
  },
  {
    name: "Redstone Mining Transport", industry: "Mining & Heavy Haul",
    size: "Enterprise", city: "Dhanbad", country: "India", domain: "redstonemining.example",
    people: [
      ["Alok Mishra", "Transport Director", "executive"],
      ["Shreya Pandey", "Compliance Manager", "compliance"],
      ["Neeraj Tiwari", "Fleet Engineer", "engineering"],
    ],
  },
  {
    name: "Cobaltway Electric Mobility", industry: "Electric Vehicles",
    size: "Medium", city: "Gurugram", country: "India", domain: "cobaltway.example",
    people: [
      ["Rohit Saxena", "Head of Product", "product"],
      ["Ishita Bansal", "Partnerships Lead", "sales"],
    ],
  },
  {
    name: "Elmcourt Insurance Brokers", industry: "Fleet Insurance",
    size: "Small", city: "Kolkata", country: "India", domain: "elmcourtbrokers.example",
    people: [
      ["Subrata Ghosh", "Principal Broker", "executive"],
      ["Moumita Sarkar", "Claims Manager", "operations"],
    ],
  },
  {
    name: "Pinewell Lubricants", industry: "Lubricants & Fluids",
    size: "Large", city: "Vadodara", country: "India", domain: "pinewelllubricants.example",
    people: [
      ["Dhruv Joshi", "National Sales Head", "sales"],
      ["Ketki Shah", "Technical Services Lead", "engineering"],
    ],
  },
  {
    name: "Marlowe Tyre Retreads", industry: "Tyres & Retreading",
    size: "Medium", city: "Madurai", country: "India", domain: "marlowetyre.example",
    people: [
      ["Senthil Kumar", "Operations Manager", "operations"],
      ["Bhavani Raman", "Customer Accounts", "sales"],
    ],
  },
  {
    name: "Avonlea Warehousing", industry: "Warehousing",
    size: "Large", city: "Bhiwandi", country: "India", domain: "avonleawarehousing.example",
    people: [
      ["Faisal Ansari", "Warehouse Director", "operations"],
      ["Deepa Iyer", "Inventory Lead", "operations"],
    ],
  },
  {
    name: "Thornfield Axle Forgings", industry: "Forging",
    size: "Medium", city: "Rajkot", country: "India", domain: "thornfieldforgings.example",
    people: [
      ["Bhavesh Vyas", "Factory Manager", "operations"],
      ["Nisha Zala", "Export Sales", "sales"],
    ],
  },
  {
    name: "Greyhawk Last Mile", industry: "Last-Mile Delivery",
    size: "Small", city: "Noida", country: "India", domain: "greyhawklastmile.example",
    people: [
      ["Kunal Chadha", "Co-founder", "executive"],
      ["Ritu Aggarwal", "City Operations", "operations"],
    ],
  },
];

// Default 28, not 10. A demo account whose company cap equals the number of
// companies it owns has nothing locked, so the unlock-with-credits flow — the
// part a prospect is meant to see — never appears. 28 against a cap of 10
// leaves 18 locked rows to try it on.
const count = Math.min(Math.max(Number(flags.get("count") ?? 28), 1), COMPANIES.length);

// Where seeded contacts' mail actually goes. Default: the demo account's own
// address, so a campaign sent during a demo lands in a mailbox you control.
const useExampleDomains = flags.has("example-domains");
const mailboxFlag = flags.get("mailbox");
if (mailboxFlag !== undefined && useExampleDomains) {
  console.error("Pass either --mailbox or --example-domains, not both.");
  process.exit(1);
}
if (typeof mailboxFlag === "string" && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(mailboxFlag)) {
  console.error("--mailbox must be an email address.");
  process.exit(1);
}

/**
 * The address a seeded person gets.
 *
 * Plus-addressing keeps every seeded contact distinct (so the Contacts page and
 * a campaign's recipient list look like real, separate people) while delivering
 * all of them to one mailbox that the account already owns.
 */
const mailbox = typeof mailboxFlag === "string" ? mailboxFlag : email;

function contactEmail(slug, companyDomain, mailbox) {
  if (useExampleDomains) return slug + "@" + companyDomain;
  const at = mailbox.indexOf("@");
  return mailbox.slice(0, at) + "+" + slug + mailbox.slice(at);
}

/** "Ananya Rao" -> "ananya.rao", for a plausible work address. */
function slugPerson(name) {
  return name.toLowerCase().replace(/[^a-z]+/g, ".").replace(/^\.|\.$/g, "");
}

/** A stable, obviously-placeholder Indian mobile number per company/contact. */
function phone(i, j) {
  return `+91 ${90000 + i * 7 + j}${String(10000 + i * 131 + j * 17).slice(0, 5)}`;
}

const conn = await mysql.createConnection({
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE,
});

try {
  const [userRows] = await conn.execute(
    "SELECT id, email, role FROM users WHERE LOWER(email) = ? LIMIT 1",
    [email]
  );
  const user = userRows[0];
  if (!user) {
    console.error(`No account with email '${email}'. Create it first with scripts/create-demo-user.mjs.`);
    process.exit(2);
  }
  const userId = user.id;

  // Only ever touch rows this script owns: the DEMO prefix AND this account.
  // Without the user_id clause a stray DEMO-prefixed row belonging to someone
  // else would be in scope, which is not this script's to delete.
  const [existing] = await conn.execute(
    "SELECT company_id FROM companies WHERE user_id = ? AND company_id LIKE ?",
    [userId, ID_PREFIX + "%"]
  );
  const existingIds = existing.map((r) => r.company_id);

  if (flags.has("remove")) {
    if (!existingIds.length) {
      console.log(`\nNothing to remove: ${email} owns no ${ID_PREFIX}* companies.\n`);
      process.exit(0);
    }
    const ph = existingIds.map(() => "?").join(",");
    await conn.beginTransaction();
    try {
      const [del] = await conn.execute(`DELETE FROM contacts WHERE company_id IN (${ph})`, existingIds);
      const [delC] = await conn.execute(`DELETE FROM companies WHERE company_id IN (${ph})`, existingIds);
      await conn.commit();
      console.log(`\nRemoved ${delC.affectedRows} sample companies and ${del.affectedRows} contacts from ${email}.\n`);
    } catch (e) {
      await conn.rollback();
      console.error("\nRolled back, nothing removed: " + e.message);
      process.exit(1);
    }
    process.exit(0);
  }

  const chosen = COMPANIES.slice(0, count);
  let companiesWritten = 0;
  let contactsWritten = 0;

  await conn.beginTransaction();
  try {
    // Replace rather than accumulate, so re-running resets the demo cleanly.
    if (existingIds.length) {
      const ph = existingIds.map(() => "?").join(",");
      await conn.execute(`DELETE FROM contacts WHERE company_id IN (${ph})`, existingIds);
      await conn.execute(`DELETE FROM companies WHERE company_id IN (${ph})`, existingIds);
    }

    for (let i = 0; i < chosen.length; i++) {
      const c = chosen[i];
      const companyId = `${ID_PREFIX}${String(i + 1).padStart(3, "0")}`;
      await conn.execute(
        // name_key is a STORED GENERATED column — MySQL derives it from
        // company_name and rejects any attempt to supply it.
        `INSERT INTO companies
           (company_id, user_id, company_name, domain, industry, company_type, size,
            country, city_regency, website, phone_main, email_general,
            notes, meta, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), NOW(), NOW())`,
        [
          companyId, userId, c.name, c.domain, c.industry, c.industry, c.size,
          c.country, c.city, `https://www.${c.domain}`,
          phone(i, 0), contactEmail("enquiries." + companyId.toLowerCase(), c.domain, mailbox),
          "Sample company for the demo account — not a real business.",
          JSON.stringify({ demo_sample: true }),
        ]
      );
      companiesWritten++;

      for (let j = 0; j < c.people.length; j++) {
        const [person, title, department] = c.people[j];
        await conn.execute(
          `INSERT INTO contacts
             (id, user_id, company_id, contact_type, contact_name, email, title,
              phone, department, location, notes, meta, created_at, updated_at)
           VALUES (?, ?, ?, 'normal', ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), NOW(), NOW())`,
          [
            randomUUID(), userId, companyId, person,
            contactEmail(slugPerson(person), c.domain, mailbox), title,
            phone(i, j + 1), department, c.city,
            "Sample contact for the demo account — not a real person.",
            JSON.stringify({ demo_sample: true }),
          ]
        );
        contactsWritten++;
      }
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    console.error("\nRolled back, nothing written: " + e.message);
    process.exit(1);
  }

  // Report what the account can now see, read back from the database rather
  // than from what we meant to write.
  const [check] = await conn.execute(
    `SELECT c.company_id, c.company_name, c.city_regency,
            COALESCE(cc.contact_count, 0) AS contacts
       FROM companies c
       LEFT JOIN company_contact_counts cc ON cc.company_id = c.company_id
      WHERE c.user_id = ? AND c.company_id LIKE ?
      ORDER BY c.company_id`,
    [userId, ID_PREFIX + "%"]
  );

  console.log(`\nSeeded ${companiesWritten} companies and ${contactsWritten} contacts for ${email}:\n`);
  for (const r of check) {
    console.log(
      "  " + r.company_id + "  " + String(r.company_name).padEnd(34) +
      String(r.city_regency || "").padEnd(16) + r.contacts + " contacts"
    );
  }
  console.log(`\nVisible to this account only (your staff see every company anyway).`);
  console.log(
    useExampleDomains
      ? "Contact addresses are on reserved .example domains: campaigns to them are\n" +
        "refused while the audience is built, so this demo cannot send one."
      : `Contact mail is plus-addressed to ${mailbox}, so a campaign sent during the\n` +
        "demo arrives there and can reach nobody else."
  );
  console.log(`\nRemove them later with: node scripts/seed-demo-data.mjs ${email} --remove\n`);
} finally {
  await conn.end();
}
