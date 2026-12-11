/**
 * Umsatz & Quellen (Teil A): reine Logik, keine Datenbank, kein Netz.
 * Darf in Client-Komponenten importiert werden.
 *
 * - Herkunft ableiten (`herkunftAbleiten`, `kanalAbleiten`, `webHerkunftAusLabel`)
 * - Stufen je Auftrag (`stufenAbleiten`)
 * - Zeiträume (`zeitraumGrenzen`)
 * - Zählen und Vergleichen (`kennzahlen`, `jeHerkunft`, `vergleich`, `ansichtBauen`)
 *
 * Die Oberfläche rechnet nichts selbst: alle Zahlen, Anteile, Quoten und
 * Vergleiche kommen aus diesen Funktionen.
 */
import { sourceFromMovingLeadPayload } from "@/lib/deal-source";
import type { StageCategory } from "@/lib/wartet";

// ─── Herkunft, Sicherheit, Kanal ────────────────────────────────────────────

/** Feste Liste, in dieser Reihenfolge angezeigt. */
export const HERKUNFT_SCHLUESSEL = [
  "google_suche",
  "google_maps",
  "google_ads",
  "website",
  "kleinanzeigen",
  "immoscout24",
  "moebeltransport24",
  "check24",
  "elf880",
  "empfehlung",
  "instagram",
  "tiktok",
  "sonstiges",
  "direkt",
  "unbekannt",
] as const;
export type HerkunftSchluessel = (typeof HERKUNFT_SCHLUESSEL)[number];

export const HERKUNFT_LABEL: Record<HerkunftSchluessel, string> = {
  google_suche: "Google Suche",
  google_maps: "Google Maps",
  google_ads: "Google Ads",
  website: "Website",
  kleinanzeigen: "Kleinanzeigen",
  immoscout24: "ImmoScout24",
  moebeltransport24: "Möbeltransport24",
  check24: "Check24",
  elf880: "11880",
  empfehlung: "Empfehlung",
  instagram: "Instagram",
  tiktok: "TikTok",
  sonstiges: "Sonstiges",
  direkt: "Direkt (Anruf/WhatsApp), Herkunft unbekannt",
  unbekannt: "Ohne Quelle",
};

/** Prüft einen Wert aus der URL (`?quelle=`); sonst null. */
export function herkunftPruefen(roh: unknown): HerkunftSchluessel | null {
  return typeof roh === "string" && (HERKUNFT_SCHLUESSEL as readonly string[]).includes(roh)
    ? (roh as HerkunftSchluessel)
    : null;
}

export const SICHERHEITEN = ["belegt", "vermutet", "offen"] as const;
export type Sicherheit = (typeof SICHERHEITEN)[number];

export const SICHERHEIT_LABEL: Record<Sicherheit, string> = {
  belegt: "Belegt",
  vermutet: "Vermutet",
  offen: "Offen",
};

/** Wie sich der Kunde gemeldet hat. Nur Zusatzangabe, der Trichter läuft über die Herkunft. */
export const KANAELE = ["whatsapp", "telefon", "mail", "formular"] as const;
export type Kanal = (typeof KANAELE)[number];

export const KANAL_LABEL: Record<Kanal, string> = {
  whatsapp: "WhatsApp",
  telefon: "Telefon",
  mail: "E-Mail",
  formular: "Formular",
};

/** `channel_accounts.channel_type`. */
export type KanalTyp = "email" | "whatsapp" | "sms";

/** Alles, was die Herkunft eines Auftrags bestimmt. Wird nur gelesen, nie geschrieben. */
export interface HerkunftEingabe {
  /** Titel der gewählten Option von `source_channel` (nicht die ID); null ohne Auswahl. */
  quelleTitel: string | null;
  /** `moving_lead_payload.source` (roh; erkannt über `herkunftAusPayload`). */
  payloadSource: string | null;
  /** `from_address` der ersten eingehenden Mail einer mit dem Auftrag verknüpften Unterhaltung (Kanal E-Mail). */
  ersteMailAbsender: string | null;
  /** Kanal der ersten mit dem Auftrag verknüpften Unterhaltung. */
  ersteUnterhaltungKanal: KanalTyp | null;
  /**
   * Schritt 3b: Herkunft aus der Website-Zuordnung (von Hand verknüpfter Besuch
   * oder Anfrage-Nr.), schon über `webHerkunftAusLabel` übersetzt. Null ohne Treffer.
   */
  webHerkunft?: HerkunftSchluessel | null;
}

