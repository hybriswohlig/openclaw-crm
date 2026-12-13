import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ ctx: null as null | Record<string, unknown>, buchen: vi.fn(), storno: vi.fn() }));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/konto-buchung", async (orig) => ({ ...(await orig<typeof import("@/services/konto-buchung")>()), kontoBuchen: m.buchen }));
vi.mock("@/services/konto-storno", async (orig) => ({ ...(await orig<typeof import("@/services/konto-storno")>()), kontoBuchungStornieren: m.storno }));

const { POST } = await import("./route");
const { KontoBuchungFehler } = await import("@/services/konto-buchung");
const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
const req = (body: unknown) => new NextRequest("http://x/api/v1/geld/konto", { method: "POST", body: JSON.stringify(body) });
const lohn = { art: "lohn", employeeId: "p1", firmaId: "k", datum: "2026-12-10", arbeitMin: 450, notiz: "  Bürotag " };

describe("POST /api/v1/geld/konto", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.buchen.mockReset().mockResolvedValue({ ledgerId: "l1", betragCents: 15000, zugeordnetCents: 0 });
  });

  it("nur Menschen: 401 ohne Anmeldung, 403 für jeden API-Schlüssel", async () => {
    m.ctx = null;
    expect((await POST(req(lohn))).status).toBe(401);
    for (const access of ["read", "full"]) {
      m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: access };
      expect((await POST(req(lohn))).status).toBe(403);
    }
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie", ueberMcp: true };
    const r = await POST(req(lohn));
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Buchungen im Mitarbeiterkonto macht hier nur ein Mensch.");
    expect((await POST(req({ aktion: "stornieren", ledgerId: "l1" }))).status).toBe(403);
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.storno).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    expect((await POST(req(lohn))).status).toBe(201);
    expect(m.buchen).toHaveBeenCalledTimes(1);
  });

  it("bucht im Workspace mit getrimmter Notiz", async () => {
    const r = await POST(req(lohn));
    expect(r.status).toBe(201);
    expect(m.buchen).toHaveBeenCalledWith(
      "w1",
      { art: "lohn", employeeId: "p1", firmaId: "k", datum: "2026-12-10", betragCents: null, arbeitMin: 450, dealId: null, notiz: "Bürotag" },
      "u1",
    );
  });

  it("Formfehler 400 ohne Dienstaufruf, Fehler des Dienstes 400 und 409", async () => {
    for (const body of [[], { ...lohn, art: "geschenk" }, { ...lohn, employeeId: "" }, { ...lohn, firmaId: 3 }, { ...lohn, arbeitMin: "7" }, { ...lohn, notiz: "x".repeat(501) }]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    expect(m.buchen).not.toHaveBeenCalled();
    m.buchen.mockRejectedValueOnce(new KontoBuchungFehler("KEIN_SATZ"));
    const r = await POST(req(lohn));
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Für diese Person ist kein Stundensatz hinterlegt.");
    m.buchen.mockRejectedValueOnce(new LohnNichtEingerichtet());
    expect((await POST(req(lohn))).status).toBe(409);
  });
});

describe("POST /api/v1/geld/konto, stornieren", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.storno.mockReset().mockResolvedValue({ art: "sachbezug", gegenId: "g1" });
  });

  it("nur Menschen, Gegenbuchung im Workspace mit Grund", async () => {
    for (const access of ["read", "full"]) {
      m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: access };
      expect((await POST(req({ aktion: "stornieren", ledgerId: "l1" }))).status).toBe(403);
    }
    expect(m.storno).not.toHaveBeenCalled();
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    const r = await POST(req({ aktion: "stornieren", ledgerId: "l1", grund: "falsch getippt" }));
    expect(r.status).toBe(201);
    expect(m.storno).toHaveBeenCalledWith("w1", "l1", "u1", { grund: "falsch getippt" });
  });

  it("Fehler: ohne id 400, unbekannt 404, Zustand 409", async () => {
    const { KontoStornoFehler } = await import("@/services/konto-storno");
    expect((await POST(req({ aktion: "stornieren" }))).status).toBe(400);
    expect((await POST(req({ aktion: "loeschen", ledgerId: "l1" }))).status).toBe(400);
    m.storno.mockRejectedValueOnce(new KontoStornoFehler("NICHT_GEFUNDEN"));
    expect((await POST(req({ aktion: "stornieren", ledgerId: "x" }))).status).toBe(404);
    m.storno.mockRejectedValueOnce(new KontoStornoFehler("SCHON_STORNIERT"));
    const r = await POST(req({ aktion: "stornieren", ledgerId: "x" }));
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe("Diese Buchung ist schon storniert.");
  });

  it("Fehler der Ausgabe beim Storno einer Auslage: 409 mit deutschem Text, kein 500", async () => {
    const { AusgabeFehler } = await import("@/services/ausgabe");
    m.storno.mockReset().mockRejectedValueOnce(new AusgabeFehler("IST_STORNO"));
    const r = await POST(req({ aktion: "stornieren", ledgerId: "l1" }));
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: { code: "IST_STORNO", message: "Ein Storno lässt sich nicht stornieren." } });
  });
});
