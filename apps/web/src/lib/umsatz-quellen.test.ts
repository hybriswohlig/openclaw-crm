import { describe, expect, it } from "vitest";
import {
  HERKUNFT_LABEL,
  HERKUNFT_SCHLUESSEL,
  ansichtBauen,
  auftraegeDerHerkunft,
  brauchtWebHerkunft,
  herkunftAbleiten,
  herkunftAusMail,
  herkunftAusPayload,
  herkunftAusTitel,
  herkunftPruefen,
  jeHerkunft,
  kanalAbleiten,
  kennzahlen,
  mailDomain,
  nachHerkunft,
  ohneLohn,
  stufenAbleiten,
  vergleich,
  webHerkunftAusLabel,
  zeilenSortieren,
  zeitraumGrenzen,
  zeitraumPruefen,
  type HerkunftEingabe,
  type HerkunftSchluessel,
  type StufenEingabe,
  type UqAuftrag,
} from "./umsatz-quellen";

const LEER: HerkunftEingabe = { quelleTitel: null, payloadSource: null, ersteMailAbsender: null, ersteUnterhaltungKanal: null };
const ab = (e: Partial<HerkunftEingabe>) => herkunftAbleiten({ ...LEER, ...e });

describe("Herkunft-Liste", () => {
  it("hat feste Reihenfolge und deutsche Labels für jeden Schlüssel", () => {
    expect(HERKUNFT_SCHLUESSEL).toEqual([
      "google_suche", "google_maps", "google_ads", "website", "kleinanzeigen", "immoscout24", "moebeltransport24",
      "check24", "elf880", "empfehlung", "instagram", "tiktok", "sonstiges", "direkt", "unbekannt",
    ]);
    for (const h of HERKUNFT_SCHLUESSEL) expect(HERKUNFT_LABEL[h]).toBeTruthy();
    expect(HERKUNFT_LABEL.elf880).toBe("11880");
    expect(HERKUNFT_LABEL.direkt).toBe("Direkt (Anruf/WhatsApp), Herkunft unbekannt");
    expect(HERKUNFT_LABEL.unbekannt).toBe("Ohne Quelle");
  });
  it("prüft URL-Werte", () => {
    expect(herkunftPruefen("google_ads")).toBe("google_ads");
    for (const x of ["Google_Ads", "", null, 3, "alle"]) expect(herkunftPruefen(x)).toBeNull();
  });
});

