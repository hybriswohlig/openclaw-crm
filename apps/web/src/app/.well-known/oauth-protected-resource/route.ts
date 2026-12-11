/**
 * There is no OAuth authorization server. MCP clients authenticate with
 * `Authorization: Bearer oc_sk_…` on `/api/mcp`. A metadata document that
 * lists this host as `authorization_servers` makes Claude Duet try Dynamic
 * Client Registration and then follow the login redirect.
 *
 * 404 tells clients there is nothing to register. Header-authenticated
 * clients (Grok, Claude Code, Grok Bot) never call this URL.
 */
function notOAuth(): Response {
  return new Response(null, {
    status: 404,
    headers: { "cache-control": "no-store" },
  });
}

export function GET() {
  return notOAuth();
}

export function OPTIONS() {
  return notOAuth();
}
