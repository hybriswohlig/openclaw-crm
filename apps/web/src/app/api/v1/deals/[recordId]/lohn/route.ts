/**
 * Lohn eines Auftrags (P1a).
 *
 * GET  → `{ data: LohnZeile[] }` (aktive Lohn- und Spritgeldzeilen mit Stand).
 * GET ?mit=team → `{ data: { zeilen: LohnZeile[], team: LohnTeamPerson[], alt: LohnAltbuchung[] } }`
 *   (Akte, Abschnitt „Kosten“: dazu jede bestätigte Person, auch ohne Lohnzeile, mit „ist
 *   gefahren“, Storno und `altbuchung`; `alt` sind die alten Lohnzeilen ohne Herkunft).
 * POST nur für Menschen (jeder API-Schlüssel 403):
 *   `{ aktion: "buchen", bestaetigt? }` → `{ gebucht, uebersprungen, gebuchtFuer }`
 *   `{ aktion: "korrigieren", ledgerId, basis }` → `{ neuId }`
 *   `{ aktion: "stornieren", ledgerId }` → `{ storniert: true }`
 *   `{ aktion: "erneut", employeeId, bestaetigt? }` → `{ gebucht, spritgeld, grund? }` (nach Storno bewusst neu buchen;
 *     `grund` ALTBUCHUNG oder KEINE_FIRMA: nichts gebucht)
 *   `{ aktion: "geprueft", ledgerId }` → `{ geprueft: true }` (Markierung „zu prüfen“ weg)
 *   `{ aktion: "team", employeeId, istGefahren?, lohnartOverride?, pauschaleOverrideCents? }` → Teamfelder
 * 404, wenn Auftrag, Zeile oder Person nicht zu diesem Auftrag gehören; 409, wenn schon storniert
 * oder die Zeile während der Korrektur geändert wurde, und für „buchen“ und „erneut“, solange die
 * Lohnabrechnung nicht eingerichtet ist (kein Geldort außer Art person). „buchen“ und „erneut“
 * auf einem Altauftrag (Auftragsdatum vor dem Start) ohne `bestaetigt: true`: 409 `ALTAUFTRAG`.
 * GET ?mit=team liefert dazu `altauftrag`.
 */
import { NextRequest, NextResponse } from "next/server";
import { badRequest, conflict, forbidden, getAuthContext, isReadOnlyApiKey, notFound, success, unauthorized } from "@/lib/api-utils";
import { LohnNichtEingerichtet } from "@/lib/geldorte";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { LohnAltauftrag } from "@/lib/lohn";
import { teamLohnSetzen } from "@/services/einsatz";
import {
  LOHN_GEAENDERT_TEXT,
  LohnFehler,
  ladeLohnZeilen,
  lohnErneutBuchen,
  lohnFuerAuftragBuchen,
  lohnGeprueft,
  lohnKorrigieren,
  lohnStornieren,
  ladeAltbuchungen,
  istAltauftrag,
} from "@/services/lohn";
import { pruefeLohnAktion } from "./eingabe";
import { ladeLohnTeam } from "./team";

type Params = { params: Promise<{ recordId: string }> };

export const dynamic = "force-dynamic";

function fehlerAntwort(err: unknown): NextResponse {
  if (!(err instanceof LohnFehler)) throw err;
  switch (err.code) {
    case "NICHT_GEFUNDEN":
      return notFound("Lohnzeile nicht gefunden.");
    case "SCHON_STORNIERT":
      return conflict("Die Buchung wurde schon storniert.");
    case "NICHT_KORRIGIERBAR":
      return badRequest("Diese Zeile kannst du so nicht korrigieren. Spritgeld geht nur als Pauschale.");
    case "BETRAG_UNGUELTIG":
      return badRequest("Der neue Betrag muss über 0 liegen. Zum Streichen nimm Stornieren.");
    case "GEAENDERT":
      return conflict(LOHN_GEAENDERT_TEXT);
  }
}

/** Vor dem Start der Lohnabrechnung oder Altauftrag ohne Bestätigung: 409 mit Code; alles andere weiterwerfen. */
function nichtEingerichtet(err: unknown): NextResponse {
  if (err instanceof LohnNichtEingerichtet || err instanceof LohnAltauftrag) {
    return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: 409 });
  }
  throw err;
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const { recordId } = await params;
  if (!(await dealImWorkspace(ctx.workspaceId, recordId))) return notFound("Auftrag nicht gefunden.");
  if (req.nextUrl.searchParams.get("mit") === "team") {
    const [zeilen, team, alt, altauftrag] = await Promise.all([
      ladeLohnZeilen(ctx.workspaceId, recordId),
      ladeLohnTeam(ctx.workspaceId, recordId),
      ladeAltbuchungen(ctx.workspaceId, recordId),
      istAltauftrag(ctx.workspaceId, recordId),
    ]);
    return success({ zeilen, team, alt, altauftrag });
  }
  return success(await ladeLohnZeilen(ctx.workspaceId, recordId));
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keinen Lohn buchen oder ändern.");
  // Wie die Zahlungsrouten (Plan 9, Entscheidung 9): Agenten lesen nur. Dry run und Idempotenz kommen später.
  if (ctx.authMethod === "api_key") return forbidden("Lohn bucht nur ein Mensch.");
  const { recordId } = await params;
  const ws = ctx.workspaceId;
  if (!(await dealImWorkspace(ws, recordId))) return notFound("Auftrag nicht gefunden.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  const geprueft = pruefeLohnAktion(body);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const a = geprueft.wert;
  const userId = ctx.userId ?? null;

  switch (a.aktion) {
    case "buchen":
      try {
        return success(await lohnFuerAuftragBuchen(ws, recordId, userId, { bestaetigt: a.bestaetigt === true }));
      } catch (err) {
        return nichtEingerichtet(err);
      }
    case "korrigieren":
    case "stornieren": {
      // Nur aktive Zeilen genau dieses Auftrags.
      const zeilen = await ladeLohnZeilen(ws, recordId);
      if (!zeilen.some((z) => z.id === a.ledgerId)) return notFound("Lohnzeile nicht gefunden.");
      try {
        if (a.aktion === "korrigieren") return success(await lohnKorrigieren(ws, a.ledgerId, { basis: a.basis }, userId));
        await lohnStornieren(ws, a.ledgerId, userId);
        return success({ storniert: true });
      } catch (err) {
        return fehlerAntwort(err);
      }
    }
    case "erneut": {
      let r: Awaited<ReturnType<typeof lohnErneutBuchen>>;
      try {
        r = await lohnErneutBuchen(ws, recordId, a.employeeId, userId, { bestaetigt: a.bestaetigt === true });
      } catch (err) {
        return nichtEingerichtet(err);
      }
      if (r.grund === "NICHT_IM_TEAM") return notFound("Die Person ist nicht im Team dieses Auftrags.");
      return success(r);
    }
    case "geprueft": {
      // Nur aktive Zeilen genau dieses Auftrags; der Betrag bleibt, darum keine Gegenzeile.
      const zeilen = await ladeLohnZeilen(ws, recordId);
      if (!zeilen.some((z) => z.id === a.ledgerId)) return notFound("Lohnzeile nicht gefunden.");
      if (!(await lohnGeprueft(ws, a.ledgerId))) return notFound("Lohnzeile nicht gefunden.");
      return success({ geprueft: true });
    }
    case "team": {
      const { aktion: _a, employeeId, ...patch } = a;
      const row = await teamLohnSetzen(ws, recordId, employeeId, patch);
      if (!row) return notFound("Die Person ist nicht im Team dieses Auftrags.");
      return success(row);
    }
  }
}
