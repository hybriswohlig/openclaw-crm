import { describe, expect, it } from "vitest";
import type { Bewegung } from "./geldorte";
import { EXPORT_SPALTEN, bewegungenCsv, centZuKomma } from "./geld-csv";

const b = (x: Partial<Bewegung>): Bewegung => ({
  id: "b1",
  art: "ausgabe",
  datum: "2026-11-26",
  betragCents: 89000,
  vonGeldortId: "bank",
  nachGeldortId: null,
  firmaId: "k",
  text: "Sixt Iveco",
  dealId: null,
  dealName: null,
  employeeId: null,
  employeeName: null,
  beleg: "K-A-2026-0071",
  sammelId: null,
  umkehr: false,
  umbuchungArt: null,
  storniert: false,
  ...x,
});

const namen = { orte: new Map([["bank", "Bankkonto FINOM"], ["bar", "Barkasse; Kottke"]]), firmen: new Map([["k", "Kottke-Umzüge"]]) };

describe("centZuKomma", () => {
  it("Dezimalkomma, Minus, ohne Tausenderpunkt", () => {
    expect(centZuKomma(89000)).toBe("890,00");
    expect(centZuKomma(-1250)).toBe("-12,50");
    expect(centZuKomma(5)).toBe("0,05");
    expect(centZuKomma(123456789)).toBe("1234567,89");
  });
});

describe("bewegungenCsv", () => {
  it("BOM, Semikolon, Kopfzeile, CRLF", () => {
    const csv = bewegungenCsv([], namen, null);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toBe(`﻿${EXPORT_SPALTEN.join(";")}\r\n`);
  });

  it("Betrag mit Vorzeichen aus Sicht des Filters, Namen statt ids, Datum deutsch", () => {
    const csv = bewegungenCsv(
      [
        b({ anteile: 7 }),
        b({ id: "b2", art: "einnahme", betragCents: 50000, vonGeldortId: null, nachGeldortId: "bank", text: "Meier", dealName: "Umzug Meier", beleg: "K-E-2026-0001" }),
        b({ id: "b3", art: "umbuchung", betragCents: 20000, vonGeldortId: "bar", nachGeldortId: "bank", text: "Einzahlung", beleg: null, umbuchungArt: "einzahlung" }),
        b({ id: "b4", art: "ausgabe", betragCents: 1000, umkehr: true, text: "Storno: Tanken", storniert: false, beleg: null }),
      ],
      namen,
      null,
    );
    const zeilen = csv.replace(/^﻿/, "").trimEnd().split("\r\n");
    expect(zeilen[1]).toBe("26.11.2026;Ausgabe;Sixt Iveco;-890,00;Bankkonto FINOM;;Kottke-Umzüge;aufgeteilt auf 7 Aufträge;;K-A-2026-0071;nein;b1");
    expect(zeilen[2]).toBe("26.11.2026;Einnahme;Meier;500,00;;Bankkonto FINOM;Kottke-Umzüge;Umzug Meier;;K-E-2026-0001;nein;b2");
    // Zwischen zwei Orten ohne Filter: ohne Vorzeichen; Semikolon im Namen gequotet.
    expect(zeilen[3]).toBe('26.11.2026;Umbuchung;Einzahlung;200,00;"Barkasse; Kottke";Bankkonto FINOM;Kottke-Umzüge;;;;nein;b3');
    // Gegenzeile einer Ausgabe fließt zurück: plus.
    expect(zeilen[4].split(";")[3]).toBe("10,00");
    // Mit Filter auf die Bank: Umbuchung hinein ist plus.
    expect(bewegungenCsv([b({ id: "b3", art: "umbuchung", betragCents: 20000, vonGeldortId: "bar", nachGeldortId: "bank" })], namen, "bar").split("\r\n")[1].split(";")[3]).toBe("-200,00");
  });

  it("Formeln werden als Text geschützt", () => {
    const csv = bewegungenCsv([b({ text: "=HYPERLINK(1)" })], namen, null);
    expect(csv).toContain(";'=HYPERLINK(1);");
  });
});
