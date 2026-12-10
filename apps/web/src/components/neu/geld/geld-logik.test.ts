import { describe, expect, it } from "vitest";
import type { Bewegung, GeldortAnsicht } from "@/lib/geldorte";
import {
  bestandAnzeige,
  betragMitVorzeichen,
  betragText,
  bewegungenSuche,
  BEZAHLEN_GRUND,
  bearbeitungNachVorschlag,
  einzelnEntscheid,
  eingabenAusVorschlag,
  gruppiereSammel,
  istAufklappbar,
  istStornierbar,
  NEU_GELADEN_TEXT,
  offeneGeaendert,
  OHNE_BEARBEITUNG,
  type EinzelnLage,
  orteNachFirma,
  ortText,
  ortVorauswahl,
  reiterAus,
  richtung,
  sammelSumme,
  summen,
  tageZurueck,
  teileAusEingabe,
  textOhneOrtHinweis,
  umbuchungVorbelegung,
  vorschussHinweis,
  zuordnungAusEingabe,
} from "./geld-logik";

const b = (x: Partial<Bewegung> = {}): Bewegung => ({
  id: "b1",
  art: "einnahme",
  datum: "2026-12-01",
  betragCents: 10000,
  vonGeldortId: null,
  nachGeldortId: "bank",
  firmaId: "k",
  text: "Kundenzahlung",
  dealId: null,
  dealName: null,
  employeeId: null,
  employeeName: null,
  beleg: null,
  sammelId: null,
  umkehr: false,
  ...x,
});

const ort = (x: Partial<GeldortAnsicht> = {}): GeldortAnsicht => ({
  id: "bank",
  firmaId: "k",
  firmaName: "Kottke Umzüge",
  art: "bank",
  name: "Bankkonto",
  liegtBei: null,
  employeeId: null,
  bestandCents: 0,
  aktiv: true,
  startbestandCents: 0,
  startDatum: "2026-12-01",
  ...x,
});

