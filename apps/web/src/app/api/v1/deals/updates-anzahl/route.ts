import { NextRequest } from "next/server";
import { getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { countNotesByDeal } from "@/services/notes";

/**
 * GET → `{ [dealId]: Anzahl }`: wie viele Updates je Deal, für die Sprechblase
 * auf Karte und Zeile der Leads. Deals ohne Update fehlen in der Antwort.
 */
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  return success(await countNotesByDeal(ctx.workspaceId));
}
