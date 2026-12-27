/**
 * Dubletten-Warnung für Buchungen über die Claude-Werkzeuge (P3). Es gibt im
 * Bestand kein Idempotenz-Feld für Geldbuchungen; statt einer Migration sucht
 * die Vorschau nach einer gleichen, nicht stornierten Buchung am selben Tag
 * (Buchungsdatum): gleiche Person, Firma, Betrag, Geldort und Art. Nur lesen,
 * jede Abfrage im Workspace. Mit `ex` in der Transaktion des Aufrufers (vor
 * dem Buchen aufrufen, sonst findet sie die eigene Zeile).
 */
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, expenses, geldUmbuchungen, payments } from "@/db/schema";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import type { DbExecutor } from "./einsatz-personen";

/** Gleiche Auszahlung (oder Vorschuss) derselben Person: ids der Treffer. */
export async function auszahlungDubletten(
  ws: string,
  e: { employeeId: string; firmaId: string; betragCents: number; datum: string; geldortId: string },
  ex: DbExecutor = db
): Promise<string[]> {
  const rows = await ex
    .select({ id: employeeLedger.id })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.employeeId, e.employeeId),
        eq(employeeLedger.operatingCompanyId, e.firmaId),
        eq(employeeLedger.kind, "payment"),
        inArray(employeeLedger.quelle, ["auszahlung", "vorschuss"]),
        isNull(employeeLedger.storniertVonId),
        eq(employeeLedger.date, e.datum),
        eq(employeeLedger.geldortId, e.geldortId),
        eq(employeeLedger.amount, centZuDezimal(e.betragCents))
      )
    );
  return rows.map((r) => r.id);
}

/** Gleiche Umbuchung (Art, Betrag, Datum, von und nach), nicht storniert: ids der Treffer. */
export async function umbuchungDubletten(
  ws: string,
  e: { art: string; betragCents: number; datum: string; vonGeldortId: string | null; nachGeldortId: string | null },
  ex: DbExecutor = db
): Promise<string[]> {
  const rows = await ex
    .select({ id: geldUmbuchungen.id })
    .from(geldUmbuchungen)
    .where(
      and(
        eq(geldUmbuchungen.workspaceId, ws),
        eq(geldUmbuchungen.art, e.art as typeof geldUmbuchungen.$inferSelect.art),
        ne(geldUmbuchungen.art, "storno"),
        isNull(geldUmbuchungen.storniertVonId),
        eq(geldUmbuchungen.datum, e.datum),
        eq(geldUmbuchungen.betragCents, e.betragCents),
        sql`${geldUmbuchungen.vonGeldortId} IS NOT DISTINCT FROM ${e.vonGeldortId}`,
        sql`${geldUmbuchungen.nachGeldortId} IS NOT DISTINCT FROM ${e.nachGeldortId}`
      )
    );
  return rows.map((r) => r.id);
}

/**
 * Gleiche Ausgabe (Firma, Betrag, Datum, Geldort, Kategorie, Auftrag oder
 * keiner, dieselbe Aufteilung auf Aufträge oder keine): ids der Treffer.
 * Stornierte Ausgaben und Storno-Zeilen (P1b, `storno_von_expense_id`) zählen
 * nicht. `anteilDealIds`: Aufträge einer geteilten Ausgabe; leer oder fehlend
 * heißt ohne Aufteilung.
 */
export async function ausgabeDubletten(
  ws: string,
  e: {
    firmaId: string | null;
    betragCents: number;
    datum: string;
    geldortId: string;
    kategorie: string;
    dealId: string | null;
    anteilDealIds?: readonly string[] | null;
  },
  ex: DbExecutor = db
): Promise<string[]> {
  const anteile = [...new Set(e.anteilDealIds ?? [])].sort();
  const liste = anteile.length > 0 ? sql`ARRAY[${sql.join(anteile.map((id) => sql`${id}::text`), sql`, `)}]::text[]` : sql`'{}'::text[]`;
  const rows = await ex
    .select({ id: expenses.id })
    .from(expenses)
    .where(
      and(
        eq(expenses.workspaceId, ws),
        eq(expenses.date, e.datum),
        eq(expenses.amount, centZuDezimal(e.betragCents)),
        eq(expenses.geldortId, e.geldortId),
        eq(expenses.category, e.kategorie as typeof expenses.$inferSelect.category),
        sql`${expenses.dealRecordId} IS NOT DISTINCT FROM ${e.dealId}`,
        sql`${expenses.operatingCompanyId} IS NOT DISTINCT FROM ${e.firmaId}`,
        isNull(expenses.stornoVonExpenseId),
        sql`NOT EXISTS (SELECT 1 FROM expenses s WHERE s.storno_von_expense_id = ${expenses.id})`,
        sql`coalesce((SELECT array_agg(a.deal_record_id::text ORDER BY a.deal_record_id::text) FROM expense_allocations a WHERE a.expense_id = ${expenses.id}), '{}'::text[]) = ${liste}`
      )
    );
  return rows.map((r) => r.id);
}

/**
 * Gleiche freie Kontobuchung (P1b: Lohn ohne Auftrag, Sachbezug, Erstattung)
 * derselben Person am selben Tag: Firma, Art, Herkunft, Betrag und Auftrag
 * (oder keiner), nicht storniert. ids der Treffer.
 */
