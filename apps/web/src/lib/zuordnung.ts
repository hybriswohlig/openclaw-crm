/** Auszahlung auf offene Forderungen verteilen (Entwurf 3.5, 4.3). */
export interface OffeneForderung { id: string; datum: string; offenCents: number }
export interface Zuordnung { forderungId: string; betragCents: number }
export interface Verteilung { zuordnungen: Zuordnung[]; vorschussCents: number }
export type ZuordnungFehler = "SUMME_UEBER_BETRAG" | "UEBER_OFFEN" | "FORDERUNG_UNBEKANNT" | "DOPPELT" | "BETRAG_UNGUELTIG";

export function verteile(betragCents: number, forderungen: readonly OffeneForderung[]): Verteilung {
  const sortiert = [...forderungen].filter((x) => x.offenCents > 0).sort((a, b) => a.datum.localeCompare(b.datum) || a.id.localeCompare(b.id));
  let rest = betragCents;
  const zuordnungen: Zuordnung[] = [];
  for (const x of sortiert) {
    if (rest <= 0) break;
    const teil = Math.min(rest, x.offenCents);
    zuordnungen.push({ forderungId: x.id, betragCents: teil });
    rest -= teil;
  }
  return { zuordnungen, vorschussCents: Math.max(0, rest) };
}

export function pruefeZuordnung(betragCents: number, zuordnungen: readonly Zuordnung[], forderungen: readonly OffeneForderung[]): ZuordnungFehler | null {
  const offen = new Map(forderungen.map((x) => [x.id, x.offenCents]));
  const gesehen = new Set<string>();
  let summe = 0;
  for (const z of zuordnungen) {
    if (!Number.isInteger(z.betragCents) || z.betragCents <= 0) return "BETRAG_UNGUELTIG";
    if (gesehen.has(z.forderungId)) return "DOPPELT";
    gesehen.add(z.forderungId);
    const o = offen.get(z.forderungId);
    if (o === undefined) return "FORDERUNG_UNBEKANNT";
    if (z.betragCents > o) return "UEBER_OFFEN";
    summe += z.betragCents;
  }
  return summe > betragCents ? "SUMME_UEBER_BETRAG" : null;
}