describe("richtung und betragMitVorzeichen", () => {
  it("Einnahme +, Ausgabe und Auszahlung −", () => {
    expect(betragMitVorzeichen(b(), null)).toBe(10000);
    expect(betragMitVorzeichen(b({ art: "ausgabe", vonGeldortId: "bar", nachGeldortId: null }), null)).toBe(-10000);
    expect(betragMitVorzeichen(b({ art: "auszahlung", vonGeldortId: "bar", nachGeldortId: null }), null)).toBe(-10000);
  });

  it("Storno einer Einnahme fließt aus dem Geldort: −", () => {
    expect(betragMitVorzeichen(b({ vonGeldortId: "bank", nachGeldortId: null, umkehr: true }), null)).toBe(-10000);
  });

  it("ohne Geldort entscheidet die Art", () => {
    expect(betragMitVorzeichen(b({ nachGeldortId: null }), null)).toBe(10000);
    expect(betragMitVorzeichen(b({ art: "ausgabe", nachGeldortId: null }), null)).toBe(-10000);
    expect(betragMitVorzeichen(b({ art: "auszahlung", nachGeldortId: null }), null)).toBe(-10000);
  });

  it("ohne Geldort dreht umkehr das Vorzeichen (Storno, Gegenzeile)", () => {
    const ohne = { vonGeldortId: null, nachGeldortId: null, umkehr: true };
    expect(betragMitVorzeichen(b(ohne), null)).toBe(-10000);
    expect(betragText(b(ohne), null)).toBe("−100 €");
    expect(betragMitVorzeichen(b({ ...ohne, art: "ausgabe" }), null)).toBe(10000);
    expect(betragMitVorzeichen(b({ ...ohne, art: "auszahlung" }), null)).toBe(10000);
    expect(betragText(b({ ...ohne, art: "auszahlung" }), null)).toBe("+100 €");
  });

  it("mit Geldort dasselbe Vorzeichen wie aus der Richtung am Ort (normal und umgekehrt, mit und ohne Filter)", () => {
    // Wie der Dienst sie liefert: Normalfall und Umkehr aus demselben Vorzeichen.
    const faelle: [Partial<Bewegung>, number][] = [
      [{ art: "einnahme", vonGeldortId: null, nachGeldortId: "bank", umkehr: false }, 10000],
      [{ art: "einnahme", vonGeldortId: "bank", nachGeldortId: null, umkehr: true }, -10000],
      [{ art: "ausgabe", vonGeldortId: "bar", nachGeldortId: null, umkehr: false }, -10000],
      [{ art: "ausgabe", vonGeldortId: null, nachGeldortId: "bar", umkehr: true }, 10000],
      [{ art: "auszahlung", vonGeldortId: "bar", nachGeldortId: null, umkehr: false }, -10000],
      [{ art: "auszahlung", vonGeldortId: null, nachGeldortId: "bar", umkehr: true }, 10000],
    ];
    for (const [x, erwartet] of faelle) {
      const ort = (x.vonGeldortId ?? x.nachGeldortId) as string;
      expect(betragMitVorzeichen(b(x), null)).toBe(erwartet);
      expect(betragMitVorzeichen(b(x), ort)).toBe(erwartet);
      // Alte Regel: nach dem Ort rein, von dem Ort raus.
      expect(Math.sign(erwartet)).toBe(x.nachGeldortId ? 1 : -1);
    }
  });

  it("Umbuchung je nach Filter", () => {
    const u = b({ art: "umbuchung", vonGeldortId: "bank", nachGeldortId: "bar" });
    expect(betragMitVorzeichen(u, "bank")).toBe(-10000);
    expect(betragMitVorzeichen(u, "bar")).toBe(10000);
    expect(richtung(u, null)).toBe("intern");
    expect(betragMitVorzeichen(u, null)).toBe(10000);
  });

  it("Einlage und Entnahme ohne Filter", () => {
    expect(richtung(b({ art: "umbuchung", vonGeldortId: null, nachGeldortId: "bar" }), null)).toBe("rein");
    expect(richtung(b({ art: "umbuchung", vonGeldortId: "bar", nachGeldortId: null }), null)).toBe("raus");
  });

  it("Filter auf einen fremden Ort fällt auf die Richtung ohne Filter zurück", () => {
    expect(richtung(b({ art: "umbuchung", vonGeldortId: "bank", nachGeldortId: "bar" }), "paypal")).toBe("intern");
  });
});

describe("betragText", () => {
  it("Vorzeichen mit echtem Minus, intern ohne Vorzeichen", () => {
    expect(betragText(b(), null)).toBe("+100 €");
    expect(betragText(b({ art: "ausgabe", vonGeldortId: "bar", nachGeldortId: null, betragCents: 1250 }), null)).toBe("−12,50 €");
    expect(betragText(b({ art: "umbuchung", vonGeldortId: "bank", nachGeldortId: "bar" }), null)).toBe("100 €");
  });
});

describe("summen", () => {
  it("zählt rein und raus, Umbuchungen zwischen zwei Orten nicht", () => {
    const liste = [
      b({ betragCents: 30000 }),
      b({ id: "b2", art: "ausgabe", vonGeldortId: "bar", nachGeldortId: null, betragCents: 5000 }),
      b({ id: "b3", art: "umbuchung", vonGeldortId: "bank", nachGeldortId: "bar", betragCents: 20000 }),
    ];
    expect(summen(liste, null)).toEqual({ reinCents: 30000, rausCents: 5000 });
    expect(summen(liste, "bar")).toEqual({ reinCents: 50000, rausCents: 5000 });
  });
});

