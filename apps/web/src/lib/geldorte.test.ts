import { describe, expect, it } from "vitest";
import { UMBUCHUNG_MAX_CENTS, bestandCents, pruefeUmbuchung, zahlendeFirmaMitGeldort, zahlwegText } from "./geldorte";

const ort = { id: "k", startbestandCents: 10000, startDatum: "2026-12-01" };

describe("bestandCents", () => {
  it("Start plus Zugänge minus Abgänge ab Startdatum", () => {
    expect(bestandCents(ort, [
      { datum: "2026-12-01", betragCents: 5000, vonGeldortId: null, nachGeldortId: "k" },
      { datum: "2026-12-02", betragCents: 2000, vonGeldortId: "k", nachGeldortId: "b" },
      { datum: "2026-11-30", betragCents: 9999, vonGeldortId: null, nachGeldortId: "k" },
      { datum: "2026-12-03", betragCents: 700, vonGeldortId: "b", nachGeldortId: "x" },
    ])).toBe(13000);
  });
  it("kann negativ werden (Inhaber)", () => {
    expect(bestandCents({ ...ort, startbestandCents: 0 }, [{ datum: "2026-12-05", betragCents: 4500, vonGeldortId: "k", nachGeldortId: null }])).toBe(-4500);
  });
});

it("zahlwegText", () => {
  expect(zahlwegText("bank")).toBe("Überweisung");
  expect(zahlwegText("bar")).toBe("bar");
  expect(zahlwegText("person")).toBe("bar");
  expect(zahlwegText("fremdkonto")).toBe("Überweisung");
  expect(zahlwegText("paypal")).toBe("PayPal");
  expect(zahlwegText("inhaber")).toBe("privat ausgelegt");
});

describe("pruefeUmbuchung", () => {
  const orte = [
    { id: "barK", firmaId: "K", aktiv: true },
    { id: "bankK", firmaId: "K", aktiv: true },
    { id: "bankC", firmaId: "C", aktiv: true },
    { id: "altK", firmaId: "K", aktiv: false },
  ];
  const gut = { betragCents: 5000, vonGeldortId: "barK", nachGeldortId: "bankK", art: "einzahlung" as const };

  it("gültige Umbuchung, auch mit nur einem Ort", () => {
    expect(pruefeUmbuchung(gut, orte)).toBeNull();
    expect(pruefeUmbuchung({ ...gut, vonGeldortId: null }, orte)).toBeNull();
    expect(pruefeUmbuchung({ ...gut, nachGeldortId: null }, orte)).toBeNull();
  });
  it("Betrag 0, negativ, mit Bruchteil oder zu groß", () => {
    expect(pruefeUmbuchung({ ...gut, betragCents: 0 }, orte)).toBe("BETRAG_UNGUELTIG");
    expect(pruefeUmbuchung({ ...gut, betragCents: -100 }, orte)).toBe("BETRAG_UNGUELTIG");
    expect(pruefeUmbuchung({ ...gut, betragCents: 12.5 }, orte)).toBe("BETRAG_UNGUELTIG");
    expect(pruefeUmbuchung({ ...gut, betragCents: Number.NaN }, orte)).toBe("BETRAG_UNGUELTIG");
    expect(pruefeUmbuchung({ ...gut, betragCents: UMBUCHUNG_MAX_CENTS + 1 }, orte)).toBe("BETRAG_UNGUELTIG");
    expect(pruefeUmbuchung({ ...gut, betragCents: UMBUCHUNG_MAX_CENTS }, orte)).toBeNull();
  });
  it("kein Ort", () => {
    expect(pruefeUmbuchung({ ...gut, vonGeldortId: null, nachGeldortId: null }, orte)).toBe("ORT_FEHLT");
  });
  it("gleiche Orte", () => {
    expect(pruefeUmbuchung({ ...gut, nachGeldortId: "barK" }, orte)).toBe("ORTE_GLEICH");
  });
  it("unbekannter Ort", () => {
    expect(pruefeUmbuchung({ ...gut, nachGeldortId: "fremd" }, orte)).toBe("ORT_UNBEKANNT");
    expect(pruefeUmbuchung({ ...gut, vonGeldortId: null, nachGeldortId: "fremd" }, orte)).toBe("ORT_UNBEKANNT");
  });
  it("inaktiver Ort, egal auf welcher Seite", () => {
    expect(pruefeUmbuchung({ ...gut, nachGeldortId: "altK" }, orte)).toBe("ORT_INAKTIV");
    expect(pruefeUmbuchung({ ...gut, vonGeldortId: "altK" }, orte)).toBe("ORT_INAKTIV");
  });
  it("Bargeldabgabe darf von einem stillgelegten Ort kommen, das Ziel muss aktiv sein", () => {
    const abgabe = { betragCents: 5000, vonGeldortId: "altK", nachGeldortId: "barK", art: "abgabe" as const };
    expect(pruefeUmbuchung(abgabe, orte)).toBeNull();
    expect(pruefeUmbuchung({ ...abgabe, vonGeldortId: "barK", nachGeldortId: "altK" }, orte)).toBe("ORT_INAKTIV");
    expect(pruefeUmbuchung({ ...abgabe, art: "sonstiges" }, orte)).toBe("ORT_INAKTIV");
    expect(pruefeUmbuchung({ ...abgabe, art: "einzahlung" }, orte)).toBe("ORT_INAKTIV");
  });
  it("firmenausgleich nur zwischen verschiedenen Firmen und mit zwei Orten", () => {
    expect(pruefeUmbuchung({ ...gut, art: "firmenausgleich" }, orte)).toBe("AUSGLEICH_GLEICHE_FIRMA");
    expect(pruefeUmbuchung({ ...gut, art: "firmenausgleich", nachGeldortId: "bankC" }, orte)).toBeNull();
    expect(pruefeUmbuchung({ ...gut, art: "firmenausgleich", nachGeldortId: null }, orte)).toBe("ORT_FEHLT");
  });
  it("storno und unbekannte Arten kommen nicht von außen", () => {
    expect(pruefeUmbuchung({ ...gut, art: "storno" }, orte)).toBe("ART_UNGUELTIG");
    expect(pruefeUmbuchung({ ...gut, art: "quatsch" as never }, orte)).toBe("ART_UNGUELTIG");
  });
});

describe("zahlendeFirmaMitGeldort", () => {
  it("leer: Firma des Geldorts nur, wenn sie von der Firma der Ausgabe abweicht", () => {
    expect(zahlendeFirmaMitGeldort({ firmaId: "K", zahlendeFirmaId: null, geldortFirmaId: "C" })).toEqual({ ok: true, zahlendeFirmaId: "C" });
    expect(zahlendeFirmaMitGeldort({ firmaId: "K", zahlendeFirmaId: undefined, geldortFirmaId: "K" })).toEqual({ ok: true, zahlendeFirmaId: null });
    expect(zahlendeFirmaMitGeldort({ firmaId: null, zahlendeFirmaId: null, geldortFirmaId: "K" })).toEqual({ ok: true, zahlendeFirmaId: "K" });
  });
  it("gesetzt: muss zur Firma des Geldorts passen", () => {
    expect(zahlendeFirmaMitGeldort({ firmaId: "K", zahlendeFirmaId: "C", geldortFirmaId: "C" })).toEqual({ ok: true, zahlendeFirmaId: "C" });
    expect(zahlendeFirmaMitGeldort({ firmaId: "K", zahlendeFirmaId: "C", geldortFirmaId: "K" })).toEqual({ ok: false });
  });
});