describe("Schritt 1: source_channel", () => {
  const faelle: [string, HerkunftSchluessel][] = [
    ["Kleinanzeigen", "kleinanzeigen"],
    ["ImmoScout24 / umzugsfirmen-check", "immoscout24"],
    ["Empfehlung", "empfehlung"],
    ["Google-Profil (GBP)", "google_maps"],
    ["Website-Formular", "website"],
    ["Sonstiges", "sonstiges"],
    ["Google Suche", "google_suche"],
    ["Google Maps", "google_maps"],
    ["Google Ads", "google_ads"],
    ["Möbeltransport24", "moebeltransport24"],
    ["Check24", "check24"],
    ["11880", "elf880"],
    ["Instagram", "instagram"],
    ["TikTok", "tiktok"],
    ["  kleinANZEIGEN  ", "kleinanzeigen"],
  ];
  it.each(faelle)("%s → %s, belegt", (titel, h) => {
    expect(ab({ quelleTitel: titel })).toEqual({ herkunft: h, sicherheit: "belegt" });
  });
  it("WhatsApp und Telefon sind Kanäle und ergeben keine Herkunft aus dem Titel", () => {
    expect(herkunftAusTitel("WhatsApp")).toBeNull();
    expect(herkunftAusTitel("telefon")).toBeNull();
    expect(herkunftAusTitel("")).toBeNull();
    expect(herkunftAusTitel(null)).toBeNull();
  });
  it("eigene, unbekannte Titel zählen als Sonstiges", () => {
    expect(ab({ quelleTitel: "Messe" })).toEqual({ herkunft: "sonstiges", sicherheit: "belegt" });
  });
  it("Titel wie constructor oder __proto__ treffen nichts aus dem Objekt-Prototyp", () => {
    for (const t of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      expect(herkunftAusTitel(t)).toBe("sonstiges");
      expect(ab({ quelleTitel: t })).toEqual({ herkunft: "sonstiges", sicherheit: "belegt" });
      expect(kanalAbleiten({ ...LEER, quelleTitel: t })).toBeNull();
    }
    expect(ab({ quelleTitel: "constructor", ersteUnterhaltungKanal: "whatsapp" })).toEqual({ herkunft: "sonstiges", sicherheit: "belegt" });
  });
  it("Sonstiges und eigene Titel sind schwach: Payload, Mail und Website-Zuordnung verfeinern", () => {
    for (const t of ["Sonstiges", "Messe"]) {
      expect(ab({ quelleTitel: t, webHerkunft: "google_ads" })).toEqual({ herkunft: "google_ads", sicherheit: "belegt" });
      expect(ab({ quelleTitel: t, ersteMailAbsender: "a@check24.de" })).toEqual({ herkunft: "check24", sicherheit: "vermutet" });
      expect(ab({ quelleTitel: t, payloadSource: "is24" })).toEqual({ herkunft: "immoscout24", sicherheit: "belegt" });
      // Nur „Website“ aus Mail oder Web ist nicht genauer: der Titel bleibt.
      expect(ab({ quelleTitel: t, ersteMailAbsender: "a@formspree.io", webHerkunft: "website" })).toEqual({ herkunft: "sonstiges", sicherheit: "belegt" });
      expect(brauchtWebHerkunft({ ...LEER, quelleTitel: t })).toBe(true);
    }
  });
  it("Website-Formular wird auch durch eine genaue Mail-Herkunft ersetzt (vermutet)", () => {
    expect(ab({ quelleTitel: "Website-Formular", ersteMailAbsender: "a@check24.de" })).toEqual({ herkunft: "check24", sicherheit: "vermutet" });
    expect(ab({ quelleTitel: "Website-Formular", ersteMailAbsender: "a@formspree.io" })).toEqual({ herkunft: "website", sicherheit: "belegt" });
  });
  it("Titel schlägt Payload, Mail und WhatsApp-Unterhaltung", () => {
    expect(
      ab({ quelleTitel: "Empfehlung", payloadSource: "immoscout24", ersteMailAbsender: "x@mail.kleinanzeigen.de", ersteUnterhaltungKanal: "whatsapp" }),
    ).toEqual({ herkunft: "empfehlung", sicherheit: "belegt" });
  });
  it("WhatsApp als Titel geht weiter zu Schritt 2 und 3", () => {
    expect(ab({ quelleTitel: "WhatsApp", payloadSource: "immoscout24" })).toEqual({ herkunft: "immoscout24", sicherheit: "belegt" });
    expect(ab({ quelleTitel: "Telefon", ersteMailAbsender: "a@check24.de" })).toEqual({ herkunft: "check24", sicherheit: "vermutet" });
  });
});

describe("Schritt 2: moving_lead_payload.source", () => {
  it("immoscout24 → belegt, vor der Mail", () => {
    expect(ab({ payloadSource: "immoscout24", ersteMailAbsender: "x@mail.kleinanzeigen.de" })).toEqual({
      herkunft: "immoscout24",
      sicherheit: "belegt",
    });
    expect(ab({ payloadSource: " ImmoScout24 " }).herkunft).toBe("immoscout24");
  });
  it("Erkenner aus deal-source: is24, umzugsfirmen-check, Google-Profil, Website", () => {
    const faelle: [string, HerkunftSchluessel][] = [
      ["immoscout24", "immoscout24"],
      ["is24", "immoscout24"],
      ["ImmobilienScout", "immoscout24"],
      ["umzugsfirmen-check", "immoscout24"],
      ["umzugsfirmen_check", "immoscout24"],
      ["gbp", "google_maps"],
      ["google-business-profile", "google_maps"],
      ["website", "website"],
      ["website_form", "website"],
      ["kontaktformular", "website"],
    ];
    for (const [src, h] of faelle) {
      expect(herkunftAusPayload(src)).toBe(h);
      expect(ab({ payloadSource: src })).toEqual({ herkunft: h, sicherheit: "belegt" });
    }
  });
  it("Website aus dem Payload ist schwach: Mail und Website-Zuordnung verfeinern", () => {
    expect(ab({ payloadSource: "website", ersteMailAbsender: "a@check24.de" })).toEqual({ herkunft: "check24", sicherheit: "vermutet" });
    expect(ab({ payloadSource: "webform", webHerkunft: "google_suche" })).toEqual({ herkunft: "google_suche", sicherheit: "belegt" });
    expect(brauchtWebHerkunft({ ...LEER, payloadSource: "website" })).toBe(true);
  });
  it("andere Werte zählen nicht", () => {
    for (const src of ["api", "foo", "constructor", "", " "]) {
      expect(herkunftAusPayload(src)).toBeNull();
      expect(ab({ payloadSource: src })).toEqual({ herkunft: "unbekannt", sicherheit: "offen" });
    }
    expect(herkunftAusPayload(null)).toBeNull();
  });
});

