// Geldorte: Typen und Bestandsrechnung (rein, ohne Datenbankzugriff).
// Hinweis: Diese Datei darf nichts aus dem Schema importieren, das Schema
// importiert die Typen von hier.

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

export interface GeldUebersicht {
  orte: GeldortAnsicht[];
  offeneLoehneCents: number;
  inhaberSchuldCents: number;
  firmen: { id: string; name: string }[];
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

export function zahlwegText(art: GeldortArt): string {
  if (art === "bank" || art === "fremdkonto") return "Überweisung";
  if (art === "paypal") return "PayPal";
  if (art === "inhaber") return "privat ausgelegt";
  return "bar";
}
