import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  aendern: vi.fn(),
  personDa: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/geldorte", () => ({ geldortAendern: m.aendern }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: m.personDa }));

const { PATCH } = await import("./route");

const patch = (body: unknown) => new NextRequest("http://x/api/v1/geld/orte/o1", { method: "PATCH", body: JSON.stringify(body) });
const params = { params: Promise.resolve({ id: "o1" }) };
const admin = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };

describe("PATCH /api/v1/geld/orte/[id]", () => {
  beforeEach(() => {
    m.ctx = admin;
    m.aendern.mockReset().mockResolvedValue({ id: "o1", startbestandCents: 5000 });
    m.personDa.mockReset().mockResolvedValue(true);
  });

  it("401 ohne Anmeldung, 403 für Mitglieder und Nur-Lese-Schlüssel", async () => {
    m.ctx = null;
    expect((await PATCH(patch({ startbestandCents: 5000 }), params)).status).toBe(401);
    m.ctx = { ...admin, workspaceRole: "member" };
    const r = await PATCH(patch({ startbestandCents: 5000 }), params);
    expect(r.status).toBe(403);
    expect((await r.json()).error.message).toBe("Das dürfen nur Admins.");
    m.ctx = { ...admin, authMethod: "api_key", apiKeyAccess: "read" };
    expect((await PATCH(patch({ startbestandCents: 5000 }), params)).status).toBe(403);
    expect(m.aendern).not.toHaveBeenCalled();
  });

  it("Admin ändert den Startbestand im eigenen Workspace", async () => {
    const r = await PATCH(patch({ startbestandCents: 5000 }), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual({ id: "o1", startbestandCents: 5000 });
    expect(m.aendern).toHaveBeenCalledWith("w1", "o1", { startbestandCents: 5000 });
  });

  it("fremder Geldort 404", async () => {
    m.aendern.mockResolvedValueOnce(null);
    const r = await PATCH(patch({ aktiv: false }), params);
    expect(r.status).toBe(404);
    expect((await r.json()).error.message).toBe("Diesen Geldort gibt es nicht.");
  });
});
