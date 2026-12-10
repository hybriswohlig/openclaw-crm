/**
 * Team eines Auftrags für den Abschnitt „Kosten“ der Akte (Task 12): jede
 * bestätigte Person mit „ist gefahren“, den Abweichungen von Lohnart und
 * Pauschale und ob ihr Lohn bzw. ihr Spritgeld bewusst storniert ist
 * (stornierte, aber keine aktive Zeile). So zeigt die Akte auch Personen ohne
 * Lohnzeile.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger } from "@/db/schema";
import { teamLohnLesen } from "@/services/einsatz";

export interface LohnTeamPerson {
  employeeId: string;
  name: string;
  istGefahren: boolean;
  lohnartOverride: "stunden" | "pauschale" | null;
  pauschaleOverrideCents: number | null;
  lohnStorniert: boolean;
  /** Spritgeld storniert und keine aktive Spritgeldzeile; ein Lauf bucht es nicht wieder. */
  spritgeldStorniert: boolean;
}

/** Personen mit stornierter und ohne aktive Zeile (Korrekturen haben eine aktive Ersatzzeile). Je Quelle aufrufen. */
export function stornierteAus(zeilen: { employeeId: string; storniertVonId: string | null }[]): Set<string> {
  const aktiv = new Set(zeilen.filter((z) => z.storniertVonId === null).map((z) => z.employeeId));
  return new Set(zeilen.filter((z) => z.storniertVonId !== null && !aktiv.has(z.employeeId)).map((z) => z.employeeId));
}

export async function ladeLohnTeam(ws: string, dealId: string): Promise<LohnTeamPerson[]> {
  const [team, lohn] = await Promise.all([
    teamLohnLesen(ws, dealId),
    db
      .select({ employeeId: employeeLedger.employeeId, quelle: employeeLedger.quelle, storniertVonId: employeeLedger.storniertVonId })
      .from(employeeLedger)
      .where(
        and(
          eq(employeeLedger.workspaceId, ws),
          eq(employeeLedger.dealRecordId, dealId),
          inArray(employeeLedger.quelle, ["lohn", "spritgeld"])
        )
      ),
  ]);
  const storniert = stornierteAus(lohn.filter((z) => z.quelle === "lohn"));
  const spritStorniert = stornierteAus(lohn.filter((z) => z.quelle === "spritgeld"));
  return team.map((p) => ({
    employeeId: p.employeeId,
    name: p.name,
    istGefahren: p.istGefahren,
    lohnartOverride: p.lohnartOverride,
    pauschaleOverrideCents: p.pauschaleOverrideCents,
    lohnStorniert: storniert.has(p.employeeId),
    spritgeldStorniert: spritStorniert.has(p.employeeId),
  }));
}
