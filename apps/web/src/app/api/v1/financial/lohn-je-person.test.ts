import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Fixwelle W2: Übersicht, Firmendetails und Gewinn je Auftrag ohne Lohn je
 * Person und ohne Privates für Schlüssel ohne „Lohn und Geld“. Summen bleiben,
 * Cookie-Sitzungen und Schlüssel mit Scope unverändert.
 */
const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  getFinancialOverview: vi.fn(),
  getIncomeSeries: vi.fn(),
  getCompanyDetails: vi.fn(),
  getProfitSummary: vi.fn(),
  dealImWorkspace: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/financial", () => ({
  getFinancialOverview: mocks.getFinancialOverview,
  getIncomeSeries: mocks.getIncomeSeries,
  getCompanyDetails: mocks.getCompanyDetails,
  getProfitSummary: mocks.getProfitSummary,
}));
vi.mock("@/lib/kalkulation-versionen-antwort", () => ({ dealImWorkspace: mocks.dealImWorkspace }));

import { GET as uebersicht } from "./overview/route";
import { GET as details } from "./companies/[companyId]/details/route";
import { GET as gewinn } from "../deals/[recordId]/profit/route";

const MENSCH = { userId: "u1", workspaceId: "ws1", workspaceRole: "admin" as const, permissions: {}, authMethod: "cookie" as const };
const OHNE = { ...MENSCH, authMethod: "api_key" as const, apiKeyAccess: "read" as const, apiKeyGeld: false };
const MIT = { ...OHNE, apiKeyGeld: true };

const UEBERSICHT = {
  summary: { totalEmployeeCosts: 300, totalPrivateEinlagen: 50 },
  employeeBalances: [{ name: "Ada", total: 300 }],
  companyBreakdown: [{ companyId: "c1", employeeCosts: 300 }],
  privateTransactions: [{ id: "p1", fromPartner: "Dario", amount: 50 }],
};
const DETAILS = {
  summary: { employeeCosts: 300 },
  employeeCostsByPerson: [{ employeeName: "Ada", total: 300 }],
  employeeEntries: [{ id: "l1", employeeName: "Ada", amount: 300 }],
  privateEntries: [{ id: "p1", amount: 50 }],
  crossSubsidyInEntries: [
    { id: "x1", kind: "expense", label: "Diesel" },
    { id: "x2", kind: "employee", label: "Ada (Lohn)" },
  ],
};
const GEWINN = { revenue: 1000, costs: { employees: { total: 300, byPerson: [{ name: "Ada", total: 300 }] }, total: 300 }, profit: 700 };

const get = (pfad: string) => new NextRequest(`http://localhost${pfad}`);
async function daten(res: Response) {
  expect(res.status).toBe(200);
  return (await res.json()).data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getFinancialOverview.mockResolvedValue(UEBERSICHT);
  mocks.getIncomeSeries.mockResolvedValue([1, 2]);
  mocks.getCompanyDetails.mockResolvedValue(DETAILS);
  mocks.getProfitSummary.mockResolvedValue(GEWINN);
  mocks.dealImWorkspace.mockResolvedValue(true);
});

describe("Lohn je Person und Privates nur mit „Lohn und Geld“", () => {
  it("Schlüssel ohne Scope: Felder fehlen, Summen bleiben", async () => {
    mocks.getAuthContext.mockResolvedValue(OHNE);
    const u = await daten(await uebersicht(get("/api/v1/financial/overview?series=3")));
    expect(u).toEqual({ summary: UEBERSICHT.summary, companyBreakdown: UEBERSICHT.companyBreakdown, series: [1, 2] });
    const d = await daten(await details(get("/api/v1/financial/companies/c1/details"), { params: Promise.resolve({ companyId: "c1" }) }));
    expect(d).toEqual({ summary: DETAILS.summary, crossSubsidyInEntries: [{ id: "x1", kind: "expense", label: "Diesel" }] });
    const g = await daten(await gewinn(get("/api/v1/deals/d1/profit"), { params: Promise.resolve({ recordId: "d1" }) }));
    expect(g.costs.employees).toEqual({ total: 300 });
    expect(JSON.stringify([u, d, g])).not.toContain("Ada");
    expect(JSON.stringify([u, d])).not.toContain("Dario");
  });

  it("Schlüssel mit Scope und Cookie-Sitzung: alles wie bisher", async () => {
    for (const ctx of [MIT, MENSCH]) {
      mocks.getAuthContext.mockResolvedValue(ctx);
      expect(await daten(await uebersicht(get("/api/v1/financial/overview")))).toEqual(UEBERSICHT);
      expect(await daten(await details(get("/api/v1/financial/companies/c1/details"), { params: Promise.resolve({ companyId: "c1" }) }))).toEqual(DETAILS);
      expect(await daten(await gewinn(get("/api/v1/deals/d1/profit"), { params: Promise.resolve({ recordId: "d1" }) }))).toEqual(GEWINN);
    }
  });
});
