import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  listEmployees: vi.fn(),
  createEmployee: vi.fn(),
  getEmployee: vi.fn(),
  updateEmployee: vi.fn(),
  deleteEmployee: vi.fn(),
  getEmployeeContracts: vi.fn(),
  getEmployeeDetailExtras: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/employees", () => ({
  listEmployees: mocks.listEmployees,
  createEmployee: mocks.createEmployee,
  getEmployee: mocks.getEmployee,
  updateEmployee: mocks.updateEmployee,
  deleteEmployee: mocks.deleteEmployee,
  getEmployeeContracts: mocks.getEmployeeContracts,
  getEmployeeDetailExtras: mocks.getEmployeeDetailExtras,
}));

import { GET, POST } from "./route";
import { PATCH } from "./[employeeId]/route";

const CTX = { userId: "usr_1", workspaceId: "ws_1", workspaceRole: "admin" as const, authMethod: "cookie" as const };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue(CTX);
  mocks.createEmployee.mockResolvedValue({ id: "e1", hourlyRate: "20.50" });
  mocks.updateEmployee.mockResolvedValue({ id: "e1", hourlyRate: "18.50" });
});

const post = (body: unknown) =>
  new NextRequest("http://localhost/api/v1/employees", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const patch = (body: unknown) =>
  new NextRequest("http://localhost/api/v1/employees/e1", {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

describe("hourlyRate an den alten Mitarbeiter-Routen", () => {
  it("POST ungültig → 400, nichts angelegt", async () => {
    const res = await POST(post({ name: "Ada", hourlyRate: "x" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "BAD_REQUEST", message: "hourlyRate ungültig (1 bis 200 € je Stunde)" } });
    expect(mocks.createEmployee).not.toHaveBeenCalled();
  });

  it("POST „20,5“ geht an den Dienst", async () => {
    const res = await POST(post({ name: "Ada", hourlyRate: "20,5" }));
    expect(res.status).toBe(201);
    expect(mocks.createEmployee).toHaveBeenCalledWith("ws_1", expect.objectContaining({ hourlyRate: "20,5", name: "Ada" }));
  });

  it("POST ohne Satz bleibt bei der alten Meldung", async () => {
    const res = await POST(post({ name: "Ada" }));
    expect((await res.json()).error.message).toBe("hourlyRate is required and must be a number");
    expect(mocks.createEmployee).not.toHaveBeenCalled();
  });

  it("PATCH ungültig → 400, nichts geschrieben", async () => {
    const res = await PATCH(patch({ hourlyRate: "abc" }), { params: Promise.resolve({ employeeId: "e1" }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("hourlyRate ungültig (1 bis 200 € je Stunde)");
    expect(mocks.updateEmployee).not.toHaveBeenCalled();
  });

  it("Review M7: 0 € und zu große Sätze → 400 an POST und PATCH", async () => {
    for (const hourlyRate of [0, "0", "200,01", 30000000]) {
      expect((await POST(post({ name: "Ada", hourlyRate }))).status).toBe(400);
      expect((await PATCH(patch({ hourlyRate }), { params: Promise.resolve({ employeeId: "e1" }) })).status).toBe(400);
    }
    expect(mocks.createEmployee).not.toHaveBeenCalled();
    expect(mocks.updateEmployee).not.toHaveBeenCalled();
    expect((await POST(post({ name: "Ada", hourlyRate: "200" }))).status).toBe(201);
  });
});

describe("GET /api/v1/employees: Saldo je Person nur mit „Lohn und Geld“", () => {
  const ZEILE = { id: "e1", name: "Ada", hourlyRate: "20.00", saldoTotal: 340, hasAccount: true };
  const get = () => new NextRequest("http://localhost/api/v1/employees");

  it("Schlüssel ohne Scope: Liste ohne saldoTotal, sonst gleich", async () => {
    mocks.listEmployees.mockResolvedValue([ZEILE]);
    mocks.getAuthContext.mockResolvedValue({ ...CTX, authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: false });
    const body = await (await GET(get())).json();
    expect(body.data).toEqual([{ id: "e1", name: "Ada", hourlyRate: "20.00", hasAccount: true }]);
  });

  it("Schlüssel mit Scope und Cookie-Sitzung: mit saldoTotal", async () => {
    mocks.listEmployees.mockResolvedValue([ZEILE]);
    mocks.getAuthContext.mockResolvedValue({ ...CTX, authMethod: "api_key", apiKeyAccess: "read", apiKeyGeld: true });
    expect((await (await GET(get())).json()).data).toEqual([ZEILE]);
    mocks.getAuthContext.mockResolvedValue(CTX);
    expect((await (await GET(get())).json()).data).toEqual([ZEILE]);
  });
});

describe("Fixwelle W3: Lohnsätze per Schlüssel nur mit „Lohn und Geld“", () => {
  const OHNE = { ...CTX, authMethod: "api_key" as const, apiKeyAccess: "full" as const, apiKeyGeld: false };
  const MIT = { ...OHNE, apiKeyGeld: true };
  const ZEILE = { id: "e1", name: "Ada", phone: "1", hourlyRate: "18.50", rateWorkCents: 1850, rateDriveCents: 1500, lohnart: "stunden", pauschaleCents: null, active: true };
  const TEXT =
    "Lohnsätze, Lohnart und Pauschale ändert ein API-Schlüssel nur mit „Lohn und Geld“. Setze am Schlüssel den Haken „Lohn und Geld“ (Einstellungen › API-Schlüssel).";
  const p = { params: Promise.resolve({ employeeId: "e1" }) };

  it("ohne Scope: jedes Lohnfeld im Body 403, nichts geschrieben", async () => {
    mocks.getAuthContext.mockResolvedValue(OHNE);
    for (const body of [
      { hourlyRate: "50" },
      { name: "Ada", hourlyRate: 20 },
      { rateWorkCents: 20000 },
      { rateDriveCents: 9000 },
      { lohnart: "pauschale" },
      { pauschaleCents: 50000 },
      { hourlyRate: null },
    ]) {
      const res = await PATCH(patch(body), p);
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect((await res.json()).error.message).toBe(TEXT);
    }
    expect(mocks.updateEmployee).not.toHaveBeenCalled();
  });

  it("ohne Scope: Stammdaten ändern geht, Antwort ohne Lohnfelder (auch bei leerem Body)", async () => {
    mocks.getAuthContext.mockResolvedValue(OHNE);
    mocks.updateEmployee.mockResolvedValue(ZEILE);
    for (const body of [{ name: "Ada K." }, {}]) {
      const res = await PATCH(patch(body), p);
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual({ id: "e1", name: "Ada", phone: "1", active: true });
    }
  });

  it("mit Scope und Cookie: Satz ändern wie bisher, volle Antwort", async () => {
    for (const ctx of [MIT, CTX]) {
      mocks.getAuthContext.mockResolvedValue(ctx);
      mocks.updateEmployee.mockResolvedValue(ZEILE);
      const res = await PATCH(patch({ hourlyRate: "18,50" }), p);
      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual(ZEILE);
    }
  });

  it("POST bleibt frei (Satz ist Pflicht beim Anlegen), Antwort ohne Scope ohne Lohnfelder", async () => {
    mocks.getAuthContext.mockResolvedValue(OHNE);
    mocks.createEmployee.mockResolvedValue(ZEILE);
    const res = await POST(post({ name: "Ada", hourlyRate: "18,50" }));
    expect(res.status).toBe(201);
    expect((await res.json()).data).toEqual({ id: "e1", name: "Ada", phone: "1", active: true });
    mocks.getAuthContext.mockResolvedValue(MIT);
    expect((await (await POST(post({ name: "Ada", hourlyRate: "18,50" }))).json()).data).toEqual(ZEILE);
  });
});