describe("Schritt 3: Absender der ersten Mail", () => {
  const faelle: [string, HerkunftSchluessel][] = [
    ["anbieter-abc@mail.kleinanzeigen.de", "kleinanzeigen"],
    ["Kleinanzeigen <noreply-x@mail.kleinanzeigen.de>", "kleinanzeigen"],
    ["leads@immobilienscout24.de", "immoscout24"],
    ["noreply@mail.immobilienscout24.de", "immoscout24"],
    ["info@moebeltransport24.de", "moebeltransport24"],
    ["auftrag@check24.de", "check24"],
    ["service@11880.com", "elf880"],
    ["Formspree <noreply@formspree.io>", "website"],
  ];
  it.each(faelle)("%s → %s, vermutet", (from, h) => {
    expect(ab({ ersteMailAbsender: from })).toEqual({ herkunft: h, sicherheit: "vermutet" });
  });
  it("fremde und ähnliche Domains zählen nicht", () => {
    expect(herkunftAusMail("max@gmail.com")).toBeNull();
    expect(herkunftAusMail("x@notcheck24.de")).toBeNull();
    expect(herkunftAusMail("x@kleinanzeigen.de")).toBeNull();
    expect(herkunftAusMail("ohne-at")).toBeNull();
    expect(herkunftAusMail(null)).toBeNull();
  });
  it("Domain aus verschiedenen Schreibweisen", () => {
    expect(mailDomain("A B <X@Check24.DE>")).toBe("check24.de");
    expect(mailDomain("x@check24.de.")).toBe("check24.de");
    expect(mailDomain("")).toBeNull();
  });
  it("Mail schlägt WhatsApp-Unterhaltung", () => {
    expect(ab({ ersteMailAbsender: "x@check24.de", ersteUnterhaltungKanal: "whatsapp" }).herkunft).toBe("check24");
  });
});

