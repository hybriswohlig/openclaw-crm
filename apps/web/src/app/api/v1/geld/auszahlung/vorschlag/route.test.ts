import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  firmaOk: true,
  personOk: true,
  offen: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/kasse", () => ({ betriebsfirmaImWorkspace: async () => m.firmaOk }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: async () => m.personOk }));
vi.mock("@/services/auszahlung", () => ({ AUSZAHLUNG_MAX_CENTS: 1_000_000_000, offeneForderungen: m.offen }));

const { GET } = await import("./route");
const req = (q: string) => new NextRequest(`http://x/api/v1/geld/auszahlung/vorschlag?${q}`);
const forderungen = [
  { id: "f1", datum: "2026-12-01", offenCents: 20000, text: "Lohn A", dealId: "d1", quelle: "lohn" },
  { id: "f2", datum: "2026-12-02", offenCents: 15000, text: "Lohn B", dealId: "d2", quelle: "lohn" },
];

describe("GET /api/v1/geld/auszahlung/vorschlag", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "read" };
    m.firmaOk = true;
    m.personOk = true;
    m.offen.mockReset().mockResolvedValue(forderungen);
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await GET(req("person=e1&firma=f1"))).status).toBe(401);
  });

  it("Forderungen und Verteilung (auch mit Nur-Lese-Schlüssel)", async () => {
    const r = await GET(req("person=e1&firma=k1&betrag=25000"));
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({
      forderungen,
      verteilung: { zuordnungen: [{ forderungId: "f1", betragCents: 20000 }, { forderungId: "f2", betragCents: 5000 }], vorschussCents: 0 },
    });
    expect(m.offen).toHaveBeenCalledWith("w1", "e1", "k1");
  });

  it("ohne Betrag keine Verteilung", async () => {
    expect((await (await GET(req("person=e1&firma=k1"))).json()).data.verteilung).toBeNull();
  });

  it("fremde Firma oder Person, ungültiger Betrag: 400", async () => {
    expect((await GET(req("person=e1&firma=k1&betrag=0"))).status).toBe(400);
    m.firmaOk = false;
    expect((await GET(req("person=e1&firma=k1"))).status).toBe(400);
    m.firmaOk = true;
    m.personOk = false;
    expect((await GET(req("person=e1&firma=k1"))).status).toBe(400);
    expect(m.offen).not.toHaveBeenCalled();
  });
});
