/**
 * Wie der Restbetrag nach der Anzahlung vor Ort bezahlt wird (KV/AB, AGB Kottke § 4 Abs. 4 und § 7).
 * Liegt in `quotations.document_details.restzahlung` und geht als
 * `document_details.restzahlung` an die VPS-Vorlage; das Kundenportal zeigt denselben Satz.
 * Fehlt der Wert, gilt der Standard: bar oder Echtzeitüberweisung direkt nach Abschluss.
 *
 * - bar: komplett bar an die Crew vor Ort
 * - echtzeit: komplett per Echtzeitüberweisung, solange die Crew vor Ort ist
 * - bar_echtzeit: `barEur` bar, der Rest per Echtzeitüberweisung
 *
 * Ein späteres Zahlungsziel („auf Rechnung“) gibt es bewusst nicht: Fälligkeit
 * (`faelligAm`), Mahnlauf und Portal gehen vom Tag des Einsatzes aus.
 */
export type RestzahlungArt = "bar" | "echtzeit" | "bar_echtzeit";

export interface Restzahlung {
  art: RestzahlungArt;
  barEur?: number;
}

export const RESTZAHLUNG_ARTEN: readonly RestzahlungArt[] = ["bar", "echtzeit", "bar_echtzeit"];

export class RestzahlungFehler extends Error {}

/**
 * Prüft und bereinigt einen Wert aus Dialog oder API. `null` heißt Standard.
 * Wirft `RestzahlungFehler` bei ungültigen Angaben.
 */
export function restzahlungPruefen(wert: unknown): Restzahlung | null {
  if (wert == null) return null;
  if (typeof wert !== "object") throw new RestzahlungFehler("restzahlung muss ein Objekt oder null sein.");
  const { art, barEur } = wert as Record<string, unknown>;
  if (!RESTZAHLUNG_ARTEN.includes(art as RestzahlungArt)) {
    throw new RestzahlungFehler(`restzahlung.art muss eines von ${RESTZAHLUNG_ARTEN.join(" | ")} sein.`);
  }
  if (art === "bar_echtzeit") {
    const bar = Number(barEur);
    if (!Number.isFinite(bar) || bar <= 0) throw new RestzahlungFehler("Bitte den Baranteil in Euro angeben (größer als 0).");
    return { art, barEur: Math.round(bar * 100) / 100 };
  }
  return { art: art as RestzahlungArt };
}

/** Wie `restzahlungPruefen`, aber ungültige gespeicherte Werte zählen als Standard (Vorbelegung, Portal). */
export function restzahlungLesen(wert: unknown): Restzahlung | null {
  try {
    return restzahlungPruefen(wert);
  } catch {
    return null;
  }
}

function euro(betrag: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(betrag);
}

/**
 * Kundensatz zur vereinbarten Restzahlung, ohne Du/Sie (wie der Standardsatz im Portal).
 * `null` beim Standard: dann gilt der allgemeine Satz.
 */
export function restzahlungSatz(r: Restzahlung | null, umzug: boolean): string | null {
  if (!r) return null;
  // Umzug: Zug um Zug bei Ablieferung (AGB § 4 Abs. 3, § 7 Abs. 2), nicht erst „nach dem Umzug“.
  const wann = umzug
    ? "am Umzugstag bei Ablieferung, auf Verlangen vor dem Entladen der letzten Teile,"
    : "am Einsatztag direkt nach dem Einsatz";
  switch (r.art) {
    case "bar":
      return `Der Restbetrag ist ${wann} in bar an das Team vor Ort zu zahlen.`;
    case "echtzeit":
      return `Der Restbetrag ist ${wann} per Echtzeitüberweisung zu zahlen, solange das Team vor Ort ist.`;
    case "bar_echtzeit":
      return `Vom Restbetrag sind ${wann} ${euro(r.barEur ?? 0)} in bar an das Team vor Ort und der übrige Betrag per Echtzeitüberweisung zu zahlen.`;
  }
}
