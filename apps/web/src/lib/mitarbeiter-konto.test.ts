import { describe, expect, it } from "vitest";
import { kontoHinweis, kontoMeta, kontoSalden, kontoText, kontoZeileAus, type KontoRoh } from "./mitarbeiter-konto";

const roh = (x: Partial<KontoRoh> = {}): KontoRoh => ({
  id: "l1",
  datum: "2026-12-01",
  kind: "earning",
  betrag: 120,
  quelle: "lohn",
  beschreibung: "Lohn Umzug Meier",
  notiz: null,
  dealId: "d1",
  dealName: "Umzug Meier",
  firmaId: "kottke",
  firmaName: "Kottke",
  zahlungsart: null,
  geldortName: null,
  ueberName: null,
  storniertVonId: null,
  offenCents: undefined,
  ...x,
});

describe("kontoText", () => {
  it("Herkunft, Altsaldo, Storno und Korrektur, Altzeilen nach Art", () => {
    expect(kontoText("lohn", "earning", null)).toBe("Lohn");
    expect(kontoText("uebertrag", "earning", "Übertrag alt")).toBe("Altsaldo");
    expect(kontoText("korrektur", "earning", "Storno: Lohn Umzug Meier")).toBe("Storno");
    expect(kontoText("korrektur", "earning", "Korrektur: Lohn Umzug Meier")).toBe("Korrektur");
    expect(kontoText(null, "in_kind", "Schuhe")).toBe("Sachbezug");
    expect(kontoText("unbekannt", "payment", null)).toBe("Auszahlung");
  });
});

describe("kontoHinweis", () => {
  it("lässt weg, was Text und Auftrag schon sagen", () => {
    expect(kontoHinweis("Lohn", "Lohn Umzug Meier", null, "Umzug Meier")).toBeNull();
    expect(kontoHinweis("Storno", "Storno: Lohn Umzug Meier", null, "Umzug Meier")).toBeNull();
    expect(kontoHinweis("Auszahlung", "Auszahlung", "  ", null)).toBeNull();
    expect(kontoHinweis("Sachbezug", "Arbeitsschuhe", "Größe 44", null)).toBe("Arbeitsschuhe · Größe 44");
    expect(kontoHinweis("Vorschuss", "Vorschuss", "für Miete", null)).toBe("für Miete");
  });
});

describe("kontoZeileAus", () => {
  it("Lohn: plus, offener Rest aus den Forderungen, sonst 0", () => {
    const z = kontoZeileAus(roh({ offenCents: 4000 }));
    expect(z).toMatchObject({ betragCents: 12000, text: "Lohn", hinweis: null, offenCents: 4000, storniert: false, gegenzeile: false });
    expect(kontoZeileAus(roh()).offenCents).toBe(0);
    // Rest nicht zu ermitteln (keine gespeicherte Firma): nicht als bezahlt zeigen.
    expect(kontoZeileAus(roh({ offenCents: null })).offenCents).toBeNull();
    expect(kontoZeileAus(roh({ quelle: "spritgeld", offenCents: null })).offenCents).toBeNull();
  });

  it("stornierte Zeile: durchgestrichen, kein offener Rest; Gegenzeile negativ und grau", () => {
    const alt = kontoZeileAus(roh({ storniertVonId: "g1", offenCents: 12000 }));
    expect(alt).toMatchObject({ betragCents: 12000, storniert: true, gegenzeile: false, offenCents: null });
    const gegen = kontoZeileAus(roh({ id: "g1", betrag: -120, quelle: "korrektur", beschreibung: "Storno: Lohn Umzug Meier" }));
    expect(gegen).toMatchObject({ betragCents: -12000, text: "Storno", gegenzeile: true, storniert: false, offenCents: null });
    expect(alt.betragCents + gegen.betragCents).toBe(0);
  });

  it("Auszahlung: minus, Zahlweg, Geldort, über wen; kein offener Rest", () => {
    const z = kontoZeileAus(
      roh({ kind: "payment", betrag: 80.5, quelle: "auszahlung", beschreibung: "Auszahlung", dealId: null, dealName: null, zahlungsart: "cash", geldortName: "Barkasse Kottke", ueberName: "Ali" }),
    );
    expect(z).toMatchObject({ betragCents: -8050, text: "Auszahlung", zahlweg: "Bar", geldortName: "Barkasse Kottke", ueberName: "Ali", offenCents: null, hinweis: null });
    expect(kontoMeta(z, false)).toEqual(["Bar", "Barkasse Kottke", "über Ali"]);
    expect(kontoMeta(z, true)).toEqual(["Kottke", "Bar", "Barkasse Kottke", "über Ali"]);
  });

  it("Altsaldo zählt als Forderung, Altzeile ohne Herkunft nicht", () => {
    expect(kontoZeileAus(roh({ quelle: "uebertrag", beschreibung: null, dealId: null, dealName: null, offenCents: 500 }))).toMatchObject({ text: "Altsaldo", offenCents: 500 });
    expect(kontoZeileAus(roh({ quelle: null, beschreibung: "alt" })).offenCents).toBeNull();
  });

  it("Cent ohne Rundungsfehler", () => {
    expect(kontoZeileAus(roh({ betrag: 0.29 })).betragCents).toBe(29);
    expect(kontoZeileAus(roh({ betrag: 19.99, kind: "in_kind", quelle: null })).betragCents).toBe(-1999);
  });
});

