import { describe, expect, it } from "vitest";
import {
  betragCents,
  deDatum,
  deltaCents,
  fehlendeGeldorte,
  GEGENBUCHUNG_TEXT,
  saldenJe,
  saldenVergleichen,
  schluessel,
  stichtagPruefen,
  uebertragPlanen,
  uebertragsZeilen,
  type AltZeile,
} from "./geld-uebertrag";

const K = "firma-k";
const C = "firma-c";

const z = (employeeId: string, firmaId: string | null, kind: AltZeile["kind"], betrag: string, quelle: string | null = null): AltZeile => ({
  employeeId,
  firmaId,
  kind,
  betrag,
  quelle,
});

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

  it("schon übertragen wird übersprungen, auch mit Saldo ≠ 0", () => {
    const p = uebertragPlanen([z("h", K, "earning", "80.00"), z("h", C, "earning", "5.00")], [{ employeeId: "h", firmaId: K }]);
    expect(p.schonUebertragen).toEqual([{ employeeId: "h", firmaId: K, saldoCents: 8000 }]);
    expect(p.zuSchreiben).toEqual([{ employeeId: "h", firmaId: C, saldoCents: 500 }]);
    expect(p.summenJeFirma).toEqual([{ firmaId: C, schuldCents: 500, vorschussCents: 0 }]);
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
