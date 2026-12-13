import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  rechnungBetragNachtragen: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: async () => true,
}));
vi.mock("@/services/rechnungen", () => ({ rechnungBetragNachtragen: m.rechnungBetragNachtragen }));

const { PUT } = await import("./route");
const params = { params: Promise.resolve({ recordId: "d1", invoiceId: "inv1" }) };
const req = () =>
  new NextRequest("http://x/api/v1/deals/d1/invoices/inv1/betrag", { method: "PUT", body: JSON.stringify({ bruttoCent: 12_000 }) });
const SITZUNG = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", permissions: {}, authMethod: "cookie" };
const TEXT = "Den Rechnungsbetrag trägt nur ein Mensch nach.";

describe("PUT /api/v1/deals/[recordId]/invoices/[invoiceId]/betrag: nur Mensch", () => {
  beforeEach(() => {
    m.ctx = { ...SITZUNG };
    m.rechnungBetragNachtragen.mockReset().mockResolvedValue({ id: "inv1", bruttoCent: 12_000 });
  });

  it("API-Schlüssel (voll und nur lesen) wird abgewiesen", async () => {
    for (const apiKeyAccess of ["full", "read"]) {
      m.ctx = { ...SITZUNG, authMethod: "api_key", apiKeyAccess };
      const r = await PUT(req(), params);
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe(TEXT);
    }
    expect(m.rechnungBetragNachtragen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen wie ein API-Schlüssel", async () => {
    m.ctx = { ...SITZUNG, ueberMcp: true };
    const r = await PUT(req(), params);
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe(TEXT);
    expect(m.rechnungBetragNachtragen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    const r = await PUT(req(), params);
    expect(r.status).toBe(200);
    expect(m.rechnungBetragNachtragen).toHaveBeenCalledWith("w1", "d1", "inv1", 12_000, "u1");
  });
});
