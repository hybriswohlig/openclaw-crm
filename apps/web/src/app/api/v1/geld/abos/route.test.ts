import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  lesen: vi.fn(),
  faellig: vi.fn(),
  anlegen: vi.fn(),
  aendern: vi.fn(),
  ueberspringen: vi.fn(),
  zuruecknehmen: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/abo-vorlagen", async (orig) => ({
  ...(await orig<typeof import("@/services/abo-vorlagen")>()),
  vorlagenLesen: m.lesen,
  faelligeAbos: m.faellig,
  vorlageAnlegen: m.anlegen,
  vorlageAendern: m.aendern,
  aboUeberspringen: m.ueberspringen,
  aboUeberspringenZuruecknehmen: m.zuruecknehmen,
}));

const { GET, POST } = await import("./route");
const { AboFehler } = await import("@/services/abo-vorlagen");
const post = (body: unknown) => POST(new NextRequest("http://x/api/v1/geld/abos", { method: "POST", body: JSON.stringify(body) }));
const mensch = (rolle = "admin") => ({ userId: "u1", workspaceId: "w1", workspaceRole: rolle, authMethod: "cookie" });

describe("/api/v1/geld/abos", () => {
  beforeEach(() => {
    m.ctx = mensch();
    for (const f of [m.lesen, m.faellig, m.anlegen, m.aendern, m.ueberspringen, m.zuruecknehmen]) f.mockReset();
    m.lesen.mockResolvedValue([{ id: "v1" }]);
    m.faellig.mockResolvedValue([{ vorlageId: "v1" }]);
    m.anlegen.mockResolvedValue({ id: "v1" });
    m.aendern.mockResolvedValue({ id: "v1" });
    m.ueberspringen.mockResolvedValue({ id: "s1", zeitraum: "2026-12" });
    m.zuruecknehmen.mockResolvedValue(undefined);
  });

  it("GET: Vorlagen und fällige Abos des Workspace; ohne Anmeldung 401", async () => {
    const r = await GET(new NextRequest("http://x/api/v1/geld/abos"));
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ vorlagen: [{ id: "v1" }], faellig: [{ vorlageId: "v1" }] });
    expect(m.lesen).toHaveBeenCalledWith("w1");
    expect(m.faellig).toHaveBeenCalledWith("w1");
    m.ctx = null;
    expect((await GET(new NextRequest("http://x/api/v1/geld/abos"))).status).toBe(401);
  });

  it("POST nur für Menschen: jeder API-Schlüssel 403", async () => {
    for (const access of ["read", "full"]) {
      m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "api_key", apiKeyAccess: access };
      expect((await post({ aktion: "ueberspringen", vorlageId: "v1" })).status).toBe(403);
    }
    expect(m.ueberspringen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { ...mensch(), ueberMcp: true };
    const r = await post({ aktion: "ueberspringen", vorlageId: "v1", zeitraum: "2026-12" });
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Abos ändert hier nur ein Mensch.");
    expect(m.ueberspringen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    m.ctx = mensch();
    expect((await post({ aktion: "ueberspringen", vorlageId: "v1", zeitraum: "2026-12" })).status).toBe(201);
    expect(m.ueberspringen).toHaveBeenCalledWith("w1", "v1", "2026-12", "u1");
  });

  it("anlegen und ändern nur Admins, überspringen auch Mitglieder", async () => {
    m.ctx = mensch("member");
    const r = await post({ aktion: "anlegen", name: "Software" });
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Abos legen nur Admins an oder ändern sie.");
    expect((await post({ aktion: "aendern", id: "v1", aktiv: false })).status).toBe(403);
    expect((await post({ aktion: "ueberspringen", vorlageId: "v1", zeitraum: "2026-12" })).status).toBe(201);
    expect(m.ueberspringen).toHaveBeenCalledWith("w1", "v1", "2026-12", "u1");
  });

  it("anlegen, ändern, zurücknehmen rufen den Dienst", async () => {
    expect((await post({ aktion: "anlegen", name: "Software", betragCents: 4900 })).status).toBe(201);
    expect(m.anlegen).toHaveBeenCalledWith("w1", { name: "Software", betragCents: 4900 }, "u1");
    expect((await post({ aktion: "aendern", id: "v1", aktiv: false })).status).toBe(200);
    expect(m.aendern).toHaveBeenCalledWith("w1", "v1", { aktiv: false });
    expect((await post({ aktion: "zuruecknehmen", vorlageId: "v1", zeitraum: "2026-12" })).status).toBe(200);
    expect(m.zuruecknehmen).toHaveBeenCalledWith("w1", "v1", "2026-12");
  });

  it("Formfehler 400, Fehler des Dienstes mit Status und deutschem Text", async () => {
    expect((await post({ aktion: "quatsch" })).status).toBe(400);
    expect((await post({ aktion: "aendern" })).status).toBe(400);
    expect((await post({ aktion: "zuruecknehmen", vorlageId: "v1" })).status).toBe(400);
    m.anlegen.mockRejectedValue(new AboFehler("EINGABE", "Bitte gib dem Abo einen Namen."));
    const r = await post({ aktion: "anlegen" });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toEqual({ code: "EINGABE", message: "Bitte gib dem Abo einen Namen." });
    m.aendern.mockRejectedValue(new AboFehler("NICHT_GEFUNDEN"));
    expect((await post({ aktion: "aendern", id: "weg", aktiv: false })).status).toBe(404);
    m.ueberspringen.mockRejectedValue(new AboFehler("SCHON_UEBERSPRUNGEN"));
    const s = await post({ aktion: "ueberspringen", vorlageId: "v1" });
    expect(s.status).toBe(409);
    expect((await s.json()).error.message).toBe("Dieser Zeitraum ist schon übersprungen.");
  });
});
