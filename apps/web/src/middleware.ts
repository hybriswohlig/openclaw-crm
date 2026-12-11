import { NextRequest, NextResponse } from "next/server";
import { geloeschtZiel, umleitZiel } from "@/lib/dunkel-abschaltung";
import { UI_COOKIE, altUmleitung, uiCookieWert } from "@/lib/handy-links";

// Public paths that never require a session cookie. Cron and webhook endpoints
// must be here — they are hit by Vercel's cron scheduler and third-party
// platforms (Meta, etc.) that have no browser session, but they do their own
// bearer/HMAC auth inside the route handler.
const publicPaths = [
  "/login",
  "/register",
  "/api/auth",
  "/api/webhooks",
  "/api/cron",
  // MessageBird inbound SMS webhook — HMAC-signed inside the route handler.
  // No session, no Bearer token. Without this entry the production webhook
  // 307s to /login and MessageBird drops the inbound message.
  "/api/v1/inbox/sms/messagebird-inbound",
  // Customer status portal — token-scoped, no session
  "/s/",
  // Bewertungslink aus der Bewertungsanfrage (app/r/[token]): der Token im Pfad
  // ist der Schlüssel, der Kunde hat keine Sitzung. Gilt nur auf dem CRM-Host;
  // status.*-Hosts leiten /r/ weiter auf die Website (siehe unten), darum
  // nutzt der Link immer NEXT_PUBLIC_APP_URL.
  "/r/",
  "/api/public/",
  // iCal subscription. The secret is the token in the path; Google Calendar
  // and phones have no CRM session.
  "/api/calendar/ics/",
  // Employee portal APIs — they enforce employee auth in the handler
  // (getEmployeePortalContextFromHeaders) or are token-based (set-password).
  "/api/v1/portal/",
  // Crew-Portal API: nur Server zu Server, Anmeldung allein in der Route
  // (requireCrew: X-Crew-Secret und X-Crew-Token). Keine Sitzung, kein CORS.
  "/api/crew/",
  // Remote MCP (Streamable HTTP) — auth via Bearer API key inside the handler
  // (withMcpAuth). Must not redirect to /login or Claude/mcp-remote break.
  "/api/mcp",
  // OAuth discovery URLs stay public so they 404 instead of redirecting to
  // /login. A login redirect is what Claude Duet reports as "couldn't reach".
  // Bearer clients do not use these paths.
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
];

/** The mobile employee portal lives on its own host (kottke-mitarbeiter.*). */
function isEmployeePortalHost(host: string): boolean {
  const h = host.split(":")[0].toLowerCase();
  return h.startsWith("kottke-mitarbeiter.") || h === "mitarbeiter.localhost";
}

/**
 * Customer status-portal domains follow the `status.<firma-website>` convention
 * (schema comment + settings UI, e.g. status.kottke-umzuege.de). They are
 * attached to the same Vercel project as the CRM, so without this check every
 * CRM route — including the internal login — would be served to customers on
 * their company's own domain.
 */
