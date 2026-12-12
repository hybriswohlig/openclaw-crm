import { describe, expect, it } from "vitest";
import { abrechnungAus, monatUm, zeitraumGueltig } from "./abrechnung";
import type { KontoZeile } from "./mitarbeiter-konto";

const z = (x: Partial<KontoZeile>): KontoZeile => ({
  id: Math.random().toString(36).slice(2),
  datum: "2026-12-05",
  quelle: "lohn",
  kind: "earning",
  betragCents: 15000,
  text: "Lohn",
  hinweis: null,
  dealId: null,
  dealName: null,
  firmaId: "k",
  firmaName: "Kottke-Umzüge",
  zahlweg: null,
  geldortName: null,
  ueberName: null,
  offenCents: null,
  storniert: false,
  gegenzeile: false,
  ...x,
});

describe("abrechnungAus", () => {
  const zeilen = [
    z({ datum: "2026-11-20", betragCents: 10000 }),
    z({ datum: "2026-11-25", kind: "payment", quelle: "auszahlung", betragCents: -4000 }),
    z({ datum: "2026-12-03", betragCents: 15000 }),
    z({ datum: "2026-12-04", betragCents: 8000, storniert: true }),
    z({ datum: "2026-12-04", betragCents: -8000, quelle: "korrektur", gegenzeile: true }),
    z({ datum: "2026-12-06", kind: "reimbursement", quelle: "auslage", betragCents: 2500 }),
    z({ datum: "2026-12-10", kind: "payment", quelle: "auszahlung", betragCents: -20000 }),
    z({ datum: "2026-12-11", kind: "in_kind", quelle: "sachbezug", betragCents: -3000 }),
    z({ datum: "2027-01-02", betragCents: 99900 }),
    z({ datum: "2026-12-07", firmaId: "c", firmaName: "Ceylan Operations", betragCents: 5000 }),
    z({ datum: "2026-10-01", firmaId: "alt", firmaName: "Alt GmbH", betragCents: 0 }),
  ];

  it("Anfang, Zeilen im Zeitraum, Summen je Art und Ende je Firma", () => {
    const a = abrechnungAus(zeilen, "2026-12-01", "2026-12-31");
    expect(a.firmen.map((f) => f.firmaName)).toEqual(["Ceylan Operations", "Kottke-Umzüge"]);
    const k = a.firmen[1];
    expect(k.anfangCents).toBe(6000);
    expect(k.zeilen.map((x) => x.datum)).toEqual(["2026-12-03", "2026-12-04", "2026-12-04", "2026-12-06", "2026-12-10", "2026-12-11"]);
    expect(k.summen).toEqual({ lohnCents: 15000, erstattungCents: 2500, auszahlungCents: -20000, sachbezugCents: -3000 });
    expect(k.endeCents).toBe(6000 + 15000 + 2500 - 20000 - 3000);
    expect(a.anfangCents).toBe(6000);
    expect(a.endeCents).toBe(k.endeCents + 5000);
  });

  it("Ende des Zeitraums gleich Saldo aller Zeilen bis dahin (Gegenprobe)", () => {
    const a = abrechnungAus(zeilen, "2026-12-01", "2026-12-31");
    const bisEnde = zeilen.filter((x) => x.datum <= "2026-12-31").reduce((s, x) => s + x.betragCents, 0);
    expect(a.endeCents).toBe(bisEnde);
  });
});

describe("Zeitraum", () => {
  it("monatUm und zeitraumGueltig", () => {
    expect(monatUm("2026-02-14")).toEqual({ von: "2026-02-01", bis: "2026-02-28" });
    expect(monatUm("2026-12-12")).toEqual({ von: "2026-12-01", bis: "2026-12-31" });
    expect(zeitraumGueltig("2026-12-01", "2026-12-31")).toBe(true);
    expect(zeitraumGueltig("2026-12-31", "2026-12-01")).toBe(false);
    expect(zeitraumGueltig("", "2026-12-01")).toBe(false);
  });
});
