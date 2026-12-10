import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  laden: vi.fn(),
  firma: vi.fn(),
  ort: vi.fn(),
  person: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/geld-bewegungen", () => ({ ladeBewegungen: m.laden }));
vi.mock("@/services/geldorte", () => ({ geldortImWorkspace: m.ort }));
vi.mock("@/services/kasse", () => ({ betriebsfirmaImWorkspace: m.firma }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: m.person }));

const { GET } = await import("./route");
const aufruf = (q: string) => GET(new NextRequest(`http://x/api/v1/geld/bewegungen${q}`));

describe("GET /api/v1/geld/bewegungen", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.laden.mockReset().mockResolvedValue([]);
    m.firma.mockReset().mockResolvedValue(true);
    m.ort.mockReset().mockResolvedValue({ id: "g1" });
    m.person.mockReset().mockResolvedValue(true);
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await aufruf("")).status).toBe(401);
  });

  it("reicht die Filter an den Dienst", async () => {
    const r = await aufruf("?firma=k&geldort=g1&art=ausgabe&von=2026-12-01&bis=2026-12-31&person=p1");
    expect(r.status).toBe(200);
    expect(m.laden).toHaveBeenCalledWith("w1", {
      firmaId: "k",
      geldortId: "g1",
      art: "ausgabe",
      von: "2026-12-01",
      bis: "2026-12-31",
      employeeId: "p1",
    });
    expect(m.person).toHaveBeenCalledWith("w1", "p1");
  });

  it.each([
    ["firma", "?firma=weg", () => m.firma.mockResolvedValue(false)],
    ["geldort", "?geldort=weg", () => m.ort.mockResolvedValue(null)],
    ["person", "?person=weg", () => m.person.mockResolvedValue(false)],
  ])("unbekannte %s: 404 mit deutschem Text", async (_name, q, setzen) => {
    setzen();
    const r = await aufruf(q);
    expect(r.status).toBe(404);
    expect((await r.json()).error.message).toBe("Diesen Filter gibt es nicht.");
    expect(m.laden).not.toHaveBeenCalled();
  });

  it("ungültige Art oder Datum: 400", async () => {
    expect((await aufruf("?art=quatsch")).status).toBe(400);
    expect((await aufruf("?von=2026-13-01")).status).toBe(400);
    expect((await aufruf("?von=2026-12-31&bis=2026-12-01")).status).toBe(400);
  });
});
