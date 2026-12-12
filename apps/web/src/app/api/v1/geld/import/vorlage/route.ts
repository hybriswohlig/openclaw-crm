/** GET → leere Vorlage für den Import der Geldbewegungen (CSV, Semikolon, UTF-8 mit BOM), Lohn P1b. */
import { NextRequest } from "next/server";
import { getAuthContext, unauthorized } from "@/lib/api-utils";
import { importVorlageCsv } from "@/lib/geld-import";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  return new Response(importVorlageCsv(), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="geld-import-vorlage.csv"',
      "Cache-Control": "no-store",
    },
  });
}
