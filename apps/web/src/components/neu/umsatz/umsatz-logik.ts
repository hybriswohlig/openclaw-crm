/**
 * Reine Hilfen der Seite „Umsatz & Quellen“ (/app/umsatz). Alle Zahlen kommen aus
 * `@/lib/umsatz-quellen` (`ansichtBauen`, `prozent`); hier stehen nur Anzeige,
 * Adresse, Farben und die Geometrie des Fluss-Bilds. Texte deutsch, Du, keine
 * Gedankenstriche.
 */
import {
  HERKUNFT_LABEL,
  ZEITRAUM_STANDARD,
  herkunftPruefen,
  prozent,
  zeitraumPruefen,
  type HerkunftSchluessel,
  type HerkunftZeile,
  type Kennzahlen,
  type Richtung,
  type VergleichWert,
  type Zeitraum,
} from "@/lib/umsatz-quellen";

export const SEITE = "/app/umsatz";

// ── Farben ───────────────────────────────────────────────────────────────────

/**
 * Eine feste Farbe je Herkunft, nur aus den Tokens der neuen Oberfläche gemischt.
 * Die Akzent-Tokens sind mittlere Töne und wechseln mit dem Theme nicht; als
 * Fläche (Band, Punkt, Balken) sind sie hell wie dunkel gut zu sehen. Text steht
 * nie in diesen Farben. Direkt und Ohne Quelle bleiben bewusst grau.
 */
const mix = (a: string, anteil: number, b: string) => `color-mix(in oklab, var(--${a}) ${anteil}%, var(--${b}))`;

export const HERKUNFT_FARBE: Record<HerkunftSchluessel, string> = {
  google_suche: "var(--blue)",
  google_maps: "var(--jade)",
  google_ads: "var(--gold)",
  website: mix("blue", 50, "jade"),
  kleinanzeigen: mix("jade", 55, "gold"),
  immoscout24: mix("gold", 55, "rose"),
  moebeltransport24: "var(--violet)",
  check24: mix("blue", 45, "violet"),
  elf880: mix("gold", 60, "ink-3"),
  empfehlung: "var(--rose)",
  instagram: mix("rose", 50, "violet"),
  tiktok: mix("violet", 45, "ink-3"),
  sonstiges: mix("blue", 30, "ink-3"),
  direkt: "var(--ink-3)",
  unbekannt: mix("ink-3", 60, "ink-2"),
};

// ── Adresse ──────────────────────────────────────────────────────────────────

export interface UqAdresse {
  zeitraum: Zeitraum;
  firma: string | null;
  quelle: HerkunftSchluessel | null;
}

/** `?zeitraum=&firma=&quelle=` lesen; Unbekanntes fällt auf den Standard zurück. */
export function adresseLesen(p: { get(name: string): string | null }): UqAdresse {
  return {
    zeitraum: zeitraumPruefen(p.get("zeitraum")) ?? ZEITRAUM_STANDARD,
    firma: p.get("firma")?.trim() || null,
    quelle: herkunftPruefen(p.get("quelle")),
  };
}

/** Pfad mit Suche; Standardwerte bleiben weg, damit die Adresse kurz bleibt. */
export function adresseBauen(a: UqAdresse): string {
  const q = new URLSearchParams();
  if (a.zeitraum !== ZEITRAUM_STANDARD) q.set("zeitraum", a.zeitraum);
  if (a.firma) q.set("firma", a.firma);
  if (a.quelle) q.set("quelle", a.quelle);
  const s = q.toString();
  return `${SEITE}${s ? `?${s}` : ""}`;
}

/** Adresse für den API-Aufruf (der Herkunftsfilter läuft im Browser). */
export function apiAdresse(a: Pick<UqAdresse, "zeitraum" | "firma">): string {
  const q = new URLSearchParams({ zeitraum: a.zeitraum });
  if (a.firma) q.set("firma", a.firma);
  return `/api/v1/umsatz-quellen?${q.toString()}`;
}

/** Klick auf eine Herkunft: wählen, oder abwählen, wenn sie schon gewählt ist. */
export function quelleUmschalten(aktuell: HerkunftSchluessel | null, geklickt: HerkunftSchluessel): HerkunftSchluessel | null {
  return aktuell === geklickt ? null : geklickt;
}

// ── Zahlen als Text ─────────────────────────────────────────────────────────

