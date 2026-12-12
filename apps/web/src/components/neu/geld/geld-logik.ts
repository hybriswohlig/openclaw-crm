/**
 * Reine Anzeige-Logik der Seite Geld (P1a, Task 10): Richtung und Vorzeichen
 * einer Bewegung, Sammelauszahlungen als eine Zeile, Geldort-Text, Bestände
 * je Firma, Vorbelegung der Umbuchung und die Zuordnung im Bezahlen-Dialog.
 * Deutsch, Du, keine Gedankenstriche.
 */
import { euroText, tagKurz } from "@/lib/anzeige";
import type { Bewegung, BewegungArt, GeldortAnsicht, GeldortArt, UmbuchungArt } from "@/lib/geldorte";
import { centsToEuroInputValue, eurosToCents } from "@/lib/work-ui";
import { verteile, type Verteilung } from "@/lib/zuordnung";

// ─── Reiter und Filter ────────────────────────────────────────────────────────

export const GELD_REITER = ["uebersicht", "bewegungen", "verrechnung", "kundengeld"] as const;
export type GeldReiter = (typeof GELD_REITER)[number];

export const REITER_TITEL: Record<GeldReiter, string> = {
  uebersicht: "Übersicht",
  bewegungen: "Bewegungen",
  verrechnung: "Verrechnung",
  kundengeld: "Kundengeld",
};

export function reiterAus(wert: string | null): GeldReiter {
  return (GELD_REITER as readonly string[]).includes(wert ?? "") ? (wert as GeldReiter) : "uebersicht";
}

export const ART_TEXT: Record<BewegungArt, string> = {
  einnahme: "Einnahme",
  ausgabe: "Ausgabe",
  auszahlung: "Auszahlung",
  umbuchung: "Umbuchung",
};

/** Auswahl „Art“ im Filter, Mehrzahl. */
export const ART_FILTER: { wert: BewegungArt; text: string }[] = [
  { wert: "einnahme", text: "Einnahmen" },
  { wert: "ausgabe", text: "Ausgaben" },
  { wert: "auszahlung", text: "Auszahlungen" },
  { wert: "umbuchung", text: "Umbuchungen" },
];

export interface BewegungFilter {
  firma: string | null;
  geldort: string | null;
  art: string;
  von: string;
  bis: string;
  person: string | null;
}

/** Query für `GET /api/v1/geld/bewegungen`, leere Filter fallen weg. */
export function bewegungenSuche(f: BewegungFilter): string {
  const q = new URLSearchParams();
  const paare: [string, string | null][] = [
    ["firma", f.firma],
    ["geldort", f.geldort],
    ["art", f.art],
    ["von", f.von],
    ["bis", f.bis],
    ["person", f.person],
  ];
  for (const [k, v] of paare) if (v) q.set(k, v);
  return q.toString();
}

/** CSV-Export der gefilterten Bewegungen (gleiche Filter wie die Liste). */
export function exportAdresse(f: BewegungFilter): string {
  const q = bewegungenSuche(f);
  return `/api/v1/geld/bewegungen/export${q ? `?${q}` : ""}`;
}

/** Dateiname aus `Content-Disposition` (Export), sonst „bewegungen.csv“. */
export function dateinameAus(kopf: string | null): string {
  const m = kopf ? /filename="([^"]+)"/.exec(kopf) : null;
  return m?.[1] ?? "bewegungen.csv";
}

