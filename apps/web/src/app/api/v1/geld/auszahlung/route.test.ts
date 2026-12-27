import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  firmaOk: true,
  personOk: vi.fn(),
  einzeln: vi.fn(),
  sammel: vi.fn(),
  storno: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/kasse", () => ({ betriebsfirmaImWorkspace: async () => m.firmaOk }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: m.personOk }));
vi.mock("@/services/auszahlung", async () => {
  class AuszahlungFehler extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return {
    AuszahlungFehler,
    AUSZAHLUNG_MAX_CENTS: 1_000_000_000,
    auszahlungBuchen: m.einzeln,
    sammelAuszahlungBuchen: m.sammel,
    auszahlungStornieren: m.storno,
  };
});

const { POST } = await import("./route");
const { AuszahlungFehler } = (await import("@/services/auszahlung")) as unknown as { AuszahlungFehler: new (c: string) => Error };
const req = (body: unknown) => new NextRequest("http://x/api/v1/geld/auszahlung", { method: "POST", body: JSON.stringify(body) });
const kopf = { firmaId: "f1", datum: "2026-12-05", geldortId: "g1" };
const einzeln = { art: "einzeln", employeeId: "e1", betragCents: 40000, ...kopf };
const sammel = { art: "sammel", empfaengerEmployeeId: "e1", ...kopf, teile: [{ employeeId: "e1", betragCents: 20000 }, { employeeId: "e2", betragCents: 15000 }] };

