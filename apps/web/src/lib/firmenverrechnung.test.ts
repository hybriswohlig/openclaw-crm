import { describe, expect, it } from "vitest";
import { postenAus, saldenAus, saldoSatz, wirkungCents, type VerrechnungRoh } from "./firmenverrechnung";

const K = "firma-k";
const C = "firma-c";
const START = "2026-12-12";
const orte = [
  { id: "bank-k", firmaId: K, name: "Bankkonto FINOM", startDatum: START },
  { id: "kasse-k", firmaId: K, name: "Barkasse Kottke", startDatum: START },
  { id: "kasse-c", firmaId: C, name: "Barkasse Ceylan", startDatum: START },
  { id: "bank-c", firmaId: C, name: "Bank Ceylan", startDatum: START },
  { id: "privat", firmaId: K, name: "Dario privat", startDatum: START },
  { id: "bank-c-neu", firmaId: C, name: "Neue Bank Ceylan", startDatum: "2027-02-01" },
];
const leer: VerrechnungRoh = { auszahlungen: [], ausgaben: [], einnahmen: [], umbuchungen: [] };
const umbuchung = (x: Partial<VerrechnungRoh["umbuchungen"][number]> = {}) => ({
  id: "u",
  datum: START,
  betragCents: 100,
  vonGeldortId: "kasse-c",
  nachGeldortId: "bank-k",
  istAusgleich: true,
  istStorno: false,
  storniert: false,
  text: "Ausgleich zwischen den Firmen",
  ...x,
});
const name = (id: string) => (id === K ? "Kottke" : "Ceylan");
const euro = (c: number) => `${(c / 100).toFixed(2).replace(".", ",")} €`;

const auszahlung = (x: Partial<VerrechnungRoh["auszahlungen"][number]> = {}) => ({
  id: "l1",
  datum: "2026-12-13",
  betragCents: 20000,
  geldortId: "kasse-k",
  firmaId: C,
  employeeId: "p1",
  employeeName: "Mehmet",
  dealId: null,
  dealName: null,
  storniert: false,
  ...x,
});