/** Kalendertag `tage` vor `tag` (beides JJJJ-MM-TT). */
export function tageZurueck(tag: string, tage: number): string {
  const d = new Date(`${tag}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - tage);
  return d.toISOString().slice(0, 10);
}

// ─── Richtung und Betrag ──────────────────────────────────────────────────────

export type Richtung = "rein" | "raus" | "intern";

/**
 * Sicht auf eine Bewegung. Einnahme, Ausgabe und Auszahlung nach Art und
 * `umkehr`: Einnahme rein, Ausgabe und Auszahlung raus, eine Umkehr (Storno,
 * Gegenzeile) dreht das. Das gilt auch ohne Geldort; mit Geldort ist es
 * dieselbe Richtung wie am Ort, weil der Dienst beides aus demselben
 * Vorzeichen setzt. Umbuchung: mit Geldortfilter aus Sicht dieses Orts, sonst
 * nach den gesetzten Orten (nur nach: rein, nur von: raus, beide: intern).
 */
export function richtung(b: Bewegung, geldortFilter: string | null): Richtung {
  if (b.art !== "umbuchung") {
    const rein = b.art === "einnahme" ? !b.umkehr : !!b.umkehr;
    return rein ? "rein" : "raus";
  }
  if (geldortFilter) {
    if (b.nachGeldortId === geldortFilter) return "rein";
    if (b.vonGeldortId === geldortFilter) return "raus";
  }
  if (b.vonGeldortId && b.nachGeldortId) return "intern";
  if (b.nachGeldortId) return "rein";
  // Umbuchung ohne beide Orte gibt es nicht (Prüfung ORT_FEHLT).
  return "raus";
}

/**
 * Einnahme + außer bei `umkehr`, Ausgabe und Auszahlung − außer bei `umkehr`,
 * Umbuchung je nach Filter (zwischen zwei Orten ohne Filter +).
 */
export function betragMitVorzeichen(b: Bewegung, geldortFilter: string | null): number {
  return richtung(b, geldortFilter) === "raus" ? -b.betragCents : b.betragCents;
}

/** „+100 €“, „−12,50 €“, intern und 0 (ganz stornierte Sammelauszahlung) ohne Vorzeichen. */
export function betragText(b: Bewegung, geldortFilter: string | null): string {
  const r = richtung(b, geldortFilter);
  const zahl = euroText(b.betragCents);
  if (b.betragCents === 0) return zahl;
  return r === "rein" ? `+${zahl}` : r === "raus" ? `−${zahl}` : zahl;
}

/** Summe rein und raus der Liste; Umbuchungen zwischen zwei Orten zählen nicht. */
export function summen(liste: readonly Bewegung[], geldortFilter: string | null): { reinCents: number; rausCents: number } {
  let reinCents = 0;
  let rausCents = 0;
  for (const b of liste) {
    const r = richtung(b, geldortFilter);
    if (r === "rein") reinCents += b.betragCents;
    else if (r === "raus") rausCents += b.betragCents;
  }
  return { reinCents, rausCents };
}

// ─── Sammelauszahlung ─────────────────────────────────────────────────────────

/**
 * Zeilen mit gleicher `sammelId` werden eine Zeile an der Stelle der ersten:
 * id der ersten Zeile, die keine Gegenzeile ist (damit lädt die Route die
 * ganze Gruppe; für Gegenzeilen antwortet sie 404), Betrag als Summe mit
 * Richtung (Gegenzeilen mindern, auch ohne Geldort), Namen zusammen,
 * `storniert`, wenn jede Zeile, die keine Gegenzeile ist, storniert ist (die
 * Gegenzeilen eines Stornos tragen dieselbe `sammelId`). Eine Gruppe mit nur
 * einer Zeile bleibt unverändert.
 */
export function gruppiereSammel(liste: readonly Bewegung[]): Bewegung[] {
  const gruppen = new Map<string, Bewegung[]>();
  for (const b of liste) {
    if (!b.sammelId) continue;
    const g = gruppen.get(b.sammelId);
    if (g) g.push(b);
    else gruppen.set(b.sammelId, [b]);
  }
  const out: Bewegung[] = [];
  for (const b of liste) {
    const g = b.sammelId ? gruppen.get(b.sammelId) : undefined;
    if (!g || g.length < 2) {
      out.push(b);
      continue;
    }
    if (g[0] !== b) continue;
    const ort = g.find((x) => x.vonGeldortId)?.vonGeldortId ?? g.find((x) => x.nachGeldortId)?.nachGeldortId ?? null;
    // Auszahlung fließt aus dem Ort: raus positiv gezählt, Gegenzeilen (umkehr) abgezogen.
    const raus = g.reduce((s, x) => s + (richtung(x, null) === "raus" ? x.betragCents : -x.betragCents), 0);
    const namen = [...new Set(g.map((x) => x.employeeName?.trim()).filter((n): n is string => !!n))];
    const originale = g.filter((x) => !x.umkehr);
    out.push({
      ...b,
      id: (g.find((x) => !x.umkehr) ?? b).id,
      betragCents: Math.abs(raus),
      vonGeldortId: raus >= 0 ? ort : null,
      nachGeldortId: raus >= 0 ? null : ort,
      umkehr: raus < 0,
      storniert: originale.length > 0 && originale.every((x) => !!x.storniert),
      employeeId: null,
      employeeName: namen.join(", ") || null,
      dealId: null,
      dealName: null,
      text: namen.length > 0 ? `Sammelauszahlung an ${namen.join(", ")}` : "Sammelauszahlung",
    });
  }
  return out;
}

/**
 * Aufklappbar: Auszahlungen (auch gesammelte) laden ihre Zuordnung. Eine
 * Gegenzeile hat keine eigene Zuordnung (die Route antwortet 404).
 */
export function istAufklappbar(b: Bewegung): boolean {
  return (b.art === "auszahlung" || !!b.sammelId) && !b.umkehr;
}

/**
 * „Stornieren“ gibt es nur für eine Umbuchung, die selbst kein Storno ist und
 * noch nicht storniert wurde. Entschieden über die Art, nie über den Text
 * (eine Notiz kann mit „Storno“ anfangen).
 */
export function istStornierbar(b: Bewegung): boolean {
  return b.art === "umbuchung" && !!b.umbuchungArt && b.umbuchungArt !== "storno" && !b.storniert;
}

/**
 * „Auszahlung stornieren“ für einen Teil einer Auszahlung (Bewegungen,
 * aufgeklappt): nicht schon storniert (Teil oder ganze Zeile), keine
 * Altbuchung, keine Gegenzeile (Betrag über 0).
 */
export function teilStornierbar(
  t: { altbuchung: boolean; betragCents: number; storniert?: boolean },
  zeileStorniert: boolean,
): boolean {
  return !zeileStorniert && !t.storniert && !t.altbuchung && t.betragCents > 0;
}

/** Konto einer Person: Auszahlung aus dem neuen Ablauf (`quelle` auszahlung oder vorschuss), nicht storniert, keine Gegenzeile. */
export function kontoAuszahlungStornierbar(z: {
  kind: string;
  quelle: string | null;
  storniert: boolean;
  gegenzeile: boolean;
}): boolean {
  return z.kind === "payment" && (z.quelle === "auszahlung" || z.quelle === "vorschuss") && !z.storniert && !z.gegenzeile;
}

/**
 * Worauf eine Auszahlung verteilt ist: `lohn` (mindestens eine Zuordnung auf
 * Lohn, Spritgeld, Auslage oder Altsaldo), `vorschuss` (keine Zuordnung),
 * null (unbekannt, etwa im Konto, oder bei einer Sammelauszahlung gemischt).
 */
export type StornoZuordnung = "lohn" | "vorschuss" | null;

/** Zuordnung eines Teils einer Auszahlung (Bewegungen, aufgeklappt). */
export function teilZuordnung(t: { zuordnungen: readonly unknown[] }): Exclude<StornoZuordnung, null> {
  return t.zuordnungen.length > 0 ? "lohn" : "vorschuss";
}

/**
 * Rückfrage vor dem Storno einer Auszahlung; bei einer Sammelauszahlung mit
 * Summe und Anzahl. Der zweite Satz hängt an der Zuordnung: nur wenn Löhne
 * bezahlt wurden, stehen sie danach wieder offen.
 */
export function auszahlungStornoText(
  name: string,
  betragCents: number,
  sammel: { anzahl: number; summeCents: number } | null,
  zuordnung: StornoZuordnung = null,
): string {
  const folge =
    zuordnung === "lohn"
      ? "Die Löhne stehen danach wieder als offen da."
      : zuordnung === "vorschuss"
        ? "Sie war ein Vorschuss ohne Zuordnung, an offenen Löhnen ändert sich nichts."
        : "Was davon auf Löhne verteilt war, steht danach wieder als offen da.";
  const satz = `Die Auszahlung über ${euroText(betragCents)} an ${name} wird storniert. ${folge}`;
  if (!sammel || sammel.anzahl < 2) return satz;
  return `${satz} Sie gehört zu einer Sammelauszahlung über ${euroText(sammel.summeCents)} für ${sammel.anzahl} Personen.`;
}

/** Rückfrage vor dem Storno einer Umbuchung. Das Datum endet schon mit Punkt. */
export function umbuchungStornoText(betragCents: number, ort: string, datum: string): string {
  return `${euroText(betragCents)} · ${ort} · ${tagKurz(datum)} Es entsteht eine Gegenbuchung, die Bestände gehen zurück.`;
}

// ─── Geldort-Text ─────────────────────────────────────────────────────────────

const ORT_UNBEKANNT = "Geldort unbekannt";

/**
 * Spalte „Geldort“: Name des Orts, bei Umbuchung „von → nach“ (fehlende Seite
 * „außerhalb“). Ohne Ort „Geldort unbekannt“, privat ausgelegte Ausgabe
 * „privat ausgelegt“.
 */
export function ortText(b: Bewegung, orte: readonly { id: string; name: string }[]): string {
  const name = (id: string | null) => (id ? orte.find((o) => o.id === id)?.name ?? null : null);
  if (b.art === "umbuchung") {
    const seite = (id: string | null) => (id ? name(id) ?? ORT_UNBEKANNT : "außerhalb");
    return `${seite(b.vonGeldortId)} → ${seite(b.nachGeldortId)}`;
  }
  const id = b.vonGeldortId ?? b.nachGeldortId;
  if (!id) return b.art === "ausgabe" && b.employeeId ? "privat ausgelegt" : ORT_UNBEKANNT;
  return name(id) ?? ORT_UNBEKANNT;
}

/** Den Zusatz „(Geldort unbekannt)“ der Route entfernen, die Spalte Geldort sagt es schon. */
export function textOhneOrtHinweis(text: string): string {
  return text.replace(/\s*\(Geldort unbekannt\)$/, "");
}

/**
 * Text einer Zeile in „Bewegungen“: eine Zeile, die eine andere zurückbucht
 * (`umkehr`, etwa die Gegenzeile einer stornierten Auszahlung), beginnt mit
 * „Storno: “, außer der Text sagt es schon. Ohne Ort-Hinweis.
 */
export function bewegungText(b: Pick<Bewegung, "text" | "umkehr">): string {
  const t = textOhneOrtHinweis(b.text);
  return b.umkehr && !/^storno\b/i.test(t) ? `Storno: ${t}` : t;
}

// ─── Übersicht ────────────────────────────────────────────────────────────────

export type Ton = "gold" | "rose" | null;

/**
 * Bestand einer Karte: negativer Inhaber-Ort heißt „Firma schuldet Dario
 * privat 450 €“ (mit dem Namen des Geldorts, das Büro liest mit).
 */
export function bestandAnzeige(o: { art: GeldortArt; bestandCents: number; name: string }): { text: string; ton: Ton } {
  if (o.bestandCents < 0) {
    const betrag = euroText(-o.bestandCents);
    return o.art === "inhaber" ? { text: `Firma schuldet ${o.name} ${betrag}`, ton: "gold" } : { text: `−${betrag}`, ton: "rose" };
  }
  return { text: euroText(o.bestandCents), ton: null };
}

export interface FirmaGruppe {
  firmaId: string;
  firmaName: string;
  orte: GeldortAnsicht[];
  /** Geld der Firma: alle Orte außer Inhaber privat. */
  summeCents: number;
}

/** Je Firma (Reihenfolge der Firmenliste) die Geldorte; Firmen ohne Ort fallen weg. */
export function orteNachFirma(
  orte: readonly GeldortAnsicht[],
  firmen: readonly { id: string; name: string }[],
  firmaFilter: string | null,
): FirmaGruppe[] {
  const reihe = [...firmen];
  for (const o of orte) if (!reihe.some((f) => f.id === o.firmaId)) reihe.push({ id: o.firmaId, name: o.firmaName });
  const out: FirmaGruppe[] = [];
  for (const f of reihe) {
    if (firmaFilter && f.id !== firmaFilter) continue;
    const eigene = orte.filter((o) => o.firmaId === f.id);
    if (eigene.length === 0) continue;
    out.push({
      firmaId: f.id,
      firmaName: f.name,
      orte: eigene,
      summeCents: eigene.filter((o) => o.art !== "inhaber").reduce((s, o) => s + o.bestandCents, 0),
    });
  }
  return out;
}

/** Kurzname im Firmenfilter: erstes Wort („Kottke“). */
export function firmaKurz(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

// ─── Umbuchung ────────────────────────────────────────────────────────────────

export type UmbuchungWahl = Exclude<UmbuchungArt, "storno">;

export const UMBUCHUNG_WAHL: { art: UmbuchungWahl; text: string }[] = [
  { art: "abhebung", text: "Abhebung" },
  { art: "einzahlung", text: "Einzahlung" },
  { art: "abgabe", text: "Bargeldabgabe" },
  { art: "inhaber", text: "Rückzahlung an Inhaber" },
  { art: "firmenausgleich", text: "Ausgleich zwischen den Firmen" },
  { art: "sonstiges", text: "Sonstiges" },
];

/** Kurz erklärt, was die Art bedeutet. */
export const UMBUCHUNG_HILFE: Record<UmbuchungWahl, string> = {
  abhebung: "Geld vom Konto holen und in die Kasse legen.",
  einzahlung: "Bargeld aus der Kasse aufs Konto bringen.",
  abgabe: "Ein Mitarbeiter gibt kassiertes Bargeld in der Kasse ab.",
  inhaber: "Die Firma zahlt zurück, was privat ausgelegt wurde.",
  firmenausgleich: "Geld wandert von einer Firma zur anderen.",
  sonstiges: "Alles andere. Schreib kurz in die Notiz, worum es geht.",
};

/** Hilfe unter der Art; bei der Rückzahlung mit dem Namen des Ziel-Geldorts („Rückzahlung an Dario privat: …“). */
export function umbuchungHilfe(art: UmbuchungWahl, nachName: string | null): string {
  if (art === "inhaber" && nachName) return `Rückzahlung an ${nachName}: Die Firma zahlt zurück, was privat ausgelegt wurde.`;
  return UMBUCHUNG_HILFE[art];
}

/**
 * Von und nach je Art (leer = nicht vorbelegt). `firmaId` ist die Firma im
 * Filter; ohne sie die erste Firma, die einen passenden Ort hat.
 * Abhebung Bank → Barkasse, Einzahlung Barkasse → Bank, Bargeldabgabe Person →
 * Barkasse, Rückzahlung Bank → Inhaber, Ausgleich Bank → Bank der anderen Firma.
 */
export function umbuchungVorbelegung(
  art: UmbuchungWahl,
  orte: readonly Pick<GeldortAnsicht, "id" | "firmaId" | "art">[],
  firmaId: string | null,
): { vonId: string; nachId: string } {
  const plan: Partial<Record<UmbuchungWahl, [GeldortArt, GeldortArt]>> = {
    abhebung: ["bank", "bar"],
    einzahlung: ["bar", "bank"],
    abgabe: ["person", "bar"],
    inhaber: ["bank", "inhaber"],
    firmenausgleich: ["bank", "bank"],
  };
  const p = plan[art];
  if (!p) return { vonId: "", nachId: "" };
  const firma = firmaId ?? orte.find((o) => o.art === p[0])?.firmaId ?? orte[0]?.firmaId ?? null;
  const finde = (a: GeldortArt, f: (id: string) => boolean) => orte.find((o) => o.art === a && f(o.firmaId))?.id ?? "";
  const vonId = finde(p[0], (f) => f === firma);
  const nachId = art === "firmenausgleich" ? finde(p[1], (f) => f !== firma) : finde(p[1], (f) => f === firma);
  return { vonId, nachId };
}

// ─── Bezahlen ─────────────────────────────────────────────────────────────────

export function vorschussHinweis(cents: number): string {
  return `${euroText(cents)} bleiben als Vorschuss stehen und werden mit dem nächsten Lohn verrechnet.`;
}

export interface ZuordnungZeile {
  forderungId: string;
  offenCents: number;
  /** Eingabe in Euro, leer = 0. */
  eingabe: string;
}

/**
 * Eingaben der Zuordnungsliste prüfen (wie der Dienst): jede lesbar, nicht
 * über dem offenen Betrag, zusammen nicht über der Auszahlung. Nullbeträge
 * fallen weg; der Rest ist Vorschuss.
 */
export function zuordnungAusEingabe(
  betragCents: number,
  zeilen: readonly ZuordnungZeile[],
): { ok: true; zuordnungen: { forderungId: string; betragCents: number }[]; vorschussCents: number } | { ok: false; fehler: string } {
  const zuordnungen: { forderungId: string; betragCents: number }[] = [];
  let summe = 0;
  for (const z of zeilen) {
    if (z.eingabe.trim() === "") continue;
    const c = eurosToCents(z.eingabe);
    if (c === null || c < 0) return { ok: false, fehler: "Ein Betrag in der Zuordnung ist nicht lesbar, etwa 120,00." };
    if (c === 0) continue;
    if (c > z.offenCents) return { ok: false, fehler: "Eine Zuordnung ist höher als der offene Betrag." };
    zuordnungen.push({ forderungId: z.forderungId, betragCents: c });
    summe += c;
  }
  if (summe > betragCents) return { ok: false, fehler: "Die Zuordnungen sind zusammen höher als die Auszahlung." };
  return { ok: true, zuordnungen, vorschussCents: betragCents - summe };
}

/** Eingaben der Zuordnungsliste, wie der Vorschlag sie verteilt (leer = 0). */
export function eingabenAusVorschlag(v: {
  forderungen: readonly { id: string }[];
  verteilung: { zuordnungen: readonly { forderungId: string; betragCents: number }[] } | null;
}): Record<string, string> {
  const aus = new Map((v.verteilung?.zuordnungen ?? []).map((z) => [z.forderungId, z.betragCents]));
  return Object.fromEntries(v.forderungen.map((f) => [f.id, aus.has(f.id) ? centsToEuroInputValue(aus.get(f.id)) : ""]));
}

export interface Bearbeitung {
  /** Eingabe je Forderung in Euro. */
  werte: Record<string, string>;
  /** Von Hand geändert: dann gehen die Zuordnungen ausdrücklich an den Server. */
  bearbeitet: boolean;
}

export const OHNE_BEARBEITUNG: Bearbeitung = { werte: {}, bearbeitet: false };

/**
 * Ein neuer Vorschlag ist da (Person und Firma gleich, nur der Betrag neu;
 * bei neuer Person, Firma oder Modus ist die Bearbeitung vorher schon
 * zurückgesetzt). Eigene Eingaben bleiben, wenn sie zum neuen Betrag und den
 * neuen offenen Beträgen noch passen; sonst gilt der neue Vorschlag. Ohne
 * Betrag passt nichts.
 */
export function bearbeitungNachVorschlag(
  alt: Bearbeitung,
  betragCents: number | null,
  v: {
    forderungen: readonly { id: string; offenCents: number }[];
    verteilung: { zuordnungen: readonly { forderungId: string; betragCents: number }[] } | null;
  },
): Bearbeitung {
  if (alt.bearbeitet && betragCents !== null) {
    const z = zuordnungAusEingabe(
      betragCents,
      v.forderungen.map((f) => ({ forderungId: f.id, offenCents: f.offenCents, eingabe: alt.werte[f.id] ?? "" })),
    );
    if (z.ok) return alt;
  }
  return { werte: eingabenAusVorschlag(v), bearbeitet: false };
}

/** Hinweis, wenn „Bezahlen“ aus der Akte kommt, die Forderungen dieses Auftrags aber nicht mehr offen sind. */
export const VORRANG_BEZAHLT_TEXT = "Die Löhne dieses Auftrags sind schon bezahlt.";

/** Ist mindestens eine der vorgegebenen Forderungen noch offen? */
export function vorrangOffen(forderungen: readonly { id: string; offenCents: number }[], vorrangIds: readonly string[]): boolean {
  return vorrangIds.some((id) => forderungen.some((f) => f.id === id && f.offenCents > 0));
}

/**
 * Verteilung für „Bezahlen“ aus der Akte: der Betrag geht zuerst auf die
 * vorgegebenen Forderungen (in ihrer Reihenfolge, je höchstens der offene
 * Betrag), nur der Rest wie sonst älteste zuerst auf die übrigen offenen
 * Forderungen, was dann noch bleibt, ist Vorschuss. Unbekannte oder nicht mehr
 * offene vorgegebene Forderungen fallen weg. null, wenn keine vorgegebene
 * mehr offen ist (dann gilt der normale Vorschlag).
 */
export function vorrangVerteilung(
  betragCents: number,
  forderungen: readonly { id: string; datum: string; offenCents: number }[],
  vorrangIds: readonly string[],
): Verteilung | null {
  if (!vorrangOffen(forderungen, vorrangIds)) return null;
  const zuordnungen: { forderungId: string; betragCents: number }[] = [];
  let rest = Math.max(0, betragCents);
  const genommen = new Set<string>();
  for (const id of vorrangIds) {
    if (genommen.has(id)) continue;
    const f = forderungen.find((x) => x.id === id && x.offenCents > 0);
    if (!f) continue;
    genommen.add(id);
    const c = Math.min(rest, f.offenCents);
    if (c <= 0) continue;
    zuordnungen.push({ forderungId: f.id, betragCents: c });
    rest -= c;
  }
  const uebrige = verteile(
    rest,
    forderungen.filter((f) => !genommen.has(f.id) && f.offenCents > 0),
  );
  return { zuordnungen: [...zuordnungen, ...uebrige.zuordnungen], vorschussCents: uebrige.vorschussCents };
}

/** Stand des Vorschlags im Bezahlen-Dialog. */
export type VorschlagStand = "aus" | "laden" | "fehler" | "fertig";

export interface EinzelnLage {
  stand: VorschlagStand;
  /** Geladener Vorschlag (oder Fehler) gehört zu Person, Firma und Betrag im Formular. */
  aktuell: boolean;
  betragCents: number | null;
  /** Offene Forderungen des Vorschlags (nur bei „fertig“). */
  forderungen: readonly { id: string; offenCents: number }[];
  bearbeitung: Bearbeitung;
  /** Häkchen „Ohne Zuordnung als Vorschuss buchen“ (zählt nur bei „fehler“). */
  ohneZuordnung: boolean;
  /** Verteilung des angezeigten Vorschlags (nur bei „fertig“ mit Betrag), so wie der Dialog sie zeigt. */
  verteilung: readonly { forderungId: string; betragCents: number }[] | null;
}

export type EinzelnEntscheid =
  | { darf: false; grund: string }
  /** `zuordnungen` null: nichts offen, der Server bucht alles als Vorschuss; leer: ausdrücklich alles Vorschuss. */
  | { darf: true; zuordnungen: { forderungId: string; betragCents: number }[] | null };

export const BEZAHLEN_GRUND = {
  aus: "Wähl Person und Firma, dann siehst du, was offen ist.",
  laden: "Offene Beträge werden geladen, gleich kannst du auszahlen.",
  fehler: "Offene Beträge fehlen. Lade sie neu oder buch bewusst ohne Zuordnung.",
  betrag: "Trag oben den Betrag ein.",
} as const;

/**
 * Darf „Eine Person“ auszahlen, und was geht an den Server? Nur mit einem
 * fertigen Vorschlag für genau diese Person, Firma und diesen Betrag; nie mit
 * still leerer Zuordnung. Ist das Laden gescheitert, nur mit Häkchen „Ohne
 * Zuordnung“ (dann ausdrücklich `[]`). Unverändert geht genau die angezeigte
 * Verteilung mit: hat sich inzwischen etwas geändert, lehnt der Server ab,
 * statt anders zu verteilen als gezeigt. Ohne offene Forderungen geht keine
 * Zuordnung mit (alles Vorschuss). Von Hand geändert gehen die geprüften
 * Eingaben mit.
 */
export function einzelnEntscheid(l: EinzelnLage): EinzelnEntscheid {
  if (l.stand === "aus") return { darf: false, grund: BEZAHLEN_GRUND.aus };
  if (l.stand === "laden" || !l.aktuell) return { darf: false, grund: BEZAHLEN_GRUND.laden };
  if (l.stand === "fehler") {
    if (!l.ohneZuordnung) return { darf: false, grund: BEZAHLEN_GRUND.fehler };
    if (l.betragCents === null) return { darf: false, grund: BEZAHLEN_GRUND.betrag };
    return { darf: true, zuordnungen: [] };
  }
  if (l.betragCents === null) return { darf: false, grund: BEZAHLEN_GRUND.betrag };
  if (!l.bearbeitung.bearbeitet) {
    if (l.forderungen.length === 0) return { darf: true, zuordnungen: null };
    if (!l.verteilung) return { darf: false, grund: BEZAHLEN_GRUND.laden };
    return { darf: true, zuordnungen: l.verteilung.map((z) => ({ forderungId: z.forderungId, betragCents: z.betragCents })) };
  }
  const z = zuordnungAusEingabe(
    l.betragCents,
    l.forderungen.map((f) => ({ forderungId: f.id, offenCents: f.offenCents, eingabe: l.bearbeitung.werte[f.id] ?? "" })),
  );
  return z.ok ? { darf: true, zuordnungen: z.zuordnungen } : { darf: false, grund: z.fehler };
}

/** Satz unter „neu geladen“, wenn der Server eine Auszahlung abgelehnt hat und die offenen Beträge jetzt anders sind. */
export const NEU_GELADEN_TEXT = "Die offenen Beträge haben sich geändert. Bitte prüf die Verteilung noch einmal.";

/**
 * Nach einer abgelehnten Auszahlung: sind die offenen Forderungen des neu
 * geladenen Vorschlags anders als die, auf denen die Auszahlung beruhte
 * (andere Forderungen oder andere offene Beträge)?
 */
export function offeneGeaendert(
  vorher: readonly { id: string; offenCents: number }[],
  nachher: readonly { id: string; offenCents: number }[],
): boolean {
  if (vorher.length !== nachher.length) return true;
  const alt = new Map(vorher.map((f) => [f.id, f.offenCents]));
  return nachher.some((f) => alt.get(f.id) !== f.offenCents);
}

/** Summe der lesbaren Beträge (Sammelauszahlung). */
export function sammelSumme(eingaben: readonly string[]): number {
  return eingaben.reduce((s, e) => {
    const c = eurosToCents(e);
    return c !== null && c > 0 ? s + c : s;
  }, 0);
}

/**
 * Teile einer Sammelauszahlung aus den Zeilen: ganz leere Zeilen fallen weg,
 * jede andere braucht Person und Betrag über 0, keine Person doppelt.
 */
export function teileAusEingabe(
  zeilen: readonly { personId: string; betrag: string }[],
): { ok: true; teile: { employeeId: string; betragCents: number }[] } | { ok: false; fehler: string } {
  const teile: { employeeId: string; betragCents: number }[] = [];
  for (const z of zeilen) {
    if (!z.personId && z.betrag.trim() === "") continue;
    const c = eurosToCents(z.betrag);
    if (!z.personId || c === null || c <= 0) return { ok: false, fehler: "Jede Zeile braucht eine Person und einen Betrag über 0." };
    if (teile.some((t) => t.employeeId === z.personId)) return { ok: false, fehler: "Jede Person darf nur einmal vorkommen." };
    teile.push({ employeeId: z.personId, betragCents: c });
  }
  if (teile.length === 0) return { ok: false, fehler: "Trag mindestens eine Person mit Betrag ein." };
  return { ok: true, teile };
}

/** Vorauswahl Geldort: erster aktiver Ort der Firma in der Reihenfolge der Arten, sonst der erste der Firma. */
export function ortVorauswahl(
  orte: readonly Pick<GeldortAnsicht, "id" | "firmaId" | "art">[],
  firmaId: string | null,
  arten: readonly GeldortArt[],
): string {
  const eigene = firmaId ? orte.filter((o) => o.firmaId === firmaId) : [...orte];
  for (const a of arten) {
    const o = eigene.find((x) => x.art === a);
    if (o) return o.id;
  }
  return eigene[0]?.id ?? "";
}
