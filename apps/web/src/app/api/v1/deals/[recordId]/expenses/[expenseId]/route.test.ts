import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GeldortBuchungFehler } from "@/lib/geldorte";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  updateExpense: vi.fn(),
  deleteExpense: vi.fn(),
  dealImWorkspace: vi.fn(),
  mitarbeiterImWorkspace: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: mocks.dealImWorkspace,
}));
vi.mock("@/services/financial", () => ({ updateExpense: mocks.updateExpense, deleteExpense: mocks.deleteExpense }));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: mocks.mitarbeiterImWorkspace }));

import { DELETE, PUT } from "./route";

const params = { params: Promise.resolve({ recordId: "deal-1", expenseId: "exp-1" }) };
const req = (method: "PUT" | "DELETE", body?: unknown) =>
  new NextRequest("https://crm.test/api/v1/deals/deal-1/expenses/exp-1", {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const nurLesen = { userId: "usr-1", workspaceId: "ws-1", workspaceRole: "admin", permissions: {}, authMethod: "api_key", apiKeyAccess: "read" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue({ userId: "usr-1", workspaceId: "ws-1", workspaceRole: "admin", permissions: {}, authMethod: "cookie" });
  mocks.updateExpense.mockResolvedValue({ id: "exp-1" });
  mocks.deleteExpense.mockResolvedValue({ id: "exp-1" });
  mocks.dealImWorkspace.mockResolvedValue(true);
  mocks.mitarbeiterImWorkspace.mockResolvedValue(true);
});

describe("PUT/DELETE /api/v1/deals/[recordId]/expenses/[expenseId]", () => {
  it("ändert und löscht im eigenen Workspace", async () => {
    expect((await PUT(req("PUT", { description: "Sprit" }), params)).status).toBe(200);
    expect(mocks.updateExpense).toHaveBeenCalledWith("exp-1", "ws-1", { description: "Sprit" });
    expect((await DELETE(req("DELETE"), params)).status).toBe(200);
    expect(mocks.deleteExpense).toHaveBeenCalledWith("exp-1", "ws-1");
    expect(mocks.dealImWorkspace).toHaveBeenCalledWith("ws-1", "deal-1");
  });

  it("Nur-Lese-Schlüssel: 403, nichts geändert", async () => {
    mocks.getAuthContext.mockResolvedValue(nurLesen);
    expect((await PUT(req("PUT", { description: "x" }), params)).status).toBe(403);
    expect((await DELETE(req("DELETE"), params)).status).toBe(403);
    expect(mocks.updateExpense).not.toHaveBeenCalled();
    expect(mocks.deleteExpense).not.toHaveBeenCalled();
  });

  it("Deal aus fremdem Workspace: 404, nichts geändert", async () => {
    mocks.dealImWorkspace.mockResolvedValue(false);
    expect((await PUT(req("PUT", { description: "x" }), params)).status).toBe(404);
    expect((await DELETE(req("DELETE"), params)).status).toBe(404);
    expect(mocks.updateExpense).not.toHaveBeenCalled();
    expect(mocks.deleteExpense).not.toHaveBeenCalled();
  });

  it("zahlende Firma passt nicht zum Geldort: 400 mit Text", async () => {
    mocks.updateExpense.mockRejectedValueOnce(new GeldortBuchungFehler("ZAHLENDE_FIRMA"));
    const r = await PUT(req("PUT", { payingOperatingCompanyId: "fremd" }), params);
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Die zahlende Firma passt nicht zum Geldort.");
  });
});
