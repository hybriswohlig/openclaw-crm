import type { NextRequest, NextResponse } from "next/server";
import { forbidden, type AuthContext } from "@/lib/api-utils";
import { MCP_WERKZEUG_HEADER } from "@/lib/dunkel-abschaltung";

/**
 * Fixwelle C1 und C2: Schlüssel anlegen, widerrufen und den Haken „Lohn und
 * Geld“ setzen nur Menschen per Cookie-Sitzung. Kein API-Schlüssel verwaltet
 * Schlüssel, und auch eine Sitzung nicht über ein MCP-Werkzeug (Kopf
 * `x-crm-mcp-tool`, wie in `einsatz-route.ts`).
 */
export function nurMenschVerwaltetSchluessel(ctx: AuthContext, req: NextRequest): NextResponse | null {
  if (ctx.authMethod !== "cookie" || req.headers.get(MCP_WERKZEUG_HEADER)) {
    return forbidden("API-Schlüssel verwaltet nur ein Mensch in den Einstellungen.");
  }
  return null;
}
