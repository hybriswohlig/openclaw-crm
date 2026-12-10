/**
 * POST /api/v1/geld/auszahlung (Nur-Lese-Schlüssel 403):
 *   `{ art: "einzeln", employeeId, firmaId, betragCents, datum, geldortId, notiz?, zuordnungen? }`
 *     → `{ ledgerId, vorschussCents }` (ohne `zuordnungen` automatisch verteilt, `[]` = alles Vorschuss)
 *   `{ art: "sammel", empfaengerEmployeeId, firmaId, datum, geldortId, notiz?, teile: [{ employeeId, betragCents }] }`
 *     → `{ sammelId, ledgerIds }`
 * Fehler als 400 mit deutschem Text.
 */
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { AuszahlungFehler, auszahlungBuchen, sammelAuszahlungBuchen, type AuszahlungFehlerCode } from "@/services/auszahlung";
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
};

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Auszahlung buchen.");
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

  if (!(await betriebsfirmaImWorkspace(ws, e.firmaId))) return badRequest("Die Firma gibt es nicht.");
  const personen = e.art === "einzeln" ? [e.employeeId] : [e.empfaengerEmployeeId, ...e.teile.map((t) => t.employeeId)];
  for (const id of new Set(personen)) {
    if (!(await mitarbeiterImWorkspace(ws, id))) return badRequest("Die Person gibt es nicht.");
  }

  const userId = ctx.userId ?? null;
  try {
    if (e.art === "einzeln") {
      const { art: _art, ...eingabe } = e;
      return success(await auszahlungBuchen(ws, eingabe, userId), 201);
    }
    const { art: _art, ...eingabe } = e;
    return success(await sammelAuszahlungBuchen(ws, eingabe, userId), 201);
  } catch (err) {
    if (err instanceof AuszahlungFehler) return badRequest(FEHLER_TEXT[err.code]);
    throw err;
  }
}
