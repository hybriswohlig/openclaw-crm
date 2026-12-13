import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/db";
import { workspaceMembers, apiKeys, users } from "@/db/schema";
import type { MemberPermissions } from "@/db/schema/workspace";
import { eq, and, isNull } from "drizzle-orm";
import { createHash } from "crypto";
import {
  API_KEY_GELD_SCOPE,
  KEIN_GELD_BUCHEN_TEXT,
  KEIN_GELD_LESEN_TEXT,
  MCP_SITZUNG_GELD_TEXT,
  NUR_LESEN_GELD_TEXT,
  geldScopeNoetig,
  hasApiKeyScope,
  isReadOnlyApiKeyScopes,
  isSafeHttpMethod,
} from "@/lib/api-key-scopes";
import { MCP_WERKZEUG_HEADER } from "@/lib/dunkel-abschaltung";
import {
  ensureUserWorkspaceAccess,
  getSingletonWorkspaceId,
} from "@/services/workspace";

export interface AuthContext {
  userId: string;
  workspaceId: string;
  workspaceRole: "admin" | "member";
  /**
   * Granular permissions granted to this member on top of their role.
   * Admins implicitly have every permission regardless of what's set here;
   * code that gates on a capability should still call the matching `require*`
   * helper which honours the admin shortcut.
   */
  permissions: MemberPermissions;
  authMethod?: "cookie" | "api_key";
  /**
   * Set for API-key auth. `"read"` means the key's scopes are an explicit
   * list with no write-capable scope. Session auth leaves this unset.
   * Omitted or `"full"` keeps today's unrestricted key behaviour.
   */
  apiKeyAccess?: "full" | "read";
  /** `api_keys.id` bei Anmeldung mit API-Schlüssel (Zählung PUT /quotation, Plan 14). */
  apiKeyId?: string;
  /** Schlüssel trägt den Scope „geld“ (Lohn und Geld über MCP, P3). Sitzungen: nie. */
  apiKeyGeld?: boolean;
  /**
   * Cookie-Sitzung, die über ein MCP-Werkzeug kommt (Kopf `x-crm-mcp-tool`, setzt der
   * MCP-Client bei jedem Aufruf). Geld-Pfade sind dann gesperrt, Lohn je Person fehlt.
   */
  ueberMcp?: boolean;
}

/**
 * Scope denials have to surface as 403 from the existing
 * `if (!ctx) return unauthorized(req)` pattern. The denial is stored on the
 * request object so concurrent requests cannot pick up each other's response.
 * `unauthorized(req)` consumes it.
 */
const scopeDenials = new WeakMap<NextRequest, NextResponse>();

function rememberApiKeyScopeDenial(req: NextRequest, response: NextResponse) {
  scopeDenials.set(req, response);
}

export function consumeApiKeyScopeDenial(req?: NextRequest): NextResponse | null {
  if (!req) return null;
  const denied = scopeDenials.get(req) ?? null;
  if (denied) scopeDenials.delete(req);
  return denied;
}

export function isReadOnlyApiKey(ctx: AuthContext): boolean {
  return ctx.authMethod === "api_key" && ctx.apiKeyAccess === "read";
}

export function apiKeyScopeForbidden(message: string) {
  return NextResponse.json(
    { error: { code: "INSUFFICIENT_SCOPE", message } },
    { status: 403 }
  );
}

function methodScopeForbidden(method: string) {
  return apiKeyScopeForbidden(
    `This API key is read-only and cannot call ${method}. Read-only keys may only use GET, HEAD, and OPTIONS.`
  );
}

/** MCP tool calls are all POST. Scope is enforced per tool, not on this route. */
function isMcpEndpoint(req: NextRequest): boolean {
  const pathname = req.nextUrl?.pathname ?? "";
  return pathname === "/api/mcp" || pathname.startsWith("/api/mcp/");
}

function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Get authenticated user and their workspace context.
 * Single-tenant: one workspace per deployment. Only approved users receive context.
 */