describe("gruppiereSammel", () => {
  it("fasst Zeilen mit gleicher sammelId an der Stelle der ersten zusammen", () => {
    const liste = [
      b({ id: "e1" }),
      b({ id: "a1", art: "auszahlung", vonGeldortId: "bar", nachGeldortId: null, betragCents: 20000, sammelId: "s", employeeId: "p1", employeeName: "Ali", text: "Auszahlung an Ali" }),
      b({ id: "e2" }),
      b({ id: "a2", art: "auszahlung", vonGeldortId: "bar", nachGeldortId: null, betragCents: 15000, sammelId: "s", employeeId: "p2", employeeName: "Bekir", text: "Auszahlung an Bekir" }),
    ];
    const g = gruppiereSammel(liste);
    expect(g.map((x) => x.id)).toEqual(["e1", "a1", "e2"]);
    expect(g[1]).toMatchObject({
      betragCents: 35000,
      vonGeldortId: "bar",
      nachGeldortId: null,
      sammelId: "s",
      employeeId: null,
      employeeName: "Ali, Bekir",
      text: "Sammelauszahlung an Ali, Bekir",
    });
  });

  it("eine Gegenzeile in der Gruppe mindert die Summe", () => {
    const g = gruppiereSammel([
      b({ id: "a1", art: "auszahlung", vonGeldortId: "bar", nachGeldortId: null, betragCents: 20000, sammelId: "s", employeeName: "Ali" }),
      b({ id: "a2", art: "auszahlung", vonGeldortId: null, nachGeldortId: "bar", betragCents: 5000, sammelId: "s", employeeName: "Ali", umkehr: true }),
    ]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ betragCents: 15000, vonGeldortId: "bar", nachGeldortId: null, employeeName: "Ali", umkehr: false });
  });

  it("ohne Geldort mindert die Gegenzeile auch; id ist die erste Zeile, die keine Gegenzeile ist", () => {
    const g = gruppiereSammel([
      b({ id: "a0", art: "auszahlung", vonGeldortId: null, nachGeldortId: null, betragCents: 5000, sammelId: "s", employeeName: "Ali", umkehr: true }),
      b({ id: "a1", art: "auszahlung", vonGeldortId: null, nachGeldortId: null, betragCents: 20000, sammelId: "s", employeeName: "Ali" }),
    ]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ id: "a1", betragCents: 15000, umkehr: false });
    expect(betragMitVorzeichen(g[0], null)).toBe(-15000);
    expect(istAufklappbar(g[0])).toBe(true);
  });

  it("lässt Zeilen ohne sammelId und einzelne Sammelzeilen unverändert", () => {
    const einzeln = b({ id: "a1", art: "auszahlung", sammelId: "s", text: "Auszahlung an Ali" });
    expect(gruppiereSammel([b(), einzeln])).toEqual([b(), einzeln]);
  });
});

describe("istAufklappbar", () => {
  it("Auszahlung ja, ihre Gegenzeile nein, andere Arten nein", () => {
    expect(istAufklappbar(b({ art: "auszahlung" }))).toBe(true);
    expect(istAufklappbar(b({ art: "auszahlung", umkehr: true }))).toBe(false);
    expect(istAufklappbar(b())).toBe(false);
    expect(istAufklappbar(b({ art: "umbuchung" }))).toBe(false);
  });
});

describe("istStornierbar", () => {
  const umb = (x: Partial<Bewegung> = {}) =>
    b({ art: "umbuchung", umbuchungArt: "einzahlung", storniert: false, vonGeldortId: "bar", nachGeldortId: "bank", text: "Einzahlung", ...x });

  it("Umbuchung, weder Storno noch storniert: ja", () => {
    expect(istStornierbar(umb())).toBe(true);
  });
  it("Notiz fängt mit Storno an: trotzdem stornierbar", () => {
    expect(istStornierbar(umb({ umbuchungArt: "sonstiges", text: "Sonstiges: Storno vom Montag" }))).toBe(true);
    expect(istStornierbar(umb({ text: "Storno" }))).toBe(true);
  });
  it("Storno-Zeile: nein", () => {
    expect(istStornierbar(umb({ umbuchungArt: "storno", text: "Storno: Einzahlung" }))).toBe(false);
  });
  it("schon storniert: nein (auch das stornierte Original einer Notiz „Storno …“)", () => {
    expect(istStornierbar(umb({ storniert: true }))).toBe(false);
    expect(istStornierbar(umb({ umbuchungArt: "sonstiges", text: "Sonstiges: Storno vom Montag", storniert: true }))).toBe(false);
  });
  it("ohne Umbuchungsart oder keine Umbuchung: nein", () => {
    expect(istStornierbar(umb({ umbuchungArt: null }))).toBe(false);
    expect(istStornierbar(umb({ umbuchungArt: undefined }))).toBe(false);
    expect(istStornierbar(b({ art: "auszahlung" }))).toBe(false);
    expect(istStornierbar(b())).toBe(false);
  });
});

