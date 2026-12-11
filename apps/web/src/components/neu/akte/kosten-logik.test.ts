import { describe, expect, it } from "vitest";
import type { LohnPruefung, LohnZeile } from "@/services/lohn";
import {
  ALTAUFTRAG_FRAGE,
  ALTAUFTRAG_HINWEIS,
  ALTBUCHUNG_TEXT,
  buchenFehlerWeg,
  buchenWeg,
  GEFAHREN_ALTAUFTRAG_TEXT,
  gefahrenFehlerWeg,
  gefahrenLaufStarten,
  KEINE_FIRMA_HINWEIS,
  KOSTEN_ALT_HINWEIS,
  kostenAbweichungHinweis,
  basisText,
  buchenKnopfZeigen,
  dauerText,
  ERNEUT_GRUND_TEXT,
  erneutGrund,
  fussAus,
  gefahrenText,
  lohnGedeckt,
  lohnKnopfAus,
  lohnSummeCents,
  minutenAus,
  ohneLohnAnzeige,
  personenAus,
  personGebuchtText,
  PRUEF_GRUND_TEXT,
  pruefGrundText,
  SPRIT_OHNE_FAHRER_TEXT,
  SPRIT_STORNIERT_TEXT,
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

  it("bezahlt mit Geldort und Art: Zahlweg davor", () => {
    const bezahlt = (geldortArt: "bar" | "bank" | "paypal" | "inhaber", geldortName: string) =>
      standText(zeile({ betragCents: 8000, offenCents: 0, bezahlt: [{ datum: "2026-12-03", geldortName, geldortArt, betragCents: 8000 }] }));
    expect(bezahlt("bar", "Barkasse Kottke")).toBe("bezahlt am 03.12. bar aus Barkasse Kottke");
    expect(bezahlt("bank", "Sparkasse")).toBe("bezahlt am 03.12. Überweisung aus Sparkasse");
    expect(bezahlt("paypal", "PayPal Kottke")).toBe("bezahlt am 03.12. PayPal aus PayPal Kottke");
    expect(bezahlt("inhaber", "Dario privat")).toBe("bezahlt am 03.12. privat ausgelegt aus Dario privat");
  });

  it("bezahlt mit Geldort, Art unbekannt: nur „aus …“", () => {
    expect(
      standText(
        zeile({ betragCents: 8000, offenCents: 0, bezahlt: [{ datum: "2026-12-03", geldortName: "Barkasse Kottke", geldortArt: null, betragCents: 8000 }] })
      )
    ).toBe("bezahlt am 03.12. aus Barkasse Kottke");
  });

  it("bezahlt ohne Geldort, mehrere Zahlungen: die letzte zählt", () => {
    expect(
      standText(
        zeile({
          betragCents: 8000,
          offenCents: 0,
          bezahlt: [
            { datum: "2026-12-01", geldortName: "Bank", geldortArt: "bank", betragCents: 3000 },
            { datum: "2026-12-05", geldortName: null, geldortArt: null, betragCents: 5000 },
          ],
        })
      )
    ).toBe("bezahlt am 05.12.");
  });

  it("teilweise bezahlt", () => {
    expect(
      standText(zeile({ betragCents: 12000, offenCents: 8000, bezahlt: [{ datum: "2026-12-03", geldortName: "Bank", geldortArt: "bank", betragCents: 4000 }] }))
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
    expect(pruefGrundText("KEINE_FIRMA")).toBe("Auftrag hat keine Firma");
    expect(pruefGrundText("ALTBUCHUNG")).toBe("Lohn als Altbuchung erfasst");
  });

  it("eine Quelle für alle Grundtexte, ohne Gedankenstrich", () => {
    expect(Object.keys(PRUEF_GRUND_TEXT).sort()).toEqual(
      ["ABWEICHUNG", "ALTBUCHUNG", "KEIN_SATZ", "KEINE_FIRMA", "KEINE_ZEITEN", "NEUE_ZEITEN", "NICHT_GEBUCHT", "STORNIERT"].sort()
    );
    for (const t of Object.values(PRUEF_GRUND_TEXT)) expect(t).not.toMatch(/[–—]/);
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
    expect(p[0].knopf).toBeNull();
    expect(p[0].spritHinweis).toBeNull();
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
    expect(p[0].knopf).toBe("erneut");
  });

  it("aktive Zeile schlägt storniert", () => {
    const p = personenAus("d1", [zeile()], [person({ lohnStorniert: true })], []);
    expect(p[0].knopf).toBeNull();
  });

  it("Knopf je Person, sobald eine Zeile da ist: neu im Team, kein Satz, nicht gebucht", () => {
    const team = [person(), person({ employeeId: "e2", name: "Ben" }), person({ employeeId: "e3", name: "Cem" }), person({ employeeId: "e4", name: "Dan" })];
    const p = personenAus("d1", [zeile()], team, [pruef({ grund: "KEIN_SATZ" }), pruef({ employeeId: "e3", grund: "NICHT_GEBUCHT" })]);
    expect(p.map((x) => [x.name, x.knopf, x.grund])).toEqual([
      ["Ali", null, null],
      ["Ben", "buchen", "Kein Satz hinterlegt"],
      ["Cem", "buchen", "Lohn noch nicht gebucht"],
      ["Dan", "buchen", null],
    ]);
  });

  it("ohne jede Zeile bucht der Kopfknopf, je Person nur nach Storno", () => {
    const p = personenAus("d1", [], [person(), person({ employeeId: "e2", name: "Ben", lohnStorniert: true })], []);
    expect(p.map((x) => x.knopf)).toEqual([null, "erneut"]);
  });

  it("Antwort von „erneut“ im Lauf: Grund steht bei der Person", () => {
    const p = personenAus("d1", [zeile()], [person(), person({ employeeId: "e2", name: "Ben" })], [], [pruef({ grund: "KEINE_ZEITEN" })]);
    expect(p[1].grund).toBe("Keine Zeiten");
    expect(p[1].knopf).toBe("buchen");
  });

  it("Spritgeld gebucht, aber Schalter aus: Hinweis an der Person", () => {
    const sprit = zeile({ id: "s1", quelle: "spritgeld", basis: { art: "pauschale", betragCents: 1500 }, betragCents: 1500 });
    expect(personenAus("d1", [zeile(), sprit], [person({ istGefahren: false })], [])[0].spritHinweis).toBe(SPRIT_OHNE_FAHRER_TEXT);
    expect(personenAus("d1", [zeile(), sprit], [person({ istGefahren: true })], [])[0].spritHinweis).toBeNull();
  });

  it("Spritgeld storniert, Schalter an: Hinweis, dass nichts neu gebucht wird", () => {
    const p = personenAus("d1", [zeile()], [person({ istGefahren: true, spritgeldStorniert: true })], []);
    expect(p[0].spritHinweis).toBe(SPRIT_STORNIERT_TEXT);
    expect(personenAus("d1", [zeile()], [person({ istGefahren: false, spritgeldStorniert: true })], [])[0].spritHinweis).toBeNull();
  });

  it("Zeile einer Person, die nicht mehr im Team ist, bleibt sichtbar", () => {
    const p = personenAus("d1", [zeile({ employeeId: "e9", employeeName: "Cem" })], [person()], []);
    expect(p.map((x) => [x.name, x.imTeam])).toEqual([
      ["Ali", true],
      ["Cem", false],
    ]);
  });
});

