/**
 * POST /api/v1/geld/auszahlung, nur für Menschen (jeder API-Schlüssel 403):
 *   `{ art: "einzeln", employeeId, firmaId, betragCents, datum, geldortId, notiz?, zuordnungen? }`
 *     → `{ ledgerId, vorschussCents }` (ohne `zuordnungen` automatisch verteilt, `[]` = alles Vorschuss)
 *   `{ art: "sammel", empfaengerEmployeeId, firmaId, datum, geldortId, notiz?, teile: [{ employeeId, betragCents }] }`
 *     → `{ sammelId, ledgerIds }`
 *   `{ art: "stornieren", ledgerId, gruppe? }` → 200 `{ storniert }` (Gegenzeile je Auszahlung;
 *     `gruppe: true` storniert die ganze Sammelauszahlung)
 * Fehler mit deutschem Text: Eingabe 400, unbekannte Auszahlung 404, schon storniert
 * oder nicht stornierbar 409; einzeln und sammel 409, solange die Lohnabrechnung nicht
 * eingerichtet ist (kein Geldort außer Art person).
 */
import { NextRequest, NextResponse } from "next/server";
import { LohnNichtEingerichtet } from "@/lib/geldorte";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, notFound, success, unauthorized } from "@/lib/api-utils";
import {
  AuszahlungFehler,
  auszahlungBuchen,
  auszahlungStornieren,
  sammelAuszahlungBuchen,
  type AuszahlungFehlerCode,
} from "@/services/auszahlung";
import { mitarbeiterImWorkspace } from "@/services/einsatz-personen";
import { betriebsfirmaImWorkspace } from "@/services/kasse";
import { TEXT_BETRAG, TEXT_TEILE, pruefeAuszahlung } from "./eingabe";

export const dynamic = "force-dynamic";

const FEHLER_TEXT: Record<AuszahlungFehlerCode, string> = {
  UEBER_OFFEN: "Zuordnung ist höher als der offene Betrag.",
  SUMME_UEBER_BETRAG: "Die Zuordnungen sind zusammen höher als die Auszahlung.",
  FORDERUNG_UNBEKANNT: "Eine Zuordnung passt zu keiner offenen Forderung dieser Person und Firma. Lad den Vorschlag neu.",
  DOPPELT: "Eine Forderung ist doppelt zugeordnet.",
  BETRAG_UNGUELTIG: TEXT_BETRAG,
  GELDORT_UNBEKANNT: "Den Geldort gibt es nicht.",
  GELDORT_INAKTIV: "Dieser Geldort ist stillgelegt.",
  TEILE_UNGUELTIG: TEXT_TEILE,
  NICHT_GEFUNDEN: "Diese Auszahlung gibt es nicht.",
  SCHON_STORNIERT: "Diese Auszahlung ist schon storniert.",
  NICHT_STORNIERBAR: "Diese Buchung lässt sich hier nicht stornieren.",
};

function fehlerAntwort(code: AuszahlungFehlerCode): NextResponse {
  const text = FEHLER_TEXT[code];
  if (code === "NICHT_GEFUNDEN") return notFound(text);
  if (code === "SCHON_STORNIERT" || code === "NICHT_STORNIERBAR") {
    return NextResponse.json({ error: { code, message: text } }, { status: 409 });
  }
  return badRequest(text);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Auszahlung buchen.");
  // Wie die Zahlungsrouten (Plan 9, Entscheidung 9): ein Wiederholversuch würde doppelt buchen.
  if (ctx.authMethod === "api_key") return forbidden("Auszahlungen bucht nur ein Mensch.");
  const ws = ctx.workspaceId;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeAuszahlung(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const e = geprueft.wert;
  const userId = ctx.userId ?? null;

  if (e.art === "stornieren") {
    try {
      return success(await auszahlungStornieren(ws, e.ledgerId, userId, { gruppe: e.gruppe === true }));
    } catch (err) {
      if (err instanceof AuszahlungFehler) return fehlerAntwort(err.code);
      throw err;
    }
  }

  if (!(await betriebsfirmaImWorkspace(ws, e.firmaId))) return badRequest("Die Firma gibt es nicht.");
  const personen = e.art === "einzeln" ? [e.employeeId] : [e.empfaengerEmployeeId, ...e.teile.map((t) => t.employeeId)];
  for (const id of new Set(personen)) {
    if (!(await mitarbeiterImWorkspace(ws, id))) return badRequest("Die Person gibt es nicht.");
  }

  try {
    if (e.art === "einzeln") {
      const { art: _art, ...eingabe } = e;
      return success(await auszahlungBuchen(ws, eingabe, userId), 201);
    }
    const { art: _art, ...eingabe } = e;
    return success(await sammelAuszahlungBuchen(ws, eingabe, userId), 201);
  } catch (err) {
    if (err instanceof AuszahlungFehler) return fehlerAntwort(err.code);
    // Vor dem Start der Lohnabrechnung (kein echter Geldort) keine Auszahlung; Storno geht immer.
    if (err instanceof LohnNichtEingerichtet) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 409 });
    throw err;
  }
}
