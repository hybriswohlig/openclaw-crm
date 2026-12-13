/**
 * POST /api/v1/geld/umbuchung, nur für Menschen (jeder API-Schlüssel 403):
 *   `{ aktion: "buchen", datum, betragCents, vonGeldortId?, nachGeldortId?, art, notiz? }` → 201 `{ id }`
 *   `{ aktion: "stornieren", id }` → 201 `{ id }` (id der Gegenzeile)
 * Fehler mit deutschem Text: Eingabe und Prüfregeln 400, unbekannte Umbuchung
 * 404, schon storniert oder Storno eines Stornos 409.
 */
import { istMensch } from "@/lib/ist-mensch";
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, notFound, success, unauthorized } from "@/lib/api-utils";
import { UmbuchungAbgelehnt, umbuchungBuchen, umbuchungStornieren } from "@/services/umbuchung";
import { UMBUCHUNG_FEHLER_TEXT as FEHLER_TEXT, pruefeUmbuchungEingabe } from "./eingabe";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Umbuchung buchen.");
  // Wie die Zahlungsrouten (Plan 9, Entscheidung 9): Agenten lesen nur.
  if (!istMensch(ctx)) return forbidden("Umbuchungen bucht nur ein Mensch.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeUmbuchungEingabe(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const e = geprueft.wert;
  const userId = ctx.userId ?? null;

  try {
    if (e.aktion === "stornieren") return success(await umbuchungStornieren(ctx.workspaceId, e.id, userId), 201);
    const { aktion: _aktion, ...eingabe } = e;
    return success(await umbuchungBuchen(ctx.workspaceId, eingabe, userId), 201);
  } catch (err) {
    if (err instanceof UmbuchungAbgelehnt) {
      const text = FEHLER_TEXT[err.code];
      if (err.code === "NICHT_GEFUNDEN") return notFound(text);
      if (err.code === "SCHON_STORNIERT" || err.code === "IST_STORNO") {
        return NextResponse.json({ error: { code: err.code, message: text } }, { status: 409 });
      }
      return badRequest(text);
    }
    throw err;
  }
}