describe("Schritt 3b: Website-Zuordnung", () => {
  it("übersetzt Website-Labels", () => {
    expect(webHerkunftAusLabel("google_ads")).toBe("google_ads");
    expect(webHerkunftAusLabel("google_unternehmensprofil")).toBe("google_maps");
    expect(webHerkunftAusLabel("google_maps")).toBe("google_maps");
    expect(webHerkunftAusLabel("google_organisch")).toBe("google_suche");
    expect(webHerkunftAusLabel("facebook_instagram")).toBe("instagram");
    expect(webHerkunftAusLabel("instagram")).toBe("instagram");
    expect(webHerkunftAusLabel("facebook")).toBe("instagram");
    expect(webHerkunftAusLabel("tiktok")).toBe("tiktok");
    for (const x of ["intern", "direkt", "unbekannt", "bing", "ki_assistent", "", null, undefined]) {
      expect(webHerkunftAusLabel(x)).toBe("website");
    }
  });
  it("greift nach Mail und vor direkt, belegt", () => {
    expect(ab({ webHerkunft: "google_ads", ersteUnterhaltungKanal: "whatsapp" })).toEqual({ herkunft: "google_ads", sicherheit: "belegt" });
    expect(ab({ webHerkunft: "website", quelleTitel: "Telefon" })).toEqual({ herkunft: "website", sicherheit: "belegt" });
    expect(ab({ webHerkunft: "google_ads", ersteMailAbsender: "x@check24.de" })).toEqual({ herkunft: "check24", sicherheit: "vermutet" });
  });
  it("ein belegter Titel außer Website-Formular gewinnt", () => {
    expect(ab({ quelleTitel: "Empfehlung", webHerkunft: "google_ads" })).toEqual({ herkunft: "empfehlung", sicherheit: "belegt" });
    expect(ab({ quelleTitel: "Kleinanzeigen", webHerkunft: "google_suche" }).herkunft).toBe("kleinanzeigen");
  });
  it("Website-Formular wird durch die genauere Web-Herkunft ersetzt", () => {
    expect(ab({ quelleTitel: "Website-Formular", webHerkunft: "google_ads" })).toEqual({ herkunft: "google_ads", sicherheit: "belegt" });
    expect(ab({ quelleTitel: "Website-Formular", webHerkunft: "website" })).toEqual({ herkunft: "website", sicherheit: "belegt" });
  });
  it("Website aus Formspree-Mail wird ebenfalls genauer, dann belegt", () => {
    expect(ab({ ersteMailAbsender: "noreply@formspree.io", webHerkunft: "google_maps" })).toEqual({
      herkunft: "google_maps",
      sicherheit: "belegt",
    });
  });
  it("Formspree-Website wird belegt, wenn die Website-Zuordnung den Besuch kennt (auch ohne genauere Herkunft)", () => {
    expect(ab({ ersteMailAbsender: "noreply@formspree.io", webHerkunft: "website" })).toEqual({ herkunft: "website", sicherheit: "belegt" });
    expect(ab({ ersteMailAbsender: "noreply@formspree.io" })).toEqual({ herkunft: "website", sicherheit: "vermutet" });
  });
  it("brauchtWebHerkunft nur, wenn die Herkunft ohne sie website, direkt oder unbekannt wäre", () => {
    expect(brauchtWebHerkunft(LEER)).toBe(true);
    expect(brauchtWebHerkunft({ ...LEER, quelleTitel: "WhatsApp" })).toBe(true);
    expect(brauchtWebHerkunft({ ...LEER, quelleTitel: "Website-Formular" })).toBe(true);
    expect(brauchtWebHerkunft({ ...LEER, ersteMailAbsender: "a@formspree.io" })).toBe(true);
    expect(brauchtWebHerkunft({ ...LEER, quelleTitel: "Empfehlung" })).toBe(false);
    expect(brauchtWebHerkunft({ ...LEER, payloadSource: "immoscout24" })).toBe(false);
    expect(brauchtWebHerkunft({ ...LEER, ersteMailAbsender: "a@check24.de" })).toBe(false);
  });
});

describe("Schritt 4 und 5", () => {
  it("WhatsApp/Telefon im Feld oder erste Unterhaltung WhatsApp/SMS → direkt, offen", () => {
    for (const e of [
      { quelleTitel: "WhatsApp" },
      { quelleTitel: "Telefon" },
      { ersteUnterhaltungKanal: "whatsapp" as const },
      { ersteUnterhaltungKanal: "sms" as const },
    ]) {
      expect(ab(e)).toEqual({ herkunft: "direkt", sicherheit: "offen" });
    }
  });
  it("erste Unterhaltung E-Mail ohne bekannte Domain → unbekannt", () => {
    expect(ab({ ersteUnterhaltungKanal: "email", ersteMailAbsender: "max@web.de" })).toEqual({ herkunft: "unbekannt", sicherheit: "offen" });
  });
  it("nichts bekannt → unbekannt, offen", () => {
    expect(ab({})).toEqual({ herkunft: "unbekannt", sicherheit: "offen" });
  });
});

describe("Kanal", () => {
  const k = (e: Partial<HerkunftEingabe>) => kanalAbleiten({ ...LEER, ...e });
  it("aus dem Feld, sonst aus der ersten Unterhaltung", () => {
    expect(k({ quelleTitel: "WhatsApp" })).toBe("whatsapp");
    expect(k({ quelleTitel: "Telefon", ersteUnterhaltungKanal: "email" })).toBe("telefon");
    expect(k({ quelleTitel: "Website-Formular" })).toBe("formular");
    expect(k({ quelleTitel: "Kleinanzeigen", ersteUnterhaltungKanal: "email", ersteMailAbsender: "x@mail.kleinanzeigen.de" })).toBe("mail");
    expect(k({ ersteUnterhaltungKanal: "whatsapp" })).toBe("whatsapp");
    expect(k({ ersteUnterhaltungKanal: "sms" })).toBe("telefon");
    expect(k({ ersteUnterhaltungKanal: "email", ersteMailAbsender: "noreply@formspree.io" })).toBe("formular");
    expect(k({})).toBeNull();
  });
});