export interface HerkunftErgebnis {
  herkunft: HerkunftSchluessel;
  sicherheit: Sicherheit;
}

const norm = (v: string | null | undefined): string => (v ?? "").trim().toLowerCase();

/**
 * Titel von `source_channel` (klein, getrimmt) → Herkunft. WhatsApp und Telefon sind Kanäle, keine Herkunft.
 * `Map` statt Objekt: Titel wie „constructor“ oder „__proto__“ dürfen nichts aus dem Prototyp treffen.
 */
const TITEL_HERKUNFT: ReadonlyMap<string, HerkunftSchluessel> = new Map<string, HerkunftSchluessel>([
  ["kleinanzeigen", "kleinanzeigen"],
  ["immoscout24 / umzugsfirmen-check", "immoscout24"],
  ["immoscout24", "immoscout24"],
  ["empfehlung", "empfehlung"],
  ["google-profil (gbp)", "google_maps"],
  ["google maps", "google_maps"],
  ["website-formular", "website"],
  ["website", "website"],
  ["sonstiges", "sonstiges"],
  ["google suche", "google_suche"],
  ["google ads", "google_ads"],
  ["möbeltransport24", "moebeltransport24"],
  ["moebeltransport24", "moebeltransport24"],
  ["check24", "check24"],
  ["11880", "elf880"],
  ["instagram", "instagram"],
  ["tiktok", "tiktok"],
]);

/** Titel, die einen Kanal nennen und keine Herkunft. */
const KANAL_TITEL: ReadonlyMap<string, Kanal> = new Map<string, Kanal>([
  ["whatsapp", "whatsapp"],
  ["telefon", "telefon"],
]);

/**
 * Herkunft aus dem Titel von `source_channel`. Unbekannte, nicht leere Titel
 * (eigene Optionen) zählen als `sonstiges`; WhatsApp und Telefon und leere
 * Titel ergeben null.
 */
export function herkunftAusTitel(titel: string | null): HerkunftSchluessel | null {
  const t = norm(titel);
  if (!t || KANAL_TITEL.has(t)) return null;
  return TITEL_HERKUNFT.get(t) ?? "sonstiges";
}

/**
 * Herkunft aus `moving_lead_payload.source` über die Erkenner aus
 * `lib/deal-source.ts` (is24/umzugsfirmen-check, Google-Profil, Website-Varianten).
 * Null, wenn der Wert nichts Eindeutiges sagt.
 */
export function herkunftAusPayload(source: string | null): HerkunftSchluessel | null {
  if (!norm(source)) return null;
  const titel = sourceFromMovingLeadPayload({ source });
  return titel ? herkunftAusTitel(titel) : null;
}

/**
 * Schwache Herkünfte: sagen nur „kam über die Website“ bzw. „etwas anderes“.
 * Eine genauere Herkunft aus Payload, Mail oder Website-Zuordnung gewinnt gegen sie.
 */
const SCHWACH: ReadonlySet<HerkunftSchluessel> = new Set<HerkunftSchluessel>(["website", "sonstiges"]);
const genau = (h: HerkunftSchluessel | null | undefined): h is HerkunftSchluessel => h != null && !SCHWACH.has(h);

/** Absender-Domain → Herkunft (Domain selbst oder Unterdomain). */
const MAIL_DOMAINS: readonly [string, HerkunftSchluessel][] = [
  ["mail.kleinanzeigen.de", "kleinanzeigen"],
  ["immobilienscout24.de", "immoscout24"],
  ["moebeltransport24.de", "moebeltransport24"],
  ["check24.de", "check24"],
  ["11880.com", "elf880"],
  ["formspree.io", "website"],
];

/** Domain aus `name <a@b.de>` oder `a@b.de`, klein; sonst null. */
export function mailDomain(absender: string | null): string | null {
  const t = norm(absender);
  if (!t) return null;
  const spitz = /<([^>]*)>/.exec(t);
  const adresse = (spitz ? spitz[1] : t).trim();
  const at = adresse.lastIndexOf("@");
  if (at < 0) return null;
  const domain = adresse.slice(at + 1).replace(/[>\s.]+$/, "").trim();
  return domain || null;
}

