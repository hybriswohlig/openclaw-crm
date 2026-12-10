import { describe, expect, it } from "vitest";
import {
  betragCents,
  deDatum,
  deltaCents,
  fehlendeGeldorte,
  firmaAbweichend,
  firmaAbweichungHindernisse,
  geloeschteFirmaHindernisse,
  lohnDoppelt,
  lohnDoppeltText,
  planOhnePersonen,
  GEGENBUCHUNG_TEXT,
  saldenJe,
  saldenVergleichen,
  schluessel,
  hostAusUrl,
  istGepoolt,
  planCode,
  planKanonisch,
  stichtagGegenAltbuchungen,
  stichtagPruefen,
  uebertragPlanen,
  uebertragsZeilen,
  type AltZeile,
  type PlanInhalt,
  type UebertragVorhanden,
} from "./geld-uebertrag";
import { execFileSync } from "node:child_process";
import {
  befehl,
  DAZWISCHEN,
  fehlerText,
  GeldStartFehler,
  NachCommitFehler,
  optionenAusUmgebung,
  RUHIGE_ZEIT,
  abbruchGrund,
  schreibAdressePruefen,
  tagMinus,
} from "../../scripts/geld-start";

const K = "firma-k";
const C = "firma-c";

const z = (employeeId: string, firmaId: string | null, kind: AltZeile["kind"], betrag: string, quelle: string | null = null): AltZeile => ({
  employeeId,
  firmaId,
  kind,
  betrag,
  quelle,
});

/** Eine Übertragszeile oder Gegenbuchung, wie das Skript sie liest. */
const r = (
  employeeId: string,
  firmaId: string,
  kind: UebertragVorhanden["kind"],
  betrag: string,
  extra: Partial<UebertragVorhanden> = {},
): UebertragVorhanden => ({ employeeId, firmaId, kind, betrag, quelle: "uebertrag", aktiv: true, dealId: null, beschreibung: "Altsaldo bis 01.12.2026", ...extra });
const gegen = (employeeId: string, firmaId: string, kind: UebertragVorhanden["kind"], betrag: string, extra: Partial<UebertragVorhanden> = {}) =>
  r(employeeId, firmaId, kind, betrag, { quelle: "korrektur", beschreibung: GEGENBUCHUNG_TEXT, ...extra });
/** Sauberes Paar wie vom Skript geschrieben: Gegenbuchung −B und Übertrag +B. */
const u = (employeeId: string, firmaId: string, kind: UebertragVorhanden["kind"], betrag: string): UebertragVorhanden[] => [
  gegen(employeeId, firmaId, kind, `-${betrag}`),
  r(employeeId, firmaId, kind, betrag),
];

describe("betragCents / deltaCents", () => {
  it("liest Text exakt in Cent, auch negativ", () => {
    expect(betragCents("0.10")).toBe(10);
    expect(betragCents("0.20")).toBe(20);
    expect(betragCents("-12.50")).toBe(-1250);
    expect(betragCents("1234567.89")).toBe(123456789);
    expect(betragCents("7")).toBe(700);
  });
  it("wirft bei Unsinn", () => {
    expect(() => betragCents("abc")).toThrow("Ungültiger Betrag");
    expect(() => betragCents("1.234")).toThrow();
  });
  it("Vorzeichen aus Art und Betrag, nie -0", () => {
    expect(deltaCents("earning", "10.00")).toBe(1000);
    expect(deltaCents("reimbursement", "10.00")).toBe(1000);
    expect(deltaCents("payment", "10.00")).toBe(-1000);
    expect(deltaCents("in_kind", "10.00")).toBe(-1000);
    expect(deltaCents("payment", "-10.00")).toBe(1000);
    expect(Object.is(deltaCents("payment", "0.00"), 0)).toBe(true);
  });
});

