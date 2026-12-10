import { describe, expect, it } from "vitest";
import { pruefeZuordnung, verteile } from "./zuordnung";

const f = [
  { id: "b", datum: "2026-12-02", offenCents: 15000 },
  { id: "a", datum: "2026-12-01", offenCents: 20000 },
  { id: "c", datum: "2026-12-02", offenCents: 5000 },
];

describe("verteile", () => {
  it("älteste zuerst, bei gleichem Datum in Eingabereihenfolge", () => {
    expect(verteile(30000, f)).toEqual({ zuordnungen: [{ forderungId: "a", betragCents: 20000 }, { forderungId: "b", betragCents: 10000 }], vorschussCents: 0 });
  });
  it("gleiches Datum: Eingabereihenfolge bleibt, nicht die id", () => {
    const gleich = [
      { id: "c", datum: "2026-12-02", offenCents: 5000 },
      { id: "b", datum: "2026-12-02", offenCents: 15000 },
    ];
    expect(verteile(6000, gleich).zuordnungen).toEqual([
      { forderungId: "c", betragCents: 5000 },
      { forderungId: "b", betragCents: 1000 },
    ]);
  });
  it("Überschuss wird Vorschuss", () => {
    expect(verteile(50000, f).vorschussCents).toBe(10000);
  });
  it("nichts offen: alles Vorschuss", () => {
    expect(verteile(7000, [])).toEqual({ zuordnungen: [], vorschussCents: 7000 });
  });
  it("überspringt Forderungen ohne offenen Betrag", () => {
    expect(verteile(100, [{ id: "x", datum: "2026-01-01", offenCents: 0 }, ...f]).zuordnungen).toEqual([{ forderungId: "a", betragCents: 100 }]);
  });
});

describe("pruefeZuordnung", () => {
  it("gültig", () => expect(pruefeZuordnung(30000, [{ forderungId: "a", betragCents: 20000 }], f)).toBeNull());
  it("Summe über Auszahlung", () => expect(pruefeZuordnung(100, [{ forderungId: "a", betragCents: 200 }], f)).toBe("SUMME_UEBER_BETRAG"));
  it("über offenem Betrag", () => expect(pruefeZuordnung(99999, [{ forderungId: "c", betragCents: 5001 }], f)).toBe("UEBER_OFFEN"));
  it("unbekannte Forderung", () => expect(pruefeZuordnung(100, [{ forderungId: "z", betragCents: 1 }], f)).toBe("FORDERUNG_UNBEKANNT"));
  it("doppelt oder nicht positiv", () => {
    expect(pruefeZuordnung(100, [{ forderungId: "a", betragCents: 1 }, { forderungId: "a", betragCents: 1 }], f)).toBe("DOPPELT");
    expect(pruefeZuordnung(100, [{ forderungId: "a", betragCents: 0 }], f)).toBe("BETRAG_UNGUELTIG");
  });
});
