import { describe, expect, it } from "vitest";
import { pruefeGeldortNeu, pruefeGeldortPatch } from "@/app/api/v1/geld/orte/eingabe";
import { SPRITGELD_FEHLER } from "@/app/api/v1/geld/einstellungen/eingabe";
import {
  centMitVorzeichen,
  datumGueltig,
  GELDORT_FEHLER,
  GELDORT_WAHL_ARTEN,
  geldortAenderung,
  geldortEntwurfAus,
  geldortEntwurfNeu,
  geldortNeuKoerper,
  orteJeFirma,
  spritgeldAenderungen,
  spritgeldAusText,
  spritgeldEntwurfAus,
  textMitVorzeichen,
  type GeldortEinstellung,
} from "./geld-logik";
import { RUECKFRAGE, TEXT } from "./texte";

const ort = (x: Partial<GeldortEinstellung> = {}): GeldortEinstellung => ({
  id: "g1",
  operatingCompanyId: "f1",
  art: "bank",
  name: "Sparkasse",
  liegtBeiText: null,
  startbestandCents: 150050,
  startDatum: "2026-12-01",
  aktiv: true,
  ...x,
});

describe("Startbestand mit Vorzeichen", () => {
  it("liest positive, negative und deutsche Beträge, nie 1.000 als 1 Euro", () => {
    expect(centMitVorzeichen("1.000")).toBe(100000);
    expect(centMitVorzeichen("1.500,50")).toBe(150050);
    expect(centMitVorzeichen("12,5")).toBe(1250);
    expect(centMitVorzeichen("-250,50")).toBe(-25050);
    expect(centMitVorzeichen(" -1.000 ")).toBe(-100000);
    expect(centMitVorzeichen("−3")).toBe(-300);
    expect(centMitVorzeichen("-0")).toBe(0);
    expect(Object.is(centMitVorzeichen("-0"), -0)).toBe(false);
  });

  it("Unsinn ist NaN", () => {
    for (const t of ["", "-", "--5", "abc", "1,2,3", "+5", "5-"]) expect(centMitVorzeichen(t)).toBeNaN();
  });

  it("Text ohne Tausenderpunkt und zurück ohne Verlust", () => {
    expect(textMitVorzeichen(150050)).toBe("1500,5");
    expect(textMitVorzeichen(-25050)).toBe("-250,5");
    expect(textMitVorzeichen(0)).toBe("0");
    for (const c of [0, 1, 99, 100000, -100000, -1, 123456789]) expect(centMitVorzeichen(textMitVorzeichen(c))).toBe(c);
  });

  it("Datum wie die Route", () => {
    expect(datumGueltig("2026-12-10")).toBe(true);
    expect(datumGueltig("2026-02-30")).toBe(false);
    expect(datumGueltig("10.12.2026")).toBe(false);
    expect(datumGueltig("")).toBe(false);
  });
});

describe("Geldort anlegen", () => {
  it("Arten ohne person, Standard heute, Startbestand 0", () => {
    expect(GELDORT_WAHL_ARTEN).toEqual(["bank", "paypal", "bar", "inhaber", "fremdkonto"]);
    expect(geldortEntwurfNeu("2026-12-10")).toEqual({ name: "", art: "bank", liegtBei: "", start: "0", datum: "2026-12-10" });
  });

  it("Körper besteht die Prüfung der Route", () => {
    const e = { ...geldortEntwurfNeu("2026-12-10"), name: "  Privatkonto ", art: "inhaber" as const, start: "-1.200", liegtBei: " Dario " };
    const r = geldortNeuKoerper("f1", e);
    expect(r).toEqual({
      ok: true,
      wert: { firmaId: "f1", art: "inhaber", name: "Privatkonto", liegtBeiText: "Dario", startbestandCents: -120000, startDatum: "2026-12-10" },
    });
    if (r.ok) expect(pruefeGeldortNeu(r.wert)).toEqual({ ok: true, wert: r.wert });
  });

  it("leeres „liegt bei“ geht als null", () => {
    const r = geldortNeuKoerper("f1", { ...geldortEntwurfNeu("2026-12-10"), name: "Kasse", art: "bar" });
    expect(r.ok && r.wert.liegtBeiText).toBeNull();
    if (r.ok) expect(pruefeGeldortNeu(r.wert).ok).toBe(true);
  });

  it("meldet das erste falsche Feld mit deutschem Text", () => {
    const e = { ...geldortEntwurfNeu("2026-12-10"), name: "Kasse" };
    expect(geldortNeuKoerper("f1", { ...e, name: "  " })).toEqual({ ok: false, feld: "name", fehler: GELDORT_FEHLER.name });
    expect(geldortNeuKoerper("f1", { ...e, name: "x".repeat(81) })).toMatchObject({ ok: false, feld: "name" });
    expect(geldortNeuKoerper("f1", { ...e, liegtBei: "x".repeat(81) })).toMatchObject({ ok: false, feld: "liegtBei" });
    expect(geldortNeuKoerper("f1", { ...e, start: "" })).toMatchObject({ ok: false, feld: "start" });
    expect(geldortNeuKoerper("f1", { ...e, start: "12,345" })).toMatchObject({ ok: false, feld: "start" });
    expect(geldortNeuKoerper("f1", { ...e, start: "20.000.000" })).toMatchObject({ ok: false, feld: "start" });
    expect(geldortNeuKoerper("f1", { ...e, datum: "" })).toMatchObject({ ok: false, feld: "datum" });
    expect(geldortNeuKoerper("f1", { ...e, art: "person" as never })).toMatchObject({ ok: false, feld: "art" });
  });
});

