/**
 * Abo-Vorlagen (P4, stand.md Punkt 11), rein und ohne Datenbank: Zeitraum,
 * Fälligkeit, Texte und die Prüfung einer Vorlage.
 *
 * Eine Vorlage bucht nie von selbst (Entwurf, Nicht-Ziel). Fällig ist jeder
 * Zeitraum (Monat oder Jahr) ab dem ersten, dessen Fälligkeitstag auf oder nach
 * „gilt ab“ und dem Start der Lohnabrechnung liegt, bis zum letzten, dessen
 * Fälligkeitstag höchstens den Vorlauf (7 Tage monatlich, 14 jährlich) nach
 * heute liegt, solange dafür nichts gebucht und nichts übersprungen ist.
 * Verpasste Zeiträume bleiben also stehen (Fixwelle 1 W1). Ein gebuchter oder
 * übersprungener Zeitraum erledigt auch jeden überlappenden Zeitraum des
 * anderen Rhythmus (Rhythmuswechsel, K7).
 */
import { EXPENSE_CATEGORIES } from "./expense-categories";

export const ABO_RHYTHMEN = ["monatlich", "jaehrlich"] as const;
export type AboRhythmus = (typeof ABO_RHYTHMEN)[number];

export const ABO_RHYTHMUS_TEXT: Record<AboRhythmus, string> = { monatlich: "monatlich", jaehrlich: "jährlich" };

/** Obergrenze je Abo (wie eine Ausgabe). */
export const ABO_MAX_CENTS = 1_000_000_000;
export const ABO_NAME_MAX = 80;
export const ABO_NOTIZ_MAX = 500;

/** Vorlauf: so viele Tage vor dem Fälligkeitstag steht ein Zeitraum schon in der Liste. */
export const ABO_VORLAUF_TAGE: Record<AboRhythmus, number> = { monatlich: 7, jaehrlich: 14 };

/** Höchstens so viele offene Zeiträume je Vorlage (die jüngsten). */
export const ABO_MAX_ZEITRAEUME = 60;

export interface AboVorlageKern {
  id: string;
  name: string;
  betragCents: number;
  kategorie: string;
  geldortId: string;
  /** Firma, zu der die Kosten gehören (`operating_company_id` der Ausgabe); die zahlende Firma folgt dem Geldort. */
  firmaId: string;
  rhythmus: AboRhythmus;
  tag: number;
  monat: number | null;
  notiz: string | null;
  aktiv: boolean;
  /** Erste Fälligkeit frühestens an diesem Tag (JJJJ-MM-TT); Standard der Tag der Anlage. */
  giltAb: string;
}

/** Laufender Zeitraum am Tag `heute` (JJJJ-MM-TT): „2026-12“ oder „2026“. */
export function aboZeitraum(rhythmus: AboRhythmus, heute: string): string {
  return rhythmus === "monatlich" ? heute.slice(0, 7) : heute.slice(0, 4);
}

/** Passt der Zeitraum zum Rhythmus? */
export function zeitraumGueltig(rhythmus: AboRhythmus, zeitraum: string): boolean {
  if (rhythmus === "jaehrlich") return /^\d{4}$/.test(zeitraum);
  const m = /^(\d{4})-(\d{2})$/.exec(zeitraum);
  return !!m && Number(m[2]) >= 1 && Number(m[2]) <= 12;
}

function letzterTag(jahr: number, monat: number): number {
  return new Date(Date.UTC(jahr, monat, 0)).getUTCDate();
}

const zwei = (n: number) => String(n).padStart(2, "0");

/** Fälligkeitstag im Zeitraum; ist der Monat kürzer, der letzte Tag. */
export function faelligAm(v: Pick<AboVorlageKern, "rhythmus" | "tag" | "monat">, zeitraum: string): string {
  const jahr = Number(zeitraum.slice(0, 4));
  const monat = v.rhythmus === "monatlich" ? Number(zeitraum.slice(5, 7)) : (v.monat ?? 1);
  return `${jahr}-${zwei(monat)}-${zwei(Math.min(v.tag, letzterTag(jahr, monat)))}`;
}

const MONATE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];

/** „Dezember 2026“ oder „2026“. */
export function zeitraumText(zeitraum: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(zeitraum);
  return m ? `${MONATE[Number(m[2]) - 1] ?? m[2]} ${m[1]}` : zeitraum;
}

/** „monatlich am 1.“ oder „jährlich am 15.03.“ */
export function rhythmusText(v: Pick<AboVorlageKern, "rhythmus" | "tag" | "monat">): string {
  return v.rhythmus === "monatlich" ? `monatlich am ${v.tag}.` : `jährlich am ${zwei(v.tag)}.${zwei(v.monat ?? 1)}.`;
}

