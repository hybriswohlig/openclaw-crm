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
 *
 * Fixwelle 1: Derselbe Beleg (`receipt_job_media_id`) am selben Auftrag bucht
 * nur einmal; ein zweiter Aufruf gibt die erste Buchung zurück (Sperre je
 * Beleg). Abschlussreview K2: nur eine nicht stornierte Buchung mit demselben
 * Betrag; nach einem Storno oder mit anderem Betrag bucht ein neuer Upload neu. Nach dem Start lehnt ein Auftrag ohne Firma ab (`KEINE_FIRMA`, wie
 * beim Lohn), statt eine Forderung ohne Firma anzulegen.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, employees, expenses } from "@/db/schema";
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

export type AuslageFehlerCode = "BETRAG_UNGUELTIG" | "PERSON_UNBEKANNT" | "KEINE_FIRMA";

export const AUSLAGE_FEHLER_TEXT: Record<AuslageFehlerCode, string> = {
  BETRAG_UNGUELTIG: "Der Betrag muss größer als 0 sein.",
  PERSON_UNBEKANNT: "Diese Person gibt es nicht.",
  KEINE_FIRMA: "Für diesen Auftrag fehlt noch die Firma. Sag uns bitte kurz Bescheid, dann buchen wir deinen Beleg.",
};

export class AuslageFehler extends Error {
  readonly code: AuslageFehlerCode;
  constructor(code: AuslageFehlerCode) {
    super(AUSLAGE_FEHLER_TEXT[code]);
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
    // Wie der Lohn (KEINE_FIRMA): ohne Firma keine Forderung, die keiner Auszahlung zugeordnet werden kann.
    if (gestartet && !firmaId) throw new AuslageFehler("KEINE_FIRMA");
    // Sperrreihenfolge wie Auszahlung und Lohn: erst Person und Firma.
    if (gestartet && firmaId) await zuordnungSperren(tx, ws, e.employeeId, firmaId);

    // Derselbe Beleg (Foto) zweimal, etwa nach einer Zeitüberschreitung: die erste Buchung zurückgeben.
    if (e.jobMediaId) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`auslage-beleg:${ws}:${e.jobMediaId}`}, 0))`);
      const [schon] = await tx
        .select()
        .from(expenses)
        .where(
          and(
            eq(expenses.workspaceId, ws),
            eq(expenses.dealRecordId, e.dealId),
            eq(expenses.receiptJobMediaId, e.jobMediaId),
            isNull(expenses.stornoVonExpenseId),
            // Abschlussreview K2: nur eine gültige Buchung mit demselben Betrag gilt als dieselbe;
            // nach einem Storno oder mit anderem Betrag wird neu gebucht.
            eq(expenses.amount, centZuDezimal(e.betragCents)),
            sql`not exists (select 1 from expenses s where s.storno_von_expense_id = "expenses"."id" and s.workspace_id = ${ws})`,
          ),
        )
        .orderBy(asc(expenses.createdAt))
        .limit(1);
      if (schon) {
        const [zeile] = await tx
          .select({ id: employeeLedger.id })
          .from(employeeLedger)
          .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.expenseId, schon.id), eq(employeeLedger.quelle, "auslage")))
          .limit(1);
        return { expense: schon, ledgerId: zeile?.id ?? null };
      }
    }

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
