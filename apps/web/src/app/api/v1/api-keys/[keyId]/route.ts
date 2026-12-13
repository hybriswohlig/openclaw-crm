import { NextRequest, NextResponse } from "next/server";
import { getAuthContext, unauthorized, badRequest, success, notFound, requireAdmin, forbidden } from "@/lib/api-utils";
import { revokeApiKey, setzeApiKeyGeld } from "@/services/api-keys";
import { nurMenschVerwaltetSchluessel } from "../nur-mensch";

/** DELETE /api/v1/api-keys/:keyId: widerrufen (Admin, nur Mensch per Cookie, nicht über MCP) */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ keyId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const nurMensch = nurMenschVerwaltetSchluessel(ctx, req);
  if (nurMensch) return nurMensch;

  const adminCheck = requireAdmin(ctx);
  if (adminCheck) return adminCheck;

  const { keyId } = await params;

  const revoked = await revokeApiKey(keyId, ctx.workspaceId);
  if (!revoked) {
    return notFound("API key not found or already revoked");
  }

  return success({ id: keyId, revoked: true });
}

/**
 * PATCH /api/v1/api-keys/:keyId `{ geld: boolean }`: Haken „Lohn und Geld“
 * setzen oder entfernen (Sperre W2). Nur Menschen per Cookie-Sitzung (nicht über
 * ein MCP-Werkzeug) und nur Admins; kein API-Schlüssel ändert Scopes, auch nicht
 * seine eigenen. Der
 * Schlüsselwert und der Typ (voll oder nur lesen) bleiben.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ keyId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const nurMensch = nurMenschVerwaltetSchluessel(ctx, req);
  if (nurMensch) return nurMensch;
  if (ctx.workspaceRole !== "admin") return forbidden("Das darf nur ein Admin.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  const geld = body && typeof body === "object" ? (body as { geld?: unknown }).geld : undefined;
  if (typeof geld !== "boolean") {
    return badRequest("Bitte angeben, ob der Schlüssel „Lohn und Geld“ haben soll.");
  }

  const { keyId } = await params;
  const key = await setzeApiKeyGeld(keyId, ctx.workspaceId, geld);
  if (!key) return notFound("Diesen Schlüssel gibt es nicht oder er ist widerrufen.");
  return success(key);
}