/** Herkunft aus dem Absender einer Mail; null, wenn die Domain keine bekannte ist. */
export function herkunftAusMail(absender: string | null): HerkunftSchluessel | null {
  const d = mailDomain(absender);
  if (!d) return null;
  for (const [suffix, h] of MAIL_DOMAINS) {
    if (d === suffix || d.endsWith(`.${suffix}`)) return h;
  }
  return null;
}

/**
 * Website-Herkunft (`erstquelle`/`quelle` aus `attributeDeals`) → Herkunft.
 * Alles Unbekannte (auch `intern`, `direkt`, `unbekannt`) heißt nur: kam über die Website.
 */
export function webHerkunftAusLabel(label: string | null | undefined): HerkunftSchluessel {
  const t = norm(label);
  if (t === "google_ads") return "google_ads";
  if (t === "google_unternehmensprofil" || t === "google_maps") return "google_maps";
  if (t === "google_organisch") return "google_suche";
  if (t.includes("instagram") || t.includes("facebook")) return "instagram";
  if (t.includes("tiktok")) return "tiktok";
  return "website";
}

/**
 * Herkunft eines Auftrags. Erst die genauen Treffer, erster gewinnt:
 *  1. `source_channel` (Titel), `belegt`. WhatsApp und Telefon: weiter.
 *  2. `moving_lead_payload.source` (Erkenner aus `deal-source.ts`), `belegt`.
 *  3. Absender-Domain der ersten eingehenden Mail, `vermutet`.
 *  3b. Website-Zuordnung (`webHerkunft`), `belegt`.
 * Ergeben 1 bis 3 nur eine schwache Herkunft (`website`, `sonstiges`, auch
 * eigene unbekannte Titel), zählt sie erst, wenn keine Quelle etwas Genaueres
 * weiß; dann in derselben Reihenfolge. Eine Website-Herkunft aus der
 * Formspree-Mail wird `belegt`, wenn die Website-Zuordnung den Besuch kennt.
 *  4. `source_channel` WhatsApp/Telefon oder erste Unterhaltung WhatsApp/SMS: `direkt`, `offen`.
 *  5. `unbekannt`, `offen`.
 */
export function herkunftAbleiten(e: HerkunftEingabe): HerkunftErgebnis {
  const web = e.webHerkunft ?? null;
  const ausTitel = herkunftAusTitel(e.quelleTitel);
  const ausPayload = herkunftAusPayload(e.payloadSource);
  const ausMail = herkunftAusMail(e.ersteMailAbsender);

  if (genau(ausTitel)) return { herkunft: ausTitel, sicherheit: "belegt" };
  if (genau(ausPayload)) return { herkunft: ausPayload, sicherheit: "belegt" };
  if (genau(ausMail)) return { herkunft: ausMail, sicherheit: "vermutet" };
  if (genau(web)) return { herkunft: web, sicherheit: "belegt" };

  if (ausTitel) return { herkunft: ausTitel, sicherheit: "belegt" };
  if (ausPayload) return { herkunft: ausPayload, sicherheit: "belegt" };
  if (ausMail) return { herkunft: ausMail, sicherheit: web ? "belegt" : "vermutet" };
  if (web) return { herkunft: web, sicherheit: "belegt" };
  if (KANAL_TITEL.has(norm(e.quelleTitel)) || e.ersteUnterhaltungKanal === "whatsapp" || e.ersteUnterhaltungKanal === "sms") {
    return { herkunft: "direkt", sicherheit: "offen" };
  }
  return { herkunft: "unbekannt", sicherheit: "offen" };
}

/**
 * Braucht dieser Auftrag die Website-Zuordnung überhaupt? Nur wenn die Herkunft
 * ohne sie schwach (`website`, `sonstiges`), `direkt` oder `unbekannt` wäre;
 * sonst ändert sie nichts. So fragt der Dienst PostHog nur für wenige Aufträge.
 */
export function brauchtWebHerkunft(e: HerkunftEingabe): boolean {
  const ohne = herkunftAbleiten({ ...e, webHerkunft: null }).herkunft;
  return !genau(ohne) || ohne === "direkt" || ohne === "unbekannt";
}

