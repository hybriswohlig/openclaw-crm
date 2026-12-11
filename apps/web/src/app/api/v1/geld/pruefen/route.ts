/**
 * GET /api/v1/geld/pruefen → `{ data: LohnPruefung[] }` (Liste „Zu prüfen“). Liest nur.
 * GET ?dealId= → nur dieser Auftrag (Akte); 404, wenn er nicht zum Workspace gehört.
 */
import { NextRequest } from "next/server";
import { getAuthContext, notFound, success, unauthorized } from "@/lib/api-utils";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { ladePruefliste } from "@/services/lohn";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const dealId = req.nextUrl.searchParams.get("dealId")?.trim() || null;
  if (dealId === null) return success(await ladePruefliste(ctx.workspaceId));
  if (!(await dealImWorkspace(ctx.workspaceId, dealId))) return notFound("Auftrag nicht gefunden.");
  return success(await ladePruefliste(ctx.workspaceId, dealId));
}
