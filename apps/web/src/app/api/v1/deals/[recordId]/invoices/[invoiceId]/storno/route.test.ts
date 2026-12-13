import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  rechnungStornieren: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: async () => true,
}));
vi.mock("@/services/rechnungen", () => ({ rechnungStornieren: m.rechnungStornieren }));

const { POST } = await import("./route");
const params = { params: Promise.resolve({ recordId: "d1", invoiceId: "inv1" }) };
const req = () =>
  new NextRequest("http://x/api/v1/deals/d1/invoices/inv1/storno", { method: "POST", body: JSON.stringify({ grund: "Doppelt erstellt" }) });
const SITZUNG = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", permissions: {}, authMethod: "cookie" };

describe("POST /api/v1/deals/[recordId]/invoices/[invoiceId]/storno: nur Mensch", () => {
  beforeEach(() => {
    m.ctx = { ...SITZUNG };
    m.rechnungStornieren.mockReset().mockResolvedValue({ id: "inv1", status: "storniert", nummer: "R-1" });
  });

  it("API-Schlüssel wird abgewiesen", async () => {
    m.ctx = { ...SITZUNG, authMethod: "api_key", apiKeyAccess: "full" };
    const r = await POST(req(), params);
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Stornieren darf nur ein Mensch.");
    expect(m.rechnungStornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen wie ein API-Schlüssel", async () => {
    m.ctx = { ...SITZUNG, ueberMcp: true };
    const r = await POST(req(), params);
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Stornieren darf nur ein Mensch.");
    expect(m.rechnungStornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    const r = await POST(req(), params);
    expect(r.status).toBe(200);
    expect(m.rechnungStornieren).toHaveBeenCalledWith("w1", "d1", "inv1", "Doppelt erstellt", "u1");
  });
});