export async function kontoDubletten(
  ws: string,
  e: { employeeId: string; firmaId: string; kind: "earning" | "in_kind" | "reimbursement"; quelle: "lohn" | "sachbezug" | "auslage"; betragCents: number; datum: string; dealId: string | null },
  ex: DbExecutor = db
): Promise<string[]> {
  const rows = await ex
    .select({ id: employeeLedger.id })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.employeeId, e.employeeId),
        eq(employeeLedger.operatingCompanyId, e.firmaId),
        eq(employeeLedger.kind, e.kind),
        eq(employeeLedger.quelle, e.quelle),
        isNull(employeeLedger.storniertVonId),
        eq(employeeLedger.date, e.datum),
        eq(employeeLedger.amount, centZuDezimal(e.betragCents)),
        sql`${employeeLedger.dealRecordId} IS NOT DISTINCT FROM ${e.dealId}`
      )
    );
  return rows.map((r) => r.id);
}

export interface ZahlungDublette {
  id: string;
  datum: string;
  belegnummer: string | null;
}

/**
 * Gleiche Kundenzahlung: gleicher Auftrag, gleicher Betrag, Datum ±3 Tage.
 * Stornierte Zahlungen und ihre Gegenbuchungen zählen nicht. Älteste zuerst.
 */
export async function zahlungDubletten(
  ws: string,
  e: { dealId: string; betragCents: number; datum: string },
  ex: DbExecutor = db
): Promise<ZahlungDublette[]> {
  return ex
    .select({ id: payments.id, datum: payments.date, belegnummer: payments.receiptNumber })
    .from(payments)
    .where(
      and(
        eq(payments.workspaceId, ws),
        eq(payments.dealRecordId, e.dealId),
        eq(payments.amount, centZuDezimal(e.betragCents)),
        sql`${payments.date} between (${e.datum}::date - 3) and (${e.datum}::date + 3)`,
        isNull(payments.stornoVonPaymentId),
        sql`NOT EXISTS (SELECT 1 FROM payments s WHERE s.storno_von_payment_id = ${payments.id})`
      )
    )
    .orderBy(payments.date, payments.id);
}

/**
 * Sperre für die Dubletten-Prüfung von Umbuchung, Ausgabe und Kundenzahlung über die
 * Claude-Werkzeuge: Beratungssperre je Workspace, Art und Geldort (Kundenzahlung: je Auftrag), bis zum Ende
 * der Transaktion. Nur diese Werkzeuge nehmen sie, darum kein Warten im Kreis
 * mit den Wegen der Oberfläche (eine Zeilensperre am Geldort könnte gegen den
 * Belegnummer-Zähler einer gleichzeitigen Ausgabe verklemmen). Zwei gleiche
 * Aufrufe laufen so nacheinander, und der zweite findet die Buchung des ersten.
 * Auszahlungen und freie Kontobuchungen nutzen statt dessen die
 * Zuordnungssperre je Person und Firma.
 */
export async function dublettenSperren(tx: DbExecutor, ws: string, art: "umbuchung" | "ausgabe" | "kundenzahlung", ids: (string | null)[]): Promise<void> {
  for (const id of [...new Set(ids.filter((x): x is string => !!x))].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`dublette:${art}:${ws}:${id}`}, 0))`);
  }
}

export interface AboDublette {
  id: string;
  datum: string;
  betragCents: number;
  beschreibung: string | null;
  belegnummer: string | null;
}

/**
 * Abo buchen (Abschlussreview K5): eine nicht stornierte Ausgabe mit gleichem
 * Betrag, gleicher Firma und gleichem Geldort im Fenster ±7 Tage um das
 * Buchungsdatum, die nicht aus dieser Vorlage stammt (etwa eine per Import
 * gebuchte Abbuchung). Älteste zuerst. Nur eine Warnung, kein Verbot.
 */
export async function aboDubletten(
  ws: string,
  e: { vorlageId: string; betragCents: number; datum: string; firmaId: string | null; geldortId: string },
  ex: DbExecutor = db
): Promise<AboDublette[]> {
  const rows = await ex
    .select({ id: expenses.id, datum: expenses.date, beschreibung: expenses.description, belegnummer: expenses.receiptNumber })
    .from(expenses)
    .where(
      and(
        eq(expenses.workspaceId, ws),
        eq(expenses.amount, centZuDezimal(e.betragCents)),
        eq(expenses.geldortId, e.geldortId),
        sql`${expenses.operatingCompanyId} IS NOT DISTINCT FROM ${e.firmaId}`,
        sql`${expenses.date} between (${e.datum}::date - 7) and (${e.datum}::date + 7)`,
        sql`${expenses.vorlageId} IS DISTINCT FROM ${e.vorlageId}`,
        isNull(expenses.stornoVonExpenseId),
        sql`NOT EXISTS (SELECT 1 FROM expenses s WHERE s.storno_von_expense_id = ${expenses.id})`
      )
    )
    .orderBy(expenses.date, expenses.id);
  return rows.map((r) => ({ ...r, betragCents: e.betragCents }));
}
