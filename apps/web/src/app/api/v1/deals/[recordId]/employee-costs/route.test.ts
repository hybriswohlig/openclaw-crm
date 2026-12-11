import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  imWs: true,
  liste: vi.fn(),
  anlegen: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: async () => m.imWs,
}));
vi.mock("@/services/financial", async () => {
  class AlteLohnerfassungGesperrt extends Error {
    constructor() {
      super("Lohn und Auszahlungen buchst du jetzt in der neuen Oberfläche (Auftrag › Kosten und Geld).");
    }
  }
  return { AlteLohnerfassungGesperrt, listDealEmployeeLedger: m.liste, createEmployeeLedgerEntry: m.anlegen };
});

const { GET, POST } = await import("./route");
const { AlteLohnerfassungGesperrt } = (await import("@/services/financial")) as unknown as { AlteLohnerfassungGesperrt: new () => Error };
const params = { params: Promise.resolve({ recordId: "d1" }) };
const req = (method: string, body?: unknown) =>
  new NextRequest("http://x/api/v1/deals/d1/employee-costs", { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe("/api/v1/deals/[recordId]/employee-costs", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.imWs = true;
    m.liste.mockReset().mockResolvedValue([{ id: "l1" }]);
    m.anlegen.mockReset().mockResolvedValue({ id: "l2" });
  });

  it("GET nur für Aufträge dieses Workspace", async () => {
    const r = await GET(req("GET"), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data).toEqual([{ id: "l1" }]);
    m.imWs = false;
    const fremd = await GET(req("GET"), params);
    expect(fremd.status).toBe(404);
    expect((await fremd.json()).error.message).toBe("Auftrag nicht gefunden.");
    expect(m.liste).toHaveBeenCalledTimes(1);
  });

  it("POST: deutsche Texte bei falscher Eingabe", async () => {
    const text = async (b: unknown) => (await (await POST(req("POST", b), params)).json()).error.message;
    expect(await text({ date: "2026-12-10", kind: "earning", amount: 5 })).toBe("Bitte wähle eine Person.");
    expect(await text({ employeeId: "e1", kind: "earning" })).toBe("Datum und Betrag fehlen.");
    expect(await text({ employeeId: "e1", date: "2026-12-10", kind: "geschenk", amount: 5 })).toBe("Diese Art gibt es nicht.");
    expect(await text({ employeeId: "e1", date: "2026-12-10", kind: "earning", amount: 5, paymentMethod: "scheck" })).toBe("Diese Zahlungsart gibt es nicht.");
  });

  it("POST nach dem Start: Lohn 409, Sachbezug geht", async () => {
    m.anlegen.mockRejectedValueOnce(new AlteLohnerfassungGesperrt());
    const r = await POST(req("POST", { employeeId: "e1", date: "2026-12-10", kind: "earning", amount: 80 }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe("Lohn und Auszahlungen buchst du jetzt in der neuen Oberfläche (Auftrag › Kosten und Geld).");
    const ok = await POST(req("POST", { employeeId: "e1", date: "2026-12-10", kind: "in_kind", amount: 20 }), params);
    expect(ok.status).toBe(201);
    expect(m.anlegen).toHaveBeenLastCalledWith("w1", expect.objectContaining({ dealRecordId: "d1", kind: "in_kind", amount: "20" }));
  });
});
