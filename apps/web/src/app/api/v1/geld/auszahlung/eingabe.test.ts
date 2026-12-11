import { describe, expect, it } from "vitest";
import { pruefeAuszahlung, pruefeVorschlag } from "./eingabe";

const kopf = { firmaId: "f1", datum: "2026-12-05", geldortId: "g1" };

describe("pruefeAuszahlung", () => {
  it("stornieren: nur die Buchung, gruppe optional ja/nein, ohne Firma und Datum", () => {
    expect(pruefeAuszahlung({ art: "stornieren", ledgerId: "l1" })).toEqual({ ok: true, wert: { art: "stornieren", ledgerId: "l1" } });
    expect(pruefeAuszahlung({ art: "stornieren", ledgerId: "l1", gruppe: true })).toEqual({ ok: true, wert: { art: "stornieren", ledgerId: "l1", gruppe: true } });
    expect(pruefeAuszahlung({ art: "stornieren", ledgerId: "l1", gruppe: false, betragCents: 5 })).toEqual({
      ok: true,
      wert: { art: "stornieren", ledgerId: "l1", gruppe: false },
    });
    expect(pruefeAuszahlung({ art: "stornieren" })).toEqual({ ok: false, fehler: "Welche Auszahlung? Die Buchung fehlt." });
    expect(pruefeAuszahlung({ art: "stornieren", ledgerId: "  " }).ok).toBe(false);
    expect(pruefeAuszahlung({ art: "stornieren", ledgerId: "x".repeat(201) }).ok).toBe(false);
    expect(pruefeAuszahlung({ art: "stornieren", ledgerId: "l1", gruppe: "ja" })).toEqual({ ok: false, fehler: "„gruppe“ muss ja oder nein sein." });
  });

  it("unbekannte Art", () => {
    expect(pruefeAuszahlung({ art: "zurueck", ...kopf })).toEqual({ ok: false, fehler: "Die Art muss „einzeln“, „sammel“ oder „stornieren“ sein." });
  });

  it("einzeln ohne Zuordnung: automatisch verteilen", () => {
    expect(pruefeAuszahlung({ art: "einzeln", employeeId: "e1", betragCents: 40000, ...kopf, notiz: "  Woche 49 " })).toEqual({
      ok: true,
      wert: { art: "einzeln", employeeId: "e1", betragCents: 40000, ...kopf, notiz: "Woche 49" },
    });
  });

  it("einzeln mit Zuordnung, leeres Array bleibt erhalten", () => {
    const r = pruefeAuszahlung({ art: "einzeln", employeeId: "e1", betragCents: 100, ...kopf, zuordnungen: [{ forderungId: "x", betragCents: 50, extra: 1 }] });
    expect(r).toMatchObject({ ok: true, wert: { zuordnungen: [{ forderungId: "x", betragCents: 50 }] } });
    expect(pruefeAuszahlung({ art: "einzeln", employeeId: "e1", betragCents: 100, ...kopf, zuordnungen: [] })).toMatchObject({ ok: true, wert: { zuordnungen: [] } });
  });

  it("lehnt ungültige Beträge, Daten und Felder ab", () => {
    const e = { art: "einzeln", employeeId: "e1", betragCents: 100, ...kopf };
    for (const betragCents of [0, -1, 1.5, "100", 2_000_000_000]) {
      expect(pruefeAuszahlung({ ...e, betragCents })).toEqual({ ok: false, fehler: "Der Betrag muss eine ganze Zahl in Cent über 0 sein." });
    }
    expect(pruefeAuszahlung({ ...e, datum: "2026-02-30" }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, firmaId: "" }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, geldortId: 5 }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, employeeId: undefined }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, notiz: "x".repeat(501) }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, zuordnungen: [{ forderungId: "x", betragCents: 0 }] }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, zuordnungen: "x" }).ok).toBe(false);
    expect(pruefeAuszahlung({ ...e, art: "anders" }).ok).toBe(false);
    expect(pruefeAuszahlung(null).ok).toBe(false);
  });

  it("sammel: Teile nicht leer, positiv, Personen eindeutig", () => {
    const s = { art: "sammel", empfaengerEmployeeId: "e1", ...kopf };
    expect(pruefeAuszahlung({ ...s, teile: [{ employeeId: "e1", betragCents: 20000 }, { employeeId: "e2", betragCents: 15000 }] })).toEqual({
      ok: true,
      wert: { art: "sammel", empfaengerEmployeeId: "e1", ...kopf, notiz: null, teile: [{ employeeId: "e1", betragCents: 20000 }, { employeeId: "e2", betragCents: 15000 }] },
    });
    const fehler = { ok: false, fehler: "Die Aufteilung ist unvollständig." };
    expect(pruefeAuszahlung({ ...s, teile: [] })).toEqual(fehler);
    expect(pruefeAuszahlung({ ...s })).toEqual(fehler);
    expect(pruefeAuszahlung({ ...s, teile: [{ employeeId: "e2", betragCents: 0 }] })).toEqual(fehler);
    expect(pruefeAuszahlung({ ...s, teile: [{ employeeId: "e2", betragCents: 1 }, { employeeId: "e2", betragCents: 1 }] })).toEqual(fehler);
    expect(pruefeAuszahlung({ ...s, empfaengerEmployeeId: "", teile: [{ employeeId: "e2", betragCents: 1 }] }).ok).toBe(false);
  });
});

describe("pruefeVorschlag", () => {
  it("Person und Firma Pflicht, Betrag optional in ganzen Cent", () => {
    expect(pruefeVorschlag(new URLSearchParams("person=e1&firma=f1&betrag=40000"))).toEqual({ ok: true, wert: { employeeId: "e1", firmaId: "f1", betragCents: 40000 } });
    expect(pruefeVorschlag(new URLSearchParams("person=e1&firma=f1"))).toEqual({ ok: true, wert: { employeeId: "e1", firmaId: "f1", betragCents: null } });
    for (const q of ["firma=f1", "person=e1", "person=e1&firma=f1&betrag=0", "person=e1&firma=f1&betrag=1.5", "person=e1&firma=f1&betrag=-5", "person=e1&firma=f1&betrag=abc"]) {
      expect(pruefeVorschlag(new URLSearchParams(q)).ok).toBe(false);
    }
  });
});
