import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  imWs: vi.fn(),
  profit: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", () => ({ dealImWorkspace: m.imWs }));
vi.mock("@/services/financial", () => ({ getProfitSummary: m.profit }));

const { GET } = await import("./route");
const params = (recordId: string) => ({ params: Promise.resolve({ recordId }) });
const req = (id: string) => new NextRequest(`http://x/api/v1/deals/${id}/profit`);

describe("GET /api/v1/deals/[recordId]/profit", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.imWs.mockReset().mockImplementation(async (ws: string, id: string) => ws === "w1" && id === "d1");
    m.profit.mockReset().mockResolvedValue({ revenue: 1000, costs: { total: 400 }, profit: 600, margin: 60 });
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await GET(req("d1"), params("d1"))).status).toBe(401);
    expect(m.profit).not.toHaveBeenCalled();
  });

  it("eigener Auftrag: 200 mit Gewinn", async () => {
    const r = await GET(req("d1"), params("d1"));
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ revenue: 1000, costs: { total: 400 }, profit: 600, margin: 60 });
    expect(m.imWs).toHaveBeenCalledWith("w1", "d1");
    expect(m.profit).toHaveBeenCalledWith("d1");
  });

  it("Auftrag eines anderen Workspace: 404, nichts gelesen", async () => {
    const r = await GET(req("fremd"), params("fremd"));
    expect(r.status).toBe(404);
    expect((await r.json()).error.message).toBe("Deal nicht gefunden.");
    expect(m.profit).not.toHaveBeenCalled();
  });
});
