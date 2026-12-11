/**
 * GET   /api/v1/geld/einstellungen → `{ spritgeld: { firmaId, firmaName, cents }[] }`,
 *       je lebender Firma; ohne gespeicherten Wert der Standard (15 €), wie der Lohn.
 * PATCH /api/v1/geld/einstellungen `{ firmaId, spritgeldCents }` (0 bis 20000)
 *       → Upsert in `lohn_einstellungen`, Antwort wie GET.
 * Nur-Lese-Schlüssel: 403. Ändern nur mit Admin-Rolle (wie die Firmenwerte).
 */
import { NextRequest } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { betriebsfirmaImWorkspace } from "@/services/kasse";
import { ladeSpritgeld, spritgeldSetzen } from "@/services/lohn-einstellungen";
import { pruefeSpritgeldPatch } from "./eingabe";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  return success({ spritgeld: await ladeSpritgeld(ctx.workspaceId) });
}

export async function PATCH(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Einstellungen ändern.");
  // Rolle hier prüfen statt mit `requireAdmin`: dessen Text ist englisch.
  if (ctx.workspaceRole !== "admin") return forbidden("Das dürfen nur Admins.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeSpritgeldPatch(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const e = geprueft.wert;

  if (!(await betriebsfirmaImWorkspace(ctx.workspaceId, e.firmaId))) return badRequest("Die Firma gibt es nicht.");
  await spritgeldSetzen(ctx.workspaceId, e.firmaId, e.spritgeldCents);
  return success({ spritgeld: await ladeSpritgeld(ctx.workspaceId) });
}
