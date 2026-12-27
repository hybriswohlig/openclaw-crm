import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
}));
const registration = vi.hoisted(() => ({ calls: 0 }));

vi.mock("@/lib/api-utils", () => ({
  getAuthContext: auth.getAuthContext,
}));

vi.mock("@/lib/mcp/register-tools", async () => {
  const actual = await vi.importActual<typeof import("@/lib/mcp/register-tools")>(
    "@/lib/mcp/register-tools"
  );
  return {
    registerCrmTools: (
      ...args: Parameters<typeof actual.registerCrmTools>
    ) => {
      registration.calls += 1;
      return actual.registerCrmTools(...args);
    },
  };
});

import { GET, POST } from "./route";
import { MCP_SERVER_VERSION } from "@/lib/mcp/server-info";

const AUTH_CTX = {
  userId: "user-1",
  workspaceId: "ws-1",
  workspaceRole: "admin" as const,
  permissions: {},
  authMethod: "api_key" as const,
  apiKeyAccess: "full" as const,
};

function rpc(
  method: string,
  id: number,
  params?: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Request {
  return new Request("https://darioushkottke.online/api/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer oc_sk_test",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function rpcAnonymous(method: string, id: number, params?: Record<string, unknown>): Request {
  return rpc(method, id, params, { authorization: "" });
}

async function readRpc(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const dataLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("data:"));
  const raw = dataLine ? dataLine.slice(dataLine.indexOf(":") + 1).trim() : text;
  return JSON.parse(raw) as Record<string, unknown>;
}

beforeEach(() => {
  registration.calls = 0;
  auth.getAuthContext.mockResolvedValue(AUTH_CTX);
});

describe("MCP tools/list freshness", () => {
  it("advertises the same server version on HTTP and stdio", () => {
    const web = readFileSync(new URL("../../../lib/mcp/server-info.ts", import.meta.url), "utf8");
    const stdio = readFileSync(
      new URL("../../../../../mcp/src/server-info.ts", import.meta.url),
      "utf8"
    );
    expect(web).toContain(`export const MCP_SERVER_VERSION = "${MCP_SERVER_VERSION}"`);
    expect(stdio).toContain(`export const MCP_SERVER_VERSION = "${MCP_SERVER_VERSION}"`);
    expect(web).toContain('export const MCP_SERVER_VERSION = "0.4.0"');
    expect(stdio).toContain('export const MCP_SERVER_VERSION = "0.4.0"');
    expect(MCP_SERVER_VERSION).toBe("0.4.0");
  });

  it("registers tools on every POST and returns Kontaktart schemas", async () => {
    const init = await POST(
      rpc("initialize", 1, {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      })
    );
    expect(init.headers.get("cache-control")).toContain("no-store");
    expect(init.headers.get("x-mcp-server-version")).toBe(MCP_SERVER_VERSION);
    const initBody = await readRpc(init);
    expect(initBody).toMatchObject({
      result: { serverInfo: { name: "openclaw-crm", version: MCP_SERVER_VERSION } },
    });

    const listed = await POST(rpc("tools/list", 2));
    expect(listed.headers.get("cache-control")).toContain("no-store");
    const body = await readRpc(listed);
    const tools = (body.result as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { enum?: string[] }>; required?: string[] } }> }).tools;
    const update = tools.find((tool) => tool.name === "crm_update_conversation_status");
    const list = tools.find((tool) => tool.name === "crm_list_conversations");

    expect(update?.inputSchema.properties).toMatchObject({
      kontaktart: { enum: expect.arrayContaining(["bewerber", "lead_kunde"]) },
      lane: { enum: expect.arrayContaining(["kein_lead"]) },
    });
    expect(update?.inputSchema.required).toEqual(["conversationId"]);
    expect(list?.inputSchema.properties?.lane?.enum).toEqual(
      expect.arrayContaining(["kein_lead"])
    );
    expect(list?.inputSchema.properties?.kontaktart?.enum).toEqual(
      expect.arrayContaining(["bewerber"])
    );
    // A module-level createMcpHandler() would register once and reuse that server.
    expect(registration.calls).toBe(2);
  });

  it("tells a connected client to refetch tools/list", async () => {
    const req = new Request("https://darioushkottke.online/api/mcp", {
      method: "GET",
      headers: {
        authorization: "Bearer oc_sk_test",
        accept: "text/event-stream",
      },
    });
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-mcp-server-version")).toBe(MCP_SERVER_VERSION);
    const reader = res.body?.getReader();
    expect(reader).toBeTruthy();
    const { value } = await reader!.read();
    const text = new TextDecoder().decode(value);
    expect(text).toContain("notifications/tools/list_changed");
    await reader!.cancel();
  });

  it("does not store an unauthenticated tool call", async () => {
    auth.getAuthContext.mockResolvedValue(null);
    const res = await POST(
      rpcAnonymous("tools/call", 1, { name: "crm_search", arguments: { q: "x" } })
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-mcp-server-version")).toBe(MCP_SERVER_VERSION);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).not.toContain("resource_metadata");
    expect(registration.calls).toBe(0);
  });

  it("answers the connector check without a key", async () => {
    auth.getAuthContext.mockResolvedValue(null);
    const init = await POST(
      rpcAnonymous("initialize", 1, {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "claude", version: "0" },
      })
    );
    expect(init.status).toBe(200);
    expect(init.headers.get("www-authenticate")).toBeNull();
    expect(init.headers.get("x-mcp-server-version")).toBe(MCP_SERVER_VERSION);
    const initBody = await readRpc(init);
    expect(initBody).toMatchObject({
      result: { serverInfo: { name: "openclaw-crm", version: MCP_SERVER_VERSION } },
    });
    expect(JSON.stringify(initBody)).not.toContain("authorization_servers");

    const listed = await POST(rpcAnonymous("tools/list", 2));
    expect(listed.status).toBe(200);
    expect(listed.headers.get("www-authenticate")).toBeNull();
    const body = await readRpc(listed);
    const tools = (body.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.some((tool) => tool.name === "crm_search")).toBe(true);
  });

  it("rejects a mixed batch that calls a tool without a key", async () => {
    auth.getAuthContext.mockResolvedValue(null);
    const res = await POST(
      new Request("https://darioushkottke.online/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "crm_search", arguments: { q: "x" } },
          },
        ]),
      })
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").not.toContain("resource_metadata");
    expect(registration.calls).toBe(0);
  });

  it("does not answer an unauthenticated GET with 401", async () => {
    auth.getAuthContext.mockResolvedValue(null);
    const res = await GET(
      new Request("https://darioushkottke.online/api/mcp", { method: "GET" })
    );
    expect(res.status).not.toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(res.headers.get("x-mcp-server-version")).toBe(MCP_SERVER_VERSION);
  });
});

