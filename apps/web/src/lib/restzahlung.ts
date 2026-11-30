/**
 * Wie der Restbetrag nach der Anzahlung bezahlt wird (KV/AB, AGB Kottke § 4 Abs. 4 und § 7).
 * Liegt in `quotations.document_details.restzahlung` und geht als
 * `document_details.restzahlung` an die VPS-Vorlage. Fehlt der Wert, gilt der
 * Standardtext: bar oder Echtzeitüberweisung direkt nach Abschluss.
 *
 * - bar: komplett bar an die Crew vor Ort
 * - echtzeit: komplett per Echtzeitüberweisung, solange die Crew vor Ort ist
 * - bar_echtzeit: `barEur` bar, der Rest per Echtzeitüberweisung
 * - rechnung: Zahlung im Nachgang auf Rechnung, `zielTage` Tage Zahlungsziel
 */
export type RestzahlungArt = "bar" | "echtzeit" | "bar_echtzeit" | "rechnung";

export interface Restzahlung {
  art: RestzahlungArt;
  barEur?: number;
  zielTage?: number;
}

export const RESTZAHLUNG_ARTEN: readonly RestzahlungArt[] = ["bar", "echtzeit", "bar_echtzeit", "rechnung"];
export const ZIEL_TAGE_STANDARD = 14;

export class RestzahlungFehler extends Error {}

/**
 * Prüft und bereinigt einen Wert aus Dialog oder API. `null` heißt Standard.
 * Wirft `RestzahlungFehler` bei ungültigen Angaben.
 */
export function restzahlungPruefen(wert: unknown): Restzahlung | null {
  if (wert == null) return null;
  if (typeof wert !== "object") throw new RestzahlungFehler("restzahlung muss ein Objekt oder null sein.");
  const { art, barEur, zielTage } = wert as Record<string, unknown>;
  if (!RESTZAHLUNG_ARTEN.includes(art as RestzahlungArt)) {
    throw new RestzahlungFehler(`restzahlung.art muss eines von ${RESTZAHLUNG_ARTEN.join(" | ")} sein.`);
  }
  if (art === "bar_echtzeit") {
    const bar = Number(barEur);
    if (!Number.isFinite(bar) || bar <= 0) throw new RestzahlungFehler("Bitte den Baranteil in Euro angeben (größer als 0).");
    return { art, barEur: Math.round(bar * 100) / 100 };
  }
  if (art === "rechnung") {
    const tage = zielTage == null || zielTage === "" ? ZIEL_TAGE_STANDARD : Number(zielTage);
    if (!Number.isInteger(tage) || tage < 1 || tage > 60) throw new RestzahlungFehler("Das Zahlungsziel muss zwischen 1 und 60 Tagen liegen.");
    return { art, zielTage: tage };
  }
  return { art: art as RestzahlungArt };
}

/** Wie `restzahlungPruefen`, aber ungültige gespeicherte Werte zählen als Standard (Vorbelegung). */
export function restzahlungLesen(wert: unknown): Restzahlung | null {
  try {
    return restzahlungPruefen(wert);
  } catch {
    return null;
  }
}
