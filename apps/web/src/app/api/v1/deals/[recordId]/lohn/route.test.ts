import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  imWs: true,
  zeilen: vi.fn(),
  buchen: vi.fn(),
  korrigieren: vi.fn(),
  stornieren: vi.fn(),
  erneut: vi.fn(),
  geprueft: vi.fn(),
  team: vi.fn(),
  lohnTeam: vi.fn(),
  alt: vi.fn(),
  altauftrag: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", () => ({ dealImWorkspace: async () => m.imWs }));
vi.mock("@/services/einsatz", () => ({ teamLohnSetzen: m.team }));
vi.mock("./team", () => ({ ladeLohnTeam: m.lohnTeam }));
vi.mock("@/services/lohn", async () => {
  class LohnFehler extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return {
    LOHN_GEAENDERT_TEXT: "Die Buchung wurde gerade geändert. Bitte noch einmal versuchen.",
    LOHN_FEHLER_TEXT: {
      NICHT_GEFUNDEN: "Lohnzeile nicht gefunden.",
      SCHON_STORNIERT: "Die Buchung wurde schon storniert.",
      NICHT_KORRIGIERBAR: "Diese Zeile kannst du so nicht korrigieren. Spritgeld geht nur als Pauschale.",
      BETRAG_UNGUELTIG: "Der neue Betrag muss über 0 liegen. Zum Streichen nimm Stornieren.",
      GEAENDERT: "Die Buchung wurde gerade geändert. Bitte noch einmal versuchen.",
    },
    LohnFehler,
    ladeLohnZeilen: m.zeilen,
    lohnFuerAuftragBuchen: m.buchen,
    lohnKorrigieren: m.korrigieren,
    lohnStornieren: m.stornieren,
    lohnErneutBuchen: m.erneut,
    lohnGeprueft: m.geprueft,
    ladeAltbuchungen: m.alt,
    istAltauftrag: m.altauftrag,
  };
});

