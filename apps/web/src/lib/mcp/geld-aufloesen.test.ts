import { describe, expect, it } from "vitest";
import { eindeutig, firmaAusListe, geldortAufloesen, nameNorm, personAusListe } from "./geld-aufloesen";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

const orte = [
  { id: "o1", name: "Barkasse Kottke", firma: "Kottke" },
  { id: "o2", name: "Barkasse Ceylan", firma: "Ceylan" },
  { id: "o3", name: "Bankkonto FINOM", firma: "Kottke" },
];
const personen = [
  { id: "p1", name: "Mehmet Yılmaz" },
  { id: "p2", name: "Mehmet Kaya" },
  { id: "p3", name: "Yusuf Demir" },
  { id: "p4", name: "Imad" },
];

function fehler(fn: () => unknown): Record<string, unknown> {
  try {
    fn();
  } catch (err) {
    if (err instanceof ToolAntwortFehler) return err.antwort;
    throw err;
  }
  throw new Error("kein Fehler");
}

describe("nameNorm", () => {
  it("ignoriert Groß- und Kleinschreibung, Akzente, ß und doppelte Leerzeichen", () => {
    expect(nameNorm("  Yılmaz   STRAßE ")).toBe("yilmaz strasse");
    expect(nameNorm("Müller")).toBe(nameNorm("muller"));
  });
});

describe("eindeutig", () => {
  const ort = (q: string) => eindeutig(orte, q, "Geldort", (o) => ({ firma: o.firma }));
  const person = (q: string) => eindeutig(personen, q, "Person");

  it("nimmt eine ID direkt", () => {
    expect(ort("o3").id).toBe("o3");
  });

  it("nimmt den genauen Namen, auch klein geschrieben", () => {
    expect(ort("barkasse kottke").id).toBe("o1");
    expect(person("imad").id).toBe("p4");
  });

  it("nimmt einen eindeutigen Wortanfang", () => {
    expect(person("Yusuf").id).toBe("p3");
    expect(person("mehmet yil").id).toBe("p1");
    expect(ort("finom").id).toBe("o3");
  });

  it("mehrdeutig: Fehler mit Trefferliste, nie raten", () => {
    const f = fehler(() => person("Mehmet"));
    expect(f.code).toBe("MEHRDEUTIG");
    expect(f.message).toBe("„Mehmet“ passt zu mehreren Einträgen (Person). Nimm die ID aus der Liste.");
    expect(f.treffer).toEqual([
      { id: "p2", name: "Mehmet Kaya" },
      { id: "p1", name: "Mehmet Yılmaz" },
    ]);
    const g = fehler(() => ort("Barkasse"));
    expect(g.treffer).toEqual([
      { id: "o2", name: "Barkasse Ceylan", firma: "Ceylan" },
      { id: "o1", name: "Barkasse Kottke", firma: "Kottke" },
    ]);
  });

  it("unbekannt: Fehler mit allen Einträgen zur Auswahl", () => {
    const f = fehler(() => ort("Tresor"));
    expect(f.code).toBe("UNBEKANNT");
    expect(f.message).toBe("„Tresor“ gibt es nicht (Geldort). Wähl aus der Liste.");
    expect((f.treffer as unknown[]).length).toBe(3);
    expect(fehler(() => person("  ")).code).toBe("FEHLT");
  });
});

describe("eindeutig: genauer Treffer gewinnt nicht still", () => {
  it("„Mehmet“ ist mehrdeutig, wenn es auch „Mehmet Kaya“ gibt", () => {
    const liste = [
      { id: "a", name: "Mehmet" },
      { id: "b", name: "Mehmet Kaya" },
    ];
    const f = fehler(() => eindeutig(liste, "Mehmet", "Person"));
    expect(f.code).toBe("MEHRDEUTIG");
    expect(eindeutig(liste, "a", "Person").id).toBe("a");
    expect(eindeutig(liste, "Mehmet K", "Person").id).toBe("b");
  });
});

describe("personAusListe: nur aktive per Name", () => {
  const personen = [
    { id: "p1", name: "Mehmet", aktiv: false },
    { id: "p2", name: "Mehmet Kaya", aktiv: true },
    { id: "p3", name: "Ali", aktiv: false },
  ];
  it("ein ausgeschiedener Namensvetter stört nicht, die aktive Person wird genommen", () => {
    expect(personAusListe(personen, "Mehmet").id).toBe("p2");
  });
  it("Inaktive nur per ID oder mit auchInaktive", () => {
    const f = fehler(() => personAusListe(personen, "Ali"));
    expect(f.code).toBe("UNBEKANNT");
    expect(String(f.message)).toContain("auchInaktive");
    expect(personAusListe(personen, "p3").id).toBe("p3");
    expect(personAusListe(personen, "Ali", { auchInaktive: true }).id).toBe("p3");
    expect(fehler(() => personAusListe(personen, "Mehmet", { auchInaktive: true })).code).toBe("MEHRDEUTIG");
  });
});

describe("Geldorte und Firmen: der genaue Name gewinnt (Abschlussreview K2)", () => {
  const orte = [
    { id: "o1", name: "Barkasse Kottke", operatingCompanyId: "fK", firmaName: "Kottke", art: "bar", aktiv: true },
    { id: "o2", name: "Barkasse Kottke Lager", operatingCompanyId: "fK", firmaName: "Kottke", art: "bar", aktiv: true },
  ] as unknown as Parameters<typeof geldortAufloesen>[2];

  it("„Barkasse Kottke“ neben „Barkasse Kottke Lager“: genau gleich gewinnt, ein Wortanfang bleibt mehrdeutig", async () => {
    expect((await geldortAufloesen("w1", "barkasse kottke", orte)).id).toBe("o1");
    expect((await geldortAufloesen("w1", "Barkasse Kottke Lager", orte)).id).toBe("o2");
    expect((await fehlerAsync(geldortAufloesen("w1", "Barkasse Kot", orte))).code).toBe("MEHRDEUTIG");
  });

  it("Firma „Kottke“ neben „Kottke Logistik“: genau gleich gewinnt", () => {
    const firmen = [
      { id: "f1", name: "Kottke" },
      { id: "f2", name: "Kottke Logistik" },
    ];
    expect(firmaAusListe(firmen, "kottke").id).toBe("f1");
    expect(fehler(() => firmaAusListe(firmen, "Kot")).code).toBe("MEHRDEUTIG");
  });

  it("zwei genau gleiche Namen bleiben mehrdeutig; Personen bleiben streng", () => {
    const doppelt = [
      { id: "f1", name: "Kottke" },
      { id: "f2", name: "kottke" },
    ];
    expect(fehler(() => firmaAusListe(doppelt, "Kottke")).code).toBe("MEHRDEUTIG");
    const leute = [
      { id: "a", name: "Mehmet", aktiv: true },
      { id: "b", name: "Mehmet Kaya", aktiv: true },
    ];
    expect(fehler(() => personAusListe(leute, "Mehmet")).code).toBe("MEHRDEUTIG");
  });
});

async function fehlerAsync(p: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ToolAntwortFehler) return err.antwort;
    throw err;
  }
  throw new Error("kein Fehler");
}