describe("ortText und textOhneOrtHinweis", () => {
  const orte = [
    { id: "bank", name: "Bankkonto" },
    { id: "bar", name: "Barkasse Kottke" },
  ];

  it("Name des Geldorts", () => {
    expect(ortText(b(), orte)).toBe("Bankkonto");
    expect(ortText(b({ art: "ausgabe", vonGeldortId: "bar", nachGeldortId: null }), orte)).toBe("Barkasse Kottke");
  });

  it("Umbuchung von → nach, außen als „außerhalb“", () => {
    expect(ortText(b({ art: "umbuchung", vonGeldortId: "bank", nachGeldortId: "bar" }), orte)).toBe("Bankkonto → Barkasse Kottke");
    expect(ortText(b({ art: "umbuchung", vonGeldortId: null, nachGeldortId: "bar" }), orte)).toBe("außerhalb → Barkasse Kottke");
  });

  it("ohne Geldort, privat ausgelegt, unbekannte id", () => {
    expect(ortText(b({ nachGeldortId: null }), orte)).toBe("Geldort unbekannt");
    expect(ortText(b({ art: "ausgabe", nachGeldortId: null, employeeId: "p1" }), orte)).toBe("privat ausgelegt");
    expect(ortText(b({ nachGeldortId: "weg" }), orte)).toBe("Geldort unbekannt");
  });

  it("entfernt den Hinweis am Ende des Texts", () => {
    expect(textOhneOrtHinweis("Kundenzahlung (Geldort unbekannt)")).toBe("Kundenzahlung");
    expect(textOhneOrtHinweis("Kraftstoff")).toBe("Kraftstoff");
  });
});

describe("bestandAnzeige", () => {
  it("Inhaber im Minus: Firma schuldet dir", () => {
    expect(bestandAnzeige({ art: "inhaber", bestandCents: -45000 })).toEqual({ text: "Firma schuldet dir 450 €", ton: "gold" });
  });
  it("sonst Betrag, im Minus rot", () => {
    expect(bestandAnzeige({ art: "bar", bestandCents: 123456 })).toEqual({ text: "1.234,56 €", ton: null });
    expect(bestandAnzeige({ art: "bank", bestandCents: -500 })).toEqual({ text: "−5 €", ton: "rose" });
    expect(bestandAnzeige({ art: "inhaber", bestandCents: 0 })).toEqual({ text: "0 €", ton: null });
  });
});

describe("orteNachFirma", () => {
  const firmen = [
    { id: "k", name: "Kottke Umzüge" },
    { id: "c", name: "Ceylan Transporte" },
  ];
  const orte = [
    ort({ id: "bank", bestandCents: 100000 }),
    ort({ id: "inh", art: "inhaber", name: "Dario privat", bestandCents: -30000 }),
    ort({ id: "cb", firmaId: "c", firmaName: "Ceylan Transporte", art: "bar", name: "Barkasse", bestandCents: 5000 }),
  ];

  it("je Firma eine Gruppe in der Reihenfolge der Firmen, Summe ohne Inhaber", () => {
    const g = orteNachFirma(orte, firmen, null);
    expect(g.map((x) => [x.firmaId, x.orte.map((o) => o.id), x.summeCents])).toEqual([
      ["k", ["bank", "inh"], 100000],
      ["c", ["cb"], 5000],
    ]);
  });

  it("Firmenfilter und Firmen ohne Geldort fallen weg", () => {
    expect(orteNachFirma(orte, firmen, "c").map((x) => x.firmaId)).toEqual(["c"]);
    expect(orteNachFirma(orte.slice(0, 2), firmen, null).map((x) => x.firmaId)).toEqual(["k"]);
  });
});

