/** GET /api/v1/geld/uebersicht → `{ data: GeldUebersicht }`. Liest nur. */
import { NextRequest } from "next/server";
import { getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { ladeGeldUebersicht } from "@/services/geld-bewegungen";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  return success(await ladeGeldUebersicht(ctx.workspaceId));
}