/**
 * Kanal: `source_channel` WhatsApp/Telefon/Website-Formular, sonst der Kanal
 * der ersten verknüpften Unterhaltung (Mail über Formspree = Formular, SMS = Telefon).
 */
export function kanalAbleiten(e: HerkunftEingabe): Kanal | null {
  const t = norm(e.quelleTitel);
  const ausTitel = KANAL_TITEL.get(t);
  if (ausTitel) return ausTitel;
  if (t === "website-formular") return "formular";
  switch (e.ersteUnterhaltungKanal) {
    case "whatsapp":
      return "whatsapp";
    case "sms":
      return "telefon";
    case "email":
      return herkunftAusMail(e.ersteMailAbsender) === "website" ? "formular" : "mail";
    default:
      return null;
  }
}

// ─── Stufen je Auftrag ──────────────────────────────────────────────────────

export const KATEGORIEN_ANGEBOT: readonly StageCategory[] = ["quoted", "booked", "done_unpaid", "paid"];
export const KATEGORIEN_GEWONNEN: readonly StageCategory[] = ["booked", "done_unpaid", "paid"];
export const KATEGORIEN_DURCHGEFUEHRT: readonly StageCategory[] = ["done_unpaid", "paid"];

export interface StufenEingabe {
  kategorie: StageCategory | null;
  /**
   * Eine Kalkulationsversion (`deal_calculation_versions`, jeder Status) ist
   * vorhanden: jemand hat die Kalkulation geöffnet oder ein Angebot daraus
   * gemacht. Der Maschinen-Zwischenspeicher `deal_calculations` zählt nicht.
   */
  hatKalkulation: boolean;
  /** Besichtigungstermin eingetragen. */
  hatBesichtigung: boolean;
  /** Zeile in `quotations`, gesendete Kalkulationsversion oder gespeicherter KV. */
  hatAngebot: boolean;
  /** Verlauf: eine Stufe der Kategorie quoted oder weiter wurde je erreicht. */
  verlaufAngebot: boolean;
}

export interface Stufen {
  qualifiziert: boolean;
  angebot: boolean;
  gewonnen: boolean;
  durchgefuehrt: boolean;
}

/** Jede Stufe schließt die vorige ein: durchgeführt ⊂ gewonnen ⊂ angebot ⊂ qualifiziert. */
export function stufenAbleiten(e: StufenEingabe): Stufen {
  const k = e.kategorie;
  const durchgefuehrt = k != null && KATEGORIEN_DURCHGEFUEHRT.includes(k);
  const gewonnen = durchgefuehrt || (k != null && KATEGORIEN_GEWONNEN.includes(k));
  const angebot = gewonnen || (k != null && KATEGORIEN_ANGEBOT.includes(k)) || e.hatAngebot || e.verlaufAngebot;
  const qualifiziert = angebot || e.hatKalkulation || e.hatBesichtigung;
  return { qualifiziert, angebot, gewonnen, durchgefuehrt };
}

// ─── Aufträge der Kohorte ───────────────────────────────────────────────────

/** Was zum Zählen reicht (auch für den Vorzeitraum). */
export interface UqAuftragBasis extends Stufen {
  id: string;
  /** `records.created_at` als Berliner Tag. */
  angelegtTag: string;
  firmaId: string | null;
  herkunft: HerkunftSchluessel;
  sicherheit: Sicherheit;
  kanal: Kanal | null;
  /** Auftragswert wie `auftragCent` der Übersicht (Rechnung, sonst Annahme, sonst Festpreis); brutto. */
  auftragCent: number | null;
  /** Nur bei durchgeführten Aufträgen: Ausgaben am Auftrag plus Personalkosten; sonst null. */
  kostenCent: number | null;
  /** Durchgeführt, aber ohne jede Personalkosten. Zählt trotzdem mit. */
  kostenUnvollstaendig: boolean;
}

/** Ein Auftrag des gewählten Zeitraums, mit Name und Stufe für die Aufklappliste. */
export interface UqAuftrag extends UqAuftragBasis {
  name: string | null;
  /** Titel der aktuellen Stufe. */
  stufe: string | null;
}

// ─── Zeiträume ──────────────────────────────────────────────────────────────

export const ZEITRAEUME = ["30t", "90t", "12m", "jahr"] as const;
export type Zeitraum = (typeof ZEITRAEUME)[number];
export const ZEITRAUM_STANDARD: Zeitraum = "90t";

