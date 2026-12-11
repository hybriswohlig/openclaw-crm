import { describe, expect, it } from "vitest";
import {
  KostenAufteilenFehler,
  centZuDezimal,
  centZuEuroText,
  euroZuCent,
  kostenAufteilen,
} from "./kosten-aufteilen";

const summe = (xs: { cent: number }[]) => xs.reduce((s, x) => s + x.cent, 0);

describe("kostenAufteilen", () => {
  it("teilt nach Einsatztagen, ein Zwei-Tage-Auftrag zählt doppelt", () => {
    const r = kostenAufteilen(89000, [
      { id: "a", gewicht: 2 },
      { id: "b", gewicht: 1 },
      { id: "c", gewicht: 1 },
      { id: "d", gewicht: 2 },
    ]);
    expect(r.map((x) => x.cent)).toEqual([29667, 14833, 14833, 29667]);
    expect(summe(r)).toBe(89000);
  });

  it("legt die Rundungsdifferenz auf den größten Anteil (bei Gleichstand den ersten)", () => {
    // 100 Cent auf drei: 33 + 33 + 33 = 99, ein Cent fehlt
    expect(kostenAufteilen(100, [
      { id: "a", gewicht: 1 },
      { id: "b", gewicht: 1 },
      { id: "c", gewicht: 1 },
    ]).map((x) => x.cent)).toEqual([34, 33, 33]);
    // 890 € auf drei: 296,67 × 3 = 890,01, ein Cent zu viel
    expect(kostenAufteilen(89000, [
      { id: "a", gewicht: 1 },
      { id: "b", gewicht: 1 },
      { id: "c", gewicht: 1 },
    ]).map((x) => x.cent)).toEqual([29666, 29667, 29667]);
    // Rest auf dem größten, nicht auf dem ersten: 101 Cent auf 1 : 2 : 2 = 20 + 40 + 40, ein Cent Rest
    expect(kostenAufteilen(101, [
      { id: "a", gewicht: 1 },
      { id: "b", gewicht: 2 },
      { id: "c", gewicht: 2 },
    ]).map((x) => x.cent)).toEqual([20, 41, 40]);
  });

  it("stimmt bei vielen krummen Aufteilungen immer auf den Cent", () => {
    for (let n = 1; n <= 12; n++) {
      for (const gesamt of [1, 99, 23312, 89000, 100001]) {
        const teile = Array.from({ length: n }, (_, i) => ({ id: `t${i}`, gewicht: (i % 3) + 1 }));
        const r = kostenAufteilen(gesamt, teile);
        expect(summe(r)).toBe(gesamt);
        for (const x of r) expect(x.cent).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("ein einziger Teil bekommt alles", () => {
    expect(kostenAufteilen(23312, [{ id: "tobias", gewicht: 1 }])).toEqual([{ id: "tobias", gewicht: 1, cent: 23312 }]);
  });

  it("lehnt leere Liste, Gewicht 0, doppelte IDs und krumme Cent ab", () => {
    expect(() => kostenAufteilen(100, [])).toThrow(KostenAufteilenFehler);
    expect(() => kostenAufteilen(100, [{ id: "a", gewicht: 0 }])).toThrow(KostenAufteilenFehler);
    expect(() => kostenAufteilen(100, [{ id: "a", gewicht: Number.NaN }])).toThrow(KostenAufteilenFehler);
    expect(() => kostenAufteilen(100, [{ id: "a", gewicht: 1 }, { id: "a", gewicht: 1 }])).toThrow(KostenAufteilenFehler);
    expect(() => kostenAufteilen(10.5, [{ id: "a", gewicht: 1 }])).toThrow(KostenAufteilenFehler);
    expect(() => kostenAufteilen(-1, [{ id: "a", gewicht: 1 }])).toThrow(KostenAufteilenFehler);
  });
});

describe("Euro und Cent", () => {
  it("liest Beträge mit Punkt oder Komma", () => {
    expect(euroZuCent("890.00")).toBe(89000);
    expect(euroZuCent("233,12")).toBe(23312);
    expect(euroZuCent("233.1")).toBe(23310);
    expect(euroZuCent(890)).toBe(89000);
    expect(euroZuCent(148.33)).toBe(14833);
    expect(euroZuCent("1.234,00")).toBeNull();
    expect(euroZuCent("abc")).toBeNull();
    expect(euroZuCent("-5")).toBeNull();
    expect(euroZuCent("1.234")).toBeNull();
  });

  it("schreibt Dezimal und Euro-Text", () => {
    expect(centZuDezimal(89000)).toBe("890.00");
    expect(centZuDezimal(5)).toBe("0.05");
    expect(centZuEuroText(89000)).toBe("890,00 €");
    expect(centZuEuroText(123456)).toBe("1.234,56 €");
  });
});
