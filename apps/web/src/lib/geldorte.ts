// Geldorte: Typen und Bestandsrechnung (rein, ohne Datenbankzugriff).
// Hinweis: Diese Datei darf nichts aus dem Schema importieren, das Schema
// importiert die Typen von hier.
import type { FirmenSaldo } from "./firmenverrechnung";

export const GELDORT_ARTEN = ["bank", "paypal", "bar", "person", "inhaber", "fremdkonto"] as const;
export type GeldortArt = (typeof GELDORT_ARTEN)[number];

export const GELDORT_ART_TEXT: Record<GeldortArt, string> = {
  bank: "Bankkonto",
  paypal: "PayPal",
  bar: "Barkasse",
  person: "Bargeld bei Mitarbeiter",
  inhaber: "Inhaber privat",
  fremdkonto: "Fremdkonto",
};

export const UMBUCHUNG_ARTEN = ["abhebung", "einzahlung", "abgabe", "inhaber", "firmenausgleich", "sonstiges", "storno"] as const;
export type UmbuchungArt = (typeof UMBUCHUNG_ARTEN)[number];

export interface Geldfluss {
  datum: string;
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
}

export interface GeldortAnsicht {
  id: string;
  firmaId: string;
  firmaName: string;
  art: GeldortArt;
  name: string;
  liegtBei: string | null;
  employeeId: string | null;
  bestandCents: number;
  aktiv: boolean;
  startbestandCents: number;
  startDatum: string;
}

/** Negativer Bestand eines Inhaber-Geldorts: so viel schuldet die Firma dem Inhaber. */
export interface InhaberSchuld {
  geldortId: string;
  geldortName: string;
  firmaId: string;
  firmaName: string;
  /** Immer positiv. */
  betragCents: number;
}

export interface GeldUebersicht {
  orte: GeldortAnsicht[];
  offeneLoehneCents: number;
  inhaberSchuldCents: number;
  /** Je Inhaber-Geldort im Minus (auch stillgelegte), Summe = `inhaberSchuldCents` (P4). */
  inhaberSchulden: InhaberSchuld[];
  /** Stand der Verrechnung zwischen den Firmen je Paar, aus `services/firmenverrechnung.ts` (P4). */
  firmenStand: FirmenSaldo[];
  firmen: { id: string; name: string }[];
  /**
   * Lohn und Geld sind gestartet: es gibt einen Geldort außer Art `person`
   * (auch stillgelegt), wie bei `featureStart`. Sonst lehnt der Server
   * Auszahlungen mit `NICHT_EINGERICHTET_TEXT` ab.
   */
  eingerichtet: boolean;
}

export type BewegungArt = "einnahme" | "ausgabe" | "auszahlung" | "umbuchung";

export interface Bewegung {
  id: string;
  art: BewegungArt;
  datum: string;
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
  firmaId: string | null;
  text: string;
  dealId: string | null;
  dealName: string | null;
  employeeId: string | null;
  employeeName: string | null;
  beleg: string | null;
  sammelId: string | null;
  /**
   * Die Quellzeile hatte einen negativen Betrag: sie bucht eine Bewegung
   * ihrer Art zurück (Storno einer Zahlung, Gegenzeile einer Auszahlung,
   * negative Ausgabe). `betragCents` ist immer positiv; ohne Geldort trägt
   * nur dieses Feld die Richtung. Umbuchungen: immer false.
   */
  umkehr: boolean;
  /** Art der Umbuchung (nur bei `art` umbuchung, sonst null). */
  umbuchungArt?: UmbuchungArt | null;
  /**
   * Schon zurückgebucht: Umbuchung oder Auszahlung mit Gegenzeile
   * (`storniertVonId`), Zahlung oder Ausgabe mit Stornozeile.
   */
  storniert?: boolean;
  /** Ausgabe: auf so viele Aufträge aufgeteilt (P1b); sonst fehlt das Feld oder ist 0. */
  anteile?: number;
  /** Ausgabe: ein Mitarbeiter hat privat ausgelegt (Storno nur über sein Konto). */
  privat?: boolean;
}