const EURO = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR", maximumFractionDigits: 0, minimumFractionDigits: 0 });

/** Ganze Euro aus Cent, „1.234 €“, negativ mit echtem Minus. */
export function euro(cent: number): string {
  return EURO.format(Math.round(cent / 100)).replace("-", "−");
}

/** „1.234“ */
export function zahl(n: number): string {
  return n.toLocaleString("de-DE").replace("-", "−");
}

/** „23 %“ (geschütztes Leerzeichen); ohne Wert „–“ wie in der Übersicht. */
export function prozentText(p: number | null): string {
  return p == null ? "–" : `${zahl(p)} %`;
}

/** „27 Anfragen“, „1 Anfrage“ */
export function anfragenText(n: number): string {
  return `${zahl(n)} ${n === 1 ? "Anfrage" : "Anfragen"}`;
}

/** „3 Aufträge“, „1 Auftrag“ */
export function auftraegeText(n: number): string {
  return `${zahl(n)} ${n === 1 ? "Auftrag" : "Aufträge"}`;
}

/** „15.11.2026“ aus `2026-11-15`. */
export function tagText(tag: string): string {
  const [j, m, d] = tag.split("-");
  return `${d}.${m}.${j}`;
}

/** „15.11.“ aus `2026-11-15`. */
export function tagKurzText(tag: string): string {
  const [, m, d] = tag.split("-");
  return `${d}.${m}.`;
}

// ── Vergleich zum Zeitraum davor ─────────────────────────────────────────────

export interface VergleichAnzeige {
  /** „+12 %“, „−3 Punkte“, „gleich“, „neu“, „kein Vergleich“ */
  text: string;
  richtung: Richtung | null;
  /** Pfeil fürs Auge; Screenreader lesen `vorlesen`. */
  pfeil: "↑" | "↓" | "→" | "";
  vorlesen: string;
}

const PFEIL: Record<Richtung, VergleichAnzeige["pfeil"]> = { hoch: "↑", runter: "↓", gleich: "→" };

/**
 * Wogegen verglichen wird: „Dieses Jahr“ gegen dieselbe Spanne im Vorjahr
 * (`zeitraumGrenzen`), alle anderen gegen die gleich lange Spanne direkt davor.
 */
export function vergleichBezug(z: Zeitraum): { zum: string; im: string } {
  return z === "jahr" ? { zum: "zum Vorjahr", im: "im Vorjahr" } : { zum: "zum Zeitraum davor", im: "im Zeitraum davor" };
}

/** Text zum Vergleichswert aus `vergleich()`; rechnet nichts neu. */
export function vergleichAnzeige(v: VergleichWert, zeitraum: Zeitraum = ZEITRAUM_STANDARD): VergleichAnzeige {
  const { zum, im } = vergleichBezug(zeitraum);
  if (v.richtung == null) return { text: "kein Vergleich", richtung: null, pfeil: "", vorlesen: `kein Vergleich ${zum}` };
  const pfeil = PFEIL[v.richtung];
  if (v.richtung === "gleich") return { text: "gleich", richtung: "gleich", pfeil, vorlesen: `gleich wie ${im}` };
  const vorz = v.richtung === "hoch" ? "+" : "−";
  let text: string;
  if (v.art === "punkte") {
    const d = Math.abs(v.differenz ?? 0);
    text = `${vorz}${zahl(d)} ${d === 1 ? "Punkt" : "Punkte"}`;
  } else if (v.aenderungProzent == null) {
    text = "neu";
  } else {
    text = `${vorz}${zahl(Math.abs(v.aenderungProzent))} %`;
  }
  const wort = v.richtung === "hoch" ? "mehr" : "weniger";
  const vorlesen = text === "neu" ? `neu, ${im} keine` : `${text.replace(/^[+−]/, "")} ${wort} als ${im}`;
  return { text, richtung: v.richtung, pfeil, vorlesen };
}

// ── Trichterstufen (Kästen und Liste) ───────────────────────────────────────

export type Schritt = "anfragen" | "qualifiziert" | "angebote" | "auftraege";

export interface TrichterSchritt {
  schritt: Schritt;
  label: string;
  zahl: number;
  /** Anteil an der Stufe davor (ganze %); bei Anfragen null. */
  anteilProzent: number | null;
  /** „der Anfragen“ usw.; bei Anfragen leer. */
  bezug: string;
  /** Breite des Balkens in der Liste: Anteil an den Anfragen. */
  breiteProzent: number;
}