describe("lohnKnopfAus", () => {
  const p = (teil: Partial<{ imTeam: boolean; hatLohn: boolean; storniert: boolean; altbuchung: boolean }> = {}) => ({
    imTeam: true,
    hatLohn: false,
    storniert: false,
    ...teil,
  });

  it("keine Zeile, kein Grund oder Grund KEIN_SATZ, NICHT_GEBUCHT: Lohn buchen", () => {
    // Der Grund ändert den Knopf nicht; er steht nur als Text daneben.
    expect(lohnKnopfAus(p(), false)).toBe("buchen");
  });

  it("storniert: Erneut buchen, auch wenn der Kopfknopf da ist", () => {
    expect(lohnKnopfAus(p({ storniert: true }), false)).toBe("erneut");
    expect(lohnKnopfAus(p({ storniert: true }), true)).toBe("erneut");
  });

  it("aktive Zeile oder nicht im Team: kein Knopf", () => {
    expect(lohnKnopfAus(p({ hatLohn: true }), false)).toBeNull();
    expect(lohnKnopfAus(p({ hatLohn: true, storniert: true }), false)).toBeNull();
    expect(lohnKnopfAus(p({ imTeam: false }), false)).toBeNull();
  });

  it("noch gar keine Zeile: der Kopfknopf bucht, kein Knopf je Person", () => {
    expect(lohnKnopfAus(p(), true)).toBeNull();
  });

  it("Texte der Antwort ohne Buchung", () => {
    expect(ERNEUT_GRUND_TEXT).toEqual({
      KEINE_ZEITEN: "Keine Zeiten",
      KEIN_SATZ: "Kein Satz hinterlegt",
      KEINE_FIRMA: "Auftrag hat keine Firma",
      ALTBUCHUNG: "Lohn als Altbuchung erfasst",
      SCHON_GEBUCHT: "Lohn ist schon gebucht",
    });
  });

  it("Altbuchung: kein Knopf, auch nach Storno und ohne Kopfknopf", () => {
    expect(lohnKnopfAus(p({ altbuchung: true }), false)).toBeNull();
    expect(lohnKnopfAus(p({ altbuchung: true, storniert: true }), false)).toBeNull();
  });

  it("Grund aus „erneut“, der bei der Person bleibt", () => {
    expect(erneutGrund("KEINE_ZEITEN")).toBe("KEINE_ZEITEN");
    expect(erneutGrund("KEIN_SATZ")).toBe("KEIN_SATZ");
    expect(erneutGrund("KEINE_FIRMA")).toBe("KEINE_FIRMA");
    expect(erneutGrund("ALTBUCHUNG")).toBe("ALTBUCHUNG");
    expect(erneutGrund("SCHON_GEBUCHT")).toBeNull();
    expect(erneutGrund(undefined)).toBeNull();
  });
});