describe("uebertragPlanen", () => {
  it("positiver Saldo: Forderung", () => {
    const p = uebertragPlanen([z("a", K, "earning", "100.00"), z("a", K, "payment", "40.00")], []);
    expect(p.zuSchreiben).toEqual([{ employeeId: "a", firmaId: K, saldoCents: 6000 }]);
    expect(p.summenJeFirma).toEqual([{ firmaId: K, schuldCents: 6000, vorschussCents: 0 }]);
    expect(p.ausgeglichen).toEqual([]);
    expect(p.ohneFirma).toEqual([]);
  });

  it("negativer Saldo: zu viel gezahlt, als Vorschuss summiert", () => {
    const p = uebertragPlanen([z("b", K, "earning", "100.00"), z("b", K, "payment", "150.00"), z("b", K, "in_kind", "5.00")], []);
    expect(p.zuSchreiben).toEqual([{ employeeId: "b", firmaId: K, saldoCents: -5500 }]);
    expect(p.summenJeFirma).toEqual([{ firmaId: K, schuldCents: 0, vorschussCents: 5500 }]);
  });

  it("Saldo 0: nur gezählt, nichts zu schreiben", () => {
    const p = uebertragPlanen([z("e", K, "earning", "20.00"), z("e", K, "payment", "20.00")], []);
    expect(p.zuSchreiben).toEqual([]);
    expect(p.ausgeglichen).toEqual([{ employeeId: "e", firmaId: K, saldoCents: 0 }]);
    expect(p.summenJeFirma).toEqual([]);
  });

  it("mehrere Firmen je Person getrennt, ein Vorschuss bei der einen hebt keine Schuld bei der anderen auf", () => {
    const p = uebertragPlanen(
      [z("c", K, "earning", "30.00"), z("c", C, "earning", "70.00"), z("c", C, "payment", "100.00"), z("d", K, "reimbursement", "12.34")],
      [],
    );
    expect(p.zuSchreiben).toEqual([
      { employeeId: "c", firmaId: C, saldoCents: -3000 },
      { employeeId: "c", firmaId: K, saldoCents: 3000 },
      { employeeId: "d", firmaId: K, saldoCents: 1234 },
    ]);
    expect(p.summenJeFirma).toEqual([
      { firmaId: C, schuldCents: 0, vorschussCents: 3000 },
      { firmaId: K, schuldCents: 4234, vorschussCents: 0 },
    ]);
  });

  it("Zeilen mit quelle zählen nicht zum Altsaldo", () => {
    const p = uebertragPlanen(
      [
        z("f", K, "earning", "10.00"),
        z("f", K, "earning", "99.00", "lohn"),
        z("f", K, "payment", "50.00", "auszahlung"),
        z("f", K, "earning", "-10.00", "korrektur"),
        z("g", K, "earning", "25.00", "spritgeld"),
      ],
      [],
    );
    expect(p.zuSchreiben).toEqual([{ employeeId: "f", firmaId: K, saldoCents: 1000 }]);
  });

  it("schon übertragen, Altsaldo unverändert: still übersprungen, auch mit Saldo ≠ 0", () => {
    const p = uebertragPlanen(
      [z("h", K, "earning", "80.00"), z("h", C, "earning", "20.00"), z("h", C, "earning", "-20.00"), z("n", K, "earning", "5.00")],
      u("h", K, "earning", "80.00"),
    );
    expect(p.schonUebertragen).toEqual([{ employeeId: "h", firmaId: K, saldoCents: 8000 }]);
    expect(p.abweichungen).toEqual([]);
    expect(p.zuSchreiben).toEqual([{ employeeId: "n", firmaId: K, saldoCents: 500 }]);
    expect(p.ausgeglichen).toEqual([]);
  });

  it("schon übertragen als Vorschuss (payment): zählt mit Minus, gleich dem Altsaldo", () => {
    const p = uebertragPlanen([z("v", K, "earning", "100.00"), z("v", K, "payment", "150.00")], u("v", K, "payment", "50.00"));
    expect(p.schonUebertragen).toEqual([{ employeeId: "v", firmaId: K, saldoCents: -5000 }]);
    expect(p.abweichungen).toEqual([]);
    expect(p.zuSchreiben).toEqual([]);
  });

  it("Fall A: Altzeile nach dem Übertrag von 100 auf 120 € geändert: Abweichung 20 €, nichts geschrieben", () => {
    const p = uebertragPlanen([z("a", K, "earning", "120.00")], u("a", K, "earning", "100.00"));
    expect(p.zuSchreiben).toEqual([]);
    expect(p.schonUebertragen).toEqual([]);
    expect(p.abweichungen).toEqual([
      {
        employeeId: "a",
        grund: "betrag",
        firmen: [{ firmaId: K, uebertragenCents: 10000, altCents: 12000, differenzCents: 2000 }],
        gesamtUebertragenCents: 10000,
        gesamtAltCents: 12000,
      },
    ]);
  });

  it("Fall B: Auftrag nach dem Übertrag zu einer anderen Firma: Abweichung bei beiden Firmen, kein zweiter Übertrag", () => {
    // Übertrag 70 € bei C; die Altzeile ohne gespeicherte Firma hängt heute über den Auftrag an K.
    const p = uebertragPlanen([z("b", K, "earning", "70.00")], u("b", C, "earning", "70.00"));
    expect(p.zuSchreiben).toEqual([]);
    expect(p.summenJeFirma).toEqual([]);
    expect(p.abweichungen).toEqual([
      {
        employeeId: "b",
        grund: "betrag",
        firmen: [
          { firmaId: C, uebertragenCents: 7000, altCents: 0, differenzCents: -7000 },
          { firmaId: K, uebertragenCents: 0, altCents: 7000, differenzCents: 7000 },
        ].sort((x, y) => x.firmaId.localeCompare(y.firmaId)),
        gesamtUebertragenCents: 7000,
        gesamtAltCents: 7000,
      },
    ]);
  });

  it("Übertrag bei einer Firma, neuer nie übertragener Altsaldo bei einer anderen: blockiert, nichts geschrieben", () => {
    const p = uebertragPlanen([z("c", K, "earning", "80.00"), z("c", C, "earning", "5.00")], u("c", K, "earning", "80.00"));
    expect(p.zuSchreiben).toEqual([]);
    expect(p.schonUebertragen).toEqual([]);
    expect(p.abweichungen).toHaveLength(1);
    expect(p.abweichungen[0].firmen).toEqual(
      [
        { firmaId: K, uebertragenCents: 8000, altCents: 8000, differenzCents: 0 },
        { firmaId: C, uebertragenCents: 0, altCents: 500, differenzCents: 500 },
      ].sort((x, y) => x.firmaId.localeCompare(y.firmaId)),
    );
  });

  it("nur die Übertragszeile storniert (wie die App: Storno-Korrektur, Gegenbuchung bleibt): Abweichung „geändert“, nicht neu geplant", () => {
    const p = uebertragPlanen(
      [z("s", K, "earning", "30.00")],
      [
        gegen("s", K, "earning", "-30.00"),
        r("s", K, "earning", "30.00", { aktiv: false }),
        r("s", K, "earning", "-30.00", { quelle: "korrektur", beschreibung: "Storno: Altsaldo bis 01.12.2026" }),
      ],
    );
    expect(p.zuSchreiben).toEqual([]);
    expect(p.schonUebertragen).toEqual([]);
    expect(p.abweichungen).toEqual([
      {
        employeeId: "s",
        grund: "geaendert",
        firmen: [{ firmaId: K, uebertragenCents: 0, altCents: 3000, differenzCents: 3000 }],
        gesamtUebertragenCents: 0,
        gesamtAltCents: 3000,
      },
    ]);
  });

  it("beide Zeilen storniert: aufgelistet, nicht neu geplant", () => {
    const p = uebertragPlanen(
      [z("t", K, "earning", "30.00")],
      [gegen("t", K, "earning", "-30.00", { aktiv: false }), r("t", K, "earning", "30.00", { aktiv: false })],
    );
    expect(p.zuSchreiben).toEqual([]);
    expect(p.abweichungen.map((a) => [a.employeeId, a.grund])).toEqual([["t", "geaendert"]]);
  });

  it("Übertragszeile gelöscht, Gegenbuchung noch da: aufgelistet, nicht neu geplant", () => {
    const p = uebertragPlanen([z("d", C, "payment", "50.00")], [gegen("d", C, "payment", "-50.00")]);
    expect(p.zuSchreiben).toEqual([]);
    expect(p.ausgeglichen).toEqual([]);
    expect(p.abweichungen).toEqual([
      {
        employeeId: "d",
        grund: "geaendert",
        firmen: [{ firmaId: C, uebertragenCents: 0, altCents: -5000, differenzCents: -5000 }],
        gesamtUebertragenCents: 0,
        gesamtAltCents: -5000,
      },
    ]);
  });

  it("Gegenbuchung mit anderem Betrag oder an einem Auftrag zählt nicht als sauberes Paar", () => {
    const anders = uebertragPlanen([z("x", K, "earning", "30.00")], [gegen("x", K, "earning", "-29.99"), r("x", K, "earning", "30.00")]);
    expect(anders.abweichungen.map((a) => a.grund)).toEqual(["geaendert"]);
    // Andere Korrekturen (anderer Text oder mit Auftrag) machen niemanden zum „hatte einen Übertrag“.
    const fremd = uebertragPlanen(
      [z("y", K, "earning", "30.00")],
      [gegen("y", K, "earning", "-5.00", { dealId: "deal-1" }), gegen("y", K, "earning", "-5.00", { beschreibung: "Korrektur: Lohn" })],
    );
    expect(fremd.zuSchreiben).toEqual([{ employeeId: "y", firmaId: K, saldoCents: 3000 }]);
    expect(fremd.abweichungen).toEqual([]);
  });

  it("Cent exakt: 0,10 + 0,20 = 0,30, keine Gleitkomma-Reste", () => {
    const zeilen = [z("i", K, "earning", "0.10"), z("i", K, "earning", "0.20")];
    for (let n = 0; n < 97; n++) zeilen.push(z("i", K, "earning", "0.01"));
    zeilen.push(z("i", K, "payment", "1.27"));
    const p = uebertragPlanen(zeilen, []);
    // 10 + 20 + 97 - 127 = 0
    expect(p.zuSchreiben).toEqual([]);
    expect(p.ausgeglichen).toEqual([{ employeeId: "i", firmaId: K, saldoCents: 0 }]);
    const q = uebertragPlanen([z("j", K, "earning", "0.10"), z("j", K, "earning", "0.20")], []);
    expect(q.zuSchreiben[0].saldoCents).toBe(30);
  });

  it("Person nur ohne Firma: nicht zu schreiben, Saldo und Anzahl je Person", () => {
    const p = uebertragPlanen([z("o", null, "earning", "40.00"), z("o", null, "earning", "10.00"), z("o", null, "payment", "5.00")], []);
    expect(p.zuSchreiben).toEqual([]);
    expect(p.ausgeglichen).toEqual([]);
    expect(p.ohneFirma).toEqual([{ employeeId: "o", saldoCents: 4500, anzahl: 3 }]);
    expect(p.summenJeFirma).toEqual([]);
  });

  it("ohne Firma zählt nicht in den Saldo bei einer Firma derselben Person", () => {
    const p = uebertragPlanen([z("p", null, "earning", "40.00"), z("p", K, "earning", "10.00")], []);
    expect(p.zuSchreiben).toEqual([{ employeeId: "p", firmaId: K, saldoCents: 1000 }]);
    expect(p.ohneFirma).toEqual([{ employeeId: "p", saldoCents: 4000, anzahl: 1 }]);
  });

  it("negative Altbeträge (alte Korrekturen) zählen mit Vorzeichen", () => {
    const p = uebertragPlanen([z("q", K, "earning", "50.00"), z("q", K, "earning", "-20.00")], []);
    expect(p.zuSchreiben).toEqual([{ employeeId: "q", firmaId: K, saldoCents: 3000 }]);
  });
});

