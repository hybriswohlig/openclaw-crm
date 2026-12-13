import { NextRequest } from "next/server";
import { badRequest, success } from "@/lib/api-utils";
import { einsatzVorlauf } from "@/lib/einsatz-route";
import { createEmployeeAccount } from "@/services/employee-accounts";

const PORTAL_BASE =
  process.env.EMPLOYEE_PORTAL_URL || "https://kottke-mitarbeiter.mimren.com";

/**
 * Create a portal login for an employee. Any approved CRM user (not only app
 * admins), scoped to their workspace; only in a browser session, never per API key.
 */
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
  const { username } = await req.json();
  if (!username) return badRequest("Username erforderlich.");
  try {
    const { userId, username: uname, setupToken } = await createEmployeeAccount(
      ctx.workspaceId,
      employeeId,
      username
    );
    return success(
      {
        userId,
        username: uname,
        setupUrl: `${PORTAL_BASE}/passwort-setzen?token=${setupToken}`,
      },
      201
    );
  } catch (err) {
    return badRequest((err as Error).message);
  }
}