describe("umbuchungVorbelegung", () => {
  const orte = [
    ort({ id: "bank" }),
    ort({ id: "bar", art: "bar", name: "Barkasse" }),
    ort({ id: "pers", art: "person", name: "Ali" }),
    ort({ id: "inh", art: "inhaber", name: "Dario" }),
    ort({ id: "cbank", firmaId: "c", firmaName: "Ceylan", art: "bank" }),
    ort({ id: "cbar", firmaId: "c", firmaName: "Ceylan", art: "bar" }),
  ];

  it("Abhebung Bank → Barkasse, Einzahlung umgekehrt", () => {
    expect(umbuchungVorbelegung("abhebung", orte, "k")).toEqual({ vonId: "bank", nachId: "bar" });
    expect(umbuchungVorbelegung("einzahlung", orte, "k")).toEqual({ vonId: "bar", nachId: "bank" });
    expect(umbuchungVorbelegung("abhebung", orte, "c")).toEqual({ vonId: "cbank", nachId: "cbar" });
  });

  it("Bargeldabgabe Person → Barkasse, Rückzahlung Bank → Inhaber", () => {
    expect(umbuchungVorbelegung("abgabe", orte, "k")).toEqual({ vonId: "pers", nachId: "bar" });
    expect(umbuchungVorbelegung("inhaber", orte, "k")).toEqual({ vonId: "bank", nachId: "inh" });
  });

  it("Ausgleich: Bank dieser Firma → Bank der anderen", () => {
    expect(umbuchungVorbelegung("firmenausgleich", orte, "k")).toEqual({ vonId: "bank", nachId: "cbank" });
  });

  it("ohne Firma die erste mit Geldort, Sonstiges leer, fehlende Orte leer", () => {
    expect(umbuchungVorbelegung("abhebung", orte, null)).toEqual({ vonId: "bank", nachId: "bar" });
    expect(umbuchungVorbelegung("sonstiges", orte, "k")).toEqual({ vonId: "", nachId: "" });
    expect(umbuchungVorbelegung("abgabe", orte, "c")).toEqual({ vonId: "", nachId: "cbar" });
  });
});

describe("zuordnungAusEingabe", () => {
  const zeilen = [
    { forderungId: "f1", offenCents: 20000, eingabe: "200" },
    { forderungId: "f2", offenCents: 15000, eingabe: "50,50" },
  ];

  it("Zuordnungen ohne Nullbeträge und Vorschuss", () => {
    expect(zuordnungAusEingabe(30000, zeilen)).toEqual({
      ok: true,
      zuordnungen: [
        { forderungId: "f1", betragCents: 20000 },
        { forderungId: "f2", betragCents: 5050 },
      ],
      vorschussCents: 4950,
    });
    expect(zuordnungAusEingabe(10000, [{ forderungId: "f1", offenCents: 20000, eingabe: "" }])).toEqual({
      ok: true,
      zuordnungen: [],
      vorschussCents: 10000,
    });
  });

  it("Fehler: unlesbar, über offen, Summe über Betrag", () => {
    expect(zuordnungAusEingabe(30000, [{ forderungId: "f1", offenCents: 20000, eingabe: "abc" }])).toMatchObject({ ok: false });
    expect(zuordnungAusEingabe(30000, [{ forderungId: "f1", offenCents: 20000, eingabe: "250" }])).toEqual({
      ok: false,
      fehler: "Eine Zuordnung ist höher als der offene Betrag.",
    });
    expect(zuordnungAusEingabe(10000, zeilen)).toEqual({ ok: false, fehler: "Die Zuordnungen sind zusammen höher als die Auszahlung." });
  });
});

describe("kleine Texte", () => {
  it("vorschussHinweis", () => {
    expect(vorschussHinweis(8000)).toBe("80 € bleiben als Vorschuss stehen und werden mit dem nächsten Lohn verrechnet.");
  });

  it("sammelSumme zählt nur lesbare Beträge", () => {
    expect(sammelSumme(["100", "50,50", "", "x"])).toBe(15050);
  });

  it("reiterAus", () => {
    expect(reiterAus("bewegungen")).toBe("bewegungen");
    expect(reiterAus("kundengeld")).toBe("kundengeld");
    expect(reiterAus(null)).toBe("uebersicht");
    expect(reiterAus("quatsch")).toBe("uebersicht");
  });

  it("tageZurueck", () => {
    expect(tageZurueck("2026-03-01", 30)).toBe("2026-01-30");
  });

  it("bewegungenSuche lässt leere Filter weg", () => {
    expect(bewegungenSuche({ firma: null, geldort: "g1", art: "", von: "2026-12-01", bis: "", person: null })).toBe("geldort=g1&von=2026-12-01");
    expect(bewegungenSuche({ firma: "k", geldort: null, art: "ausgabe", von: "", bis: "", person: "p1" })).toBe("firma=k&art=ausgabe&person=p1");
  });
});

