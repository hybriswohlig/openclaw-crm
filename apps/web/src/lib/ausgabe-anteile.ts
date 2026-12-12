/**
 * Aufteilung einer Ausgabe auf mehrere Aufträge (Lohn P1b, Entwurf 3.6),
 * rein und ohne Datenbank. Beträge in ganzen Cent.
 *
 * Regeln: Eine geteilte Ausgabe hat keinen eigenen Auftrag
 * (`expenses.deal_record_id` null), mindestens zwei Anteile, jeder Auftrag
 * höchstens einmal, jeder Anteil über 0 und die Summe genau gleich dem
 * Betrag. Ein Storno spiegelt die Anteile mit negativem Betrag.
 *
 * `ausgabenAufAuftraege` ist die eine Stelle, an der Ausgaben für Kosten
 * und Marge auf Aufträge gelegt werden: direkte Ausgaben bleiben, geteilte
 * werden zu ihren Anteilen, nichts fehlt und nichts zählt doppelt.
 */
import { kostenAufteilen } from "./kosten-aufteilen";

export interface Anteil {
  dealId: string;
  betragCents: number;
}

export type AnteilFehler = "ZU_WENIG" | "AUFTRAG_FEHLT" | "DOPPELT" | "ANTEIL_UNGUELTIG" | "SUMME";

export const ANTEIL_FEHLER_TEXT: Record<AnteilFehler, string> = {
  ZU_WENIG: "Zum Aufteilen braucht es mindestens zwei Aufträge.",
  AUFTRAG_FEHLT: "Bei einem Anteil fehlt der Auftrag.",
  DOPPELT: "Ein Auftrag steht zweimal in der Aufteilung.",
  ANTEIL_UNGUELTIG: "Jeder Anteil muss größer als 0 sein.",
  SUMME: "Die Anteile ergeben nicht den Betrag der Ausgabe.",
};

/** Gleichmäßig auf die Aufträge (doppelte einmal), Rundungsrest auf den ersten. */
export function anteileGleichmaessig(gesamtCents: number, dealIds: readonly string[]): Anteil[] {
  const ids = [...new Set(dealIds)];
  if (ids.length === 0) return [];
  return kostenAufteilen(gesamtCents, ids.map((id) => ({ id, gewicht: 1 }))).map((a) => ({ dealId: a.id, betragCents: a.cent }));
}

/** Nach einer Änderung der Auswahl wieder gleichmäßig, in der Reihenfolge der Auswahl. */
export function anteileNeuVerteilen(gesamtCents: number, gewaehlt: readonly string[]): Anteil[] {
  return anteileGleichmaessig(gesamtCents, gewaehlt);
}

export function pruefeAnteile(gesamtCents: number, anteile: readonly Anteil[]): AnteilFehler | null {
  if (anteile.length < 2) return "ZU_WENIG";
  const ids = new Set<string>();
  let summe = 0;
  for (const a of anteile) {
    if (typeof a.dealId !== "string" || a.dealId.trim() === "") return "AUFTRAG_FEHLT";
    if (ids.has(a.dealId)) return "DOPPELT";
    ids.add(a.dealId);
    if (!Number.isInteger(a.betragCents) || a.betragCents <= 0) return "ANTEIL_UNGUELTIG";
    summe += a.betragCents;
  }
  return summe === gesamtCents ? null : "SUMME";
}

export function stornoAnteile(anteile: readonly Anteil[]): Anteil[] {
  return anteile.map((a) => ({ dealId: a.dealId, betragCents: -a.betragCents }));
}

export interface AusgabeRohZeile {
  id: string;
  dealId: string | null;
  /** Betrag der Ausgabe mit Vorzeichen (Storno negativ). */
  betragCents: number;
}

export interface AnteilRohZeile {
  expenseId: string;
  dealId: string;
  betragCents: number;
}

export type AuftragsAusgabe<T extends AusgabeRohZeile> = Omit<T, "id" | "dealId" | "betragCents"> & {
  expenseId: string;
  dealId: string | null;
  betragCents: number;
  /** true: Anteil einer geteilten Ausgabe. */
  anteil: boolean;
};

/**
 * Ausgaben auf Aufträge legen. Hat eine Ausgabe Anteile, zählen nur die
 * Anteile (je Auftrag eine Zeile mit den übrigen Feldern der Ausgabe), sonst
 * die Ausgabe selbst mit ihrem Auftrag (oder null bei Gemeinkosten).
 * Anteile zu Ausgaben, die nicht in der Liste stehen, fallen weg.
 */
export function ausgabenAufAuftraege<T extends AusgabeRohZeile>(ausgaben: readonly T[], anteile: readonly AnteilRohZeile[]): AuftragsAusgabe<T>[] {
  const je = new Map<string, AnteilRohZeile[]>();
  for (const a of anteile) je.set(a.expenseId, [...(je.get(a.expenseId) ?? []), a]);
  const out: AuftragsAusgabe<T>[] = [];
  for (const e of ausgaben) {
    const { id, dealId, betragCents, ...rest } = e;
    const teile = je.get(id);
    if (teile && teile.length > 0) {
      for (const t of teile) out.push({ ...rest, expenseId: id, dealId: t.dealId, betragCents: t.betragCents, anteil: true });
    } else {
      out.push({ ...rest, expenseId: id, dealId, betragCents, anteil: false });
    }
  }
  return out;
}
