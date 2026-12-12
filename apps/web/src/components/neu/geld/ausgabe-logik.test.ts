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
