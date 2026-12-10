import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  liste: vi.fn(),
  anlegen: vi.fn(),
  firmaDa: vi.fn(),
  personDa: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/geldorte", () => ({ listeGeldorte: m.liste, geldortAnlegen: m.anlegen }));
vi.mock("@/services/kasse", () => ({ betriebsfirmaImWorkspace: m.firmaDa }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: m.personDa }));

const { GET, POST } = await import("./route");

const url = "http://x/api/v1/geld/orte";
const post = (body: unknown) => new NextRequest(url, { method: "POST", body: JSON.stringify(body) });
const admin = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
const mitglied = { ...admin, workspaceRole: "member" };
const neu = { firmaId: "f1", art: "bar", name: "Barkasse" };

describe("/api/v1/geld/orte", () => {
  beforeEach(() => {
    m.ctx = admin;
    m.liste.mockReset().mockResolvedValue([{ id: "o1" }]);
    m.anlegen.mockReset().mockResolvedValue({ id: "o2" });
    m.firmaDa.mockReset().mockResolvedValue(true);
    m.personDa.mockReset().mockResolvedValue(true);
  });

  it("GET: auch Mitglieder lesen die Liste (Bezahl- und Zahlungsdialog)", async () => {
    m.ctx = null;
    expect((await GET(new NextRequest(url))).status).toBe(401);
    m.ctx = mitglied;
    const r = await GET(new NextRequest(url));
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual([{ id: "o1" }]);
  });

  it("POST: Mitglied 403, nichts angelegt", async () => {
    m.ctx = mitglied;
    const r = await POST(post(neu));
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Das dürfen nur Admins.");
    expect(m.anlegen).not.toHaveBeenCalled();
  });

  it("POST: Nur-Lese-Schlüssel 403", async () => {
    m.ctx = { ...admin, authMethod: "api_key", apiKeyAccess: "read" };
    expect((await POST(post(neu))).status).toBe(403);
    expect(m.anlegen).not.toHaveBeenCalled();
  });

  it("POST: Admin legt im eigenen Workspace an", async () => {
    const r = await POST(post(neu));
    expect(r.status).toBe(201);
    expect((await r.json()).data).toEqual({ id: "o2" });
    expect(m.anlegen).toHaveBeenCalledWith("w1", { firmaId: "f1", art: "bar", name: "Barkasse" });
  });
});
