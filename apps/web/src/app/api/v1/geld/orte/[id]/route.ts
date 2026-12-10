/**
 * PATCH /api/v1/geld/orte/[id] → Name, „liegt bei“, Startbestand, Startdatum,
 * aktiv. Art und Firma bleiben. Nur-Lese-Schlüssel: 403, fremder Geldort: 404.
 * Ändern nur mit Admin-Rolle (wie die Einstellungen).
 */
import { NextRequest } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, notFound, success, unauthorized } from "@/lib/api-utils";
import { mitarbeiterImWorkspace } from "@/services/einsatz-personen";
import { geldortAendern } from "@/services/geldorte";
import { pruefeGeldortPatch } from "../eingabe";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Geldorte ändern.");
  // Rolle hier prüfen statt mit `requireAdmin`: dessen Text ist englisch.
  if (ctx.workspaceRole !== "admin") return forbidden("Das dürfen nur Admins.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeGeldortPatch(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const patch = geprueft.wert;

  if (patch.liegtBeiEmployeeId && !(await mitarbeiterImWorkspace(ctx.workspaceId, patch.liegtBeiEmployeeId))) {
    return badRequest("Die Person gibt es nicht.");
  }
  const { id } = await params;
  const ort = await geldortAendern(ctx.workspaceId, id, patch);
  if (!ort) return notFound("Diesen Geldort gibt es nicht.");
  return success(ort);
}
