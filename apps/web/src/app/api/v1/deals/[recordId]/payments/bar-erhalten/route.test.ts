import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  imWs: true,
  barErhalten: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: async () => m.imWs,
}));
vi.mock("@/services/financial", () => ({ barErhalten: m.barErhalten }));

const { POST } = await import("./route");
const { GeldortBuchungFehler } = await import("@/lib/geldorte");
const params = { params: Promise.resolve({ recordId: "d1" }) };
const req = (body: unknown) =>
  new NextRequest("http://x/api/v1/deals/d1/payments/bar-erhalten", { method: "POST", body: JSON.stringify(body) });

describe("POST /api/v1/deals/[recordId]/payments/bar-erhalten", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.imWs = true;
    m.barErhalten.mockReset().mockResolvedValue(2);
  });

  it("markiert erhalten und liefert die Anzahl", async () => {
    const r = await POST(req({ paymentIds: ["p1", "p2"] }), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ anzahl: 2 });
    expect(m.barErhalten).toHaveBeenCalledWith("w1", "d1", ["p1", "p2"], "u1");
  });

  it("ohne Barkasse der Firma: 409 mit Hinweis auf die Einstellungen", async () => {
    m.barErhalten.mockRejectedValueOnce(new GeldortBuchungFehler("KEINE_BARKASSE"));
    const r = await POST(req({ paymentIds: ["p1"] }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error).toEqual({
      code: "KEINE_BARKASSE",
      message: "Für diese Firma gibt es noch keine Barkasse. Leg sie unter Einstellungen › Geld an.",
    });
  });

  it("API-Schlüssel 403, fremder Auftrag 404, leere Liste 400", async () => {
    m.ctx = { ...m.ctx, authMethod: "api_key", apiKeyAccess: "full" };
    expect((await POST(req({ paymentIds: ["p1"] }), params)).status).toBe(403);
    m.ctx = { ...m.ctx, authMethod: "cookie" };
    m.imWs = false;
    expect((await POST(req({ paymentIds: ["p1"] }), params)).status).toBe(404);
    m.imWs = true;
    expect((await POST(req({ paymentIds: [] }), params)).status).toBe(400);
    expect(m.barErhalten).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen wie ein API-Schlüssel (menschMitDeal)", async () => {
    m.ctx = { ...m.ctx, ueberMcp: true };
    const r = await POST(req({ paymentIds: ["p1"] }), params);
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Zahlungen ändert nur ein Mensch.");
    expect(m.barErhalten).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch (menschMitDeal)", async () => {
    const r = await POST(req({ paymentIds: ["p1"] }), params);
    expect(r.status).toBe(200);
    expect(m.barErhalten).toHaveBeenCalledTimes(1);
  });
});
