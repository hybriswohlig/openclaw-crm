import { describe, expect, it } from "vitest";
import { preisBeiMarge } from "@/services/rechner/marge";
import { margeAusPreis, preisGrenzen } from "./preis-eingabe-logik";

const m = { selbstkostenEur: 1533, rundungEur: 10 };

describe("margeAusPreis", () => {
  it("speichert den getippten Preis und leitet die Marge ab", () => {
    const r = margeAusPreis(m, "2.450");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.preisCent).toBe(245000);
    expect(r.preisEur).toBe(2450);
    expect(r.prozent).toBeGreaterThan(37);
    expect(r.prozent).toBeLessThan(38);
    expect(r.gewinnCent).toBe(245000 - 153300);
    expect(r.aufgerundet).toBe(false);
    expect(r.abweichend).toBe(false);
  });

  it("behält einen krummen Preis auf den Cent, ohne auf die Rechner-Stufe zu runden", () => {
    const r = margeAusPreis(m, "2.444,50 €");
    expect(r.ok && r.preisCent).toBe(244450);
    expect(r.ok && r.aufgerundet).toBe(false);
  });

  it("980 € bleiben 980 €, auch wenn die abgeleitete Marge klein ist", () => {
    const r = margeAusPreis({ selbstkostenEur: 978.73, rundungEur: 10 }, "980");
    if (!r.ok) throw new Error(r.meldung);
    expect(r.preisEur).toBe(980);
    expect(r.preisCent).toBe(98000);
    expect(r.prozent).toBeLessThan(1);
    expect(r.warnung).toMatch(/unter dem Normalbereich von 30 %/);
  });

  it("erlaubt Preise außerhalb 30 bis 60 % mit Warnung (18.11.)", () => {
    const g = preisGrenzen(m);
    expect(g.minCent).toBe(preisBeiMarge(1533, 30, 10) * 100);
    expect(g.maxCent).toBe(preisBeiMarge(1533, 60, 10) * 100);
    const tief = margeAusPreis(m, "1.800");
    if (!tief.ok) throw new Error(tief.meldung);
    expect(tief.preisCent).toBe(180000);
    expect(tief.prozent).toBeLessThan(30);
    expect(tief.warnung).toMatch(/unter dem Normalbereich von 30 %/);
    const hoch = margeAusPreis(m, "5000");
    if (!hoch.ok) throw new Error(hoch.meldung);
    expect(hoch.preisCent).toBe(500000);
    expect(hoch.prozent).toBeGreaterThan(60);
    expect(hoch.prozent).toBeLessThanOrEqual(90);
    expect(hoch.warnung).toMatch(/über dem Normalbereich von 60 %/);
    const normal = margeAusPreis(m, "2450");
    expect(normal.ok && normal.warnung).toBeNull();
  });

  it("nimmt einen Preis unter den Selbstkosten mit einem Klick an und lehnt über 90 % ab", () => {
    const g = preisGrenzen(m);
    expect(g.hartMinCent).toBe(preisBeiMarge(1533, 0, 10) * 100);
    expect(g.hartMaxCent).toBe(preisBeiMarge(1533, 90, 10) * 100);
    const unterKosten = margeAusPreis(m, "980");
    if (!unterKosten.ok) throw new Error(unterKosten.meldung);
    expect(unterKosten.preisEur).toBe(980);
    expect(unterKosten.unterSelbstkosten).toBe(true);
    expect(unterKosten.prozent).toBeLessThan(0);
    expect(unterKosten.warnung).toBe("Unter Selbstkosten, eigenes Risiko");
    const zuHoch = margeAusPreis(m, "16000");
    expect(zuHoch.ok).toBe(false);
    if (!zuHoch.ok) expect(zuHoch.meldung).toMatch(/Höchstens 15\.330/);
    const genauKosten = margeAusPreis(m, "1533");
    expect(genauKosten.ok && genauKosten.unterSelbstkosten).toBe(false);
  });

  it("nimmt genau die Grenzpreise an", () => {
    const g = preisGrenzen(m);
    const unten = margeAusPreis(m, String(g.minCent / 100));
    const oben = margeAusPreis(m, String(g.maxCent / 100));
    expect(unten.ok && unten.preisCent).toBe(g.minCent);
    expect(oben.ok && oben.preisCent).toBe(g.maxCent);
    expect(unten.ok && unten.prozent).toBeGreaterThanOrEqual(30);
  });

  it("meldet leere Eingabe und fehlende Selbstkosten", () => {
    expect(margeAusPreis(m, "").ok).toBe(false);
    expect(margeAusPreis(m, "abc").ok).toBe(false);
    expect(margeAusPreis({ selbstkostenEur: 0, rundungEur: 10 }, "2000").ok).toBe(false);
  });

  it("trifft viele Preise exakt (Rundung 10 € und 50 €)", () => {
    for (const rundungEur of [10, 50]) {
      for (let s = 400; s < 9000; s += 377) {
        const g = preisGrenzen({ selbstkostenEur: s, rundungEur });
        for (let c = g.minCent; c <= g.maxCent; c += rundungEur * 100 * 7) {
          const r = margeAusPreis({ selbstkostenEur: s, rundungEur }, String(c / 100));
          if (!r.ok) throw new Error(`${s}/${c}: ${r.meldung}`);
          expect(r.preisCent).toBe(c);
        }
      }
    }
  });

  it("behält einen Preis, den die Rechner-Rundung nicht trifft", () => {
    const r = margeAusPreis({ selbstkostenEur: 33000, rundungEur: 10 }, "82490");
    if (!r.ok) throw new Error(r.meldung);
    expect(r.abweichend).toBe(false);
    expect(r.preisCent).toBe(8249000);
    expect(r.preisCent).not.toBe(preisBeiMarge(33000, r.prozent, 10) * 100);
  });

  it("ist bei üblichen Preisen nicht abweichend", () => {
    const r = margeAusPreis(m, "2450");
    expect(r.ok && r.abweichend).toBe(false);
  });

  it("warnt unter dem Mindestpreis des Rechners", () => {
    const r = margeAusPreis({ ...m, mindestpreisEur: 2600 }, "2450");
    if (!r.ok) throw new Error(r.meldung);
    expect(r.warnung).toMatch(/Mindestpreis des Rechners/);
    expect(r.unterSelbstkosten).toBe(false);
  });
});
