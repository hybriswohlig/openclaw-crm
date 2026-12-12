/**
 * GET /api/v1/geld/bewegungen/export?firma=&geldort=&art=&von=&bis=&person=
 * → die gefilterten Bewegungen als CSV (Semikolon, UTF-8 mit BOM,
 * Dezimalkomma), Lohn P1b. Gleiche Filter und Prüfungen wie die Liste. Liest nur.
 */
import { NextRequest } from "next/server";
import { getAuthContext, unauthorized } from "@/lib/api-utils";
import { berlinDateString } from "@/lib/berlin-date";
import { bewegungenCsv } from "@/lib/geld-csv";
import { ladeBewegungen } from "@/services/geld-bewegungen";
import { ladeFirmen, listeGeldorte } from "@/services/geldorte";
import { bewegungFilterAus } from "../filter";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const f = await bewegungFilterAus(ctx.workspaceId, req.nextUrl.searchParams);
  if (!f.ok) return f.antwort;
  const [liste, orte, firmen] = await Promise.all([ladeBewegungen(ctx.workspaceId, f.filter), listeGeldorte(ctx.workspaceId), ladeFirmen(ctx.workspaceId)]);
  const csv = bewegungenCsv(
    liste,
    { orte: new Map(orte.map((o) => [o.id, o.name])), firmen: new Map(firmen.map((x) => [x.id, x.name])) },
    f.filter.geldortId ?? null,
  );
  const name = `bewegungen-${f.filter.von ?? "anfang"}-bis-${f.filter.bis ?? berlinDateString()}.csv`;
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  });
}