function isCustomerPortalHost(host: string): boolean {
  return host.split(":")[0].toLowerCase().startsWith("status.");
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const host = req.headers.get("host") || "";

  // ── Employee portal subdomain ────────────────────────────────────────────
  // kottke-mitarbeiter.<domain> serves the mobile portal: every page path is
  // rewritten under /mitarbeiter, with its own login gate. Shared APIs and
  // assets pass through (APIs do their own auth in the handler).
  if (isEmployeePortalHost(host)) {
    if (
      pathname.startsWith("/api/") ||
      pathname.startsWith("/_next") ||
      pathname.startsWith("/favicon") ||
      pathname === "/manifest.webmanifest" ||
      pathname === "/sw.js"
    ) {
      return NextResponse.next();
    }

    const portalPublic = pathname === "/login" || pathname === "/passwort-setzen";
    if (!portalPublic) {
      const cookie =
        req.cookies.get("better-auth.session_token") ||
        req.cookies.get("__Secure-better-auth.session_token");
      if (!cookie) {
        const loginUrl = new URL("/login", req.url);
        if (pathname !== "/") loginUrl.searchParams.set("redirect", pathname);
        return NextResponse.redirect(loginUrl);
      }
    }

    const url = req.nextUrl.clone();
    url.pathname = `/mitarbeiter${pathname === "/" ? "" : pathname}`;
    return NextResponse.rewrite(url);
  }

  // ── Customer status-portal subdomain ─────────────────────────────────────
  // Only the token-scoped portal and what it links to is served on status.*
  // hosts. Everything else — the bare root a customer types by hand, /login,
  // any unknown path — goes to the company's website (status.<apex> → <apex>)
  // instead of exposing the internal CRM login on a customer-facing domain.
  if (isCustomerPortalHost(host)) {
    if (
      pathname.startsWith("/s/") ||
      pathname.startsWith("/api/public/") ||
      pathname.startsWith("/legal/") ||
      pathname.startsWith("/_next") ||
      pathname.startsWith("/favicon") ||
      pathname === "/__portal_health"
    ) {
      return NextResponse.next();
    }
    // The CRM's robots.txt (and its internal sitemap URL) must not leak here;
    // portal pages are noindexed via metadata, block crawling wholesale.
    if (pathname === "/robots.txt") {
      return new NextResponse("User-agent: *\nDisallow: /\n", {
        headers: { "content-type": "text/plain" },
      });
    }
    const h = host.split(":")[0].toLowerCase();
    const labels = h.split(".");
    if (labels.length >= 3) {
      // 307, not 308: a cached permanent redirect on the bare domain would be
      // hard to undo for returning customers if this behavior ever changes.
      return NextResponse.redirect(`https://${labels.slice(1).join(".")}/`, 307);
    }
    // No apex to derive (degenerate config) — show the neutral portal notice.
    const url = req.nextUrl.clone();
    url.pathname = "/s/ungueltig";
    return NextResponse.rewrite(url);
  }

  // On the CRM host the portal routes are hidden.
  if (pathname === "/mitarbeiter" || pathname.startsWith("/mitarbeiter/")) {
    return NextResponse.redirect(new URL("/", req.url));
  }

  // Former marketing/docs routes → home (bookmarks)
  if (
    pathname === "/docs" ||
    pathname.startsWith("/docs/") ||
    pathname === "/blog" ||
    pathname.startsWith("/blog/") ||
    pathname === "/compare" ||
    pathname.startsWith("/compare/")
  ) {
    return NextResponse.redirect(new URL("/", req.url));
  }

  if (pathname === "/select-workspace" || pathname.startsWith("/select-workspace/")) {
    return NextResponse.redirect(new URL("/start", req.url));
  }

  // Allow public paths and static assets
  if (
    publicPaths.some((p) => pathname.startsWith(p)) ||
    pathname.startsWith("/_next") ||
    pathname.startsWith("/favicon") ||
    pathname === "/"
  ) {
    return NextResponse.next();
  }

  // Allow API requests with Bearer tokens (auth checked in getAuthContext)
  if (
    pathname.startsWith("/api/") &&
    req.headers.get("authorization")?.startsWith("Bearer ")
  ) {
    return NextResponse.next();
  }

  // Allow public API spec endpoints and SEO files without auth
  if (pathname === "/openapi.json" || pathname === "/llms.txt" || pathname === "/llms-api.txt" || pathname === "/llms-full.txt" || pathname === "/robots.txt" || pathname === "/sitemap.xml") {
    return NextResponse.next();
  }

  // PWA core: manifest, service worker, and the public VAPID key endpoint must
  // be reachable without a session so the browser can install the app and the
  // service worker can register before the user signs in.
  if (
    pathname === "/manifest.webmanifest" ||
    pathname === "/sw.js" ||
    pathname === "/api/v1/push/vapid-public-key"
  ) {
    return NextResponse.next();
  }

  // Check for Better Auth session cookie
  const sessionCookie =
    req.cookies.get("better-auth.session_token") ||
    req.cookies.get("__Secure-better-auth.session_token");

  if (!sessionCookie) {
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("redirect", pathname + req.nextUrl.search);
    return NextResponse.redirect(loginUrl);
  }

  // Gelöschte alte Seiten (ZUORDNUNG mit `geloescht`): immer zum neuen Pfad, für jeden
  // Nutzer, auch mit ?alt=1 und ohne ALTE_PFADE_UMLEITEN. Die Seite gibt es nicht mehr,
  // sonst sähen Lesezeichen und alte Links nur ein 404. 307 wie überall (kein Browser-Cache).
  if (!pathname.startsWith("/api/")) {
    const ziel = geloeschtZiel(pathname, req.nextUrl.searchParams);
    if (ziel) return NextResponse.redirect(new URL(ziel, req.url), 307);
  }

  // Zwei alte Handy-Ziele zur Weiche, nur bei Spiegel-Cookie neu. /api/ passt
  // auf keines der Muster; die Regel sieht diese Pfade gar nicht.
  // Nur echte Seitenaufrufe (Push, Lesezeichen, getippter Link). Client-Navigationen
  // und RSC-Abrufe der alten Oberfläche (etwa router.replace("/inbox?conv=…")) tragen
  // sec-fetch-mode "cors" und bleiben alt. Ohne den Kopf (alte Browser) wie bisher.
  const fetchModus = req.headers.get("sec-fetch-mode");
  const seitenaufruf = fetchModus === null || fetchModus === "navigate";
  if (seitenaufruf && !pathname.startsWith("/api/") && process.env.ALT_UMLEITUNG !== "aus") {
    const ziel = altUmleitung(pathname, req.nextUrl.searchParams, req.cookies.get(UI_COOKIE)?.value);
    if (ziel) return NextResponse.redirect(new URL(ziel, req.url), 307);
  }

  // Plan 14: alte Seiten zur neuen Oberfläche. Nur GET, nur echte Seitenaufrufe, nur
  // Cookie neu, nur ALTE_PFADE_UMLEITEN=an (UMLEITUNG_ENV; statisch gelesen, damit der
  // Edge-Build die Variable sicher sieht). Unabhängig von ALT_UMLEITUNG; Plan 10 lief schon.
  if (
    seitenaufruf &&
    !pathname.startsWith("/api/") &&
    req.method === "GET" &&
    uiCookieWert(req.cookies.get(UI_COOKIE)?.value) === "neu" &&
    process.env.ALTE_PFADE_UMLEITEN === "an"
  ) {
    const ziel = umleitZiel(pathname, req.nextUrl.searchParams);
    if (ziel) return NextResponse.redirect(new URL(ziel, req.url), 307);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Match all paths except static files. geojson/pbf: offene Kartendaten der
    // Lagekarte (/geo/*.geojson, /map/fonts/**/*.pbf), ohne Sitzungsprüfung und
    // mit Cache-Headern aus next.config.ts. woff2: Portal-Schrift unter
    // /fonts/portal, sonst leitet die Kunden-Domain sie auf die Website um.
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|geojson|pbf|woff2)$).*)",
  ],
};