describe("Stufen je Auftrag", () => {
  const LEERE_STUFE: StufenEingabe = { kategorie: null, hatKalkulation: false, hatBesichtigung: false, hatAngebot: false, verlaufAngebot: false };
  const s = (e: Partial<StufenEingabe>) => stufenAbleiten({ ...LEERE_STUFE, ...e });
  it("neue Anfrage ohne Signale: nichts", () => {
    expect(s({ kategorie: "open_new" })).toEqual({ qualifiziert: false, angebot: false, gewonnen: false, durchgefuehrt: false });
  });
  it("Kalkulation oder Besichtigung: qualifiziert", () => {
    expect(s({ hatKalkulation: true }).qualifiziert).toBe(true);
    expect(s({ hatBesichtigung: true })).toEqual({ qualifiziert: true, angebot: false, gewonnen: false, durchgefuehrt: false });
  });
  it("Angebot über Kategorie, Tabelle oder Verlauf, auch bei verloren", () => {
    expect(s({ kategorie: "quoted" })).toEqual({ qualifiziert: true, angebot: true, gewonnen: false, durchgefuehrt: false });
    expect(s({ kategorie: "lost", hatAngebot: true }).angebot).toBe(true);
    expect(s({ kategorie: "lost", verlaufAngebot: true }).angebot).toBe(true);
    expect(s({ kategorie: "lost" }).angebot).toBe(false);
  });
  it("gewonnen und durchgeführt", () => {
    expect(s({ kategorie: "booked" })).toEqual({ qualifiziert: true, angebot: true, gewonnen: true, durchgefuehrt: false });
    expect(s({ kategorie: "done_unpaid" })).toEqual({ qualifiziert: true, angebot: true, gewonnen: true, durchgefuehrt: true });
    expect(s({ kategorie: "paid" }).durchgefuehrt).toBe(true);
  });
  it("Trichter wird nie breiter (alle Kombinationen)", () => {
    const kat = [null, "open_new", "open_engaged", "quoted", "booked", "done_unpaid", "paid", "lost", "kein_lead"] as const;
    for (const kategorie of kat) {
      for (let m = 0; m < 16; m += 1) {
        const r = s({ kategorie, hatKalkulation: !!(m & 1), hatBesichtigung: !!(m & 2), hatAngebot: !!(m & 4), verlaufAngebot: !!(m & 8) });
        if (r.durchgefuehrt) expect(r.gewonnen).toBe(true);
        if (r.gewonnen) expect(r.angebot).toBe(true);
        if (r.angebot) expect(r.qualifiziert).toBe(true);
      }
    }
  });
});

describe("Zeiträume", () => {
  it("prüft URL-Werte", () => {
    for (const z of ["30t", "90t", "12m", "jahr"]) expect(zeitraumPruefen(z)).toBe(z);
    for (const x of ["7t", "", null, "Jahr"]) expect(zeitraumPruefen(x)).toBeNull();
  });
  it("30 und 90 Tage, direkt davor gleich lang", () => {
    expect(zeitraumGrenzen("30t", "2026-12-11")).toEqual({ von: "2026-11-12", bis: "2026-12-11", vorVon: "2026-10-13", vorBis: "2026-11-11", tage: 30 });
    expect(zeitraumGrenzen("90t", "2026-03-01")).toEqual({ von: "2025-12-02", bis: "2026-03-01", vorVon: "2025-09-03", vorBis: "2025-12-01", tage: 90 });
  });
  it("12 Monate", () => {
    expect(zeitraumGrenzen("12m", "2026-12-11")).toEqual({ von: "2025-12-12", bis: "2026-12-11", vorVon: "2024-12-12", vorBis: "2025-12-11", tage: 365 });
  });
  it("dieses Jahr gegen gleichen Zeitraum im Vorjahr", () => {
    expect(zeitraumGrenzen("jahr", "2026-12-11")).toEqual({ von: "2026-01-01", bis: "2026-12-11", vorVon: "2025-01-01", vorBis: "2025-12-11", tage: 345 });
    expect(zeitraumGrenzen("jahr", "2028-02-29").vorBis).toBe("2027-02-28");
    expect(zeitraumGrenzen("jahr", "2026-01-01")).toMatchObject({ von: "2026-01-01", vorVon: "2025-01-01", vorBis: "2025-01-01", tage: 1 });
  });
});

