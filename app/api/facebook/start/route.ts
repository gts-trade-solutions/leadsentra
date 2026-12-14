import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { getUser } from "@/lib/auth";
import { GRAPH_VERSION, META_SCOPES } from "@/lib/metaApi";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const AUTHZ = `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`;

// The permissions this app asks for live in lib/metaApi.ts, as META_SCOPES,
// so the OAuth dialog, the row written on callback and the diagnostics route
// cannot disagree about them — which is exactly how this app came to request
// an Instagram permission that does not exist on the flow it uses. See the
// comment on IG_PUBLISH_SCOPE there.
//
// Used only when FACEBOOK_CONFIG_ID is unset; apps on "Facebook Login for
// Business" pass config_id and take their permissions from the use case.

function appBase(): string {
  return (
    process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ||
    "http://localhost:3000"
  );
}

export async function GET() {
  const session = await getUser();
  if (!session) {
    return NextResponse.redirect(
      `${appBase()}/auth/signin?next=${encodeURIComponent("/portal/multi-channel")}`
    );
  }

  const clientId = process.env.FACEBOOK_APP_ID;
  const redirectUri =
    process.env.FACEBOOK_REDIRECT_URI || `${appBase()}/api/facebook/callback`;
  if (!clientId) {
    return NextResponse.json(
      { error: "FACEBOOK_APP_ID is not set. Add a Facebook for Developers app and put APP_ID + APP_SECRET in .env.local." },
      { status: 500 }
    );
  }

  const state = randomUUID();
  await db.execute(
    "DELETE FROM social_oauth_states WHERE created_at < (NOW() - INTERVAL 10 MINUTE)"
  );
  await db.execute(
    `INSERT INTO social_oauth_states (state, user_id, provider) VALUES (?, ?, 'facebook')`,
    [state, session.id]
  );

  // Apps created with the new "Facebook Login for Business" model reject the
  // legacy `scope=…` parameter (Meta returns "Invalid Scopes").  Instead they
  // require a `config_id` that points to a Configuration defined in the app
  // dashboard.  We support both: if FACEBOOK_CONFIG_ID is set, use it; else
  // fall back to scopes (works for classic Facebook Login apps).
  const configId = process.env.FACEBOOK_CONFIG_ID;
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
  });
  if (configId) {
    params.set("config_id", configId);
  } else {
    params.set("scope", META_SCOPES.join(","));
  }
  return NextResponse.redirect(`${AUTHZ}?${params.toString()}`);
}
