import { describe, expect, it } from "vitest";
import { restzahlungLesen, restzahlungPruefen } from "./restzahlung";

describe("restzahlungPruefen", () => {
  it("null und undefined sind Standard", () => {
    expect(restzahlungPruefen(null)).toBeNull();
    expect(restzahlungPruefen(undefined)).toBeNull();
  });
  it("bar und echtzeit ohne Zusatzfelder", () => {
    expect(restzahlungPruefen({ art: "bar", barEur: 50, zielTage: 3 })).toEqual({ art: "bar" });
    expect(restzahlungPruefen({ art: "echtzeit" })).toEqual({ art: "echtzeit" });
  });
  it("bar_echtzeit braucht einen positiven Baranteil, auf Cent gerundet", () => {
    expect(restzahlungPruefen({ art: "bar_echtzeit", barEur: "250.555" })).toEqual({ art: "bar_echtzeit", barEur: 250.56 });
    expect(() => restzahlungPruefen({ art: "bar_echtzeit", barEur: 0 })).toThrow(/Baranteil/);
  });
  it("rechnung: Standard 14 Tage, 1 bis 60 erlaubt", () => {
    expect(restzahlungPruefen({ art: "rechnung" })).toEqual({ art: "rechnung", zielTage: 14 });
    expect(restzahlungPruefen({ art: "rechnung", zielTage: 30 })).toEqual({ art: "rechnung", zielTage: 30 });
    expect(() => restzahlungPruefen({ art: "rechnung", zielTage: 0 })).toThrow(/Zahlungsziel/);
    expect(() => restzahlungPruefen({ art: "rechnung", zielTage: 7.5 })).toThrow(/Zahlungsziel/);
  });
  it("unbekannte Art wirft, Lesen fällt auf Standard zurück", () => {
    expect(() => restzahlungPruefen({ art: "scheck" })).toThrow();
    expect(restzahlungLesen({ art: "scheck" })).toBeNull();
    expect(restzahlungLesen({ art: "echtzeit" })).toEqual({ art: "echtzeit" });
  });
});
