import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  createCompanyBooking: vi.fn(),
  listCompanyBookings: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/services/financial", () => ({
  createCompanyBooking: mocks.createCompanyBooking,
  listCompanyBookings: mocks.listCompanyBookings,
}));

function kette(zeilen: unknown[]) {
  const proxy: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(zeilen).then(res, rej);
        }
        return () => proxy;
      },
    },
  );
  return proxy;
}

vi.mock("@/db", () => ({
  db: { select: mocks.select },
}));

import { GeldortBuchungFehler } from "@/lib/geldorte";
import { POST } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue({
    userId: "usr-1",
    workspaceId: "ws-1",
    workspaceRole: "admin",
    permissions: {},
    authMethod: "cookie",
  });
  mocks.select.mockImplementation(() => kette([{ id: "oc-1" }]));
  mocks.createCompanyBooking.mockResolvedValue({ id: "buch-1", paymentMethod: "bank_transfer" });
});

describe("POST /api/v1/financial/bookings", () => {
  it("speichert „ueberweisung“ als bank_transfer", async () => {
    const res = await POST(
      new NextRequest("https://crm.test/api/v1/financial/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "income",
          operatingCompanyId: "oc-1",
          date: "2026-11-06",
          amount: "10",
          paymentMethod: "ueberweisung",
        }),
      }),
    );

    expect(res.status).toBe(201);
    expect(mocks.createCompanyBooking).toHaveBeenCalledWith(
      "ws-1",
      expect.objectContaining({ paymentMethod: "bank_transfer" }),
    );
  });

  const post = (body: Record<string, unknown>) =>
    POST(
      new NextRequest("https://crm.test/api/v1/financial/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operatingCompanyId: "oc-1", date: "2026-12-09", amount: "45.00", ...body }),
      }),
    );

  it("reicht geldortId an Ausgabe und Einnahme durch", async () => {
    expect((await post({ type: "expense", category: "other", geldortId: "ort-bar" })).status).toBe(201);
    expect(mocks.createCompanyBooking).toHaveBeenLastCalledWith(
      "ws-1",
      expect.objectContaining({ type: "expense", amount: "45.00", geldortId: "ort-bar" }),
    );
    expect((await post({ type: "income", geldortId: "ort-bank" })).status).toBe(201);
    expect(mocks.createCompanyBooking).toHaveBeenLastCalledWith(
      "ws-1",
      expect.objectContaining({ type: "income", geldortId: "ort-bank" }),
    );
  });

  it("ohne geldortId bekommt der Dienst das Feld nicht, \"\" wird null", async () => {
    await post({ type: "expense" });
    expect(mocks.createCompanyBooking.mock.calls[0][1]).not.toHaveProperty("geldortId");
    await post({ type: "expense", geldortId: "" });
    expect(mocks.createCompanyBooking.mock.calls[1][1]).toMatchObject({ geldortId: null });
  });

  it("geldortId mit falschem Typ: 400", async () => {
    const res = await post({ type: "expense", geldortId: 42 });
    expect(res.status).toBe(400);
    expect(mocks.createCompanyBooking).not.toHaveBeenCalled();
  });

  it("unbekannter oder stillgelegter Geldort: 400 mit deutschem Text", async () => {
    mocks.createCompanyBooking.mockRejectedValueOnce(new GeldortBuchungFehler("UNBEKANNT"));
    const res = await post({ type: "expense", geldortId: "weg" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "UNBEKANNT", message: "Diesen Geldort gibt es nicht." } });

    mocks.createCompanyBooking.mockRejectedValueOnce(new GeldortBuchungFehler("INAKTIV"));
    const res2 = await post({ type: "income", geldortId: "alt" });
    expect(res2.status).toBe(400);
    expect((await res2.json()).error.code).toBe("INAKTIV");
  });
});

describe("POST /api/v1/financial/bookings mit API-Schlüssel", () => {
  const body = { type: "expense", operatingCompanyId: "oc-1", date: "2026-11-06", amount: "10" };
  const schluessel = (apiKeyAccess: "read" | "full") =>
    mocks.getAuthContext.mockResolvedValue({
      userId: "usr-1",
      workspaceId: "ws-1",
      workspaceRole: "admin",
      permissions: {},
      authMethod: "api_key",
      apiKeyAccess,
    });
  const senden = () =>
    POST(
      new NextRequest("https://crm.test/api/v1/financial/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  it("Nur-Lese-Schlüssel: 403, nichts gebucht", async () => {
    schluessel("read");
    const res = await senden();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toEqual({ code: "FORBIDDEN", message: "Nur-Lese-Schlüssel darf keine Buchungen anlegen." });
    expect(mocks.createCompanyBooking).not.toHaveBeenCalled();
  });

  it("voller Schlüssel bucht", async () => {
    schluessel("full");
    expect((await senden()).status).toBe(201);
    expect(mocks.createCompanyBooking).toHaveBeenCalledTimes(1);
  });
});
