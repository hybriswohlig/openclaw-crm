import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, success } from "@/lib/api-utils";
import { getFinancialOverview, getIncomeSeries } from "@/services/financial";
import { darfLohnJePersonSehen, uebersichtOhneLohnJePerson } from "@/lib/geld-felder";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { searchParams } = new URL(req.url);
  // e.g. ?month=2026-03  — omit for all-time overview
  const month = searchParams.get("month") || null;
  const seriesParam = searchParams.get("series");

  const voll = await getFinancialOverview(ctx.workspaceId, month);
  // Fixwelle W2: Personalkosten je Name und Privatbewegungen nur mit „Lohn und Geld“.
  const overview = darfLohnJePersonSehen(ctx) ? voll : uebersichtOhneLohnJePerson(voll);

  if (seriesParam) {
    const n = Math.max(1, Math.min(Number(seriesParam) || 6, 24));
    const series = await getIncomeSeries(ctx.workspaceId, n);
    return success({ ...overview, series });
  }

  return success(overview);
}
