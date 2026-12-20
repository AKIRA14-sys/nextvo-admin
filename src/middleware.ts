import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isAuthorizedAdmin } from "@/lib/supabase/config";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || "";
const key =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || "";
// Keep in sync with the route groups under src/app/(admin). tests/middleware-paths.test.ts
// reads this list and the filesystem, so a new admin route that is missed here fails CI.
export const PROTECTED_PATHS = [
  "/dashboard",
  "/products",
  "/import",
  "/categories",
  "/inventory",
  "/orders",
  "/preorders",
  "/payments",
  "/customers",
  "/riders",
  "/profit",
  "/margin",
  "/analytics",
  "/settings",
  "/storefront-settings",
  "/shipping-zones",
  "/reviews",
  "/account",
  "/zenitsu",
  "/approvals",
  "/ai-management",
] as const;

// Pages reachable without a session. They must not perform an auth round-trip:
// on a mobile PWA every unmatched request used to wait for Supabase first.
const PUBLIC_PATHS = ["/login", "/forgot-password", "/reset-password", "/unauthorized", "/share/receive"] as const;

function matchesPrefix(pathname: string, paths: readonly string[]) {
  return paths.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function noStore(response: NextResponse) {
  response.headers.set("Cache-Control", "private, no-store, max-age=0, must-revalidate");
  response.headers.set("Pragma", "no-cache");
  return response;
}

export async function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const requiresAdmin = matchesPrefix(pathname, PROTECTED_PATHS);
  if (!url || !key) {
    if (requiresAdmin) return noStore(NextResponse.redirect(new URL("/login?setup=1", request.url)));
    return noStore(NextResponse.next());
  }

  // The Android client authenticates with a bearer token, not a cookie session. These
  // routes verify the token themselves (requireMobileAdmin), so the cookie middleware has
  // nothing to refresh and should not spend an auth round-trip on every mobile request.
  if (pathname.startsWith("/api/mobile/")) return noStore(NextResponse.next());

  // Public pages and the share landing route need no session. Answering before
  // `getUser()` keeps them fast and avoids establishing cookies on public HTML.
  if (pathname !== "/" && matchesPrefix(pathname, PUBLIC_PATHS)) return noStore(NextResponse.next());

  let response = NextResponse.next({ request });
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(items) {
        items.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        items.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (pathname === "/") {
    const destination = user && isAuthorizedAdmin(user) ? "/dashboard" : "/login";
    return noStore(NextResponse.redirect(new URL(destination, request.url)));
  }
  if (requiresAdmin && (!user || !isAuthorizedAdmin(user))) {
    const destination = user ? "/unauthorized" : "/login";
    const redirectUrl = new URL(destination, request.url);
    if (!user && pathname === "/products/new" && request.nextUrl.searchParams.get("handoff") === "1") {
      redirectUrl.searchParams.set("next", "/products/new?handoff=1");
    }
    return noStore(NextResponse.redirect(redirectUrl));
  }
  return noStore(response);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|icon-192.png|icon-512.png|sw.js|offline.html|manifest.webmanifest).*)",
  ],
};
