import { createMcpHandler, withMcpAuth } from "mcp-handler";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { NextRequest } from "next/server";
import { getAuthContext } from "@/lib/api-utils";
import { registerCrmTools } from "@/lib/mcp/register-tools";
import { resolveBaseUrl } from "@/lib/mcp/client";
import { geldZugriffFehler, istGeldWerkzeug, type GeldZugriff } from "@/lib/mcp/geld-werkzeuge";
import {
  applyMcpCacheHeaders,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  toolsChangedStream,
} from "@/lib/mcp/server-info";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";
/** Vercel fluid / serverless max duration for long tool chains */
export const maxDuration = 60;

/** Ein Anmeldeergebnis je Request: `handle` braucht es vor dem Handler (Liste der Geld-Werkzeuge), withMcpAuth danach. */
const geprueft = new WeakMap<Request, Promise<AuthInfo | undefined>>();

/**
 * Verify Bearer API key (oc_sk_…) or better-auth session cookie.
 * Auth context is attached to AuthInfo.extra for tool handlers.
 */
function verifyToken(req: Request, bearerToken?: string): Promise<AuthInfo | undefined> {
  const vorhanden = geprueft.get(req);
  if (vorhanden) return vorhanden;
  const neu = verifyTokenEinmal(req, bearerToken);
  geprueft.set(req, neu);
  return neu;
}

async function verifyTokenEinmal(
  req: Request,
  bearerToken?: string
): Promise<AuthInfo | undefined> {
  const nextReq = new NextRequest(req.url, {
    headers: req.headers,
    method: req.method,
  });

  const ctx = await getAuthContext(nextReq);
  if (!ctx) return undefined;

  const authorizationHeader = req.headers.get("authorization");
  const cookie = req.headers.get("cookie") ?? undefined;

  return {
    token: bearerToken || "session",
    clientId: ctx.userId,
    scopes: ["crm"],
    extra: {
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      workspaceRole: ctx.workspaceRole,
      bearerToken: bearerToken?.startsWith("oc_sk_") ? bearerToken : undefined,
      authorizationHeader,
      cookie,
      baseUrl: resolveBaseUrl(req),
      authMethod: ctx.authMethod,
      apiKeyAccess: ctx.apiKeyAccess,
      readOnly: ctx.apiKeyAccess === "read",
      // P3: Lohn und Geld nur mit Scope „geld“ am API-Schlüssel, nie über eine Sitzung.
      geld: ctx.authMethod === "api_key" && ctx.apiKeyGeld === true,
    },
  };
}

const OHNE_GELD: GeldZugriff = { geld: false, readOnly: true };

function geldZugriffAus(auth: AuthInfo | undefined): GeldZugriff {
  const extra = (auth?.extra ?? {}) as { geld?: boolean; readOnly?: boolean };
  return { geld: extra.geld === true, readOnly: extra.readOnly === true };
}

/**
 * Ein Aufruf eines Geld-Werkzeugs, das dieser Schlüssel nicht sieht (nicht in
 * der Liste): statt „Tool not found“ eine deutsche Ablehnung als Werkzeug-Ergebnis.
 */
async function geldAblehnung(req: Request, zugriff: GeldZugriff): Promise<Response | null> {
  if (req.method !== "POST") return null;
  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return null;
  }
  // Batch (Abschlussreview K6): nur wenn JEDER Aufruf ein abgelehntes Geld-Werkzeug ist, je Aufruf die
  // deutsche Ablehnung. Gemischte Batches gehen ans SDK („Tool not found“); gesperrt sind sie dort trotzdem.
  if (Array.isArray(body)) {
    if (body.length === 0) return null;
    const antworten = body.map((m) => ablehnungFuer(m, zugriff));
    if (antworten.some((a) => a === null)) return null;
    return Response.json(antworten);
  }
  const antwort = ablehnungFuer(body, zugriff);
  return antwort ? Response.json(antwort) : null;
}

/** JSON-RPC-Antwort mit der deutschen Ablehnung, wenn `m` ein nicht erlaubtes Geld-Werkzeug aufruft; sonst null. */
function ablehnungFuer(m: unknown, zugriff: GeldZugriff): Record<string, unknown> | null {
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const msg = m as { id?: unknown; method?: unknown; params?: { name?: unknown } };
  const name = msg.params?.name;
  if (msg.method !== "tools/call" || typeof name !== "string" || !istGeldWerkzeug(name)) return null;
  const fehler = geldZugriffFehler(name, zugriff);
  if (!fehler) return null;
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    result: { content: [{ type: "text", text: JSON.stringify(fehler, null, 2) }], isError: true },
  };
}

