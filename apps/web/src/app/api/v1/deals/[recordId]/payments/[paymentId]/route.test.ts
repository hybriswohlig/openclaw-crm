import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  updatePayment: vi.fn(),
  deletePayment: vi.fn(),
  dealImWorkspace: vi.fn(),
}));

vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: mocks.dealImWorkspace,
}));
vi.mock("@/services/customer-portal-notifications", () => ({ maybeNotifyDepositReceived: async () => {} }));
vi.mock("@/services/nach-zahlung", () => ({ nachZahlung: async () => ({ stufeGesetzt: false }) }));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/services/financial", () => ({
  updatePayment: mocks.updatePayment,
  deletePayment: mocks.deletePayment,
}));

import { DELETE, PUT } from "./route";
import { GeldFehler } from "@/lib/geld";
import { GeldortBuchungFehler } from "@/lib/geldorte";

const WORKSPACE_ID = "ws-1";
const DEAL_ID = "deal-1";
const PAYMENT_ID = "pay-1";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue({
    userId: "usr-1",
    workspaceId: WORKSPACE_ID,
    workspaceRole: "admin",
    permissions: {},
    authMethod: "cookie",
  });
  mocks.updatePayment.mockResolvedValue({ id: PAYMENT_ID, paymentMethod: "cash" });
  mocks.dealImWorkspace.mockResolvedValue(true);
});

const req = (method: "PUT" | "DELETE", body?: unknown) =>
  new NextRequest(`https://crm.test/api/v1/deals/${DEAL_ID}/payments/${PAYMENT_ID}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const params = { params: Promise.resolve({ recordId: DEAL_ID, paymentId: PAYMENT_ID }) };

describe("PUT /api/v1/deals/[recordId]/payments/[paymentId]", () => {
  it("speichert „Bar“ als cash", async () => {
    const res = await PUT(
      new NextRequest(`https://crm.test/api/v1/deals/${DEAL_ID}/payments/${PAYMENT_ID}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paymentMethod: "Bar" }),
      }),
      { params: Promise.resolve({ recordId: DEAL_ID, paymentId: PAYMENT_ID }) },
    );

    expect(res.status).toBe(200);
    expect(mocks.updatePayment).toHaveBeenCalledWith(
      PAYMENT_ID,
      WORKSPACE_ID,
      expect.objectContaining({ paymentMethod: "cash" }),
      { dealRecordId: DEAL_ID, userId: "usr-1" },
    );
  });

  it("Betrag ändern → 409 NUR_KORREKTUR aus dem Dienst", async () => {
    mocks.updatePayment.mockRejectedValue(new GeldFehler("NUR_KORREKTUR"));
    const res = await PUT(req("PUT", { amount: "999" }), params);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("NUR_KORREKTUR");
  });

  it("Zahlung eines anderen Deals → 404", async () => {
    mocks.updatePayment.mockResolvedValue(null);
    expect((await PUT(req("PUT", { notes: "x" }), params)).status).toBe(404);
    mocks.dealImWorkspace.mockResolvedValue(false);
    expect((await PUT(req("PUT", { notes: "x" }), params)).status).toBe(404);
  });

  it("DELETE mit Belegnummer → 409 NUR_STORNO; ohne → gelöscht", async () => {
    mocks.deletePayment.mockRejectedValueOnce(new GeldFehler("NUR_STORNO"));
    const res = await DELETE(req("DELETE"), params);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("NUR_STORNO");
    mocks.deletePayment.mockResolvedValueOnce({ id: PAYMENT_ID, dealRecordId: DEAL_ID });
    expect((await DELETE(req("DELETE"), params)).status).toBe(200);
    expect(mocks.deletePayment).toHaveBeenLastCalledWith(PAYMENT_ID, WORKSPACE_ID, DEAL_ID);
  });

  it("Agent und Nur-Lesen → 403", async () => {
    mocks.getAuthContext.mockResolvedValue({ userId: "u", workspaceId: WORKSPACE_ID, workspaceRole: "admin", authMethod: "api_key" });
    expect((await PUT(req("PUT", { notes: "x" }), params)).status).toBe(403);
    expect((await DELETE(req("DELETE"), params)).status).toBe(403);
  });
});

