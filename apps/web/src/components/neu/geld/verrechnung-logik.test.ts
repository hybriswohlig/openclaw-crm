import { describe, expect, it } from "vitest";
import type { FirmenSaldo, VerrechnungPosten } from "@/lib/firmenverrechnung";
import type { GeldortAnsicht } from "@/lib/geldorte";
import { ausgleichVorbelegung, postenRichtungText, sichtAus, standKarte, standText } from "./verrechnung-logik";

const K = "k";
const C = "c";
const firmen = [
  { id: K, name: "Kottke-Umzüge" },
  { id: C, name: "Ceylan Operations" },
];
const saldo = (x: Partial<FirmenSaldo> = {}): FirmenSaldo => ({ firmen: [C, K], schuldnerFirmaId: C, glaeubigerFirmaId: K, betragCents: 34000, ...x });
const posten = (x: Partial<VerrechnungPosten>): VerrechnungPosten => ({
  id: "p",
  quelleId: "p",
  art: "auszahlung",
  datum: "2026-12-13",
  betragCents: 1000,
  schuldnerFirmaId: C,
  glaeubigerFirmaId: K,
  geldortId: "g",
  geldortName: "Barkasse Kottke",
  text: "Auszahlung an Mehmet",
  dealId: null,
  dealName: null,
  employeeId: null,
  employeeName: null,
  umkehr: false,
  storniert: false,
  anteil: null,
  ...x,
});
const ort = (id: string, firmaId: string, art: GeldortAnsicht["art"], aktiv = true): GeldortAnsicht => ({
  id,
  firmaId,
  firmaName: "",
  art,
  name: id,
  liegtBei: null,
  employeeId: null,
  bestandCents: 0,
  aktiv,
  startbestandCents: 0,
  startDatum: "2026-12-01",
});

describe("standText", () => {
  it("nennt Schuldner, Gläubiger und Betrag mit Kurznamen", () => {
    expect(standText(saldo(), firmen)).toBe("Ceylan schuldet Kottke-Umzüge 340 €");
  });
  it("quitt", () => {
    expect(standText(saldo({ schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 }), firmen)).toBe("Ceylan und Kottke-Umzüge sind quitt.");
  });
});

describe("standKarte (Übersicht)", () => {
  it("ein Paar: Betrag und Satz", () => {
    expect(standKarte([saldo()], firmen)).toEqual({ wertCents: 34000, satz: "Ceylan schuldet Kottke-Umzüge 340 €", offen: true });
  });
  it("quitt", () => {
    expect(standKarte([saldo({ schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 })], firmen)).toEqual({ wertCents: 0, satz: "Ceylan und Kottke-Umzüge sind quitt.", offen: false });
  });
  it("noch keine Posten bei zwei Firmen", () => {
    expect(standKarte([], firmen)).toEqual({ wertCents: 0, satz: "Noch nichts zu verrechnen.", offen: false });
  });
  it("mehrere Paare: Summe und je Paar ein Satz", () => {
    const drei = [...firmen, { id: "x", name: "Xaver GmbH" }];
    expect(standKarte([saldo(), saldo({ firmen: [K, "x"], schuldnerFirmaId: "x", glaeubigerFirmaId: K, betragCents: 100 })], drei)).toEqual({
      wertCents: 34100,
      satz: "Ceylan schuldet Kottke-Umzüge 340 €. Xaver schuldet Kottke-Umzüge 1 €",
      offen: true,
    });
  });
  it("nur eine Firma: keine Karte", () => {
    expect(standKarte([], [firmen[0]])).toBeNull();
  });
});

describe("sichtAus und postenRichtungText", () => {
  it("Sicht: der Schuldner des Stands; ohne Stand die erste Firma des Paars", () => {
    expect(sichtAus([saldo()])).toBe(C);
    expect(sichtAus([saldo({ schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 })])).toBe(C);
    expect(sichtAus([])).toBeNull();
  });

  it.each([
    [posten({ art: "auszahlung" }), "Kottke-Umzüge zahlte für Ceylan"],
    [posten({ art: "ausgabe", umkehr: true, schuldnerFirmaId: K, glaeubigerFirmaId: C }), "Storno: Kottke-Umzüge zahlte für Ceylan"],
    [posten({ art: "einnahme", schuldnerFirmaId: K, glaeubigerFirmaId: C }), "Kundengeld für Ceylan liegt bei Kottke-Umzüge"],
    [posten({ art: "ausgleich", schuldnerFirmaId: K, glaeubigerFirmaId: C }), "Ceylan zahlte an Kottke-Umzüge"],
    [posten({ art: "ausgleich", umkehr: true, schuldnerFirmaId: C, glaeubigerFirmaId: K }), "Storno: Ceylan zahlte an Kottke-Umzüge"],
    [posten({ art: "umbuchung", schuldnerFirmaId: C, glaeubigerFirmaId: K }), "Kottke-Umzüge zahlte an Ceylan"],
  ])("%#: %s", (p, text) => {
    expect(postenRichtungText(p, firmen)).toBe(text);
  });
});

describe("ausgleichVorbelegung", () => {
  const orte = [ort("bar-c", C, "bar"), ort("bank-c", C, "bank"), ort("bank-k", K, "bank"), ort("privat", K, "inhaber"), ort("alt-k", K, "bank", false)];
  it("vom Bankkonto des Schuldners auf das Bankkonto des Gläubigers, Betrag = Stand", () => {
    expect(ausgleichVorbelegung(saldo(), orte)).toEqual({ art: "firmenausgleich", vonId: "bank-c", nachId: "bank-k", betragCents: 34000 });
  });
  it("ohne Bank die Barkasse, nie Inhaber oder Bargeld bei Mitarbeitern", () => {
    expect(ausgleichVorbelegung(saldo(), [ort("bar-c", C, "bar"), ort("p", C, "person"), ort("privat", K, "inhaber"), ort("bar-k", K, "bar")])).toEqual({
      art: "firmenausgleich",
      vonId: "bar-c",
      nachId: "bar-k",
      betragCents: 34000,
    });
  });
  it("quitt: Art vorbelegt, Orte und Betrag leer", () => {
    expect(ausgleichVorbelegung(saldo({ schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 }), orte)).toEqual({ art: "firmenausgleich", vonId: "", nachId: "", betragCents: null });
  });
});

describe("verrechnungHinweis (W2)", () => {
  it("Geldort einer anderen Firma: Satz mit Richtung; gleiche Firma oder unbekannt: nichts", async () => {
    const { verrechnungHinweis } = await import("./verrechnung-logik");
    const kottke = { id: K, name: "Kottke-Umzüge" };
    const ceylan = { id: C, name: "Ceylan Operations" };
    expect(verrechnungHinweis(ceylan, kottke)).toBe(
      "Bezahlt aus einem Geldort von Kottke-Umzüge. Das wird zwischen den Firmen verrechnet: Ceylan Operations schuldet Kottke-Umzüge diesen Betrag.",
    );
    expect(verrechnungHinweis(kottke, kottke)).toBeNull();
    expect(verrechnungHinweis(null, kottke)).toBeNull();
    expect(verrechnungHinweis(ceylan, null)).toBeNull();
  });
});
