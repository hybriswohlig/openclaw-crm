import { describe, expect, it } from "vitest";
import { bestandCents } from "@/lib/geldorte";
import {
  auszahlungBewegtGeld,
  betragCentAus,
  bewegungenAus,
  offeneLoehneAus,
  type AusgabeRoh,
  type AuszahlungRoh,
  type UmbuchungRoh,
  type ZahlungRoh,
} from "./geld-bewegungen";

const FIRMA = "firma-k";

const zahlung: ZahlungRoh = {
  id: "p1",
  datum: "2026-12-03",
  betrag: "450.00",
  geldortId: "bank",
  firmaId: FIRMA,
  zahler: "Familie Meier",
  dealId: "d1",
  dealName: "Umzug Meier",
  employeeId: null,
  employeeName: null,
  beleg: "K-E-2026-0001",
};

const storno: ZahlungRoh = {
  ...zahlung,
  id: "p2",
  datum: "2026-12-04",
  betrag: "-50.00",
  geldortId: "bar",
  zahler: null,
  beleg: "K-E-2026-0002",
};

const ausgabe: AusgabeRoh = {
  id: "e1",
  datum: "2026-12-03",
  betrag: "89.90",
  geldortId: "bar",
  firmaId: FIRMA,
  beschreibung: null,
  kategorie: "fuel",
  dealId: "d1",
  dealName: "Umzug Meier",
  bezahltVonEmployeeId: null,
  employeeName: null,
  beleg: "K-A-2026-0007",
};

const auslage: AusgabeRoh = {
  ...ausgabe,
  id: "e2",
  datum: "2026-12-01",
  betrag: "12.00",
  geldortId: null,
  beschreibung: "Klebeband",
  bezahltVonEmployeeId: "emp-ali",
  employeeName: "Ali",
  beleg: null,
};

const auszahlung: AuszahlungRoh = {
  id: "l1",
  datum: "2026-12-05",
  betrag: "200.00",
  geldortId: "bar",
  firmaId: FIRMA,
  employeeId: "emp-ali",
  employeeName: "Ali",
  dealId: null,
  dealName: null,
  sammelId: "s1",
  quelle: "auszahlung",
  ersetzt: null,
};

const gegenzeile: AuszahlungRoh = {
  ...auszahlung,
  id: "l2",
  datum: "2026-12-06",
  betrag: "-200.00",
  sammelId: null,
  quelle: "korrektur",
  ersetzt: { quelle: "auszahlung" },
};

const altAuszahlung: AuszahlungRoh = { ...auszahlung, id: "l3", datum: "2026-11-20", geldortId: null, betrag: "30.00", sammelId: null, quelle: null };

const umbuchung: UmbuchungRoh = {
  id: "u1",
  datum: "2026-12-03",
  betragCents: 30000,
  vonGeldortId: "bar",
  nachGeldortId: "bank",
  art: "einzahlung",
  notiz: "Wochenkasse",
  firmaId: FIRMA,
};

const ohneNotiz: UmbuchungRoh = { ...umbuchung, id: "u2", datum: "2026-12-02", art: "abgabe", notiz: null, betragCents: 1000, vonGeldortId: "person-ali", nachGeldortId: "bar" };

function alle() {
  return bewegungenAus({
    zahlungen: [zahlung, storno],
    ausgaben: [ausgabe, auslage],
    auszahlungen: [auszahlung, gegenzeile, altAuszahlung],
    umbuchungen: [umbuchung, ohneNotiz],
  });
}

describe("betragCentAus", () => {
  it("rechnet numeric-Strings mit Vorzeichen in Cent", () => {
    expect(betragCentAus("450.00")).toBe(45000);
    expect(betragCentAus("-50.00")).toBe(-5000);
    expect(betragCentAus("89.9")).toBe(8990);
    expect(betragCentAus("0.00")).toBe(0);
  });
  it("wirft bei Unsinn", () => {
    expect(() => betragCentAus("abc")).toThrow();
    expect(() => betragCentAus("1.234")).toThrow();
  });
});

