/**
 * Abo-Vorlagen (P4, stand.md Punkt 11). Gebucht wird ein Abo über
 * `POST /api/v1/geld/ausgabe` mit `vorlageId` und `vorlageZeitraum`.
 *
 * GET → `{ data: { vorlagen, faellig } }`: alle Vorlagen (auch
 *   ausgeschaltete) und die im laufenden Zeitraum fälligen Abos.
 *
 * POST, nur für Menschen (jeder API-Schlüssel 403):
 *   `{ aktion: "anlegen", name, betragCents, kategorie, geldortId, firmaId, rhythmus, tag, monat?, notiz?, aktiv? }` → 201 (nur Admins)
 *   `{ aktion: "aendern", id, …Felder }` → 200 (nur Admins; auch ein- und ausschalten)
 *   `{ aktion: "ueberspringen", vorlageId, zeitraum? }` → 201 (Standard: laufender Zeitraum)
 *   `{ aktion: "zuruecknehmen", vorlageId, zeitraum }` → 200
 * Fehler mit deutschem Text: Eingabe 400, unbekannt 404, Zustand 409.
 */
import { istMensch } from "@/lib/ist-mensch";
import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, getAuthContext, isReadOnlyApiKey, success, unauthorized } from "@/lib/api-utils";
import {
  AboFehler,
  aboUeberspringen,
  aboUeberspringenZuruecknehmen,
  faelligeAbos,
  vorlageAendern,
  vorlageAnlegen,
  vorlagenLesen,
} from "@/services/abo-vorlagen";

export const dynamic = "force-dynamic";

const istId = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;
const ZEITRAUM = /^\d{4}(-\d{2})?$/;

export async function GET(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const [vorlagen, faellig] = await Promise.all([vorlagenLesen(ctx.workspaceId), faelligeAbos(ctx.workspaceId)]);
  return success({ vorlagen, faellig });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("Nur-Lese-Schlüssel darf keine Abos ändern.");
  // Wie Ausgabe und Umbuchung: Geld und seine Vorlagen ändert über diese Route nur ein Mensch.
  if (!istMensch(ctx)) return forbidden("Abos ändert hier nur ein Mensch.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Ungültiger JSON-Inhalt.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("Ungültige Eingabe.");
  const { aktion, ...rest } = body as Record<string, unknown>;
  const ws = ctx.workspaceId;
  const userId = ctx.userId ?? null;
  const nurAdmin = () => forbidden("Abos legen nur Admins an oder ändern sie.");

  try {
    switch (aktion) {
      case "anlegen":
        if (ctx.workspaceRole !== "admin") return nurAdmin();
        return success(await vorlageAnlegen(ws, rest, userId), 201);
      case "aendern": {
        if (ctx.workspaceRole !== "admin") return nurAdmin();
        const { id, ...patch } = rest;
        if (!istId(id)) return badRequest("Welches Abo soll geändert werden?");
        return success(await vorlageAendern(ws, id, patch));
      }
      case "ueberspringen": {
        if (!istId(rest.vorlageId)) return badRequest("Welches Abo soll übersprungen werden?");
        const zeitraum = rest.zeitraum === undefined || rest.zeitraum === null || rest.zeitraum === "" ? null : rest.zeitraum;
        if (zeitraum !== null && (typeof zeitraum !== "string" || !ZEITRAUM.test(zeitraum))) return badRequest("Der Zeitraum muss JJJJ-MM oder JJJJ sein.");
        return success(await aboUeberspringen(ws, rest.vorlageId, zeitraum, userId), 201);
      }
      case "zuruecknehmen":
        if (!istId(rest.vorlageId)) return badRequest("Welches Abo ist gemeint?");
        if (typeof rest.zeitraum !== "string" || !ZEITRAUM.test(rest.zeitraum)) return badRequest("Der Zeitraum muss JJJJ-MM oder JJJJ sein.");
        await aboUeberspringenZuruecknehmen(ws, rest.vorlageId, rest.zeitraum);
        return success({ ok: true });
      default:
        return badRequest("aktion muss anlegen, aendern, ueberspringen oder zuruecknehmen sein.");
    }
  } catch (err) {
    if (err instanceof AboFehler) return NextResponse.json({ error: { code: err.code, message: err.message } }, { status: err.status });
    throw err;
  }
}
