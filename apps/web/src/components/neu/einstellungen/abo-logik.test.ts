import { describe, expect, it } from "vitest";
import { aboAenderung, aboEntwurfAus, aboEntwurfNeu, aboKoerper, type AboEntwurf } from "./abo-logik";
import type { GeldortEinstellung } from "./geld-logik";

const ort = (id: string, firma: string, art: GeldortEinstellung["art"], aktiv = true): GeldortEinstellung => ({
  id,
  operatingCompanyId: firma,
  art,
  name: id,
  liegtBeiText: null,
  startbestandCents: 0,
  startDatum: "2026-12-01",
  aktiv,
});
const entwurf = (x: Partial<AboEntwurf> = {}): AboEntwurf => ({
  name: "Software",
  betrag: "49,00",
  kategorie: "office",
  geldortId: "privat",
  firmaId: "k",
  rhythmus: "monatlich",
  tag: "1",
  monat: "",
  notiz: "",
  giltAb: "2026-12-12",
  ...x,
});

describe("aboEntwurfNeu", () => {
  it("nimmt den ersten aktiven Inhaber-Geldort, sonst den ersten aktiven, und dessen Firma", () => {
    expect(aboEntwurfNeu([ort("alt", "k", "inhaber", false), ort("bank", "k", "bank"), ort("privat", "k", "inhaber")], "2026-12-12")).toMatchObject({ geldortId: "privat", firmaId: "k", rhythmus: "monatlich", tag: "1", giltAb: "2026-12-12" });
    expect(aboEntwurfNeu([ort("p", "c", "person"), ort("bar", "c", "bar")], "2026-12-12")).toMatchObject({ geldortId: "bar", firmaId: "c" });
    expect(aboEntwurfNeu([], "2026-12-12")).toMatchObject({ geldortId: "", firmaId: "" });
  });
});

describe("aboKoerper", () => {
  it("monatlich: Cent, Tag als Zahl, Monat null", () => {
    expect(aboKoerper(entwurf())).toEqual({
      ok: true,
      wert: { name: "Software", betragCents: 4900, kategorie: "office", geldortId: "privat", firmaId: "k", rhythmus: "monatlich", tag: 1, monat: null, notiz: null, aktiv: true, giltAb: "2026-12-12" },
    });
  });
  it("jährlich mit Monat", () => {
    const r = aboKoerper(entwurf({ rhythmus: "jaehrlich", tag: "15", monat: "3", notiz: " Versicherung " }));
    expect(r.ok && r.wert).toMatchObject({ rhythmus: "jaehrlich", tag: 15, monat: 3, notiz: "Versicherung" });
  });
  it.each([
    [{ betrag: "abc" }, "betrag", "Den Betrag kann ich nicht lesen. Bitte mit Komma schreiben, etwa 49,90."],
    [{ betrag: "0" }, "betrag", "Der Betrag muss eine ganze Zahl in Cent über 0 sein."],
    [{ name: "" }, "name", "Bitte gib dem Abo einen Namen."],
    [{ tag: "x" }, "tag", "Der Tag muss zwischen 1 und 31 liegen."],
    [{ rhythmus: "jaehrlich" as const, monat: "" }, "monat", "Bei jährlich fehlt der Monat (1 bis 12)."],
    [{ geldortId: "" }, "geldortId", "Bitte wähle den Geldort, aus dem das Abo bezahlt wird."],
    [{ giltAb: "12.12.2026" }, "giltAb", "„Fällig ab“ muss ein Datum sein."],
  ] as [Partial<AboEntwurf>, string, string][])("Fehler %o", (x, feld, fehler) => {
    expect(aboKoerper(entwurf(x))).toEqual({ ok: false, feld, fehler });
  });
});

describe("aboAenderung", () => {
  const v = {
    id: "v1",
    name: "Software",
    betragCents: 4900,
    kategorie: "office",
    geldortId: "privat",
    firmaId: "k",
    rhythmus: "monatlich" as const,
    tag: 1,
    monat: null,
    notiz: null,
    aktiv: true,
    giltAb: "2026-12-12",
  };
  it("nur geänderte Felder; unverändert ist leer", () => {
    expect(aboAenderung(v, aboEntwurfAus(v))).toEqual({ ok: true, wert: {} });
    expect(aboAenderung(v, { ...aboEntwurfAus(v), betrag: "59,00", tag: "5" })).toEqual({ ok: true, wert: { betragCents: 5900, tag: 5 } });
    expect(aboAenderung(v, { ...aboEntwurfAus(v), giltAb: "2026-12-01" })).toEqual({ ok: true, wert: { giltAb: "2026-12-01" } });
  });
  it("Rhythmus jährlich nimmt den Monat mit", () => {
    expect(aboAenderung(v, { ...aboEntwurfAus(v), rhythmus: "jaehrlich", monat: "1" })).toEqual({ ok: true, wert: { rhythmus: "jaehrlich", monat: 1 } });
  });
});