export const ZEITRAUM_LABEL: Record<Zeitraum, string> = {
  "30t": "30 Tage",
  "90t": "90 Tage",
  "12m": "12 Monate",
  jahr: "Dieses Jahr",
};

/** Wert aus der URL (`?zeitraum=`), sonst null. */
export function zeitraumPruefen(roh: unknown): Zeitraum | null {
  return typeof roh === "string" && (ZEITRAEUME as readonly string[]).includes(roh) ? (roh as Zeitraum) : null;
}

export interface ZeitraumGrenzen {
  /** Berliner Tage `YYYY-MM-DD`, beide einschließlich. */
  von: string;
  bis: string;
  vorVon: string;
  vorBis: string;
  /** Länge des Zeitraums in Tagen. */
  tage: number;
}

const TAG_MS = 86_400_000;
const tagMs = (tag: string) => Date.parse(`${tag}T00:00:00Z`);
const tagAus = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Tag plus `n` Tage (auch negativ). */
export const tagPlus = (tag: string, n: number): string => tagAus(tagMs(tag) + n * TAG_MS);

/** Gleicher Tag `n` Monate früher; gibt es den Tag nicht (31., 29.2.), der letzte des Monats. */
function monateZurueck(tag: string, n: number): string {
  const [j, m, t] = tag.split("-").map(Number);
  const letzter = new Date(Date.UTC(j, m - 1 - n + 1, 0)).getUTCDate();
  return tagAus(Date.UTC(j, m - 1 - n, Math.min(t, letzter)));
}

/**
 * Zeitraum bis einschließlich `heute` (Berliner Tag) und der Vergleichszeitraum:
 * - 30t/90t: die letzten 30/90 Tage, davor die 30/90 Tage direkt davor.
 * - 12m: die letzten 12 Monate (Tag nach dem gleichen Tag des Vorjahres bis heute), davor die 12 Monate davor.
 * - jahr: 1. Januar bis heute, davor 1. Januar bis zum gleichen Tag des Vorjahres
 *   (gleich lang, Saison passt; der 29.2. wird zum 28.2.).
 */
export function zeitraumGrenzen(z: Zeitraum, heute: string): ZeitraumGrenzen {
  const tage = (von: string, bis: string) => Math.round((tagMs(bis) - tagMs(von)) / TAG_MS) + 1;
  if (z === "jahr") {
    const j = Number(heute.slice(0, 4));
    const von = `${j}-01-01`;
    return { von, bis: heute, vorVon: `${j - 1}-01-01`, vorBis: monateZurueck(heute, 12), tage: tage(von, heute) };
  }
  if (z === "12m") {
    const von = tagPlus(monateZurueck(heute, 12), 1);
    const vorBis = tagPlus(von, -1);
    return { von, bis: heute, vorVon: tagPlus(monateZurueck(vorBis, 12), 1), vorBis, tage: tage(von, heute) };
  }
  const n = z === "30t" ? 30 : 90;
  const von = tagPlus(heute, -(n - 1));
  const vorBis = tagPlus(von, -1);
  return { von, bis: heute, vorVon: tagPlus(vorBis, -(n - 1)), vorBis, tage: n };
}

/** Liegt `tag` in `[von, bis]`? */
export const imZeitraum = (tag: string, von: string, bis: string): boolean => tag >= von && tag <= bis;

// ─── Zählen ─────────────────────────────────────────────────────────────────

/** Ganze Prozent `teil / ganzes`; null, wenn `ganzes` 0 ist. */
export function prozent(teil: number, ganzes: number): number | null {
  return ganzes > 0 ? Math.round((teil / ganzes) * 100) : null;
}

