import { describe, expect, it } from "vitest";
import { importZusammenfassung, textAusBytes } from "./import-logik";

describe("textAusBytes", () => {
  it("UTF-8 mit Umlauten bleibt, Windows-1252 wird erkannt", () => {
    expect(textAusBytes(new TextEncoder().encode("Kottke-Umzüge;Bürotag"))).toBe("Kottke-Umzüge;Bürotag");
    // „ü“ in Windows-1252 ist ein Byte 0xFC, kein gültiges UTF-8.
    expect(textAusBytes(new Uint8Array([0x4b, 0xfc, 0x63, 0x68, 0x65]))).toBe("Küche");
  });
});

describe("importZusammenfassung", () => {
  it("nennt nur, was es gibt", () => {
    expect(importZusammenfassung({ zeilen: [], neu: 3, uebersprungen: 0 })).toBe("3 neu");
    expect(
      importZusammenfassung({ zeilen: [{ fehler: ["x"], schonImportiert: false }, { fehler: [], schonImportiert: true }], neu: 0, uebersprungen: 1 }),
    ).toBe("0 neu, 1 schon importiert, 1 mit Fehler");
  });
});
