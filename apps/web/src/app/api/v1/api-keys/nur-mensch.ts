import type { NextRequest, NextResponse } from "next/server";
import { forbidden, type AuthContext } from "@/lib/api-utils";
import { MCP_WERKZEUG_HEADER } from "@/lib/dunkel-abschaltung";
import { istMensch } from "@/lib/ist-mensch";

/**
 * Fixwelle C1 und C2: Schlüssel anlegen, widerrufen und den Haken „Lohn und
 * Geld“ setzen nur Menschen (`istMensch`: Cookie-Sitzung, nicht über MCP). Kein
 * API-Schlüssel verwaltet Schlüssel, und auch eine Sitzung nicht über ein
 * MCP-Werkzeug. Der Kopf `x-crm-mcp-tool` wird hier zusätzlich direkt am Request
 * geprüft, falls ein Aufrufer den Kontext ohne `ueberMcp` baut.
 */
export function nurMenschVerwaltetSchluessel(ctx: AuthContext, req: NextRequest): NextResponse | null {
  if (!istMensch(ctx) || req.headers.has(MCP_WERKZEUG_HEADER)) {
    return forbidden("API-Schlüssel verwaltet nur ein Mensch in den Einstellungen.");
  }
  return null;
}
