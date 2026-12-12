import { describe, expect, it } from "vitest";
import { euroText } from "@/lib/anzeige";
import { aufteilungStand, ausgabeStornierbar, gleichVerteilt, anteilHinweis, wocheUm, type AufteilZeile } from "./ausgabe-logik";

const z = (dealId: string, gewaehlt: boolean, betrag: string): AufteilZeile => ({ dealId, titel: dealId, gewaehlt, betrag });

describe("gleichVerteilt", () => {
  it("setzt die gewählten Zeilen gleichmäßig, Rest auf die erste, ungewählte leer", () => {
    const r = gleichVerteilt(10000, [z("a", true, ""), z("b", false, "5,00"), z("c", true, ""), z("d", true, "")]);
    expect(r.map((x) => x.betrag)).toEqual(["33,34", "", "33,33", "33,33"]);
  });
  it("ohne Betrag bleiben die Felder leer", () => {
    expect(gleichVerteilt(null, [z("a", true, "1,00")]).map((x) => x.betrag)).toEqual([""]);
  });
});

describe("aufteilungStand", () => {
  it("geht auf: Anteile für den Dienst, kein Fehler", () => {
    const s = aufteilungStand(9000, [z("a", true, "30,00"), z("b", true, "60,00"), z("c", false, "1,00")]);
    expect(s).toEqual({
      ok: true,
      anteile: [
        { dealId: "a", betragCents: 3000 },
        { dealId: "b", betragCents: 6000 },
      ],
      verteiltCents: 9000,
      restCents: 0,
      fehler: null,
    });
  });
  it("Rest oder Überschuss sperren", () => {
    expect(aufteilungStand(9000, [z("a", true, "30,00"), z("b", true, "50,00")])).toMatchObject({
      ok: false,
      restCents: 1000,
      fehler: `Es fehlen noch ${euroText(1000)} bis zum Betrag.`,
    });
    expect(aufteilungStand(9000, [z("a", true, "50,00"), z("b", true, "50,00")])).toMatchObject({
      ok: false,
      restCents: -1000,
      fehler: `Die Anteile sind ${euroText(1000)} zu hoch.`,
    });
  });
  it("zu wenig gewählt, ungültiger oder leerer Anteil, fehlender Betrag", () => {
    expect(aufteilungStand(9000, [z("a", true, "90,00")]).fehler).toBe("Wähl mindestens zwei Aufträge.");
    expect(aufteilungStand(9000, [z("a", true, "abc"), z("b", true, "90,00")]).fehler).toBe("Bitte bei jedem gewählten Auftrag einen Betrag über 0 eintragen.");
    expect(aufteilungStand(9000, [z("a", true, "0"), z("b", true, "90,00")]).fehler).toBe("Bitte bei jedem gewählten Auftrag einen Betrag über 0 eintragen.");
    expect(aufteilungStand(null, [z("a", true, "1"), z("b", true, "1")]).fehler).toBe("Trag oben zuerst den Betrag ein.");
  });
  it("Texte ohne Gedankenstrich", () => {
    for (const t of [aufteilungStand(1, []).fehler, aufteilungStand(9000, [z("a", true, "1"), z("b", true, "1")]).fehler]) {
      expect(t).not.toMatch(/[—–]/);
    }
  });
});

describe("wocheUm", () => {
  it("Montag bis Sonntag der Woche des Tages", () => {
    expect(wocheUm("2026-11-26")).toEqual({ von: "2026-11-23", bis: "2026-11-29" });
    expect(wocheUm("2026-11-23")).toEqual({ von: "2026-11-23", bis: "2026-11-29" });
    expect(wocheUm("2026-11-29")).toEqual({ von: "2026-11-23", bis: "2026-11-29" });
  });
});

describe("ausgabeStornierbar", () => {
  const b = { art: "ausgabe" as const, umkehr: false, storniert: false, privat: false };
  it("nur eine Ausgabe, kein Storno, nicht storniert, nicht privat ausgelegt", () => {
    expect(ausgabeStornierbar(b)).toBe(true);
    expect(ausgabeStornierbar({ ...b, umkehr: true })).toBe(false);
    expect(ausgabeStornierbar({ ...b, storniert: true })).toBe(false);
    expect(ausgabeStornierbar({ ...b, privat: true })).toBe(false);
    expect(ausgabeStornierbar({ ...b, art: "umbuchung" })).toBe(false);
  });
});

describe("anteilHinweis", () => {
  it("Anteil mit Gesamtbetrag", () => {
    expect(anteilHinweis({ gesamtCents: 89000, auftraege: 7 })).toBe(`Anteil von ${euroText(89000)} auf 7 Aufträge`);
    expect(anteilHinweis({ gesamtCents: -1001, auftraege: 2 })).toBe(`Anteil von −${euroText(1001)} auf 2 Aufträge`);
  });
});

