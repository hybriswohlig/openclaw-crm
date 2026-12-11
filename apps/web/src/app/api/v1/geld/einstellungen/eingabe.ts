/**
 * Eingabe für `PATCH /api/v1/geld/einstellungen`, rein geprüft. Die Grenzen
 * nutzt auch die Seite Einstellungen, damit Browser und Route gleich prüfen.
 * Die Firma im Workspace prüft die Route danach.
 */

/** Spritgeld je Einsatz: 0 (aus) bis 200 Euro. */
export const SPRITGELD_MIN_CENTS = 0;
export const SPRITGELD_MAX_CENTS = 20_000;
export const SPRITGELD_FEHLER = "Spritgeld zwischen 0 und 200 Euro.";

export function spritgeldGueltig(cents: number): boolean {
  return Number.isInteger(cents) && cents >= SPRITGELD_MIN_CENTS && cents <= SPRITGELD_MAX_CENTS;
}

/** Eine Zeile der Antwort von GET und PATCH: Spritgeld je lebender Firma. */
export interface SpritgeldZeile {
  firmaId: string;
  firmaName: string;
  cents: number;
}

export interface SpritgeldAntwort {
  spritgeld: SpritgeldZeile[];
}

export interface SpritgeldPatch {
  firmaId: string;
  spritgeldCents: number;
}

type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

export function pruefeSpritgeldPatch(b: unknown): Ergebnis<SpritgeldPatch> {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  const o = b as Record<string, unknown>;
  if (typeof o.firmaId !== "string" || o.firmaId === "") return { ok: false, fehler: "Bitte wähle eine Firma." };
  const n = o.spritgeldCents;
  if (typeof n !== "number" || !spritgeldGueltig(n)) return { ok: false, fehler: SPRITGELD_FEHLER };
  return { ok: true, wert: { firmaId: o.firmaId, spritgeldCents: n } };
}
