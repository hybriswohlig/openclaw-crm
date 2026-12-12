/** Lohnrechnung je Person und Auftrag (Entwurf 4.1). Reine Funktion, alles in Cent und Minuten. */
export const ABWEICHUNG_GRENZE = 0.25;

export type LohnBasis =
  | { art: "stunden"; arbeitMin: number; fahrtMin: number; satzArbeitCents: number; satzFahrtCents: number; herkunft: "stempel" | "plan" | "manuell" }
  | { art: "pauschale"; betragCents: number };

export interface LohnEingabe {
  lohnart: "stunden" | "pauschale";
  pauschaleCents: number | null;
  satzArbeitCents: number;
  satzFahrtCents: number;
  planFahrtMin: number | null;
  planArbeitMin: number | null;
  /** Summe der abgeschlossenen Stempel am Auftrag abzüglich Pausen; null = keine Stempel. */
  stempelMin: number | null;
}

export type LohnErgebnis =
  | { ok: true; betragCents: number; basis: LohnBasis; pruefen: "ABWEICHUNG" | null }
  | { ok: false; grund: "KEINE_ZEITEN" | "KEIN_SATZ" };

/** Grenzen einer Rechenbasis (Route `deals/[id]/lohn` und Claude-Werkzeuge, im Dienst geprüft). */
export const MINUTEN_MAX = 1440;
export const SATZ_MIN_CENTS = 100;
export const SATZ_MAX_CENTS = 20_000;
export const PAUSCHALE_MIN_CENTS = 100;
export const PAUSCHALE_MAX_CENTS = 200_000;

const ganzZwischen = (n: unknown, min: number, max: number) => typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

/** Liegt die Rechenbasis in den Grenzen (Pauschale 1 bis 2000 Euro, Minuten 0 bis 1440, Sätze 1 bis 200 Euro je Stunde)? */
export function basisImRahmen(b: LohnBasis): boolean {
  if (b.art === "pauschale") return ganzZwischen(b.betragCents, PAUSCHALE_MIN_CENTS, PAUSCHALE_MAX_CENTS);
  return (
    ganzZwischen(b.arbeitMin, 0, MINUTEN_MAX) &&
    ganzZwischen(b.fahrtMin, 0, MINUTEN_MAX) &&
    ganzZwischen(b.satzArbeitCents, SATZ_MIN_CENTS, SATZ_MAX_CENTS) &&
    ganzZwischen(b.satzFahrtCents, SATZ_MIN_CENTS, SATZ_MAX_CENTS)
  );
}

const teil = (min: number, satzCents: number) => Math.round((min * satzCents) / 60);

export function stundenBetragCents(b: Extract<LohnBasis, { art: "stunden" }>): number {
  return teil(b.arbeitMin, b.satzArbeitCents) + teil(b.fahrtMin, b.satzFahrtCents);
}

export function lohnRechnen(e: LohnEingabe): LohnErgebnis {
  if (e.lohnart === "pauschale") {
    if (!e.pauschaleCents || e.pauschaleCents <= 0) return { ok: false, grund: "KEIN_SATZ" };
    return { ok: true, betragCents: e.pauschaleCents, pruefen: null, basis: { art: "pauschale", betragCents: e.pauschaleCents } };
  }
  if (!(e.satzArbeitCents > 0) || !(e.satzFahrtCents > 0)) return { ok: false, grund: "KEIN_SATZ" };
  const planFahrt = Math.max(0, e.planFahrtMin ?? 0);
  const planArbeit = Math.max(0, e.planArbeitMin ?? 0);
  const planGesamt = planFahrt + planArbeit;
  const saetze = { satzArbeitCents: e.satzArbeitCents, satzFahrtCents: e.satzFahrtCents };
  if (e.stempelMin !== null && e.stempelMin > 0) {
    const fahrtMin = Math.min(planFahrt, e.stempelMin);
    const basis = { art: "stunden" as const, arbeitMin: e.stempelMin - fahrtMin, fahrtMin, ...saetze, herkunft: "stempel" as const };
    const abweichung = planGesamt > 0 ? Math.abs(e.stempelMin - planGesamt) / planGesamt : 0;
    return { ok: true, betragCents: stundenBetragCents(basis), basis, pruefen: abweichung > ABWEICHUNG_GRENZE ? "ABWEICHUNG" : null };
  }
  if (planGesamt > 0) {
    const basis = { art: "stunden" as const, arbeitMin: planArbeit, fahrtMin: planFahrt, ...saetze, herkunft: "plan" as const };
    return { ok: true, betragCents: stundenBetragCents(basis), basis, pruefen: null };
  }
  return { ok: false, grund: "KEINE_ZEITEN" };
}

/** Text für 409, wenn auf einem Altauftrag ohne Bestätigung gebucht werden soll. */
export const ALTAUFTRAG_TEXT =
  "Dieser Auftrag liegt vor dem Start der neuen Lohnabrechnung (Auftragsdatum). Wurde der Lohn schon auf dem alten Weg gebucht oder bezahlt, dann bitte nicht noch einmal buchen.";

/**
 * Lohn auf einem Altauftrag (Auftragsdatum vor dem Starttag der neuen
 * Lohnabrechnung, services/auftrags-datum.ts) ohne ausdrückliche Bestätigung.
 * Alte Löhne ohne Auftrag sind dort nicht erkennbar. Route 409 `ALTAUFTRAG`, der Hook schluckt es still.
 */
export class LohnAltauftrag extends Error {
  readonly code = "ALTAUFTRAG" as const;
  constructor() {
    super(ALTAUFTRAG_TEXT);
    this.name = "LohnAltauftrag";
  }
}