export interface Kennzahlen {
  anfragen: number;
  qualifiziert: number;
  angebote: number;
  /** Gewonnene Aufträge. */
  auftraege: number;
  /** Ganze Prozent Aufträge ÷ Anfragen; null ohne Anfrage. */
  abschlussquoteProzent: number | null;
  /** Summe Auftragswert der gewonnenen Aufträge mit Betrag (brutto). */
  umsatzCent: number;
  /** Gewonnene ohne Betrag (Stunden-KV ohne Rechnung, kein Angebot). */
  ohneBetrag: number;
  /** Umsatz ÷ gewonnene Aufträge mit Betrag, auf ganze Cent gerundet; null ohne solche. */
  schnittJeAuftragCent: number | null;
  /** Durchgeführte Aufträge (Kategorie done_unpaid/paid). */
  durchgefuehrt: number;
  /** Durchgeführte mit Betrag: nur sie gehen in Gewinn und Marge ein. */
  durchgefuehrtMitBetrag: number;
  /** Auftragswert der durchgeführten mit Betrag (Basis der Marge). */
  durchgefuehrtUmsatzCent: number;
  kostenCent: number;
  /** Auftragswert − Kosten der durchgeführten mit Betrag; null, wenn es keinen gibt. */
  gewinnCent: number | null;
  /** Ganze Prozent Gewinn ÷ Auftragswert dieser Aufträge; null ohne Basis. */
  margeProzent: number | null;
  /** Durchgeführte ohne Betrag: fehlen in Gewinn und Marge. */
  durchgefuehrtOhneBetrag: number;
  /** Durchgeführte ohne Personalkosten (`ohneLohn`), mit oder ohne Betrag; Marke in der Oberfläche. */
  kostenUnvollstaendig: number;
  /** Aufträge mit Sicherheit `vermutet`. */
  vermutet: number;
  /** Aufträge mit Sicherheit `offen`. */
  offen: number;
}

/** Stufen so gelesen, dass der Trichter nie breiter wird, auch bei widersprüchlichen Eingaben. */
function stufenVon(a: Stufen): Stufen {
  const durchgefuehrt = a.durchgefuehrt;
  const gewonnen = a.gewonnen || durchgefuehrt;
  const angebot = a.angebot || gewonnen;
  return { durchgefuehrt, gewonnen, angebot, qualifiziert: a.qualifiziert || angebot };
}

/**
 * Durchgeführt, aber ohne Personalkosten: eine Regel für die Marke „ohne Lohn“ je
 * Zeile (Anzahl in `kennzahlen`) und je Auftrag in der Aufklappliste.
 */
export function ohneLohn(a: Pick<UqAuftragBasis, keyof Stufen | "kostenUnvollstaendig">): boolean {
  return stufenVon(a).durchgefuehrt && a.kostenUnvollstaendig;
}

export function kennzahlen(auftraege: readonly UqAuftragBasis[]): Kennzahlen {
  const k: Kennzahlen = {
    anfragen: 0,
    qualifiziert: 0,
    angebote: 0,
    auftraege: 0,
    abschlussquoteProzent: null,
    umsatzCent: 0,
    ohneBetrag: 0,
    schnittJeAuftragCent: null,
    durchgefuehrt: 0,
    durchgefuehrtMitBetrag: 0,
    durchgefuehrtUmsatzCent: 0,
    durchgefuehrtOhneBetrag: 0,
    kostenCent: 0,
    gewinnCent: null,
    margeProzent: null,
    kostenUnvollstaendig: 0,
    vermutet: 0,
    offen: 0,
  };
  for (const a of auftraege) {
    const s = stufenVon(a);
    k.anfragen += 1;
    if (a.sicherheit === "vermutet") k.vermutet += 1;
    if (a.sicherheit === "offen") k.offen += 1;
    if (s.qualifiziert) k.qualifiziert += 1;
    if (s.angebot) k.angebote += 1;
    if (!s.gewonnen) continue;
    k.auftraege += 1;
    if (a.auftragCent == null) k.ohneBetrag += 1;
    else k.umsatzCent += a.auftragCent;
    if (!s.durchgefuehrt) continue;
    k.durchgefuehrt += 1;
    if (ohneLohn(a)) k.kostenUnvollstaendig += 1;
    if (a.auftragCent == null) {
      k.durchgefuehrtOhneBetrag += 1;
      continue;
    }
    k.durchgefuehrtMitBetrag += 1;
    k.durchgefuehrtUmsatzCent += a.auftragCent;
    k.kostenCent += a.kostenCent ?? 0;
  }
  k.abschlussquoteProzent = prozent(k.auftraege, k.anfragen);
  const mitBetrag = k.auftraege - k.ohneBetrag;
  k.schnittJeAuftragCent = mitBetrag > 0 ? Math.round(k.umsatzCent / mitBetrag) : null;
  if (k.durchgefuehrtMitBetrag > 0) {
    k.gewinnCent = k.durchgefuehrtUmsatzCent - k.kostenCent;
    k.margeProzent = k.durchgefuehrtUmsatzCent !== 0 ? Math.round((k.gewinnCent / k.durchgefuehrtUmsatzCent) * 100) : null;
  }
  return k;
}

