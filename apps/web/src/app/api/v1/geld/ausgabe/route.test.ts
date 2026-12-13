import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  buchen: vi.fn(),
  stornieren: vi.fn(),
  lesen: vi.fn(),
  jeAuftrag: vi.fn(),
  zeitraum: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/ausgabe", async () => {
  class AusgabeFehler extends Error {
    constructor(readonly code: string) {
      super(`Text ${code}`);
    }
  }
  return {
    AusgabeFehler,
    AUSGABE_FEHLER_STATUS: (c: string) => (c === "NICHT_GEFUNDEN" ? 404 : c === "SCHON_STORNIERT" || c === "MOEGLICHE_DUBLETTE" ? 409 : 400),
    ausgabeBuchen: m.buchen,
    ausgabeStornieren: m.stornieren,
    ausgabeLesen: m.lesen,
    ausgabenDesAuftrags: m.jeAuftrag,
    auftraegeImZeitraum: m.zeitraum,
  };
});

const { GET, POST } = await import("./route");
const { AusgabeFehler } = (await import("@/services/ausgabe")) as unknown as { AusgabeFehler: new (c: string) => Error };
const { GeldortBuchungFehler, LohnNichtEingerichtet } = await import("@/lib/geldorte");
const req = (body: unknown) => new NextRequest("http://x/api/v1/geld/ausgabe", { method: "POST", body: JSON.stringify(body) });
const get = (q: string) => new NextRequest(`http://x/api/v1/geld/ausgabe?${q}`);
const buchen = {
  aktion: "buchen",
  betragCents: 89000,
  kategorie: "truck_rental",
  datum: "2026-11-26",
  geldortId: "g1",
  firmaId: "k",
  anteile: [
    { dealId: "d1", betragCents: 44500 },
    { dealId: "d2", betragCents: 44500 },
  ],
  beschreibung: "  Sixt Iveco  ",
};

