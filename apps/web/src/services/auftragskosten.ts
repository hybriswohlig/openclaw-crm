/**
 * Kosten für die Marge (Entwurf 4.6): eine Regel für `getProfitSummary`
 * (services/financial.ts), die Firmenstatistik (services/statistics.ts), die
 * Seite „Umsatz & Quellen“ (services/umsatz-quellen.ts) und die Kosten in der
 * Akte.
 *
 * Personalkosten sind `earning`, dazu `reimbursement` ohne verknüpfte
 * Ausgabe. Eine Auslage mit `expense_id` zählt nur über die Ausgabe, sonst
 * stünde sie doppelt in der Marge. Alt-Erstattungen ohne Ausgabe zählen weiter
 * als Kosten. `payment` begleicht nur, was schon als Kosten zählt. Sachbezug
 * (`in_kind`) ist keine Kosten (Inhaber, P1b): er begleicht Lohn in Waren.
 *
 * Ausgaben je Auftrag sind die direkten Ausgaben des Auftrags plus die
 * Anteile geteilter Ausgaben (`expense_allocations`, Entwurf 3.6). Eine
 * geteilte Ausgabe hat keinen eigenen Auftrag, zählt also nie doppelt.
 *
 * Gegenzeilen (Korrektur, Storno) haben dieselbe Art und einen negativen
 * Betrag; die Summe hebt stornierte Zeilen also auf. Darum gibt es bewusst
 * keine Bedingung auf `storniert_von_id` oder `storno_von_expense_id`. Die
 * Altsaldo-Kette (Übertrag beim Livegang, seine Gegenbuchung und Korrekturen
 * darauf) zählt nie, siehe `altsaldoKette`.
 */
import { and, eq, inArray, isNull, or, sql, sum, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, expenseAllocations, expenses } from "@/db/schema";
import { zeilen } from "@/lib/db-werte";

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
      eq(employeeLedger.kind, "earning"),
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

export interface AusgabenOptionen {
  /** Kategorien, die nicht zählen (Umsatz & Quellen: `advertising`). */
  ohneKategorien?: readonly string[];
}

/**
 * Ausgaben je Auftrag in Cent: direkte Ausgaben plus Anteile geteilter
 * Ausgaben, nur dieser Workspace. Jeder angefragte Auftrag steht in der
 * Antwort, ohne Ausgaben mit 0.
 */
export async function ausgabenJeAuftrag(ws: string, dealIds: string[], opt: AusgabenOptionen = {}): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ids = [...new Set(dealIds)];
  if (ids.length === 0) return out;
  for (const id of ids) out.set(id, 0);
  const ohne = [...(opt.ohneKategorien ?? [])];
  const kategorie = ohne.length > 0 ? sql`and e.category::text not in (${sql.join(ohne.map((k) => sql`${k}`), sql`, `)})` : sql``;
  const idListe = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const rows = zeilen<{ deal_id: string; summe: string | null }>(await db.execute(sql`
    select x.deal_id, sum(x.cents)::bigint::text as summe from (
      select e.deal_record_id as deal_id, round(e.amount * 100)::bigint as cents
        from expenses e
       where e.workspace_id = ${ws} and e.deal_record_id in (${idListe}) ${kategorie}
      union all
      select a.deal_record_id as deal_id, a.betrag_cents::bigint as cents
        from expense_allocations a
        join expenses e on e.id = a.expense_id and e.workspace_id = ${ws}
       where a.workspace_id = ${ws} and a.deal_record_id in (${idListe}) ${kategorie}
    ) x group by x.deal_id
  `));
  for (const r of rows) out.set(r.deal_id, Number(r.summe ?? 0));
  return out;
}

/** Ausgaben eines Auftrags gesamt und je Kategorie in Cent (direkt plus Anteile). Ohne Workspace wie `getProfitSummary`. */
export async function ausgabenEinesAuftrags(dealId: string): Promise<{ gesamtCents: number; jeKategorie: Map<string, number> }> {
  const [direkt, anteile] = await Promise.all([
    db
      .select({ kategorie: expenses.category, summe: sum(expenses.amount) })
      .from(expenses)
      .where(eq(expenses.dealRecordId, dealId))
      .groupBy(expenses.category),
    db
      .select({ kategorie: expenses.category, summe: sum(expenseAllocations.betragCents) })
      .from(expenseAllocations)
      .innerJoin(expenses, and(eq(expenses.id, expenseAllocations.expenseId), eq(expenses.workspaceId, expenseAllocations.workspaceId)))
      .where(eq(expenseAllocations.dealRecordId, dealId))
      .groupBy(expenses.category),
  ]);
  const jeKategorie = new Map<string, number>();
  for (const r of direkt) jeKategorie.set(r.kategorie, (jeKategorie.get(r.kategorie) ?? 0) + zuCent(r.summe));
  for (const r of anteile) jeKategorie.set(r.kategorie, (jeKategorie.get(r.kategorie) ?? 0) + Number(r.summe ?? 0));
  let gesamtCents = 0;
  for (const v of jeKategorie.values()) gesamtCents += v;
  return { gesamtCents, jeKategorie };
}

/** Anteile geteilter Ausgaben dieses Workspace zu den genannten Ausgaben (für `ausgabenAufAuftraege`). */
export async function anteileZu(ws: string, expenseIds: string[]): Promise<{ expenseId: string; dealId: string; betragCents: number }[]> {
  const ids = [...new Set(expenseIds)];
  if (ids.length === 0) return [];
  const out: { expenseId: string; dealId: string; betragCents: number }[] = [];
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = await db
      .select({ expenseId: expenseAllocations.expenseId, dealId: expenseAllocations.dealRecordId, betragCents: expenseAllocations.betragCents })
      .from(expenseAllocations)
      .where(and(eq(expenseAllocations.workspaceId, ws), inArray(expenseAllocations.expenseId, ids.slice(i, i + 1000))));
    out.push(...rows);
  }
  return out;
}
