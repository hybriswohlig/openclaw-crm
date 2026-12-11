import { describe, expect, it } from "vitest";
import { HERKUNFT_SCHLUESSEL, ansichtBauen, kennzahlen, type VergleichWert } from "@/lib/umsatz-quellen";
import {
  FLUSS,
  HERKUNFT_FARBE,
  REGEL_TEXT,
  VERGLEICH_HINWEIS,
  WEB_HINWEIS,
  adresseBauen,
  adresseLesen,
  anteilBalken,
  apiAdresse,
  balkenBreite,
  bandPfad,
  davorText,
  euro,
  flussGeometrie,
  gewinnZeile,
  ladeFehler,
  marken,
  ohneBetragText,
  prozentText,
  quelleLeerText,
  quelleUmschalten,
  quoteTon,
  trichterSchritte,
  vergleichAnzeige,
  vergleichBezug,
  type FlussZeile,
} from "./umsatz-logik";
import { FIXTURE_EINE, FIXTURE_LEER, FIXTURE_VIELE } from "./umsatz.fixture";

const suche = (s: string) => new URLSearchParams(s);

describe("Adresse", () => {
  it("liest Zeitraum, Firma und Quelle; Unbekanntes fällt auf den Standard", () => {
    expect(adresseLesen(suche(""))).toEqual({ zeitraum: "90t", firma: null, quelle: null });
    expect(adresseLesen(suche("zeitraum=12m&firma=oc_1&quelle=check24"))).toEqual({ zeitraum: "12m", firma: "oc_1", quelle: "check24" });
    expect(adresseLesen(suche("zeitraum=7t&quelle=myhammer&firma=%20"))).toEqual({ zeitraum: "90t", firma: null, quelle: null });
  });

  it("baut kurze Adressen ohne Standardwerte und hin und zurück gleich", () => {
    expect(adresseBauen({ zeitraum: "90t", firma: null, quelle: null })).toBe("/app/umsatz");
    const a = { zeitraum: "jahr", firma: "oc 1", quelle: "google_maps" } as const;
    expect(adresseBauen(a)).toBe("/app/umsatz?zeitraum=jahr&firma=oc+1&quelle=google_maps");
    expect(adresseLesen(new URL(adresseBauen(a), "https://x").searchParams)).toEqual(a);
  });

  it("API-Adresse immer mit Zeitraum, ohne Quelle", () => {
    expect(apiAdresse({ zeitraum: "90t", firma: null })).toBe("/api/v1/umsatz-quellen?zeitraum=90t");
    expect(apiAdresse({ zeitraum: "30t", firma: "oc_k" })).toBe("/api/v1/umsatz-quellen?zeitraum=30t&firma=oc_k");
  });

  it("zweiter Klick auf dieselbe Herkunft hebt den Filter auf", () => {
    expect(quelleUmschalten(null, "website")).toBe("website");
    expect(quelleUmschalten("website", "website")).toBeNull();
    expect(quelleUmschalten("website", "tiktok")).toBe("tiktok");
  });
});