describe("uebertragsZeilen", () => {
  it("positiv: earning −B korrektur, earning +B uebertrag", () => {
    expect(uebertragsZeilen({ saldoCents: 5030 }, "2026-12-10")).toEqual([
      { kind: "earning", betragCents: -5030, quelle: "korrektur", beschreibung: GEGENBUCHUNG_TEXT },
      { kind: "earning", betragCents: 5030, quelle: "uebertrag", beschreibung: "Altsaldo bis 10.12.2026" },
    ]);
  });
  it("negativ: payment −|B| korrektur, payment +|B| uebertrag", () => {
    expect(uebertragsZeilen({ saldoCents: -5000 }, "2026-12-01")).toEqual([
      { kind: "payment", betragCents: -5000, quelle: "korrektur", beschreibung: "Übertrag Altsaldo (Gegenbuchung)" },
      { kind: "payment", betragCents: 5000, quelle: "uebertrag", beschreibung: "Altsaldo bis 01.12.2026 (zu viel gezahlt)" },
    ]);
  });
  it("das Paar ändert den Saldo nicht", () => {
    for (const s of [1, 5030, -1, -5000, 123456789]) {
      const paar = uebertragsZeilen({ saldoCents: s }, "2026-12-10");
      const summe = paar.reduce((acc, r) => acc + deltaCents(r.kind, (r.betragCents / 100).toFixed(2)), 0);
      expect(summe).toBe(0);
    }
  });
  it("Saldo 0 oder krumm: Fehler", () => {
    expect(() => uebertragsZeilen({ saldoCents: 0 }, "2026-12-10")).toThrow();
    expect(() => uebertragsZeilen({ saldoCents: 1.5 }, "2026-12-10")).toThrow();
  });
});