/** Die vier Zählstufen aus den Kennzahlen, Anteile über `prozent` der Logik. */
export function trichterSchritte(k: Kennzahlen): TrichterSchritt[] {
  const roh: [Schritt, string, number, number | null, string][] = [
    ["anfragen", "Anfragen", k.anfragen, null, ""],
    ["qualifiziert", "Qualifiziert", k.qualifiziert, k.anfragen, "der Anfragen"],
    ["angebote", "Angebote", k.angebote, k.qualifiziert, "der Qualifizierten"],
    ["auftraege", "Aufträge", k.auftraege, k.angebote, "der Angebote"],
  ];
  return roh.map(([schritt, label, n, davor, bezug]) => ({
    schritt,
    label,
    zahl: n,
    anteilProzent: davor == null ? null : prozent(n, davor),
    bezug,
    breiteProzent: prozent(n, k.anfragen) ?? 0,
  }));
}

/** Balkenbreite in Prozent (0 bis 100) gegen den größten Wert. */
export function balkenBreite(wert: number, max: number): number {
  if (!(max > 0) || !(wert > 0)) return 0;
  return Math.min(100, (wert / max) * 100);
}

/** Abschlussquote einer Zeile gegen die aller Quellen: „gut“ ab dem Schnitt, sonst „schwach“. */
export function quoteTon(zeile: number | null, gesamt: number | null): "gut" | "schwach" | null {
  if (zeile == null || gesamt == null) return null;
  return zeile >= gesamt ? "gut" : "schwach";
}

// ── Hinweis-Marken ───────────────────────────────────────────────────────────

export interface Marke {
  art: "vermutet" | "kosten";
  kurz: string;
  erklaerung: string;
}

/** Marken einer Zeile: vermutete Herkunft (Anzahl) und fehlende Personalkosten (Anzahl). */
export function marken(k: Pick<Kennzahlen, "vermutet" | "kostenUnvollstaendig">): Marke[] {
  const out: Marke[] = [];
  if (k.vermutet > 0) {
    const n = k.vermutet;
    out.push({
      art: "vermutet",
      kurz: `${zahl(n)} vermutet`,
      erklaerung: `Bei ${n === 1 ? "1 Auftrag" : `${zahl(n)} Aufträgen`} ist die Herkunft nur vermutet: abgeleitet aus dem Absender der ersten Mail, nicht im Feld Quelle eingetragen.`,
    });
  }
  if (k.kostenUnvollstaendig > 0) {
    const n = k.kostenUnvollstaendig;
    out.push({
      art: "kosten",
      kurz: `${zahl(n)} ohne Lohn`,
      erklaerung: `Bei ${n === 1 ? "1 durchgeführten Auftrag" : `${zahl(n)} durchgeführten Aufträgen`} sind keine Personalkosten gebucht. Gewinn und Marge sind dadurch zu hoch.`,
    });
  }
  return out;
}

// ── Kacheln ─────────────────────────────────────────────────────────────────

/** „dazu 3 Aufträge ohne Betrag“, „dazu 1 Auftrag ohne Betrag“; ohne solche null. */
export function ohneBetragText(n: number): string | null {
  return n > 0 ? `dazu ${auftraegeText(n)} ohne Betrag` : null;
}

/** Vorwert unter der Kachel: „davor: 12“, bei „Dieses Jahr“ „Vorjahr: 12“. */
export function davorText(zeitraum: Zeitraum, wert: string): string {
  return `${zeitraum === "jahr" ? "Vorjahr" : "davor"}: ${wert}`;
}

/**
 * Zeile unter dem Gewinn: ohne durchgeführten Auftrag „noch kein Auftrag durchgeführt“;
 * sind die durchgeführten alle ohne Betrag, deren Anzahl; sonst Marge mit Vergleich,
 * „Marge 23 % (+2 Punkte)“.
 */