/** Nur Aufträge einer Herkunft; `null` = alle. */
export function nachHerkunft<T extends UqAuftragBasis>(auftraege: readonly T[], herkunft: HerkunftSchluessel | null): T[] {
  return herkunft === null ? [...auftraege] : auftraege.filter((a) => a.herkunft === herkunft);
}

export interface HerkunftZeile extends Kennzahlen {
  herkunft: HerkunftSchluessel;
  label: string;
  /** Ganze Prozent Anfragen dieser Herkunft ÷ alle Anfragen. */
  anteilProzent: number;
}

/**
 * Eine Zeile je Herkunft in fester Reihenfolge; Herkünfte ohne Anfrage fehlen.
 * `gesamtAnfragen` ist die Basis des Anteils (Standard: alle übergebenen Aufträge);
 * bei gesetztem Filter die Anfragen aller Quellen, damit der Anteil gleich bleibt.
 */
export function jeHerkunft(auftraege: readonly UqAuftragBasis[], gesamtAnfragen: number = auftraege.length): HerkunftZeile[] {
  const gesamt = gesamtAnfragen;
  return HERKUNFT_SCHLUESSEL.flatMap((h) => {
    const teil = auftraege.filter((a) => a.herkunft === h);
    if (teil.length === 0) return [];
    return [{ herkunft: h, label: HERKUNFT_LABEL[h], anteilProzent: prozent(teil.length, gesamt) ?? 0, ...kennzahlen(teil) }];
  });
}

export type Sortierung = "anfragen" | "umsatz";

/** Absteigend nach Anfragen (Standard) oder Umsatz; bei Gleichstand feste Reihenfolge. */
export function zeilenSortieren(zeilen: readonly HerkunftZeile[], nach: Sortierung = "anfragen"): HerkunftZeile[] {
  const rang = (h: HerkunftSchluessel) => HERKUNFT_SCHLUESSEL.indexOf(h);
  const wert = (z: HerkunftZeile) => (nach === "umsatz" ? z.umsatzCent : z.anfragen);
  return [...zeilen].sort((a, b) => wert(b) - wert(a) || rang(a.herkunft) - rang(b.herkunft));
}

/** Aufträge für die Aufklappliste einer Herkunft, neueste zuerst. */
export function auftraegeDerHerkunft(auftraege: readonly UqAuftrag[], herkunft: HerkunftSchluessel): UqAuftrag[] {
  return auftraege
    .filter((a) => a.herkunft === herkunft)
    .sort((a, b) => b.angelegtTag.localeCompare(a.angelegtTag) || a.id.localeCompare(b.id));
}

// ─── Vergleich mit dem Zeitraum davor ───────────────────────────────────────

export type Richtung = "hoch" | "runter" | "gleich";

export interface VergleichWert {
  wert: number | null;
  vorher: number | null;
  /** `wert − vorher` (bei Quoten in Prozentpunkten); null, wenn eine Seite fehlt. */
  differenz: number | null;
  /** Nur bei Anzahlen und Beträgen: ganze Prozent Änderung; null ohne Vorwert (0 oder fehlt). */
  aenderungProzent: number | null;
  richtung: Richtung | null;
  /** `prozent`: Änderung in Prozent; `punkte`: Änderung in Prozentpunkten. */
  art: "prozent" | "punkte";
}

function vergleichWert(wert: number | null, vorher: number | null, art: "prozent" | "punkte"): VergleichWert {
  if (wert == null || vorher == null) return { wert, vorher, differenz: null, aenderungProzent: null, richtung: null, art };
  const differenz = wert - vorher;
  const richtung: Richtung = differenz > 0 ? "hoch" : differenz < 0 ? "runter" : "gleich";
  const aenderungProzent = art === "prozent" && vorher !== 0 ? Math.round((differenz / Math.abs(vorher)) * 100) : null;
  return { wert, vorher, differenz, aenderungProzent, richtung, art };
}