describe("stichtagPruefen / deDatum", () => {
  it("leer → heute", () => {
    expect(stichtagPruefen(undefined, "2026-12-10")).toEqual({ stichtag: "2026-12-10" });
    expect(stichtagPruefen("  ", "2026-12-10")).toEqual({ stichtag: "2026-12-10" });
  });
  it("gültig und nicht in der Zukunft", () => {
    expect(stichtagPruefen("2026-11-30", "2026-12-10")).toEqual({ stichtag: "2026-11-30" });
    expect(stichtagPruefen("2026-12-10", "2026-12-10")).toEqual({ stichtag: "2026-12-10" });
  });
  it("Fehler: Form, Kalender, Zukunft", () => {
    expect(stichtagPruefen("10.12.2026", "2026-12-10")).toHaveProperty("fehler");
    expect(stichtagPruefen("2026-02-30", "2026-12-10")).toHaveProperty("fehler");
    expect(stichtagPruefen("2026-12-11", "2026-12-10")).toEqual({ fehler: "STICHTAG 11.12.2026 liegt in der Zukunft (heute ist 10.12.2026)." });
  });
  it("deDatum", () => {
    expect(deDatum("2026-01-05")).toBe("05.01.2026");
    expect(() => deDatum("2026-1-5")).toThrow();
  });
});

describe("saldenJe / saldenVergleichen", () => {
  it("summiert alle Herkünfte je Person und Firma", () => {
    const m = saldenJe([
      { employeeId: "a", firmaId: K, kind: "earning", betrag: "10.00" },
      { employeeId: "a", firmaId: K, kind: "earning", betrag: "-10.00" },
      { employeeId: "a", firmaId: null, kind: "payment", betrag: "3.00" },
    ]);
    expect(m.get(schluessel("a", K))).toBe(0);
    expect(m.get(schluessel("a", null))).toBe(-300);
  });
  it("findet Abweichungen, fehlender Schlüssel = 0", () => {
    const vorher = new Map([["a|k", 100], ["b|k", 0]]);
    const nachher = new Map([["a|k", 100], ["c|k", 5]]);
    expect(saldenVergleichen(vorher, nachher)).toEqual([{ schluessel: "c|k", vorherCents: 0, nachherCents: 5 }]);
    expect(saldenVergleichen(vorher, new Map([["a|k", 100]]))).toEqual([]);
  });
});

