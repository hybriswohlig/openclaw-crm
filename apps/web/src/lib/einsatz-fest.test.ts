import { describe, expect, it } from "vitest";
import type { RechnerErgebnis } from "@/services/rechner/client";
import { kvBausteine } from "@/services/rechner/kv-posten";
import { arbeitsstundenSchaetzung, ergebnisMitEinsatz, type EinsatzFest } from "./einsatz-fest";

const einsatz: EinsatzFest = { personen: 3, stunden: 6, tage: 1, fahrzeuge: ["sprinter"], puffer: false };

function lage(): RechnerErgebnis {
  return {
    preis: { festpreis: 1800, selbstkosten: 1395.61, rundungEur: 10, margeWirksamProzent: 22, nichtKalkulierbarGrund: null },
    kosten: {
      selbstkosten: 1395.61,
      personenH: 40.46,
      personalStunden: { arbeitPm: 2118, fahrerPm: 0, fahrzeitPm: 605, pufferProzent: 10, personenH: 40.46 },
      posten: [
        { key: "personal.arbeit", bezeichnung: "Personal Arbeit", menge: 35.3, einheit: "Std", satz: 32.5, betrag: 1147.25 },
        { key: "personal.fahrt", bezeichnung: "Personal Fahrt", menge: 11.11, einheit: "Std", satz: 15, betrag: 166.65 },
        { key: "fahrzeug.sprinter.miete", bezeichnung: "Sprinter kurz L2H2: Miete", menge: 2, einheit: "Tag", satz: 80, betrag: 160, formel: "2 Tage × 80,00 €" },
        { key: "fahrzeug.sprinter.kraftstoff", bezeichnung: "Sprinter kurz L2H2: Kraftstoff", menge: 10, einheit: "l", satz: 1.7, betrag: 17 },
        { key: "fahrzeug.boxer.miete", bezeichnung: "Boxer L3H2: Miete", menge: 2, einheit: "Tag", satz: 90, betrag: 180 },
      ],
    },
    team: { groesse: 6, quelle: "arbeitstag" },
    zeiten: { methode: "volumen", einsatztage: 2, fahrtMin: 100.8 },
    volumen: { nettoCbm: 36, ladeCbm: 36, katalogquote: 1 / 74 },
    positionen: Array.from({ length: 74 }, (_, i) => ({ name: `Teil ${i}`, menge: 1, volumenCbm: 0.5, katalogTreffer: i === 0 })),
    fahrtAufschluesselung: {
      anfahrt: { km: 5, min: 10, quelle: "google" },
      strecke: { km: 12, min: 80.8, quelle: "google" },
      rueckfahrt: { km: 5, min: 10, quelle: "google" },
      fahrten: 1,
      wege: 1,
      fahrtMin: 100.8,
    },
    fahrzeugoptionen: [
      { id: "sprinter", name: "Sprinter kurz L2H2", fahrten: 1, km: 22, fahrtMin: 100.8, teamgroesse: 6 },
      { id: "boxer", name: "Boxer L3H2", fahrten: 1, km: 22, fahrtMin: 100.8, teamgroesse: 6 },
    ],
    empfehlungOptionId: "sprinter",
  };
}

describe("Einsatz fest vorgeben", () => {
  it("3 × 6 h zum Satz der Kostenzeile, Fahrt mit 3 Personen, ein Fahrzeug, ein Tag", () => {
    const roh = lage();
    const aus = ergebnisMitEinsatz(roh, einsatz);
    // Arbeit 3 × 6 × 32,50 = 585. Fahrt 1,68 h × 3 × 15 = 75,60. Miete 1 × 80. Kraftstoff bleibt 17. Boxer fällt weg.
    expect(aus.kosten?.posten?.find((p) => p.key === "personal.arbeit")).toMatchObject({ menge: 18, satz: 32.5, betrag: 585, quelle: "uebersteuert" });
    expect(aus.kosten?.posten?.find((p) => p.key === "personal.fahrt")?.betrag).toBe(75.6);
    expect(aus.kosten?.posten?.find((p) => p.key === "fahrzeug.sprinter.miete")).toMatchObject({ menge: 1, betrag: 80 });
    expect(aus.kosten?.posten?.some((p) => p.key === "fahrzeug.boxer.miete")).toBe(false);
    expect(aus.kosten?.selbstkosten).toBe(585 + 75.6 + 80 + 17);
    expect(aus.team).toEqual({ groesse: 3, quelle: "vorgabe" });
    expect(roh.team?.groesse).toBe(6);
    expect(roh.kosten?.selbstkosten).toBe(1395.61);
  });

  it("Puffer des Rechners liegt auf Arbeit und Fahrt, wenn er gesetzt ist", () => {
    const aus = ergebnisMitEinsatz(lage(), { ...einsatz, puffer: true });
    expect(aus.kosten?.posten?.find((p) => p.key === "personal.arbeit")?.betrag).toBe(643.5);
    expect(aus.kosten?.posten?.find((p) => p.key === "personal.fahrt")?.betrag).toBe(83.16);
  });

  it("der KV nennt 3 Personen, nicht die 6 des Rechners", () => {
    const aus = ergebnisMitEinsatz(lage(), einsatz);
    const kv = kvBausteine({ festpreis: 980, ergebnis: aus, anfrage: { auftragsart: "umzug" }, festpreisIstEndpreis: true, zusammenklappen: "nie" });
    expect(kv.posten[0]?.description).toContain("3 Personen");
    expect(kv.posten[0]?.description).not.toContain("6 Personen");
    expect(kv.posten[0]?.description).toContain("Sprinter kurz L2H2");
  });

  it("nennt die Schätzung, wenn fast kein Teil bekannt ist", () => {
    expect(arbeitsstundenSchaetzung(lage())).toBe("Arbeitsstunden sind geschätzt: 36 m³, 1 von 74 Teilen bekannt, Tragezeit pauschal.");
    expect(arbeitsstundenSchaetzung({ ...lage(), zeiten: { methode: "positionen" }, volumen: { nettoCbm: 10 }, positionen: [{ name: "Sofa", menge: 1, volumenCbm: 2, katalogTreffer: true }] })).toBeNull();
  });
});