describe("teileAusEingabe", () => {
  it("leere Zeilen fallen weg", () => {
    expect(
      teileAusEingabe([
        { personId: "p1", betrag: "100" },
        { personId: "", betrag: "" },
        { personId: "p2", betrag: "50,50" },
      ]),
    ).toEqual({ ok: true, teile: [{ employeeId: "p1", betragCents: 10000 }, { employeeId: "p2", betragCents: 5050 }] });
  });

  it("halbe Zeile, doppelte Person, nichts eingetragen", () => {
    expect(teileAusEingabe([{ personId: "p1", betrag: "" }])).toMatchObject({ ok: false });
    expect(teileAusEingabe([{ personId: "", betrag: "20" }])).toMatchObject({ ok: false });
    expect(teileAusEingabe([{ personId: "p1", betrag: "0" }])).toMatchObject({ ok: false });
    expect(
      teileAusEingabe([
        { personId: "p1", betrag: "1" },
        { personId: "p1", betrag: "2" },
      ]),
    ).toEqual({ ok: false, fehler: "Jede Person darf nur einmal vorkommen." });
    expect(teileAusEingabe([{ personId: "", betrag: " " }])).toEqual({ ok: false, fehler: "Trag mindestens eine Person mit Betrag ein." });
  });
});

describe("ortVorauswahl", () => {
  const orte = [
    ort({ id: "bank" }),
    ort({ id: "bar", art: "bar" }),
    ort({ id: "cbank", firmaId: "c", art: "bank" }),
  ];
  it("bevorzugte Art der Firma, sonst erster Ort der Firma", () => {
    expect(ortVorauswahl(orte, "k", ["bar", "bank"])).toBe("bar");
    expect(ortVorauswahl(orte, "c", ["bar"])).toBe("cbank");
    expect(ortVorauswahl(orte, "x", ["bar"])).toBe("");
    expect(ortVorauswahl(orte, null, ["bank"])).toBe("bank");
  });
});

describe("summen mit umkehr ohne Geldort", () => {
  it("Storno einer Zahlung ohne Geldort zählt raus, Gegenzeile einer Auszahlung rein", () => {
    const liste = [
      b({ id: "p1", nachGeldortId: null, betragCents: 30000 }),
      b({ id: "p2", nachGeldortId: null, betragCents: 5000, umkehr: true }),
      b({ id: "a1", art: "auszahlung", nachGeldortId: null, betragCents: 20000 }),
      b({ id: "a2", art: "auszahlung", nachGeldortId: null, betragCents: 20000, umkehr: true }),
    ];
    expect(summen(liste, null)).toEqual({ reinCents: 50000, rausCents: 25000 });
  });
});