describe("kontoSalden", () => {
  it("je Firma und gesamt, Nicht zugewiesen zuletzt", () => {
    const r = kontoSalden([
      { firmaId: "kottke", firmaName: "Kottke", betragCents: 12000 },
      { firmaId: "kottke", firmaName: "Kottke", betragCents: -8050 },
      { firmaId: "ceylan", firmaName: "Ceylan", betragCents: 9000 },
      { firmaId: null, firmaName: "—", betragCents: 100 },
    ]);
    expect(r.salden).toEqual([
      { firmaId: "ceylan", firmaName: "Ceylan", saldoCents: 9000 },
      { firmaId: "kottke", firmaName: "Kottke", saldoCents: 3950 },
      { firmaId: null, firmaName: "Nicht zugewiesen", saldoCents: 100 },
    ]);
    expect(r.gesamtCents).toBe(13050);
  });

  it("leer: keine Firma, 0", () => {
    expect(kontoSalden([])).toEqual({ salden: [], gesamtCents: 0 });
  });
});

describe("kontoZeileStornierbar (Fixwelle 1)", () => {
  it("Sachbezug, Erstattung ohne Ausgabe und Lohn ohne Auftrag; nicht storniert und über 0", async () => {
    const { kontoZeileStornierbar } = await import("./mitarbeiter-konto");
    const z = { quelle: "sachbezug", kind: "in_kind", dealId: null, hatAusgabe: false, storniert: false, gespeichertCents: 3000 };
    expect(kontoZeileStornierbar(z)).toBe(true);
    expect(kontoZeileStornierbar({ ...z, quelle: "auslage", kind: "reimbursement" })).toBe(true);
    // Lohn P2: Auslage mit Beleg storniert Gutschrift und Ausgabe zusammen.
    expect(kontoZeileStornierbar({ ...z, quelle: "auslage", kind: "reimbursement", hatAusgabe: true })).toBe(true);
    expect(kontoZeileStornierbar({ ...z, quelle: "lohn", kind: "earning" })).toBe(true);
    expect(kontoZeileStornierbar({ ...z, quelle: "lohn", kind: "earning", dealId: "d1" })).toBe(false);
    expect(kontoZeileStornierbar({ ...z, storniert: true })).toBe(false);
    expect(kontoZeileStornierbar({ ...z, gespeichertCents: -3000 })).toBe(false);
    expect(kontoZeileStornierbar({ ...z, quelle: "auszahlung", kind: "payment" })).toBe(false);
    expect(kontoZeileStornierbar({ ...z, quelle: null, kind: "in_kind" })).toBe(false);
  });
});
describe("mitAusgabe (Lohn P2)", () => {
  it("nur bei einer Auslage mit verknüpfter Ausgabe", async () => {
    const { kontoZeileAus } = await import("./mitarbeiter-konto");
    const roh = { id: "a", datum: "2026-12-10", kind: "reimbursement" as const, betrag: 23.5, quelle: "auslage", beschreibung: "Auslage", notiz: null, dealId: "d", dealName: "D", firmaId: "f", firmaName: "F", zahlungsart: null, geldortName: null, ueberName: null, storniertVonId: null, offenCents: 2350 };
    expect(kontoZeileAus({ ...roh, hatAusgabe: true }).mitAusgabe).toBe(true);
    expect(kontoZeileAus({ ...roh, hatAusgabe: false }).mitAusgabe).toBe(false);
  });
});

