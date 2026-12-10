import { describe, expect, it } from "vitest";
import type { LohnPruefung, LohnZeile } from "@/services/lohn";
import {
  basisText,
  buchenKnopfZeigen,
  dauerText,
  fussAus,
  minutenAus,
  personenAus,
  pruefGrundText,
  standText,
  stundenFelder,
  type TeamPerson,
} from "./kosten-logik";

const stunden = (herkunft: "stempel" | "plan" | "manuell", arbeitMin = 330, fahrtMin = 60) =>
  ({ art: "stunden", arbeitMin, fahrtMin, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft }) as const;

function zeile(teil: Partial<LohnZeile> = {}): LohnZeile {
  return {
    id: "l1",
    employeeId: "e1",
    employeeName: "Ali",
    quelle: "lohn",
    betragCents: 12000,
    basis: stunden("stempel"),
    pruefen: null,
    offenCents: 12000,
    bezahlt: [],
    ...teil,
  };
}

const person = (teil: Partial<TeamPerson> = {}): TeamPerson => ({
  employeeId: "e1",
  name: "Ali",
  istGefahren: false,
  lohnStorniert: false,
  ...teil,
});

describe("basisText", () => {
  it("Stunden laut Stempel mit Arbeit und Fahrt", () => {
    expect(basisText(stunden("stempel"))).toBe("5 h 30 min Arbeit × 20 €, 1 h Fahrt × 15 €, laut Stempel");
  });

  it("Stunden laut Plan und von Hand", () => {
    expect(basisText(stunden("plan", 240, 0))).toBe("4 h Arbeit × 20 €, laut Plan");
    expect(basisText(stunden("manuell", 0, 45))).toBe("45 min Fahrt × 15 €, von Hand");
  });

  it("ohne Minuten steht die Arbeit mit 0 min da", () => {
    expect(basisText(stunden("manuell", 0, 0))).toBe("0 min Arbeit × 20 €, von Hand");
  });

  it("Sätze mit Cent", () => {
    expect(basisText({ ...stunden("plan", 60, 0), satzArbeitCents: 1250 })).toBe("1 h Arbeit × 12,50 €, laut Plan");
  });

  it("Pauschale und ohne Angabe", () => {
    expect(basisText({ art: "pauschale", betragCents: 12000 })).toBe("Pauschale 120 €");
    expect(basisText(null)).toBe("ohne Angabe");
  });
});

describe("dauerText", () => {
  it("Stunden und Minuten", () => {
    expect(dauerText(330)).toBe("5 h 30 min");
    expect(dauerText(60)).toBe("1 h");
    expect(dauerText(45)).toBe("45 min");
    expect(dauerText(0)).toBe("0 min");
  });
});

describe("standText", () => {
  it("offen", () => {
    expect(standText(zeile({ betragCents: 8000, offenCents: 8000 }))).toBe("offen 80 €");
  });

  it("bezahlt mit Geldort", () => {
    expect(
      standText(zeile({ betragCents: 8000, offenCents: 0, bezahlt: [{ datum: "2026-12-03", geldortName: "Barkasse Kottke", betragCents: 8000 }] }))
    ).toBe("bezahlt am 03.12. aus Barkasse Kottke");
  });

  it("bezahlt ohne Geldort, mehrere Zahlungen: die letzte zählt", () => {
    expect(
      standText(
        zeile({
          betragCents: 8000,
          offenCents: 0,
          bezahlt: [
            { datum: "2026-12-01", geldortName: "Bank", betragCents: 3000 },
            { datum: "2026-12-05", geldortName: null, betragCents: 5000 },
          ],
        })
      )
    ).toBe("bezahlt am 05.12.");
  });

  it("teilweise bezahlt", () => {
    expect(
      standText(zeile({ betragCents: 12000, offenCents: 8000, bezahlt: [{ datum: "2026-12-03", geldortName: "Bank", betragCents: 4000 }] }))
    ).toBe("80 € offen, 40 € bezahlt");
  });

  it("nichts offen und keine Zahlung", () => {
    expect(standText(zeile({ betragCents: 0, offenCents: 0 }))).toBe("nichts offen");
  });
});

describe("pruefGrundText", () => {
  it("kennt alle Gründe", () => {
    expect(pruefGrundText("KEINE_ZEITEN")).toBe("Keine Zeiten");
    expect(pruefGrundText("KEIN_SATZ")).toBe("Kein Satz hinterlegt");
    expect(pruefGrundText("ABWEICHUNG")).toBe("Zeiten weichen stark vom Plan ab");
    expect(pruefGrundText("NEUE_ZEITEN")).toBe("Neue Zeiten nach der Buchung");
    expect(pruefGrundText("STORNIERT")).toBe("Lohn wurde storniert");
    expect(pruefGrundText("NICHT_GEBUCHT")).toBe("Lohn noch nicht gebucht");
  });

  it("Unbekanntes und leer", () => {
    expect(pruefGrundText("XYZ")).toBe("Bitte prüfen");
    expect(pruefGrundText(null)).toBeNull();
  });
});

