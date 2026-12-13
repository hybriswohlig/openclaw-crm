/**
 * Ausgaben der neuen Oberfläche (Lohn P1b).
 *
 * GET `?id=<expenseId>` → eine Ausgabe mit Anteilen.
 * GET `?dealId=<recordId>` → Ausgaben eines Auftrags für die Akte (direkt und
 *   Anteile geteilter Ausgaben mit Gesamtbetrag).
 * GET `?von=JJJJ-MM-TT&bis=JJJJ-MM-TT` → Aufträge in dem Zeitraum (Vorschlag
 *   für „mehrere Aufträge“).
 *
 * POST, nur für Menschen (jeder API-Schlüssel 403):
 *   `{ aktion: "buchen", betragCents, kategorie, datum, geldortId?, firmaId?, dealId?, anteile?, beschreibung?, empfaenger?, beleg?, vorlageId?, vorlageZeitraum? }` → 201 `{ id, belegnummer, anteile }`
 *   (vorlageId und vorlageZeitraum: Abo aus den Vorlagen, P4; die Ausgabe merkt sich beides;
 *   gleiche Ausgabe ohne dieses Abo im Fenster ±7 Tage: 409 MOEGLICHE_DUBLETTE, buchen mit trotzDublette: true)
 *   `{ aktion: "stornieren", id, grund? }` → 201 `{ id, belegnummer }` (Gegenzeile)
 * Fehler mit deutschem Text: Eingabe 400, unbekannt 404, Zustand 409
 * (schon storniert, Storno eines Stornos, Auslage, gesperrt, nicht eingerichtet).
 */
import { istMensch } from "@/lib/ist-mensch";
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, notFound, success, unauthorized } from "@/lib/api-utils";
import { LohnNichtEingerichtet } from "@/lib/geldorte";
import { geldortFehlerAntwort } from "@/lib/geldort-feld";
import {
  AUSGABE_FEHLER_STATUS,
  AusgabeFehler,
  ausgabeBuchen,
  ausgabeLesen,
  ausgabeStornieren,
  ausgabenDesAuftrags,
  auftraegeImZeitraum,
} from "@/services/ausgabe";
import { pruefeAusgabeAktion } from "./eingabe";

export const dynamic = "force-dynamic";

const TAG = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const p = req.nextUrl.searchParams;
  const id = p.get("id");
  const dealId = p.get("dealId");
  const von = p.get("von");
  const bis = p.get("bis");
  if (id) {
    const a = await ausgabeLesen(ctx.workspaceId, id);
    return a ? success(a) : notFound("Diese Ausgabe gibt es nicht.");
  }
  if (dealId) return success(await ausgabenDesAuftrags(ctx.workspaceId, dealId));
  if (von && bis) {
    if (!TAG.test(von) || !TAG.test(bis) || von > bis) return badRequest("Der Zeitraum ist ungültig.");
    // Höchstens etwa zwei Monate, damit der Kalender nicht zu viel lädt.
    if (Date.parse(`${bis}T00:00:00Z`) - Date.parse(`${von}T00:00:00Z`) > 62 * 86_400_000) return badRequest("Der Zeitraum darf höchstens zwei Monate lang sein.");
    return success(await auftraegeImZeitraum(ctx.workspaceId, von, bis));
  }
  return badRequest("id, dealId oder von und bis fehlen.");
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Ausgabe buchen.");
  // Wie Umbuchung und Auszahlung: Geld bucht über diese Route nur ein Mensch.
  if (!istMensch(ctx)) return forbidden("Ausgaben bucht hier nur ein Mensch.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeAusgabeAktion(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const e = geprueft.wert;
  const userId = ctx.userId ?? null;

  try {
    if (e.aktion === "stornieren") return success(await ausgabeStornieren(ctx.workspaceId, e.id, userId, { grund: e.grund }), 201);
    const { aktion: _aktion, ...eingabe } = e;
    return success(await ausgabeBuchen(ctx.workspaceId, eingabe, userId), 201);
  } catch (err) {
    if (err instanceof AusgabeFehler) {
      const status = AUSGABE_FEHLER_STATUS(err.code);
      if (status === 404) return notFound(err.message);
      return NextResponse.json({ error: { code: err.code, message: err.message } }, { status });
    }
    if (err instanceof LohnNichtEingerichtet) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 409 });
    const antwort = geldortFehlerAntwort(err);
    if (antwort) return antwort as NextResponse;
    throw err;
  }
}