describe("Bezahlen: Vorschlag und eigene Eingaben", () => {
  const vorschlag = {
    forderungen: [
      { id: "f1", offenCents: 20000 },
      { id: "f2", offenCents: 15000 },
    ],
    verteilung: { zuordnungen: [{ forderungId: "f1", betragCents: 20000 }, { forderungId: "f2", betragCents: 5000 }] },
  };

  it("eingabenAusVorschlag: Beträge der Verteilung, sonst leer", () => {
    expect(eingabenAusVorschlag(vorschlag)).toEqual({ f1: "200,00", f2: "50,00" });
    expect(eingabenAusVorschlag({ ...vorschlag, verteilung: null })).toEqual({ f1: "", f2: "" });
  });

  it("nicht bearbeitet: immer der neue Vorschlag", () => {
    expect(bearbeitungNachVorschlag({ werte: { f1: "1" }, bearbeitet: false }, 25000, vorschlag)).toEqual({
      werte: { f1: "200,00", f2: "50,00" },
      bearbeitet: false,
    });
  });

  it("nur der Betrag ist neu und die Eingaben passen noch: sie bleiben", () => {
    const alt = { werte: { f1: "", f2: "150" }, bearbeitet: true };
    expect(bearbeitungNachVorschlag(alt, 15000, vorschlag)).toBe(alt);
    expect(bearbeitungNachVorschlag(alt, 40000, vorschlag)).toBe(alt);
  });

  it("passen nicht mehr (über dem Betrag, über offen, unlesbar, kein Betrag): neuer Vorschlag", () => {
    const neu = { werte: { f1: "200,00", f2: "50,00" }, bearbeitet: false };
    expect(bearbeitungNachVorschlag({ werte: { f2: "150" }, bearbeitet: true }, 10000, vorschlag)).toEqual(neu);
    expect(bearbeitungNachVorschlag({ werte: { f2: "160" }, bearbeitet: true }, 25000, vorschlag)).toEqual(neu);
    expect(bearbeitungNachVorschlag({ werte: { f2: "x" }, bearbeitet: true }, 25000, vorschlag)).toEqual(neu);
    expect(bearbeitungNachVorschlag({ werte: { f2: "10" }, bearbeitet: true }, null, { ...vorschlag, verteilung: null })).toEqual({
      werte: { f1: "", f2: "" },
      bearbeitet: false,
    });
  });
});

