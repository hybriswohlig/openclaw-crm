import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GeldortBuchungFehler } from "@/lib/geldorte";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  createExpense: vi.fn(),
  resolveDealOperatingCompany: vi.fn(),
  mitarbeiterImWorkspace: vi.fn(),
  dealImWorkspace: vi.fn(),
  listExpenses: vi.fn(),
}));

vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: mocks.dealImWorkspace,
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/financial", () => ({
  listExpenses: mocks.listExpenses,
  createExpense: mocks.createExpense,
  resolveDealOperatingCompany: mocks.resolveDealOperatingCompany,
}));
vi.mock("@/services/einsatz-personen", () => ({ mitarbeiterImWorkspace: mocks.mitarbeiterImWorkspace }));

import { GET, POST } from "./route";

const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://crm.test/api/v1/deals/deal-1/expenses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ recordId: "deal-1" }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue({ userId: "usr-1", workspaceId: "ws-1", workspaceRole: "admin", permissions: {}, authMethod: "cookie" });
  mocks.resolveDealOperatingCompany.mockResolvedValue("oc-1");
  mocks.createExpense.mockResolvedValue({ id: "exp-1" });
  mocks.mitarbeiterImWorkspace.mockResolvedValue(true);
  mocks.dealImWorkspace.mockResolvedValue(true);
  mocks.listExpenses.mockResolvedValue([]);
});

describe("Ausgaben-Route: Schlüssel und Workspace", () => {
  it("Nur-Lese-Schlüssel darf keine Ausgabe erfassen (403)", async () => {
    mocks.getAuthContext.mockResolvedValueOnce({ userId: "usr-1", workspaceId: "ws-1", workspaceRole: "admin", permissions: {}, authMethod: "api_key", apiKeyAccess: "read" });
    expect((await post({ date: "2026-12-10", amount: "20" })).status).toBe(403);
    expect(mocks.createExpense).not.toHaveBeenCalled();
  });

  it("Deal aus fremdem Workspace: 404, nichts gebucht, nichts gelesen", async () => {
    mocks.dealImWorkspace.mockResolvedValue(false);
    expect((await post({ date: "2026-12-10", amount: "20" })).status).toBe(404);
    expect(mocks.createExpense).not.toHaveBeenCalled();
    expect(mocks.dealImWorkspace).toHaveBeenCalledWith("ws-1", "deal-1");
    const liste = await GET(new NextRequest("https://crm.test/api/v1/deals/deal-1/expenses"), { params: Promise.resolve({ recordId: "deal-1" }) });
    expect(liste.status).toBe(404);
    expect(mocks.listExpenses).not.toHaveBeenCalled();
  });

  it("Nur-Lese-Schlüssel darf weiter lesen", async () => {
    mocks.getAuthContext.mockResolvedValueOnce({ userId: "usr-1", workspaceId: "ws-1", workspaceRole: "admin", permissions: {}, authMethod: "api_key", apiKeyAccess: "read" });
    const liste = await GET(new NextRequest("https://crm.test/api/v1/deals/deal-1/expenses"), { params: Promise.resolve({ recordId: "deal-1" }) });
    expect(liste.status).toBe(200);
  });
});

describe("POST /api/v1/deals/[recordId]/expenses: Geldort", () => {
  it("ohne Felder wie bisher", async () => {
    expect((await post({ date: "2026-12-10", amount: "20" })).status).toBe(201);
    const eingabe = mocks.createExpense.mock.calls[0][2];
    expect(eingabe).not.toHaveProperty("geldortId");
    expect(eingabe).not.toHaveProperty("bezahltVonEmployeeId");
    expect(eingabe).toMatchObject({ payingOperatingCompanyId: null, operatingCompanyId: "oc-1" });
  });

  it("reicht geldortId und bezahltVonEmployeeId durch, Person im Workspace geprüft", async () => {
    await post({ date: "2026-12-10", amount: "20", geldortId: "g-1" });
    expect(mocks.createExpense.mock.calls[0][2]).toMatchObject({ geldortId: "g-1" });
    await post({ date: "2026-12-10", amount: "20", bezahltVonEmployeeId: "e-1" });
    expect(mocks.createExpense.mock.calls[1][2]).toMatchObject({ bezahltVonEmployeeId: "e-1" });
    expect(mocks.mitarbeiterImWorkspace).toHaveBeenCalledWith("ws-1", "e-1");

    mocks.mitarbeiterImWorkspace.mockResolvedValueOnce(false);
    expect((await post({ date: "2026-12-10", amount: "20", bezahltVonEmployeeId: "fremd" })).status).toBe(400);
    expect((await post({ date: "2026-12-10", amount: "20", geldortId: 5 })).status).toBe(400);
    expect(mocks.createExpense).toHaveBeenCalledTimes(2);
  });

  it("Fehler zum Geldort als 400 mit Text", async () => {
    mocks.createExpense.mockRejectedValueOnce(new GeldortBuchungFehler("INAKTIV"));
    const r = await post({ date: "2026-12-10", amount: "20", geldortId: "alt" });
    expect(r.status).toBe(400);
    expect((await r.json()).error.message).toBe("Dieser Geldort ist stillgelegt.");
    mocks.createExpense.mockRejectedValueOnce(new GeldortBuchungFehler("ZAHLENDE_FIRMA"));
    expect((await post({ date: "2026-12-10", amount: "20", geldortId: "g", payingOperatingCompanyId: "x" })).status).toBe(400);
  });
});
