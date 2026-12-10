import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  aendern: vi.fn(),
  loeschen: vi.fn(),
}));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/services/financial", async () => {
  class LedgerGesperrt extends Error {}
  return { LedgerGesperrt, updateEmployeeLedgerEntry: m.aendern, deleteEmployeeLedgerEntry: m.loeschen };
});

const { DELETE, PUT } = await import("./route");
const { LedgerGesperrt } = (await import("@/services/financial")) as unknown as { LedgerGesperrt: new (t: string) => Error };
const params = { params: Promise.resolve({ recordId: "d1", transactionId: "t1" }) };
const req = (method: string, body?: unknown) =>
  new NextRequest("http://x/api/v1/deals/d1/employee-costs/t1", { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe("/api/v1/deals/[recordId]/employee-costs/[transactionId]", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.aendern.mockReset().mockResolvedValue({ id: "t1" });
    m.loeschen.mockReset().mockResolvedValue({ id: "t1" });
  });

  it("Nur-Lese-Schlüssel darf weder ändern noch löschen", async () => {
    m.ctx = { ...m.ctx, authMethod: "api_key", apiKeyAccess: "read" };
    expect((await PUT(req("PUT", { notes: "x" }), params)).status).toBe(403);
    expect((await DELETE(req("DELETE"), params)).status).toBe(403);
    expect(m.aendern).not.toHaveBeenCalled();
    expect(m.loeschen).not.toHaveBeenCalled();
  });

  it("Altzeile im Altsaldo: 409 mit dem Text des Dienstes", async () => {
    const text = "Diese Buchung steckt schon im Altsaldo. Bitte Claude Bescheid sagen, wenn sie falsch ist.";
    m.aendern.mockRejectedValueOnce(new LedgerGesperrt(text));
    const r = await PUT(req("PUT", { amount: 10 }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe(text);
    m.loeschen.mockRejectedValueOnce(new LedgerGesperrt(text));
    expect((await DELETE(req("DELETE"), params)).status).toBe(409);
  });

  it("Mensch ändert und löscht wie bisher", async () => {
    expect((await PUT(req("PUT", { notes: "x" }), params)).status).toBe(200);
    expect((await DELETE(req("DELETE"), params)).status).toBe(200);
  });
});
