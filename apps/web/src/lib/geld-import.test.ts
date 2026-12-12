import { describe, expect, it } from "vitest";
import {
  IMPORT_SPALTEN,
  betragLesen,
  datumLesen,
  dateiPruefcode,
  importPlanen,
  importVorlageCsv,
  umbuchungArtAus,
  type ImportStamm,
} from "./geld-import";

const stamm: ImportStamm = {
  firmen: [
    { id: "k", name: "Kottke-Umzüge" },
    { id: "c", name: "Ceylan Operations" },
  ],
  orte: [
    { id: "bank", firmaId: "k", name: "Bankkonto FINOM", art: "bank", aktiv: true },
    { id: "barK", firmaId: "k", name: "Barkasse Kottke", art: "bar", aktiv: true },
    { id: "barC", firmaId: "c", name: "Barkasse Ceylan", art: "bar", aktiv: true },
    { id: "alt", firmaId: "k", name: "Alte Kasse", art: "bar", aktiv: false },
  ],
  personen: [
    { id: "ali", name: "Ali Yilmaz" },
    { id: "ali2", name: "Ali Demir" },
    { id: "ben", name: "Ben" },
  ],
  auftraege: [
    { id: "d1", nummer: "2026-031", name: "Umzug Meier", firmaId: "k" },
    { id: "d2", nummer: "2026-032", name: "Umzug Schulz", firmaId: "k" },
    { id: "d3", nummer: "2026-033", name: "Umzug Schulz-Becker", firmaId: "c" },
  ],
};

const kopf = IMPORT_SPALTEN.join(";");
const datei = (...zeilen: string[]) => `﻿${[kopf, ...zeilen].join("\r\n")}\r\n`;

describe("Vorlage", () => {
  it("BOM, Semikolon, nur Kopfzeile", () => {
    expect(importVorlageCsv()).toBe(`﻿${kopf}\r\n`);
  });
});

describe("Werte lesen", () => {
  it("Datum deutsch, kurz und ISO", () => {
    expect(datumLesen("26.11.2026")).toBe("2026-11-26");
    expect(datumLesen("6.1.26")).toBe("2026-01-06");
    expect(datumLesen("2026-11-26")).toBe("2026-11-26");
    expect(datumLesen("31.02.2026")).toBeNull();
    expect(datumLesen("")).toBeNull();
  });
  it("Betrag mit Komma, Tausenderpunkt, Punkt als Dezimal, Euro-Zeichen", () => {
    expect(betragLesen("890,00")).toBe(89000);
    expect(betragLesen("1.234,56")).toBe(123456);
    expect(betragLesen("12.50")).toBe(1250);
    expect(betragLesen("45,9 €")).toBe(4590);
    expect(betragLesen("0")).toBeNull();
    expect(betragLesen("-5,00")).toBeNull();
    expect(betragLesen("abc")).toBeNull();
  });
  it("Art der Umbuchung aus den Geldorten", () => {
    expect(umbuchungArtAus({ firmaId: "k", art: "bank" }, { firmaId: "k", art: "bar" })).toBe("abhebung");
    expect(umbuchungArtAus({ firmaId: "k", art: "bar" }, { firmaId: "k", art: "bank" })).toBe("einzahlung");
    expect(umbuchungArtAus({ firmaId: "k", art: "person" }, { firmaId: "k", art: "bar" })).toBe("abgabe");
    expect(umbuchungArtAus({ firmaId: "k", art: "bank" }, { firmaId: "c", art: "bar" })).toBe("firmenausgleich");
    expect(umbuchungArtAus(null, { firmaId: "k", art: "bar" })).toBe("sonstiges");
  });
});

