import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  laden: vi.fn(),
  ort: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/geld-bewegungen", () => ({ ladeBewegungen: m.laden }));
vi.mock("@/services/geldorte", () => ({
  geldortImWorkspace: m.ort,
  listeGeldorte: async () => [{ id: "g1", name: "Bankkonto FINOM" }],
  ladeFirmen: async () => [{ id: "k", name: "Kottke-Umzüge" }],
}));
vi.mock("@/services/kasse", () => ({ betriebsfirmaImWorkspace: async () => true }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: async () => true }));

const { GET } = await import("./route");
const aufruf = (q: string) => GET(new NextRequest(`http://x/api/v1/geld/bewegungen/export${q}`));

describe("GET /api/v1/geld/bewegungen/export", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.ort.mockReset().mockResolvedValue({ id: "g1" });
    m.laden.mockReset().mockResolvedValue([
      {
        id: "e1", art: "ausgabe", datum: "2026-12-01", betragCents: 4590, vonGeldortId: "g1", nachGeldortId: null, firmaId: "k",
        text: "Tanken", dealId: null, dealName: null, employeeId: null, employeeName: null, beleg: null, sammelId: null, umkehr: false,
      },
    ]);
  });

  it("CSV mit BOM, Semikolon und Dateiname, Filter wie die Liste", async () => {
    const r = await aufruf("?geldort=g1&von=2026-12-01&bis=2026-12-31");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="bewegungen-2026-12-01-bis-2026-12-31.csv"');
    const buf = new Uint8Array(await r.arrayBuffer());
    expect([...buf.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(buf);
    expect(text).toContain("01.12.2026;Ausgabe;Tanken;-45,90;Bankkonto FINOM;;Kottke-Umzüge;");
    expect(m.laden).toHaveBeenCalledWith("w1", expect.objectContaining({ geldortId: "g1", von: "2026-12-01", bis: "2026-12-31" }));
  });

  it("401 ohne Anmeldung, 404 bei fremdem Geldort, 400 bei falschem Zeitraum", async () => {
    m.ctx = null;
    expect((await aufruf("")).status).toBe(401);
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.ort.mockResolvedValueOnce(null);
    expect((await aufruf("?geldort=fremd")).status).toBe(404);
    expect((await aufruf("?von=2026-12-31&bis=2026-12-01")).status).toBe(400);
  });
});