function createCrmMcp(req: Request, zugriff: GeldZugriff = OHNE_GELD) {
  // New handler per request. mcp-handler keeps one stateless McpServer for the
  // lifetime of a createMcpHandler() call and never re-registers tools, so a
  // module-level handler would serve the tool list from the first request
  // that hit this warm instance.
  return createMcpHandler(
    (server) => {
      registerCrmTools(server, req, zugriff);
    },
    {
      serverInfo: {
        name: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
      },
    },
    {
      // Pathname for this route is /api/mcp → matches streamable HTTP endpoint
      basePath: "/api",
      disableSse: true,
      maxDuration: 60,
      verboseLogs: process.env.MCP_VERBOSE === "1",
    }
  );
}

function buildHandler(req: Request, zugriff: GeldZugriff) {
  return withMcpAuth(createCrmMcp(req, zugriff), verifyToken, {
    required: true,
    requiredScopes: ["crm"],
    resourceMetadataPath: "/.well-known/oauth-protected-resource",
  });
}

function sendsCredential(req: Request): boolean {
  return Boolean(req.headers.get("authorization") || req.headers.get("cookie"));
}

/**
 * Claude checks the connector URL before it attaches the static header.
 * initialize, ping, notifications, and list methods must be HTTP 200 with no key.
 * A 401 on that check starts OAuth discovery. These well-known paths are 404,
 * and Claude then reports "Couldn't reach". Data methods stay closed.
 */
function isPublicHandshakeMethod(method: string): boolean {
  return (
    method === "initialize" ||
    method === "ping" ||
    method.startsWith("notifications/") ||
    method.endsWith("/list")
  );
}

async function allowsAnonymousHandshake(req: Request): Promise<boolean> {
  if (req.method !== "POST") return true;
  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return true;
  }
  const messages = Array.isArray(body) ? body : [body];
  return messages.every((message) => {
    if (!message || typeof message !== "object") return true;
    const method = (message as { method?: unknown }).method;
    if (typeof method !== "string") return true;
    return isPublicHandshakeMethod(method);
  });
}

function bearerToken(req: Request): string | undefined {
  const [type, token] = req.headers.get("authorization")?.split(" ") ?? [];
  return type?.toLowerCase() === "bearer" ? token : undefined;
}

/**
 * mcp-handler appends resource_metadata to every 401. That URL tells Claude
 * Duet to start OAuth against this host. Auth is a static Bearer key, so the
 * challenge stays `Bearer` and the OAuth pointer is removed. Requests that
 * already send `Authorization: Bearer oc_sk_…` never hit this branch.
 */
function withoutOAuthDiscovery(response: Response): Response {
  const www = response.headers.get("www-authenticate");
  if (!www?.includes("resource_metadata=")) return response;
  const cleaned = www
    .replace(/,?\s*resource_metadata="[^"]*"/g, "")
    .replace(/,\s*,/g, ",")
    .replace(/,\s*$/, "")
    .trim();
  const headers = new Headers(response.headers);
  if (cleaned) headers.set("www-authenticate", cleaned);
  else headers.delete("www-authenticate");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handle(req: Request): Promise<Response> {
  const accept = req.headers.get("accept") ?? "";
  if (req.method === "GET" && accept.includes("text/event-stream")) {
    const auth = await verifyToken(req, bearerToken(req));
    if (auth) return toolsChangedStream(req.signal);
  }

  // No key, or a key that does not verify: let the connector check through.
  // A valid Bearer key does not use this branch. tools/call falls through to
  // withMcpAuth and still answers 401 without an OAuth pointer.
  if (await allowsAnonymousHandshake(req)) {
    const authed =
      sendsCredential(req) && (await verifyToken(req, bearerToken(req)));
    if (!authed) {
      return applyMcpCacheHeaders(await createCrmMcp(req)(req));
    }
  }

  // Mit gültiger Anmeldung: Geld-Werkzeuge nur nach Scope anbieten, verbotene Aufrufe deutsch ablehnen.
  const auth = sendsCredential(req) ? await verifyToken(req, bearerToken(req)) : undefined;
  const zugriff = geldZugriffAus(auth);
  if (auth) {
    const abgelehnt = await geldAblehnung(req, zugriff);
    if (abgelehnt) return applyMcpCacheHeaders(abgelehnt);
  }
  return applyMcpCacheHeaders(withoutOAuthDiscovery(await buildHandler(req, zugriff)(req)));
}

export { handle as GET, handle as POST, handle as DELETE };