describe("fehlendeGeldorte", () => {
  it("vergleicht je Firma, ohne Rand und Groß/klein", () => {
    const soll = [
      { firmaId: K, name: "Bankkonto FINOM" },
      { firmaId: K, name: "PayPal" },
      { firmaId: C, name: "Barkasse Ceylan" },
      { firmaId: C, name: "PayPal" },
    ];
    const r = fehlendeGeldorte(soll, [
      { firmaId: K, name: "  bankkonto finom " },
      { firmaId: K, name: "PAYPAL" },
      { firmaId: K, name: "Barkasse Ceylan" },
    ]);
    expect(r.da.map((s) => `${s.firmaId}:${s.name}`)).toEqual([`${K}:Bankkonto FINOM`, `${K}:PayPal`]);
    expect(r.fehlt.map((s) => `${s.firmaId}:${s.name}`)).toEqual([`${C}:Barkasse Ceylan`, `${C}:PayPal`]);
  });
});

describe("stichtagGegenAltbuchungen", () => {
  it("Stichtag am oder nach der jüngsten Altbuchung: in Ordnung", () => {
    expect(stichtagGegenAltbuchungen("2026-12-01", ["2026-10-15", "2026-12-01", "2026-11-30"])).toBeNull();
    expect(stichtagGegenAltbuchungen("2026-12-10", ["2026-10-15"])).toBeNull();
    expect(stichtagGegenAltbuchungen("2026-12-10", [])).toBeNull();
  });
  it("Stichtag vor der jüngsten Altbuchung: Abbruch mit Datum", () => {
    expect(stichtagGegenAltbuchungen("2026-12-01", ["2026-10-15", "2026-12-08", "2026-11-30"])).toBe(
      "Der Stichtag liegt vor der jüngsten Altbuchung (08.12.2026). Bitte ohne STICHTAG starten oder ein späteres Datum wählen.",
    );
  });
  it("ohne STICHTAG (heute) und Altbuchung in der Zukunft: eigener Text", () => {
    expect(stichtagGegenAltbuchungen("2026-12-10", ["2026-12-24"], false)).toContain("Der Stichtag (heute) liegt vor der jüngsten Altbuchung (24.12.2026).");
  });
});

describe("planCode", () => {
  const basis: PlanInhalt = {
    ws: "ws-1",
    stichtag: "2026-12-01",
    ohneUebertrag: false,
    firmaAbweichungOk: false,
    geldorte: [
      { firmaId: K, name: "PayPal", art: "paypal", liegtBeiText: null, startDatum: "2026-12-10" },
      { firmaId: C, name: "Barkasse Ceylan", art: "bar", liegtBeiText: null, startDatum: "2026-12-10" },
    ],
    einstellungen: [{ firmaId: K, cents: 1500 }],
    paare: [
      { employeeId: "a", firmaId: K, saldoCents: 5030 },
      { employeeId: "b", firmaId: K, saldoCents: -5000 },
    ],
  };
  const code = planCode(basis);

  it("10 Hex-Zeichen, gleiche Daten gleicher Code, Reihenfolge egal", () => {
    expect(code).toMatch(/^[0-9a-f]{10}$/);
    expect(planCode(structuredClone(basis))).toBe(code);
    expect(planCode({ ...basis, geldorte: [...basis.geldorte].reverse(), paare: [...basis.paare].reverse() })).toBe(code);
  });

  it("jede Änderung ergibt einen anderen Code", () => {
    const andere = [
      { ...basis, paare: [{ ...basis.paare[0], saldoCents: 5031 }, basis.paare[1]] },
      { ...basis, stichtag: "2026-12-02" },
      { ...basis, geldorte: [...basis.geldorte, { firmaId: K, name: "Dario privat", art: "inhaber", liegtBeiText: null, startDatum: "2026-12-10" }] },
      { ...basis, geldorte: basis.geldorte.map((g) => ({ ...g, startDatum: "2026-12-11" })) },
      { ...basis, einstellungen: [] },
      { ...basis, ohneUebertrag: true },
      { ...basis, firmaAbweichungOk: true },
      { ...basis, ws: "ws-2" },
      { ...basis, paare: [basis.paare[0], { ...basis.paare[1], firmaId: C }] },
      { ...basis, paare: [basis.paare[0]] },
    ];
    for (const a of andere) expect(planCode(a)).not.toBe(code);
  });

  it("OHNE_UEBERTRAG: Paare zählen nicht, Art und Beschreibung der Zeilen sind drin", () => {
    expect(planCode({ ...basis, ohneUebertrag: true })).toBe(planCode({ ...basis, ohneUebertrag: true, paare: [] }));
    expect(planKanonisch(basis)).toContain('"payment",-5000,"korrektur"');
    expect(planKanonisch(basis)).toContain("Altsaldo bis 01.12.2026");
  });
});

