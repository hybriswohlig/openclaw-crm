import { describe, expect, it, vi } from "vitest";

/** Abschlussreview K3: Ablehnungen von Auszahlung und Umbuchung im Import mit denselben Texten wie die Werkzeuge. */
vi.mock("@/db", () => ({ db: {} }));

const { dienstFehlerText } = await import("./geld-import");
const { AuszahlungFehler } = await import("./auszahlung");
const { UmbuchungAbgelehnt } = await import("./umbuchung");
const { AUSZAHLUNG_FEHLER_TEXT } = await import("@/app/api/v1/geld/auszahlung/eingabe");
const { UMBUCHUNG_FEHLER_TEXT } = await import("@/app/api/v1/geld/umbuchung/eingabe");

describe("dienstFehlerText", () => {
  it("jeder Code der Auszahlung hat den Text der Werkzeuge", () => {
    for (const [code, text] of Object.entries(AUSZAHLUNG_FEHLER_TEXT)) {
      expect(dienstFehlerText(new AuszahlungFehler(code as keyof typeof AUSZAHLUNG_FEHLER_TEXT)), code).toBe(text);
    }
  });
  it("jeder Code der Umbuchung hat den Text der Werkzeuge", () => {
    for (const [code, text] of Object.entries(UMBUCHUNG_FEHLER_TEXT)) {
      expect(dienstFehlerText(new UmbuchungAbgelehnt(code as keyof typeof UMBUCHUNG_FEHLER_TEXT)), code).toBe(text);
    }
  });
  it("Unbekanntes bleibt null (unerwartet, kein Regelfehler)", () => {
    expect(dienstFehlerText(new Error("x"))).toBeNull();
  });
});