export interface Vergleich {
  anfragen: VergleichWert;
  angebote: VergleichWert;
  auftraege: VergleichWert;
  abschlussquoteProzent: VergleichWert;
  umsatzCent: VergleichWert;
  gewinnCent: VergleichWert;
  margeProzent: VergleichWert;
}

/** Kacheln oben: Wert, Vorwert, Pfeil und Prozent bzw. Prozentpunkte. */
export function vergleich(jetzt: Kennzahlen, vorher: Kennzahlen): Vergleich {
  return {
    anfragen: vergleichWert(jetzt.anfragen, vorher.anfragen, "prozent"),
    angebote: vergleichWert(jetzt.angebote, vorher.angebote, "prozent"),
    auftraege: vergleichWert(jetzt.auftraege, vorher.auftraege, "prozent"),
    abschlussquoteProzent: vergleichWert(jetzt.abschlussquoteProzent, vorher.abschlussquoteProzent, "punkte"),
    umsatzCent: vergleichWert(jetzt.umsatzCent, vorher.umsatzCent, "prozent"),
    gewinnCent: vergleichWert(jetzt.gewinnCent, vorher.gewinnCent, "prozent"),
    margeProzent: vergleichWert(jetzt.margeProzent, vorher.margeProzent, "punkte"),
  };
}

// ─── API-Antwort und fertige Ansicht ────────────────────────────────────────

/** Ob die Website-Zuordnung (PostHog) in die Herkunft eingeflossen ist. */
export type WebDatenStand = "ok" | "nicht_verfuegbar";

/** `GET /api/v1/umsatz-quellen?zeitraum=&firma=`. */
export interface UmsatzQuellenAntwort {
  zeitraum: Zeitraum;
  /** `null` = alle Betriebsfirmen. */
  firma: string | null;
  firmen: { id: string; name: string }[];
  grenzen: ZeitraumGrenzen;
  /** Kohorte: im Zeitraum angelegte Aufträge (ohne Nicht-Leads), verdichtet. */
  auftraege: UqAuftrag[];
  /** Gleiche Regeln für den Vergleichszeitraum, ohne Name und Stufe. */
  vorher: UqAuftragBasis[];
  /** Ausgaben der Kategorie Werbung im Zeitraum (nicht in Gewinn und Marge). */
  werbekostenCent: number;
  vorherWerbekostenCent: number;
  webDatenStand: WebDatenStand;
  stand: string;
}

export interface UmsatzQuellenAnsicht {
  /** Gesetzter Filter oder null (alle Quellen). */
  herkunft: HerkunftSchluessel | null;
  /** Kacheln: Werte des (gefilterten) Zeitraums. */
  kennzahlen: Kennzahlen;
  vorher: Kennzahlen;
  vergleich: Vergleich;
  /** Zeilen der Tabelle, sortiert; bei Filter nur die eine Herkunft. */
  zeilen: HerkunftZeile[];
  /** Dieselben Zeilen in fester Herkunft-Reihenfolge, für das Fluss-Bild. */
  fluss: HerkunftZeile[];
  /** Summenzeile über die angezeigten Zeilen. */
  summe: Kennzahlen;
  werbekostenCent: number;
  vorherWerbekostenCent: number;
}

/**
 * Alles, was die Seite zeigt, für einen Herkunftsfilter (`null` = alle).
 * Werbekosten bleiben ungefiltert (es gibt keine Aufteilung je Herkunft).
 */
export function ansichtBauen(
  antwort: Pick<UmsatzQuellenAntwort, "auftraege" | "vorher" | "werbekostenCent" | "vorherWerbekostenCent">,
  herkunft: HerkunftSchluessel | null,
  sortierung: Sortierung = "anfragen",
): UmsatzQuellenAnsicht {
  const jetzt = nachHerkunft(antwort.auftraege, herkunft);
  const davor = nachHerkunft(antwort.vorher, herkunft);
  const k = kennzahlen(jetzt);
  const v = kennzahlen(davor);
  const fluss = jeHerkunft(jetzt, antwort.auftraege.length);
  return {
    herkunft,
    kennzahlen: k,
    vorher: v,
    vergleich: vergleich(k, v),
    zeilen: zeilenSortieren(fluss, sortierung),
    fluss,
    summe: k,
    werbekostenCent: antwort.werbekostenCent,
    vorherWerbekostenCent: antwort.vorherWerbekostenCent,
  };
}
