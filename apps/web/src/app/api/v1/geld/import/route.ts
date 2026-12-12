/**
 * POST /api/v1/geld/import, nur für Menschen (jeder API-Schlüssel 403), Lohn P1b:
 *   `{ aktion: "pruefen", csv }` → 200 Vorschau mit Fehlern je Zeile und Prüfcode (liest nur)
 *   `{ aktion: "buchen", csv, pruefcode }` → 201 `{ gebucht, uebersprungen }`, alles oder nichts
 * Fehler mit deutschem Text: Eingabe 400, Datei geändert, Fehler in der Datei,
 * nichts neu oder nicht eingerichtet 409, Regeln der Dienste 400 oder 409.
 */
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import { GeldortBuchungFehler, LohnNichtEingerichtet } from "@/lib/geldorte";
import { AusgabeFehler } from "@/services/ausgabe";
import { AuszahlungFehler } from "@/services/auszahlung";
import { ImportFehler, importBuchen, importPruefen } from "@/services/geld-import";
import { UmbuchungAbgelehnt } from "@/services/umbuchung";

export const dynamic = "force-dynamic";

/** Höchstens etwa 1 MB Text. */
const CSV_MAX = 1024 * 1024;

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf nichts importieren.");
  if (ctx.authMethod === "api_key") return forbidden("Importieren darf hier nur ein Mensch.");

  let b: Record<string, unknown>;
  try {
    const roh: unknown = await req.json();
    if (!roh || typeof roh !== "object" || Array.isArray(roh)) return badRequest("Ungültige Eingabe.");
    b = roh as Record<string, unknown>;
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  if (typeof b.csv !== "string" || b.csv.trim() === "") return badRequest("Die Datei ist leer.");
  if (b.csv.length > CSV_MAX) return badRequest("Die Datei ist zu groß (höchstens 1 MB).");

  if (b.aktion === "pruefen") return success(await importPruefen(ctx.workspaceId, b.csv));
  if (b.aktion !== "buchen") return badRequest("aktion muss pruefen oder buchen sein.");
  if (typeof b.pruefcode !== "string" || b.pruefcode.length > 64) return badRequest("Der Prüfcode fehlt. Bitte zuerst prüfen.");

  try {
    const r = await importBuchen(ctx.workspaceId, b.csv, b.pruefcode, ctx.userId ?? null);
    return success({ gebucht: r.gebucht, uebersprungen: r.uebersprungen }, 201);
  } catch (err) {
    const antwort = (code: string, message: string, status: number) => NextResponse.json({ error: { code, message } }, { status });
    if (err instanceof ImportFehler) return antwort(err.code, err.message, 409);
    if (err instanceof LohnNichtEingerichtet) return antwort(err.code, err.message, 409);
    if (err instanceof GeldortBuchungFehler) return antwort(err.code, `Nichts gebucht. ${err.message}`, err.status);
    if (err instanceof AusgabeFehler || err instanceof AuszahlungFehler || err instanceof UmbuchungAbgelehnt) {
      return antwort(String(err.code), `Nichts gebucht. Eine Zeile wurde abgelehnt (${err.code}). Bitte noch einmal prüfen.`, 409);
    }
    throw err;
  }
}
