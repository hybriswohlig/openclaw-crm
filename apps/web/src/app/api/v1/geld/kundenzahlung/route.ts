/**
 * POST /api/v1/geld/kundenzahlung: Kundenzahlung (Anzahlung oder Zahlung) an
 * einem Auftrag buchen. Für angemeldete Menschen und API-Schlüssel mit Scope
 * „geld“ und Schreibrecht; sonst 403. Die alte Route
 * `POST /api/v1/deals/[recordId]/payments` bleibt nur für Menschen.
 *
 * Eingabe `{ auftrag, betragCents, geldort, datum?, zahlungsart?, zahler?, referenz?, notiz?, steuer?, kundeBenachrichtigen?, trotzDublette?, dryRun? }`,
 * dieselbe Logik und Antwort wie das Werkzeug `crm_kundenzahlung_buchen`.
 * Ohne `dryRun: false` nur Vorschau (200), gebucht 201. Fehler
 * `{ error: { code, message, … } }`: Eingabe 400, Auftrag unbekannt oder
 * fremd 404, mögliche Dublette oder nicht eingerichtet 409.
 */
import { NextRequest, NextResponse } from "next/server";
import { KEIN_GELD_BUCHEN_TEXT } from "@/lib/api-key-scopes";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { istMensch } from "@/lib/ist-mensch";
import { geldWerkzeug } from "@/lib/mcp/geld-werkzeuge";
import { ToolAntwortFehler } from "@/lib/mcp/tool-antwort-fehler";

export const dynamic = "force-dynamic";

const STATUS: Record<string, number> = { AUFTRAG_UNBEKANNT: 404, DUBLETTE: 409, NICHT_EINGERICHTET: 409, UNERWARTET: 500 };

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Zahlung buchen.");
  // Eine Sitzung über MCP ist kein Mensch und trägt nie `apiKeyGeld`.
  if (!istMensch(ctx) && ctx.apiKeyGeld !== true) return forbidden(KEIN_GELD_BUCHEN_TEXT);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("Ungültige Eingabe.");

  try {
    const ergebnis = await geldWerkzeug(
      { workspaceId: ctx.workspaceId, userId: ctx.userId, workspaceRole: ctx.workspaceRole },
      "crm_kundenzahlung_buchen",
      body as Record<string, unknown>
    );
    return success(ergebnis, (ergebnis as { vorschau: boolean }).vorschau ? 200 : 201);
  } catch (err) {
    if (!(err instanceof ToolAntwortFehler)) throw err;
    const { error: _error, ...antwort } = err.antwort;
    return NextResponse.json({ error: antwort }, { status: STATUS[String(antwort.code)] ?? 400 });
  }
}