export interface FaelligesAbo {
  vorlageId: string;
  name: string;
  betragCents: number;
  kategorie: string;
  geldortId: string;
  firmaId: string;
  notiz: string | null;
  rhythmus: AboRhythmus;
  zeitraum: string;
  zeitraumText: string;
  faelligAm: string;
  /** Fälligkeitstag liegt vor heute. */
  ueberfaellig: boolean;
  /** Datum für die Buchung: der Fälligkeitstag, wenn er schon war, sonst heute. */
  datumVorschlag: string;
}

/** Zeitraum danach: „2026-12“ → „2027-01“, „2026“ → „2027“. */
export function naechsterZeitraum(rhythmus: AboRhythmus, z: string): string {
  const jahr = Number(z.slice(0, 4));
  if (rhythmus === "jaehrlich") return String(jahr + 1);
  const monat = Number(z.slice(5, 7));
  return monat === 12 ? `${jahr + 1}-01` : `${jahr}-${zwei(monat + 1)}`;
}

/** Überlappen sich zwei Zeiträume (gleich, oder Monat im Jahr)? Für den Rhythmuswechsel (K7). */
export function ueberlappt(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length === b.length) return false;
  return a.slice(0, 4) === b.slice(0, 4);
}

function tagePlus(tag: string, tage: number): string {
  const d = new Date(`${tag}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + tage);
  return d.toISOString().slice(0, 10);
}

/** Erster Zeitraum, dessen Fälligkeitstag auf oder nach `ab` liegt. */
export function ersterZeitraum(v: Pick<AboVorlageKern, "rhythmus" | "tag" | "monat">, ab: string): string {
  let z = aboZeitraum(v.rhythmus, ab);
  if (faelligAm(v, z) < ab) z = naechsterZeitraum(v.rhythmus, z);
  return z;
}

/**
 * Offene Zeiträume einer Vorlage: ab dem ersten (Fälligkeit ≥ `ab`) bis zum
 * letzten mit Fälligkeit ≤ heute + Vorlauf, ohne die, die ein erledigter
 * Zeitraum überlappt. Höchstens `ABO_MAX_ZEITRAEUME` (die jüngsten).
 */
export function offeneZeitraeume(
  v: Pick<AboVorlageKern, "rhythmus" | "tag" | "monat">,
  ab: string,
  heute: string,
  erledigt: readonly string[],
): string[] {
  const grenze = tagePlus(heute, ABO_VORLAUF_TAGE[v.rhythmus]);
  const out: string[] = [];
  for (let z = ersterZeitraum(v, ab), n = 0; faelligAm(v, z) <= grenze && n < 2000; z = naechsterZeitraum(v.rhythmus, z), n++) {
    if (!erledigt.some((e) => ueberlappt(e, z))) out.push(z);
  }
  return out.slice(-ABO_MAX_ZEITRAEUME);
}

/**
 * Fällige Abos: je eingeschalteter Vorlage und offenem Zeitraum eine Zeile.
 * `erledigt`: je Vorlage die gebuchten und übersprungenen Zeiträume.
 * `startTag`: Start der Lohnabrechnung (null: nichts fällig). Nach Fälligkeit, dann Name.
 */
export function faelligeAus(
  vorlagen: readonly AboVorlageKern[],
  erledigt: ReadonlyMap<string, readonly string[]>,
  heute: string,
  startTag: string | null,
): FaelligesAbo[] {
  if (!startTag) return [];
  const out: FaelligesAbo[] = [];
  for (const v of vorlagen) {
    if (!v.aktiv) continue;
    const ab = v.giltAb > startTag ? v.giltAb : startTag;
    for (const zeitraum of offeneZeitraeume(v, ab, heute, erledigt.get(v.id) ?? [])) {
      const am = faelligAm(v, zeitraum);
      out.push({
        vorlageId: v.id,
        name: v.name,
        betragCents: v.betragCents,
        kategorie: v.kategorie,
        geldortId: v.geldortId,
        firmaId: v.firmaId,
        notiz: v.notiz,
        rhythmus: v.rhythmus,
        zeitraum,
        zeitraumText: zeitraumText(zeitraum),
        faelligAm: am,
        ueberfaellig: am < heute,
        datumVorschlag: am <= heute ? am : heute,
      });
    }
  }
  return out.sort((a, b) => (a.faelligAm !== b.faelligAm ? (a.faelligAm < b.faelligAm ? -1 : 1) : a.name.localeCompare(b.name, "de")));
}

// ─── Prüfung ──────────────────────────────────────────────────────────────────

/** Eingabe einer Vorlage; ohne `giltAb` setzt der Dienst den Tag der Anlage. */
export type AboVorlageEingabe = Omit<AboVorlageKern, "id" | "giltAb"> & { giltAb: string | null };

function istTag(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

const KATEGORIEN = new Set(EXPENSE_CATEGORIES.map((k) => k.value));
const istId = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;

/**
 * Form einer Vorlage prüfen (Route und Werkzeug). Ob Geldort und Firma im
 * Workspace liegen, prüft der Dienst. `teilweise`: nur die gesendeten Felder
 * (Ändern); der Dienst prüft danach die ganze Vorlage noch einmal.
 */
export function pruefeAboVorlage(b: unknown, opt: { teilweise: true }): Ergebnis<Partial<AboVorlageEingabe>>;
export function pruefeAboVorlage(b: unknown, opt?: { teilweise?: false }): Ergebnis<AboVorlageEingabe>;
export function pruefeAboVorlage(b: unknown, opt: { teilweise?: boolean } = {}): Ergebnis<Partial<AboVorlageEingabe>> {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  const e = b as Record<string, unknown>;
  const teil = !!opt.teilweise;
  const hat = (k: string) => !teil || e[k] !== undefined;
  const w: Partial<AboVorlageEingabe> = {};

  if (hat("name")) {
    const name = typeof e.name === "string" ? e.name.trim() : "";
    if (!name) return { ok: false, fehler: "Bitte gib dem Abo einen Namen." };
    if (name.length > ABO_NAME_MAX) return { ok: false, fehler: `Der Name darf höchstens ${ABO_NAME_MAX} Zeichen haben.` };
    w.name = name;
  }
  if (hat("betragCents")) {
    const c = e.betragCents;
    if (typeof c !== "number" || !Number.isInteger(c) || c <= 0 || c > ABO_MAX_CENTS) return { ok: false, fehler: "Der Betrag muss eine ganze Zahl in Cent über 0 sein." };
    w.betragCents = c;
  }
  if (hat("kategorie")) {
    if (typeof e.kategorie !== "string" || !KATEGORIEN.has(e.kategorie)) return { ok: false, fehler: "Diese Kategorie gibt es nicht." };
    w.kategorie = e.kategorie;
  }
  if (hat("geldortId")) {
    if (!istId(e.geldortId)) return { ok: false, fehler: "Bitte wähle den Geldort, aus dem das Abo bezahlt wird." };
    w.geldortId = e.geldortId;
  }
  if (hat("firmaId")) {
    if (!istId(e.firmaId)) return { ok: false, fehler: "Bitte wähle die Firma, zu der die Kosten gehören." };
    w.firmaId = e.firmaId;
  }
  if (hat("rhythmus")) {
    if (!(ABO_RHYTHMEN as readonly unknown[]).includes(e.rhythmus)) return { ok: false, fehler: "Der Rhythmus muss monatlich oder jährlich sein." };
    w.rhythmus = e.rhythmus as AboRhythmus;
  }
  if (hat("tag")) {
    if (typeof e.tag !== "number" || !Number.isInteger(e.tag) || e.tag < 1 || e.tag > 31) return { ok: false, fehler: "Der Tag muss zwischen 1 und 31 liegen." };
    w.tag = e.tag;
  }
  if (!teil || e.monat !== undefined || e.rhythmus !== undefined) {
    const monat = e.monat === undefined || e.monat === null || e.monat === "" ? null : e.monat;
    if (w.rhythmus === "jaehrlich" || (teil && e.rhythmus === undefined && monat !== null)) {
      if (typeof monat !== "number" || !Number.isInteger(monat) || monat < 1 || monat > 12) return { ok: false, fehler: "Bei jährlich fehlt der Monat (1 bis 12)." };
      w.monat = monat;
    } else if (w.rhythmus === "monatlich") {
      w.monat = null;
    }
  }
  if (hat("notiz")) {
    const n = e.notiz === undefined || e.notiz === null ? "" : e.notiz;
    if (typeof n !== "string") return { ok: false, fehler: "Die Notiz muss Text sein." };
    if (n.trim().length > ABO_NOTIZ_MAX) return { ok: false, fehler: `Die Notiz darf höchstens ${ABO_NOTIZ_MAX} Zeichen haben.` };
    w.notiz = n.trim() || null;
  }
  if (hat("aktiv")) {
    if (e.aktiv !== undefined && typeof e.aktiv !== "boolean") return { ok: false, fehler: "aktiv muss ja oder nein sein." };
    w.aktiv = e.aktiv === undefined ? true : e.aktiv;
  }
  if (hat("giltAb")) {
    const g = e.giltAb === undefined || e.giltAb === null || e.giltAb === "" ? null : e.giltAb;
    if (g !== null && !istTag(g)) return { ok: false, fehler: "„Fällig ab“ muss ein Datum sein." };
    w.giltAb = g;
  }
  if (teil && Object.keys(w).length === 0) return { ok: false, fehler: "Es gibt nichts zu ändern." };
  return { ok: true, wert: w };
}
