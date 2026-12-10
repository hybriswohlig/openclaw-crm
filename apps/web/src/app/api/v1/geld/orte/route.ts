/**
 * GET  /api/v1/geld/orte → alle Geldorte des Workspace (auch inaktive).
 * POST /api/v1/geld/orte → neuen Geldort anlegen (nie Art `person`, die entsteht
 * bei Bedarf). Nur-Lese-Schlüssel: 403. Anlegen nur mit Admin-Rolle (wie die
 * Einstellungen); lesen dürfen alle, die Bezahl- und Zahlungsdialoge brauchen die Liste.
 */
import { NextRequest } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { mitarbeiterImWorkspace } from "@/services/einsatz-personen";
import { geldortAnlegen, listeGeldorte } from "@/services/geldorte";
import { betriebsfirmaImWorkspace } from "@/services/kasse";
import { pruefeGeldortNeu } from "./eingabe";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  return success(await listeGeldorte(ctx.workspaceId));
}

export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Geldorte anlegen.");
  // Rolle hier prüfen statt mit `requireAdmin`: dessen Text ist englisch.
  if (ctx.workspaceRole !== "admin") return forbidden("Das dürfen nur Admins.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeGeldortNeu(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const e = geprueft.wert;

  if (!(await betriebsfirmaImWorkspace(ctx.workspaceId, e.firmaId))) return badRequest("Die Firma gibt es nicht.");
  if (e.liegtBeiEmployeeId && !(await mitarbeiterImWorkspace(ctx.workspaceId, e.liegtBeiEmployeeId))) {
    return badRequest("Die Person gibt es nicht.");
  }
  return success(await geldortAnlegen(ctx.workspaceId, e), 201);
}