// ─── Zählen ─────────────────────────────────────────────────────────────────

let n = 0;
function auftrag(o: Partial<UqAuftrag> = {}): UqAuftrag {
  n += 1;
  return {
    id: `d${n}`,
    name: `Kunde ${n}`,
    stufe: "Neue Anfrage",
    angelegtTag: "2026-11-01",
    firmaId: null,
    herkunft: "unbekannt",
    sicherheit: "offen",
    kanal: null,
    qualifiziert: false,
    angebot: false,
    gewonnen: false,
    durchgefuehrt: false,
    auftragCent: null,
    kostenCent: null,
    kostenUnvollstaendig: false,
    ...o,
  };
}
const durch = (cent: number | null, kosten: number | null, o: Partial<UqAuftrag> = {}) =>
  auftrag({ qualifiziert: true, angebot: true, gewonnen: true, durchgefuehrt: true, auftragCent: cent, kostenCent: kosten, ...o });

describe("kennzahlen", () => {
  it("leere Kohorte", () => {
    expect(kennzahlen([])).toEqual({
      anfragen: 0, qualifiziert: 0, angebote: 0, auftraege: 0, abschlussquoteProzent: null, umsatzCent: 0, ohneBetrag: 0,
      schnittJeAuftragCent: null, durchgefuehrt: 0, durchgefuehrtMitBetrag: 0, durchgefuehrtUmsatzCent: 0, durchgefuehrtOhneBetrag: 0, kostenCent: 0, gewinnCent: null,
      margeProzent: null, kostenUnvollstaendig: 0, vermutet: 0, offen: 0,
    });
  });
  it("Trichter, Umsatz, Gewinn und Marge", () => {
    const k = kennzahlen([
      auftrag(),
      auftrag({ qualifiziert: true }),
      auftrag({ qualifiziert: true, angebot: true, sicherheit: "vermutet" }),
      auftrag({ qualifiziert: true, angebot: true, gewonnen: true, auftragCent: 50_000, sicherheit: "belegt" }),
      auftrag({ qualifiziert: true, angebot: true, gewonnen: true, auftragCent: null }),
      durch(100_000, 60_000),
      durch(200_000, 120_000, { kostenUnvollstaendig: true }),
      durch(null, 10_000),
    ]);
    expect(k).toMatchObject({
      anfragen: 8,
      qualifiziert: 7,
      angebote: 6,
      auftraege: 5,
      abschlussquoteProzent: 63,
      umsatzCent: 350_000,
      ohneBetrag: 2,
      schnittJeAuftragCent: 116_667,
      durchgefuehrt: 3,
      durchgefuehrtMitBetrag: 2,
      durchgefuehrtUmsatzCent: 300_000,
      durchgefuehrtOhneBetrag: 1,
      kostenCent: 180_000,
      gewinnCent: 120_000,
      margeProzent: 40,
      kostenUnvollstaendig: 1,
      vermutet: 1,
      offen: 6,
    });
  });
  it("unvollständige Kosten zählen in Gewinn und Marge mit", () => {
    const k = kennzahlen([durch(100_000, 0, { kostenUnvollstaendig: true })]);
    expect(k).toMatchObject({ gewinnCent: 100_000, margeProzent: 100, kostenUnvollstaendig: 1 });
  });
  it("Verlust ergibt negative Marge", () => {
    expect(kennzahlen([durch(10_000, 15_000)])).toMatchObject({ gewinnCent: -5_000, margeProzent: -50 });
  });
  it("Schnitt je Auftrag nur über gewonnene Aufträge mit Betrag", () => {
    expect(kennzahlen([durch(100_000, 0), durch(200_000, 0), durch(null, 0), auftrag({ qualifiziert: true })]).schnittJeAuftragCent).toBe(150_000);
    expect(kennzahlen([durch(null, 0)]).schnittJeAuftragCent).toBeNull();
    expect(kennzahlen([auftrag()]).schnittJeAuftragCent).toBeNull();
  });
  it("nur Durchgeführte ohne Betrag: kein Gewinn, Anzahl ohne Betrag", () => {
    expect(kennzahlen([durch(null, 5_000)])).toMatchObject({
      durchgefuehrt: 1, durchgefuehrtMitBetrag: 0, durchgefuehrtOhneBetrag: 1, gewinnCent: null, margeProzent: null, ohneBetrag: 1,
    });
  });
  it("ohne Lohn: jeder durchgeführte Auftrag ohne Personalkosten, auch ohne Betrag", () => {
    const liste = [
      durch(100_000, 0, { kostenUnvollstaendig: true }),
      durch(null, 0, { kostenUnvollstaendig: true }),
      durch(50_000, 20_000),
      // Nicht durchgeführt: das Flag allein zählt nicht.
      auftrag({ qualifiziert: true, angebot: true, gewonnen: true, auftragCent: 10_000, kostenUnvollstaendig: true }),
    ];
    expect(liste.map(ohneLohn)).toEqual([true, true, false, false]);
    expect(kennzahlen(liste).kostenUnvollstaendig).toBe(liste.filter(ohneLohn).length);
    expect(kennzahlen(liste).kostenUnvollstaendig).toBe(2);
  });
  it("Trichter bleibt monoton bei widersprüchlichen Flags", () => {
    const k = kennzahlen([auftrag({ durchgefuehrt: true, auftragCent: 100 }), auftrag({ gewonnen: true })]);
    expect(k).toMatchObject({ anfragen: 2, qualifiziert: 2, angebote: 2, auftraege: 2, durchgefuehrt: 1 });
  });
});

