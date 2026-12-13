import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Gemeinsame Vorläufe, die nur Menschen durchlassen (`kvRoute` für den KV-Editor,
 * `einsatzVorlauf` für die Einsatz-Routen): eine Cookie-Sitzung über MCP gilt nicht
 * als Mensch, auch wenn der Kopf beim Aufrufer fehlt und nur `ueberMcp` gesetzt ist.
 */
const m = vi.hoisted(() => ({ ctx: null as null | Record<string, unknown> }));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: async () => true,
}));

const { kvRoute } = await import("./kv-editor-route");
const { einsatzVorlauf } = await import("./einsatz-route");

const SITZUNG = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", permissions: {}, authMethod: "cookie" };
const req = () => new NextRequest("http://x/api/v1/deals/d1/kv-editor", { method: "GET" });

beforeEach(() => {
  m.ctx = { ...SITZUNG };
});

describe("kvRoute: nur Mensch", () => {
  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen wie ein API-Schlüssel (403 NUR_MENSCH)", async () => {
    const f = vi.fn(async () => NextResponse.json({ ok: true }));
    m.ctx = { ...SITZUNG, authMethod: "api_key", apiKeyAccess: "full" };
    const schluessel = await kvRoute(req(), Promise.resolve({ recordId: "d1" }), f);
    m.ctx = { ...SITZUNG, ueberMcp: true };
    const mcp = await kvRoute(req(), Promise.resolve({ recordId: "d1" }), f);
    expect(mcp.status).toBe(403);
    expect(mcp.status).toBe(schluessel.status);
    expect((await mcp.json()).error).toEqual((await schluessel.json()).error);
    expect(f).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    const f = vi.fn(async () => NextResponse.json({ ok: true }));
    const r = await kvRoute(req(), Promise.resolve({ recordId: "d1" }), f);
    expect(r.status).toBe(200);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("einsatzVorlauf: nur Mensch", () => {
  it("Cookie-Sitzung über MCP (ueberMcp, ohne Kopf am Request) wird abgewiesen wie ein API-Schlüssel", async () => {
    m.ctx = { ...SITZUNG, authMethod: "api_key", apiKeyAccess: "full" };
    const schluessel = await einsatzVorlauf(req());
    m.ctx = { ...SITZUNG, ueberMcp: true };
    const mcp = await einsatzVorlauf(req());
    expect(mcp.antwort?.status).toBe(403);
    expect((await mcp.antwort!.json()).error).toEqual((await schluessel.antwort!.json()).error);
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    const v = await einsatzVorlauf(req());
    expect(v.antwort).toBeNull();
    expect(v.ctx?.userId).toBe("u1");
  });
});
