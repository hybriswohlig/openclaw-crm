import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, success } from "@/lib/api-utils";
import { getCompanyDetails } from "@/services/financial";
import { darfLohnJePersonSehen, firmenDetailsOhneLohnJePerson } from "@/lib/geld-felder";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ companyId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { companyId: rawId } = await params;
  // The "Nicht zugewiesen" bucket has no id — we encode it as "unassigned".
  const companyId = rawId === "unassigned" ? null : rawId;

  const { searchParams } = new URL(req.url);
  const month = searchParams.get("month") || null;

  const data = await getCompanyDetails(ctx.workspaceId, companyId, month);
  // Fixwelle W2: Lohn je Person, Kontozeilen und Privates nur mit „Lohn und Geld“.
  return success(darfLohnJePersonSehen(ctx) ? data : firmenDetailsOhneLohnJePerson(data));
}