describe("je Herkunft, Filter, Sortierung", () => {
  const liste = [
    auftrag({ herkunft: "kleinanzeigen", angelegtTag: "2026-11-02" }),
    auftrag({ herkunft: "kleinanzeigen", angelegtTag: "2026-11-05" }),
    durch(80_000, 30_000, { herkunft: "kleinanzeigen", angelegtTag: "2026-11-03" }),
    durch(300_000, 100_000, { herkunft: "empfehlung" }),
    auftrag({ herkunft: "google_suche" }),
  ];
  it("Zeilen in fester Reihenfolge, leere fehlen, Anteile", () => {
    const z = jeHerkunft(liste);
    expect(z.map((x) => x.herkunft)).toEqual(["google_suche", "kleinanzeigen", "empfehlung"]);
    expect(z.map((x) => x.anteilProzent)).toEqual([20, 60, 20]);
    expect(z[1]).toMatchObject({ label: "Kleinanzeigen", anfragen: 3, auftraege: 1, umsatzCent: 80_000, gewinnCent: 50_000, abschlussquoteProzent: 33 });
  });
  it("Summe der Zeilen = Gesamtzahl", () => {
    const z = jeHerkunft(liste);
    expect(z.reduce((s, x) => s + x.anfragen, 0)).toBe(kennzahlen(liste).anfragen);
    expect(z.reduce((s, x) => s + x.umsatzCent, 0)).toBe(kennzahlen(liste).umsatzCent);
  });
  it("sortiert nach Anfragen oder Umsatz", () => {
    expect(zeilenSortieren(jeHerkunft(liste)).map((x) => x.herkunft)).toEqual(["kleinanzeigen", "google_suche", "empfehlung"]);
    expect(zeilenSortieren(jeHerkunft(liste), "umsatz").map((x) => x.herkunft)).toEqual(["empfehlung", "kleinanzeigen", "google_suche"]);
  });
  it("Filter und Aufklappliste", () => {
    expect(nachHerkunft(liste, null)).toHaveLength(5);
    expect(nachHerkunft(liste, "kleinanzeigen")).toHaveLength(3);
    expect(nachHerkunft(liste, "tiktok")).toEqual([]);
    expect(auftraegeDerHerkunft(liste, "kleinanzeigen").map((a) => a.angelegtTag)).toEqual(["2026-11-05", "2026-11-03", "2026-11-02"]);
  });
});

