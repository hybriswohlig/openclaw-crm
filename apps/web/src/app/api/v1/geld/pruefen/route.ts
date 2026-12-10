/** GET /api/v1/geld/pruefen → `{ data: LohnPruefung[] }` (Liste „Zu prüfen“). Liest nur. */
import { NextRequest } from "next/server";
import { getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { ladePruefliste } from "@/services/lohn";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  return success(await ladePruefliste(ctx.workspaceId));
}