describe("personenAus", () => {
  const pruef = (teil: Partial<LohnPruefung>): LohnPruefung => ({
    dealId: "d1",
    dealName: "Auftrag",
    employeeId: "e2",
    employeeName: "Ben",
    grund: "KEINE_ZEITEN",
    ledgerId: null,
    ...teil,
  });

  it("Team in Reihenfolge, Zeilen zugeordnet, Spritgeld getrennt", () => {
    const p = personenAus(
      "d1",
      [zeile(), zeile({ id: "s1", quelle: "spritgeld", basis: { art: "pauschale", betragCents: 1500 }, betragCents: 1500, offenCents: 1500 })],
      [person({ istGefahren: true })],
      []
    );
    expect(p).toHaveLength(1);
    expect(p[0].lohn?.id).toBe("l1");
    expect(p[0].sprit?.id).toBe("s1");
    expect(p[0].imTeam).toBe(true);
    expect(p[0].offenCents).toBe(13500);
    expect(p[0].grund).toBeNull();
    expect(p[0].erneutBuchen).toBe(false);
  });

  it("Person ohne Zeile bekommt den Grund aus der Prüfliste dieses Auftrags", () => {
    const p = personenAus(
      "d1",
      [],
      [person({ employeeId: "e2", name: "Ben" })],
      [pruef({}), pruef({ dealId: "d2", grund: "KEIN_SATZ" })]
    );
    expect(p[0].grund).toBe("Keine Zeiten");
    expect(p[0].lohn).toBeNull();
  });

  it("Grund aus dem letzten Buchungslauf geht vor", () => {
    const p = personenAus("d1", [], [person({ employeeId: "e2", name: "Ben" })], [pruef({})], [pruef({ grund: "KEIN_SATZ" })]);
    expect(p[0].grund).toBe("Kein Satz hinterlegt");
  });

  it("storniert: Grund und Erneut buchen", () => {
    const p = personenAus("d1", [], [person({ lohnStorniert: true })], []);
    expect(p[0].grund).toBe("Lohn wurde storniert");
    expect(p[0].erneutBuchen).toBe(true);
  });

  it("aktive Zeile schlägt storniert", () => {
    const p = personenAus("d1", [zeile()], [person({ lohnStorniert: true })], []);
    expect(p[0].erneutBuchen).toBe(false);
  });

  it("Zeile einer Person, die nicht mehr im Team ist, bleibt sichtbar", () => {
    const p = personenAus("d1", [zeile({ employeeId: "e9", employeeName: "Cem" })], [person()], []);
    expect(p.map((x) => [x.name, x.imTeam])).toEqual([
      ["Ali", true],
      ["Cem", false],
    ]);
  });
});

describe("buchenKnopfZeigen", () => {
  it("nur mit Team und ohne jede Zeile", () => {
    expect(buchenKnopfZeigen([person()], [])).toBe(true);
    expect(buchenKnopfZeigen([], [])).toBe(false);
    expect(buchenKnopfZeigen([person()], [zeile()])).toBe(false);
  });

  it("nicht, wenn alle storniert sind", () => {
    expect(buchenKnopfZeigen([person({ lohnStorniert: true })], [])).toBe(false);
    expect(buchenKnopfZeigen([person({ lohnStorniert: true }), person({ employeeId: "e2" })], [])).toBe(true);
  });
});

describe("minutenAus und stundenFelder", () => {
  it("liest Stunden und Minuten", () => {
    expect(minutenAus("5", "30")).toBe(330);
    expect(minutenAus("", "45")).toBe(45);
    expect(minutenAus("2", "")).toBe(120);
    expect(minutenAus(" 1 ", "0")).toBe(60);
  });

  it("lehnt Unsinn ab", () => {
    expect(minutenAus("-1", "0")).toBeNull();
    expect(minutenAus("1,5", "0")).toBeNull();
    expect(minutenAus("1", "60")).toBeNull();
    expect(minutenAus("24", "1")).toBeNull();
    expect(minutenAus("abc", "")).toBeNull();
  });

  it("24 h ist die Grenze", () => {
    expect(minutenAus("24", "0")).toBe(1440);
  });

  it("Felder aus Minuten", () => {
    expect(stundenFelder(330)).toEqual({ h: "5", m: "30" });
    expect(stundenFelder(0)).toEqual({ h: "0", m: "0" });
  });
});

describe("fussAus", () => {
  it("Erlös, Kosten, Marge in Cent und Prozent", () => {
    expect(fussAus({ revenue: 2000, costs: { total: 1200.5 }, profit: 799.5, margin: 40 })).toEqual({
      erloesCents: 200000,
      kostenCents: 120050,
      margeCents: 79950,
      margeText: "799,50 € (40 %)",
      negativ: false,
    });
  });

  it("ohne Erlös keine Prozent, negativ markiert", () => {
    expect(fussAus({ revenue: 0, costs: { total: 300 }, profit: -300, margin: null })).toMatchObject({
      margeText: "-300 €",
      negativ: true,
    });
  });
});