describe("Lohn und Geld nur mit Scope „geld“ am Schlüssel", () => {
  const GELD_LESEN = [
    "crm_geld_uebersicht",
    "crm_geld_bewegungen",
    "crm_mitarbeiter_konto",
    "crm_auftrag_kosten",
    // P4: Verrechnung zwischen den Firmen, fällige Abos.
    "crm_firmenverrechnung",
    "crm_abos_faellig",
  ];
  const GELD_BUCHEN = [
    "crm_zeiten_eintragen",
    "crm_lohn_buchen",
    "crm_auszahlung_buchen",
    "crm_konto_buchung_korrigieren",
    "crm_umbuchung_buchen",
    "crm_ausgabe_buchen",
    "crm_geldort_startbestand",
    // Integration P1b: Ausgabe stornieren, Lohn ohne Auftrag, Sachbezug, Erstattung.
    "crm_ausgabe_stornieren",
    "crm_konto_buchen",
    // P4: Abo aus einer Vorlage buchen.
    "crm_abo_buchen",
    "crm_kundenzahlung_buchen",
  ];
  async function werkzeuge(): Promise<string[]> {
    const body = await readRpc(await POST(rpc("tools/list", 1)));
    return (body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
  }
  async function aufruf(name: string): Promise<{ isError?: boolean; text: string }> {
    const body = await readRpc(await POST(rpc("tools/call", 2, { name, arguments: {} })));
    const result = body.result as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError, text: result.content[0].text };
  }

  it("voller Schlüssel ohne Scope: keine Geld-Werkzeuge in der Liste, Aufruf deutsch abgelehnt", async () => {
    const namen = await werkzeuge();
    expect(namen).toContain("crm_search");
    for (const n of [...GELD_LESEN, ...GELD_BUCHEN]) expect(namen).not.toContain(n);
    const r = await aufruf("crm_auszahlung_buchen");
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.text)).toMatchObject({ code: "KEIN_GELD_ZUGRIFF" });
    expect(r.text).toContain("Lohn und Geld");
  });

  it("Sitzung im Browser hat keinen Scope", async () => {
    auth.getAuthContext.mockResolvedValue({ ...AUTH_CTX, authMethod: "cookie", apiKeyAccess: undefined });
    const namen = await werkzeuge();
    for (const n of GELD_LESEN) expect(namen).not.toContain(n);
  });

  it("voller Schlüssel mit Scope: alle", async () => {
    auth.getAuthContext.mockResolvedValue({ ...AUTH_CTX, apiKeyGeld: true });
    const namen = await werkzeuge();
    for (const n of [...GELD_LESEN, ...GELD_BUCHEN]) expect(namen).toContain(n);
  });

  it("Nur-Lese-Schlüssel mit Scope: nur die lesenden, Buchen deutsch abgelehnt", async () => {
    auth.getAuthContext.mockResolvedValue({ ...AUTH_CTX, apiKeyAccess: "read", apiKeyGeld: true });
    const namen = await werkzeuge();
    for (const n of GELD_LESEN) expect(namen).toContain(n);
    for (const n of GELD_BUCHEN) expect(namen).not.toContain(n);
    const r = await aufruf("crm_umbuchung_buchen");
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.text)).toMatchObject({ code: "NUR_LESEN" });
  });

  it("Batch nur aus abgelehnten Geld-Aufrufen: je Aufruf die deutsche Ablehnung (Abschlussreview K6)", async () => {
    const res = await POST(
      new Request("https://darioushkottke.online/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer oc_sk_test" },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "crm_auszahlung_buchen", arguments: {} } },
          { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "crm_geld_uebersicht", arguments: {} } },
        ]),
      })
    );
    const body = (await res.json()) as Array<{ id: number; result: { isError: boolean; content: Array<{ text: string }> } }>;
    expect(body.map((b) => b.id)).toEqual([7, 8]);
    for (const b of body) {
      expect(b.result.isError).toBe(true);
      expect(JSON.parse(b.result.content[0].text)).toMatchObject({ code: "KEIN_GELD_ZUGRIFF" });
    }
  });
});
