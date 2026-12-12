/**
 * Abo-Vorlagen (P4, stand.md Punkt 11), rein und ohne Datenbank: Zeitraum,
 * Fälligkeit, Texte und die Prüfung einer Vorlage.
 *
 * Eine Vorlage bucht nie von selbst (Entwurf, Nicht-Ziel). Fällig ist sie im
 * laufenden Zeitraum (Monat oder Jahr), solange dafür keine nicht stornierte
 * Ausgabe aus dieser Vorlage gebucht und der Zeitraum nicht übersprungen ist.
 */
import { EXPENSE_CATEGORIES } from "./expense-categories";

export const ABO_RHYTHMEN = ["monatlich", "jaehrlich"] as const;
export type AboRhythmus = (typeof ABO_RHYTHMEN)[number];

export const ABO_RHYTHMUS_TEXT: Record<AboRhythmus, string> = { monatlich: "monatlich", jaehrlich: "jährlich" };

/** Obergrenze je Abo (wie eine Ausgabe). */
export const ABO_MAX_CENTS = 1_000_000_000;
export const ABO_NAME_MAX = 80;
export const ABO_NOTIZ_MAX = 500;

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

/**
 * Fällige Abos: aktive Vorlagen ohne gebuchte Ausgabe und ohne „überspringen“
 * im laufenden Zeitraum. Schlüssel der Mengen: `<vorlageId>|<zeitraum>`.
 * Nach Fälligkeit, dann Name.
 */
export function faelligeAus(
  vorlagen: readonly AboVorlageKern[],
  erledigt: { gebucht: ReadonlySet<string>; uebersprungen: ReadonlySet<string> },
  heute: string,
): FaelligesAbo[] {
  const out: FaelligesAbo[] = [];
  for (const v of vorlagen) {
    if (!v.aktiv) continue;
    const zeitraum = aboZeitraum(v.rhythmus, heute);
    const key = `${v.id}|${zeitraum}`;
    if (erledigt.gebucht.has(key) || erledigt.uebersprungen.has(key)) continue;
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
  return out.sort((a, b) => (a.faelligAm !== b.faelligAm ? (a.faelligAm < b.faelligAm ? -1 : 1) : a.name.localeCompare(b.name, "de")));
}

// ─── Prüfung ──────────────────────────────────────────────────────────────────

export type AboVorlageEingabe = Omit<AboVorlageKern, "id">;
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
  if (teil && Object.keys(w).length === 0) return { ok: false, fehler: "Es gibt nichts zu ändern." };
  return { ok: true, wert: w };
}
