/**
 * Meta (Facebook / Instagram / WhatsApp) Graph API access.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE EXISTS
 * ---------------------------------------------------------------------------
 * Every Meta route used to carry its own copy of
 *
 *     const FB_VERSION = process.env.FACEBOOK_API_VERSION || "v19.0";
 *
 * while app/api/facebook/_helpers.ts separately hard-coded "v23.0". Graph API
 * versions are removed on a published schedule — v19.0 expired on 21 May 2026
 * and v20.0 on 24 September 2026 — and a call to a removed version does not
 * degrade gracefully, it returns HTTP 400. So every Facebook post, every
 * Instagram publish, the OAuth code exchange and the WhatsApp sender all broke
 * at once on 21 May 2026, and the fix had to be applied in six places that
 * could drift apart again.
 *
 * The version now lives here, in one place, and is overridable by environment
 * variable so the next expiry is a config change rather than a deploy.
 *
 * ---------------------------------------------------------------------------
 * KEEPING THIS CURRENT
 * ---------------------------------------------------------------------------
 * Check https://developers.facebook.com/docs/graph-api/changelog/versions/ and
 * bump FACEBOOK_API_VERSION roughly once a year. Pick a version with at least
 * a year of life left; the table on that page lists each one's expiry date.
 */

/**
 * Default Graph API version.
 *
 * v25.0 shipped 18 February 2026, so it outlives v21.0 (removed 21 January
 * 2027) by a wide margin. Override with FACEBOOK_API_VERSION to move without
 * touching code — that is the whole point of reading it from the environment.
 */
const DEFAULT_VERSION = "v25.0";

/** Normalises "25.0" / "v25.0" / " v25.0 " to "v25.0". */
function normaliseVersion(raw: string | undefined): string {
  const v = (raw || "").trim();
  if (!v) return DEFAULT_VERSION;
  return /^v/i.test(v) ? v.toLowerCase() : `v${v}`;
}

export const GRAPH_VERSION = normaliseVersion(process.env.FACEBOOK_API_VERSION);

export const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

/** Shape of the `error` object Meta returns on failure. */
export type GraphError = {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
  fbtrace_id?: string;
};

export type GraphResult<T = any> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: GraphError; reason: string };

/**
 * Turns a Graph error into something a user can act on.
 *
 * Meta's raw `message` is often either too vague ("Invalid parameter") or too
 * internal ("Media ID is not available") to put in front of a customer. The
 * codes, though, are specific — so we map the ones this app actually provokes
 * onto the action that fixes them, and fall back to Meta's own wording for
 * everything else.
 */
export function describeGraphError(err: GraphError, status?: number): string {
  const code = Number(err?.code ?? 0);
  const sub = Number(err?.error_subcode ?? 0);

  // Meta's own user-facing text, when it bothers to supply one, beats ours.
  const metaUserMsg = err?.error_user_msg?.trim();

  switch (code) {
    case 190:
      return "Meta access has expired or was revoked. Reconnect Facebook to keep posting to Facebook and Instagram.";
    case 102:
      return "Meta signed this connection out. Reconnect Facebook.";
    case 10:
    case 200:
    case 299:
      return (
        metaUserMsg ||
        "Meta refused this action for lack of permission. Reconnect Facebook and accept the Page and Instagram permissions."
      );
    case 4:
    case 17:
    case 32:
    case 613:
      return "Meta is rate-limiting this app right now. Wait a few minutes and try again.";
    case 36001:
    case 2207005:
      return "Instagram only accepts JPEG images. Re-upload the picture as a JPEG.";
    case 9004:
    case 2207003:
      return "Instagram could not download the image. The image URL must be publicly reachable over https — check that the storage bucket serves it without a login.";
    case 2207020:
      return "Instagram could not fetch the image URL (it timed out or returned an error). Re-upload the image and try again.";
    case 2207026:
      return "Instagram rejected the media format. Use a JPEG between 4:5 and 1.91:1 in aspect ratio, 8 MB or smaller.";
    case 2207032:
      return "Instagram could not create the post. Check that the account is a Business or Creator account linked to the selected Page.";
    case 2207042:
    case 2207051:
      return "Instagram blocked this caption or media as spam-like. Edit the caption and try again.";
  }

  // A removed API version answers 400 with this shape rather than a code.
  const raw = (err?.message || "").toLowerCase();
  if (raw.includes("version") && (raw.includes("unsupported") || raw.includes("deprecat"))) {
    return `Meta has retired Graph API ${GRAPH_VERSION}. Set FACEBOOK_API_VERSION to a supported version.`;
  }

  if (metaUserMsg) return metaUserMsg;
  if (err?.message) return err.message;
  if (sub) return `Meta rejected the request (code ${code}, subcode ${sub}).`;
  if (status) return `Meta rejected the request (HTTP ${status}).`;
  return "Meta rejected the request.";
}

/** True when the failure means "the stored token is no good any more". */
export function isAuthError(err: GraphError): boolean {
  const code = Number(err?.code ?? 0);
  return code === 190 || code === 102 || code === 463 || code === 467;
}