/** Start plus Zugänge minus Abgänge, nur Flüsse ab dem Startdatum des Geldorts. */
export function bestandCents(
  ort: { id: string; startbestandCents: number; startDatum: string },
  fluesse: readonly Geldfluss[]
): number {
  let s = ort.startbestandCents;
  for (const f of fluesse) {
    if (f.datum < ort.startDatum) continue;
    if (f.nachGeldortId === ort.id) s += f.betragCents;
    if (f.vonGeldortId === ort.id) s -= f.betragCents;
  }
  return s;
}

/** Zahlweg zur Art des Geldorts. Jede Art steht ausdrücklich da; eine neue Art bricht hier den Typcheck. */
export function zahlwegText(art: GeldortArt): string {
  switch (art) {
    case "bank":
    case "fremdkonto":
      return "Überweisung";
    case "paypal":
      return "PayPal";
    case "inhaber":
      return "privat ausgelegt";
    case "bar":
    case "person":
      return "bar";
    default: {
      const unbekannt: never = art;
      return unbekannt;
    }
  }
}

// ─── Umbuchung prüfen ─────────────────────────────────────────────────────────

/** Obergrenze je Umbuchung (Spalte `betrag_cents` ist integer). */
export const UMBUCHUNG_MAX_CENTS = 1_000_000_000;

export type UmbuchungFehler =
  | "BETRAG_UNGUELTIG"
  | "ORT_FEHLT"
  | "ORTE_GLEICH"
  | "ORT_UNBEKANNT"
  | "ORT_INAKTIV"
  | "AUSGLEICH_GLEICHE_FIRMA"
  | "ART_UNGUELTIG";

/**
 * Prüfregeln einer Umbuchung (rein). `orte` sind die Geldorte des Workspace
 * (mindestens die beiden beteiligten). Ein Ort, der dort fehlt, gilt als
 * unbekannt. `storno` kommt nie von außen, das schreibt nur
 * `umbuchungStornieren`. `firmenausgleich` braucht beide Orte, und die
 * gehören verschiedenen Firmen.
 */
export function pruefeUmbuchung(
  e: { betragCents: number; vonGeldortId: string | null; nachGeldortId: string | null; art: UmbuchungArt },
  orte: { id: string; firmaId: string; aktiv: boolean }[]
): UmbuchungFehler | null {
  if (!(UMBUCHUNG_ARTEN as readonly string[]).includes(e.art) || e.art === "storno") return "ART_UNGUELTIG";
  if (!Number.isInteger(e.betragCents) || e.betragCents <= 0 || e.betragCents > UMBUCHUNG_MAX_CENTS) return "BETRAG_UNGUELTIG";
  if (!e.vonGeldortId && !e.nachGeldortId) return "ORT_FEHLT";
  if (e.vonGeldortId === e.nachGeldortId) return "ORTE_GLEICH";
  const beteiligt: { id: string; firmaId: string; aktiv: boolean }[] = [];
  for (const id of [e.vonGeldortId, e.nachGeldortId]) {
    if (!id) continue;
    const ort = orte.find((o) => o.id === id);
    if (!ort) return "ORT_UNBEKANNT";
    beteiligt.push(ort);
  }
  // Bargeldabgabe: der Ort der Person darf stillgelegt sein (Person ist weg,
  // das kassierte Geld kommt trotzdem in die Kasse). Das Ziel muss aktiv sein.
  const quelleDarfInaktiv = e.art === "abgabe";
  for (const o of beteiligt) {
    if (o.aktiv) continue;
    if (quelleDarfInaktiv && o.id === e.vonGeldortId) continue;
    return "ORT_INAKTIV";
  }
  if (e.art === "firmenausgleich") {
    if (beteiligt.length < 2) return "ORT_FEHLT";
    if (beteiligt[0].firmaId === beteiligt[1].firmaId) return "AUSGLEICH_GLEICHE_FIRMA";
  }
  return null;
}

// ─── Geldort an Zahlung und Ausgabe ───────────────────────────────────────────

/**
 * Zahlende Firma einer Ausgabe aus einem Geldort (Entwurf 3.2): Ist sie leer,
 * wird sie die Firma des Geldorts, wenn diese von der Firma der Ausgabe
 * abweicht (Quersubvention), sonst bleibt sie leer. Ist sie gesetzt, muss sie
 * zur Firma des Geldorts passen.
 */