describe("bewegungenAus", () => {
  it("Kundenzahlung: Einnahme in den Geldort, Text = Zahler", () => {
    expect(alle().find((b) => b.id === "p1")).toEqual({
      id: "p1",
      art: "einnahme",
      datum: "2026-12-03",
      betragCents: 45000,
      vonGeldortId: null,
      nachGeldortId: "bank",
      umkehr: false,
      firmaId: FIRMA,
      text: "Familie Meier",
      dealId: "d1",
      dealName: "Umzug Meier",
      employeeId: null,
      employeeName: null,
      beleg: "K-E-2026-0001",
      sammelId: null,
      umbuchungArt: null,
      storniert: false,
    });
  });

  it("Storno-Zahlung: −50,00 € wird 5000 Cent aus dem Geldort, Text Kundenzahlung", () => {
    const b = alle().find((x) => x.id === "p2")!;
    expect(b.art).toBe("einnahme");
    expect(b.betragCents).toBe(5000);
    expect(b.vonGeldortId).toBe("bar");
    expect(b.nachGeldortId).toBeNull();
    expect(b.text).toBe("Kundenzahlung");
  });

  it("Ausgabe: aus dem Geldort, Text = Kategorie, wenn keine Beschreibung", () => {
    const b = alle().find((x) => x.id === "e1")!;
    expect(b).toMatchObject({
      art: "ausgabe",
      betragCents: 8990,
      vonGeldortId: "bar",
      nachGeldortId: null,
      text: "Kraftstoff",
      beleg: "K-A-2026-0007",
      employeeId: null,
    });
  });

  it("Auslage ohne Geldort: bleibt in der Liste, Person gesetzt", () => {
    const b = alle().find((x) => x.id === "e2")!;
    expect(b).toMatchObject({
      art: "ausgabe",
      betragCents: 1200,
      vonGeldortId: null,
      nachGeldortId: null,
      text: "Klebeband (privat ausgelegt von Ali)",
      employeeId: "emp-ali",
      employeeName: "Ali",
    });
  });

  it("Auszahlung: aus dem Geldort, Text Auszahlung an Name, Sammel-ID bleibt", () => {
    expect(alle().find((x) => x.id === "l1")).toMatchObject({
      art: "auszahlung",
      betragCents: 20000,
      vonGeldortId: "bar",
      nachGeldortId: null,
      text: "Auszahlung an Ali",
      employeeId: "emp-ali",
      sammelId: "s1",
      beleg: null,
    });
  });

  it("negative Gegenzeile einer Auszahlung: Richtung gedreht", () => {
    expect(alle().find((x) => x.id === "l2")).toMatchObject({
      art: "auszahlung",
      betragCents: 20000,
      vonGeldortId: null,
      nachGeldortId: "bar",
    });
  });

  it("Zeile ohne Geldort: Text sagt Geldort unbekannt", () => {
    expect(alle().find((x) => x.id === "l3")).toMatchObject({
      betragCents: 3000,
      vonGeldortId: null,
      nachGeldortId: null,
      text: "Altbuchung: Auszahlung an Ali (Geldort unbekannt)",
    });
  });

  it("Umbuchung: unverändert, Text = Art plus Notiz", () => {
    const [u1, u2] = ["u1", "u2"].map((id) => alle().find((x) => x.id === id)!);
    expect(u1).toMatchObject({
      art: "umbuchung",
      betragCents: 30000,
      vonGeldortId: "bar",
      nachGeldortId: "bank",
      firmaId: FIRMA,
      text: "Einzahlung: Wochenkasse",
      dealId: null,
      employeeId: null,
    });
    expect(u2.text).toBe("Bargeldabgabe");
    expect(u2.vonGeldortId).toBe("person-ali");
  });

  it("Umbuchungsart steht an jeder Umbuchung, sonst null", () => {
    const liste = alle();
    expect(liste.find((x) => x.id === "u1")?.umbuchungArt).toBe("einzahlung");
    expect(liste.find((x) => x.id === "u2")?.umbuchungArt).toBe("abgabe");
    for (const b of liste.filter((x) => x.art !== "umbuchung")) expect(b.umbuchungArt).toBeNull();
  });

  it("Storno-Umbuchung erkennt man an der Art, nicht am Text", () => {
    const [stornoZeile, mitNotiz] = bewegungenAus({
      zahlungen: [],
      ausgaben: [],
      auszahlungen: [],
      umbuchungen: [
        { ...umbuchung, id: "u3", art: "storno", notiz: "Einzahlung: Wochenkasse" },
        // Notiz, die wie ein Storno aussieht, macht die Zeile nicht zum Storno.
        { ...umbuchung, id: "u4", art: "sonstiges", notiz: "Storno vom Montag" },
      ],
    }).sort((a, b) => a.id.localeCompare(b.id));
    expect(stornoZeile).toMatchObject({ umbuchungArt: "storno", storniert: false, text: "Storno: Einzahlung: Wochenkasse" });
    expect(mitNotiz).toMatchObject({ umbuchungArt: "sonstiges", storniert: false, text: "Sonstiges: Storno vom Montag" });
  });

  it("storniert: Umbuchung und Auszahlung mit storniertVonId, Zahlung mit Stornozeile", () => {
    const liste = bewegungenAus({
      zahlungen: [{ ...zahlung, storniert: true }, storno],
      ausgaben: [ausgabe],
      auszahlungen: [{ ...auszahlung, storniertVonId: "l2" }, gegenzeile],
      umbuchungen: [{ ...umbuchung, storniertVonId: "u9" }, ohneNotiz],
    });
    const st = (id: string) => liste.find((x) => x.id === id)?.storniert;
    expect(st("p1")).toBe(true);
    expect(st("p2")).toBe(false);
    expect(st("e1")).toBe(false);
    expect(st("l1")).toBe(true);
    expect(st("l2")).toBe(false);
    expect(st("u1")).toBe(true);
    expect(st("u2")).toBe(false);
  });

  it("umkehr: negative Quellzeile mit und ohne Geldort, Umbuchung nie", () => {
    const liste = bewegungenAus({
      zahlungen: [zahlung, storno, { ...zahlung, id: "p3", geldortId: null }, { ...storno, id: "p4", geldortId: null }],
      ausgaben: [ausgabe, { ...ausgabe, id: "e3", betrag: "-10.00" }, { ...ausgabe, id: "e4", geldortId: null, betrag: "-10.00" }],
      auszahlungen: [auszahlung, gegenzeile, altAuszahlung, { ...gegenzeile, id: "l4", geldortId: null }],
      umbuchungen: [umbuchung],
    });
    const zeile = (id: string) => {
      const b = liste.find((x) => x.id === id)!;
      return [b.umkehr, b.betragCents, b.vonGeldortId, b.nachGeldortId];
    };
    // Zahlung: normal nach, Storno von; ohne Geldort nur umkehr.
    expect(zeile("p1")).toEqual([false, 45000, null, "bank"]);
    expect(zeile("p2")).toEqual([true, 5000, "bar", null]);
    expect(zeile("p3")).toEqual([false, 45000, null, null]);
    expect(zeile("p4")).toEqual([true, 5000, null, null]);
    // Ausgabe: normal von, negativ nach.
    expect(zeile("e1")).toEqual([false, 8990, "bar", null]);
    expect(zeile("e3")).toEqual([true, 1000, null, "bar"]);
    expect(zeile("e4")).toEqual([true, 1000, null, null]);
    // Auszahlung: normal von, Gegenzeile nach.
    expect(zeile("l1")).toEqual([false, 20000, "bar", null]);
    expect(zeile("l2")).toEqual([true, 20000, null, "bar"]);
    expect(zeile("l3")).toEqual([false, 3000, null, null]);
    expect(zeile("l4")).toEqual([true, 20000, null, null]);
    expect(zeile("u1")).toEqual([false, 30000, "bar", "bank"]);
  });

  it("umkehr ändert keine Bestände: Zeilen ohne Geldort zählen weiter nicht", () => {
    const ohne = bewegungenAus({
      zahlungen: [{ ...storno, id: "p4", geldortId: null }],
      ausgaben: [{ ...ausgabe, id: "e4", geldortId: null, betrag: "-10.00" }],
      auszahlungen: [{ ...gegenzeile, id: "l4", geldortId: null }],
      umbuchungen: [],
    });
    const start = { startbestandCents: 500, startDatum: "2026-01-01" };
    expect(bestandCents({ id: "bar", ...start }, ohne)).toBe(500);
    expect(bestandCents({ id: "bank", ...start }, ohne)).toBe(500);
  });

  it("ohne Angaben ist nichts storniert", () => {
    for (const b of alle()) expect(b.storniert).toBe(false);
  });

  it("sortiert nach Datum absteigend, dann id", () => {
    expect(alle().map((b) => b.id)).toEqual(["l2", "l1", "p2", "e1", "p1", "u1", "u2", "e2", "l3"]);
  });

  it("Bewegungen taugen als Geldflüsse; Zeilen ohne Geldort zählen nicht", () => {
    const b = alle();
    const start = { startbestandCents: 0, startDatum: "2026-01-01" };
    // Bar: −50 Storno, −89,90 Ausgabe, −200 Auszahlung, +200 Gegenzeile, −300 Einzahlung, +10 Abgabe
    expect(bestandCents({ id: "bar", ...start }, b)).toBe(-5000 - 8990 - 20000 + 20000 - 30000 + 1000);
    // Bank: +450 Zahlung, +300 Einzahlung
    expect(bestandCents({ id: "bank", ...start }, b)).toBe(45000 + 30000);
  });
});