describe("POST /api/v1/geld/ausgabe", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.buchen.mockReset().mockResolvedValue({ id: "e1", belegnummer: "K-A-2026-0064", anteile: [] });
    m.stornieren.mockReset().mockResolvedValue({ id: "s1", belegnummer: null });
  });

  it("ohne Anmeldung 401, jeder API-Schlüssel 403", async () => {
    m.ctx = null;
    expect((await POST(req(buchen))).status).toBe(401);
    for (const access of ["read", "full"]) {
      m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: access };
      expect((await POST(req(buchen))).status).toBe(403);
      expect((await POST(req({ aktion: "stornieren", id: "e1" }))).status).toBe(403);
    }
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie", ueberMcp: true };
    const r = await POST(req(buchen));
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Ausgaben bucht hier nur ein Mensch.");
    expect((await POST(req({ aktion: "stornieren", id: "e1" }))).status).toBe(403);
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    expect((await POST(req(buchen))).status).toBe(201);
    expect(m.buchen).toHaveBeenCalledTimes(1);
  });

  it("buchen gibt die Eingabe getrimmt an den Dienst", async () => {
    const r = await POST(req(buchen));
    expect(r.status).toBe(201);
    expect(m.buchen).toHaveBeenCalledWith(
      "w1",
      {
        betragCents: 89000,
        kategorie: "truck_rental",
        datum: "2026-11-26",
        geldortId: "g1",
        firmaId: "k",
        dealId: null,
        anteile: buchen.anteile,
        beschreibung: "Sixt Iveco",
        empfaenger: null,
        beleg: null,
      },
      "u1",
    );
  });

  it("Steuer geht an den Dienst, unbekannte Steuer ist ein Formfehler (K8)", async () => {
    expect((await POST(req({ ...buchen, steuer: "nicht" }))).status).toBe(201);
    expect(m.buchen.mock.calls[0][1]).toMatchObject({ steuer: "nicht" });
    expect((await POST(req({ ...buchen, steuer: "halb" }))).status).toBe(400);
  });

  it("Abo (P4): vorlageId und vorlageZeitraum gehen zusammen als vorlage an den Dienst, eins allein ist ein Formfehler", async () => {
    expect((await POST(req({ ...buchen, anteile: null, vorlageId: "v1", vorlageZeitraum: "2026-12" }))).status).toBe(201);
    expect(m.buchen.mock.calls[0][1]).toMatchObject({ vorlage: { id: "v1", zeitraum: "2026-12" } });
    for (const halb of [{ vorlageId: "v1" }, { vorlageZeitraum: "2026-12" }, { vorlageId: "v1", vorlageZeitraum: "Dezember" }]) {
      const r = await POST(req({ ...buchen, ...halb }));
      expect(r.status).toBe(400);
      expect((await r.json()).error.message).toMatch(/Abo/);
    }
    expect(m.buchen).toHaveBeenCalledTimes(1);
  });

  it("Abo (K5): trotzDublette geht nur als true an den Dienst, MOEGLICHE_DUBLETTE kommt mit 409 und Text zurück", async () => {
    expect((await POST(req({ ...buchen, anteile: null, vorlageId: "v1", vorlageZeitraum: "2026-12", trotzDublette: true }))).status).toBe(201);
    expect(m.buchen.mock.calls[0][1]).toMatchObject({ trotzDublette: true });
    expect((await POST(req({ ...buchen, trotzDublette: "ja" }))).status).toBe(400);
    m.buchen.mockRejectedValueOnce(Object.assign(new AusgabeFehler("MOEGLICHE_DUBLETTE"), { message: "Am 03.01.2027 gibt es schon eine Ausgabe." }));
    const r = await POST(req({ ...buchen, anteile: null, vorlageId: "v1", vorlageZeitraum: "2026-12" }));
    expect(r.status).toBe(409);
    expect((await r.json()).error).toEqual({ code: "MOEGLICHE_DUBLETTE", message: "Am 03.01.2027 gibt es schon eine Ausgabe." });
  });

  it("stornieren mit Grund", async () => {
    const r = await POST(req({ aktion: "stornieren", id: "e1", grund: " doppelt " }));
    expect(r.status).toBe(201);
    expect(m.stornieren).toHaveBeenCalledWith("w1", "e1", "u1", { grund: "doppelt" });
  });

  it("Formfehler 400 ohne Dienstaufruf", async () => {
    for (const body of [
      [],
      { ...buchen, aktion: "loeschen" },
      { ...buchen, betragCents: 0 },
      { ...buchen, betragCents: 12.5 },
      { ...buchen, kategorie: 3 },
      { ...buchen, anteile: "d1" },
      { ...buchen, anteile: [{ dealId: "d1" }] },
      { ...buchen, beleg: "kein-data-url" },
      { ...buchen, beschreibung: "x".repeat(501) },
      { aktion: "stornieren" },
    ]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("Fehler des Dienstes mit Status", async () => {
    m.buchen.mockRejectedValueOnce(new AusgabeFehler("SUMME"));
    expect((await POST(req(buchen))).status).toBe(400);
    m.stornieren.mockRejectedValueOnce(new AusgabeFehler("NICHT_GEFUNDEN"));
    expect((await POST(req({ aktion: "stornieren", id: "x" }))).status).toBe(404);
    m.stornieren.mockRejectedValueOnce(new AusgabeFehler("SCHON_STORNIERT"));
    const s = await POST(req({ aktion: "stornieren", id: "x" }));
    expect(s.status).toBe(409);
    expect((await s.json()).error.code).toBe("SCHON_STORNIERT");
    m.buchen.mockRejectedValueOnce(new LohnNichtEingerichtet());
    expect((await POST(req(buchen))).status).toBe(409);
    m.buchen.mockRejectedValueOnce(new GeldortBuchungFehler("INAKTIV"));
    expect((await POST(req(buchen))).status).toBe(400);
    m.buchen.mockRejectedValueOnce(new Error("kaputt"));
    await expect(POST(req(buchen))).rejects.toThrow("kaputt");
  });
});

describe("GET /api/v1/geld/ausgabe", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.lesen.mockReset().mockResolvedValue(null);
    m.jeAuftrag.mockReset().mockResolvedValue([]);
    m.zeitraum.mockReset().mockResolvedValue([]);
  });

  it("liest je id, je Auftrag oder Zeitraum im Workspace", async () => {
    expect((await GET(get("id=e1"))).status).toBe(404);
    expect(m.lesen).toHaveBeenCalledWith("w1", "e1");
    expect((await GET(get("dealId=d1"))).status).toBe(200);
    expect(m.jeAuftrag).toHaveBeenCalledWith("w1", "d1");
    expect((await GET(get("von=2026-11-26&bis=2026-12-03"))).status).toBe(200);
    expect(m.zeitraum).toHaveBeenCalledWith("w1", "2026-11-26", "2026-12-03");
  });

  it("ungültiger Zeitraum 400, ohne Anmeldung 401", async () => {
    expect((await GET(get("von=2026-12-03&bis=2026-11-26"))).status).toBe(400);
    expect((await GET(get("von=2026-01-01&bis=2026-06-01"))).status).toBe(400);
    expect((await GET(get(""))).status).toBe(400);
    m.ctx = null;
    expect((await GET(get("id=e1"))).status).toBe(401);
  });
});
