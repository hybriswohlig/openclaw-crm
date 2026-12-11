import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  updateCompanyBooking: vi.fn(),
  deleteCompanyBooking: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/services/financial", () => ({
  updateCompanyBooking: mocks.updateCompanyBooking,
  deleteCompanyBooking: mocks.deleteCompanyBooking,
}));

vi.mock("@/db", () => ({
  db: { select: vi.fn() },
}));

import { GeldortBuchungFehler } from "@/lib/geldorte";
import { DELETE, PATCH } from "./route";

const WORKSPACE_ID = "ws-1";
const BOOKING_ID = "buch-1";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue({
    userId: "usr-1",
    workspaceId: WORKSPACE_ID,
    workspaceRole: "admin",
    permissions: {},
    authMethod: "cookie",
  });
  mocks.updateCompanyBooking.mockResolvedValue({ id: BOOKING_ID, paymentMethod: "cash" });
});

describe("PATCH /api/v1/financial/bookings/[id]", () => {
  it("speichert „bar“ als cash", async () => {
    const res = await PATCH(
      new NextRequest(`https://crm.test/api/v1/financial/bookings/${BOOKING_ID}?type=income`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paymentMethod: "bar" }),
      }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );

    expect(res.status).toBe(200);
    expect(mocks.updateCompanyBooking).toHaveBeenCalledWith(
      BOOKING_ID,
      "income",
      WORKSPACE_ID,
      expect.objectContaining({ paymentMethod: "cash" }),
    );
  });

  const patch = (type: string, body: Record<string, unknown>) =>
    PATCH(
      new NextRequest(`https://crm.test/api/v1/financial/bookings/${BOOKING_ID}?type=${type}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );

  it("reicht geldortId durch, null heißt kein Geldort", async () => {
    expect((await patch("expense", { geldortId: "ort-bar" })).status).toBe(200);
    expect(mocks.updateCompanyBooking).toHaveBeenLastCalledWith(BOOKING_ID, "expense", WORKSPACE_ID, { geldortId: "ort-bar" });
    expect((await patch("income", { geldortId: null })).status).toBe(200);
    expect(mocks.updateCompanyBooking).toHaveBeenLastCalledWith(BOOKING_ID, "income", WORKSPACE_ID, { geldortId: null });
  });

  it("ohne geldortId bleibt der Geldort (Feld fehlt im Patch)", async () => {
    await patch("expense", { description: "Miete" });
    expect(mocks.updateCompanyBooking.mock.calls[0][3]).not.toHaveProperty("geldortId");
  });

  it("geldortId mit falschem Typ: 400", async () => {
    expect((await patch("expense", { geldortId: ["x"] })).status).toBe(400);
    expect(mocks.updateCompanyBooking).not.toHaveBeenCalled();
  });

  it("Fehler aus dem Dienst: 400 bzw. 409 mit deutschem Text", async () => {
    mocks.updateCompanyBooking.mockRejectedValueOnce(new GeldortBuchungFehler("INAKTIV"));
    const res = await patch("expense", { geldortId: "alt" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "INAKTIV", message: "Dieser Geldort ist stillgelegt." } });

    mocks.updateCompanyBooking.mockRejectedValueOnce(new GeldortBuchungFehler("ABGEGEBEN"));
    const res2 = await patch("income", { geldortId: "ort-bank" });
    expect(res2.status).toBe(409);
    expect((await res2.json()).error.code).toBe("ABGEGEBEN");
  });
});

describe("PATCH und DELETE /api/v1/financial/bookings/[id] mit API-Schlüssel", () => {
  const schluessel = (apiKeyAccess: "read" | "full") =>
    mocks.getAuthContext.mockResolvedValue({
      userId: "usr-1",
      workspaceId: WORKSPACE_ID,
      workspaceRole: "admin",
      permissions: {},
      authMethod: "api_key",
      apiKeyAccess,
    });
  const aendern = () =>
    PATCH(
      new NextRequest(`https://crm.test/api/v1/financial/bookings/${BOOKING_ID}?type=expense`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "neu" }),
      }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );
  const loeschen = () =>
    DELETE(new NextRequest(`https://crm.test/api/v1/financial/bookings/${BOOKING_ID}?type=expense`, { method: "DELETE" }), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });

  it("Nur-Lese-Schlüssel: 403 bei Ändern und Löschen, Dienst nicht gerufen", async () => {
    schluessel("read");
    const a = await aendern();
    expect(a.status).toBe(403);
    expect((await a.json()).error.message).toBe("Nur-Lese-Schlüssel darf keine Buchungen ändern.");
    const l = await loeschen();
    expect(l.status).toBe(403);
    expect((await l.json()).error.message).toBe("Nur-Lese-Schlüssel darf keine Buchungen löschen.");
    expect(mocks.updateCompanyBooking).not.toHaveBeenCalled();
    expect(mocks.deleteCompanyBooking).not.toHaveBeenCalled();
  });

  it("voller Schlüssel ändert und löscht", async () => {
    schluessel("full");
    mocks.deleteCompanyBooking.mockResolvedValue({ id: BOOKING_ID });
    expect((await aendern()).status).toBe(200);
    expect((await loeschen()).status).toBe(200);
    expect(mocks.deleteCompanyBooking).toHaveBeenCalledWith(BOOKING_ID, "expense", WORKSPACE_ID);
  });
});

describe("DELETE /api/v1/financial/bookings/[id] für Einnahmen", () => {
  const loeschen = () =>
    DELETE(new NextRequest(`https://crm.test/api/v1/financial/bookings/${BOOKING_ID}?type=income`, { method: "DELETE" }), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });

  it("mit Belegnummer: 409 NUR_STORNO", async () => {
    const { GeldFehler } = await import("@/lib/geld");
    mocks.deleteCompanyBooking.mockRejectedValueOnce(new GeldFehler("NUR_STORNO"));
    const r = await loeschen();
    expect(r.status).toBe(409);
    expect((await r.json()).error).toEqual({
      code: "NUR_STORNO",
      message: "Gestellte Rechnungen und Zahlungen mit Belegnummer werden storniert, nicht gelöscht.",
    });
  });

  it("mit abgegebenem Bargeld: 409 ABGEGEBEN", async () => {
    mocks.deleteCompanyBooking.mockRejectedValueOnce(new GeldortBuchungFehler("ABGEGEBEN"));
    const r = await loeschen();
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe("ABGEGEBEN");
  });

  it("sonst gelöscht", async () => {
    mocks.deleteCompanyBooking.mockResolvedValueOnce({ id: BOOKING_ID });
    expect((await loeschen()).status).toBe(200);
    expect(mocks.deleteCompanyBooking).toHaveBeenCalledWith(BOOKING_ID, "income", WORKSPACE_ID);
  });
});
