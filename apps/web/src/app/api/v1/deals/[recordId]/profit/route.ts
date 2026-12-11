/** GET → `{ data: ProfitSummary }` (Erlös, Kosten je Person, Marge). Nur Deals des eigenen Workspace, sonst 404. */
import { NextRequest } from "next/server";
import { getAuthContext, notFound, unauthorized, success } from "@/lib/api-utils";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { getProfitSummary } from "@/services/financial";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { recordId } = await params;
  if (!(await dealImWorkspace(ctx.workspaceId, recordId))) return notFound("Deal nicht gefunden.");
  const data = await getProfitSummary(recordId);
  return success(data);
}
