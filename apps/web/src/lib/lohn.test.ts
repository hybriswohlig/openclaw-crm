import { describe, expect, it } from "vitest";
import { basisImRahmen, lohnRechnen } from "./lohn";

const basis = { lohnart: "stunden" as const, pauschaleCents: null, satzArbeitCents: 2000, satzFahrtCents: 1500, planFahrtMin: 60, planArbeitMin: 300, stempelMin: null };

describe("lohnRechnen", () => {
  it("Stempel: Fahrt aus dem Plan, Rest Arbeit", () => {
    const r = lohnRechnen({ ...basis, stempelMin: 390 });
    expect(r).toEqual({ ok: true, betragCents: 12500, pruefen: null,
      basis: { art: "stunden", arbeitMin: 330, fahrtMin: 60, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft: "stempel" } });
  });
  it("Stempel kürzer als geplante Fahrt: alles Fahrt", () => {
    const r = lohnRechnen({ ...basis, stempelMin: 30 });
    expect(r.ok && r.basis).toMatchObject({ arbeitMin: 0, fahrtMin: 30 });
    expect(r.ok && r.pruefen).toBe("ABWEICHUNG");
  });
  it("mehr als 25 % Abweichung markiert, bucht aber", () => {
    const r = lohnRechnen({ ...basis, stempelMin: 500 });
    expect(r.ok && r.pruefen).toBe("ABWEICHUNG");
  });
  it("genau 25 % Abweichung markiert nicht", () => {
    const r = lohnRechnen({ ...basis, stempelMin: 450 });
    expect(r.ok && r.pruefen).toBeNull();
  });
  it("ohne Stempel: Plan", () => {
    const r = lohnRechnen(basis);
    expect(r).toMatchObject({ ok: true, betragCents: 11500, basis: { herkunft: "plan", arbeitMin: 300, fahrtMin: 60 } });
  });
  it("ohne Stempel und Plan: keine Buchung", () => {
    expect(lohnRechnen({ ...basis, planFahrtMin: null, planArbeitMin: null })).toEqual({ ok: false, grund: "KEINE_ZEITEN" });
  });
  it("Stempel ohne Plan: alles Arbeit, keine Markierung", () => {
    const r = lohnRechnen({ ...basis, planFahrtMin: null, planArbeitMin: null, stempelMin: 120 });
    expect(r).toMatchObject({ ok: true, betragCents: 4000, pruefen: null });
  });
  it("Pauschale", () => {
    const r = lohnRechnen({ ...basis, lohnart: "pauschale", pauschaleCents: 12000 });
    expect(r).toEqual({ ok: true, betragCents: 12000, pruefen: null, basis: { art: "pauschale", betragCents: 12000 } });
  });
  it("Pauschale ohne Betrag oder Stunden ohne Satz: kein Satz", () => {
    expect(lohnRechnen({ ...basis, lohnart: "pauschale", pauschaleCents: null })).toEqual({ ok: false, grund: "KEIN_SATZ" });
    expect(lohnRechnen({ ...basis, satzArbeitCents: 0, stempelMin: 60 })).toEqual({ ok: false, grund: "KEIN_SATZ" });
  });
  it("rundet je Teil auf ganze Cent", () => {
    const r = lohnRechnen({ ...basis, satzArbeitCents: 1999, planFahrtMin: 0, planArbeitMin: 0, stempelMin: 7 });
    expect(r.ok && r.betragCents).toBe(233);
  });
});

describe("basisImRahmen (Grenzen wie die Route, für Route und Claude-Werkzeuge)", () => {
  it("Pauschale 1 bis 2000 Euro, Minuten 0 bis 1440, Sätze 1 bis 200 Euro", () => {
    expect(basisImRahmen({ art: "pauschale", betragCents: 100 })).toBe(true);
    expect(basisImRahmen({ art: "pauschale", betragCents: 200_000 })).toBe(true);
    expect(basisImRahmen({ art: "pauschale", betragCents: 200_001 })).toBe(false);
    expect(basisImRahmen({ art: "pauschale", betragCents: 99 })).toBe(false);
    const s = { art: "stunden" as const, arbeitMin: 300, fahrtMin: 60, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft: "manuell" as const };
    expect(basisImRahmen(s)).toBe(true);
    expect(basisImRahmen({ ...s, arbeitMin: 1441 })).toBe(false);
    expect(basisImRahmen({ ...s, satzArbeitCents: 20_001 })).toBe(false);
    expect(basisImRahmen({ ...s, fahrtMin: 1.5 })).toBe(false);
  });
});