describe("Farben", () => {
  it("jede Herkunft hat eine eigene Farbe nur aus Tokens", () => {
    const werte = HERKUNFT_SCHLUESSEL.map((h) => HERKUNFT_FARBE[h]);
    expect(new Set(werte).size).toBe(HERKUNFT_SCHLUESSEL.length);
    for (const w of werte) {
      expect(w).not.toMatch(/#|rgb|hsl/);
      expect(w).toMatch(/var\(--/);
    }
  });
});

describe("Text", () => {
  it("Euro, Prozent", () => {
    expect(euro(123456)).toMatch(/^1\.235\s€$/);
    expect(euro(-5000)).toMatch(/^−50\s€$/);
    expect(prozentText(23)).toBe("23 %");
    expect(prozentText(null)).toBe("–");
  });

  it("keine Gedankenstriche und keine englischen Wörter in festen Texten", () => {
    const feste = [
      REGEL_TEXT,
      VERGLEICH_HINWEIS,
      WEB_HINWEIS,
      ...marken({ vermutet: 3, kostenUnvollstaendig: 1 }).flatMap((m) => [m.kurz, m.erklaerung]),
      ...[401, 403, 500, 0].map((s) => ladeFehler(s).text),
      quelleLeerText("check24"),
      ohneBetragText(2) ?? "",
      gewinnZeile({ durchgefuehrt: 0, durchgefuehrtMitBetrag: 0, durchgefuehrtOhneBetrag: 0, margeProzent: null }, wert({})),
      gewinnZeile({ durchgefuehrt: 2, durchgefuehrtMitBetrag: 0, durchgefuehrtOhneBetrag: 2, margeProzent: null }, wert({})),
    ];
    for (const t of feste) {
      expect(t).not.toMatch(/[–—]/);
      expect(t).not.toMatch(/\b(Conversion|Leads?|Revenue|Profit)\b/i);
    }
  });
});

const wert = (v: Partial<VergleichWert>): VergleichWert => ({
  wert: 1,
  vorher: 1,
  differenz: 0,
  aenderungProzent: 0,
  richtung: "gleich",
  art: "prozent",
  ...v,
});

describe("vergleichAnzeige", () => {
  it("Prozent hoch, runter, gleich", () => {
    expect(vergleichAnzeige(wert({ richtung: "hoch", aenderungProzent: 12 }))).toMatchObject({ text: "+12 %", pfeil: "↑", richtung: "hoch" });
    expect(vergleichAnzeige(wert({ richtung: "runter", aenderungProzent: -5 }))).toMatchObject({ text: "−5 %", pfeil: "↓" });
    expect(vergleichAnzeige(wert({}))).toMatchObject({ text: "gleich", pfeil: "→" });
  });

  it("Punkte und Einzahl", () => {
    expect(vergleichAnzeige(wert({ art: "punkte", richtung: "hoch", differenz: 3, aenderungProzent: null })).text).toBe("+3 Punkte");
    expect(vergleichAnzeige(wert({ art: "punkte", richtung: "runter", differenz: -1, aenderungProzent: null })).text).toBe("−1 Punkt");
  });

  it("neu bei Vorwert 0, kein Vergleich ohne Seite", () => {
    expect(vergleichAnzeige(wert({ vorher: 0, richtung: "hoch", aenderungProzent: null })).text).toBe("neu");
    expect(vergleichAnzeige(wert({ vorher: null, richtung: null, differenz: null, aenderungProzent: null }))).toMatchObject({ text: "kein Vergleich", pfeil: "" });
  });

  it("liest den Vergleich vor ohne Vorzeichen", () => {
    expect(vergleichAnzeige(wert({ richtung: "runter", aenderungProzent: -5 })).vorlesen).toBe("5 % weniger als im Zeitraum davor");
    expect(vergleichAnzeige(wert({ richtung: "hoch", aenderungProzent: 5 }), "jahr").vorlesen).toBe("5 % mehr als im Vorjahr");
  });

  it("Dieses Jahr vergleicht mit dem Vorjahr, alle anderen mit dem Zeitraum davor", () => {
    expect(vergleichBezug("jahr").zum).toBe("zum Vorjahr");
    for (const z of ["30t", "90t", "12m"] as const) expect(vergleichBezug(z).zum).toBe("zum Zeitraum davor");
  });
});

describe("trichterSchritte", () => {
  it("Anteile gegen die Stufe davor, Breite gegen die Anfragen", () => {
    const k = kennzahlen(FIXTURE_EINE.auftraege);
    const s = trichterSchritte(k);
    expect(s.map((x) => [x.label, x.zahl, x.anteilProzent, x.breiteProzent])).toEqual([
      ["Anfragen", 7, null, 100],
      ["Qualifiziert", 6, 86, 86],
      ["Angebote", 5, 83, 71],
      ["Aufträge", 4, 80, 57],
    ]);
  });

  it("leer: Anteile null, Breiten 0", () => {
    const s = trichterSchritte(kennzahlen([]));
    expect(s.every((x) => x.zahl === 0 && x.breiteProzent === 0)).toBe(true);
    expect(s[1].anteilProzent).toBeNull();
  });
});

describe("kleine Hilfen", () => {
  it("Balkenbreite", () => {
    expect(balkenBreite(25, 100)).toBe(25);
    expect(balkenBreite(5, 0)).toBe(0);
    expect(balkenBreite(200, 100)).toBe(100);
  });

  it("Quote gegen den Schnitt", () => {
    expect(quoteTon(30, 25)).toBe("gut");
    expect(quoteTon(25, 25)).toBe("gut");
    expect(quoteTon(10, 25)).toBe("schwach");
    expect(quoteTon(null, 25)).toBeNull();
  });

  it("Marken mit Anzahl, keine ohne Anlass", () => {
    expect(marken({ vermutet: 0, kostenUnvollstaendig: 0 })).toEqual([]);
    const m = marken({ vermutet: 3, kostenUnvollstaendig: 1 });
    expect(m.map((x) => [x.art, x.kurz])).toEqual([
      ["vermutet", "3 vermutet"],
      ["kosten", "1 ohne Lohn"],
    ]);
    expect(m[1].erklaerung).toContain("1 durchgeführten Auftrag ");
    expect(m[1].erklaerung).toContain("Gewinn und Marge sind dadurch zu hoch.");
  });

  it("Balken je Herkunft gegen den größten Anteil", () => {
    const b = anteilBalken([
      { herkunft: "google_maps", anteilProzent: 40 },
      { herkunft: "check24", anteilProzent: 10 },
      { herkunft: "tiktok", anteilProzent: 0 },
    ]);
    expect([...b]).toEqual([
      ["google_maps", 100],
      ["check24", 25],
      ["tiktok", 0],
    ]);
    expect(anteilBalken([]).size).toBe(0);
    expect(anteilBalken([{ herkunft: "website", anteilProzent: 0 }]).get("website")).toBe(0);
  });
});

describe("Kacheln", () => {
  it("ohne Betrag: Einzahl und Mehrzahl, nichts bei 0", () => {
    expect(ohneBetragText(3)).toBe("dazu 3 Aufträge ohne Betrag");
    expect(ohneBetragText(1)).toBe("dazu 1 Auftrag ohne Betrag");
    expect(ohneBetragText(0)).toBeNull();
  });

  it("Vorwert mit Doppelpunkt, bei Dieses Jahr gegen das Vorjahr", () => {
    expect(davorText("90t", "12")).toBe("davor: 12");
    expect(davorText("jahr", "12")).toBe("Vorjahr: 12");
  });

  it("Gewinn: kein durchgeführter Auftrag, alle ohne Betrag, oder Marge mit Vergleich", () => {
    const basis = { durchgefuehrt: 0, durchgefuehrtMitBetrag: 0, durchgefuehrtOhneBetrag: 0, margeProzent: null };
    expect(gewinnZeile(basis, wert({}))).toBe("noch kein Auftrag durchgeführt");
    expect(gewinnZeile({ ...basis, durchgefuehrt: 3, durchgefuehrtOhneBetrag: 3 }, wert({}))).toBe("3 durchgeführte Aufträge noch ohne Betrag");
    expect(gewinnZeile({ ...basis, durchgefuehrt: 1, durchgefuehrtOhneBetrag: 1 }, wert({}))).toBe("1 durchgeführter Auftrag noch ohne Betrag");
    const mit = { durchgefuehrt: 4, durchgefuehrtMitBetrag: 3, durchgefuehrtOhneBetrag: 1, margeProzent: 23 };
    const punkte = (d: number) => wert({ art: "punkte", differenz: d, aenderungProzent: null, richtung: d > 0 ? "hoch" : d < 0 ? "runter" : "gleich" });
    expect(gewinnZeile(mit, punkte(2))).toBe(`Marge ${prozentText(23)} (+2 Punkte)`);
    expect(gewinnZeile(mit, punkte(0))).toBe(`Marge ${prozentText(23)} (gleich)`);
    expect(gewinnZeile(mit, wert({ vorher: null, richtung: null, differenz: null, aenderungProzent: null, art: "punkte" }))).toBe(
      `Marge ${prozentText(23)} (kein Vergleich)`,
    );
  });

  it("Gewinn aus echten Kennzahlen: durchgeführt, aber ohne Betrag", () => {
    const k = ansichtBauen(
      {
        auftraege: FIXTURE_EINE.auftraege.map((a) => (a.durchgefuehrt ? { ...a, auftragCent: null } : a)),
        vorher: [],
        werbekostenCent: 0,
        vorherWerbekostenCent: 0,
      },
      null,
    ).kennzahlen;
    expect(k.durchgefuehrt).toBeGreaterThan(0);
    expect(k.margeProzent).toBeNull();
    expect(gewinnZeile(k, wert({}))).toMatch(/noch ohne Betrag$/);
  });
});

describe("Fehler und leere Quelle", () => {
  it("403 und 401 ohne Erneut-Knopf, sonst eigener Text mit Knopf", () => {
    expect(ladeFehler(403)).toEqual({ text: "Diese Seite sehen nur Admins.", erneut: false });
    expect(ladeFehler(401)).toEqual({ text: "Du bist nicht mehr angemeldet. Lade die Seite neu.", erneut: false });
    for (const s of [0, 400, 404, 500, 503]) expect(ladeFehler(s)).toEqual({ text: "Umsatz und Quellen konnten nicht geladen werden.", erneut: true });
  });

  it("gewählte Herkunft ohne Anfrage, mit deutschen Anführungszeichen", () => {
    expect(quelleLeerText("check24")).toBe("Für „Check24“ gibt es im Zeitraum keine Anfrage.");
  });

  it("gefiltert auf eine Herkunft ohne Anfrage: Kästen ohne Anteil", () => {
    const a = ansichtBauen(FIXTURE_EINE, "tiktok");
    expect(a.zeilen).toEqual([]);
    expect(trichterSchritte(a.kennzahlen).every((s) => s.anteilProzent == null)).toBe(true);
  });
});

// ── Geometrie ───────────────────────────────────────────────────────────────

const zeile = (herkunft: FlussZeile["herkunft"], anfragen: number, q: number, a: number, g: number, u: number): FlussZeile => ({
  herkunft,
  anfragen,
  qualifiziert: q,
  angebote: a,
  auftraege: g,
  umsatzCent: u,
});

/** Zahlen aus einem Pfad. */
const zahlen = (d: string) => (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);

describe("bandPfad", () => {
  it("schließt den Pfad mit zwei Kurven über die Mitte", () => {
    expect(bandPfad(0, 0, 10, 100, 20, 25)).toBe("M0 0C50 0 50 20 100 20L100 25C50 25 50 10 0 10Z");
  });
});

describe("flussGeometrie", () => {
  it("leer: keine Teile, Höhe 0", () => {
    const g = flussGeometrie([], 1000);
    expect(g.hoehe).toBe(0);
    expect(g.quellen).toEqual([]);
    expect(g.baender).toEqual([]);
  });

  it("lässt Herkünfte ohne Anfrage weg", () => {
    const g = flussGeometrie([zeile("website", 0, 0, 0, 0, 0), zeile("empfehlung", 3, 2, 1, 1, 100)], 1000);
    expect(g.quellen.map((q) => q.herkunft)).toEqual(["empfehlung"]);
  });

  it("an der Pille: proportional zu den Anfragen, größte Herkunft = bandMax", () => {
    const g = flussGeometrie([zeile("google_maps", 40, 30, 20, 10, 1000), zeile("check24", 10, 5, 4, 2, 500)], 1000);
    expect(g.skalaPille).toBeCloseTo(FLUSS.bandMax / 40);
    expect(g.quellen.map((q) => q.dicke)).toEqual([32, 8]);
    const qual = g.baender.filter((b) => b.nach === "qualifiziert");
    expect(qual.map((b) => b.dickeAnfang)).toEqual([32, 8]);
  });

  it("in den Kästen: ein Maßstab für alle Stufen, proportional zur Anzahl", () => {
    const g = flussGeometrie([zeile("google_maps", 40, 30, 20, 10, 1000), zeile("check24", 10, 5, 4, 2, 500)], 1000);
    const ende = (nach: string) => g.baender.filter((b) => b.nach === nach).map((b) => b.dickeEnde);
    expect(ende("qualifiziert")[0]).toBeCloseTo(30 * g.skala, 0);
    expect(ende("qualifiziert")[0] / ende("qualifiziert")[1]).toBeCloseTo(6, 1);
    expect(ende("angebote")[0]).toBeCloseTo(20 * g.skala, 0);
    expect(ende("auftraege")[0] / ende("auftraege")[1]).toBeCloseTo(5, 1);
    // Von Kasten zu Kasten passt das Band genau in den Schlitz davor.
    const ang = g.baender.filter((b) => b.nach === "angebote");
    expect(ang.map((b) => b.dickeAnfang)).toEqual(ende("qualifiziert"));
  });

  it("die Kästen nutzen die Höhe: alle Anfragen zusammen füllen 85 % der nutzbaren Höhe", () => {
    const g = flussGeometrie(ansichtBauen(FIXTURE_VIELE, null).fluss, 1100);
    const nutzbar = g.hoehe - 2 * FLUSS.kastenRand - 11 * FLUSS.slotAbstand;
    expect(256 * g.skala).toBeCloseTo(nutzbar * FLUSS.kastenFuellung, 5);
    expect(g.kaesten[0].hoehe).toBeGreaterThan(g.kaesten[2].hoehe);
  });

  it("kleine Anzahlen bekommen die Mindestdicke", () => {
    const g = flussGeometrie([zeile("google_maps", 400, 300, 200, 100, 1000), zeile("elf880", 1, 1, 0, 0, 0)], 1000);
    const elf = g.baender.filter((b) => b.herkunft === "elf880");
    expect(elf).toHaveLength(1);
    expect(elf[0].dickeAnfang).toBe(FLUSS.bandMin);
    expect(elf[0].dickeEnde).toBe(FLUSS.bandMin);
  });

  it("Anzahl 0: kein Band in den nächsten Kasten, kein Keil", () => {
    const g = flussGeometrie(
      [
        zeile("google_maps", 400, 300, 200, 100, 1000),
        // Anfragen, aber keine qualifiziert: die Pille bleibt, ohne Band.
        zeile("elf880", 1, 0, 0, 0, 0),
        // Bis Angebote, dann Schluss.
        zeile("check24", 20, 10, 5, 0, 0),
        // Aufträge, aber alle ohne Betrag: kein Band in den Umsatz.
        zeile("tiktok", 10, 8, 6, 4, 0),
      ],
      1000,
    );
    const nach = (h: string) => g.baender.filter((b) => b.herkunft === h).map((b) => b.nach);
    expect(g.quellen.map((q) => q.herkunft)).toContain("elf880");
    expect(nach("elf880")).toEqual([]);
    expect(nach("check24")).toEqual(["qualifiziert", "angebote"]);
    expect(nach("tiktok")).toEqual(["qualifiziert", "angebote", "auftraege"]);
    expect(nach("google_maps")).toEqual(["qualifiziert", "angebote", "auftraege", "umsatz"]);
    for (const b of g.baender) {
      expect(b.dickeAnfang).toBeGreaterThan(0);
      expect(b.dickeEnde).toBeGreaterThan(0);
    }
  });

  it("Umsatz verteilt die Höhe des Auftragsstapels nach Umsatzanteil", () => {
    const g = flussGeometrie([zeile("google_suche", 20, 20, 20, 20, 300), zeile("empfehlung", 20, 20, 20, 20, 100)], 1000);
    const um = g.baender.filter((b) => b.nach === "umsatz");
    expect(um[0].dickeAnfang).toBe(um[1].dickeAnfang);
    expect(um[0].dickeEnde / um[1].dickeEnde).toBeCloseTo(3, 1);
    expect(um[0].dickeEnde + um[1].dickeEnde).toBeCloseTo(um[0].dickeAnfang + um[1].dickeAnfang, 0);
  });

  it("ohne Umsatz keine Bänder in den Umsatz-Kasten", () => {
    const g = flussGeometrie([zeile("google_suche", 5, 4, 3, 2, 0)], 1000);
    expect(g.baender.some((b) => b.nach === "umsatz")).toBe(false);
  });

  it("Kästen links nach rechts, ohne Überlappung, innerhalb der Breite", () => {
    for (const breite of [600, 700, 1100, 1400]) {
      const g = flussGeometrie([zeile("google_maps", 40, 30, 20, 10, 1000)], breite);
      let rechts = g.pilleBreite;
      for (const k of g.kaesten) {
        expect(k.x).toBeGreaterThanOrEqual(rechts);
        rechts = k.x + k.breite;
      }
      expect(rechts).toBeLessThanOrEqual(breite + 0.5);
      expect(g.kaesten.map((k) => k.schritt)).toEqual(["qualifiziert", "angebote", "auftraege", "umsatz"]);
    }
  });

  it("Bänder liegen im Kasten übereinander, ohne sich zu überlappen, und bleiben im Kasten", () => {
    const zeilen = ansichtBauen(FIXTURE_VIELE, null).fluss;
    const g = flussGeometrie(zeilen, 1100);
    for (const k of g.kaesten) {
      const rein = g.baender
        .filter((b) => b.nach === k.schritt && b.dickeEnde > 0)
        .map((b) => {
          const z = zahlen(b.d);
          // Endpunkte am Kasten: oben = 8. Zahl, unten = 10. Zahl (M x y C x y x y X Y L X Y ...)
          return [z[7], z[9]] as const;
        });
      for (let i = 1; i < rein.length; i++) expect(rein[i][0]).toBeGreaterThanOrEqual(rein[i - 1][1]);
      for (const [o, u] of rein) {
        expect(o).toBeGreaterThanOrEqual(k.y);
        expect(u).toBeLessThanOrEqual(k.y + k.hoehe);
      }
    }
  });

  it("eine Herkunft: alles mittig, Höhe aus dem Umsatz-Kasten", () => {
    const g = flussGeometrie(ansichtBauen(FIXTURE_EINE, null).fluss, 1000);
    expect(g.quellen).toHaveLength(1);
    expect(g.hoehe).toBe(FLUSS.kastenMinHoehe.umsatz);
    expect(g.quellen[0].y + g.quellen[0].hoehe / 2).toBe(g.hoehe / 2);
    expect(g.baender.map((b) => b.nach)).toEqual(["qualifiziert", "angebote", "auftraege", "umsatz"]);
  });

  it("zwölf Herkünfte: Pillen untereinander ohne Überlappung, Höhe aus den Zeilen", () => {
    const zeilen = ansichtBauen(FIXTURE_VIELE, null).fluss;
    expect(zeilen).toHaveLength(12);
    const g = flussGeometrie(zeilen, 1100);
    expect(g.hoehe).toBe(12 * FLUSS.zeileHoehe + 11 * FLUSS.zeileAbstand);
    for (let i = 1; i < g.quellen.length; i++) expect(g.quellen[i].y).toBeGreaterThanOrEqual(g.quellen[i - 1].y + g.quellen[i - 1].hoehe);
    for (const q of g.quellen) expect(q.dicke).toBeLessThanOrEqual(q.hoehe);
  });

  it("leere Antwort ergibt kein Bild", () => {
    expect(flussGeometrie(ansichtBauen(FIXTURE_LEER, null).fluss, 1000).quellen).toEqual([]);
  });
});
