'use client';

import { useEffect } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useOptionalAuth } from '@/components/AuthProvider';

// NOTE: we deliberately do NOT import `useSearchParams` here. It forces every
// page wrapped in AuthGuard to bail out of static prerendering unless it sits
// inside a <Suspense> boundary (Next.js 14 rule). Since AuthGuard is mounted
// at the portal layout level, that would break the whole portal build. The
// effect below only runs in the browser, so reading `window.location.search`
// gives us the exact same redirect behaviour with no prerender cost.

/**
 * Maps a portal pathname to its top-level page key, used by the
 * moderator_page_access allowlist. Pages outside this map (e.g.
 * /portal/share-close, /portal/platform-admin) are not gated here —
 * platform-admin has its own admin-only guard inside the component.
 */
function pageKeyFor(pathname: string | null): string | null {
  if (!pathname) return null;
  const m = pathname.match(/^\/portal\/([^/]+)/);
  if (!m) return null;
  const key = m[1];
  const known = new Set(["contacts", "companies", "campaigns", "multi-channel"]);
  return known.has(key) ? key : null;
}

/**
 * Where a restricted (demo) account may go.
 *
 * This is deliberately NOT pageKeyFor's behaviour. That allowlist only knows
 * four page keys and waves through everything it doesn't recognise, which is
 * right for a moderator — they are staff being narrowed down — and wrong for a
 * demo login, where anything not named should be closed. So: every page under
 * /portal is denied unless the allowlist names it, and the portal root sends
 * the account to the first page it is allowed to see.
 *
 * Returns the path to redirect to, or null to stay put.
 */
function restrictedRedirect(
  pathname: string | null,
  pages: string[] | null | undefined
): string | null {
  if (!Array.isArray(pages)) return null;        // unrestricted account
  if (!pathname?.startsWith('/portal')) return null;

  const fallback = pages[0] ? `/portal/${pages[0]}` : '/portal/share-close';
  const m = pathname.match(/^\/portal\/([^/]+)/);

  // /portal itself is the dashboard, which a demo account has no business on.
  if (!m) return pathname === fallback ? null : fallback;

  const key = m[1];
  if (pages.includes(key)) return null;
  return pathname === fallback ? null : fallback;
}

/**
 * Renders children only once the AuthProvider confirms a user is signed in.
 * Additionally enforces the per-moderator page allowlist set in the Platform
 * Admin UI — moderators land on /portal/contacts if they hit a page they no
 * longer have access to.
 */
export default function AuthGuard({ children }: { children: React.ReactNode }) {
  const { user, loading } = useOptionalAuth();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (loading) return;
    if (!user) {
      // Read the current query string straight from the browser — the effect
      // is client-only, so window.location is always defined here.
      const qs = typeof window !== 'undefined' ? window.location.search : '';
      const full = (pathname || '') + qs;
      router.replace(`/auth/signin?next=${encodeURIComponent(full)}`);
      return;
    }
    // Restricted (demo) account: deny-by-default across the whole portal.
    // Checked before the moderator rule because a restricted account is held
    // to the tighter of the two.
    const restricted = restrictedRedirect(pathname, user.limits?.pages);
    if (restricted) {
      router.replace(restricted);
      return;
    }
    // Moderator page allowlist enforcement.  page_access is attached by
    // /api/auth/me: null = inherit (allow all); array = explicit allowlist.
    if (user.role === 'moderator') {
      const allow = (user as any).page_access as string[] | null | undefined;
      if (Array.isArray(allow)) {
        const key = pageKeyFor(pathname);
        if (key && !allow.includes(key)) {
          // Send to the first allowed page, or a friendly notice if nothing
          // is allowed (admins can still talk to them on Slack / email).
          const fallback = allow[0] ? `/portal/${allow[0]}` : '/portal/share-close';
          router.replace(fallback);
        }
      }
    }
  }, [user, loading, pathname, router]);

  if (loading || !user) {
    return (
      <div className="min-h-[50vh] grid place-items-center text-gray-400">
        Checking authentication…
      </div>
    );
  }

  // Hold rendering while a redirect is in flight, so the page the account may
  // not see never flashes its content before the router navigates.
  if (restrictedRedirect(pathname, user.limits?.pages)) {
    return (
      <div className="min-h-[50vh] grid place-items-center text-gray-400">
        Redirecting…
      </div>
    );
  }

  if (user.role === 'moderator') {
    const allow = (user as any).page_access as string[] | null | undefined;
    if (Array.isArray(allow)) {
      const key = pageKeyFor(pathname);
      if (key && !allow.includes(key)) {
        return (
          <div className="min-h-[50vh] grid place-items-center text-gray-400">
            Redirecting…
          </div>
        );
      }
    }
  }

  return <>{children}</>;
}
