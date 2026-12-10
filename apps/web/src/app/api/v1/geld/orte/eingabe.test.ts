import { describe, expect, it } from "vitest";
import { pruefeGeldortNeu, pruefeGeldortPatch } from "./eingabe";

describe("pruefeGeldortNeu", () => {
  const gut = { firmaId: "f1", art: "bar", name: "  Barkasse Kottke ", startbestandCents: 12345, startDatum: "2026-12-01" };

  it("nimmt gültige Eingaben und kürzt den Namen", () => {
    expect(pruefeGeldortNeu(gut)).toEqual({
      ok: true,
      wert: { firmaId: "f1", art: "bar", name: "Barkasse Kottke", startbestandCents: 12345, startDatum: "2026-12-01" },
    });
  });

  it("lehnt Art person und unbekannte Arten ab", () => {
    expect(pruefeGeldortNeu({ ...gut, art: "person" }).ok).toBe(false);
    expect(pruefeGeldortNeu({ ...gut, art: "tresor" }).ok).toBe(false);
  });

  it("Name 1 bis 80 Zeichen", () => {
    expect(pruefeGeldortNeu({ ...gut, name: "   " }).ok).toBe(false);
    expect(pruefeGeldortNeu({ ...gut, name: "x".repeat(81) }).ok).toBe(false);
    expect(pruefeGeldortNeu({ ...gut, name: "x".repeat(80) }).ok).toBe(true);
    const { name: _n, ...ohneName } = gut;
    expect(pruefeGeldortNeu(ohneName).ok).toBe(false);
  });

  it("Startbestand ganze Zahl, auch negativ", () => {
    expect(pruefeGeldortNeu({ ...gut, startbestandCents: 10.5 }).ok).toBe(false);
    expect(pruefeGeldortNeu({ ...gut, startbestandCents: "100" }).ok).toBe(false);
    expect(pruefeGeldortNeu({ ...gut, startbestandCents: -5000 }).ok).toBe(true);
  });

  it("Startdatum muss ein echtes Datum sein", () => {
    expect(pruefeGeldortNeu({ ...gut, startDatum: "2026-02-30" }).ok).toBe(false);
    expect(pruefeGeldortNeu({ ...gut, startDatum: "1.12.2026" }).ok).toBe(false);
  });

  it("Firma fehlt", () => {
    expect(pruefeGeldortNeu({ ...gut, firmaId: "" }).ok).toBe(false);
  });
});

describe("pruefeGeldortPatch", () => {
  it("leerer Text bei liegt bei wird null", () => {
    expect(pruefeGeldortPatch({ liegtBeiText: "  ", aktiv: false })).toEqual({ ok: true, wert: { liegtBeiText: null, aktiv: false } });
  });
  it("Art und Firma lassen sich nicht ändern", () => {
    expect(pruefeGeldortPatch({ art: "bank" }).ok).toBe(false);
    expect(pruefeGeldortPatch({ firmaId: "f2" }).ok).toBe(false);
  });
  it("aktiv muss boolean sein", () => {
    expect(pruefeGeldortPatch({ aktiv: "ja" }).ok).toBe(false);
  });
});