export function zahlendeFirmaMitGeldort(e: {
  firmaId: string | null;
  zahlendeFirmaId: string | null | undefined;
  geldortFirmaId: string;
}): { ok: true; zahlendeFirmaId: string | null } | { ok: false } {
  if (e.zahlendeFirmaId) {
    return e.zahlendeFirmaId === e.geldortFirmaId ? { ok: true, zahlendeFirmaId: e.zahlendeFirmaId } : { ok: false };
  }
  return { ok: true, zahlendeFirmaId: e.geldortFirmaId !== e.firmaId ? e.geldortFirmaId : null };
}

export type GeldortBuchungCode =
  | "UNBEKANNT"
  | "INAKTIV"
  | "ZAHLENDE_FIRMA"
  | "PRIVAT_MIT_GELDORT"
  | "ABGEGEBEN"
  | "STORNIERT"
  | "KEINE_BARKASSE"
  | "AUSGABE_GESPERRT";

export const GELDORT_BUCHUNG_TEXT: Record<GeldortBuchungCode, string> = {
  UNBEKANNT: "Diesen Geldort gibt es nicht.",
  INAKTIV: "Dieser Geldort ist stillgelegt.",
  ZAHLENDE_FIRMA: "Die zahlende Firma passt nicht zum Geldort.",
  PRIVAT_MIT_GELDORT: "Privat ausgelegt hat keinen Geldort. Wähl eins von beiden.",
  ABGEGEBEN: "Das Bargeld dieser Zahlung ist schon abgegeben. Storniere zuerst die Abgabe.",
  STORNIERT: "Diese Zahlung ist storniert. Der Geldort lässt sich nicht mehr ändern.",
  KEINE_BARKASSE: "Für diese Firma gibt es noch keine Barkasse. Leg sie unter Einstellungen › Geld an.",
  AUSGABE_GESPERRT:
    "Diese Ausgabe ist aufgeteilt oder storniert. Betrag, Datum, Geldort und Auftrag änderst du über Stornieren und neu buchen.",
};

/** `AUSGABE_GESPERRT` bei einer Ausgabe, die zu einer Auslage im Mitarbeiterkonto gehört (Lohn P2). */
export const AUSLAGE_GESPERRT_TEXT = "Diese Ausgabe gehört zu einer Auslage im Mitarbeiterkonto. Storniere sie dort.";

/** Fehler beim Geldort einer Zahlung oder Ausgabe. `ABGEGEBEN`, `STORNIERT` und `KEINE_BARKASSE` sind 409, der Rest 400. */
export class GeldortBuchungFehler extends Error {
  readonly code: GeldortBuchungCode;
  readonly status: 400 | 409;
  /** `text`: genauerer Satz als der Standard des Codes (z. B. Auslage, Lohn P2). */
  constructor(code: GeldortBuchungCode, text?: string) {
    super(text ?? GELDORT_BUCHUNG_TEXT[code]);
    this.name = "GeldortBuchungFehler";
    this.code = code;
    this.status = code === "ABGEGEBEN" || code === "STORNIERT" || code === "KEINE_BARKASSE" || code === "AUSGABE_GESPERRT" ? 409 : 400;
  }
}

// ─── Start der Lohn- und Geldlogik ────────────────────────────────────────────

/** Text für 409, solange der Workspace keinen echten Geldort hat (`featureStart` null). */
export const NICHT_EINGERICHTET_TEXT =
  "Die Lohnabrechnung ist noch nicht eingerichtet. Zuerst müssen die Geldorte angelegt sein (Einstellungen › Geld).";

/**
 * Lohn oder Auszahlung buchen, bevor die neue Logik gestartet ist (kein Geldort
 * außer Art person). Routen antworten 409, der Hook „Durchgeführt“ schluckt es still.
 */
export class LohnNichtEingerichtet extends Error {
  readonly code = "NICHT_EINGERICHTET" as const;
  constructor() {
    super(NICHT_EINGERICHTET_TEXT);
    this.name = "LohnNichtEingerichtet";
  }
}
