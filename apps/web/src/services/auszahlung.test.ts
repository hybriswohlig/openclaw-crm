import { describe, expect, it, vi } from "vitest";

/** Prüfungen, die vor jedem Datenbankzugriff greifen (DB-Fälle in auszahlung.db.test.ts). */
const m = vi.hoisted(() => ({ dbBenutzt: vi.fn(), ort: vi.fn() }));
vi.mock("@/db", () => ({
  db: new Proxy(
    {},
    {
      get: () => {
        m.dbBenutzt();
        throw new Error("Datenbank darf hier nicht benutzt werden");
      },
    }
  ),
}));
vi.mock("./geldorte", () => ({ geldortImWorkspace: m.ort }));

const { AuszahlungFehler, auszahlungBuchen, sammelAuszahlungBuchen } = await import("./auszahlung");

const e = { employeeId: "e1", firmaId: "f1", betragCents: 100, datum: "2026-12-05", geldortId: "g1" };
const s = { empfaengerEmployeeId: "e1", firmaId: "f1", datum: "2026-12-05", geldortId: "g1" };

describe("auszahlung: Prüfung vor der Buchung", () => {
  it("Betrag muss ganze Cent über 0 sein", async () => {
    for (const betragCents of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_000_000_000]) {
      await expect(auszahlungBuchen("w1", { ...e, betragCents }, null)).rejects.toMatchObject({ code: "BETRAG_UNGUELTIG" });
    }
  });

  it("Sammel: leere, doppelte oder nicht positive Teile", async () => {
    const faelle = [
      [],
      [{ employeeId: "e2", betragCents: 0 }],
      [{ employeeId: "e2", betragCents: 1 }, { employeeId: "e2", betragCents: 2 }],
      [{ employeeId: "", betragCents: 1 }],
    ];
    for (const teile of faelle) {
      await expect(sammelAuszahlungBuchen("w1", { ...s, teile }, null)).rejects.toBeInstanceOf(AuszahlungFehler);
      await expect(sammelAuszahlungBuchen("w1", { ...s, teile }, null)).rejects.toMatchObject({ code: "TEILE_UNGUELTIG" });
    }
  });

  it("Geldort unbekannt oder stillgelegt", async () => {
    m.ort.mockResolvedValueOnce(null);
    await expect(auszahlungBuchen("w1", e, null)).rejects.toMatchObject({ code: "GELDORT_UNBEKANNT" });
    m.ort.mockResolvedValueOnce({ id: "g1", aktiv: false, operatingCompanyId: "f1", art: "bar" });
    await expect(sammelAuszahlungBuchen("w1", { ...s, teile: [{ employeeId: "e2", betragCents: 1 }] }, null)).rejects.toMatchObject({ code: "GELDORT_INAKTIV" });
    expect(m.ort).toHaveBeenCalledWith("w1", "g1");
    expect(m.dbBenutzt).not.toHaveBeenCalled();
  });
});
