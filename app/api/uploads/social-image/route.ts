import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import AWS from "aws-sdk";
import { getUser } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BYTES = 8 * 1024 * 1024; // 8 MB — fits FB / IG / LinkedIn image limits
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);

const REGION = process.env.AWS_REGION || "ap-south-1";
const BUCKET = process.env.AWS_S3_BUCKET_NAME || "";
const PUBLIC_BASE = (
  process.env.NEXT_PUBLIC_S3_BUCKET_URL ||
  `https://${BUCKET}.s3.${REGION}.amazonaws.com/`
).replace(/\/?$/, "/");

/**
 * Whether to put a `public-read` ACL on uploaded objects.
 *
 * Instagram will not accept an image it cannot download: Meta fetches
 * `image_url` from its own servers, unauthenticated, at publish time. So these
 * objects have to be world-readable, and the upload used to leave that to
 * chance — it called putObject with no ACL, which on a bucket with Block
 * Public Access enabled yields a private object and an Instagram publish that
 * fails with "could not download the image".
 *
 * Buckets created since April 2023 default to Object Ownership = "bucket owner
 * enforced", which *disables* ACLs and rejects any request that carries one.
 * There is no way to satisfy both kinds of bucket with one call, so this is a
 * switch:
 *
 *   S3_PUBLIC_ACL=true   -> send ACL: "public-read" (ACL-enabled bucket)
 *   S3_PUBLIC_ACL=false  -> send no ACL; the bucket policy must grant
 *                           public s3:GetObject on this prefix (preferred)
 *
 * Default is false, matching modern bucket defaults. If Instagram reports that
 * it cannot fetch the image, the bucket is serving these objects privately —
 * either flip this on, or add a bucket policy for the `uploads/` prefix.
 */
const PUBLIC_ACL = /^(1|true|yes)$/i.test(process.env.S3_PUBLIC_ACL || "");

/**
 * POST /api/uploads/social-image
 * Body: multipart/form-data with field "file" (image)
 *
 * Uploads to S3 under `uploads/<userId>/<uuid>.jpg` and returns a public https
 * URL the social APIs (Facebook, Instagram, LinkedIn) can fetch.
 *
 * Everything is stored as JPEG. Instagram's publishing API accepts JPEG only —
 * a PNG or WebP URL comes back as error 36001 / 2207005 — and this endpoint
 * previously stored whatever it was handed. A client uploading a PNG therefore
 * got a successful Facebook and LinkedIn post and a failed Instagram one from
 * the same picture, which is exactly how "Instagram is broken" gets reported.
 *
 * The browser does the conversion (canvas, in the multi-channel composer) so
 * no native image dependency is needed here; this route enforces the result
 * and rejects anything that is still not a JPEG, rather than storing an image
 * Instagram will later refuse.
 */
export async function POST(req: Request) {
  const session = await getUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  if (!BUCKET) {
    return NextResponse.json({ error: "AWS_S3_BUCKET_NAME is not set" }, { status: 500 });
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !(file instanceof File)) {
    return NextResponse.json({ error: "Missing file" }, { status: 400 });
  }
  if (!ALLOWED.has(file.type)) {
    return NextResponse.json(
      { error: `Unsupported type ${file.type} — use JPEG, PNG, or WebP` },
      { status: 400 }
    );
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: `File too large (max ${MAX_BYTES / 1024 / 1024} MB)` },
      { status: 400 }
    );
  }

  const bytes = Buffer.from(await file.arrayBuffer());

  // Trust the bytes, not the declared type: a file renamed .jpg still has PNG
  // magic bytes, and Meta reads the bytes.
  const sniffed = sniffImageType(bytes);
  if (!sniffed) {
    return NextResponse.json(
      { error: "That file is not a readable JPEG, PNG or WebP image." },
      { status: 400 }
    );
  }
  if (sniffed !== "image/jpeg") {
    return NextResponse.json(
      {
        error:
          "Instagram only accepts JPEG. This image could not be converted in the browser — re-save it as a JPEG and upload again.",
        code: "not_jpeg",
      },
      { status: 400 }
    );
  }

  const key = `uploads/${session.id}/${randomUUID()}.jpg`;

  const s3 = new AWS.S3({
    region: REGION,
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  });

  try {
    await s3
      .putObject({
        Bucket: BUCKET,
        Key: key,
        Body: bytes,
        ContentType: "image/jpeg",
        CacheControl: "public, max-age=31536000, immutable",
        ...(PUBLIC_ACL ? { ACL: "public-read" } : {}),
      })
      .promise();
  } catch (e: any) {
    // A bucket with ACLs disabled answers an ACL request with this.
    if (PUBLIC_ACL && /AccessControlListNotSupported/i.test(String(e?.code || e?.message))) {
      return NextResponse.json(
        {
          error:
            "This S3 bucket has ACLs disabled. Unset S3_PUBLIC_ACL and grant public s3:GetObject on the uploads/ prefix with a bucket policy instead.",
        },
        { status: 500 }
      );
    }
    return NextResponse.json({ error: e?.message || "S3 upload failed" }, { status: 502 });
  }

  const url = `${PUBLIC_BASE}${key}`;

  // Confirm the object is actually readable without credentials — the one
  // thing Instagram requires and the one thing putObject cannot tell us.
  // A warning rather than a failure: Facebook and LinkedIn do not care, and a
  // CDN in front of the bucket may need a moment to see a new object.
  const reachable = await isPubliclyReadable(url);

  return NextResponse.json({
    url,
    key,
    public: reachable,
    ...(reachable
      ? {}
      : {
          warning:
            "Uploaded, but the image is not publicly readable yet — Instagram will refuse it. Check the bucket's public-read policy for the uploads/ prefix.",
        }),
  });
}

/** Identifies an image by magic bytes, ignoring the declared MIME type. */
function sniffImageType(b: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  )
    return "image/png";
  if (
    b.length >= 12 &&
    b.toString("ascii", 0, 4) === "RIFF" &&
    b.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
}

/** HEADs the public URL with no credentials, the way Meta will fetch it. */
async function isPubliclyReadable(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const r = await fetch(url, {
      method: "HEAD",
      signal: controller.signal,
      cache: "no-store",
    });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