describe("fehlerText", () => {
  it("unerwarteter Fehler: nur Text und Code, keine Verbindungsdaten", () => {
    const err = Object.assign(new Error("relation \"geldorte\" does not exist"), {
      code: "42P01",
      connection: { host: "geheim.example", password: "pw-geheim", url: "postgres://u:pw-geheim@geheim.example/db" },
      query: "select 1",
    });
    const t = fehlerText(err);
    expect(t).toBe('ABBRUCH: unerwarteter Fehler, nichts weiter geschrieben. relation "geldorte" does not exist (Code 42P01)');
    expect(t).not.toContain("geheim");
  });
  it("bekannter Fehler, Objekt ohne Text, kein Objekt", () => {
    expect(fehlerText(new GeldStartFehler("Nichts geschrieben."))).toBe("ABBRUCH: Nichts geschrieben.");
    expect(fehlerText({ connection: { password: "pw-geheim" } })).toBe("ABBRUCH: unerwarteter Fehler, nichts weiter geschrieben. ohne Fehlertext");
    expect(fehlerText("postgres://u:pw-geheim@h/db")).not.toContain("geheim");
    expect(fehlerText({ message: "x", code: { password: "pw" } })).toBe("ABBRUCH: unerwarteter Fehler, nichts weiter geschrieben. x");
  });
});

describe("hostAusUrl / istGepoolt", () => {
  it("Host nach dem letzten @, ohne Port und Pfad; sonst null", () => {
    expect(hostAusUrl("postgres://u:pw@ep-abc-123.eu-central-1.aws.neon.tech/neondb?sslmode=require")).toBe("ep-abc-123.eu-central-1.aws.neon.tech");
    expect(hostAusUrl("postgresql://u:p@ss@Db.Example.com:5432/x")).toBe("db.example.com");
    expect(hostAusUrl("postgres://u:pa/ss@host.example/db")).toBe("host.example");
    expect(hostAusUrl("postgres://u:geheim@host/db?x=a@b")).toBe("host");
    for (const schlecht of ["mysql://u:geheim@h/db", "postgres://u:ge?heim@h/db", "postgres://u:geheim@ho_st/db", "postgres://u:geheim@/db", "geheim", "", null, undefined]) {
      expect(hostAusUrl(schlecht)).toBeNull();
    }
  });
  it("gepoolt: Host mit „-pooler“ (Groß/klein egal)", () => {
    expect(istGepoolt("postgres://u:pw@ep-abc-123-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require")).toBe(true);
    expect(istGepoolt("postgres://u:pw@EP-ABC-POOLER.neon.tech/db")).toBe(true);
    expect(istGepoolt("postgres://u:pw@ep-abc-123.eu-central-1.aws.neon.tech/neondb")).toBe(false);
    // „-pooler“ nur im Passwort zählt nicht.
    expect(istGepoolt("postgres://u:x-pooler@ep-abc.neon.tech/db")).toBe(false);
    expect(istGepoolt("postgres://test@127.0.0.1:5432/t")).toBe(false);
  });
  it("Schreiben auf gepoolter Adresse: Abbruch ohne etwas aus der Adresse", () => {
    expect(() => schreibAdressePruefen("postgres://u:pw-geheim@ep-x-pooler.neon.tech/db")).toThrow(
      "Zum Schreiben braucht das Skript die direkte Datenbank-Adresse (nicht die gepoolte). Nichts geschrieben. Bitte Claude Bescheid sagen.",
    );
    try {
      schreibAdressePruefen("postgres://u:pw-geheim@ep-x-pooler.neon.tech/db");
    } catch (e) {
      expect(String((e as Error).message)).not.toMatch(/geheim|neon\.tech/);
    }
    expect(() => schreibAdressePruefen("postgres://u:pw@ep-x.neon.tech/db")).not.toThrow();
  });
});

describe("befehl", () => {
  it("quotet nur den Wert, damit bash die Zuweisung erkennt", () => {
    const o = optionenAusUmgebung({ WORKSPACE: "a b'c", GELD_START_SKRIPT: "/x y/geld-start.sh", STICHTAG: "2026-12-01" }, "2026-12-10");
    const cmd = befehl(o, "schreiben", "0123456789");
    expect(cmd).toBe(`SCHREIBEN=j PLAN=0123456789 STICHTAG=2026-12-01 WORKSPACE='a b'\\''c' bash '/x y/geld-start.sh'`);
    // Gegenprobe mit echtem bash: die Zuweisungen kommen als Umgebung an.
    const probe = cmd.replace(/ bash '\/x y\/geld-start\.sh'$/, ` /bin/bash -c 'printf "%s|%s" "$WORKSPACE" "$PLAN"'`);
    expect(probe).not.toBe(cmd);
    expect(execFileSync("/bin/bash", ["-c", probe], { encoding: "utf8" })).toBe("a b'c|0123456789");
  });
});

