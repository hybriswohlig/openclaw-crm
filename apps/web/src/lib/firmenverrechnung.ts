/**
 * Verrechnung zwischen den Firmen (Entwurf 4.7, Paket P4), rein und ohne
 * Datenbank.
 *
 * Abgeleitet, keine eigene Buchung: Jede Auszahlung, Ausgabe (bei einer
 * aufgeteilten Ausgabe jeder Anteil) oder Kundenzahlung, bei der die Firma des
 * Geldorts nicht die Firma des Lohns oder Auftrags ist, ergibt einen Posten mit
 * Richtung. Jede Umbuchung zwischen Geldorten verschiedener Firmen (gleich
 * welcher Art, Fixwelle 1 W3) und ihr Storno gleichen aus. Saldo je
 * Firmenpaar = Summe der Posten mit Richtung.
 *
 * Richtung, immer „wer schuldet wem“:
 * - Auszahlung und Ausgabe: Das Geld der Geldort-Firma bezahlt etwas der
 *   anderen Firma. Die andere Firma schuldet der Geldort-Firma.
 * - Kundenzahlung: Das Geld einer Firma landet in einem Geldort der anderen.
 *   Die Geldort-Firma schuldet der Firma des Auftrags.
 * - Umbuchung von Geldort A nach Geldort B verschiedener Firmen: A hat an B
 *   gezahlt. Das zählt wie „B schuldet A“ und hebt so eine Schuld von A an B auf.
 * Ein negativer Betrag (Storno, Gegenzeile) dreht die Richtung; Original und
 * Storno heben sich auf.
 *
 * Gezählt wird wie im Bestand: nur mit Geldort und nur mit Buchungsdatum ab dem
 * Startdatum des Geldorts (bei einer Umbuchung ab dem späteren der beiden),
 * und erst, wenn die Lohnabrechnung gestartet ist (`featureStart`). Ein Storno
 * folgt seinem Original: Es zählt genau dann, wenn das Original zählt (das
 * Storno einer Kundenzahlung trägt das Tagesdatum, Fixwelle 1 K1).
 */

export type VerrechnungArt = "auszahlung" | "ausgabe" | "einnahme" | "ausgleich" | "umbuchung";

export interface VerrechnungOrt {
  id: string;
  firmaId: string;
  name: string;
  /** Ab diesem Tag zählen Buchungen (wie im Bestand). */
  startDatum: string;
}

interface Gemeinsam {
  id: string;
  /** JJJJ-MM-TT */
  datum: string;
  /** Mit Vorzeichen: negativ heißt Storno oder Gegenzeile. */
  betragCents: number;
  geldortId: string | null;
  /** Zu dieser Zeile gibt es eine Gegenbuchung. */
  storniert: boolean;
  /** Nur bei einem Storno: Datum des Originals. Ob das Storno zählt, entscheidet dieses Datum. */
  originalDatum?: string | null;
}

export interface VerrechnungAuszahlungRoh extends Gemeinsam {
  /** Firma des Lohns (gespeicherte Firma der Zeile, sonst die des Auftrags). */
  firmaId: string | null;
  employeeId: string;
  employeeName: string | null;
  dealId: string | null;
  dealName: string | null;
}

export interface VerrechnungAnteilRoh {
  dealId: string;
  dealName: string | null;
  /** Firma des Auftrags; null: dann gilt die Firma der Ausgabe. */
  firmaId: string | null;
  /** Mit Vorzeichen wie die Ausgabe. */
  betragCents: number;
}

export interface VerrechnungAusgabeRoh extends Gemeinsam {
  /** Firma der Ausgabe (bei einem Auftrag die des Auftrags). */
  firmaId: string | null;
  text: string;
  dealId: string | null;
  dealName: string | null;
  /** Leer: keine Aufteilung. */
  anteile: VerrechnungAnteilRoh[];
}

export interface VerrechnungEinnahmeRoh extends Gemeinsam {
  /** Firma des Auftrags (gespeicherte Firma der Zahlung, sonst die des Auftrags). */
  firmaId: string | null;
  text: string;
  dealId: string | null;
  dealName: string | null;
}

export interface VerrechnungUmbuchungRoh {
  id: string;
  datum: string;
  /** Immer positiv; ein Storno hat die Orte vertauscht. */
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
  /** Art `firmenausgleich` (oder deren Storno): Posten „ausgleich“, sonst „umbuchung“. */
  istAusgleich: boolean;
  /** Diese Zeile ist das Storno einer Umbuchung. */
  istStorno: boolean;
  storniert: boolean;
  /** Fertiger Text, etwa „Abhebung: Wechselgeld“ (der Aufrufer kennt die Texte der Arten). */
  text: string;
}

