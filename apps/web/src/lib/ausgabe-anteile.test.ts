import { describe, expect, it } from "vitest";
import {
  ANTEIL_FEHLER_TEXT,
  anteileGleichmaessig,
  anteileNeuVerteilen,
  ausgabenAufAuftraege,
  pruefeAnteile,
  stornoAnteile,
} from "./ausgabe-anteile";

describe("anteileGleichmaessig", () => {
  it("teilt gleich, der Rundungsrest geht auf den ersten", () => {
    expect(anteileGleichmaessig(10000, ["a", "b", "c"])).toEqual([
      { dealId: "a", betragCents: 3334 },
      { dealId: "b", betragCents: 3333 },
      { dealId: "c", betragCents: 3333 },
    ]);
  });

  it("Sixt: 890 € auf sieben Aufträge, Summe genau", () => {
    const a = anteileGleichmaessig(89000, ["1", "2", "3", "4", "5", "6", "7"]);
    expect(a.reduce((s, x) => s + x.betragCents, 0)).toBe(89000);
    expect(a.map((x) => x.betragCents)).toEqual([12716, 12714, 12714, 12714, 12714, 12714, 12714]);
  });

  it("leer bei keinem Auftrag, doppelte nur einmal", () => {
    expect(anteileGleichmaessig(500, [])).toEqual([]);
    expect(anteileGleichmaessig(500, ["a", "a", "b"])).toEqual([
      { dealId: "a", betragCents: 250 },
      { dealId: "b", betragCents: 250 },
    ]);
  });
});

describe("pruefeAnteile", () => {
  const ok = [
    { dealId: "a", betragCents: 600 },
    { dealId: "b", betragCents: 400 },
  ];
  it("null, wenn alles aufgeht", () => {
    expect(pruefeAnteile(1000, ok)).toBeNull();
  });
  it("mindestens zwei Aufträge", () => {
    expect(pruefeAnteile(1000, [])).toBe("ZU_WENIG");
    expect(pruefeAnteile(1000, [{ dealId: "a", betragCents: 1000 }])).toBe("ZU_WENIG");
  });
  it("Summe muss genau dem Betrag entsprechen", () => {
    expect(pruefeAnteile(1001, ok)).toBe("SUMME");
    expect(pruefeAnteile(999, ok)).toBe("SUMME");
  });
  it("jeder Anteil ganze Cent über 0, kein Auftrag doppelt", () => {
    expect(pruefeAnteile(1000, [{ dealId: "a", betragCents: 1000 }, { dealId: "b", betragCents: 0 }])).toBe("ANTEIL_UNGUELTIG");
    expect(pruefeAnteile(1000, [{ dealId: "a", betragCents: 999.5 }, { dealId: "b", betragCents: 0.5 }])).toBe("ANTEIL_UNGUELTIG");
    expect(pruefeAnteile(1000, [{ dealId: "a", betragCents: 1100 }, { dealId: "b", betragCents: -100 }])).toBe("ANTEIL_UNGUELTIG");
    expect(pruefeAnteile(1000, [{ dealId: "a", betragCents: 500 }, { dealId: "a", betragCents: 500 }])).toBe("DOPPELT");
    expect(pruefeAnteile(1000, [{ dealId: "", betragCents: 500 }, { dealId: "b", betragCents: 500 }])).toBe("AUFTRAG_FEHLT");
  });
  it("jeder Fehler hat einen deutschen Text ohne Gedankenstrich", () => {
    for (const t of Object.values(ANTEIL_FEHLER_TEXT)) {
      expect(t).not.toMatch(/[—–]/);
      expect(t.length).toBeGreaterThan(5);
    }
  });
});

describe("anteileNeuVerteilen", () => {
  it("verteilt nur auf die gewählten Aufträge neu und hält die Reihenfolge", () => {
    expect(anteileNeuVerteilen(900, ["c", "a"])).toEqual([
      { dealId: "c", betragCents: 450 },
      { dealId: "a", betragCents: 450 },
    ]);
  });
});

describe("stornoAnteile", () => {
  it("spiegelt die Anteile mit negativem Betrag", () => {
    expect(stornoAnteile([{ dealId: "a", betragCents: 600 }, { dealId: "b", betragCents: 400 }])).toEqual([
      { dealId: "a", betragCents: -600 },
      { dealId: "b", betragCents: -400 },
    ]);
  });
});

describe("ausgabenAufAuftraege", () => {
  it("direkte Ausgabe bleibt, geteilte wird zu ihren Anteilen, Gemeinkosten ohne Auftrag", () => {
    const zeilen = ausgabenAufAuftraege(
      [
        { id: "e1", dealId: "d1", betragCents: 5000, kategorie: "fuel" },
        { id: "e2", dealId: null, betragCents: 9000, kategorie: "truck_rental" },
        { id: "e3", dealId: null, betragCents: 2000, kategorie: "office" },
      ],
      [
        { expenseId: "e2", dealId: "d1", betragCents: 3000 },
        { expenseId: "e2", dealId: "d2", betragCents: 6000 },
      ],
    );
    expect(zeilen).toEqual([
      { expenseId: "e1", dealId: "d1", betragCents: 5000, kategorie: "fuel", anteil: false },
      { expenseId: "e2", dealId: "d1", betragCents: 3000, kategorie: "truck_rental", anteil: true },
      { expenseId: "e2", dealId: "d2", betragCents: 6000, kategorie: "truck_rental", anteil: true },
      { expenseId: "e3", dealId: null, betragCents: 2000, kategorie: "office", anteil: false },
    ]);
    // Gegenprobe: nichts fehlt, nichts doppelt.
    expect(zeilen.reduce((s, z) => s + z.betragCents, 0)).toBe(16000);
  });

  it("Anteile zu einer unbekannten Ausgabe werden ignoriert", () => {
    expect(ausgabenAufAuftraege([], [{ expenseId: "x", dealId: "d", betragCents: 1 }])).toEqual([]);
  });
});