describe("postenAus", () => {
  it("Auszahlung aus der Kasse von Kottke für Lohn von Ceylan: Ceylan schuldet Kottke", () => {
    const [p, ...rest] = postenAus({ ...leer, auszahlungen: [auszahlung()] }, orte, START);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ art: "auszahlung", betragCents: 20000, schuldnerFirmaId: C, glaeubigerFirmaId: K, umkehr: false, geldortName: "Barkasse Kottke", text: "Auszahlung an Mehmet" });
  });

  it("gleiche Firma, ohne Geldort, unbekannter Geldort, ohne Firma, vor dem Start: kein Posten", () => {
    const roh = {
      ...leer,
      auszahlungen: [
        auszahlung({ id: "a", firmaId: K }),
        auszahlung({ id: "b", geldortId: null }),
        auszahlung({ id: "c", geldortId: "weg" }),
        auszahlung({ id: "d", firmaId: null }),
        auszahlung({ id: "e", datum: "2026-12-11" }),
      ],
    };
    expect(postenAus(roh, orte, START)).toEqual([]);
  });

  it("ohne Start (featureStart null) gibt es keine Posten", () => {
    expect(postenAus({ ...leer, auszahlungen: [auszahlung()] }, orte, null)).toEqual([]);
  });

  it("Storno dreht die Richtung, Original und Storno heben sich auf", () => {
    const posten = postenAus({ ...leer, auszahlungen: [auszahlung({ storniert: true }), auszahlung({ id: "l2", betragCents: -20000 })] }, orte, START);
    expect(posten.find((p) => p.id === "l2")).toMatchObject({ umkehr: true, schuldnerFirmaId: K, glaeubigerFirmaId: C, betragCents: 20000 });
    expect(saldenAus(posten)).toEqual([{ firmen: [C, K], schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 }]);
  });

  it("Ausgabe aus Ceylans Kasse für einen Kottke-Auftrag: Kottke schuldet Ceylan", () => {
    const [p] = postenAus(
      { ...leer, ausgaben: [{ id: "x1", datum: START, betragCents: 4590, geldortId: "kasse-c", firmaId: K, text: "Tanken", dealId: "d1", dealName: "Umzug Meier", anteile: [], storniert: false }] },
      orte,
      START,
    );
    expect(p).toMatchObject({ art: "ausgabe", schuldnerFirmaId: K, glaeubigerFirmaId: C, betragCents: 4590, dealName: "Umzug Meier", anteil: null });
  });

  it("aufgeteilte Ausgabe: nur Anteile an Aufträgen der anderen Firma zählen, je Anteil ein Posten", () => {
    const posten = postenAus(
      {
        ...leer,
        ausgaben: [
          {
            id: "x2",
            datum: START,
            betragCents: 90000,
            geldortId: "bank-k",
            firmaId: K,
            text: "Sixt",
            dealId: null,
            dealName: null,
            storniert: false,
            anteile: [
              { dealId: "d1", dealName: "Umzug Meier", firmaId: K, betragCents: 30000 },
              { dealId: "d2", dealName: "Umzug Yilmaz", firmaId: C, betragCents: 30000 },
              { dealId: "d3", dealName: "Umzug Ohne", firmaId: null, betragCents: 30000 },
            ],
          },
        ],
      },
      orte,
      START,
    );
    expect(posten).toHaveLength(1);
    expect(posten[0]).toMatchObject({ id: "x2:d2", quelleId: "x2", schuldnerFirmaId: C, glaeubigerFirmaId: K, betragCents: 30000, anteil: { gesamtCents: 90000, auftraege: 3 } });
  });

  it("Storno einer aufgeteilten Ausgabe: gespiegelte Anteile drehen die Richtung", () => {
    const anteile = (v: number) => [
      { dealId: "d1", dealName: null, firmaId: K, betragCents: v * 500 },
      { dealId: "d2", dealName: null, firmaId: C, betragCents: v * 500 },
    ];
    const posten = postenAus(
      {
        ...leer,
        ausgaben: [
          { id: "o", datum: START, betragCents: 1000, geldortId: "bank-k", firmaId: K, text: "", dealId: null, dealName: null, storniert: true, anteile: anteile(1) },
          { id: "s", datum: START, betragCents: -1000, geldortId: "bank-k", firmaId: K, text: "", dealId: null, dealName: null, storniert: false, anteile: anteile(-1) },
        ],
      },
      orte,
      START,
    );
    expect(posten.map((p) => [p.id, p.schuldnerFirmaId, p.umkehr])).toEqual([
      ["o:d2", C, false],
      ["s:d2", K, true],
    ]);
    expect(saldenAus(posten)[0].betragCents).toBe(0);
  });

  it("Kundenzahlung eines Ceylan-Auftrags auf das Konto von Kottke: Kottke schuldet Ceylan", () => {
    const [p] = postenAus(
      { ...leer, einnahmen: [{ id: "z1", datum: START, betragCents: 120000, geldortId: "bank-k", firmaId: C, text: "Familie Yilmaz", dealId: "d2", dealName: "Umzug Yilmaz", storniert: false }] },
      orte,
      START,
    );
    expect(p).toMatchObject({ art: "einnahme", schuldnerFirmaId: K, glaeubigerFirmaId: C, betragCents: 120000 });
  });

  it("Ausgleich von Ceylan an Kottke senkt die Schuld von Ceylan; sein Storno hebt das wieder auf", () => {
    const schuld = auszahlung({ betragCents: 50000 });
    const ausgleich = umbuchung({ id: "u1", betragCents: 34000, vonGeldortId: "bank-c", nachGeldortId: "bank-k", text: "Ausgleich zwischen den Firmen: Dezember" });
    const mit = postenAus({ ...leer, auszahlungen: [schuld], umbuchungen: [ausgleich] }, orte, START);
    expect(mit.find((p) => p.id === "u1")).toMatchObject({ art: "ausgleich", schuldnerFirmaId: K, glaeubigerFirmaId: C, text: "Ausgleich zwischen den Firmen: Dezember", geldortName: "Bank Ceylan nach Bankkonto FINOM" });
    expect(saldenAus(mit)).toEqual([{ firmen: [C, K], schuldnerFirmaId: C, glaeubigerFirmaId: K, betragCents: 16000 }]);

    const storno = { ...ausgleich, id: "u2", vonGeldortId: "bank-k", nachGeldortId: "bank-c", istStorno: true, text: "Ausgleich zwischen den Firmen: Dezember" };
    const danach = postenAus({ ...leer, auszahlungen: [schuld], umbuchungen: [{ ...ausgleich, storniert: true }, storno] }, orte, START);
    expect(danach.find((p) => p.id === "u2")?.umkehr).toBe(true);
    expect(saldenAus(danach)[0]).toMatchObject({ schuldnerFirmaId: C, betragCents: 50000 });
  });

  it("Umbuchung innerhalb einer Firma oder mit nur einem Geldort zählt nicht", () => {
    expect(postenAus({ ...leer, umbuchungen: [umbuchung({ vonGeldortId: "bank-k", nachGeldortId: "kasse-k" }), umbuchung({ id: "v", vonGeldortId: "bank-k", nachGeldortId: null })] }, orte, START)).toEqual([]);
  });

  it("W3: jede Umbuchung über Kreuz zählt wie ein Ausgleich, mit ihrer Art als Posten „umbuchung“", () => {
    // Rückzahlung Barkasse Ceylan an Dario privat (Kottke): Ceylan hat gezahlt, Kottke schuldet Ceylan.
    const rueck = umbuchung({ id: "r", betragCents: 2500, vonGeldortId: "kasse-c", nachGeldortId: "privat", istAusgleich: false, text: "Inhaber: Handy" });
    // Abhebung FINOM (Kottke) in die Barkasse Ceylan: Ceylan hält Geld von Kottke.
    const ab = umbuchung({ id: "a", betragCents: 20000, vonGeldortId: "bank-k", nachGeldortId: "kasse-c", istAusgleich: false, text: "Abhebung" });
    const abStorno = umbuchung({ id: "s", betragCents: 20000, vonGeldortId: "kasse-c", nachGeldortId: "bank-k", istAusgleich: false, istStorno: true, text: "Abhebung" });
    const p = postenAus({ ...leer, umbuchungen: [rueck, { ...ab, storniert: true }, abStorno] }, orte, START);
    expect(p.find((x) => x.id === "r")).toMatchObject({ art: "umbuchung", schuldnerFirmaId: K, glaeubigerFirmaId: C, text: "Inhaber: Handy" });
    expect(p.find((x) => x.id === "a")).toMatchObject({ art: "umbuchung", schuldnerFirmaId: C, glaeubigerFirmaId: K });
    expect(p.find((x) => x.id === "s")).toMatchObject({ umkehr: true, schuldnerFirmaId: K, glaeubigerFirmaId: C });
    expect(saldenAus(p)[0]).toMatchObject({ schuldnerFirmaId: K, betragCents: 2500 });
  });

  it("K2: Startdatum je Geldort wie im Bestand; bei einer Umbuchung das spätere der beiden", () => {
    const vorher = auszahlung({ id: "x", geldortId: "bank-c-neu", firmaId: K, datum: "2027-01-15" });
    const danach = auszahlung({ id: "y", geldortId: "bank-c-neu", firmaId: K, datum: "2027-02-01" });
    const u = umbuchung({ id: "z", vonGeldortId: "bank-k", nachGeldortId: "bank-c-neu", datum: "2027-01-20" });
    expect(postenAus({ ...leer, auszahlungen: [vorher, danach], umbuchungen: [u] }, orte, START).map((p) => p.id)).toEqual(["y"]);
  });

  it("K1: ein Storno folgt seinem Original (Original vor dem Start: Storno zählt nicht, auch mit späterem Datum)", () => {
    const einnahme = (x: Partial<VerrechnungRoh["einnahmen"][number]>) => ({
      id: "z",
      datum: START,
      betragCents: 12000,
      geldortId: "kasse-k",
      firmaId: C,
      text: "Bar",
      dealId: null,
      dealName: null,
      storniert: false,
      ...x,
    });
    const altOriginal = einnahme({ id: "o", datum: "2026-12-10", storniert: true });
    const stornoHeute = einnahme({ id: "s", datum: "2026-12-14", betragCents: -12000, originalDatum: "2026-12-10" });
    expect(postenAus({ ...leer, einnahmen: [altOriginal, stornoHeute] }, orte, START)).toEqual([]);
    const neuOriginal = einnahme({ id: "o2", datum: "2026-12-13", storniert: true });
    const stornoNeu = einnahme({ id: "s2", datum: "2026-12-14", betragCents: -12000, originalDatum: "2026-12-13" });
    const p = postenAus({ ...leer, einnahmen: [neuOriginal, stornoNeu] }, orte, START);
    expect(p).toHaveLength(2);
    expect(saldenAus(p)[0].betragCents).toBe(0);
  });

  it("sortiert nach Datum absteigend", () => {
    const posten = postenAus({ ...leer, auszahlungen: [auszahlung({ id: "a", datum: "2026-12-13" }), auszahlung({ id: "b", datum: "2026-12-20" })] }, orte, START);
    expect(posten.map((p) => p.id)).toEqual(["b", "a"]);
  });
});