describe("importPlanen", () => {
  it("alle vier Arten, Ausgabe auf mehrere Aufträge gleichmäßig", () => {
    const p = importPlanen(
      datei(
        "26.11.2026;Ausgabe;890,00;Kottke;Bankkonto FINOM;;;2026-031, 2026-032, Umzug Schulz-Becker;LKW-Miete;Sixt Woche 48",
        "27.11.2026;Einnahme;1.200,00;;Bankkonto FINOM;;;Umzug Meier;;Restzahlung",
        "28.11.2026;Auszahlung;150;Kottke;Barkasse Kottke;;Ben;;;",
        "29.11.2026;Umbuchung;300,00;Kottke;Barkasse Kottke;Bankkonto FINOM;;;;Einzahlung Bank",
      ),
      stamm,
      new Set(),
    );
    expect(p.dateiFehler).toEqual([]);
    expect(p.zeilen.map((z) => z.fehler)).toEqual([[], [], [], []]);
    expect(p.ok).toBe(true);
    expect(p.neu).toBe(4);
    expect(p.zeilen[0].buchung).toEqual({
      art: "ausgabe",
      datum: "2026-11-26",
      betragCents: 89000,
      firmaId: "k",
      geldortId: "bank",
      dealId: null,
      anteile: [
        { dealId: "d1", betragCents: 29666 },
        { dealId: "d2", betragCents: 29667 },
        { dealId: "d3", betragCents: 29667 },
      ],
      kategorie: "truck_rental",
      notiz: "Sixt Woche 48",
    });
    expect(p.zeilen[1].buchung).toMatchObject({ art: "einnahme", dealId: "d1", firmaId: "k", betragCents: 120000 });
    expect(p.zeilen[2].buchung).toMatchObject({ art: "auszahlung", employeeId: "ben", firmaId: "k", geldortId: "barK", betragCents: 15000 });
    expect(p.zeilen[3].buchung).toMatchObject({ art: "umbuchung", vonGeldortId: "barK", nachGeldortId: "bank", umbuchungArt: "einzahlung" });
    expect(p.zeilen[0].nr).toBe(2);
  });

  it("Fehler je Zeile mit Grund; eine fehlerhafte Zeile sperrt die ganze Datei", () => {
    const p = importPlanen(
      datei(
        "26.11.2026;Ausgabe;10,00;Kottke;;;;;Tanken;",
        "31.02.2026;Ausgabe;10,00;Kottke;;;;;Kraftstoff;",
        "26.11.2026;Spende;10,00;Kottke;;;;;;",
        "26.11.2026;Auszahlung;10,00;Kottke;Barkasse Kottke;;Ali;;;",
        "26.11.2026;Ausgabe;10,00;Kottke;Alte Kasse;;;;Kraftstoff;",
        "26.11.2026;Ausgabe;10,00;;;;;Umzug;Kraftstoff;",
        "26.11.2026;Einnahme;10,00;;;;;2026-031, 2026-032;;",
        "26.11.2026;Umbuchung;10,00;;Barkasse Kottke;Barkasse Kottke;;;;",
      ),
      stamm,
      new Set(),
    );
    expect(p.ok).toBe(false);
    const f = p.zeilen.map((z) => z.fehler.join(" | "));
    expect(f[0]).toBe("Kategorie „Tanken“ gibt es nicht.");
    expect(f[1]).toContain("Datum fehlt oder ist ungültig");
    expect(f[2]).toContain("Art muss Einnahme");
    expect(f[3]).toBe("Person „Ali“ ist nicht eindeutig.");
    expect(f[4]).toBe("Geldort „Alte Kasse“ ist stillgelegt.");
    expect(f[5]).toBe("Auftrag „Umzug“ ist nicht eindeutig, bitte die Auftragsnummer nehmen. | Ohne genau einen Auftrag braucht eine Ausgabe die Firma, zu der die Kosten gehören.");
    expect(f[6]).toBe("Eine Einnahme gehört zu höchstens einem Auftrag.");
    expect(f[7]).toBe("Geldort und Nach-Geldort müssen verschieden sein.");
    expect(p.zeilen.every((z) => z.buchung === null)).toBe(true);
  });

  it("Dubletten: gleiche Zeile in der Datei ist ein Fehler, schon importierte wird übersprungen", () => {
    const zeile = "26.11.2026;Ausgabe;10,00;Kottke;;;;;Kraftstoff;Tanken";
    const p = importPlanen(datei(zeile, " 26.11.2026 ; ausgabe ; 10,00 ;kottke;;;;;kraftstoff; tanken "), stamm, new Set());
    expect(p.zeilen[1].fehler).toEqual(["Gleich wie Zeile 2. Bitte über die Notiz unterscheiden oder eine streichen."]);
    const erst = importPlanen(datei(zeile), stamm, new Set());
    const nochmal = importPlanen(datei(zeile, "27.11.2026;Ausgabe;10,00;Kottke;;;;;Kraftstoff;Tanken"), stamm, new Set([erst.zeilen[0].pruefsumme]));
    expect(nochmal.zeilen[0].schonImportiert).toBe(true);
    expect(nochmal.zeilen[1].schonImportiert).toBe(false);
    expect(nochmal).toMatchObject({ ok: true, neu: 1, uebersprungen: 1 });
    const nurAlt = importPlanen(datei(zeile), stamm, new Set([erst.zeilen[0].pruefsumme]));
    expect(nurAlt).toMatchObject({ ok: false, neu: 0, uebersprungen: 1 });
  });

  it("Dateifehler: leer, Kopf fehlt, zu viele Zeilen", () => {
    expect(importPlanen("", stamm, new Set()).dateiFehler).toEqual(["Die Datei ist leer."]);
    expect(importPlanen("Name;Telefon\r\nA;1", stamm, new Set()).dateiFehler[0]).toContain("Spalte „Datum“ fehlt");
    expect(importPlanen(datei(), stamm, new Set()).dateiFehler).toEqual(["In der Datei steht keine Buchung."]);
    const viele = Array.from({ length: 501 }, (_, i) => `01.12.2026;Ausgabe;${i + 1},00;Kottke;;;;;Kraftstoff;`);
    expect(importPlanen(datei(...viele), stamm, new Set()).dateiFehler).toEqual(["Höchstens 500 Zeilen je Datei."]);
  });

  it("genauer Name geht vor Teiltreffer", () => {
    const p = importPlanen(datei("26.11.2026;Ausgabe;10,00;;;;;Umzug Schulz;Kraftstoff;"), stamm, new Set());
    expect(p.zeilen[0].buchung).toMatchObject({ dealId: "d2" });
  });

  it("Komma als Trenner und Formelschutz aus dem Export", () => {
    const p = importPlanen(`${IMPORT_SPALTEN.join(",")}\n26.11.2026,Ausgabe,"10,00",Kottke,,,,,Kraftstoff,'=Test`, stamm, new Set());
    expect(p.zeilen[0].fehler).toEqual([]);
    expect(p.zeilen[0].buchung).toMatchObject({ notiz: "=Test" });
  });

  it("Texte ohne Gedankenstrich", () => {
    const p = importPlanen(datei("x;y;z;a;b;c;d;e;f;g"), stamm, new Set());
    for (const t of p.zeilen.flatMap((z) => z.fehler)) expect(t).not.toMatch(/[—–]/);
  });
});

