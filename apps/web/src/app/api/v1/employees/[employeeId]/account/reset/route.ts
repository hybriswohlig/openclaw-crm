import { NextRequest } from "next/server";
import { badRequest, success } from "@/lib/api-utils";
import { einsatzVorlauf } from "@/lib/einsatz-route";
import { resetEmployeePassword } from "@/services/employee-accounts";

const PORTAL_BASE =
  process.env.EMPLOYEE_PORTAL_URL || "https://kottke-mitarbeiter.mimren.com";

/** Re-issue a one-time setup link (password reset) for an employee account. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ employeeId: string }> }
) {
  // Fixwelle K1: nur Menschen per Cookie-Sitzung, nie per API-Schlüssel oder MCP-Werkzeug
  // (wie crew-link). Der Link übernimmt sonst das Portal-Konto einer Person.
  const v = await einsatzVorlauf(req);
  if (v.antwort) return v.antwort;
  const ctx = v.ctx;
  const { employeeId } = await params;
  try {
    const { setupToken } = await resetEmployeePassword(ctx.workspaceId, employeeId);
    return success({ setupUrl: `${PORTAL_BASE}/passwort-setzen?token=${setupToken}` });
  } catch (err) {
    return badRequest((err as Error).message);
  }
}