describe("Übertrag des Altsaldos ist keine Geldbewegung", () => {
  // Wie das Startskript ihn schreibt (geld-uebertrag.ts, `uebertragsZeilen`): Vorschuss-Übertrag
  // +50 (`uebertrag`) und Gegenbuchung −50 (`korrektur`, ohne ersetzt_id), beide ohne Geldort.
  const uebertrag: AuszahlungRoh = {
    ...auszahlung,
    id: "ue1",
    datum: "2026-12-10",
    betrag: "50.00",
    geldortId: null,
    sammelId: null,
    employeeName: "Cem",
    quelle: "uebertrag",
  };
  const gegenbuchung: AuszahlungRoh = { ...uebertrag, id: "ue2", betrag: "-50.00", quelle: "korrektur", ersetzt: null };
  const altzahlung: AuszahlungRoh = { ...uebertrag, id: "alt1", datum: "2026-11-15", quelle: null };

  it("auszahlungBewegtGeld: Auszahlung, Vorschuss, Altzahlung und deren Storno ja; Übertragspaar nein", () => {
    expect(auszahlungBewegtGeld({ quelle: "auszahlung", ersetzt: null })).toBe(true);
    expect(auszahlungBewegtGeld({ quelle: "vorschuss", ersetzt: null })).toBe(true);
    expect(auszahlungBewegtGeld({ quelle: null, ersetzt: null })).toBe(true);
    expect(auszahlungBewegtGeld({ quelle: "korrektur", ersetzt: { quelle: "auszahlung" } })).toBe(true);
    expect(auszahlungBewegtGeld({ quelle: "korrektur", ersetzt: { quelle: "vorschuss" } })).toBe(true);
    expect(auszahlungBewegtGeld({ quelle: "korrektur", ersetzt: { quelle: null } })).toBe(true);
    expect(auszahlungBewegtGeld({ quelle: "uebertrag", ersetzt: null })).toBe(false);
    expect(auszahlungBewegtGeld({ quelle: "korrektur", ersetzt: null })).toBe(false);
    expect(auszahlungBewegtGeld({ quelle: "korrektur", ersetzt: { quelle: "uebertrag" } })).toBe(false);
  });

  it("bewegungenAus lässt Übertrag und Gegenbuchung weg, die Altzahlung bleibt als Altbuchung", () => {
    const liste = bewegungenAus({ zahlungen: [], ausgaben: [], auszahlungen: [uebertrag, gegenbuchung, altzahlung, auszahlung, gegenzeile], umbuchungen: [] });
    expect(liste.map((b) => b.id).sort()).toEqual(["alt1", "l1", "l2"]);
    expect(liste.find((b) => b.id === "alt1")).toMatchObject({ text: "Altbuchung: Auszahlung an Cem (Geldort unbekannt)", betragCents: 5000, umkehr: false });
  });
});