describe("Vergleich", () => {
  it("Prozent bei Anzahlen und Beträgen, Punkte bei Quoten", () => {
    const jetzt = kennzahlen([durch(150_000, 50_000), auftrag(), auftrag(), auftrag()]);
    const vorher = kennzahlen([durch(100_000, 50_000), auftrag()]);
    const v = vergleich(jetzt, vorher);
    expect(v.anfragen).toEqual({ wert: 4, vorher: 2, differenz: 2, aenderungProzent: 100, richtung: "hoch", art: "prozent" });
    expect(v.auftraege).toMatchObject({ differenz: 0, aenderungProzent: 0, richtung: "gleich" });
    expect(v.abschlussquoteProzent).toEqual({ wert: 25, vorher: 50, differenz: -25, aenderungProzent: null, richtung: "runter", art: "punkte" });
    expect(v.umsatzCent).toMatchObject({ aenderungProzent: 50, richtung: "hoch" });
    expect(v.gewinnCent).toMatchObject({ wert: 100_000, vorher: 50_000, aenderungProzent: 100 });
    expect(v.margeProzent).toMatchObject({ wert: 67, vorher: 50, differenz: 17, art: "punkte" });
  });
  it("ohne Vorwert: keine Prozentänderung, Richtung trotzdem", () => {
    const v = vergleich(kennzahlen([auftrag()]), kennzahlen([]));
    expect(v.anfragen).toMatchObject({ wert: 1, vorher: 0, aenderungProzent: null, richtung: "hoch" });
    expect(v.abschlussquoteProzent).toMatchObject({ wert: 0, vorher: null, richtung: null, differenz: null });
    expect(v.gewinnCent).toMatchObject({ wert: null, vorher: null, richtung: null });
  });
  it("negativer Vorwert: Änderung über den Betrag", () => {
    const v = vergleich(kennzahlen([durch(10_000, 5_000)]), kennzahlen([durch(10_000, 20_000)]));
    expect(v.gewinnCent).toMatchObject({ wert: 5_000, vorher: -10_000, differenz: 15_000, aenderungProzent: 150, richtung: "hoch" });
  });
});

describe("ansichtBauen", () => {
  const antwort = {
    auftraege: [durch(100_000, 40_000, { herkunft: "empfehlung" }), auftrag({ herkunft: "kleinanzeigen" }), auftrag({ herkunft: "kleinanzeigen" })],
    vorher: [auftrag({ herkunft: "kleinanzeigen" }), durch(50_000, 10_000, { herkunft: "empfehlung" })],
    werbekostenCent: 12_345,
    vorherWerbekostenCent: 1_000,
  };
  it("ohne Filter: alle Quellen", () => {
    const a = ansichtBauen(antwort, null);
    expect(a.kennzahlen.anfragen).toBe(3);
    expect(a.vorher.anfragen).toBe(2);
    expect(a.zeilen.map((z) => z.herkunft)).toEqual(["kleinanzeigen", "empfehlung"]);
    expect(a.fluss.map((z) => z.herkunft)).toEqual(["kleinanzeigen", "empfehlung"]);
    expect(ansichtBauen(antwort, null, "umsatz").zeilen.map((z) => z.herkunft)).toEqual(["empfehlung", "kleinanzeigen"]);
    expect(ansichtBauen(antwort, null, "umsatz").fluss.map((z) => z.herkunft)).toEqual(["kleinanzeigen", "empfehlung"]);
    expect(a.summe).toEqual(a.kennzahlen);
    expect(a.werbekostenCent).toBe(12_345);
  });
  it("mit Filter: Kacheln, Vergleich und Zeilen nur dieser Herkunft, Anteil gegen alle", () => {
    const a = ansichtBauen(antwort, "kleinanzeigen");
    expect(a.herkunft).toBe("kleinanzeigen");
    expect(a.kennzahlen.anfragen).toBe(2);
    expect(a.vorher.anfragen).toBe(1);
    expect(a.vergleich.anfragen.aenderungProzent).toBe(100);
    expect(a.zeilen).toHaveLength(1);
    expect(a.zeilen[0].anteilProzent).toBe(67);
    expect(a.werbekostenCent).toBe(12_345);
  });
  it("leere Antwort", () => {
    const a = ansichtBauen({ auftraege: [], vorher: [], werbekostenCent: 0, vorherWerbekostenCent: 0 }, null);
    expect(a.zeilen).toEqual([]);
    expect(a.kennzahlen.abschlussquoteProzent).toBeNull();
    expect(a.vergleich.anfragen.richtung).toBe("gleich");
  });
});
