import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Fixwelle K1: Portal-Zugang anlegen und Passwort-Link neu ausstellen nur für
 * Menschen per Cookie-Sitzung (wie crew-link). Sonst übernimmt ein Schlüssel
 * per Link ein Mitarbeiterkonto und bucht im Portal Auslagen.
 */
const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  createEmployeeAccount: vi.fn(),
  resetEmployeePassword: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/employee-accounts", () => ({
  createEmployeeAccount: mocks.createEmployeeAccount,
  resetEmployeePassword: mocks.resetEmployeePassword,
}));

import { POST as anlegen } from "./route";
import { POST as zuruecksetzen } from "./reset/route";

const MENSCH = { userId: "u1", workspaceId: "ws1", workspaceRole: "admin" as const, permissions: {}, authMethod: "cookie" as const };
const SCHLUESSEL = { ...MENSCH, authMethod: "api_key" as const, apiKeyAccess: "full" as const, apiKeyGeld: true };
const params = { params: Promise.resolve({ employeeId: "m1" }) };

function anfrage(pfad: string, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost/api/v1/employees/m1/${pfad}`, {
    method: "POST",
    body: JSON.stringify({ username: "ada" }),
    headers: { "content-type": "application/json", ...headers },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createEmployeeAccount.mockResolvedValue({ userId: "u9", username: "ada", setupToken: "tok" });
  mocks.resetEmployeePassword.mockResolvedValue({ setupToken: "tok" });
});

describe("Portal-Zugang und Passwort-Link nur für Menschen", () => {
  it("jeder API-Schlüssel, auch voll mit „Lohn und Geld“: 403, kein Link", async () => {
    mocks.getAuthContext.mockResolvedValue(SCHLUESSEL);
    for (const res of [await anlegen(anfrage("account"), params), await zuruecksetzen(anfrage("account/reset"), params)]) {
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error.message).toBe("Das geht nur in der Oberfläche, nicht per API-Schlüssel.");
      expect(JSON.stringify(body)).not.toContain("tok");
    }
    expect(mocks.createEmployeeAccount).not.toHaveBeenCalled();
    expect(mocks.resetEmployeePassword).not.toHaveBeenCalled();
  });

  it("Sitzung über ein MCP-Werkzeug (Kopf x-crm-mcp-tool): 403", async () => {
    mocks.getAuthContext.mockResolvedValue(MENSCH);
    const kopf = { "x-crm-mcp-tool": "crm_api" };
    expect((await anlegen(anfrage("account", kopf), params)).status).toBe(403);
    expect((await zuruecksetzen(anfrage("account/reset", kopf), params)).status).toBe(403);
    expect(mocks.resetEmployeePassword).not.toHaveBeenCalled();
  });

  it("Mensch per Cookie: wie bisher, mit Link", async () => {
    mocks.getAuthContext.mockResolvedValue(MENSCH);
    const a = await anlegen(anfrage("account"), params);
    expect(a.status).toBe(201);
    expect((await a.json()).data.setupUrl).toContain("passwort-setzen?token=tok");
    const r = await zuruecksetzen(anfrage("account/reset"), params);
    expect(r.status).toBe(200);
    expect((await r.json()).data.setupUrl).toContain("token=tok");
  });
});
