import { describe, expect, it } from "vitest";
import { SIXT_BELEGE, SIXT_SUMME_CENTS, alteBelegeText, sixtPlanCode, sixtPlanen, type SixtAltZeile } from "./sixt-zusammenfuehren";

const BETRAEGE = [29667, 14833, 14833, 14834, 5278, 5278, 4277];

function zeilen(x: Partial<SixtAltZeile> = {}): SixtAltZeile[] {
  return SIXT_BELEGE.map((beleg, i) => ({
    id: `e${i}`,
    beleg,
    dealId: `d${i}`,
    betragCents: BETRAEGE[i],
    datum: "2026-11-26",
    firmaId: "kottke",
    zahlendeFirmaId: null,
    geldortId: null,
    kategorie: "truck_rental",
    steuer: "voll",
    beschreibung: "Sixt 7,5 t Iveco 26.11.–03.12., Anteil",
    empfaenger: "Sixt",
    storniert: false,
    istStorno: false,
    anteile: 0,
    privat: false,
    ...x,
  }));
}
const opt = { belege: SIXT_BELEGE, summeCents: SIXT_SUMME_CENTS };

describe("sixtPlanen", () => {
  it("Beträge der Testzeilen ergeben 890 €", () => {
    expect(BETRAEGE.reduce((s, b) => s + b, 0)).toBe(89000);
  });

  it("sieben Stornos und eine Ausgabe mit sieben Anteilen, Beträge je Auftrag bleiben", () => {
    const r = sixtPlanen(zeilen(), opt);
    if (r.art !== "plan") throw new Error(JSON.stringify(r));
    expect(r.plan.storno.map((s) => s.beleg)).toEqual([...SIXT_BELEGE]);
    expect(r.plan.neu).toMatchObject({ betragCents: 89000, datum: "2026-11-26", firmaId: "kottke", geldortId: null, kategorie: "truck_rental", steuer: "voll", empfaenger: "Sixt" });
    expect(r.plan.neu.anteile).toEqual(BETRAEGE.map((b, i) => ({ dealId: `d${i}`, betragCents: b })));
    expect(r.plan.neu.beschreibung).toContain(alteBelegeText(SIXT_BELEGE));
    expect(r.plan.neu.beschreibung).not.toMatch(/[—–]/);
  });

  it("zwei Zeilen am selben Auftrag werden ein Anteil", () => {
    const z = zeilen();
    z[6].dealId = "d0";
    const r = sixtPlanen(z, opt);
    if (r.art !== "plan") throw new Error("kein Plan");
    expect(r.plan.neu.anteile).toHaveLength(6);
    expect(r.plan.neu.anteile[0]).toEqual({ dealId: "d0", betragCents: 29667 + 4277 });
    expect(r.hinweise[0]).toContain("zusammengezählt");
  });

  it("Hindernisse: fehlend, doppelt, falsche Summe, schon storniert, gemischte Geldorte, unklare Firma", () => {
    expect(sixtPlanen(zeilen().slice(1), opt)).toMatchObject({ art: "hindernis", hindernisse: ["Beleg K-A-2026-0057 nicht gefunden."] });
    expect(sixtPlanen([...zeilen(), { ...zeilen()[0], id: "x" }], opt).art).toBe("hindernis");
    const teuer = zeilen();
    teuer[0].betragCents += 1;
    expect(sixtPlanen(teuer, opt)).toMatchObject({ art: "hindernis" });
    expect(sixtPlanen(zeilen({ storniert: true }), opt).art).toBe("hindernis");
    const orte = zeilen();
    orte[2].geldortId = "bank";
    expect(sixtPlanen(orte, opt)).toMatchObject({ art: "hindernis", hindernisse: ["Die Zeilen haben verschiedene Geldorte."] });
    const firmen = zeilen();
    firmen[3].firmaId = "ceylan";
    expect(sixtPlanen(firmen, opt)).toMatchObject({ art: "hindernis", hindernisse: ["Unklar, welche Firma Sixt bezahlt hat. Bitte ZAHLENDE_FIRMA setzen."] });
    expect(sixtPlanen(firmen, { ...opt, zahlendeFirmaId: "kottke" }).art).toBe("plan");
  });

  it("zahlende Firma der Zeilen geht vor der Firma der Zeile", () => {
    const z = zeilen();
    z[3].firmaId = "ceylan";
    z[3].zahlendeFirmaId = "kottke";
    const r = sixtPlanen(z, opt);
    expect(r.art === "plan" && r.plan.neu.firmaId).toBe("kottke");
  });

  it("schon erledigt: neue Ausgabe da und alle storniert; halb erledigt ist ein Hindernis", () => {
    expect(sixtPlanen(zeilen({ storniert: true }), { ...opt, vorhandeneNeuId: "n1" })).toEqual({ art: "erledigt", neuId: "n1" });
    expect(sixtPlanen(zeilen(), { ...opt, vorhandeneNeuId: "n1" }).art).toBe("hindernis");
  });
});

describe("sixtPlanCode", () => {
  it("gleich für gleichen Plan, anders bei anderem Betrag oder Workspace", () => {
    const a = sixtPlanen(zeilen(), opt);
    const b = sixtPlanen(zeilen(), opt);
    if (a.art !== "plan" || b.art !== "plan") throw new Error("kein Plan");
    expect(sixtPlanCode("w", a.plan)).toBe(sixtPlanCode("w", b.plan));
    expect(sixtPlanCode("w", a.plan)).toMatch(/^[0-9a-f]{10}$/);
    expect(sixtPlanCode("x", a.plan)).not.toBe(sixtPlanCode("w", a.plan));
    const c = zeilen();
    c[0].betragCents -= 1;
    c[1].betragCents += 1;
    const p = sixtPlanen(c, opt);
    if (p.art !== "plan") throw new Error("kein Plan");
    expect(sixtPlanCode("w", p.plan)).not.toBe(sixtPlanCode("w", a.plan));
  });
});

describe("sixt-zusammenfuehren.sh (Abschlussreview K5)", () => {
  it("läuft aus dem Ordner, in dem das Skript liegt, nicht aus einem festen Worktree", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const text = readFileSync(path.join(__dirname, "..", "..", "scripts", "sixt-zusammenfuehren.sh"), "utf8");
    expect(text).not.toContain(".worktrees/");
    expect(text).toContain('WEB="$(cd "$(dirname "$0")/.." && pwd)"');
  });
});