describe("Fixwelle 1", () => {
  it("W1: abgewählte Aufträge bleiben beim Neuladen abgewählt, neue kommen gewählt dazu", async () => {
    const { vorschlagZusammenfuehren } = await import("./ausgabe-logik");
    const alt = [z("a", true, "10,00"), z("b", false, ""), z("x", true, "5,00")];
    const neu = vorschlagZusammenfuehren(alt, [{ dealId: "a", titel: "a" }, { dealId: "b", titel: "b" }, { dealId: "c", titel: "c" }], new Set(["b"]));
    expect(neu.map((r) => [r.dealId, r.gewaehlt, r.betrag])).toEqual([
      ["a", true, "10,00"],
      ["b", false, ""],
      ["x", true, "5,00"],
      ["c", true, ""],
    ]);
    // Abgewählt und nicht mehr im Zeitraum: fällt weg; früher abgewählt und wieder im Vorschlag: bleibt abgewählt.
    const spaeter = vorschlagZusammenfuehren(neu, [{ dealId: "b", titel: "b" }, { dealId: "d", titel: "d" }], new Set(["b", "d"]));
    expect(spaeter.map((r) => [r.dealId, r.gewaehlt])).toEqual([
      ["a", true],
      ["b", false],
      ["x", true],
      ["c", true],
      ["d", false],
    ]);
  });

  it("W5 und K9: Betrag mit höchstens zwei Nachkommastellen, Hinweis aufs Komma", async () => {
    const { betragLesenUi, sperrGrund } = await import("./ausgabe-logik");
    expect(betragLesenUi("1.250,50")).toBe(125050);
    expect(betragLesenUi("890")).toBe(89000);
    expect(betragLesenUi("45,999")).toBeNull();
    expect(betragLesenUi("1250.50")).toBeNull();
    expect(betragLesenUi("0")).toBeNull();
    expect(sperrGrund("1250.50", aufteilungStand(null, []))).toBe("Den Betrag kann ich nicht lesen. Bitte mit Komma schreiben, etwa 1.250,50.");
    expect(sperrGrund("", aufteilungStand(null, []))).toBe("Trag oben zuerst den Betrag ein.");
    expect(sperrGrund("90,00", aufteilungStand(9000, [z("a", true, "90,00")]))).toBe("Wähl mindestens zwei Aufträge.");
    expect(sperrGrund("90,00", aufteilungStand(9000, [z("a", true, "45,00"), z("b", true, "45,00")]))).toBeNull();
  });

  it("Aufteilung mit Tausenderpunkt und Abwählen nach Handänderung (K13)", () => {
    expect(aufteilungStand(125050, [z("a", true, "1.000,50"), z("b", true, "250,00")]).ok).toBe(true);
    expect(aufteilungStand(125050, [z("a", true, "1.000,50"), z("b", false, "250,00"), z("c", true, "250,00")]).ok).toBe(true);
    expect(aufteilungStand(1250, [z("a", true, "12.50"), z("b", true, "0,00")]).fehler).toBe("Bitte bei jedem gewählten Auftrag einen Betrag über 0 eintragen.");
  });

  it("K10: Storno-Text mit Jahr und Geldort", async () => {
    const { ausgabeStornoText } = await import("./ausgabe-logik");
    expect(ausgabeStornoText(89000, "2026-11-12", 3, "Bankkonto FINOM")).toBe(
      `Die Ausgabe über ${euroText(89000)} vom 12.11.2026 wird mit einer Gegenbuchung zurückgenommen. Beide Zeilen bleiben sichtbar. Der Betrag zählt wieder zum Bestand von Bankkonto FINOM. Die 3 Anteile an den Aufträgen gehen mit.`,
    );
    expect(ausgabeStornoText(500, "2026-11-12", 0, null)).toBe(`Die Ausgabe über ${euroText(500)} vom 12.11.2026 wird mit einer Gegenbuchung zurückgenommen. Beide Zeilen bleiben sichtbar.`);
  });
});

describe("vorStartHinweis (P4)", () => {
  it("Datum vor dem Startdatum des Geldorts: Hinweis, sonst nichts", async () => {
    const { vorStartHinweis } = await import("./ausgabe-logik");
    const ort = { name: "Dario privat", startDatum: "2026-12-12" };
    expect(vorStartHinweis("2026-12-01", ort)).toBe(
      "Das Datum liegt vor dem Startdatum von Dario privat (12.12.2026). Die Ausgabe zählt dann nicht im Bestand und nicht in der Verrechnung zwischen den Firmen, weil der Startbestand sie schon enthalten sollte.",
    );
    expect(vorStartHinweis("2026-12-12", ort)).toBeNull();
    expect(vorStartHinweis("2026-12-01", null)).toBeNull();
    expect(vorStartHinweis("", ort)).toBeNull();
  });
});
