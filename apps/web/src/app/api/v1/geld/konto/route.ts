/**
 * POST /api/v1/geld/konto, nur für Menschen (jeder API-Schlüssel 403):
 * Lohn ohne Auftrag, Sachbezug oder Erstattung im Mitarbeiterkonto (Lohn P1b).
 *   `{ art: "lohn" | "sachbezug" | "erstattung", employeeId, firmaId, datum, betragCents?, arbeitMin?, dealId?, notiz? }`
 *   → 201 `{ ledgerId, betragCents, zugeordnetCents }`
 * Fehler mit deutschem Text: Eingabe 400, nicht eingerichtet 409.
 */
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { LohnNichtEingerichtet } from "@/lib/geldorte";
import { KONTO_BUCHUNG_ARTEN, KontoBuchungFehler, kontoBuchen, type KontoBuchungArt } from "@/services/konto-buchung";

export const dynamic = "force-dynamic";

const istId = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;
const zahlOderNichts = (x: unknown): x is number | null | undefined => x === undefined || x === null || (typeof x === "number" && Number.isFinite(x));

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf nichts buchen.");
  if (ctx.authMethod === "api_key") return forbidden("Buchungen im Mitarbeiterkonto macht hier nur ein Mensch.");

  let b: Record<string, unknown>;
  try {
    const roh: unknown = await req.json();
    if (!roh || typeof roh !== "object" || Array.isArray(roh)) return badRequest("Ungültige Eingabe.");
    b = roh as Record<string, unknown>;
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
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
