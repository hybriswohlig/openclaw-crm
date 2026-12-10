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
