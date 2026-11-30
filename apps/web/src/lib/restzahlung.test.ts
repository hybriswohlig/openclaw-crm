import { describe, expect, it } from "vitest";
import { restzahlungLesen, restzahlungPruefen, restzahlungSatz } from "./restzahlung";
import { portalRestbetragSatz } from "./kottke-restbetrag";

describe("restzahlungPruefen", () => {
  it("null und undefined sind Standard", () => {
    expect(restzahlungPruefen(null)).toBeNull();
    expect(restzahlungPruefen(undefined)).toBeNull();
  });
  it("bar und echtzeit ohne Zusatzfelder", () => {
    expect(restzahlungPruefen({ art: "bar", barEur: 50 })).toEqual({ art: "bar" });
    expect(restzahlungPruefen({ art: "echtzeit" })).toEqual({ art: "echtzeit" });
  });
  it("bar_echtzeit braucht einen positiven Baranteil, auf Cent gerundet", () => {
    expect(restzahlungPruefen({ art: "bar_echtzeit", barEur: "250.555" })).toEqual({ art: "bar_echtzeit", barEur: 250.56 });
    expect(() => restzahlungPruefen({ art: "bar_echtzeit", barEur: 0 })).toThrow(/Baranteil/);
  });
  it("kein Zahlungsziel: rechnung und unbekannte Arten werfen, Lesen fällt auf Standard zurück", () => {
    expect(() => restzahlungPruefen({ art: "rechnung", zielTage: 14 })).toThrow();
    expect(() => restzahlungPruefen("bar")).toThrow();
    expect(restzahlungLesen({ art: "scheck" })).toBeNull();
    expect(restzahlungLesen({ art: "echtzeit" })).toEqual({ art: "echtzeit" });
  });
});

describe("Kundensatz zur Restzahlung", () => {
  it("Standard: null, Portal nennt bei Kottke die Echtzeitüberweisung, sonst wie bisher", () => {
    expect(restzahlungSatz(null, true)).toBeNull();
    expect(portalRestbetragSatz("kottke", "move")).toBe("Der Restbetrag ist am Umzugstag bei Ablieferung fällig, auf Verlangen vor dem Entladen der letzten Teile (bar oder Echtzeitüberweisung).");
    expect(portalRestbetragSatz("ceylan", "move")).toBe("Der Restbetrag ist am Umzugstag direkt nach dem Umzug fällig (bar oder Überweisung).");
  });
  it("vereinbarte Restzahlung ersetzt den Satz, Einsatztag bei Küche", () => {
    expect(portalRestbetragSatz("kottke", "move", { art: "bar" })).toBe("Der Restbetrag ist am Umzugstag bei Ablieferung, auf Verlangen vor dem Entladen der letzten Teile, in bar an das Team vor Ort zu zahlen.");
    expect(portalRestbetragSatz("kottke", "kitchen_installation", { art: "echtzeit" })).toContain("am Einsatztag direkt nach dem Einsatz per Echtzeitüberweisung");
    expect(portalRestbetragSatz("kottke", "move", { art: "bar_echtzeit", barEur: 300 })).toMatch(/300,00\s€ in bar an das Team vor Ort und der übrige Betrag per Echtzeitüberweisung/);
  });
});