describe("Hindernis: gespeicherte Firma weicht von der Firma des Auftrags ab", () => {
  const dealFirma = new Map([
    ["d-c", C],
    ["d-k", K],
  ]);
  const alt = (employeeId: string, firmaId: string | null, dealId: string | null, quelle: string | null = null) => ({ employeeId, firmaId, dealId, quelle });
  const name = (id: string) => ({ hans: "Hans", ali: "Ali", bea: "Bea" })[id] ?? id;

  it("findet nur Altzeilen mit gespeicherter Firma, deren Auftrag heute einer anderen Firma gehört", () => {
    const zeilen = [
      alt("hans", K, "d-c"),
      alt("ali", K, "d-k"),
      alt("ali", null, "d-c"),
      alt("bea", K, null),
      alt("bea", K, "d-unbekannt"),
      alt("bea", K, "d-c", "lohn"),
    ];
    expect(firmaAbweichend(zeilen, dealFirma)).toEqual([{ zeile: zeilen[0], dealFirma: C }]);
  });

  it("je Person mit Übertrag in diesem Lauf ein Hindernis; mit FIRMA_ABWEICHUNG_OK keins", () => {
    const abw = [{ zeile: { employeeId: "hans" } }, { zeile: { employeeId: "hans" } }, { zeile: { employeeId: "ali" } }, { zeile: { employeeId: "bea" } }];
    const zuSchreiben = [{ employeeId: "hans" }, { employeeId: "ali" }];
    expect(firmaAbweichungHindernisse(abw, zuSchreiben, false, name)).toEqual([
      "Gespeicherte Firma weicht von der Firma des Auftrags ab: Ali (1 Buchung, Liste in Abschnitt 5). Es wird nichts geschrieben, bis das geklärt ist.",
      "Gespeicherte Firma weicht von der Firma des Auftrags ab: Hans (2 Buchungen, Liste in Abschnitt 5). Es wird nichts geschrieben, bis das geklärt ist.",
    ]);
    // Bea bekommt keinen Übertrag (schon übertragen oder Saldo 0): blockiert nicht.
    expect(firmaAbweichungHindernisse(abw, [], false, name)).toEqual([]);
    expect(firmaAbweichungHindernisse(abw, zuSchreiben, true, name)).toEqual([]);
  });
});

describe("Hindernis: Altsaldo bei gelöschter Firma", () => {
  it("gelöscht oder unbekannt blockiert je Paar, vorhandene Firma nicht", () => {
    const stand = (id: string) => (id === "weg" ? "geloescht" : id === K ? "da" : "unbekannt") as "da" | "geloescht" | "unbekannt";
    const firmaName = (id: string) => (id === "weg" ? "Alte GmbH" : id);
    const person = (id: string) => (id === "a" ? "Ali" : "Bea");
    expect(
      geloeschteFirmaHindernisse(
        [
          { employeeId: "a", firmaId: "weg", saldoCents: 1250 },
          { employeeId: "b", firmaId: K, saldoCents: 500 },
          { employeeId: "b", firmaId: "fremd", saldoCents: -300 },
        ],
        stand,
        person,
        firmaName,
      ),
    ).toEqual([
      "Altsaldo bei gelöschter Firma Alte GmbH: Ali · 12,50 €. Es wird nichts geschrieben, bis das geklärt ist.",
      "Altsaldo bei unbekannter Firma (fremd): Bea · -3,00 €. Es wird nichts geschrieben, bis das geklärt ist.",
    ]);
    expect(geloeschteFirmaHindernisse([{ employeeId: "b", firmaId: K, saldoCents: 500 }], stand, person, firmaName)).toEqual([]);
  });
});

