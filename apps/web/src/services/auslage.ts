/**
 * Auslage aus dem Portal mit Gutschrift (Lohn P2, Entwurf 4.5, Inhaber-Antwort 4:
 * sofort, ohne Freigabe). Ein Mitarbeiter hat für einen Auftrag privat bezahlt
 * und lädt den Beleg hoch. In einer Transaktion:
 *
 * 1. Ausgabe am Auftrag (`expenses`), Geldort leer, `bezahlt_von_employee_id`
 *    gesetzt: sie zählt in keinen Bestand, bis die Erstattung ausgezahlt wird.
 * 2. Zeile `auslage` im Mitarbeiterkonto (`reimbursement`, `expense_id` auf die
 *    Ausgabe), Firma des Auftrags: eine offene Forderung. Offener Vorschuss der
 *    Person bei dieser Firma wird gleich verrechnet.
 *
 * Kosten und Marge zählen die Auslage nur über die Ausgabe
 * (`personalkostenFilter`: Erstattung mit `expense_id` ist keine
 * Personalkosten). Korrektur durch das Büro: Storno im Konto
 * (`kontoBuchungStornieren`), das nimmt Gutschrift und Ausgabe zusammen zurück.
 *
 * Vor dem Start der neuen Lohn- und Geldlogik (`featureStart` null) bleibt es
 * beim alten Verhalten: nur die Ausgabe, ohne Kontozeile und ohne „privat“.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, employees } from "@/db/schema";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { vorschussAnwenden, zuordnungSperren } from "./auszahlung";
import type { DbExecutor } from "./einsatz-personen";
import { createExpense, resolveDealOperatingCompany, type ExpenseCategory } from "./financial";
import { featureStart } from "./geldorte";

/** Obergrenze je Beleg aus dem Portal: 25.000 € (wie `MAX_PORTAL_AMOUNT_EUR`). */
export const AUSLAGE_MAX_CENTS = 2_500_000;

export interface AuslageEingabe {
  employeeId: string;
  dealId: string;
  betragCents: number;
  kategorie: ExpenseCategory;
  beschreibung: string | null;
  /** Beleg, schon hochgeladen und als `job_media` angelegt. */
  jobMediaId: string | null;
  /** JJJJ-MM-TT (Berliner Tag des Uploads). */
  datum: string;
}

export type AuslageFehlerCode = "BETRAG_UNGUELTIG" | "PERSON_UNBEKANNT";

export class AuslageFehler extends Error {
  readonly code: AuslageFehlerCode;
  constructor(code: AuslageFehlerCode) {
    super(code === "BETRAG_UNGUELTIG" ? "Der Betrag muss größer als 0 sein." : "Diese Person gibt es nicht.");
    this.name = "AuslageFehler";
    this.code = code;
  }
}

export async function auslageAusPortal(
  ws: string,
  e: AuslageEingabe,
  ex?: DbExecutor,
): Promise<{ expense: Awaited<ReturnType<typeof createExpense>>; ledgerId: string | null }> {
  if (!Number.isInteger(e.betragCents) || e.betragCents <= 0 || e.betragCents > AUSLAGE_MAX_CENTS) throw new AuslageFehler("BETRAG_UNGUELTIG");
  const firmaId = await resolveDealOperatingCompany(ws, e.dealId);

  const lauf = async (tx: DbExecutor) => {
    const [person] = await tx
      .select({ name: employees.name })
      .from(employees)
      .where(and(eq(employees.id, e.employeeId), eq(employees.workspaceId, ws)))
      .limit(1);
    if (!person) throw new AuslageFehler("PERSON_UNBEKANNT");
    const gestartet = (await featureStart(ws, tx)) !== null;
    // Sperrreihenfolge wie Auszahlung und Lohn: erst Person und Firma.
    if (gestartet && firmaId) await zuordnungSperren(tx, ws, e.employeeId, firmaId);

    const expense = await createExpense(
      ws,
      e.dealId,
      {
        date: e.datum,
        amount: centZuDezimal(e.betragCents),
        category: e.kategorie,
        description: e.beschreibung?.trim() || `Beleg (${person.name})`,
        receiptJobMediaId: e.jobMediaId,
        isTaxDeductible: true,
        operatingCompanyId: firmaId,
        ...(gestartet ? { bezahltVonEmployeeId: e.employeeId, geldortId: null } : {}),
      },
      tx,
    );
    if (!gestartet) return { expense, ledgerId: null };

    const [zeile] = await tx
      .insert(employeeLedger)
      .values({
        workspaceId: ws,
        employeeId: e.employeeId,
        date: e.datum,
        kind: "reimbursement",
        amount: centZuDezimal(e.betragCents),
        operatingCompanyId: firmaId,
        dealRecordId: e.dealId,
        description: "Auslage",
        notes: e.beschreibung?.trim() || null,
        quelle: "auslage",
        expenseId: expense.id,
      })
      .returning({ id: employeeLedger.id });
    if (firmaId) await vorschussAnwenden(ws, e.employeeId, firmaId, tx);
    return { expense, ledgerId: zeile.id };
  };
  return ex ? lauf(ex) : db.transaction((tx) => lauf(tx));
}