const { GET, POST } = await import("./route");
const { LohnFehler } = (await import("@/services/lohn")) as unknown as { LohnFehler: new (c: string) => Error };
const params = { params: Promise.resolve({ recordId: "d1" }) };
const req = (method: string, body?: unknown, query = "") =>
  new NextRequest(`http://x/api/v1/deals/d1/lohn${query}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const pauschale = { art: "pauschale", betragCents: 12000 };

describe("/api/v1/deals/[recordId]/lohn", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.imWs = true;
    m.zeilen.mockReset().mockResolvedValue([{ id: "l1" }]);
    m.buchen.mockReset().mockResolvedValue({ gebucht: 2, uebersprungen: [], gebuchtFuer: [{ employeeId: "e1", employeeName: "Ali", lohn: true, spritgeld: true }] });
    m.korrigieren.mockReset().mockResolvedValue({ neuId: "l2" });
    m.stornieren.mockReset().mockResolvedValue(undefined);
    m.erneut.mockReset().mockResolvedValue({ gebucht: true });
    m.geprueft.mockReset().mockResolvedValue(true);
    m.team.mockReset().mockResolvedValue({ employeeId: "e1", istGefahren: true, lohnartOverride: null, pauschaleOverrideCents: null });
    m.lohnTeam.mockReset().mockResolvedValue([
      { employeeId: "e2", name: "Ben", istGefahren: false, lohnStorniert: false, spritgeldStorniert: false, altbuchung: true },
    ]);
    m.altauftrag.mockReset().mockResolvedValue(false);
    m.alt.mockReset().mockResolvedValue([{ id: "a1", employeeId: "e2", employeeName: "Ben", betragCents: 18000, datum: "2026-11-20", text: "Lohn (Altbuchung)" }]);
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await GET(req("GET"), params)).status).toBe(401);
    expect((await POST(req("POST", { aktion: "buchen" }), params)).status).toBe(401);
  });

  it("GET liefert die Zeilen des Workspace", async () => {
    const r = await GET(req("GET"), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual([{ id: "l1" }]);
    expect(m.zeilen).toHaveBeenCalledWith("w1", "d1");
    expect(m.lohnTeam).not.toHaveBeenCalled();
  });

  it("GET ?mit=team liefert Zeilen, Team (auch Personen ohne Zeile) und Altbuchungen", async () => {
    const r = await GET(req("GET", undefined, "?mit=team"), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({
      zeilen: [{ id: "l1" }],
      team: [{ employeeId: "e2", name: "Ben", istGefahren: false, lohnStorniert: false, spritgeldStorniert: false, altbuchung: true }],
      alt: [{ id: "a1", employeeId: "e2", employeeName: "Ben", betragCents: 18000, datum: "2026-11-20", text: "Lohn (Altbuchung)" }],
      altauftrag: false,
    });
    m.altauftrag.mockResolvedValueOnce(true);
    expect((await (await GET(req("GET", undefined, "?mit=team"), params)).json()).data.altauftrag).toBe(true);
    expect(m.lohnTeam).toHaveBeenCalledWith("w1", "d1");
    expect(m.alt).toHaveBeenCalledWith("w1", "d1");
    m.imWs = false;
    expect((await GET(req("GET", undefined, "?mit=team"), params)).status).toBe(404);
  });

  it("fremder Auftrag 404", async () => {
    m.imWs = false;
    expect((await GET(req("GET"), params)).status).toBe(404);
    expect((await POST(req("POST", { aktion: "buchen" }), params)).status).toBe(404);
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("Nur-Lese-Schlüssel darf lesen, aber nicht schreiben", async () => {
    m.ctx = { ...m.ctx, authMethod: "api_key", apiKeyAccess: "read" };
    expect((await GET(req("GET"), params)).status).toBe(200);
    expect((await POST(req("POST", { aktion: "buchen" }), params)).status).toBe(403);
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("voller API-Schlüssel darf lesen, aber keinen Lohn buchen (nur Menschen)", async () => {
    m.ctx = { ...m.ctx, authMethod: "api_key", apiKeyAccess: "full" };
    expect((await GET(req("GET"), params)).status).toBe(200);
    for (const b of [
      { aktion: "buchen" },
      { aktion: "korrigieren", ledgerId: "l1", basis: pauschale },
      { aktion: "stornieren", ledgerId: "l1" },
      { aktion: "erneut", employeeId: "e1" },
      { aktion: "geprueft", ledgerId: "l1" },
      { aktion: "team", employeeId: "e1", istGefahren: true },
    ]) {
      const r = await POST(req("POST", b), params);
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe("Lohn bucht nur ein Mensch.");
    }
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.korrigieren).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
    expect(m.erneut).not.toHaveBeenCalled();
    expect(m.geprueft).not.toHaveBeenCalled();
    expect(m.team).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { ...m.ctx, ueberMcp: true };
    for (const b of [{ aktion: "buchen" }, { aktion: "stornieren", ledgerId: "l1" }]) {
      const r = await POST(req("POST", b), params);
      expect(r.status).toBe(403);
      expect((await r.json()).error.message).toBe("Lohn bucht nur ein Mensch.");
    }
    expect(m.buchen).not.toHaveBeenCalled();
    expect(m.stornieren).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    expect((await POST(req("POST", { aktion: "buchen" }), params)).status).toBe(200);
    expect(m.buchen).toHaveBeenCalledWith("w1", "d1", "u1", { bestaetigt: false });
  });

  it("vor dem Start der Lohnabrechnung: buchen und erneut 409, korrigieren geht weiter", async () => {
    const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
    const text = "Die Lohnabrechnung ist noch nicht eingerichtet. Zuerst müssen die Geldorte angelegt sein (Einstellungen › Geld).";
    m.buchen.mockRejectedValueOnce(new LohnNichtEingerichtet());
    const b = await POST(req("POST", { aktion: "buchen" }), params);
    expect(b.status).toBe(409);
    expect((await b.json()).error).toEqual({ code: "NICHT_EINGERICHTET", message: text });
    m.erneut.mockRejectedValueOnce(new LohnNichtEingerichtet());
    const e = await POST(req("POST", { aktion: "erneut", employeeId: "e1" }), params);
    expect(e.status).toBe(409);
    expect((await e.json()).error.message).toBe(text);
    expect((await POST(req("POST", { aktion: "korrigieren", ledgerId: "l1", basis: pauschale }), params)).status).toBe(200);
  });

  it("Altauftrag: buchen und erneut ohne Bestätigung 409 ALTAUFTRAG, mit bestaetigt durchgereicht", async () => {
    const { LohnAltauftrag } = await import("@/lib/lohn");
    const text =
      "Dieser Auftrag liegt vor dem Start der neuen Lohnabrechnung (Auftragsdatum). Wurde der Lohn schon auf dem alten Weg gebucht oder bezahlt, dann bitte nicht noch einmal buchen.";
    m.buchen.mockRejectedValueOnce(new LohnAltauftrag());
    const b = await POST(req("POST", { aktion: "buchen" }), params);
    expect(b.status).toBe(409);
    expect((await b.json()).error).toEqual({ code: "ALTAUFTRAG", message: text });
    m.erneut.mockRejectedValueOnce(new LohnAltauftrag());
    const e = await POST(req("POST", { aktion: "erneut", employeeId: "e1" }), params);
    expect(e.status).toBe(409);
    expect((await e.json()).error.code).toBe("ALTAUFTRAG");
    expect((await POST(req("POST", { aktion: "buchen", bestaetigt: true }), params)).status).toBe(200);
    expect(m.buchen).toHaveBeenLastCalledWith("w1", "d1", "u1", { bestaetigt: true });
    expect((await POST(req("POST", { aktion: "erneut", employeeId: "e1", bestaetigt: true }), params)).status).toBe(200);
    expect(m.erneut).toHaveBeenLastCalledWith("w1", "d1", "e1", "u1", { bestaetigt: true });
    expect((await POST(req("POST", { aktion: "buchen", bestaetigt: "ja" }), params)).status).toBe(400);
  });

  it("buchen liefert auch, wer gebucht wurde", async () => {
    const r = await POST(req("POST", { aktion: "buchen" }), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ gebucht: 2, uebersprungen: [], gebuchtFuer: [{ employeeId: "e1", employeeName: "Ali", lohn: true, spritgeld: true }] });
    expect(m.buchen).toHaveBeenCalledWith("w1", "d1", "u1", { bestaetigt: false });
  });

  it("falsche Eingabe 400 ohne Dienst", async () => {
    for (const b of [{ aktion: "x" }, { aktion: "korrigieren", ledgerId: "l1", basis: { art: "pauschale", betragCents: 5 } }]) {
      expect((await POST(req("POST", b), params)).status).toBe(400);
    }
    expect(m.korrigieren).not.toHaveBeenCalled();
  });

  it("korrigieren nur für Zeilen dieses Auftrags", async () => {
    expect((await POST(req("POST", { aktion: "korrigieren", ledgerId: "fremd", basis: pauschale }), params)).status).toBe(404);
    expect(m.korrigieren).not.toHaveBeenCalled();
    const r = await POST(req("POST", { aktion: "korrigieren", ledgerId: "l1", basis: pauschale }), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ neuId: "l2" });
    expect(m.korrigieren).toHaveBeenCalledWith("w1", "l1", { basis: pauschale }, "u1");
  });

  it("stornieren, schon storniert 409", async () => {
    expect((await POST(req("POST", { aktion: "stornieren", ledgerId: "l1" }), params)).status).toBe(200);
    expect(m.stornieren).toHaveBeenCalledWith("w1", "l1", "u1");
    m.stornieren.mockRejectedValueOnce(new LohnFehler("SCHON_STORNIERT"));
    const r = await POST(req("POST", { aktion: "stornieren", ledgerId: "l1" }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe("Die Buchung wurde schon storniert.");
  });

  it("korrigieren oder stornieren, Zeile gerade geändert: 409 mit Hinweis", async () => {
    m.korrigieren.mockRejectedValueOnce(new LohnFehler("GEAENDERT"));
    const r = await POST(req("POST", { aktion: "korrigieren", ledgerId: "l1", basis: pauschale }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe("Die Buchung wurde gerade geändert. Bitte noch einmal versuchen.");
    m.stornieren.mockRejectedValueOnce(new LohnFehler("GEAENDERT"));
    expect((await POST(req("POST", { aktion: "stornieren", ledgerId: "l1" }), params)).status).toBe(409);
  });

  it("team setzt Felder, Person fremd 404", async () => {
    const r = await POST(req("POST", { aktion: "team", employeeId: "e1", istGefahren: true }), params);
    expect(r.status).toBe(200);
    expect(m.team).toHaveBeenCalledWith("w1", "d1", "e1", { istGefahren: true });
    m.team.mockResolvedValueOnce(null);
    expect((await POST(req("POST", { aktion: "team", employeeId: "e9", istGefahren: false }), params)).status).toBe(404);
  });

  it("erneut buchen nach Storno, Person fremd 404", async () => {
    const r = await POST(req("POST", { aktion: "erneut", employeeId: "e1" }), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ gebucht: true });
    expect(m.erneut).toHaveBeenCalledWith("w1", "d1", "e1", "u1", { bestaetigt: false });
    m.erneut.mockResolvedValueOnce({ gebucht: false, grund: "SCHON_GEBUCHT" });
    const r2 = await POST(req("POST", { aktion: "erneut", employeeId: "e1" }), params);
    expect(r2.status).toBe(200);
    expect((await r2.json()).data).toEqual({ gebucht: false, grund: "SCHON_GEBUCHT" });
    m.erneut.mockResolvedValueOnce({ gebucht: false, spritgeld: false, grund: "ALTBUCHUNG" });
    const r3 = await POST(req("POST", { aktion: "erneut", employeeId: "e1" }), params);
    expect(r3.status).toBe(200);
    expect((await r3.json()).data).toEqual({ gebucht: false, spritgeld: false, grund: "ALTBUCHUNG" });
    m.erneut.mockResolvedValueOnce({ gebucht: false, grund: "NICHT_IM_TEAM" });
    expect((await POST(req("POST", { aktion: "erneut", employeeId: "e9" }), params)).status).toBe(404);
    expect((await POST(req("POST", { aktion: "erneut" }), params)).status).toBe(400);
  });

  it("geprüft nur für Zeilen dieses Auftrags", async () => {
    expect((await POST(req("POST", { aktion: "geprueft", ledgerId: "fremd" }), params)).status).toBe(404);
    expect(m.geprueft).not.toHaveBeenCalled();
    const r = await POST(req("POST", { aktion: "geprueft", ledgerId: "l1" }), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ geprueft: true });
    expect(m.geprueft).toHaveBeenCalledWith("w1", "l1");
    // Zwischen Laden und Ändern storniert: keine aktive Zeile mehr.
    m.geprueft.mockResolvedValueOnce(false);
    expect((await POST(req("POST", { aktion: "geprueft", ledgerId: "l1" }), params)).status).toBe(404);
  });
});
