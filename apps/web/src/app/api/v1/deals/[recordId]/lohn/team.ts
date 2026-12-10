/**
 * Team eines Auftrags für den Abschnitt „Kosten“ der Akte (Task 12): jede
 * bestätigte Person mit „ist gefahren“, den Abweichungen von Lohnart und
 * Pauschale und ob ihr Lohn bewusst storniert ist (stornierte, aber keine
 * aktive Lohnzeile). So zeigt die Akte auch Personen ohne Lohnzeile.
 */
import { and, eq } from "drizzle-orm";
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
}

/** Personen mit stornierter und ohne aktive Lohnzeile (Korrekturen haben eine aktive Ersatzzeile). */
export function stornierteAus(zeilen: { employeeId: string; storniertVonId: string | null }[]): Set<string> {
  const aktiv = new Set(zeilen.filter((z) => z.storniertVonId === null).map((z) => z.employeeId));
  return new Set(zeilen.filter((z) => z.storniertVonId !== null && !aktiv.has(z.employeeId)).map((z) => z.employeeId));
}

export async function ladeLohnTeam(ws: string, dealId: string): Promise<LohnTeamPerson[]> {
  const [team, lohn] = await Promise.all([
    teamLohnLesen(ws, dealId),
    db
      .select({ employeeId: employeeLedger.employeeId, storniertVonId: employeeLedger.storniertVonId })
      .from(employeeLedger)
      .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.dealRecordId, dealId), eq(employeeLedger.quelle, "lohn"))),
  ]);
  const storniert = stornierteAus(lohn);
  return team.map((p) => ({
    employeeId: p.employeeId,
    name: p.name,
    istGefahren: p.istGefahren,
    lohnartOverride: p.lohnartOverride,
    pauschaleOverrideCents: p.pauschaleOverrideCents,
    lohnStorniert: storniert.has(p.employeeId),
  }));
}
