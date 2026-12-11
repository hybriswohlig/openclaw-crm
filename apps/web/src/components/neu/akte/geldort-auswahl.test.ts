import { describe, expect, it } from "vitest";
import { geldorteFuerZahlung, geldortVorauswahl, type GeldortZeile } from "./geldort-auswahl";

const ort = (id: string, art: GeldortZeile["art"], firma = "K", aktiv = true): GeldortZeile => ({ id, art, name: id, operatingCompanyId: firma, aktiv });
const alle = [ort("bank1", "bank"), ort("bar1", "bar"), ort("bar2", "bar"), ort("pp", "paypal"), ort("ali", "person"), ort("alt", "bar", "K", false), ort("bankC", "bank", "C")];

describe("geldorteFuerZahlung", () => {
  it("nur aktive Geldorte der Firma, ohne Personen", () => {
    expect(geldorteFuerZahlung(alle, "K").map((o) => o.id)).toEqual(["bank1", "bar1", "bar2", "pp"]);
  });
  it("ohne Firma keine Auswahl", () => {
    expect(geldorteFuerZahlung(alle, null)).toEqual([]);
    expect(geldorteFuerZahlung(alle, undefined)).toEqual([]);
  });
});

describe("geldortVorauswahl", () => {
  const k = geldorteFuerZahlung(alle, "K");
  it("bar → erste Barkasse, Überweisung → erstes Bankkonto, PayPal → PayPal", () => {
    expect(geldortVorauswahl(k, "cash")).toBe("bar1");
    expect(geldortVorauswahl(k, "bank_transfer")).toBe("bank1");
    expect(geldortVorauswahl(k, "paypal")).toBe("pp");
  });
  it("Karte oder kein passender Ort → leer", () => {
    expect(geldortVorauswahl(k, "card")).toBe("");
    expect(geldortVorauswahl([ort("bar1", "bar")], "bank_transfer")).toBe("");
  });
});
