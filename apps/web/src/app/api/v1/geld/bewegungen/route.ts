/**
 * GET /api/v1/geld/bewegungen?firma=&geldort=&art=&von=&bis=&person=
 * → `{ data: Bewegung[] }`. Liest nur. Unbekannte oder fremde Firma, Geldort
 * oder Person im Filter: 404 „Diesen Filter gibt es nicht.“
 */
import { NextRequest } from "next/server";
import { getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { ladeBewegungen } from "@/services/geld-bewegungen";
import { bewegungFilterAus } from "./filter";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const f = await bewegungFilterAus(ctx.workspaceId, req.nextUrl.searchParams);
  if (!f.ok) return f.antwort;
  return success(await ladeBewegungen(ctx.workspaceId, f.filter));
}