describe("einzelnEntscheid (Stand × bearbeitet × Häkchen)", () => {
  const forderungen = [
    { id: "f1", offenCents: 20000 },
    { id: "f2", offenCents: 15000 },
  ];
  // Angezeigter Vorschlag für 250 €: f1 ganz, f2 mit 50 €.
  const angezeigt = [
    { forderungId: "f1", betragCents: 20000 },
    { forderungId: "f2", betragCents: 5000 },
  ];
  const lage = (x: Partial<EinzelnLage> = {}): EinzelnLage => ({
    stand: "fertig",
    aktuell: true,
    betragCents: 25000,
    forderungen,
    bearbeitung: OHNE_BEARBEITUNG,
    ohneZuordnung: false,
    verteilung: angezeigt,
    ...x,
  });
  const bearbeitet = { werte: { f1: "100", f2: "" }, bearbeitet: true };

  it("aus, laden, nicht aktuell: nie, egal ob bearbeitet oder Häkchen", () => {
    for (const bearbeitung of [OHNE_BEARBEITUNG, bearbeitet]) {
      for (const ohneZuordnung of [false, true]) {
        expect(einzelnEntscheid(lage({ stand: "aus", bearbeitung, ohneZuordnung }))).toEqual({ darf: false, grund: BEZAHLEN_GRUND.aus });
        expect(einzelnEntscheid(lage({ stand: "laden", bearbeitung, ohneZuordnung }))).toEqual({ darf: false, grund: BEZAHLEN_GRUND.laden });
        expect(einzelnEntscheid(lage({ aktuell: false, bearbeitung, ohneZuordnung }))).toEqual({ darf: false, grund: BEZAHLEN_GRUND.laden });
        expect(einzelnEntscheid(lage({ stand: "fehler", aktuell: false, bearbeitung, ohneZuordnung }))).toEqual({
          darf: false,
          grund: BEZAHLEN_GRUND.laden,
        });
      }
    }
  });

  it("fehler ohne Häkchen: nie; mit Häkchen ausdrücklich leere Zuordnung", () => {
    for (const bearbeitung of [OHNE_BEARBEITUNG, bearbeitet]) {
      expect(einzelnEntscheid(lage({ stand: "fehler", bearbeitung }))).toEqual({ darf: false, grund: BEZAHLEN_GRUND.fehler });
      expect(einzelnEntscheid(lage({ stand: "fehler", bearbeitung, ohneZuordnung: true }))).toEqual({ darf: true, zuordnungen: [] });
    }
    expect(einzelnEntscheid(lage({ stand: "fehler", ohneZuordnung: true, betragCents: null }))).toEqual({
      darf: false,
      grund: BEZAHLEN_GRUND.betrag,
    });
  });

  it("fertig, nicht bearbeitet, offene Forderungen: genau die angezeigte Verteilung geht mit; Häkchen zählt nicht", () => {
    expect(einzelnEntscheid(lage())).toEqual({ darf: true, zuordnungen: angezeigt });
    expect(einzelnEntscheid(lage({ ohneZuordnung: true }))).toEqual({ darf: true, zuordnungen: angezeigt });
    // Eine Kopie, nicht die Liste des Vorschlags selbst.
    const e = einzelnEntscheid(lage());
    expect(e.darf && e.zuordnungen).not.toBe(angezeigt);
    // Ohne Verteilung (sollte bei „fertig“ mit Betrag nicht vorkommen): warten statt still verteilen.
    expect(einzelnEntscheid(lage({ verteilung: null }))).toEqual({ darf: false, grund: BEZAHLEN_GRUND.laden });
    expect(einzelnEntscheid(lage({ betragCents: null }))).toEqual({ darf: false, grund: BEZAHLEN_GRUND.betrag });
  });

  it("fertig, nicht bearbeitet, nichts offen: keine Zuordnung, alles Vorschuss", () => {
    expect(einzelnEntscheid(lage({ forderungen: [], verteilung: [] }))).toEqual({ darf: true, zuordnungen: null });
    expect(einzelnEntscheid(lage({ forderungen: [], verteilung: null }))).toEqual({ darf: true, zuordnungen: null });
  });

  it("fertig, bearbeitet: geprüfte Zuordnungen gehen mit, Fehler sperren", () => {
    expect(einzelnEntscheid(lage({ bearbeitung: bearbeitet }))).toEqual({
      darf: true,
      zuordnungen: [{ forderungId: "f1", betragCents: 10000 }],
    });
    expect(einzelnEntscheid(lage({ bearbeitung: bearbeitet, ohneZuordnung: true }))).toEqual({
      darf: true,
      zuordnungen: [{ forderungId: "f1", betragCents: 10000 }],
    });
    // Alles von Hand auf 0: ausdrücklich gewollter Vorschuss.
    expect(einzelnEntscheid(lage({ bearbeitung: { werte: { f1: "", f2: "" }, bearbeitet: true } }))).toEqual({ darf: true, zuordnungen: [] });
    expect(einzelnEntscheid(lage({ bearbeitung: { werte: { f1: "250" }, bearbeitet: true } }))).toEqual({
      darf: false,
      grund: "Eine Zuordnung ist höher als der offene Betrag.",
    });
    expect(einzelnEntscheid(lage({ betragCents: 5000, bearbeitung: bearbeitet }))).toEqual({
      darf: false,
      grund: "Die Zuordnungen sind zusammen höher als die Auszahlung.",
    });
  });
});

describe("offeneGeaendert (nach abgelehnter Auszahlung)", () => {
  const vorher = [
    { id: "f1", offenCents: 20000 },
    { id: "f2", offenCents: 15000 },
  ];

  it("gleiche Forderungen und Beträge: unverändert, auch in anderer Reihenfolge", () => {
    expect(offeneGeaendert(vorher, [...vorher].reverse())).toBe(false);
  });

  it("anderer offener Betrag, Forderung weg oder neu: geändert", () => {
    expect(offeneGeaendert(vorher, [{ id: "f1", offenCents: 5000 }, vorher[1]])).toBe(true);
    expect(offeneGeaendert(vorher, [vorher[1]])).toBe(true);
    expect(offeneGeaendert(vorher, [...vorher, { id: "f3", offenCents: 100 }])).toBe(true);
    expect(offeneGeaendert(vorher, [vorher[0], { id: "f3", offenCents: 15000 }])).toBe(true);
  });

  it("Satz ohne Gedankenstrich", () => {
    expect(NEU_GELADEN_TEXT).toBe("Die offenen Beträge haben sich geändert. Bitte prüf die Verteilung noch einmal.");
  });
});