type GraphCallOptions = {
  /** Query-string / form fields. The access token goes in `token`, not here. */
  params?: Record<string, string | number | undefined | null>;
  token: string;
  method?: "GET" | "POST" | "DELETE";
  /** Abort the call after this many ms, so a hung Meta edge cannot hang a post. */
  timeoutMs?: number;
};

/**
 * Calls the Graph API and returns a discriminated result instead of throwing.
 *
 * POST bodies are form-encoded (what Graph expects) and the access token is
 * never placed in a URL for POSTs, which keeps it out of request logs.
 */
export async function graph<T = any>(
  path: string,
  opts: GraphCallOptions
): Promise<GraphResult<T>> {
  const method = opts.method ?? "GET";
  const clean = path.replace(/^\//, "");

  const fields = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.params ?? {})) {
    if (v !== undefined && v !== null) fields.set(k, String(v));
  }
  fields.set("access_token", opts.token);

  let url = `${GRAPH_BASE}/${clean}`;
  let body: string | undefined;

  if (method === "GET" || method === "DELETE") {
    url += `?${fields.toString()}`;
  } else {
    body = fields.toString();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);

  try {
    const resp = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/x-www-form-urlencoded" } : undefined,
      body,
      signal: controller.signal,
      cache: "no-store",
    });

    const text = await resp.text();
    let json: any = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // Non-JSON body: almost always an edge/CDN error page.
      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          error: { message: text.slice(0, 200) },
          reason: `Meta returned a non-JSON error (HTTP ${resp.status}).`,
        };
      }
    }

    if (!resp.ok || json?.error) {
      const error: GraphError = json?.error ?? { message: `HTTP ${resp.status}` };
      return {
        ok: false,
        status: resp.status,
        error,
        reason: describeGraphError(error, resp.status),
      };
    }

    return { ok: true, data: json as T };
  } catch (e: any) {
    const aborted = e?.name === "AbortError";
    const error: GraphError = {
      message: aborted ? "Request to Meta timed out" : String(e?.message || e),
    };
    return {
      ok: false,
      status: 0,
      error,
      reason: aborted
        ? "Meta did not respond in time. Try again in a moment."
        : `Could not reach Meta: ${error.message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The permission this app needs to publish to Instagram, and the whole set it
 * asks for.
 *
 * ---------------------------------------------------------------------------
 * WHY THE NAME MATTERS
 * ---------------------------------------------------------------------------
 * Meta has two different Instagram publishing flows with two different
 * permission names, and they are not interchangeable:
 *
 *   Facebook Login          instagram_content_publish
 *     graph.facebook.com, a PAGE access token, the Instagram Business account
 *     that hangs off a Facebook Page, published via {ig-user}/media and
 *     {ig-user}/media_publish. This is the flow this app implements, end to
 *     end — see lib/metaToken.ts and api/social/instagram/post.
 *
 *   Business Login for Instagram   instagram_business_content_publish
 *     graph.instagram.com, an INSTAGRAM USER access token, no Facebook Page
 *     involved at all.
 *
 * Three places in this app asked for `instagram_business_content_publish` —
 * the OAuth scope list, the scope string written to social_accounts, and the
 * diagnostics route's required-permission list — on the belief that Meta had
 * simply renamed the old one. It had not: it added a second name for a second
 * flow. On the Facebook Login flow that name is not grantable, so the OAuth
 * dialog refused the scope list outright on classic apps, and diagnostics
 * reported the publishing permission "missing" on every account forever,
 * including correctly connected ones.
 *
 * ---------------------------------------------------------------------------
 * WHY IT IS OVERRIDABLE
 * ---------------------------------------------------------------------------
 * For the same reason GRAPH_VERSION is: Meta changes these names on its own
 * schedule, an unknown scope fails the whole dialog rather than being ignored,
 * and the cure should be an environment variable rather than a deploy. Set
 * FACEBOOK_SCOPES to a comma-separated list to override.
 *
 * Note that these are used only when FACEBOOK_CONFIG_ID is unset. Apps on
 * "Facebook Login for Business" pass a config_id instead and take their
 * permissions from the use case configured in the dashboard.
 */
export const IG_PUBLISH_SCOPE = "instagram_content_publish";

const DEFAULT_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  // Posting to a Page needs this. It was dropped from the list on the grounds
  // that the "Manage everything on your Page" use case bundles it — true, but
  // a use case only exists on the config_id path, and this list is what the
  // OTHER path sends. Dropping it left classic apps unable to post to a Page.
  "pages_manage_posts",
  "instagram_basic",
  IG_PUBLISH_SCOPE,
  "business_management",
];

export const META_SCOPES: string[] = (() => {
  const raw = (process.env.FACEBOOK_SCOPES || "").trim();
  if (!raw) return DEFAULT_SCOPES;
  const parsed = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parsed.length ? parsed : DEFAULT_SCOPES;
})();