describe("dateiPruefcode", () => {
  it("gleich trotz BOM und Zeilenende, anders bei anderem Inhalt", () => {
    expect(dateiPruefcode("﻿a;b\r\nc")).toBe(dateiPruefcode("a;b\nc"));
    expect(dateiPruefcode("a;b\nc")).not.toBe(dateiPruefcode("a;b\nd"));
  });
});

describe("Fixwelle 1", () => {
  it("W3: bei einem Auftrag gilt seine Firma; eine abweichende Spalte Firma ist ein Fehler", async () => {
    const p = importPlanen(
      datei(
        "27.11.2026;Einnahme;500,00;Kottke;;;;2026-033;;Anzahlung",
        "27.11.2026;Einnahme;500,00;;;;;2026-033;;Anzahlung 2",
        "27.11.2026;Ausgabe;20,00;Kottke;;;;2026-033;Kraftstoff;",
        "27.11.2026;Ausgabe;30,00;Kottke;;;;2026-031, 2026-033;Kraftstoff;",
      ),
      stamm,
      new Set(),
    );
    expect(p.zeilen[0].fehler).toEqual(["Die Firma „Kottke“ passt nicht zum Auftrag „Umzug Schulz-Becker“. Der Auftrag gehört zu Ceylan Operations."]);
    expect(p.zeilen[1].buchung).toMatchObject({ art: "einnahme", dealId: "d3", firmaId: "c" });
    expect(p.zeilen[2].fehler[0]).toContain("passt nicht zum Auftrag");
    // Aufteilung: Firma ist die zahlende Firma, auch über Aufträge beider Firmen.
    expect(p.zeilen[3].fehler).toEqual([]);
  });

  it("K5: Prüfsumme aus der aufgelösten Buchung, Schreibweise der Namen egal", async () => {
    const a = importPlanen(datei("26.11.2026;Ausgabe;10,00;Kottke;Bankkonto FINOM;;;2026-031;Kraftstoff;Tanken"), stamm, new Set());
    const b = importPlanen(datei("2026-11-26;Ausgabe;10;Kottke-Umzüge;bankkonto finom;;;Umzug Meier;kraftstoff;tanken "), stamm, new Set());
    expect(a.zeilen[0].pruefsumme).toBe(b.zeilen[0].pruefsumme);
    const c = importPlanen(datei("26.11.2026;Ausgabe;10,00;Kottke;Barkasse Kottke;;;2026-031;Kraftstoff;Tanken"), stamm, new Set());
    expect(c.zeilen[0].pruefsumme).not.toBe(a.zeilen[0].pruefsumme);
  });

  it("K6: Prüfcode bindet die Auflösung, nicht nur den Text", async () => {
    const { planPruefcode } = await import("./geld-import");
    const text = datei("26.11.2026;Ausgabe;10,00;;;;;Umzug Meier;Kraftstoff;");
    const vorher = planPruefcode(text, importPlanen(text, stamm, new Set()));
    const mitNeuemAuftrag = { ...stamm, auftraege: stamm.auftraege.map((x) => (x.id === "d1" ? { ...x, id: "d9" } : x)) };
    expect(planPruefcode(text, importPlanen(text, mitNeuemAuftrag, new Set()))).not.toBe(vorher);
    expect(planPruefcode(text, importPlanen(text, stamm, new Set()))).toBe(vorher);
  });

  it("K7: Vorschau nennt die getroffenen Aufträge einer Aufteilung", () => {
    const p = importPlanen(datei("26.11.2026;Ausgabe;30,00;Kottke;;;;2026-031, 2026-032;Maut;Woche 48"), stamm, new Set());
    expect(p.zeilen[0].text).toBe("Woche 48 · aufgeteilt auf Umzug Meier, Umzug Schulz");
  });
});