describe("saldenAus, wirkungCents, saldoSatz", () => {
  it("Beispiel: 500 € Lohn Ceylan aus Kottke-Kasse, 120 € Kundengeld Ceylan-Auftrag bei Kottke, 40 € Ausgleich: Ceylan schuldet Kottke 340 €", () => {
    const posten = postenAus(
      {
        auszahlungen: [auszahlung({ betragCents: 50000 })],
        ausgaben: [],
        einnahmen: [{ id: "z", datum: START, betragCents: 12000, geldortId: "kasse-k", firmaId: C, text: "Bar", dealId: null, dealName: null, storniert: false }],
        umbuchungen: [umbuchung({ betragCents: 4000 })],
      },
      orte,
      START,
    );
    const [s] = saldenAus(posten);
    expect(s).toEqual({ firmen: [C, K], schuldnerFirmaId: C, glaeubigerFirmaId: K, betragCents: 34000 });
    expect(saldoSatz(s, name, euro)).toBe("Ceylan schuldet Kottke 340,00 €");
    expect(posten.reduce((x, p) => x + wirkungCents(p, C), 0)).toBe(34000);
    expect(posten.map((p) => [p.art, wirkungCents(p, C)])).toEqual(
      expect.arrayContaining([
        ["auszahlung", 50000],
        ["einnahme", -12000],
        ["ausgleich", -4000],
      ]),
    );
  });

  it("quitt", () => {
    expect(saldoSatz({ firmen: [C, K], schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 }, name, euro)).toBe("Ceylan und Kottke sind quitt.");
  });

  it("keine Posten: keine Salden", () => {
    expect(saldenAus([])).toEqual([]);
  });
});
