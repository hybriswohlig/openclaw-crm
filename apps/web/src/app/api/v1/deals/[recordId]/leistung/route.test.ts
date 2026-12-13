import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  leistungDesDeals: vi.fn(),
  setzeLeistung: vi.fn(),
  getObjectBySlug: vi.fn(),
  getRecord: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-utils")>()),
  getAuthContext: m.getAuthContext,
}));
vi.mock("@/services/deal-leistung", () => {
  class LeistungFehler extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return { LeistungFehler, leistungDesDeals: m.leistungDesDeals, setzeLeistung: m.setzeLeistung };
});
vi.mock("@/services/objects", () => ({ getObjectBySlug: m.getObjectBySlug }));
vi.mock("@/services/records", () => ({ getRecord: m.getRecord }));

import { GET, PUT } from "./route";

const NUR_SITZUNG = "Die Leistung lässt sich nur in der angemeldeten Sitzung ändern.";
const SITZUNG = { userId: "usr_1", workspaceId: "ws_1", authMethod: "cookie" };
const params = { params: Promise.resolve({ recordId: "deal_1" }) };
const get = () => GET(new NextRequest("https://crm.test/api/v1/deals/deal_1/leistung"), params);
const put = (body: unknown) =>
  PUT(new NextRequest("https://crm.test/api/v1/deals/deal_1/leistung", { method: "PUT", body: JSON.stringify(body) }), params);

beforeEach(() => {
  vi.clearAllMocks();
  m.getAuthContext.mockResolvedValue(SITZUNG);
  m.getObjectBySlug.mockResolvedValue({ id: "obj_deals" });
  m.getRecord.mockResolvedValue({ id: "deal_1" });
  m.leistungDesDeals.mockResolvedValue({ leistung: "move" });
  m.setzeLeistung.mockResolvedValue({ leistung: "clearance" });
});

describe("/api/v1/deals/:id/leistung", () => {
  it("API-Schlüssel (auch voller Agenten-Schlüssel) darf weder lesen noch setzen", async () => {
    m.getAuthContext.mockResolvedValue({ userId: null, workspaceId: "ws_1", authMethod: "api_key", apiKeyAccess: "full" });
    const lesen = await get();
    expect(lesen.status).toBe(403);
    expect((await lesen.json()).error.message).toBe(NUR_SITZUNG);
    expect((await put({ leistung: "clearance" })).status).toBe(403);
    expect(m.leistungDesDeals).not.toHaveBeenCalled();
    expect(m.setzeLeistung).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird bei GET und PUT abgewiesen", async () => {
    m.getAuthContext.mockResolvedValue({ ...SITZUNG, ueberMcp: true });
    const lesen = await get();
    expect(lesen.status).toBe(403);
    expect((await lesen.json()).error.message).toBe(NUR_SITZUNG);
    const setzen = await put({ leistung: "clearance" });
    expect(setzen.status).toBe(403);
    expect((await setzen.json()).error.message).toBe(NUR_SITZUNG);
    expect(m.leistungDesDeals).not.toHaveBeenCalled();
    expect(m.setzeLeistung).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch", async () => {
    const lesen = await get();
    expect(lesen.status).toBe(200);
    expect((await lesen.json()).data).toEqual({ leistung: "move" });
    expect(m.leistungDesDeals).toHaveBeenCalledWith("ws_1", "deal_1");

    const setzen = await put({ leistung: "clearance" });
    expect(setzen.status).toBe(200);
    expect(m.setzeLeistung).toHaveBeenCalledWith("ws_1", "deal_1", "clearance", "usr_1");
  });
});
