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
  it("nennt Zeilen, die es so schon gibt (Abschlussreview K1)", () => {
    expect(
      importZusammenfassung({ zeilen: [{ fehler: [], schonImportiert: false, warnungen: ["x"] }, { fehler: [], schonImportiert: false }], neu: 2, uebersprungen: 0 }),
    ).toBe("2 neu, 1 vielleicht schon gebucht");
  });
});

describe("importHinweis (K3)", () => {
  it("sagt, wenn alles schon gebucht ist", async () => {
    const { importHinweis } = await import("./import-logik");
    expect(importHinweis({ zeilen: [{ fehler: [], schonImportiert: true }], neu: 0, uebersprungen: 1, dateiFehler: [] })).toBe(
      "Alles in dieser Datei ist schon gebucht. Es gibt nichts Neues.",
    );
    expect(importHinweis({ zeilen: [{ fehler: ["x"], schonImportiert: false }], neu: 0, uebersprungen: 0, dateiFehler: [] })).toBe(
      "Bitte die Zeilen mit Fehler in der Datei korrigieren, speichern und hier neu wählen. Gebucht wird nur, wenn alle Zeilen stimmen.",
    );
    expect(importHinweis({ zeilen: [{ fehler: [], schonImportiert: false }], neu: 1, uebersprungen: 0, dateiFehler: [] })).toBeNull();
  });
});