describe("Lohn doppelt erfasst (alt und neu)", () => {
  const l = (employeeId: string, dealId: string | null, betrag: string, quelle: string | null, extra: { kind?: AltZeile["kind"]; storniertVonId?: string | null } = {}) => ({
    employeeId,
    dealId,
    kind: extra.kind ?? ("earning" as const),
    betrag,
    quelle,
    storniertVonId: extra.storniertVonId ?? null,
  });

  it("nur Person und Auftrag mit aktivem neuem und altem Lohn", () => {
    const zeilen = [
      l("ali", "d1", "180.00", "lohn"),
      l("ali", "d1", "180.00", null),
      l("bea", "d1", "90.00", "lohn", { storniertVonId: "g1" }),
      l("bea", "d1", "90.00", null),
      l("cem", "d2", "50.00", "lohn"),
      l("cem", "d2", "50.00", null, { kind: "payment" }),
      l("cem", "d3", "50.00", null),
      l("dana", null, "40.00", null),
      l("dana", null, "40.00", "lohn"),
    ];
    expect(lohnDoppelt(zeilen)).toEqual([{ employeeId: "ali", dealId: "d1", neuCents: 18000, altCents: 18000 }]);
    const d = { employeeId: "ali", dealId: "d1", neuCents: 18000, altCents: 15000 };
    expect(lohnDoppeltText(d, () => "Ali", false)).toBe(
      "Lohn doppelt erfasst (alt und neu): Ali · Auftrag d1 · neu 180,00 € · alt 150,00 €. Es wird nichts geschrieben, bis das geklärt ist.",
    );
    expect(lohnDoppeltText(d, () => "Ali", true)).toBe(
      "Lohn doppelt erfasst (alt und neu): Ali · Auftrag d1 · neu 180,00 € · alt 150,00 €. Für diese Person wird nichts geschrieben.",
    );
  });

  it("planOhnePersonen nimmt die Paare und Summen der Personen heraus", () => {
    const plan = uebertragPlanen([z("ali", K, "earning", "180.00"), z("bea", K, "earning", "20.00"), z("bea", C, "payment", "5.00")], []);
    const ohne = planOhnePersonen(plan, new Set(["ali"]));
    expect(ohne.zuSchreiben.map((p) => p.employeeId)).toEqual(["bea", "bea"]);
    expect(ohne.summenJeFirma).toEqual([
      { firmaId: C, schuldCents: 0, vorschussCents: 500 },
      { firmaId: K, schuldCents: 2000, vorschussCents: 0 },
    ]);
    expect(planOhnePersonen(plan, new Set())).toBe(plan);
  });
});

describe("abbruchGrund", () => {
  it("nennt eine oder beide Arten", () => {
    expect(abbruchGrund(1, 0)).toBe("der Abweichung seit dem Übertrag");
    expect(abbruchGrund(0, 2)).toBe("des doppelt erfassten Lohns");
    expect(abbruchGrund(1, 1)).toBe("der Abweichung seit dem Übertrag und des doppelt erfassten Lohns");
  });
});

describe("tagMinus", () => {
  it("rechnet über Monats- und Jahresgrenzen", () => {
    expect(tagMinus("2026-12-10", 90)).toBe("2026-09-11");
    expect(tagMinus("2026-03-01", 1)).toBe("2026-02-28");
    expect(tagMinus("2027-01-05", 10)).toBe("2026-12-26");
  });
});

describe("FIRMA_ABWEICHUNG_OK und Texte", () => {
  it("wird gelesen und steht im Lese- und im Schreibbefehl", () => {
    const o = optionenAusUmgebung({ FIRMA_ABWEICHUNG_OK: " J ", STICHTAG: "2026-12-01", GELD_START_SKRIPT: "/x/geld-start.sh" }, "2026-12-10");
    expect(o.firmaAbweichungOk).toBe(true);
    expect(befehl(o, "lesen")).toBe("STICHTAG=2026-12-01 FIRMA_ABWEICHUNG_OK=j bash /x/geld-start.sh");
    expect(befehl(o, "schreiben", "0123456789")).toBe("SCHREIBEN=j PLAN=0123456789 STICHTAG=2026-12-01 FIRMA_ABWEICHUNG_OK=j bash /x/geld-start.sh");
    const ohne = optionenAusUmgebung({ STICHTAG: "2026-12-01", GELD_START_SKRIPT: "/x/geld-start.sh" }, "2026-12-10");
    expect(ohne.firmaAbweichungOk).toBe(false);
    expect(befehl(ohne, "schreiben", "0123456789")).not.toContain("FIRMA_ABWEICHUNG_OK");
    expect(befehl(ohne, "lesen", undefined, { firmaAbweichungOk: true })).toContain("FIRMA_ABWEICHUNG_OK=j");
  });

  it("40001 verspricht keinen Schutz vor App-Buchungen; Lesephase nennt die ruhige Zeit", () => {
    expect(DAZWISCHEN).toBe("Ein anderer Lauf des Skripts kam dazwischen. Nichts geschrieben. Bitte noch einmal lesen und dann schreiben.");
    expect(RUHIGE_ZEIT).toBe("Bitte zu einer ruhigen Zeit schreiben: Während des Schreibens sollte niemand Löhne oder Auszahlungen buchen.");
  });
});

describe("NachCommitFehler", () => {
  it("sagt in der ersten Zeile, dass festgeschrieben ist", () => {
    const t = fehlerText(new NachCommitFehler("Lesen fehlgeschlagen"));
    expect(t.split("\n")[0]).toBe("ACHTUNG: Die Daten oben SIND festgeschrieben (nicht zurückgerollt). Bitte nicht noch einmal starten und Claude Bescheid sagen.");
    expect(t).toContain("Lesen fehlgeschlagen");
    expect(t).not.toContain("ABBRUCH");
  });
});
