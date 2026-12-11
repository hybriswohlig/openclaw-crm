import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  laden: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/auszahlung-gruppe", () => ({ ladeAuszahlungGruppe: m.laden }));

const { GET } = await import("./route");
const aufruf = (id: string) =>
  GET(new NextRequest(`http://x/api/v1/geld/auszahlung/${id}/zuordnungen`), { params: Promise.resolve({ id }) });

const gruppe = {
  sammelId: "s1",
  empfaenger: { employeeId: "e1", name: "Ali" },
  teile: [
    {
      ledgerId: "l1",
      employeeId: "e1",
      employeeName: "Ali",
      betragCents: 20000,
      vorschussCents: 0,
      altbuchung: false,
      zuordnungen: [{ forderungId: "f1", betragCents: 20000, text: "Lohn", dealId: "d1" }],
    },
    { ledgerId: "l2", employeeId: "e2", employeeName: "Bekir", betragCents: 15000, vorschussCents: 15000, altbuchung: false, zuordnungen: [] },
  ],
};

describe("GET /api/v1/geld/auszahlung/[id]/zuordnungen", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", authMethod: "api_key", apiKeyAccess: "read" };
    m.laden.mockReset().mockResolvedValue(gruppe);
  });

  it("ohne Anmeldung 401", async () => {
    m.ctx = null;
    expect((await aufruf("l1")).status).toBe(401);
    expect(m.laden).not.toHaveBeenCalled();
  });

  it("liefert die Gruppe im Workspace (auch mit Nur-Lese-Schlüssel)", async () => {
    const r = await aufruf("l2");
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual(gruppe);
    expect(m.laden).toHaveBeenCalledWith("w1", "l2");
  });

  it("Altbuchung kommt mit altbuchung true und ohne Vorschuss durch", async () => {
    const alt = {
      sammelId: null,
      empfaenger: null,
      teile: [{ ledgerId: "l9", employeeId: "e1", employeeName: "Ali", betragCents: 5000, vorschussCents: 0, altbuchung: true, zuordnungen: [] }],
    };
    m.laden.mockResolvedValue(alt);
    const r = await aufruf("l9");
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual(alt);
  });

  it("keine Auszahlung dieses Workspace: 404", async () => {
    m.laden.mockResolvedValue(null);
    const r = await aufruf("fremd");
    expect(r.status).toBe(404);
    expect((await r.json()).error.message).toBe("Diese Auszahlung gibt es nicht.");
  });
});
