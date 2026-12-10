import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  laden: vi.fn(),
  setzen: vi.fn(),
  firmaDa: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/lohn-einstellungen", () => ({ ladeSpritgeld: m.laden, spritgeldSetzen: m.setzen }));
vi.mock("@/services/kasse", () => ({ betriebsfirmaImWorkspace: m.firmaDa }));

const { GET, PATCH } = await import("./route");
const { pruefeSpritgeldPatch, spritgeldGueltig, SPRITGELD_FEHLER } = await import("./eingabe");

const url = "http://x/api/v1/geld/einstellungen";
const lesen = () => new NextRequest(url);
const patch = (body: unknown) =>
  new NextRequest(url, { method: "PATCH", body: typeof body === "string" ? body : JSON.stringify(body) });
const liste = [
  { firmaId: "f1", firmaName: "Ceylan", cents: 1500 },
  { firmaId: "f2", firmaName: "Kottke", cents: 0 },
];

describe("/api/v1/geld/einstellungen", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.laden.mockReset().mockResolvedValue(liste);
    m.setzen.mockReset().mockResolvedValue(undefined);
    m.firmaDa.mockReset().mockResolvedValue(true);
  });

  it("GET ohne Anmeldung 401, sonst Spritgeld je Firma aus dem eigenen Workspace", async () => {
    m.ctx = null;
    expect((await GET(lesen())).status).toBe(401);
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "member", authMethod: "cookie" };
    const r = await GET(lesen());
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ spritgeld: liste });
    expect(m.laden).toHaveBeenCalledWith("w1");
  });

  it("PATCH: 401 ohne Anmeldung, 403 für Nur-Lese-Schlüssel und Mitglieder", async () => {
    const body = { firmaId: "f1", spritgeldCents: 2000 };
    m.ctx = null;
    expect((await PATCH(patch(body))).status).toBe(401);
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "api_key", apiKeyAccess: "read" };
    expect((await PATCH(patch(body))).status).toBe(403);
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "member", authMethod: "cookie" };
    const r = await PATCH(patch(body));
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Das dürfen nur Admins.");
    expect(m.setzen).not.toHaveBeenCalled();
  });

  it("PATCH setzt im Workspace und antwortet mit der neuen Liste", async () => {
    const r = await PATCH(patch({ firmaId: "f1", spritgeldCents: 2000 }));
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ spritgeld: liste });
    expect(m.firmaDa).toHaveBeenCalledWith("w1", "f1");
    expect(m.setzen).toHaveBeenCalledWith("w1", "f1", 2000);
  });

  it("PATCH: 0 schaltet aus, 200 Euro ist die Grenze", async () => {
    expect((await PATCH(patch({ firmaId: "f1", spritgeldCents: 0 }))).status).toBe(200);
    expect((await PATCH(patch({ firmaId: "f1", spritgeldCents: 20000 }))).status).toBe(200);
    expect(m.setzen).toHaveBeenNthCalledWith(1, "w1", "f1", 0);
    expect(m.setzen).toHaveBeenNthCalledWith(2, "w1", "f1", 20000);
  });

  it("PATCH: Eingabefehler 400 mit deutschem Text, ohne Dienstaufruf", async () => {
    for (const body of [
      { firmaId: "f1", spritgeldCents: 20001 },
      { firmaId: "f1", spritgeldCents: -1 },
      { firmaId: "f1", spritgeldCents: 12.5 },
      { firmaId: "f1", spritgeldCents: "1500" },
      { firmaId: "f1" },
    ]) {
      const r = await PATCH(patch(body));
      expect(r.status).toBe(400);
      expect((await r.json()).error.message).toBe(SPRITGELD_FEHLER);
    }
    for (const body of [{ spritgeldCents: 1500 }, { firmaId: "", spritgeldCents: 1500 }, [], null, "kein json"]) {
      expect((await PATCH(patch(body))).status).toBe(400);
    }
    expect(m.firmaDa).not.toHaveBeenCalled();
    expect(m.setzen).not.toHaveBeenCalled();
  });

  it("PATCH: fremde oder gelöschte Firma 400", async () => {
    m.firmaDa.mockResolvedValueOnce(false);
    const r = await PATCH(patch({ firmaId: "fremd", spritgeldCents: 1500 }));
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Die Firma gibt es nicht.");
    expect(m.setzen).not.toHaveBeenCalled();
  });
});

describe("pruefeSpritgeldPatch", () => {
  it("Grenzen 0 bis 20000 Cent, ganze Zahl", () => {
    expect(spritgeldGueltig(0)).toBe(true);
    expect(spritgeldGueltig(20000)).toBe(true);
    expect(spritgeldGueltig(20001)).toBe(false);
    expect(spritgeldGueltig(-1)).toBe(false);
    expect(spritgeldGueltig(1.5)).toBe(false);
    expect(spritgeldGueltig(Number.NaN)).toBe(false);
    expect(pruefeSpritgeldPatch({ firmaId: "f", spritgeldCents: 1500, extra: 1 })).toEqual({
      ok: true,
      wert: { firmaId: "f", spritgeldCents: 1500 },
    });
  });
});
