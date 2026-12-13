import { describe, expect, it } from "vitest";
import {
  aboZeitraum,
  offeneZeitraeume,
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
  giltAb: "2026-12-01",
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

describe("faelligeAus (Fixwelle 1 W1)", () => {
  const START = "2026-12-01";
  const leer = new Map<string, string[]>();
  it("jeder offene Zeitraum eine Zeile, Vorlauf 7 Tage bei monatlich und 14 bei jährlich, nach Fälligkeit", () => {
    const liste = faelligeAus(
      [
        vorlage({ id: "a", name: "Telefon", tag: 20 }),
        vorlage({ id: "b", name: "Software", tag: 5 }),
        vorlage({ id: "c", name: "Gebucht", tag: 1 }),
        vorlage({ id: "d", name: "Aus", aktiv: false }),
        vorlage({ id: "e", name: "Übersprungen", tag: 1 }),
        vorlage({ id: "f", name: "Versicherung", rhythmus: "jaehrlich", tag: 15, monat: 3 }),
      ],
      new Map([
        ["c", ["2026-12"]],
        ["e", ["2026-12"]],
      ]),
      "2026-12-14",
      START,
    );
    expect(liste.map((x) => [x.vorlageId, x.zeitraum, x.faelligAm, x.ueberfaellig, x.datumVorschlag])).toEqual([
      ["b", "2026-12", "2026-12-05", true, "2026-12-05"],
      ["a", "2026-12", "2026-12-20", false, "2026-12-14"],
    ]);
    expect(liste[0]).toMatchObject({ name: "Software", betragCents: 4900, zeitraumText: "Dezember 2026" });
  });

  it("Monatswechsel: ein im Dezember nicht gebuchtes Abo steht am 02.01. mit Dezember und Januar da; Dezember gebucht, nur Januar", () => {
    const v = vorlage({ id: "v", tag: 1 });
    expect(faelligeAus([v], leer, "2027-01-02", START).map((x) => [x.zeitraum, x.datumVorschlag])).toEqual([
      ["2026-12", "2026-12-01"],
      ["2027-01", "2027-01-01"],
    ]);
    expect(faelligeAus([v], new Map([["v", ["2026-12"]]]), "2027-01-02", START).map((x) => x.zeitraum)).toEqual(["2027-01"]);
  });

  it("Jahreswechsel und jährlich erst ab dem Fälligkeitstag mit 14 Tagen Vorlauf; ein nicht gebuchtes Jahr bleibt stehen", () => {
    const v = vorlage({ id: "v", rhythmus: "jaehrlich", tag: 15, monat: 3, giltAb: "2026-01-01" });
    expect(faelligeAus([v], leer, "2026-12-20", "2026-01-01").map((x) => x.zeitraum)).toEqual(["2026"]);
    expect(faelligeAus([v], new Map([["v", ["2026"]]]), "2027-02-28", "2026-01-01")).toEqual([]);
    expect(faelligeAus([v], new Map([["v", ["2026"]]]), "2027-03-01", "2026-01-01").map((x) => [x.zeitraum, x.ueberfaellig])).toEqual([["2027", false]]);
    expect(faelligeAus([v], leer, "2027-03-20", "2026-01-01").map((x) => x.zeitraum)).toEqual(["2026", "2027"]);
  });

  it("K6: eine neue Vorlage ist erst ab „gilt ab“ und ab dem Start fällig, nie rückwirkend davor", () => {
    const neu = vorlage({ id: "n", tag: 1, giltAb: "2026-12-12" });
    expect(faelligeAus([neu], leer, "2026-12-12", START)).toEqual([]);
    expect(faelligeAus([neu], leer, "2026-12-25", START).map((x) => x.zeitraum)).toEqual(["2027-01"]);
    const frueh = vorlage({ id: "f", tag: 1, giltAb: "2026-11-01" });
    // „gilt ab“ vor dem Start: der Start der Lohnabrechnung gewinnt.
    expect(faelligeAus([frueh], leer, "2026-12-14", "2026-12-12")).toEqual([]);
    const jahr = vorlage({ id: "j", rhythmus: "jaehrlich", tag: 1, monat: 1, giltAb: "2026-12-12" });
    expect(faelligeAus([jahr], leer, "2026-12-20", START).map((x) => x.zeitraum)).toEqual(["2027"]);
  });

  it("Rhythmuswechsel (Abschlussreview K1): nur Zeiträume desselben Rhythmus sind erledigt; „Fällig ab“ ab dem Wechsel", () => {
    // Monatlich, Januar 2027 gebucht, im Februar (10.02.) auf jährlich am 15.03. umgestellt: am 10.03. fällig.
    const jahr = vorlage({ id: "v", rhythmus: "jaehrlich", tag: 15, monat: 3, giltAb: "2027-02-10" });
    expect(faelligeAus([jahr], new Map([["v", ["2027-01"]]]), "2027-03-10", START).map((x) => x.zeitraum)).toEqual(["2027"]);
    // Monatlich, Dezember gebucht, am 14.12. auf jährlich am 01.12. umgestellt: 2026 lag vor „Fällig ab“, also erst 2027.
    const dez = vorlage({ id: "w", rhythmus: "jaehrlich", tag: 1, monat: 12, giltAb: "2026-12-14" });
    expect(faelligeAus([dez], new Map([["w", ["2026-12"]]]), "2026-12-20", START)).toEqual([]);
    // Jährlich 2026 gebucht, dann monatlich: nur gebuchte Monate zählen; ab „Fällig ab“ ist jeder Monat offen.
    const monat = vorlage({ id: "m", tag: 1, giltAb: "2027-01-01" });
    expect(faelligeAus([monat], new Map([["m", ["2026"]]]), "2027-01-02", START).map((x) => x.zeitraum)).toEqual(["2027-01"]);
  });

  it("vor dem Start (Start null) ist nichts fällig", () => {
    expect(faelligeAus([vorlage()], leer, "2026-12-14", null)).toEqual([]);
  });
});

describe("offeneZeitraeume", () => {
  it("Monatsende im Februar, höchstens 60 Zeiträume", () => {
    const v = vorlage({ tag: 31, giltAb: "2027-01-01" });
    expect(offeneZeitraeume(v, "2027-01-01", "2027-03-05", [])).toEqual(["2027-01", "2027-02"]);
    expect(offeneZeitraeume(vorlage({ tag: 1, giltAb: "2000-01-01" }), "2000-01-01", "2026-12-14", []).length).toBe(60);
  });
});

describe("pruefeAboVorlage", () => {
  const gut = { name: " Software ", betragCents: 4900, kategorie: "office", geldortId: "g1", firmaId: "k", rhythmus: "monatlich", tag: 5 };
  it("nimmt eine gültige Vorlage, Name getrimmt, Monat null bei monatlich", () => {
    expect(pruefeAboVorlage(gut)).toEqual({
      ok: true,
      wert: { name: "Software", betragCents: 4900, kategorie: "office", geldortId: "g1", firmaId: "k", rhythmus: "monatlich", tag: 5, monat: null, notiz: null, aktiv: true, giltAb: null },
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
