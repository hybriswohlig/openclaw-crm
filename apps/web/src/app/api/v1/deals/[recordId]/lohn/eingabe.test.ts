import { describe, expect, it } from "vitest";
import { pruefeBasis, pruefeLohnAktion } from "./eingabe";

const stunden = { art: "stunden", arbeitMin: 300, fahrtMin: 60, satzArbeitCents: 2000, satzFahrtCents: 1500 };

describe("pruefeBasis", () => {
  it("Stunden: Herkunft immer manuell", () => {
    expect(pruefeBasis({ ...stunden, herkunft: "stempel" })).toEqual({ ok: true, wert: { ...stunden, herkunft: "manuell" } });
  });

  it("Grenzen der Minuten, Sätze und Pauschale", () => {
    expect(pruefeBasis({ ...stunden, arbeitMin: 0, fahrtMin: 1440 }).ok).toBe(true);
    for (const falsch of [
      { ...stunden, arbeitMin: -1 },
      { ...stunden, fahrtMin: 1441 },
      { ...stunden, arbeitMin: 10.5 },
      { ...stunden, arbeitMin: "300" },
      { ...stunden, satzArbeitCents: 99 },
      { ...stunden, satzFahrtCents: 20001 },
      { art: "pauschale", betragCents: 99 },
      { art: "pauschale", betragCents: 200001 },
      { art: "pauschale", betragCents: 150.5 },
      { art: "andere" },
      null,
    ]) {
      expect(pruefeBasis(falsch).ok).toBe(false);
    }
    expect(pruefeBasis({ art: "pauschale", betragCents: 200000 })).toEqual({ ok: true, wert: { art: "pauschale", betragCents: 200000 } });
  });
});

describe("pruefeLohnAktion", () => {
  it("die sechs Aktionen", () => {
    expect(pruefeLohnAktion({ aktion: "buchen" })).toEqual({ ok: true, wert: { aktion: "buchen" } });
    expect(pruefeLohnAktion({ aktion: "buchen", bestaetigt: true })).toEqual({ ok: true, wert: { aktion: "buchen", bestaetigt: true } });
    expect(pruefeLohnAktion({ aktion: "erneut", employeeId: "e1", bestaetigt: false })).toEqual({ ok: true, wert: { aktion: "erneut", employeeId: "e1", bestaetigt: false } });
    expect(pruefeLohnAktion({ aktion: "buchen", bestaetigt: "ja" })).toEqual({ ok: false, fehler: "„bestaetigt“ muss ja oder nein sein." });
    expect(pruefeLohnAktion({ aktion: "erneut", employeeId: "e1", bestaetigt: 1 }).ok).toBe(false);
    expect(pruefeLohnAktion({ aktion: "korrigieren", ledgerId: "l1", basis: { art: "pauschale", betragCents: 12000 } })).toEqual({
      ok: true,
      wert: { aktion: "korrigieren", ledgerId: "l1", basis: { art: "pauschale", betragCents: 12000 } },
    });
    expect(pruefeLohnAktion({ aktion: "stornieren", ledgerId: "l1" })).toEqual({ ok: true, wert: { aktion: "stornieren", ledgerId: "l1" } });
    expect(pruefeLohnAktion({ aktion: "team", employeeId: "e1", istGefahren: true, lohnartOverride: null })).toEqual({
      ok: true,
      wert: { aktion: "team", employeeId: "e1", istGefahren: true, lohnartOverride: null },
    });
    expect(pruefeLohnAktion({ aktion: "erneut", employeeId: "e1", ledgerId: "x" })).toEqual({ ok: true, wert: { aktion: "erneut", employeeId: "e1" } });
    expect(pruefeLohnAktion({ aktion: "geprueft", ledgerId: "l1" })).toEqual({ ok: true, wert: { aktion: "geprueft", ledgerId: "l1" } });
  });

  it("lehnt Unvollständiges ab", () => {
    for (const falsch of [
      null,
      [],
      { aktion: "loeschen" },
      { aktion: "korrigieren", basis: stunden },
      { aktion: "korrigieren", ledgerId: "l1" },
      { aktion: "stornieren", ledgerId: "" },
      { aktion: "team", employeeId: "e1" },
      { aktion: "team", istGefahren: true },
      { aktion: "team", employeeId: "e1", istGefahren: "ja" },
      { aktion: "team", employeeId: "e1", lohnartOverride: "tag" },
      { aktion: "team", employeeId: "e1", pauschaleOverrideCents: 50 },
      { aktion: "erneut" },
      { aktion: "erneut", employeeId: "" },
      { aktion: "erneut", employeeId: 7 },
      { aktion: "erneut", employeeId: "x".repeat(201) },
      { aktion: "geprueft" },
      { aktion: "geprueft", ledgerId: "  " },
      { aktion: "geprueft", employeeId: "e1" },
    ]) {
      expect(pruefeLohnAktion(falsch).ok).toBe(false);
    }
    expect(pruefeLohnAktion({ aktion: "team", employeeId: "e1", pauschaleOverrideCents: null }).ok).toBe(true);
  });
});
