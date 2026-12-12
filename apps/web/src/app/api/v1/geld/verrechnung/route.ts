/**
 * GET /api/v1/geld/verrechnung?von=&bis= → `{ data: FirmenverrechnungAnsicht }`
 * (P4, Entwurf 4.7). Liest nur: Stand zwischen den Firmen, Posten im Zeitraum
 * und Umbuchungen über Kreuz, die nicht zählen. Beide Daten optional
 * (JJJJ-MM-TT); der Stand zählt immer ab dem Start bis „bis“.
 */
import { NextRequest } from "next/server";
import { badRequest, getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { ladeFirmenverrechnung } from "@/services/firmenverrechnung";

export const dynamic = "force-dynamic";

function istTag(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const p = req.nextUrl.searchParams;
  const von = p.get("von") || null;
  const bis = p.get("bis") || null;
  if ((von && !istTag(von)) || (bis && !istTag(bis))) return badRequest("Das Datum muss JJJJ-MM-TT sein.");
  if (von && bis && von > bis) return badRequest("Der Zeitraum ist ungültig: „von“ liegt nach „bis“.");
  return success(await ladeFirmenverrechnung(ctx.workspaceId, { von, bis }));
}
