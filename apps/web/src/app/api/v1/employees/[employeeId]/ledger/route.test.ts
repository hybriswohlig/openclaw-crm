import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  anlegen: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/employees", () => ({ getEmployee: async (_ws: string, id: string) => (id === "e1" ? { id } : null) }));
vi.mock("@/services/financial", async () => {
  class AlteLohnerfassungGesperrt extends Error {
    constructor() {
      super("Lohn und Auszahlungen buchst du jetzt in der neuen Oberfläche (Auftrag › Kosten und Geld).");
    }
  }
  return { AlteLohnerfassungGesperrt, createEmployeeLedgerEntry: m.anlegen };
});

const { POST } = await import("./route");
const { AlteLohnerfassungGesperrt } = (await import("@/services/financial")) as unknown as { AlteLohnerfassungGesperrt: new () => Error };
const params = (employeeId = "e1") => ({ params: Promise.resolve({ employeeId }) });
const req = (body: unknown) => new NextRequest("http://x/api/v1/employees/e1/ledger", { method: "POST", body: JSON.stringify(body) });
const zeile = { date: "2026-12-10", kind: "earning", amount: "50" };

describe("POST /api/v1/employees/[employeeId]/ledger", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.anlegen.mockReset().mockResolvedValue({ id: "l1" });
  });

  it("legt an wie bisher (vor dem Start oder Erstattung)", async () => {
    const r = await POST(req({ ...zeile, kind: "reimbursement" }), params());
    expect(r.status).toBe(201);
    expect(m.anlegen).toHaveBeenCalledWith("w1", expect.objectContaining({ employeeId: "e1", kind: "reimbursement", amount: "50" }));
  });

  it("nach dem Start: Lohn oder Auszahlung 409 mit Hinweis auf die neue Oberfläche", async () => {
    m.anlegen.mockRejectedValueOnce(new AlteLohnerfassungGesperrt());
    const r = await POST(req(zeile), params());
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe("Lohn und Auszahlungen buchst du jetzt in der neuen Oberfläche (Auftrag › Kosten und Geld).");
  });

  it("deutsche Texte bei falscher Eingabe", async () => {
    expect((await (await POST(req({ kind: "earning" }), params())).json()).error.message).toBe("Datum und Betrag fehlen.");
    expect((await (await POST(req({ ...zeile, kind: "geschenk" }), params())).json()).error.message).toBe("Diese Art gibt es nicht.");
    expect((await (await POST(req({ ...zeile, paymentMethod: "scheck" }), params())).json()).error.message).toBe("Diese Zahlungsart gibt es nicht.");
    expect((await (await POST(req(zeile), params("fremd"))).json()).error.message).toBe("Diese Person gibt es nicht.");
  });

  it("fremde Person 404", async () => {
    expect((await POST(req(zeile), params("fremd"))).status).toBe(404);
    expect(m.anlegen).not.toHaveBeenCalled();
  });
});