export async function getAuthContext(req: NextRequest): Promise<AuthContext | null> {
  // 1. Check for Bearer token auth
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7);
    if (token.startsWith("oc_sk_")) {
      return getApiKeyAuthContext(token, req);
    }
  }

  // 2. Fall back to cookie-based auth
  const session = await auth.api.getSession({
    headers: req.headers,
  });

  if (!session?.user?.id) {
    return null;
  }

  const userId = session.user.id;

  const [userRow] = await db
    .select({
      approvalStatus: users.approvalStatus,
      isAppAdmin: users.isAppAdmin,
      role: users.role,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!userRow || userRow.approvalStatus !== "approved") {
    return null;
  }

  // Employee-portal accounts must never receive CRM workspace context.
  // They are approved for the mobile portal only; auto-membership would
  // escalate them to full CRM API access.
  if (userRow.role === "employee") {
    return null;
  }

  const access = await ensureUserWorkspaceAccess(userId, userRow.isAppAdmin);
  if (!access) {
    return null;
  }

  // Sperre W2 (Nachtrag): eine Sitzung über MCP erreicht die Geld-Pfade nicht, lesend wie
  // schreibend (dieselbe Liste wie für Schlüssel ohne Scope). Die Oberfläche setzt den Kopf nie.
  const ueberMcp = req.headers.has(MCP_WERKZEUG_HEADER);
  if (ueberMcp && geldScopeNoetig(req.nextUrl?.pathname ?? "", req.method || "GET", req.nextUrl?.searchParams)) {
    rememberApiKeyScopeDenial(req, forbidden(MCP_SITZUNG_GELD_TEXT));
    return null;
  }

  return {
    userId,
    workspaceId: access.workspaceId,
    workspaceRole: access.role,
    permissions: access.permissions,
    authMethod: "cookie",
    ...(ueberMcp ? { ueberMcp: true } : {}),
  };
}

async function getApiKeyAuthContext(
  token: string,
  req: NextRequest
): Promise<AuthContext | null> {
  const keyHash = hashApiKey(token);

  const keys = await db
    .select({
      id: apiKeys.id,
      userId: apiKeys.userId,
      workspaceId: apiKeys.workspaceId,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
    })
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
    .limit(1);

  if (keys.length === 0) {
    return null;
  }

  const key = keys[0];

  // Check expiration
  if (key.expiresAt && key.expiresAt < new Date()) {
    return null;
  }

  const [userRow] = await db
    .select({ approvalStatus: users.approvalStatus, role: users.role })
    .from(users)
    .where(eq(users.id, key.userId))
    .limit(1);

  if (!userRow || userRow.approvalStatus !== "approved") {
    return null;
  }
  if (userRow.role === "employee") {
    return null;
  }

  const singletonId = await getSingletonWorkspaceId();
  if (!singletonId || key.workspaceId !== singletonId) {
    return null;
  }

  const readOnly = isReadOnlyApiKeyScopes(key.scopes);
  const method = (req.method || "GET").toUpperCase();
  const geld = hasApiKeyScope(key.scopes, API_KEY_GELD_SCOPE);
  // Lohn und Geld (Abschlussreview W2): unter /api/v1/geld und an den alten Geld-Routen
  // (`ALTE_GELD_ROUTEN`, Pfad plus Methode) nur mit Scope „geld“, Nur-Lese-Schlüssel dort
  // nur lesend. Die Route gibt die Ablehnung über `unauthorized(req)` weiter.
  if (geldScopeNoetig(req.nextUrl?.pathname ?? "", method, req.nextUrl?.searchParams)) {
    if (!geld) {
      rememberApiKeyScopeDenial(req, forbidden(isSafeHttpMethod(method) ? KEIN_GELD_LESEN_TEXT : KEIN_GELD_BUCHEN_TEXT));
      return null;
    }
    if (readOnly && !isSafeHttpMethod(method)) {
      rememberApiKeyScopeDenial(req, forbidden(NUR_LESEN_GELD_TEXT));
      return null;
    }
  }
  // /api/mcp is POST for every tool, including reads. Mutating tools are
  // rejected in the MCP dispatcher; blocking the route would also block reads.
  if (readOnly && !isSafeHttpMethod(method) && !isMcpEndpoint(req)) {
    rememberApiKeyScopeDenial(req, methodScopeForbidden(method));
    return null;
  }

  // Throttle last_used_at writes to once per 5 minutes per key.
  // Without this, every API request fires a WAL-generating UPDATE on a tiny
  // 10-row table — observed >14k updates/month, the second-largest source of
  // wasted Neon compute behind the inbox-sync cron.
  const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
  const now = new Date();
  if (
    !key.lastUsedAt ||
    now.getTime() - key.lastUsedAt.getTime() > LAST_USED_THROTTLE_MS
  ) {
    db.update(apiKeys)
      .set({ lastUsedAt: now })
      .where(eq(apiKeys.id, key.id))
      .execute()
      .catch(() => {});
  }

  // Look up the user's workspace role + granular permissions
  const memberships = await db
    .select({
      role: workspaceMembers.role,
      permissions: workspaceMembers.permissions,
    })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.userId, key.userId),
        eq(workspaceMembers.workspaceId, key.workspaceId)
      )
    )
    .limit(1);

  const role = memberships.length > 0 ? memberships[0].role : "member";
  const permissions = memberships.length > 0 ? memberships[0].permissions ?? {} : {};

  return {
    userId: key.userId,
    workspaceId: key.workspaceId,
    workspaceRole: role,
    permissions,
    authMethod: "api_key",
    apiKeyAccess: readOnly ? "read" : "full",
    apiKeyId: key.id,
    apiKeyGeld: geld,
  };
}