describe("offeneLoehneAus", () => {
  const z = (employeeId: string, firmaId: string | null, deltaCents: number) => ({
    employeeId,
    firmaId,
    deltaCents,
  });

  it("saldiert Buchung ohne Firma gegen Verdienst bei einer Firma", () => {
    expect(offeneLoehneAus([z("ali", "K", 100000), z("ali", null, -100000)])).toBe(0);
  });

  it("ohne Null-Firma zaehlen nur positive Salden je Firma", () => {
    expect(offeneLoehneAus([z("ali", "K", 7000), z("ali", "C", -5000)])).toBe(7000);
  });

  it("mit Null-Firma zaehlt der Gesamtsaldo der Person", () => {
    expect(
      offeneLoehneAus([z("ali", "K", 7000), z("ali", "C", -5000), z("ali", null, 1000)]),
    ).toBe(3000);
  });

  it("negativer Gesamtsaldo wird auf 0 begrenzt", () => {
    expect(offeneLoehneAus([z("ali", "K", -2000), z("ali", null, 500)])).toBe(0);
  });

  it("summiert ueber mehrere Personen", () => {
    expect(
      offeneLoehneAus([
        z("ali", "K", 7000),
        z("ali", "C", -5000),
        z("mehmet", "K", 3000),
      ]),
    ).toBe(10000);
  });

  it("leere Liste ergibt 0", () => {
    expect(offeneLoehneAus([])).toBe(0);
  });
});
