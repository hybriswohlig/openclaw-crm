import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  imWs: vi.fn(),
  liste: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", () => ({ dealImWorkspace: m.imWs }));
vi.mock("@/services/lohn", () => ({ ladePruefliste: m.liste }));

const { GET } = await import("./route");
const req = (query = "") => new NextRequest(`http://x/api/v1/geld/pruefen${query}`);

describe("GET /api/v1/geld/pruefen", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.imWs.mockReset().mockImplementation(async (ws: string, id: string) => ws === "w1" && id === "d1");
    m.liste.mockReset().mockResolvedValue([{ dealId: "d1", grund: "KEIN_SATZ" }]);
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await GET(req())).status).toBe(401);
  });

  it("ohne dealId: ganze Liste des Workspace wie bisher", async () => {
    const r = await GET(req());
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual([{ dealId: "d1", grund: "KEIN_SATZ" }]);
    expect(m.liste).toHaveBeenCalledWith("w1");
    expect(m.imWs).not.toHaveBeenCalled();
  });

  it("mit dealId: nur dieser Auftrag, fremder Auftrag 404", async () => {
    const r = await GET(req("?dealId=d1"));
    expect(r.status).toBe(200);
    expect(m.liste).toHaveBeenCalledWith("w1", "d1");

    m.liste.mockClear();
    const f = await GET(req("?dealId=fremd"));
    expect(f.status).toBe(404);
    expect((await f.json()).error.message).toBe("Auftrag nicht gefunden.");
    expect(m.liste).not.toHaveBeenCalled();
  });
});
