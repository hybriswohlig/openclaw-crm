import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  ladeUmsatzQuellen: vi.fn(),
  operatingCompanyInWorkspace: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: new Proxy({}, { get(_t, p) { if (p === "then" || typeof p === "symbol") return undefined; throw new Error(`@/db im Test (${String(p)})`); } }),
}));
vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});
vi.mock("@/services/umsatz-quellen", () => ({ ladeUmsatzQuellen: mocks.ladeUmsatzQuellen }));
vi.mock("@/services/customer-portal-config", () => ({
  operatingCompanyInWorkspace: mocks.operatingCompanyInWorkspace,
}));

import { GET } from "./route";

const CTX = { userId: "usr_1", workspaceId: "ws_1", workspaceRole: "admin" as const, authMethod: "cookie" as const };
const ANTWORT = { zeitraum: "90t", firma: null, firmen: [], auftraege: [], vorher: [], stand: "2026-12-11T11:00:00.000Z" };

const get = (query = "") => new NextRequest(`http://localhost/api/v1/umsatz-quellen${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue(CTX);
  mocks.operatingCompanyInWorkspace.mockResolvedValue(true);
  mocks.ladeUmsatzQuellen.mockResolvedValue(ANTWORT);
});

describe("GET /umsatz-quellen", () => {
  it("ohne Anmeldung 401", async () => {
    mocks.getAuthContext.mockResolvedValue(null);
    const res = await GET(get());
    expect(res.status).toBe(401);
    expect(mocks.ladeUmsatzQuellen).not.toHaveBeenCalled();
  });

  it("API-Schlüssel 403, auch als Admin", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...CTX, authMethod: "api_key", apiKeyAccess: "read" });
    const res = await GET(get());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "FORBIDDEN", message: "Nur in der angemeldeten Sitzung." } });
    expect(mocks.ladeUmsatzQuellen).not.toHaveBeenCalled();
  });

  it("Member 403", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...CTX, workspaceRole: "member" });
    const res = await GET(get());
    expect(res.status).toBe(403);
    expect(mocks.ladeUmsatzQuellen).not.toHaveBeenCalled();
    expect(mocks.operatingCompanyInWorkspace).not.toHaveBeenCalled();
  });

  it("unbekannter Zeitraum 400", async () => {
    const res = await GET(get("?zeitraum=7t"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "BAD_REQUEST", message: "Unbekannter Zeitraum." } });
    expect(mocks.ladeUmsatzQuellen).not.toHaveBeenCalled();
  });

  it("fremde Firma 404", async () => {
    mocks.operatingCompanyInWorkspace.mockResolvedValue(false);
    const res = await GET(get("?firma=oc_fremd"));
    expect(res.status).toBe(404);
    expect(mocks.operatingCompanyInWorkspace).toHaveBeenCalledWith("ws_1", "oc_fremd");
    expect(mocks.ladeUmsatzQuellen).not.toHaveBeenCalled();
  });

  it("ohne Parameter: 90 Tage, alle Firmen", async () => {
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: ANTWORT });
    expect(mocks.operatingCompanyInWorkspace).not.toHaveBeenCalled();
    expect(mocks.ladeUmsatzQuellen).toHaveBeenCalledWith("ws_1", "90t", null);
  });

  it("mit Zeitraum und Firma", async () => {
    const res = await GET(get("?zeitraum=jahr&firma=oc_1"));
    expect(res.status).toBe(200);
    expect(mocks.operatingCompanyInWorkspace).toHaveBeenCalledWith("ws_1", "oc_1");
    expect(mocks.ladeUmsatzQuellen).toHaveBeenCalledWith("ws_1", "jahr", "oc_1");
  });
});

describe("GET /umsatz-quellen: nur Mensch (istMensch)", () => {
  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...CTX, ueberMcp: true });
    const res = await GET(get());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "FORBIDDEN", message: "Nur in der angemeldeten Sitzung." } });
    expect(mocks.ladeUmsatzQuellen).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    mocks.getAuthContext.mockResolvedValue(CTX);
    expect((await GET(get())).status).toBe(200);
    expect(mocks.ladeUmsatzQuellen).toHaveBeenCalled();
  });
});
