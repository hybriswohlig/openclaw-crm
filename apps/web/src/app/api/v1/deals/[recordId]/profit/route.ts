/** GET → `{ data: ProfitSummary }` (Erlös, Kosten, Marge; Kosten je Person nur mit „Lohn und Geld“). Nur Deals des eigenen Workspace, sonst 404. */
import { NextRequest } from "next/server";
import { getAuthContext, notFound, unauthorized, success } from "@/lib/api-utils";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { getProfitSummary } from "@/services/financial";
import { darfLohnJePersonSehen, gewinnOhneLohnJePerson } from "@/lib/geld-felder";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { recordId } = await params;
  if (!(await dealImWorkspace(ctx.workspaceId, recordId))) return notFound("Deal nicht gefunden.");
  const data = await getProfitSummary(recordId);
  // Fixwelle W2: Personalkosten je Person nur mit „Lohn und Geld“, die Summe bleibt.
  return success(darfLohnJePersonSehen(ctx) ? data : gewinnOhneLohnJePerson(data));
}