describe("PUT payments: Geldort", () => {
  it("reicht geldortId durch; ohne Feld nicht", async () => {
    await PUT(req("PUT", { notes: "x" }), params);
    expect(mocks.updatePayment.mock.calls[0][2]).not.toHaveProperty("geldortId");
    await PUT(req("PUT", { geldortId: "g-1" }), params);
    expect(mocks.updatePayment.mock.calls[1][2]).toEqual({ geldortId: "g-1" });
    await PUT(req("PUT", { geldortId: null }), params);
    expect(mocks.updatePayment.mock.calls[2][2]).toEqual({ geldortId: null });
  });

  it("falscher Typ 400, abgegebenes Bargeld 409", async () => {
    expect((await PUT(req("PUT", { geldortId: ["g"] }), params)).status).toBe(400);
    mocks.updatePayment.mockRejectedValueOnce(new GeldortBuchungFehler("ABGEGEBEN"));
    const r = await PUT(req("PUT", { geldortId: "g-2" }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe("ABGEGEBEN");
  });

  it("DELETE einer abgegebenen Barzahlung → 409 ABGEGEBEN mit demselben Text wie PUT", async () => {
    mocks.updatePayment.mockRejectedValueOnce(new GeldortBuchungFehler("ABGEGEBEN"));
    const put = await (await PUT(req("PUT", { geldortId: "g-2" }), params)).json();
    mocks.deletePayment.mockRejectedValueOnce(new GeldortBuchungFehler("ABGEGEBEN"));
    const r = await DELETE(req("DELETE"), params);
    expect(r.status).toBe(409);
    const del = await r.json();
    expect(del.error).toEqual({
      code: "ABGEGEBEN",
      message: "Das Bargeld dieser Zahlung ist schon abgegeben. Storniere zuerst die Abgabe.",
    });
    expect(del.error).toEqual(put.error);
  });

  it("stornierte Zahlung: Geldort ändern 409 mit Text", async () => {
    mocks.updatePayment.mockRejectedValueOnce(new GeldortBuchungFehler("STORNIERT"));
    const r = await PUT(req("PUT", { geldortId: "g-2" }), params);
    expect(r.status).toBe(409);
    expect((await r.json()).error).toEqual({
      code: "STORNIERT",
      message: "Diese Zahlung ist storniert. Der Geldort lässt sich nicht mehr ändern.",
    });
  });
});

describe("PUT/DELETE payments/[paymentId]: nur Mensch, auch nicht über MCP", () => {
  const SITZUNG = { userId: "usr-1", workspaceId: WORKSPACE_ID, workspaceRole: "admin", permissions: {}, authMethod: "cookie" };

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen wie ein API-Schlüssel", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...SITZUNG, ueberMcp: true });
    const put = await PUT(req("PUT", { notes: "x" }), params);
    expect(put.status).toBe(403);
    expect((await put.json()).error.message).toBe("Zahlungen ändert nur ein Mensch.");
    const del = await DELETE(req("DELETE"), params);
    expect(del.status).toBe(403);
    expect((await del.json()).error.message).toBe("Zahlungen ändert nur ein Mensch.");
    expect(mocks.updatePayment).not.toHaveBeenCalled();
    expect(mocks.deletePayment).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    mocks.getAuthContext.mockResolvedValue(SITZUNG);
    mocks.deletePayment.mockResolvedValueOnce({ id: PAYMENT_ID, dealRecordId: DEAL_ID });
    expect((await PUT(req("PUT", { notes: "x" }), params)).status).toBe(200);
    expect((await DELETE(req("DELETE"), params)).status).toBe(200);
    expect(mocks.updatePayment).toHaveBeenCalledTimes(1);
    expect(mocks.deletePayment).toHaveBeenCalledTimes(1);
  });
});