export interface VerrechnungRoh {
  auszahlungen: VerrechnungAuszahlungRoh[];
  ausgaben: VerrechnungAusgabeRoh[];
  einnahmen: VerrechnungEinnahmeRoh[];
  umbuchungen: VerrechnungUmbuchungRoh[];
}

export interface VerrechnungPosten {
  /** Eindeutig je Posten; bei einem Anteil `<Ausgabe>:<Auftrag>`. */
  id: string;
  /** Die Buchung, aus der der Posten kommt (Ausgabe, Zahlung, Kontozeile, Umbuchung). */
  quelleId: string;
  art: VerrechnungArt;
  datum: string;
  /** Immer positiv; die Richtung steht in Schuldner und Gläubiger. */
  betragCents: number;
  schuldnerFirmaId: string;
  glaeubigerFirmaId: string;
  geldortId: string;
  geldortName: string;
  text: string;
  dealId: string | null;
  dealName: string | null;
  employeeId: string | null;
  employeeName: string | null;
  /** Die Quellzeile ist selbst ein Storno oder eine Gegenzeile. */
  umkehr: boolean;
  /** Zur Quellzeile gibt es eine Gegenbuchung. */
  storniert: boolean;
  /** Nur bei einem Anteil einer aufgeteilten Ausgabe. */
  anteil: { gesamtCents: number; auftraege: number } | null;
}

/** Saldo eines Firmenpaars; `betragCents` 0 heißt quitt (dann Schuldner und Gläubiger null). */
export interface FirmenSaldo {
  /** Die beiden Firmen, nach id sortiert. */
  firmen: [string, string];
  schuldnerFirmaId: string | null;
  glaeubigerFirmaId: string | null;
  betragCents: number;
}

function richtung(betragCents: number, schuldner: string, glaeubiger: string) {
  return betragCents >= 0
    ? { betragCents, schuldnerFirmaId: schuldner, glaeubigerFirmaId: glaeubiger, umkehr: false }
    : { betragCents: -betragCents, schuldnerFirmaId: glaeubiger, glaeubigerFirmaId: schuldner, umkehr: true };
}

/**
 * Posten aus den Rohzeilen. `startTag` null (Lohnabrechnung nicht gestartet):
 * keine Posten. Sortiert nach Datum absteigend, dann nach id.
 */
