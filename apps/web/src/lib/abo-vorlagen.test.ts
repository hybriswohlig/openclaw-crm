import { describe, expect, it } from "vitest";
import {
  aboZeitraum,
  faelligAm,
  faelligeAus,
  pruefeAboVorlage,
  rhythmusText,
  zeitraumGueltig,
  zeitraumText,
  type AboVorlageKern,
} from "./abo-vorlagen";

const vorlage = (x: Partial<AboVorlageKern> = {}): AboVorlageKern => ({
  id: "v1",
  name: "Software",
  betragCents: 4900,
  kategorie: "office",
  geldortId: "g1",
  firmaId: "k",
  rhythmus: "monatlich",
  tag: 5,
  monat: null,
  notiz: null,
  aktiv: true,
  ...x,
});

describe("Zeitraum", () => {
  it("monatlich JJJJ-MM, jährlich JJJJ", () => {
    expect(aboZeitraum("monatlich", "2026-12-12")).toBe("2026-12");
    expect(aboZeitraum("jaehrlich", "2026-12-12")).toBe("2026");
  });
  it("passt zum Rhythmus", () => {
    expect(zeitraumGueltig("monatlich", "2026-12")).toBe(true);
    expect(zeitraumGueltig("monatlich", "2026-13")).toBe(false);
    expect(zeitraumGueltig("monatlich", "2026")).toBe(false);
    expect(zeitraumGueltig("jaehrlich", "2026")).toBe(true);
    expect(zeitraumGueltig("jaehrlich", "2026-12")).toBe(false);
  });
  it("Text", () => {
    expect(zeitraumText("2026-12")).toBe("Dezember 2026");
    expect(zeitraumText("2027-02")).toBe("Februar 2027");
    expect(zeitraumText("2026")).toBe("2026");
  });
});

describe("faelligAm", () => {
  it("monatlich am Tag, in kurzen Monaten am letzten Tag", () => {
    expect(faelligAm({ rhythmus: "monatlich", tag: 5, monat: null }, "2026-12")).toBe("2026-12-05");
    expect(faelligAm({ rhythmus: "monatlich", tag: 31, monat: null }, "2027-02")).toBe("2027-02-28");
    expect(faelligAm({ rhythmus: "monatlich", tag: 30, monat: null }, "2028-02")).toBe("2028-02-29");
  });
  it("jährlich an Tag und Monat", () => {
    expect(faelligAm({ rhythmus: "jaehrlich", tag: 15, monat: 3 }, "2027")).toBe("2027-03-15");
  });
});

describe("rhythmusText", () => {
  it("deutsch", () => {
    expect(rhythmusText({ rhythmus: "monatlich", tag: 1, monat: null })).toBe("monatlich am 1.");
    expect(rhythmusText({ rhythmus: "jaehrlich", tag: 15, monat: 3 })).toBe("jährlich am 15.03.");
  });
});

describe("faelligeAus", () => {
  const heute = "2026-12-12";
  it("aktive Vorlagen ohne Ausgabe im laufenden Zeitraum, nach Fälligkeit", () => {
    const liste = faelligeAus(
      [
        vorlage({ id: "a", name: "Telefon", tag: 20 }),
        vorlage({ id: "b", name: "Software", tag: 5 }),
        vorlage({ id: "c", name: "Gebucht", tag: 1 }),
        vorlage({ id: "d", name: "Aus", aktiv: false }),
        vorlage({ id: "e", name: "Übersprungen" }),
        vorlage({ id: "f", name: "Versicherung", rhythmus: "jaehrlich", tag: 1, monat: 1 }),
      ],
      { gebucht: new Set(["c|2026-12"]), uebersprungen: new Set(["e|2026-12"]) },
      heute,
    );
    expect(liste.map((x) => [x.vorlageId, x.zeitraum, x.faelligAm, x.ueberfaellig, x.datumVorschlag])).toEqual([
      ["f", "2026", "2026-01-01", true, "2026-01-01"],
      ["b", "2026-12", "2026-12-05", true, "2026-12-05"],
      ["a", "2026-12", "2026-12-20", false, heute],
    ]);
    expect(liste[1]).toMatchObject({ name: "Software", betragCents: 4900, zeitraumText: "Dezember 2026" });
  });
});

describe("pruefeAboVorlage", () => {
  const gut = { name: " Software ", betragCents: 4900, kategorie: "office", geldortId: "g1", firmaId: "k", rhythmus: "monatlich", tag: 5 };
  it("nimmt eine gültige Vorlage, Name getrimmt, Monat null bei monatlich", () => {
    expect(pruefeAboVorlage(gut)).toEqual({
      ok: true,
      wert: { name: "Software", betragCents: 4900, kategorie: "office", geldortId: "g1", firmaId: "k", rhythmus: "monatlich", tag: 5, monat: null, notiz: null, aktiv: true },
    });
  });
  it.each([
    [{ name: "" }, "Bitte gib dem Abo einen Namen."],
    [{ betragCents: 0 }, "Der Betrag muss eine ganze Zahl in Cent über 0 sein."],
    [{ betragCents: 12.5 }, "Der Betrag muss eine ganze Zahl in Cent über 0 sein."],
    [{ kategorie: "quatsch" }, "Diese Kategorie gibt es nicht."],
    [{ geldortId: "" }, "Bitte wähle den Geldort, aus dem das Abo bezahlt wird."],
    [{ firmaId: null }, "Bitte wähle die Firma, zu der die Kosten gehören."],
    [{ rhythmus: "woechentlich" }, "Der Rhythmus muss monatlich oder jährlich sein."],
    [{ tag: 32 }, "Der Tag muss zwischen 1 und 31 liegen."],
    [{ rhythmus: "jaehrlich" }, "Bei jährlich fehlt der Monat (1 bis 12)."],
  ])("lehnt %o ab", (x, fehler) => {
    expect(pruefeAboVorlage({ ...gut, ...x })).toEqual({ ok: false, fehler });
  });
  it("jährlich mit Monat", () => {
    const r = pruefeAboVorlage({ ...gut, rhythmus: "jaehrlich", monat: 3 });
    expect(r.ok && r.wert.monat).toBe(3);
  });
  it("teilweise (Ändern): nur die gesendeten Felder, geprüft", () => {
    expect(pruefeAboVorlage({ betragCents: 5900, aktiv: false }, { teilweise: true })).toEqual({ ok: true, wert: { betragCents: 5900, aktiv: false } });
    expect(pruefeAboVorlage({ tag: 0 }, { teilweise: true })).toEqual({ ok: false, fehler: "Der Tag muss zwischen 1 und 31 liegen." });
    expect(pruefeAboVorlage({}, { teilweise: true })).toEqual({ ok: false, fehler: "Es gibt nichts zu ändern." });
  });
});