export function gewinnZeile(
  k: Pick<Kennzahlen, "durchgefuehrt" | "durchgefuehrtMitBetrag" | "durchgefuehrtOhneBetrag" | "margeProzent">,
  marge: VergleichWert,
  zeitraum: Zeitraum = ZEITRAUM_STANDARD,
): string {
  if (k.durchgefuehrt === 0) return "noch kein Auftrag durchgeführt";
  if (k.durchgefuehrtMitBetrag === 0) {
    const n = k.durchgefuehrtOhneBetrag;
    return n === 1 ? "1 durchgeführter Auftrag noch ohne Betrag" : `${zahl(n)} durchgeführte Aufträge noch ohne Betrag`;
  }
  return `Marge ${prozentText(k.margeProzent)} (${vergleichAnzeige(marge, zeitraum).text})`;
}

// ── Fehler beim Laden ───────────────────────────────────────────────────────

/**
 * Meldung, wenn die API nicht antwortet: nie der rohe Text des Servers. `erneut`:
 * ob „Erneut versuchen“ etwas bringen kann (bei fehlendem Recht oder abgelaufener
 * Anmeldung nicht).
 */
export function ladeFehler(status: number): { text: string; erneut: boolean } {
  if (status === 403) return { text: "Diese Seite sehen nur Admins.", erneut: false };
  if (status === 401) return { text: "Du bist nicht mehr angemeldet. Lade die Seite neu.", erneut: false };
  return { text: "Umsatz und Quellen konnten nicht geladen werden.", erneut: true };
}

/** Gewählte Herkunft ohne Anfrage im Zeitraum. */
export function quelleLeerText(h: HerkunftSchluessel): string {
  return `Für „${HERKUNFT_LABEL[h]}“ gibt es im Zeitraum keine Anfrage.`;
}

/** Balkenbreite (0 bis 100) je Herkunft: Anteil an den Anfragen gegen den größten Anteil der Zeilen. */
export function anteilBalken(zeilen: readonly Pick<HerkunftZeile, "herkunft" | "anteilProzent">[]): Map<HerkunftSchluessel, number> {
  const max = Math.max(0, ...zeilen.map((z) => z.anteilProzent));
  return new Map(zeilen.map((z) => [z.herkunft, balkenBreite(z.anteilProzent, max)]));
}

export const WEB_HINWEIS = "Die Website-Statistik war gerade nicht erreichbar. Google Suche und Google Maps können deshalb fehlen.";

export const VERGLEICH_HINWEIS =
  "Der Vergleich ist bei Aufträgen, Umsatz und Gewinn nur ein Anhaltspunkt: Ältere Anfragen hatten länger Zeit, zu Aufträgen zu werden.";

export const REGEL_TEXT =
  "Gezählt werden alle Anfragen, die im Zeitraum angelegt wurden, auch wenn Angebot oder Auftrag erst später kamen. " +
  "Umsatz ist der Auftragswert der gewonnenen Aufträge. Gewinn und Marge rechnen nur mit durchgeführten Aufträgen mit Betrag; " +
  "Werbekosten sind darin nicht abgezogen.";

export function herkunftLabel(h: HerkunftSchluessel): string {
  return HERKUNFT_LABEL[h];
}

// ── Geometrie des Fluss-Bilds ───────────────────────────────────────────────

export type KastenSchritt = "qualifiziert" | "angebote" | "auftraege" | "umsatz";
export const KASTEN_SCHRITTE: readonly KastenSchritt[] = ["qualifiziert", "angebote", "auftraege", "umsatz"];

/** Feste Maße in Pixeln. */
export const FLUSS = {
  zeileHoehe: 46,
  zeileAbstand: 6,
  /** Größte Banddicke an einer Herkunft (Rest der Zeile bleibt Luft). */
  bandMax: 32,
  /** Jedes Band mit Anzahl > 0 bekommt mindestens diese Dicke. */
  bandMin: 2,
  slotAbstand: 2,
  /** Anteil der nutzbaren Höhe, den alle Anfragen zusammen in den Kästen einnähmen. */
  kastenFuellung: 0.85,
  kastenRand: 14,
  kastenMinHoehe: { qualifiziert: 108, angebote: 108, auftraege: 108, umsatz: 176 } as Record<KastenSchritt, number>,
  /** Unter dieser Breite zeigt die Seite die Liste statt des Bilds. */
  minBreite: 600,
} as const;

export type FlussZeile = Pick<HerkunftZeile, "herkunft" | "anfragen" | "qualifiziert" | "angebote" | "auftraege" | "umsatzCent">;

export interface FlussQuelle {
  herkunft: HerkunftSchluessel;
  /** Oberkante der Pille. */
  y: number;
  hoehe: number;
  /** Banddicke an der Pille. */
  dicke: number;
}

