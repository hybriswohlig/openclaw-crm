import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  buchen: vi.fn(),
  stornieren: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/umbuchung", async () => {
  class UmbuchungAbgelehnt extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return { UmbuchungAbgelehnt, umbuchungBuchen: m.buchen, umbuchungStornieren: m.stornieren };
});

const { POST } = await import("./route");
const { UmbuchungAbgelehnt } = (await import("@/services/umbuchung")) as unknown as { UmbuchungAbgelehnt: new (c: string) => Error };
const req = (body: unknown) => new NextRequest("http://x/api/v1/geld/umbuchung", { method: "POST", body: JSON.stringify(body) });
const buchen = { aktion: "buchen", datum: "2026-12-10", betragCents: 5000, vonGeldortId: "g1", nachGeldortId: "g2", art: "einzahlung" };

describe("POST /api/v1/geld/umbuchung", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.buchen.mockReset().mockResolvedValue({ id: "u-1" });
    m.stornieren.mockReset().mockResolvedValue({ id: "s-1" });
  });

  it("ohne Anmeldung 401, Nur-Lese-Schlüssel 403", async () => {
    m.ctx = null;
    expect((await POST(req(buchen))).status).toBe(401);
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "read" };
    expect((await POST(req(buchen))).status).toBe(403);
    expect((await POST(req({ aktion: "stornieren", id: "x" }))).status).toBe(403);
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("voller API-Schlüssel (Agent über crm_api): 403 für buchen und stornieren", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "full" };
    for (const b of [buchen, { aktion: "stornieren", id: "x" }]) {
      const r = await POST(req(b));
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe("Umbuchungen bucht nur ein Mensch.");
    }
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie", ueberMcp: true };
    for (const b of [buchen, { aktion: "stornieren", id: "x" }]) {
      const r = await POST(req(b));
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe("Umbuchungen bucht nur ein Mensch.");
    }
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    expect((await POST(req(buchen))).status).toBe(201);
    expect(m.buchen).toHaveBeenCalledTimes(1);
  });

  it("buchen im Workspace, Notiz getrimmt, fehlender Ort ist null", async () => {
    const r = await POST(req({ ...buchen, vonGeldortId: undefined, notiz: "  Einlage  " }));
    expect(r.status).toBe(201);
    expect((await r.json()).data).toEqual({ id: "u-1" });
    expect(m.buchen).toHaveBeenCalledWith(
      "w1",
      { datum: "2026-12-10", betragCents: 5000, vonGeldortId: null, nachGeldortId: "g2", art: "einzahlung", notiz: "Einlage" },
      "u1"
    );
  });

  it("stornieren gibt die Gegenzeile", async () => {
    const r = await POST(req({ aktion: "stornieren", id: "u-1" }));
    expect(r.status).toBe(201);
    expect((await r.json()).data).toEqual({ id: "s-1" });
    expect(m.stornieren).toHaveBeenCalledWith("w1", "u-1", "u1");
  });

  it("Eingabefehler 400 ohne Dienstaufruf", async () => {
    for (const body of [
      { ...buchen, aktion: "loeschen" },
      { ...buchen, betragCents: 0 },
      { ...buchen, betragCents: 12.5 },
      { ...buchen, betragCents: "5000" },
      { ...buchen, datum: "2026-13-01" },
      { ...buchen, art: "storno" },
      { ...buchen, art: "quatsch" },
      { ...buchen, notiz: "x".repeat(501) },
      { ...buchen, nachGeldortId: 7 },
      { aktion: "stornieren" },
      [],
    ]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("Fehler des Dienstes als deutscher Text mit passendem Status", async () => {
    m.buchen.mockRejectedValueOnce(new UmbuchungAbgelehnt("ORT_INAKTIV"));
    const r = await POST(req(buchen));
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Dieser Geldort ist stillgelegt.");

    m.buchen.mockRejectedValueOnce(new UmbuchungAbgelehnt("AUSGLEICH_GLEICHE_FIRMA"));
    expect((await POST(req({ ...buchen, art: "firmenausgleich" }))).status).toBe(400);

    m.stornieren.mockRejectedValueOnce(new UmbuchungAbgelehnt("NICHT_GEFUNDEN"));
    expect((await POST(req({ aktion: "stornieren", id: "x" }))).status).toBe(404);
    m.stornieren.mockRejectedValueOnce(new UmbuchungAbgelehnt("SCHON_STORNIERT"));
    const s = await POST(req({ aktion: "stornieren", id: "x" }));
    expect(s.status).toBe(409);
    expect((await s.json()).error).toEqual({ code: "SCHON_STORNIERT", message: "Diese Umbuchung ist schon storniert." });

    m.buchen.mockRejectedValueOnce(new Error("kaputt"));
    await expect(POST(req(buchen))).rejects.toThrow("kaputt");
  });
});
