/**
 * Hat ein Auftrag Finanzbuchungen? Dann darf er nicht gelöscht werden: Zahlungen
 * und Ausgaben würden mitgelöscht, Lohnzeilen blieben, abgerechnete Monate
 * würden still umgeschrieben (Finanz-Audit Phase 0 Punkt 5). Seit P1b zählen
 * auch Anteile geteilter Ausgaben (`expense_allocations`), sonst endet das
 * Löschen mit einem Fremdschlüsselfehler (500) statt der deutschen 409.
 */
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, expenseAllocations, expenses, payments } from "@/db/schema";

export async function dealHasFinancialBookings(recordId: string): Promise<boolean> {
  const zaehle = (tabelle: typeof payments | typeof expenses | typeof employeeLedger) =>
    db.select({ n: sql<number>`count(*)::int` }).from(tabelle).where(eq(tabelle.dealRecordId, recordId));
  const [[pay], [exp], [led], [ant]] = await Promise.all([
    zaehle(payments),
    zaehle(expenses),
    zaehle(employeeLedger),
    db.select({ n: sql<number>`count(*)::int` }).from(expenseAllocations).where(eq(expenseAllocations.dealRecordId, recordId)),
  ]);
  return pay.n > 0 || exp.n > 0 || led.n > 0 || ant.n > 0;
}
