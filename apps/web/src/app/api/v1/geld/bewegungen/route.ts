/**
 * GET /api/v1/geld/bewegungen?firma=&geldort=&art=&von=&bis=&person=
 * → `{ data: Bewegung[] }`. Liest nur. Unbekannte oder fremde Firma, Geldort
 * oder Person im Filter: 404 „Diesen Filter gibt es nicht.“
 */
import { NextRequest } from "next/server";
import { badRequest, getAuthContext, notFound, success, unauthorized } from "@/lib/api-utils";
import type { BewegungArt } from "@/lib/geldorte";
import { mitarbeiterImWorkspace } from "@/services/einsatz-personen";
import { ladeBewegungen } from "@/services/geld-bewegungen";
import { geldortImWorkspace } from "@/services/geldorte";
import { betriebsfirmaImWorkspace } from "@/services/kasse";

export const dynamic = "force-dynamic";

const ARTEN: readonly BewegungArt[] = ["einnahme", "ausgabe", "auszahlung", "umbuchung"];
const FILTER_UNBEKANNT = "Diesen Filter gibt es nicht.";

function istDatum(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const q = req.nextUrl.searchParams;
  const firma = q.get("firma") || undefined;
  const geldort = q.get("geldort") || undefined;
  const art = q.get("art") || undefined;
  const von = q.get("von") || undefined;
  const bis = q.get("bis") || undefined;
  const person = q.get("person") || undefined;

  if (art && !(ARTEN as readonly string[]).includes(art)) return badRequest("Die Art ist ungültig.");
  if (von && !istDatum(von)) return badRequest("„von“ muss JJJJ-MM-TT sein.");
  if (bis && !istDatum(bis)) return badRequest("„bis“ muss JJJJ-MM-TT sein.");
  if (von && bis && von > bis) return badRequest("„von“ liegt nach „bis“.");
  if (firma && !(await betriebsfirmaImWorkspace(ctx.workspaceId, firma))) return notFound(FILTER_UNBEKANNT);
  if (geldort && !(await geldortImWorkspace(ctx.workspaceId, geldort))) return notFound(FILTER_UNBEKANNT);
  if (person && !(await mitarbeiterImWorkspace(ctx.workspaceId, person))) return notFound(FILTER_UNBEKANNT);

  return success(
    await ladeBewegungen(ctx.workspaceId, {
      firmaId: firma,
      geldortId: geldort,
      art: art as BewegungArt | undefined,
      von,
      bis,
      employeeId: person,
    })
  );
}