/**
 * 401 when the caller is not authenticated.
 * 403 with `INSUFFICIENT_SCOPE` when the immediately preceding
 * `getAuthContext` rejected a read-only API key for a non-safe method.
 */
export function unauthorized(req?: NextRequest) {
  const denied = consumeApiKeyScopeDenial(req);
  if (denied) return denied;
  return NextResponse.json(
    { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
    { status: 401 }
  );
}

/** Return a 404 JSON response */
export function notFound(message = "Not found") {
  return NextResponse.json(
    { error: { code: "NOT_FOUND", message } },
    { status: 404 }
  );
}

/** Return a 403 JSON response */
export function forbidden(message = "Insufficient permissions") {
  return NextResponse.json(
    { error: { code: "FORBIDDEN", message } },
    { status: 403 }
  );
}

/** Check if user is admin, return 403 response if not */
export function requireAdmin(ctx: AuthContext): NextResponse | null {
  if (ctx.workspaceRole !== "admin") {
    return forbidden("Admin access required");
  }
  return null;
}

/**
 * Machine endpoints of the Baileys bridge (auth state, pairing, inbound,
 * outbound echo, status). Only the bridge's full `oc_sk_*` API key may call
 * them; a member's browser session or a read-only key must not read or
 * replace the WhatsApp device credentials.
 */
export function requireBridgeApiKey(ctx: AuthContext): NextResponse | null {
  if (ctx.authMethod !== "api_key" || ctx.apiKeyAccess === "read") {
    return forbidden("Bridge endpoint requires a full API key");
  }
  return null;
}

/** Admin OR member with the `manageChannels` permission. */
export function canManageChannels(ctx: AuthContext): boolean {
  return ctx.workspaceRole === "admin" || ctx.permissions?.manageChannels === true;
}

/** Gate channel-account mutation routes — returns 403 if the caller can't manage channels. */
export function requireChannelManager(ctx: AuthContext): NextResponse | null {
  if (!canManageChannels(ctx)) {
    return forbidden("You don't have permission to manage inbox channels.");
  }
  return null;
}

/** Return a 400 JSON response */
export function badRequest(message: string) {
  return NextResponse.json(
    { error: { code: "BAD_REQUEST", message } },
    { status: 400 }
  );
}

/** Return a 409 JSON response */
export function conflict(message: string) {
  return NextResponse.json(
    { error: { code: "CONFLICT", message } },
    { status: 409 }
  );
}

/** Return a success JSON response */
export function success<T>(data: T, status = 200) {
  return NextResponse.json({ data }, { status });
}
