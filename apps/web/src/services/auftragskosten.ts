/**
 * Personalkosten für die Marge (Entwurf 4.6): eine Regel für
 * `getProfitSummary` (services/financial.ts) und die Firmenstatistik
 * (services/statistics.ts).
 *
 * Kosten sind `earning` und `in_kind`, dazu `reimbursement` ohne verknüpfte
 * Ausgabe. Eine Auslage mit `expense_id` zählt nur über die Ausgabe, sonst
 * stünde sie doppelt in der Marge. Alt-Erstattungen ohne Ausgabe zählen weiter
 * als Kosten. `payment` begleicht nur, was schon als Kosten zählt.
 *
 * Gegenzeilen (Korrektur, Storno) haben dieselbe Art und einen negativen
 * Betrag; die Summe hebt stornierte Zeilen also auf. Darum gibt es bewusst
 * keine Bedingung auf `storniert_von_id`. Gleiches gilt für den Übertrag beim
 * Livegang: Altsaldo und seine `korrektur`-Gegenzeile ergeben zusammen 0.
 */
import { and, eq, inArray, isNull, or, sum, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger } from "@/db/schema";

export interface KostenZeile {
  art: "lohn" | "ausgabe";
  betragCents: number;
}

/** Bedingung auf `employee_ledger`: welche Zeilen als Personalkosten zählen. */
export function personalkostenFilter(): SQL {
  return or(
    inArray(employeeLedger.kind, ["earning", "in_kind"]),
    and(eq(employeeLedger.kind, "reimbursement"), isNull(employeeLedger.expenseId))
  )!;
}

/** numeric-Summe als Text → Cent (auch negativ, zwei Nachkommastellen, also exakt). */
function zuCent(betrag: string | null): number {
  return betrag === null ? 0 : Math.round(Number(betrag) * 100);
}

/**
 * Personalkosten je Auftrag in Cent, nur Zeilen dieses Workspace. Jeder
 * angefragte Auftrag steht in der Antwort, ohne Zeilen mit 0.
 */
export async function personalkostenJeAuftrag(ws: string, dealIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = [...new Set(dealIds)];
  if (ids.length === 0) return out;
  for (const id of ids) out.set(id, 0);
  const rows = await db
    .select({ dealId: employeeLedger.dealRecordId, summe: sum(employeeLedger.amount) })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.workspaceId, ws), inArray(employeeLedger.dealRecordId, ids), personalkostenFilter()))
    .groupBy(employeeLedger.dealRecordId);
  for (const r of rows) if (r.dealId) out.set(r.dealId, zuCent(r.summe));
  return out;
}