describe("POST /api/v1/geld/auszahlung", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.firmaOk = true;
    m.personOk.mockReset().mockResolvedValue(true);
    m.einzeln.mockReset().mockResolvedValue({ ledgerId: "l1", vorschussCents: 0 });
    m.sammel.mockReset().mockResolvedValue({ sammelId: "s1", ledgerIds: ["l1", "l2"] });
    m.storno.mockReset().mockResolvedValue({ storniert: 1 });
  });

  it("ohne Anmeldung 401, Nur-Lese-Schlüssel 403", async () => {
    m.ctx = null;
    expect((await POST(req(einzeln))).status).toBe(401);
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "read" };
    expect((await POST(req(einzeln))).status).toBe(403);
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "read", apiKeyGeld: true };
    for (const b of [einzeln, sammel, { art: "stornieren", ledgerId: "l1" }]) {
      expect((await POST(req(b))).status, JSON.stringify(b)).toBe(403);
    }
    expect(m.einzeln).not.toHaveBeenCalled();
    expect(m.sammel).not.toHaveBeenCalled();
    expect(m.storno).not.toHaveBeenCalled();
  });

  it("voller API-Schlüssel ohne Scope „geld“: 403 für jede Art, nichts gebucht", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "full" };
    for (const b of [einzeln, sammel, { art: "stornieren", ledgerId: "l1" }]) {
      const r = await POST(req(b));
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe("Auszahlungen bucht nur ein Mensch.");
    }
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: false };
    for (const b of [einzeln, sammel, { art: "stornieren", ledgerId: "l1" }]) {
      expect((await POST(req(b))).status, JSON.stringify(b)).toBe(403);
    }
    expect(m.einzeln).not.toHaveBeenCalled();
    expect(m.sammel).not.toHaveBeenCalled();
    expect(m.storno).not.toHaveBeenCalled();
  });

  it("voller API-Schlüssel mit Scope „geld“: einzeln und sammel 201, stornieren 403", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true };
    expect((await POST(req(einzeln))).status).toBe(201);
    expect(m.einzeln).toHaveBeenCalledTimes(1);
    expect((await POST(req(sammel))).status).toBe(201);
    expect(m.sammel).toHaveBeenCalledTimes(1);
    const storno = await POST(req({ art: "stornieren", ledgerId: "l1" }));
    expect(storno.status).toBe(403);
    expect((await storno.json()).error.message).toBe("Auszahlungen bucht nur ein Mensch.");
    expect(m.storno).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie", ueberMcp: true };
    for (const b of [einzeln, sammel, { art: "stornieren", ledgerId: "l1" }]) {
      const r = await POST(req(b));
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe("Auszahlungen bucht nur ein Mensch.");
    }
    expect(m.einzeln).not.toHaveBeenCalled();
    expect(m.sammel).not.toHaveBeenCalled();
    expect(m.storno).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    expect((await POST(req(einzeln))).status).toBe(201);
    expect(m.einzeln).toHaveBeenCalledTimes(1);
  });

  it("stornieren: 200 mit Anzahl, gruppe wird durchgereicht, keine Firmen- oder Personenprüfung", async () => {
    const r = await POST(req({ art: "stornieren", ledgerId: "l1" }));
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ storniert: 1 });
    expect(m.storno).toHaveBeenCalledWith("w1", "l1", "u1", { gruppe: false });
    m.storno.mockResolvedValueOnce({ storniert: 3 });
    const g = await POST(req({ art: "stornieren", ledgerId: "l2", gruppe: true }));
    expect((await g.json()).data).toEqual({ storniert: 3 });
    expect(m.storno).toHaveBeenLastCalledWith("w1", "l2", "u1", { gruppe: true });
    expect(m.personOk).not.toHaveBeenCalled();
    expect((await POST(req({ art: "stornieren" }))).status).toBe(400);
  });

  it("stornieren: unbekannt 404, schon storniert oder nicht stornierbar 409", async () => {
    const faelle: [string, number, string][] = [
      ["NICHT_GEFUNDEN", 404, "Diese Auszahlung gibt es nicht."],
      ["SCHON_STORNIERT", 409, "Diese Auszahlung ist schon storniert."],
      ["NICHT_STORNIERBAR", 409, "Diese Buchung lässt sich hier nicht stornieren."],
    ];
    for (const [code, status, text] of faelle) {
      m.storno.mockRejectedValueOnce(new AuszahlungFehler(code));
      const r = await POST(req({ art: "stornieren", ledgerId: "l1" }));
      expect(r.status).toBe(status);
      expect((await r.json()).error.message).toBe(text);
    }
  });

  it("vor dem Start der Lohnabrechnung: einzeln und sammel 409, Storno geht", async () => {
    const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
    const text = "Die Lohnabrechnung ist noch nicht eingerichtet. Zuerst müssen die Geldorte angelegt sein (Einstellungen › Geld).";
    m.einzeln.mockRejectedValueOnce(new LohnNichtEingerichtet());
    const r = await POST(req(einzeln));
    expect(r.status).toBe(409);
    expect((await r.json()).error).toEqual({ code: "NICHT_EINGERICHTET", message: text });
    m.sammel.mockRejectedValueOnce(new LohnNichtEingerichtet());
    expect((await POST(req(sammel))).status).toBe(409);
    expect((await POST(req({ art: "stornieren", ledgerId: "l1" }))).status).toBe(200);
  });

  it("einzeln bucht im Workspace ohne art-Feld", async () => {
    const r = await POST(req({ ...einzeln, zuordnungen: [{ forderungId: "x", betragCents: 100 }] }));
    expect(r.status).toBe(201);
    expect((await r.json()).data).toEqual({ ledgerId: "l1", vorschussCents: 0 });
    expect(m.einzeln).toHaveBeenCalledWith(
      "w1",
      { employeeId: "e1", betragCents: 40000, ...kopf, notiz: null, zuordnungen: [{ forderungId: "x", betragCents: 100 }] },
      "u1"
    );
    expect(m.personOk).toHaveBeenCalledWith("w1", "e1");
  });

  it("sammel prüft Empfänger und alle Personen", async () => {
    const r = await POST(req(sammel));
    expect(r.status).toBe(201);
    expect((await r.json()).data).toEqual({ sammelId: "s1", ledgerIds: ["l1", "l2"] });
    expect(m.personOk.mock.calls.map((c) => c[1]).sort()).toEqual(["e1", "e2"]);
    expect(m.sammel).toHaveBeenCalledWith("w1", { empfaengerEmployeeId: "e1", ...kopf, notiz: null, teile: sammel.teile }, "u1");
  });

  it("fremde Firma oder Person: 400 ohne Buchung", async () => {
    m.firmaOk = false;
    expect((await POST(req(einzeln))).status).toBe(400);
    m.firmaOk = true;
    m.personOk.mockImplementation(async (_ws: string, id: string) => id !== "e2");
    const r = await POST(req(sammel));
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Die Person gibt es nicht.");
    expect(m.einzeln).not.toHaveBeenCalled();
    expect(m.sammel).not.toHaveBeenCalled();
  });

  it("ungültige Eingabe 400", async () => {
    expect((await POST(req({ ...einzeln, betragCents: 0 }))).status).toBe(400);
    const r = await POST(req({ ...sammel, teile: [] }));
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Die Aufteilung ist unvollständig.");
    const kaputt = await POST(new NextRequest("http://x/api/v1/geld/auszahlung", { method: "POST", body: "{" }));
    expect(kaputt.status).toBe(400);
  });

  it("Fehler aus dem Dienst als 400 mit deutschem Text", async () => {
    const texte: [string, string][] = [
      ["UEBER_OFFEN", "Zuordnung ist höher als der offene Betrag."],
      ["SUMME_UEBER_BETRAG", "Die Zuordnungen sind zusammen höher als die Auszahlung."],
      ["GELDORT_INAKTIV", "Dieser Geldort ist stillgelegt."],
      ["TEILE_UNGUELTIG", "Die Aufteilung ist unvollständig."],
      ["GELDORT_UNBEKANNT", "Den Geldort gibt es nicht."],
    ];
    for (const [code, text] of texte) {
      m.einzeln.mockRejectedValueOnce(new AuszahlungFehler(code));
      const r = await POST(req(einzeln));
      expect(r.status).toBe(400);
      expect((await r.json()).error.message).toBe(text);
    }
    m.einzeln.mockRejectedValueOnce(new Error("kaputt"));
    await expect(POST(req(einzeln))).rejects.toThrow("kaputt");
  });
});
