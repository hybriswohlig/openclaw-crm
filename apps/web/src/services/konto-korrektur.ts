/**
 * Eine Buchung im Mitarbeiterkonto stornieren oder korrigieren (P3), immer als
 * Gegenbuchung, nie löschen. Wählt nach der Herkunft der Zeile den
 * vorhandenen Dienst:
 *
 * - Lohn, Spritgeld: `lohnStornieren` / `lohnKorrigieren` (Spritgeld nur als Pauschale).
 * - Altsaldo (`uebertrag`): `altsaldoKorrigieren`, ganz oder auf einen
 *   kleineren Betrag; es fließt kein Geld aus einem Geldort.
 * - Auszahlung, Vorschuss: nur `auszahlungStornieren` (eine falsche Auszahlung
 *   wird storniert und neu gebucht).
 * - Sachbezug, Erstattung (auch die Auslage mit Beleg aus dem Portal, deren
 *   Ausgabe am Auftrag dabei mit storniert wird, Lohn P2) und Lohn ohne
 *   Auftrag stornieren: `kontoBuchungStornieren` (P1b, `konto-storno.ts`).
 *   Sachbezug und Erstattung lassen sich nur stornieren; Lohn ohne Auftrag
 *   korrigiert `lohnKorrigieren` wie jeden Lohn.
 * - Alles andere (Gegenzeilen, Altzeilen ohne Herkunft): abgelehnt.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger } from "@/db/schema";
import type { LohnBasis } from "@/lib/lohn";
import { auszahlungStornieren } from "./auszahlung";
import type { DbExecutor } from "./einsatz-personen";
import { kontoBuchungStornieren } from "./konto-storno";
import { altsaldoKorrigieren, lohnKorrigieren, lohnStornieren } from "./lohn";

export type KontoKorrekturCode = "NICHT_GEFUNDEN" | "NICHT_KORRIGIERBAR" | "NUR_STORNO" | "NUR_STORNO_FREI" | "EINGABE_FEHLT";

export const KONTO_KORREKTUR_TEXT: Record<KontoKorrekturCode, string> = {
  NICHT_GEFUNDEN: "Diese Buchung gibt es nicht.",
  NICHT_KORRIGIERBAR:
    "Diese Buchung lässt sich so nicht ändern. Korrigieren geht bei Lohn, Spritgeld und Altsaldo, Stornieren zusätzlich bei Auszahlungen, Sachbezug und Erstattung.",
  NUR_STORNO: "Eine Auszahlung lässt sich nur stornieren. Buch sie danach neu.",
  NUR_STORNO_FREI: "Sachbezug und Erstattung lassen sich nur stornieren. Buch sie danach neu.",
  EINGABE_FEHLT: "Zum Korrigieren fehlt der neue Wert: bei Lohn die Rechenbasis, bei Spritgeld und Altsaldo der Betrag.",
};

export class KontoKorrekturFehler extends Error {
  constructor(readonly code: KontoKorrekturCode) {
    super(KONTO_KORREKTUR_TEXT[code]);
    this.name = "KontoKorrekturFehler";
  }
}

export type KontoKorrektur =
  | { aktion: "stornieren"; gruppe?: boolean }
  | { aktion: "korrigieren"; basis?: LohnBasis; betragCents?: number };

export interface KontoKorrekturErgebnis {
  /** Herkunft der korrigierten Zeile. */
  art: "lohn" | "spritgeld" | "altsaldo" | "auszahlung" | "sachbezug" | "erstattung";
  /** Ersatzzeile bei einer Korrektur, sonst null. */
  neuId: string | null;
  /** Anzahl stornierter Auszahlungszeilen (Sammelauszahlung mit `gruppe`). */
  storniert: number;
}

/** Herkunft der Zeile im Workspace; null, wenn es sie nicht gibt. */
async function herkunft(ex: DbExecutor, ws: string, ledgerId: string): Promise<{ quelle: string | null; kind: string; dealId: string | null } | null> {
  const [row] = await ex
    .select({ quelle: employeeLedger.quelle, kind: employeeLedger.kind, dealId: employeeLedger.dealRecordId })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  return row ?? null;
}

/**
 * Wirft `KontoKorrekturFehler` oder die Fehler der Dienste (`LohnFehler`,
 * `AuszahlungFehler`, `KontoStornoFehler`). `notiz` (Grund) steht an der
 * Gegenzeile. Mit `ex` in der Transaktion des Aufrufers.
 */
export async function kontoBuchungKorrigieren(
  ws: string,
  ledgerId: string,
  k: KontoKorrektur,
  userId: string | null,
  notiz: string | null,
  ex?: DbExecutor
): Promise<KontoKorrekturErgebnis> {
  const zeile = await herkunft(ex ?? db, ws, ledgerId);
  if (!zeile) throw new KontoKorrekturFehler("NICHT_GEFUNDEN");
  const opts = { notiz };

  switch (zeile.quelle) {
    case "lohn":
    case "spritgeld": {
      const art = zeile.quelle;
      if (k.aktion === "stornieren" && art === "lohn" && zeile.dealId === null) {
        // Lohn ohne Auftrag (P1b): über das Storno der freien Kontobuchungen.
        await kontoBuchungStornieren(ws, ledgerId, userId, { grund: notiz }, ex);
        return { art, neuId: null, storniert: 1 };
      }
      if (k.aktion === "stornieren") {
        await lohnStornieren(ws, ledgerId, userId, opts, ex);
        return { art, neuId: null, storniert: 1 };
      }
      const basis: LohnBasis | undefined =
        art === "spritgeld" ? (k.betragCents !== undefined ? { art: "pauschale", betragCents: k.betragCents } : k.basis) : k.basis;
      if (!basis) throw new KontoKorrekturFehler("EINGABE_FEHLT");
      const { neuId } = await lohnKorrigieren(ws, ledgerId, { basis }, userId, opts, ex);
      return { art, neuId, storniert: 1 };
    }
    case "uebertrag": {
      if (k.aktion === "korrigieren" && k.betragCents === undefined) throw new KontoKorrekturFehler("EINGABE_FEHLT");
      const neuCents = k.aktion === "stornieren" ? null : k.betragCents!;
      const { neuId } = await altsaldoKorrigieren(ws, ledgerId, neuCents, userId, opts, ex);
      return { art: "altsaldo", neuId, storniert: 1 };
    }
    case "auszahlung":
    case "vorschuss": {
      if (k.aktion !== "stornieren") throw new KontoKorrekturFehler("NUR_STORNO");
      const { storniert } = await auszahlungStornieren(ws, ledgerId, userId, { gruppe: k.gruppe === true }, ex);
      return { art: "auszahlung", neuId: null, storniert };
    }
    case "sachbezug":
    case "auslage": {
      if (k.aktion !== "stornieren") throw new KontoKorrekturFehler("NUR_STORNO_FREI");
      const r = await kontoBuchungStornieren(ws, ledgerId, userId, { grund: notiz }, ex);
      return { art: r.art === "lohn" ? "lohn" : r.art, neuId: null, storniert: 1 };
    }
    default:
      throw new KontoKorrekturFehler("NICHT_KORRIGIERBAR");
  }
}
