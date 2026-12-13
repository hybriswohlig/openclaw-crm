import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ ctx: null as null | Record<string, unknown>, pruefen: vi.fn(), buchen: vi.fn() }));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/geld-import", async () => {
  class ImportFehler extends Error {
    constructor(readonly code: string, text: string) {
      super(text);
    }
  }
  return { ImportFehler, importPruefen: m.pruefen, importBuchen: m.buchen, dienstFehlerText: () => null };
});

const { POST } = await import("./route");
const { GET: VORLAGE } = await import("./vorlage/route");
const { ImportFehler } = (await import("@/services/geld-import")) as unknown as { ImportFehler: new (c: string, t: string) => Error };
const req = (body: unknown) => new NextRequest("http://x/api/v1/geld/import", { method: "POST", body: JSON.stringify(body) });

describe("POST /api/v1/geld/import", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    m.pruefen.mockReset().mockResolvedValue({ zeilen: [], ok: true, pruefcode: "abc" });
    m.buchen.mockReset().mockResolvedValue({ gebucht: 2, uebersprungen: 1, ids: [] });
  });

  it("nur Menschen", async () => {
    m.ctx = null;
    expect((await POST(req({ aktion: "pruefen", csv: "x" }))).status).toBe(401);
    for (const access of ["read", "full"]) {
      m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: access };
      expect((await POST(req({ aktion: "pruefen", csv: "x" }))).status).toBe(403);
      expect((await POST(req({ aktion: "buchen", csv: "x", pruefcode: "abc" }))).status).toBe(403);
    }
    expect(m.pruefen).not.toHaveBeenCalled();
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: 403 wie ein Schlüssel", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie", ueberMcp: true };
    const r = await POST(req({ aktion: "pruefen", csv: "x" }));
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Importieren darf hier nur ein Mensch.");
    expect((await POST(req({ aktion: "buchen", csv: "x", pruefcode: "abc" }))).status).toBe(403);
    expect(m.pruefen).not.toHaveBeenCalled();
    expect(m.buchen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    expect((await POST(req({ aktion: "pruefen", csv: "a;b" }))).status).toBe(200);
    expect(m.pruefen).toHaveBeenCalledWith("w1", "a;b");
  });

  it("prüfen und buchen im Workspace", async () => {
    expect((await POST(req({ aktion: "pruefen", csv: "a;b" }))).status).toBe(200);
    expect(m.pruefen).toHaveBeenCalledWith("w1", "a;b");
    const r = await POST(req({ aktion: "buchen", csv: "a;b", pruefcode: "abc" }));
    expect(r.status).toBe(201);
    expect((await r.json()).data).toEqual({ gebucht: 2, uebersprungen: 1 });
    expect(m.buchen).toHaveBeenCalledWith("w1", "a;b", "abc", "u1");
  });

  it("Eingabe 400, Importfehler 409", async () => {
    for (const body of [[], { aktion: "pruefen" }, { aktion: "pruefen", csv: "" }, { aktion: "weg", csv: "x" }, { aktion: "buchen", csv: "x" }, { aktion: "pruefen", csv: "x".repeat(1024 * 1024 + 1) }]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    m.buchen.mockRejectedValueOnce(new ImportFehler("GEAENDERT", "Die Datei hat sich seit der Vorschau geändert."));
    const r = await POST(req({ aktion: "buchen", csv: "x", pruefcode: "abc" }));
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe("GEAENDERT");
    m.buchen.mockRejectedValueOnce(new ImportFehler("ZEILE_ABGELEHNT", "Nichts gebucht. Zeile 3: Diese Firma gibt es nicht."));
    const z = await POST(req({ aktion: "buchen", csv: "x", pruefcode: "abc" }));
    expect(z.status).toBe(409);
    expect((await z.json()).error.message).toBe("Nichts gebucht. Zeile 3: Diese Firma gibt es nicht.");
  });
});

describe("GET /api/v1/geld/import/vorlage", () => {
  it("CSV mit Kopfzeile", async () => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "cookie" };
    const r = await VORLAGE(new NextRequest("http://x/api/v1/geld/import/vorlage"));
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Datum;Art;Betrag;Firma;Geldort;Nach-Geldort;Person;Auftrag;Kategorie;Notiz");
  });
});