describe("Geldort ändern", () => {
  it("Entwurf aus dem gespeicherten Ort, ohne Änderung leer", () => {
    const o = ort({ startbestandCents: -25050, liegtBeiText: "Dario" });
    const e = geldortEntwurfAus(o);
    expect(e).toEqual({ name: "Sparkasse", art: "bank", liegtBei: "Dario", start: "-250,5", datum: "2026-12-01" });
    expect(geldortAenderung(o, e)).toEqual({ ok: true, wert: {} });
  });

  it("schickt nur geänderte Felder, die Route nimmt sie an", () => {
    const o = ort();
    const r = geldortAenderung(o, { ...geldortEntwurfAus(o), start: "-100", datum: "2026-11-01", liegtBei: "Büro" });
    expect(r).toEqual({ ok: true, wert: { startbestandCents: -10000, startDatum: "2026-11-01", liegtBeiText: "Büro" } });
    if (r.ok) expect(pruefeGeldortPatch(r.wert)).toEqual({ ok: true, wert: r.wert });
  });

  it("„liegt bei“ leeren schickt null", () => {
    const o = ort({ liegtBeiText: "Dario" });
    expect(geldortAenderung(o, { ...geldortEntwurfAus(o), liegtBei: " " })).toEqual({ ok: true, wert: { liegtBeiText: null } });
  });
});

describe("Geldorte je Firma", () => {
  it("ohne Art person, aktive zuerst, Firmen in gegebener Reihenfolge", () => {
    const orte = [
      ort({ id: "a", aktiv: false }),
      ort({ id: "p", art: "person" }),
      ort({ id: "b" }),
      ort({ id: "c", operatingCompanyId: "f2" }),
      ort({ id: "x", operatingCompanyId: "weg" }),
    ];
    const g = orteJeFirma(orte, [
      { id: "f2", name: "Kottke" },
      { id: "f1", name: "Ceylan" },
    ]);
    expect(g.map((x) => [x.firma.id, x.orte.map((o) => o.id)])).toEqual([
      ["f2", ["c"]],
      ["f1", ["b", "a"]],
    ]);
  });
});

describe("Spritgeld", () => {
  const liste = [
    { firmaId: "f1", firmaName: "Ceylan", cents: 1500 },
    { firmaId: "f2", firmaName: "Kottke", cents: 0 },
  ];

  it("Grenzen 0 bis 200 Euro, gleicher Text wie die Route", () => {
    expect(spritgeldAusText("0")).toEqual({ ok: true, cents: 0 });
    expect(spritgeldAusText("200")).toEqual({ ok: true, cents: 20000 });
    expect(spritgeldAusText("17,50")).toEqual({ ok: true, cents: 1750 });
    for (const t of ["200,01", "-5", "", "viel", "1.000"]) expect(spritgeldAusText(t)).toEqual({ ok: false, fehler: SPRITGELD_FEHLER });
  });

  it("nur geänderte Firmen, Fehler nennt die Firma", () => {
    const e = spritgeldEntwurfAus(liste);
    expect(e).toEqual({ f1: "15", f2: "0" });
    expect(spritgeldAenderungen(liste, e)).toEqual({ ok: true, aenderungen: [] });
    expect(spritgeldAenderungen(liste, { ...e, f2: "12,5" })).toEqual({ ok: true, aenderungen: [{ firmaId: "f2", spritgeldCents: 1250 }] });
    expect(spritgeldAenderungen(liste, { ...e, f1: "300" })).toEqual({ ok: false, firmaId: "f1", fehler: SPRITGELD_FEHLER });
  });
});

describe("Texte", () => {
  it("Rückfrage Stilllegen mit dem festen Satz, ohne Gedankenstrich", () => {
    expect(RUECKFRAGE.geldortStilllegen.text).toBe(
      "Stillgelegte Geldorte bleiben in alten Buchungen und im Filter sichtbar, lassen sich aber für neue Buchungen nicht mehr auswählen.",
    );
    expect(TEXT.geldStartHinweis).toBe("Der Bestand zählt alle Bewegungen ab dem Startdatum.");
    const alle = Object.entries(TEXT)
      .filter(([k]) => k.startsWith("geld") || k.startsWith("sprit"))
      .map(([, v]) => v);
    expect(alle.length).toBeGreaterThan(5);
    for (const t of alle) expect(t).not.toMatch(/[–—]/);
  });
});