export function postenAus(roh: VerrechnungRoh, orte: readonly VerrechnungOrt[], startTag: string | null): VerrechnungPosten[] {
  if (!startTag) return [];
  const ortVon = new Map(orte.map((o) => [o.id, o]));
  const out: VerrechnungPosten[] = [];
  /** Wie der Bestand: ab dem Startdatum des Geldorts; ein Storno nach dem Datum seines Originals. */
  const zaehlt = (z: { datum: string; originalDatum?: string | null }, betragCents: number, ...orteDerZeile: VerrechnungOrt[]) => {
    const tag = z.originalDatum ?? z.datum;
    return betragCents !== 0 && orteDerZeile.every((o) => tag >= o.startDatum);
  };

  for (const z of roh.auszahlungen) {
    const ort = z.geldortId ? ortVon.get(z.geldortId) : undefined;
    if (!ort || !z.firmaId || ort.firmaId === z.firmaId || !zaehlt(z, z.betragCents, ort)) continue;
    out.push({
      id: z.id,
      quelleId: z.id,
      art: "auszahlung",
      datum: z.datum,
      ...richtung(z.betragCents, z.firmaId, ort.firmaId),
      geldortId: ort.id,
      geldortName: ort.name,
      text: `Auszahlung an ${z.employeeName ?? "Mitarbeiter"}`,
      dealId: z.dealId,
      dealName: z.dealName,
      employeeId: z.employeeId,
      employeeName: z.employeeName,
      storniert: z.storniert,
      anteil: null,
    });
  }

  for (const a of roh.ausgaben) {
    const ort = a.geldortId ? ortVon.get(a.geldortId) : undefined;
    if (!ort || !zaehlt(a, a.betragCents, ort)) continue;
    if (a.anteile.length === 0) {
      if (!a.firmaId || ort.firmaId === a.firmaId) continue;
      out.push({
        id: a.id,
        quelleId: a.id,
        art: "ausgabe",
        datum: a.datum,
        ...richtung(a.betragCents, a.firmaId, ort.firmaId),
        geldortId: ort.id,
        geldortName: ort.name,
        text: a.text,
        dealId: a.dealId,
        dealName: a.dealName,
        employeeId: null,
        employeeName: null,
        storniert: a.storniert,
        anteil: null,
      });
      continue;
    }
    for (const t of a.anteile) {
      const firma = t.firmaId ?? a.firmaId;
      if (!firma || firma === ort.firmaId || t.betragCents === 0) continue;
      out.push({
        id: `${a.id}:${t.dealId}`,
        quelleId: a.id,
        art: "ausgabe",
        datum: a.datum,
        ...richtung(t.betragCents, firma, ort.firmaId),
        geldortId: ort.id,
        geldortName: ort.name,
        text: a.text,
        dealId: t.dealId,
        dealName: t.dealName,
        employeeId: null,
        employeeName: null,
        storniert: a.storniert,
        anteil: { gesamtCents: Math.abs(a.betragCents), auftraege: a.anteile.length },
      });
    }
  }

  for (const e of roh.einnahmen) {
    const ort = e.geldortId ? ortVon.get(e.geldortId) : undefined;
    if (!ort || !e.firmaId || ort.firmaId === e.firmaId || !zaehlt(e, e.betragCents, ort)) continue;
    out.push({
      id: e.id,
      quelleId: e.id,
      art: "einnahme",
      datum: e.datum,
      // Das Geld der Auftragsfirma liegt bei der Geldort-Firma: die schuldet es.
      ...richtung(e.betragCents, ort.firmaId, e.firmaId),
      geldortId: ort.id,
      geldortName: ort.name,
      text: e.text,
      dealId: e.dealId,
      dealName: e.dealName,
      employeeId: null,
      employeeName: null,
      storniert: e.storniert,
      anteil: null,
    });
  }

  for (const u of roh.umbuchungen) {
    const von = u.vonGeldortId ? ortVon.get(u.vonGeldortId) : undefined;
    const nach = u.nachGeldortId ? ortVon.get(u.nachGeldortId) : undefined;
    if (!von || !nach || von.firmaId === nach.firmaId || !zaehlt(u, u.betragCents, von, nach)) continue;
    out.push({
      id: u.id,
      quelleId: u.id,
      art: u.istAusgleich ? "ausgleich" : "umbuchung",
      datum: u.datum,
      // Von hat an Nach gezahlt: wie „Nach schuldet Von“.
      betragCents: Math.abs(u.betragCents),
      schuldnerFirmaId: nach.firmaId,
      glaeubigerFirmaId: von.firmaId,
      umkehr: u.istStorno,
      geldortId: von.id,
      geldortName: `${von.name} nach ${nach.name}`,
      text: u.text,
      dealId: null,
      dealName: null,
      employeeId: null,
      employeeName: null,
      storniert: u.storniert,
      anteil: null,
    });
  }

  return out.sort((x, y) => (x.datum !== y.datum ? (x.datum < y.datum ? 1 : -1) : x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

function paarSchluessel(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** Saldo je Firmenpaar aus den Posten; Paare in der Reihenfolge ihrer Schlüssel. */
export function saldenAus(posten: readonly Pick<VerrechnungPosten, "schuldnerFirmaId" | "glaeubigerFirmaId" | "betragCents">[]): FirmenSaldo[] {
  // Je Paar (a, b) mit a < b: positiv heißt „a schuldet b“.
  const je = new Map<string, { firmen: [string, string]; cents: number }>();
  for (const p of posten) {
    const firmen = paarSchluessel(p.schuldnerFirmaId, p.glaeubigerFirmaId);
    const key = firmen.join("|");
    const s = je.get(key) ?? { firmen, cents: 0 };
    s.cents += p.schuldnerFirmaId === firmen[0] ? p.betragCents : -p.betragCents;
    je.set(key, s);
  }
  return [...je.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, s]) => ({
      firmen: s.firmen,
      schuldnerFirmaId: s.cents === 0 ? null : s.cents > 0 ? s.firmen[0] : s.firmen[1],
      glaeubigerFirmaId: s.cents === 0 ? null : s.cents > 0 ? s.firmen[1] : s.firmen[0],
      betragCents: Math.abs(s.cents),
    }));
}

/**
 * Wirkung eines Postens auf den Saldo seines Paars, aus Sicht von
 * `schuldnerSicht` (die Firma, deren Schuld positiv zählt): + erhöht ihre
 * Schuld, − senkt sie. Die Summe der Wirkungen eines Paars ist der Saldo aus
 * dieser Sicht.
 */
export function wirkungCents(p: Pick<VerrechnungPosten, "schuldnerFirmaId" | "betragCents">, schuldnerSicht: string): number {
  return p.schuldnerFirmaId === schuldnerSicht ? p.betragCents : -p.betragCents;
}

/** „Ceylan schuldet Kottke 340,00 €“ oder „Kottke und Ceylan sind quitt.“ (Namen vom Aufrufer). */
export function saldoSatz(s: FirmenSaldo, name: (firmaId: string) => string, euro: (cents: number) => string): string {
  if (!s.schuldnerFirmaId || !s.glaeubigerFirmaId || s.betragCents === 0) return `${name(s.firmen[0])} und ${name(s.firmen[1])} sind quitt.`;
  return `${name(s.schuldnerFirmaId)} schuldet ${name(s.glaeubigerFirmaId)} ${euro(s.betragCents)}`;
}
