/**
 * Zentrale Nur-Mensch-Prüfung für API-Routen.
 *
 * Ein Mensch ist nur eine Cookie-Sitzung, die nicht über ein MCP-Werkzeug kommt.
 * Der MCP-Client (remote und stdio) setzt bei jedem Aufruf den Kopf `x-crm-mcp-tool`;
 * `getAuthContext` merkt das als `ueberMcp: true`. Ein Bot, der sich über MCP mit
 * E-Mail und Passwort anmeldet, ist damit kein Mensch, ein API-Schlüssel nie.
 *
 * Eigenes Modul (nicht in `api-utils.ts`), damit Routentests, die `@/lib/api-utils`
 * komplett mocken, die echte Prüfung behalten.
 */
export function istMensch(ctx: { authMethod?: "cookie" | "api_key"; ueberMcp?: boolean }): boolean {
  return ctx.authMethod === "cookie" && ctx.ueberMcp !== true;
}
