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
 * keine Bedingung auf `storniert_von_id`. Die Altsaldo-Kette (Übertrag beim
 * Livegang, seine Gegenbuchung und Korrekturen darauf) zählt nie, siehe `altsaldoKette`.
 */
import { and, eq, inArray, isNull, or, sql, sum, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger } from "@/db/schema";

export interface KostenZeile {
  art: "lohn" | "ausgabe";
  betragCents: number;
}

/**
 * Altsaldo-Kette (P3): der Übertrag (`uebertrag`), seine Gegenbuchung beim Start
 * (`korrektur` ohne `ersetzt_id` und ohne Auftrag, `lib/geld-uebertrag.ts`) und jede Korrektur oder jedes Storno, das auf
 * einen Übertrag zeigt. Die echten Kosten stecken schon in den Altzeilen; diese
 * Zeilen verschieben nur den Saldo im Konto. Zählten sie mit, senkte etwa
 * „längst bezahlt, Altsaldo storniert“ die Personalkosten des Stichtags.
 */
function altsaldoKette(): SQL {
  return sql`(
    ${employeeLedger.quelle} = 'uebertrag'
    OR (${employeeLedger.quelle} = 'korrektur' AND (
      (${employeeLedger.ersetztId} IS NULL AND ${employeeLedger.dealRecordId} IS NULL)
      OR EXISTS (SELECT 1 FROM employee_ledger u WHERE u.id = ${employeeLedger.ersetztId} AND u.quelle = 'uebertrag')
    ))
  )`;
}

/** Bedingung auf `employee_ledger`: welche Zeilen als Personalkosten zählen. */
export function personalkostenFilter(): SQL {
  return and(
    or(
      inArray(employeeLedger.kind, ["earning", "in_kind"]),
      and(eq(employeeLedger.kind, "reimbursement"), isNull(employeeLedger.expenseId))
    ),
    // coalesce: Altzeilen haben `quelle` null, dann wäre der ganze Ausdruck null und die Zeile fiele weg.
    sql`NOT coalesce(${altsaldoKette()}, false)`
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
