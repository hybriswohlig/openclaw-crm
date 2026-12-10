import { describe, expect, it, vi } from "vitest";

/** Prüfungen, die vor jedem Datenbankzugriff greifen (DB-Fälle in auszahlung.db.test.ts). */
const m = vi.hoisted(() => ({ dbBenutzt: vi.fn(), ort: vi.fn(), start: vi.fn(async () => {}) }));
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
vi.mock("./geldorte", () => ({ geldortImWorkspace: m.ort, startPruefen: m.start }));

const { AuszahlungFehler, auszahlungBuchen, forderungText, sammelAuszahlungBuchen } = await import("./auszahlung");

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

  it("vor dem Start zählt der Start, nicht der unbekannte Geldort", async () => {
    const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
    m.ort.mockClear();
    m.start.mockRejectedValueOnce(new LohnNichtEingerichtet()).mockRejectedValueOnce(new LohnNichtEingerichtet());
    await expect(auszahlungBuchen("w1", e, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
    await expect(sammelAuszahlungBuchen("w1", { ...s, teile: [{ employeeId: "e2", betragCents: 1 }] }, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
    expect(m.ort).not.toHaveBeenCalled();
  });
});

describe("forderungText", () => {
  const u = (description: string | null) => forderungText({ kind: "earning", quelle: "uebertrag", description });
  it("Übertrag: Beschreibung mit „Altsaldo“ am Anfang bleibt, wie sie ist", () => {
    expect(u("Altsaldo bis 01.12.2026")).toBe("Altsaldo bis 01.12.2026");
    expect(u("  altsaldo bis 01.12.2026 (zu viel gezahlt) ")).toBe("altsaldo bis 01.12.2026 (zu viel gezahlt)");
    expect(u("ALTSALDO")).toBe("ALTSALDO");
  });
  it("Übertrag: andere Beschreibung bekommt „Altsaldo: “, leere wird „Altsaldo“", () => {
    expect(u("Lohn 2026-11-30")).toBe("Altsaldo: Lohn 2026-11-30");
    expect(u("")).toBe("Altsaldo");
    expect(u("   ")).toBe("Altsaldo");
    expect(u(null)).toBe("Altsaldo");
  });
  it("sonst Beschreibung, ohne Beschreibung Lohn bzw. Auslage", () => {
    expect(forderungText({ kind: "earning", quelle: "lohn", description: "Altsaldo-Lohn" })).toBe("Altsaldo-Lohn");
    expect(forderungText({ kind: "earning", quelle: "lohn", description: null })).toBe("Lohn");
    expect(forderungText({ kind: "reimbursement", quelle: "auslage", description: " " })).toBe("Auslage");
  });
});
