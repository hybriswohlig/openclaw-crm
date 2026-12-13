import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({ getAuthContext: vi.fn(), ladeKunde: vi.fn(), speichereKunde: vi.fn() }));

vi.mock("@/lib/api-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-utils")>()),
  getAuthContext: m.getAuthContext,
}));
vi.mock("@/services/deal-kunde", async () => {
  const { KundeFehler } = await import("@/lib/deal-kunde");
  class PersonGefunden extends Error {
    constructor(readonly kandidaten: Array<{ personId: string; name: string }>) {
      super(`Es gibt schon ${kandidaten[0]?.name} mit dieser Nummer oder E-Mail.`);
    }
  }
  return { KundeFehler, PersonGefunden, ladeKunde: m.ladeKunde, speichereKunde: m.speichereKunde };
});

import { GET, PUT } from "./route";

const params = { params: Promise.resolve({ recordId: "deal_1" }) };
const put = (body: unknown) =>
  PUT(new NextRequest("https://crm.test/api/v1/deals/deal_1/kunde", { method: "PUT", body: JSON.stringify(body) }), params);

beforeEach(() => {
  vi.clearAllMocks();
  m.getAuthContext.mockResolvedValue({ userId: "usr_1", workspaceId: "ws_1", authMethod: "cookie" });
  m.ladeKunde.mockResolvedValue({ personId: null, name: "", nameAusPerson: false, telefon: null, email: null, auszug: null, einzug: null, datum: null });
  m.speichereKunde.mockImplementation(async () => ({ name: "Viktoria Muster" }));
});

describe("/api/v1/deals/:id/kunde", () => {
  it("ohne Anmeldung 401, fremder Deal 404", async () => {
    m.getAuthContext.mockResolvedValueOnce(null);
    expect((await GET(new NextRequest("https://crm.test/x"), params)).status).toBe(401);
    m.ladeKunde.mockResolvedValueOnce(null);
    expect((await GET(new NextRequest("https://crm.test/x"), params)).status).toBe(404);
  });

  it("PUT speichert die geprüfte Eingabe im eigenen Workspace", async () => {
    const res = await put({ auszug: { strasse: "Hauptstr. 1", plz: "72218", ort: "Wildberg" }, quelle: "vorpruefung" });
    expect(res.status).toBe(200);
    expect(m.speichereKunde).toHaveBeenCalledWith(
      "ws_1",
      "deal_1",
      { auszug: { strasse: "Hauptstr. 1", plz: "72218", ort: "Wildberg" }, quelle: "vorpruefung" },
      "usr_1"
    );
  });

  it("falsche Eingabe 400 mit Text, nichts gespeichert", async () => {
    const res = await put({ auszug: { strasse: "Tel. 0711 123456", plz: "70372", ort: "Stuttgart" } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("Telefon");
    expect(m.speichereKunde).not.toHaveBeenCalled();
  });

  it("API-Schlüssel (auch voller Agenten-Schlüssel) dürfen weder lesen noch speichern", async () => {
    for (const apiKeyAccess of ["read", "full"]) {
      m.getAuthContext.mockResolvedValueOnce({ userId: null, workspaceId: "ws_1", authMethod: "api_key", apiKeyAccess });
      expect((await put({ name: "Viktoria Muster" })).status).toBe(403);
      m.getAuthContext.mockResolvedValueOnce({ userId: null, workspaceId: "ws_1", authMethod: "api_key", apiKeyAccess });
      expect((await GET(new NextRequest("https://crm.test/x"), params)).status).toBe(403);
    }
    expect(m.speichereKunde).not.toHaveBeenCalled();
    expect(m.ladeKunde).not.toHaveBeenCalled();
  });

  it("Telefon gehört schon jemandem: 409 PERSON_GEFUNDEN mit Kandidaten, personWahl geht an den Dienst", async () => {
    const { PersonGefunden } = (await import("@/services/deal-kunde")) as unknown as {
      PersonGefunden: new (k: Array<{ personId: string; name: string }>) => Error;
    };
    m.speichereKunde.mockRejectedValueOnce(new PersonGefunden([{ personId: "p_erika", name: "Erika Muster" }]));
    const res = await put({ name: "Viktoria Muster", telefon: "07031 12345" });
    expect(res.status).toBe(409);
    const j = await res.json();
    expect(j.error.code).toBe("PERSON_GEFUNDEN");
    expect(j.error.kandidaten).toEqual([{ personId: "p_erika", name: "Erika Muster" }]);
    await put({ name: "Viktoria Muster", telefon: "07031 12345", personWahl: "neu" });
    expect(m.speichereKunde.mock.calls.at(-1)?.[2]).toMatchObject({ personWahl: "neu" });
  });
});

describe("/api/v1/deals/:id/kunde: nur Mensch (istMensch)", () => {
  const SITZUNG = { userId: "usr_1", workspaceId: "ws_1", authMethod: "cookie" };

  it("Cookie-Sitzung über MCP (ueberMcp) wird bei GET und PUT abgewiesen", async () => {
    m.getAuthContext.mockResolvedValue({ ...SITZUNG, ueberMcp: true });
    const lesen = await GET(new NextRequest("https://crm.test/x"), params);
    expect(lesen.status).toBe(403);
    expect((await lesen.json()).error.message).toBe("Kunde und Adressen nur in der angemeldeten Sitzung.");
    const schreiben = await put({ name: "Viktoria Muster" });
    expect(schreiben.status).toBe(403);
    expect((await schreiben.json()).error.message).toBe("Kunde und Adressen nur in der angemeldeten Sitzung.");
    expect(m.ladeKunde).not.toHaveBeenCalled();
    expect(m.speichereKunde).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    m.getAuthContext.mockResolvedValue(SITZUNG);
    expect((await GET(new NextRequest("https://crm.test/x"), params)).status).toBe(200);
    expect((await put({ name: "Viktoria Muster" })).status).toBe(200);
    expect(m.ladeKunde).toHaveBeenCalled();
    expect(m.speichereKunde).toHaveBeenCalled();
  });
});