describe("personGebuchtText", () => {
  it("nennt Spritgeld nur, wenn der Aufruf es gebucht hat", () => {
    expect(personGebuchtText("Ben", false, false)).toBe("Lohn für Ben gebucht.");
    expect(personGebuchtText("Ben", false, true)).toBe("Lohn und Spritgeld für Ben gebucht.");
    expect(personGebuchtText("Ben", true, false)).toBe("Lohn für Ben neu gebucht.");
    expect(personGebuchtText("Ben", true, true)).toBe("Lohn und Spritgeld für Ben neu gebucht.");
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

  it("alle als Altbuchung erfasst: kein Kopfknopf (sonst doppelter Lohn)", () => {
    expect(buchenKnopfZeigen([person({ altbuchung: true }), person({ employeeId: "e2", altbuchung: true })], [])).toBe(false);
  });

  it("Altbuchung und Storno decken zusammen alle: kein Kopfknopf", () => {
    expect(buchenKnopfZeigen([person({ altbuchung: true }), person({ employeeId: "e2", lohnStorniert: true })], [])).toBe(false);
  });

  it("gemischt: eine Person ohne alles bekommt den Kopfknopf", () => {
    expect(buchenKnopfZeigen([person({ altbuchung: true }), person({ employeeId: "e2" })], [])).toBe(true);
  });
});

describe("lohnGedeckt", () => {
  it("aktive Lohnzeile, Altbuchung, storniert: gedeckt; ohne alles nicht", () => {
    expect(lohnGedeckt(person(), [zeile()])).toBe(true);
    expect(lohnGedeckt(person({ altbuchung: true }), [])).toBe(true);
    expect(lohnGedeckt(person({ lohnStorniert: true }), [])).toBe(true);
    expect(lohnGedeckt(person(), [])).toBe(false);
  });

  it("Spritgeld allein oder Zeile einer anderen Person deckt den Lohn nicht", () => {
    expect(lohnGedeckt(person(), [zeile({ quelle: "spritgeld" })])).toBe(false);
    expect(lohnGedeckt(person(), [zeile({ employeeId: "e2" })])).toBe(false);
  });
});

describe("Altbuchung in der Akte", () => {
  it("Person mit Altbuchung: Text statt „Noch kein Lohn gebucht“, kein Knopf", () => {
    const p = personenAus("d1", [], [person({ altbuchung: true }), person({ employeeId: "e2", name: "Ben" })], []);
    expect(p[0]).toMatchObject({ altbuchung: true, knopf: null, grund: null });
    expect(ohneLohnAnzeige(p[0])).toEqual({ text: ALTBUCHUNG_TEXT, ton: null });
    // Ben hat nichts: der Kopfknopf bucht ihn, kein eigener Knopf.
    expect(p[1]).toMatchObject({ altbuchung: false, knopf: null });
    expect(ohneLohnAnzeige(p[1])).toEqual({ text: "Noch kein Lohn gebucht", ton: null });
  });

  it("Altbuchung schlägt den Grund NICHT_GEBUCHT aus der Prüfliste und Storno", () => {
    const pruef: LohnPruefung = { dealId: "d1", dealName: "A", employeeId: "e1", employeeName: "Ali", grund: "NICHT_GEBUCHT", ledgerId: null };
    const p = personenAus("d1", [zeile({ employeeId: "e9" })], [person({ altbuchung: true, lohnStorniert: true })], [pruef]);
    expect(p[0]).toMatchObject({ altbuchung: true, knopf: null, grund: null });
  });

  it("ALTBUCHUNG als Grund aus Lauf oder „erneut“ wirkt wie das Feld am Team", () => {
    const p = personenAus("d1", [zeile({ employeeId: "e9" })], [person()], [], [
      { dealId: "d1", dealName: "A", employeeId: "e1", employeeName: "Ali", grund: "ALTBUCHUNG", ledgerId: null },
    ]);
    expect(p[0]).toMatchObject({ altbuchung: true, knopf: null });
  });

  it("aktive Lohnzeile: keine Altbuchungsanzeige, auch wenn das Feld gesetzt ist", () => {
    const p = personenAus("d1", [zeile()], [person({ altbuchung: true })], []);
    expect(p[0]).toMatchObject({ altbuchung: false, knopf: null });
  });

  it("Grundtexte und Storno je Person", () => {
    expect(ohneLohnAnzeige({ grund: "Kein Satz hinterlegt", altbuchung: false })).toEqual({ text: "Kein Satz hinterlegt", ton: "gold" });
    const p = personenAus("d1", [zeile({ employeeId: "e9" })], [person({ lohnStorniert: true })], []);
    expect(p[0]).toMatchObject({ knopf: "erneut", grund: "Lohn wurde storniert" });
  });

  it("Summe Lohn zählt Altbuchungen mit (wie der Fuß)", () => {
    expect(lohnSummeCents([zeile({ betragCents: 12000 })], [{ id: "a1", employeeId: "e2", employeeName: "Ben", betragCents: 9000, datum: "2026-10-01", text: "Lohn" }])).toBe(21000);
    expect(lohnSummeCents([], [])).toBe(0);
  });
});

describe("gefahrenText", () => {
  it("ohne Liste (ältere Antwort) oder ohne Buchung: kein Text", () => {
    expect(gefahrenText("e1", "Ali", undefined)).toBeNull();
    expect(gefahrenText("e1", "Ali", [])).toBeNull();
  });

  it("Spritgeld für die Person (Lohn war schon da)", () => {
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: true }])).toBe("Spritgeld für Ali gebucht.");
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: true }], { hatteLohn: true, uebersprungen: [] })).toBe(
      "Spritgeld für Ali gebucht."
    );
  });

  it("Lohn und Spritgeld für dieselbe Person", () => {
    // Aus der Antwort, wenn der Server `lohn` mitschickt.
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: true, lohn: true }])).toBe("Lohn und Spritgeld für Ali gebucht.");
    // Sonst erschlossen: vorher keine Lohnzeile und nicht ohne Zeile übersprungen.
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: true }], { hatteLohn: false, uebersprungen: [] })).toBe(
      "Lohn und Spritgeld für Ali gebucht."
    );
  });

  it("nur Spritgeld, wenn der Lohn übersprungen wurde oder die Antwort es sagt", () => {
    const ueber = [{ dealId: "d1", dealName: "A", employeeId: "e1", employeeName: "Ali", grund: "KEIN_SATZ" as const, ledgerId: null }];
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: true }], { hatteLohn: false, uebersprungen: ueber })).toBe(
      "Spritgeld für Ali gebucht."
    );
    expect(
      gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: true, lohn: false }], { hatteLohn: false, uebersprungen: [] })
    ).toBe("Spritgeld für Ali gebucht.");
  });

  it("nur Lohn", () => {
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e1", employeeName: "Ali", spritgeld: false }])).toBe("Lohn für Ali gebucht.");
  });

  it("nebenbei andere gebucht: in einem Text", () => {
    expect(
      gefahrenText("e1", "Ali", [
        { employeeId: "e1", employeeName: "Ali", spritgeld: true },
        { employeeId: "e2", employeeName: "Ben", spritgeld: false },
        { employeeId: "e3", employeeName: "Cem", spritgeld: true },
      ])
    ).toBe("Spritgeld für Ali gebucht. Außerdem Lohn gebucht für: Ben, Cem.");
    expect(gefahrenText("e1", "Ali", [{ employeeId: "e2", employeeName: "Ben", spritgeld: false }])).toBe("Außerdem Lohn gebucht für: Ben.");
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

describe("alter Auftrag (vor der neuen Lohnabrechnung)", () => {
  it("jeder Buchen-Knopf fragt erst; nach „Trotzdem buchen“ wird gesendet", () => {
    // „Lohn jetzt buchen“, „Lohn buchen“ und „Erneut buchen“ gehen alle über diese Entscheidung.
    expect(buchenWeg(true, false)).toBe("frage");
    expect(buchenWeg(true, true)).toBe("senden");
    expect(buchenWeg(false, false)).toBe("senden");
  });

  it("veraltete Daten: 409 ALTAUFTRAG ohne Bestätigung öffnet die Rückfrage, sonst Fehlertext", () => {
    expect(buchenFehlerWeg({ status: 409, code: "ALTAUFTRAG" }, false)).toBe("frage");
    expect(buchenFehlerWeg({ status: 409, code: "ALTAUFTRAG" }, true)).toBe("fehler");
    expect(buchenFehlerWeg({ status: 409, code: null }, false)).toBe("fehler");
    expect(buchenFehlerWeg({ status: 400, code: "ALTAUFTRAG" }, false)).toBe("fehler");
  });

  it("„ist gefahren“ startet an einem alten Auftrag nie einen Lauf", () => {
    expect(gefahrenLaufStarten(true, true, true)).toBe(false);
    expect(gefahrenLaufStarten(true, false, true)).toBe(false);
    expect(gefahrenLaufStarten(true, true, false)).toBe(true);
    expect(gefahrenLaufStarten(true, false, false)).toBe(false);
    expect(gefahrenLaufStarten(false, true, false)).toBe(false);
    expect(GEFAHREN_ALTAUFTRAG_TEXT).toBe("Gespeichert. Spritgeld wird bei alten Aufträgen nicht automatisch gebucht.");
  });

  it("veralteter Stand nach „ist gefahren“: 409 ALTAUFTRAG nur Hinweis und neu laden, keine Rückfrage", () => {
    expect(gefahrenFehlerWeg({ status: 409, code: "ALTAUFTRAG" })).toBe("altauftrag");
    expect(gefahrenFehlerWeg({ status: 409, code: null })).toBe("fehler");
    expect(gefahrenFehlerWeg({ status: 404, code: "ALTAUFTRAG" })).toBe("fehler");
  });

  it("Texte der Rückfrage und des Hinweises, ohne Gedankenstrich", () => {
    expect(ALTAUFTRAG_FRAGE.titel).toBe("Lohn für einen alten Auftrag buchen?");
    expect(ALTAUFTRAG_FRAGE.text).toBe(
      "Dieser Auftrag liegt vor dem Start der neuen Lohnabrechnung. Wurde der Lohn schon auf dem alten Weg gebucht oder bezahlt (zum Beispiel auf der alten Mitarbeiter-Seite), dann bitte nicht noch einmal buchen."
    );
    expect(ALTAUFTRAG_FRAGE.text).not.toMatch(/durchgeführt/);
    expect(ALTAUFTRAG_FRAGE.knopf).toBe("Trotzdem buchen");
    expect(ALTAUFTRAG_FRAGE.abbrechen).toBe("Abbrechen");
    expect(ALTAUFTRAG_HINWEIS).toBe("Auftrag aus der Zeit vor der neuen Lohnabrechnung. Löhne von damals stehen eventuell nur im Mitarbeiterkonto.");
    for (const t of [ALTAUFTRAG_FRAGE.text, ALTAUFTRAG_HINWEIS, GEFAHREN_ALTAUFTRAG_TEXT, KEINE_FIRMA_HINWEIS, KOSTEN_ALT_HINWEIS]) {
      expect(t).not.toMatch(/[–—]/);
    }
  });
});

describe("Auftrag ohne Firma", () => {
  const keineFirma = (employeeId: string): LohnPruefung =>
    ({ dealId: "d1", dealName: "A", employeeId, employeeName: employeeId, grund: "KEINE_FIRMA", ledgerId: null }) as unknown as LohnPruefung;

  it("Person mit KEINE_FIRMA: kein Knopf, Grundtext", () => {
    const p = personenAus("d1", [zeile({ employeeId: "e9" })], [person()], [], [keineFirma("e1")]);
    expect(p[0]).toMatchObject({ keineFirma: true, knopf: null, grund: "Auftrag hat keine Firma" });
  });

  it("Kopfknopf weg, wenn jede ungedeckte Person an der Firma hängt", () => {
    expect(buchenKnopfZeigen([person(), person({ employeeId: "e2" })], [], new Set(["e1", "e2"]))).toBe(false);
    expect(buchenKnopfZeigen([person(), person({ employeeId: "e2", altbuchung: true })], [], new Set(["e1"]))).toBe(false);
    expect(buchenKnopfZeigen([person(), person({ employeeId: "e2" })], [], new Set(["e1"]))).toBe(true);
  });

  it("Akte ohne Firma: alle ungedeckten Teammitglieder gelten als ohne Firma, kein Knopf", () => {
    const p = personenAus("d1", [], [person(), person({ employeeId: "e2", lohnStorniert: true }), person({ employeeId: "e3", altbuchung: true })], [], [], {
      ohneFirma: true,
    });
    expect(p.map((x) => [x.keineFirma, x.knopf])).toEqual([
      [true, null],
      [true, null],
      [false, null],
    ]);
    expect(KEINE_FIRMA_HINWEIS).toBe("Auftrag hat keine Firma. Bitte zuerst die Firma am Auftrag eintragen.");
  });

  it("mit aktiver Lohnzeile zählt die fehlende Firma nicht", () => {
    const p = personenAus("d1", [zeile()], [person()], [], [], { ohneFirma: true });
    expect(p[0].keineFirma).toBe(false);
  });
});

describe("kostenAbweichungHinweis", () => {
  it("nur wenn Lohn plus Ausgaben nicht die Kosten im Fuß ergeben", () => {
    expect(kostenAbweichungHinweis(12000, 3000, 15000)).toBeNull();
    expect(kostenAbweichungHinweis(12000, 3000, 17500)).toBe("enthält auch Sachbezüge und Erstattungen aus der alten Erfassung");
    expect(kostenAbweichungHinweis(0, 0, 0)).toBeNull();
  });
});
