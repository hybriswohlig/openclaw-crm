/**
 * POST /api/v1/geld/konto, nur für Menschen (jeder API-Schlüssel 403):
 * Lohn ohne Auftrag, Sachbezug oder Erstattung im Mitarbeiterkonto (Lohn P1b).
 *   `{ art: "lohn" | "sachbezug" | "erstattung", employeeId, firmaId, datum, betragCents?, arbeitMin?, dealId?, notiz? }`
 *   → 201 `{ ledgerId, betragCents, zugeordnetCents }`
 *   `{ aktion: "stornieren", ledgerId, grund? }` → 201 `{ art, gegenId }`: Sachbezug,
 *   Erstattung (Auslage mit Beleg samt ihrer Ausgabe, Lohn P2) oder Lohn ohne
 *   Auftrag als Gegenbuchung (Fixwelle 1)
 * Fehler mit deutschem Text: Eingabe 400, unbekannt 404, Zustand und nicht eingerichtet 409.
 */
import { istMensch } from "@/lib/ist-mensch";
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { LohnNichtEingerichtet } from "@/lib/geldorte";
import { AusgabeFehler } from "@/services/ausgabe";
import { KONTO_BUCHUNG_ARTEN, KontoBuchungFehler, kontoBuchen, type KontoBuchungArt } from "@/services/konto-buchung";
import { KontoStornoFehler, kontoBuchungStornieren } from "@/services/konto-storno";

export const dynamic = "force-dynamic";

const istId = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;
const zahlOderNichts = (x: unknown): x is number | null | undefined => x === undefined || x === null || (typeof x === "number" && Number.isFinite(x));

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf nichts buchen.");
  if (!istMensch(ctx)) return forbidden("Buchungen im Mitarbeiterkonto macht hier nur ein Mensch.");

  let b: Record<string, unknown>;
  try {
    const roh: unknown = await req.json();
    if (!roh || typeof roh !== "object" || Array.isArray(roh)) return badRequest("Ungültige Eingabe.");
    b = roh as Record<string, unknown>;
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  if (b.aktion === "stornieren") {
    if (!istId(b.ledgerId)) return badRequest("Welche Buchung soll storniert werden?");
    if (b.grund !== undefined && b.grund !== null && (typeof b.grund !== "string" || b.grund.trim().length > 500)) {
      return badRequest("Der Grund darf höchstens 500 Zeichen haben.");
    }
    try {
      const r = await kontoBuchungStornieren(ctx.workspaceId, b.ledgerId, ctx.userId ?? null, { grund: typeof b.grund === "string" ? b.grund : null });
      return success(r, 201);
    } catch (err) {
      if (err instanceof KontoStornoFehler) {
        return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: err.code === "NICHT_GEFUNDEN" ? 404 : 409 });
      }
      if (err instanceof LohnNichtEingerichtet) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 409 });
      // Auslage mit Beleg: Fehler beim Storno der Ausgabe (Zustand), nie ein 500.
      if (err instanceof AusgabeFehler) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 409 });
      throw err;
    }
  }
  if (b.aktion !== undefined && b.aktion !== "buchen") return badRequest("aktion muss buchen oder stornieren sein.");
  if (typeof b.art !== "string" || !(KONTO_BUCHUNG_ARTEN as readonly string[]).includes(b.art)) return badRequest("Diese Art von Buchung gibt es nicht.");
  if (!istId(b.employeeId)) return badRequest("Bitte eine Person wählen.");
  if (!istId(b.firmaId)) return badRequest("Bitte eine Firma wählen.");
  if (typeof b.datum !== "string") return badRequest("Das Datum muss JJJJ-MM-TT sein.");
  if (!zahlOderNichts(b.betragCents) || !zahlOderNichts(b.arbeitMin)) return badRequest("Betrag und Stunden müssen Zahlen sein.");
  if (b.dealId !== undefined && b.dealId !== null && b.dealId !== "" && !istId(b.dealId)) return badRequest("Der Auftrag ist ungültig.");
  if (b.notiz !== undefined && b.notiz !== null && (typeof b.notiz !== "string" || b.notiz.trim().length > 500)) {
    return badRequest("Die Notiz darf höchstens 500 Zeichen haben.");
  }

  try {
    const r = await kontoBuchen(
      ctx.workspaceId,
      {
        art: b.art as KontoBuchungArt,
        employeeId: b.employeeId,
        firmaId: b.firmaId,
        datum: b.datum,
        betragCents: (b.betragCents as number | null | undefined) ?? null,
        arbeitMin: (b.arbeitMin as number | null | undefined) ?? null,
        dealId: istId(b.dealId) ? b.dealId : null,
        notiz: typeof b.notiz === "string" ? b.notiz.trim() || null : null,
      },
      ctx.userId ?? null,
    );
    return success(r, 201);
  } catch (err) {
    if (err instanceof KontoBuchungFehler) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 400 });
    if (err instanceof LohnNichtEingerichtet) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 409 });
    throw err;
  }
}