export interface FlussKasten {
  schritt: KastenSchritt;
  x: number;
  y: number;
  breite: number;
  hoehe: number;
}

export interface FlussBand {
  herkunft: HerkunftSchluessel;
  /** Ziel des Bands. */
  nach: KastenSchritt;
  d: string;
  dickeAnfang: number;
  dickeEnde: number;
}

export interface FlussGeometrie {
  breite: number;
  hoehe: number;
  pilleBreite: number;
  /** Pixel je Anzahl in den Kästen. */
  skala: number;
  /** Pixel je Anfrage an den Pillen. */
  skalaPille: number;
  quellen: FlussQuelle[];
  kaesten: FlussKasten[];
  baender: FlussBand[];
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const klemme = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Band als geschlossener Pfad: oben und unten je eine S-Kurve. */
export function bandPfad(x0: number, oben0: number, unten0: number, x1: number, oben1: number, unten1: number): string {
  const m = r1((x0 + x1) / 2);
  const [a, b, c, d, e, f] = [x0, oben0, unten0, x1, oben1, unten1].map(r1);
  return `M${a} ${b}C${m} ${b} ${m} ${e} ${d} ${e}L${d} ${f}C${m} ${f} ${m} ${c} ${a} ${c}Z`;
}

/**
 * Lage aller Teile des Fluss-Bilds für eine Breite in Pixeln: links die Herkünfte
 * (Zeilen ohne Anfrage fallen weg), rechts vier Kästen Qualifiziert, Angebote,
 * Aufträge, Umsatz. Banddicke = Anzahl × Maßstab (mindestens `bandMin`): an der
 * Pille die Anfragen (`skalaPille`, passt in die Zeile), in jedem Kasten die Anzahl
 * dieser Stufe (`skala`, gemeinsam für alle Kästen); in den Umsatz-Kasten
 * teilt sich die Höhe des Auftragsstapels nach dem Umsatzanteil. Die Reihenfolge der
 * Bänder in jedem Kasten folgt der der Herkünfte, so kreuzen sie sich kaum.
 */
export function flussGeometrie(eingabe: readonly FlussZeile[], breite: number): FlussGeometrie {
  const zeilen = eingabe.filter((z) => z.anfragen > 0);
  const n = zeilen.length;
  const W = Math.max(0, breite);

  const pilleBreite = Math.round(klemme(W * 0.21, 168, 240));
  const kastenBreite = Math.round(klemme(W * 0.135, 92, 150));
  const umsatzBreite = Math.max(148, Math.round(kastenBreite * 1.25));
  const rest = Math.max(0, W - pilleBreite - 3 * kastenBreite - umsatzBreite);
  const spannen = [rest * 0.4, rest * 0.2, rest * 0.2, rest * 0.2];

  // Zwei Maßstäbe: an der Pille muss das Band in die Zeile passen (größte Herkunft =
  // bandMax); in den Kästen füllen alle Anfragen zusammen 85 % der nutzbaren Höhe.
  // Innerhalb einer Spalte (Pillen, je Kasten) und von Kasten zu Kasten bleibt alles
  // proportional zur Anzahl.
  const maxAnfragen = Math.max(0, ...zeilen.map((z) => z.anfragen));
  const summeAnfragen = zeilen.reduce((s, z) => s + z.anfragen, 0);
  const skalaPille = maxAnfragen > 0 ? FLUSS.bandMax / maxAnfragen : 0;
  const zeilenHoehe = n > 0 ? n * FLUSS.zeileHoehe + (n - 1) * FLUSS.zeileAbstand : 0;
  const grundHoehe = Math.max(zeilenHoehe, ...KASTEN_SCHRITTE.map((s) => FLUSS.kastenMinHoehe[s]));
  const nutzbar = grundHoehe - 2 * FLUSS.kastenRand - Math.max(0, n - 1) * FLUSS.slotAbstand;
  const skala = summeAnfragen > 0 ? (nutzbar * FLUSS.kastenFuellung) / summeAnfragen : 0;
  const dicke = (anzahl: number) => (anzahl > 0 ? Math.max(FLUSS.bandMin, anzahl * skala) : 0);
  const dickePille = (anzahl: number) => (anzahl > 0 ? Math.max(FLUSS.bandMin, anzahl * skalaPille) : 0);

  // Dicken je Stufe; Umsatz verteilt die Höhe des Auftragsstapels nach Umsatzanteil.
  const auftragDicken = zeilen.map((z) => dicke(z.auftraege));
  const auftragSumme = auftragDicken.reduce((s, t) => s + t, 0);
  const umsatzGesamt = zeilen.reduce((s, z) => s + Math.max(0, z.umsatzCent), 0);
  const dicken: Record<KastenSchritt, number[]> = {
    qualifiziert: zeilen.map((z) => dicke(z.qualifiziert)),
    angebote: zeilen.map((z) => dicke(z.angebote)),
    auftraege: auftragDicken,
    umsatz: zeilen.map((z) =>
      umsatzGesamt > 0 && z.umsatzCent > 0 ? Math.max(FLUSS.bandMin, (auftragSumme * z.umsatzCent) / umsatzGesamt) : 0,
    ),
  };
  const stapel = (t: number[]) => {
    const voll = t.filter((x) => x > 0);
    return voll.reduce((s, x) => s + x, 0) + Math.max(0, voll.length - 1) * FLUSS.slotAbstand;
  };

  const kastenHoehen = KASTEN_SCHRITTE.map((s) => Math.max(FLUSS.kastenMinHoehe[s], stapel(dicken[s]) + 2 * FLUSS.kastenRand));
  const H = n > 0 ? Math.max(grundHoehe, ...kastenHoehen) : 0;

  const obenQuellen = (H - zeilenHoehe) / 2;
  const quellen: FlussQuelle[] = zeilen.map((z, i) => ({
    herkunft: z.herkunft,
    y: r1(obenQuellen + i * (FLUSS.zeileHoehe + FLUSS.zeileAbstand)),
    hoehe: FLUSS.zeileHoehe,
    dicke: r1(dickePille(z.anfragen)),
  }));

  const kaesten: FlussKasten[] = [];
  let x = pilleBreite;
  KASTEN_SCHRITTE.forEach((schritt, i) => {
    x += spannen[i];
    const b = schritt === "umsatz" ? umsatzBreite : kastenBreite;
    const h = kastenHoehen[i];
    kaesten.push({ schritt, x: r1(x), y: r1((H - h) / 2), breite: b, hoehe: h });
    x += b;
  });

  // Schlitze je Kasten: [oben, unten] je Herkunft, gestapelt und mittig im Kasten.
  const schlitze = KASTEN_SCHRITTE.map((s, i) => {
    const t = dicken[s];
    let y = kaesten[i].y + (kaesten[i].hoehe - stapel(t)) / 2;
    return t.map((d) => {
      const s0 = y;
      if (d > 0) y += d + FLUSS.slotAbstand;
      return [s0, s0 + d] as const;
    });
  });

  // Ein Band nur, wenn es an beiden Enden Breite hat: eine Stufe mit Anzahl 0 bekommt
  // keinen Keil, der im Kasten zu einem Punkt zusammenläuft.
  const baender: FlussBand[] = [];
  zeilen.forEach((z, j) => {
    const q = quellen[j];
    const mitte = q.y + q.hoehe / 2;
    const d0 = dickePille(z.anfragen);
    const [o1, u1] = schlitze[0][j];
    if (d0 > 0 && u1 - o1 > 0) {
      baender.push({
        herkunft: z.herkunft,
        nach: "qualifiziert",
        d: bandPfad(pilleBreite, mitte - d0 / 2, mitte + d0 / 2, kaesten[0].x, o1, u1),
        dickeAnfang: r1(d0),
        dickeEnde: r1(u1 - o1),
      });
    }
    for (let i = 1; i < KASTEN_SCHRITTE.length; i++) {
      const [oa, ua] = schlitze[i - 1][j];
      const [ob, ub] = schlitze[i][j];
      if (ua - oa <= 0 || ub - ob <= 0) continue;
      const von = kaesten[i - 1];
      baender.push({
        herkunft: z.herkunft,
        nach: KASTEN_SCHRITTE[i],
        d: bandPfad(von.x + von.breite, oa, ua, kaesten[i].x, ob, ub),
        dickeAnfang: r1(ua - oa),
        dickeEnde: r1(ub - ob),
      });
    }
  });

  return { breite: W, hoehe: H, pilleBreite, skala, skalaPille, quellen, kaesten, baender };
}
