import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getEmployeeDetailExtras: vi.fn(),
  offeneForderungen: vi.fn(),
  select: vi.fn(() => {
    throw new Error("keine Abfrage erwartet");
  }),
}));

vi.mock("@/db", () => ({ db: { select: mocks.select } }));
vi.mock("./employees", () => ({ getEmployeeDetailExtras: mocks.getEmployeeDetailExtras }));
vi.mock("./auszahlung", () => ({ offeneForderungen: mocks.offeneForderungen }));

import { ladeKonto } from "./mitarbeiter-konto";

beforeEach(() => vi.clearAllMocks());

describe("ladeKonto", () => {
  it("Person aus einem anderen Workspace → null, keine weitere Abfrage", async () => {
    mocks.getEmployeeDetailExtras.mockResolvedValue(null);
    expect(await ladeKonto("ws_1", "fremd")).toBeNull();
    expect(mocks.getEmployeeDetailExtras).toHaveBeenCalledWith("ws_1", "fremd");
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.offeneForderungen).not.toHaveBeenCalled();
  });

  it("ohne Buchungen: leeres Konto, Saldo 0", async () => {
    mocks.getEmployeeDetailExtras.mockResolvedValue({ ledger: [], saldoByCompany: [], saldoTotal: 0 });
    expect(await ladeKonto("ws_1", "e1")).toEqual({ salden: [], gesamtCents: 0, zeilen: [] });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it("Forderung ohne gespeicherte Firma: offener Rest unbekannt (null), keine Suche in den offenen Forderungen", async () => {
    mocks.getEmployeeDetailExtras.mockResolvedValue({
      ledger: [
        {
          id: "l1",
          date: "2026-12-01",
          kind: "earning",
          amount: 120,
          description: "Lohn",
          notes: null,
          dealRecordId: null,
          dealName: null,
          operatingCompanyId: null,
          operatingCompanyName: "",
          paymentMethod: null,
        },
      ],
      saldoByCompany: [],
      saldoTotal: 120,
    });
    const zusatz = [{ id: "l1", quelle: "lohn", storniertVonId: null, geldortId: null, erhaltenUeberEmployeeId: null, gespeicherteFirmaId: null }];
    mocks.select.mockImplementationOnce((() => ({ from: () => ({ where: () => Promise.resolve(zusatz) }) })) as never);
    const konto = await ladeKonto("ws_1", "e1");
    expect(konto?.zeilen[0]).toMatchObject({ quelle: "lohn", betragCents: 12000, offenCents: null });
    expect(mocks.offeneForderungen).not.toHaveBeenCalled();
  });
});
