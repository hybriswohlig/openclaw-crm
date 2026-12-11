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

const { DELETE, PATCH } = await import("./route");
const { LedgerGesperrt } = (await import("@/services/financial")) as unknown as { LedgerGesperrt: new (t: string) => Error };
const params = { params: Promise.resolve({ entryId: "l1" }) };
const req = (method: string, body?: unknown) =>
  new NextRequest("http://x/api/v1/employee-ledger/l1", { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe("/api/v1/employee-ledger/[entryId]", () => {
  beforeEach(() => {
    m.ctx = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
    m.aendern.mockReset().mockResolvedValue({ id: "l1" });
    m.loeschen.mockReset().mockResolvedValue({ id: "l1" });
  });

  it("Nur-Lese-Schlüssel darf weder ändern noch löschen", async () => {
    m.ctx = { ...m.ctx, authMethod: "api_key", apiKeyAccess: "read" };
    expect((await PATCH(req("PATCH", { notes: "x" }), params)).status).toBe(403);
    expect((await DELETE(req("DELETE"), params)).status).toBe(403);
    expect(m.aendern).not.toHaveBeenCalled();
    expect(m.loeschen).not.toHaveBeenCalled();
  });

  it("deutsche Texte für falsche Art, Zahlungsart und unbekannte Buchung", async () => {
    const art = await PATCH(req("PATCH", { kind: "geschenk" }), params);
    expect(art.status).toBe(400);
    expect((await art.json()).error.message).toBe("Diese Art gibt es nicht.");
    const weg = await PATCH(req("PATCH", { paymentMethod: "scheck" }), params);
    expect((await weg.json()).error.message).toBe("Diese Zahlungsart gibt es nicht.");
    m.aendern.mockResolvedValueOnce(null);
    const fehlt = await PATCH(req("PATCH", { notes: "x" }), params);
    expect(fehlt.status).toBe(404);
    expect((await fehlt.json()).error.message).toBe("Buchung nicht gefunden.");
    m.loeschen.mockResolvedValueOnce(null);
    const fehltLoeschen = await DELETE(req("DELETE"), params);
    expect(fehltLoeschen.status).toBe(404);
    expect((await fehltLoeschen.json()).error.message).toBe("Buchung nicht gefunden.");
  });

  it("Altzeile im Altsaldo: 409 mit dem Text des Dienstes", async () => {
    const text = "Diese Buchung steckt schon im Altsaldo. Bitte Claude Bescheid sagen, wenn sie falsch ist.";
    m.aendern.mockRejectedValueOnce(new LedgerGesperrt(text));
    const r = await PATCH(req("PATCH", { amount: 10 }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error.message).toBe(text);
    m.loeschen.mockRejectedValueOnce(new LedgerGesperrt(text));
    expect((await DELETE(req("DELETE"), params)).status).toBe(409);
  });

  it("Mensch ändert und löscht wie bisher", async () => {
    expect((await PATCH(req("PATCH", { notes: "x" }), params)).status).toBe(200);
    expect((await DELETE(req("DELETE"), params)).status).toBe(200);
    expect(m.aendern).toHaveBeenCalledWith("l1", "w1", { notes: "x" });
  });
});
