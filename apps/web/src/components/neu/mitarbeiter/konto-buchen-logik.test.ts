import { describe, expect, it } from "vitest";
import { KONTO_ART_TEXT, stundenZuMinuten } from "./konto-buchen-logik";

describe("stundenZuMinuten", () => {
  it("Komma, Punkt, Doppelpunkt und ganze Stunden", () => {
    expect(stundenZuMinuten("7,5")).toBe(450);
    expect(stundenZuMinuten("7.25")).toBe(435);
    expect(stundenZuMinuten("7:30")).toBe(450);
    expect(stundenZuMinuten(" 8 ")).toBe(480);
  });
  it("ungültig, 0 oder über 24 Stunden: null", () => {
    for (const x of ["", "abc", "0", "0:00", "25", "24:30", "7:75", "-3", "1,234"]) expect(stundenZuMinuten(x)).toBeNull();
    expect(stundenZuMinuten("24")).toBe(1440);
  });
});

describe("Texte", () => {
  it("deutsch, ohne Gedankenstrich", () => {
    for (const t of Object.values(KONTO_ART_TEXT)) for (const x of Object.values(t)) expect(x).not.toMatch(/[—–]/);
  });
});

describe("kontoStornoText", () => {
  it("nennt Art, Betrag und Datum mit Jahr, ohne Gedankenstrich", async () => {
    const { kontoStornoText } = await import("./konto-buchen-logik");
    const t = kontoStornoText({ text: "Sachbezug", betragCents: -3000, datum: "2026-12-11" }, (c) => `${c / 100} €`);
    expect(t).toBe("Sachbezug über 30 € vom 11.12.2026 wird mit einer Gegenbuchung zurückgenommen. Beide Zeilen bleiben im Konto sichtbar, Zuordnungen zu Auszahlungen werden neu verteilt.");
    expect(t).not.toMatch(/[—–]/);
  });

  it("Auslage mit Beleg: sagt, dass die Ausgabe am Auftrag mit zurückgenommen wird (Lohn P2)", async () => {
    const { kontoStornoText } = await import("./konto-buchen-logik");
    const t = kontoStornoText({ text: "Auslage", betragCents: 2350, datum: "2026-12-10", mitAusgabe: true }, (c) => `${c / 100} €`);
    expect(t).toContain("Die Ausgabe am Auftrag wird mit zurückgenommen.");
    expect(kontoStornoText({ text: "Auslage", betragCents: 2350, datum: "2026-12-10" }, (c) => `${c / 100} €`)).not.toContain("Ausgabe am Auftrag");
  });
});

describe("lohnVorschau (K8)", () => {
  it("Stunden mal Satz, ohne Satz ein Hinweis, ungültige Stunden nichts", async () => {
    const { lohnVorschau } = await import("./konto-buchen-logik");
    const euro = (c: number) => `${(c / 100).toFixed(2).replace(".", ",")} €`;
    expect(lohnVorschau("7,5", 2000, euro)).toBe("7,5 h × 20,00 € = 150,00 €");
    expect(lohnVorschau("7:30", 1850, euro)).toBe("7,5 h × 18,50 € = 138,75 €");
    expect(lohnVorschau("", 2000, euro)).toBeNull();
    expect(lohnVorschau("abc", 2000, euro)).toBeNull();
    expect(lohnVorschau("8", 0, euro)).toBe("Für diese Person ist kein Stundensatz hinterlegt. Bitte einen festen Betrag buchen.");
  });
});
