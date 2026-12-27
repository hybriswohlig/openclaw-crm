/**
 * POST /api/v1/geld/auszahlung:
 *   `{ art: "einzeln", employeeId, firmaId, betragCents, datum, geldortId, notiz?, zuordnungen? }`
 *     → `{ ledgerId, vorschussCents }` (ohne `zuordnungen` automatisch verteilt, `[]` = alles Vorschuss)
 *   `{ art: "sammel", empfaengerEmployeeId, firmaId, datum, geldortId, notiz?, teile: [{ employeeId, betragCents }] }`
 *     → `{ sammelId, ledgerIds }`
 *   `{ art: "stornieren", ledgerId, gruppe? }` → 200 `{ storniert }` (Gegenzeile je Auszahlung;
 *     `gruppe: true` storniert die ganze Sammelauszahlung)
 * einzeln und sammel: angemeldete Menschen und API-Schlüssel mit Scope „geld“
 * und Schreibrecht. stornieren bleibt nur für Menschen. Sonst 403.
 * Fehler mit deutschem Text: Eingabe 400, unbekannte Auszahlung 404, schon storniert
 * oder nicht stornierbar 409; einzeln und sammel 409, solange die Lohnabrechnung nicht
 * eingerichtet ist (kein Geldort außer Art person).
 */
import { istMensch } from "@/lib/ist-mensch";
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
import { AUSZAHLUNG_FEHLER_TEXT, pruefeAuszahlung } from "./eingabe";

export const dynamic = "force-dynamic";

function fehlerAntwort(code: AuszahlungFehlerCode): NextResponse {
  const text = AUSZAHLUNG_FEHLER_TEXT[code];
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
  // Eine Sitzung über MCP ist kein Mensch und trägt nie `apiKeyGeld`.
  // Storno bleibt darunter nur für Menschen.
  if (!istMensch(ctx) && ctx.apiKeyGeld !== true) return forbidden("Auszahlungen bucht nur ein Mensch.");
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
    if (!istMensch(ctx)) return forbidden("Auszahlungen bucht nur ein Mensch.");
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
