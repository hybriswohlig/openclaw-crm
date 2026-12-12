import { db } from "@/db";
import {
  dealNumberSequences,
  dealNumbers,
  payments,
  expenses,
  employees,
  employeeLedger,
  privateTransactions,
  belegNumberCounters,
  geldorte,
  geldUmbuchungen,
  ledgerZuordnungen,
} from "@/db/schema";
import { objects, attributes } from "@/db/schema/objects";
import { recordValues } from "@/db/schema/records";
import { eq, and, asc, sum, sql, gte, lt, desc, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import {
  EXPENSE_CATEGORIES,
  type ExpenseTaxTreatment,
  type IncomeTaxTreatment,
} from "@/lib/expense-categories";
import { berlinDateString, berlinYear } from "@/lib/berlin-date";
import { AUSLAGE_GESPERRT_TEXT, GeldortBuchungFehler, zahlendeFirmaMitGeldort } from "@/lib/geldorte";
import { euroZuCent } from "@/lib/kosten-aufteilen";
import { featureStart, geldortFuerBuchung, personGeldort } from "./geldorte";
import { betragCentAus, geldortBestandCents } from "./geld-bewegungen";
import { umbuchungBuchen, umbuchungStornieren } from "./umbuchung";
import { ausgabenEinesAuftrags, personalkostenFilter } from "./auftragskosten";
import { aktualisiereWartet } from "./wartet";
import { mitTransaktion } from "./probelauf";
import {
  GeldFehler,
  berlinTag,
  stornierbar,
  zahlungAenderung,
  zahlungStornoWerte,
  type ZahlungKorrektur,
  type ZahlungQuelle,
} from "@/lib/geld";
import { emitEvent } from "./activity-events";

export type PaymentMethod = "cash" | "bank_transfer" | "other";
export type ExpenseCategory =
  | "fuel"
  | "truck_rental"
  | "vehicle"
  | "repairs"
  | "equipment"
  | "office"
  | "rent"
  | "insurance"
  | "phone_internet"
  | "advertising"
  | "subcontractor"
  | "toll"
  | "tax_advisor"
  | "entertainment"
  | "gifts"
  | "fines"
  | "other";
export type EmployeeLedgerKind =
  | "earning"
  | "reimbursement"
  | "payment"
  | "in_kind";


/**
 * Resolve the live operating company of a deal (the `operating_company`
 * reference attribute on the `deals` object). Returns null if unset.
 */
export async function resolveDealOperatingCompany(
  workspaceId: string,
  dealRecordId: string
): Promise<string | null> {
  const [ocAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .innerJoin(objects, eq(objects.id, attributes.objectId))
    .where(
      and(
        eq(objects.workspaceId, workspaceId),
        eq(objects.slug, "deals"),
        eq(attributes.slug, "operating_company")
      )
    )
    .limit(1);
  if (!ocAttr) return null;

  const [row] = await db
    .select({ ref: recordValues.referencedRecordId })
    .from(recordValues)
    .where(
      and(
        eq(recordValues.attributeId, ocAttr.id),
        eq(recordValues.recordId, dealRecordId)
      )
    )
    .limit(1);
  return row?.ref ?? null;
}

/** Returns [startDate, endDate) strings for a "YYYY-MM" month, or null for all-time. */
function parseMonth(month: string | null): { start: string; end: string } | null {
  if (!month) return null;
  const [year, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(year, m - 1, 1)).toISOString().slice(0, 10);
  const end   = new Date(Date.UTC(year, m,     1)).toISOString().slice(0, 10);
  return { start, end };
}

// ─── Tax treatment helpers ────────────────────────────────────────────────────

/** Cents-safe rounding for per-row money math. */
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Default deductible share for "teilweise" rows missing a percent (Bewirtung). */
const DEFAULT_PARTIAL_PERCENT = 70;

const isExpenseTreatment = (t: unknown): t is ExpenseTaxTreatment =>
  t === "voll" || t === "teilweise" || t === "nicht";

/**
 * Split an expense amount into its deductible and non-deductible part based
 * on the row's taxTreatment:
 *   - "voll"      → fully deductible
 *   - "teilweise" → amount * deductiblePercent/100 deductible (fallback 70),
 *                   the remainder counts as non-deductible
 *   - "nicht"     → fully non-deductible
 * Rounded to cents per row.
 */
export function splitExpenseAmount(
  amount: number,
  taxTreatment: string,
  deductiblePercent: number | null | undefined
): { deductible: number; nonDeductible: number } {
  if (taxTreatment === "nicht") {
    return { deductible: 0, nonDeductible: round2(amount) };
  }
  if (taxTreatment === "teilweise") {
    const pct = deductiblePercent ?? DEFAULT_PARTIAL_PERCENT;
    const deductible = round2((amount * pct) / 100);
    return { deductible, nonDeductible: round2(amount - deductible) };
  }
  return { deductible: round2(amount), nonDeductible: 0 };
}

/**
 * Monthly income totals for the last `count` months (oldest → newest),
 * used for the dashboard sparkline. Returns numbers, never null.
 */
export async function getIncomeSeries(
  workspaceId: string,
  count: number
): Promise<number[]> {
  const n = Math.max(1, Math.min(count, 24));
  const now = new Date();
  const months: { key: string; start: string; end: string }[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1));
    months.push({
      key: `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`,
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    });
  }
  const rangeStart = months[0].start;
  const rangeEnd = months[months.length - 1].end;

  const rows = await db
    .select({
      month: sql<string>`to_char(${payments.date}::date, 'YYYY-MM')`,
      total: sum(payments.amount),
    })
    .from(payments)
    .where(
      and(
        eq(payments.workspaceId, workspaceId),
        gte(payments.date, rangeStart),
        lt(payments.date, rangeEnd)
      )
    )
    .groupBy(sql`to_char(${payments.date}::date, 'YYYY-MM')`);

  const map = new Map<string, number>();
  for (const r of rows) map.set(r.month, Number(r.total ?? 0));
  return months.map((m) => map.get(m.key) ?? 0);
}

// ─── Deal Numbers ──────────────────────────────────────────────────────────────

/**
 * Atomically assigns the next year-prefixed deal number to a newly created deal.
 * Format: "YYYY-NNN" (e.g. "2025-003"). Safe under concurrent inserts.
 */
export async function assignDealNumber(
  workspaceId: string,
  dealRecordId: string
): Promise<string> {
  const year = berlinYear();

  // Sequence increment + deal_numbers row must be one transaction so a
  // failed insert never burns a permanent gap in YYYY-NNN.
  return db.transaction(async (tx) => {
    const [seq] = await tx
      .insert(dealNumberSequences)
      .values({ workspaceId, year, lastSequence: 1 })
      .onConflictDoUpdate({
        target: [dealNumberSequences.workspaceId, dealNumberSequences.year],
        set: {
          lastSequence: sql`${dealNumberSequences.lastSequence} + 1`,
        },
      })
      .returning({ lastSequence: dealNumberSequences.lastSequence });

    const sequence = seq.lastSequence;
    const dealNumber = `${year}-${String(sequence).padStart(3, "0")}`;

    await tx.insert(dealNumbers).values({
      workspaceId,
      dealRecordId,
      year,
      sequence,
      dealNumber,
    });

    return dealNumber;
  });
}

export async function getDealNumber(
  dealRecordId: string
): Promise<string | null> {
  const [row] = await db
    .select({ dealNumber: dealNumbers.dealNumber })
    .from(dealNumbers)
    .where(eq(dealNumbers.dealRecordId, dealRecordId))
    .limit(1);
  return row?.dealNumber ?? null;
}

// ─── Belegnummern ─────────────────────────────────────────────────────────────
// Fortlaufende Belegnummern je Firma, Jahr und Buchungsart, assigned at
// booking time for tax-relevant rows. Numbers are never cleared or reused.

/** db or a transaction handle — assignReceiptNumber works inside both. */
type DbClient = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbExecutor = DbClient;

/** Belegnummern use the year of the booking date, not the wall-clock year. */
const yearOfDate = (date: string): number => {
  const y = Number(date.slice(0, 4));
  return Number.isFinite(y) && y > 1970 ? y : new Date().getFullYear();
};

/**
 * Resolve the uppercase first letter of an operating company's display name
 * (the `name` attribute on `operating_companies`, same lookup as the
 * overview). Returns null when no name is resolvable. `cache` avoids
 * repeated lookups within one call site (used by the backfill script).
 */
async function resolveCompanyInitial(
  dbc: DbClient,
  workspaceId: string,
  operatingCompanyId: string,
  cache?: Map<string, string | null>
): Promise<string | null> {
  const cached = cache?.get(operatingCompanyId);
  if (cached !== undefined) return cached;

  let initial: string | null = null;
  const [nameAttr] = await dbc
    .select({ id: attributes.id })
    .from(attributes)
    .innerJoin(objects, eq(objects.id, attributes.objectId))
    .where(
      and(
        eq(objects.workspaceId, workspaceId),
        eq(objects.slug, "operating_companies"),
        eq(attributes.slug, "name")
      )
    )
    .limit(1);
  if (nameAttr) {
    const [row] = await dbc
      .select({ name: recordValues.textValue })
      .from(recordValues)
      .where(
        and(
          eq(recordValues.attributeId, nameAttr.id),
          eq(recordValues.recordId, operatingCompanyId)
        )
      )
      .limit(1);
    const trimmed = row?.name?.trim();
    initial = trimmed ? trimmed[0].toUpperCase() : null;
  }
  cache?.set(operatingCompanyId, initial);
  return initial;
}

/**
 * Atomically assigns the next Belegnummer for a company, year and booking
 * kind. Format: `${companyInitial}-${E|A}-${year}-${NNNN}` (E = Einnahme,
 * A = Ausgabe), e.g. "K-E-2026-0001". Safe under concurrent inserts via
 * INSERT ... ON CONFLICT DO UPDATE.
 *
 * Returns null when `operatingCompanyId` is null (no number without a
 * company) or when the company has no resolvable display name.
 */
export async function assignReceiptNumber(
  dbc: DbClient,
  params: {
    workspaceId: string;
    operatingCompanyId: string | null;
    year: number;
    kind: "income" | "expense";
  },
  initialCache?: Map<string, string | null>
): Promise<string | null> {
  const { workspaceId, operatingCompanyId, year, kind } = params;
  if (!operatingCompanyId) return null;

  const initial = await resolveCompanyInitial(
    dbc,
    workspaceId,
    operatingCompanyId,
    initialCache
  );
  if (!initial) return null;

  const [row] = await dbc
    .insert(belegNumberCounters)
    .values({ workspaceId, operatingCompanyId, year, kind, lastNumber: 1 })
    .onConflictDoUpdate({
      target: [
        belegNumberCounters.workspaceId,
        belegNumberCounters.operatingCompanyId,
        belegNumberCounters.year,
        belegNumberCounters.kind,
      ],
      set: { lastNumber: sql`${belegNumberCounters.lastNumber} + 1` },
    })
    .returning({ lastNumber: belegNumberCounters.lastNumber });

  const letter = kind === "income" ? "E" : "A";
  return `${initial}-${letter}-${year}-${String(row.lastNumber).padStart(4, "0")}`;
}

// ─── Payments ──────────────────────────────────────────────────────────────────

export async function listPayments(dealRecordId: string) {
  const rows = await db
    .select()
    .from(payments)
    .where(eq(payments.dealRecordId, dealRecordId))
    .orderBy(payments.date);
  // payments carry no receipt column → hasReceipt is always false (for now).
  return rows.map((r) => ({ ...r, hasReceipt: false }));
}

export interface CreatePaymentInput {
  date: string;
  amount: string;
  payer?: string;
  paymentMethod?: string | null;
  reference?: string;
  notes?: string;
  /** Steuerliche Behandlung. Default "betriebseinnahme". */
  taxTreatment?: IncomeTaxTreatment;
  /** Snapshot der Betriebsgesellschaft. Fehlt das Feld (undefined) → aus dem Auftrag abgeleitet; null heißt „keine Firma“. */
  operatingCompanyId?: string | null;
  /** Herkunft (Plan 9): hand, meldung, mitarbeiter, api, storno. */
  quelle?: ZahlungQuelle | null;
  /** Mitarbeiter-App: wer kassiert hat. */
  employeeId?: string | null;
  createdBy?: string | null;
  /**
   * Wohin das Geld ging (Geldort im Workspace, aktiv). Fehlt das Feld und hat
   * ein Mitarbeiter bar kassiert (`quelle` mitarbeiter, `employeeId`, Zahlungsart
   * cash), wird es der Geldort `person` dieser Person bei der Firma der Zahlung
   * (Entwurf 3.2). `null` heißt bewusst „kein Geldort“.
   */
  geldortId?: string | null;
}

export async function createPayment(
  workspaceId: string,
  dealRecordId: string,
  input: CreatePaymentInput,
  tx?: DbExecutor,
) {
  // Übergeben (auch null) heißt: schon aufgelöst, keine eigene Suche über db außerhalb von tx.
  const operatingCompanyId =
    input.operatingCompanyId !== undefined
      ? input.operatingCompanyId
      : await resolveDealOperatingCompany(workspaceId, dealRecordId);
  const taxTreatment: IncomeTaxTreatment =
    input.taxTreatment ?? "betriebseinnahme";

  // Assign Belegnummer + insert in one transaction so a failed insert never
  // burns a permanent gap in the legal sequence. Mit übergebenem tx bleibt
  // der Aufrufer in seiner Transaktion.
  const schreiben = async (dbc: DbExecutor) => {
    let geldortId: string | null = null;
    if (input.geldortId) {
      geldortId = (await geldortFuerBuchung(workspaceId, input.geldortId, dbc)).id;
    } else if (
      input.geldortId === undefined &&
      input.quelle === "mitarbeiter" &&
      input.employeeId &&
      input.paymentMethod === "cash" &&
      operatingCompanyId
    ) {
      // Bar kassiert: das Geld liegt bei der Person, bis sie es abgibt (`barErhalten`).
      geldortId = await personGeldort(workspaceId, operatingCompanyId, input.employeeId, dbc);
    }
    const receiptNumber =
      taxTreatment === "betriebseinnahme"
        ? await assignReceiptNumber(dbc, {
            workspaceId,
            operatingCompanyId,
            year: yearOfDate(input.date),
            kind: "income",
          })
        : null;
    const [row] = await dbc
      .insert(payments)
      .values({
        workspaceId,
        dealRecordId,
        ...input,
        operatingCompanyId,
        taxTreatment,
        receiptNumber,
        geldortId,
      })
      .returning();
    return row;
  };

  const gespeichert = tx ? await schreiben(tx) : await db.transaction(schreiben);

  // Nach dem Commit: eine Zahlung kann „Rechnung offen“ beenden. Nie den Hauptpfad brechen.
  // Wartet liest über die eigene Verbindung und sähe eine noch offene Transaktion nicht.
  if (!tx) {
    try {
      await aktualisiereWartet(workspaceId, dealRecordId);
    } catch (err) {
      console.error("[wartet] nach Zahlung fehlgeschlagen:", err);
    }
  }
  return gespeichert;
}

export type UpdatePaymentInput = Partial<{
  date: string;
  amount: string;
  payer: string;
  paymentMethod: string | null;
  reference: string;
  notes: string;
  taxTreatment: IncomeTaxTreatment;
  operatingCompanyId: string | null;
  /** Geldort (im Workspace, aktiv) oder null. Gesperrt, solange eine Bargeldabgabe dieser Zahlung gilt. */
  geldortId: string | null;
}>;

/** Gibt es zur Zahlung eine geltende (nicht stornierte, selbst kein Storno) Umbuchung? */
async function hatGeltendeUmbuchung(ex: DbExecutor, ws: string, paymentId: string): Promise<boolean> {
  const [u] = await ex
    .select({ id: geldUmbuchungen.id })
    .from(geldUmbuchungen)
    .where(
      and(
        eq(geldUmbuchungen.workspaceId, ws),
        eq(geldUmbuchungen.paymentId, paymentId),
        ne(geldUmbuchungen.art, "storno"),
        isNull(geldUmbuchungen.storniertVonId)
      )
    )
    .limit(1);
  return !!u;
}

export type PaymentRow = typeof payments.$inferSelect;

/**
 * Zahlung bearbeiten (Plan 9, Entscheidung 8): Datum, Art, Zahler, Notiz,
 * Referenz. Betrag und Kaution nur über `zahlungKorrigieren` (`NUR_KORREKTUR`).
 * Eine fehlende Belegnummer wird in derselben Transaktion vergeben; jede
 * Änderung schreibt `payment.geaendert` (vorher, nachher, wer).
 * `dealRecordId` gesetzt: die Zahlung muss zu diesem Deal gehören (sonst null).
 */
export async function updatePayment(
  id: string,
  workspaceId: string,
  input: UpdatePaymentInput,
  opts: { dealRecordId?: string; userId?: string | null } = {}
) {
  const ergebnis = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.id, id),
          eq(payments.workspaceId, workspaceId),
          opts.dealRecordId ? eq(payments.dealRecordId, opts.dealRecordId) : undefined
        )
      )
      .for("update")
      .limit(1);
    if (!existing) return null;
    const pruefung = zahlungAenderung(
      { amount: String(existing.amount), taxTreatment: existing.taxTreatment },
      input as Record<string, unknown>
    );
    if (pruefung.code) throw new GeldFehler(pruefung.code);

    const set: Partial<typeof payments.$inferInsert> = { ...input, updatedAt: new Date() };
    delete set.amount;
    delete set.taxTreatment;

    // Geldort wechseln: nie an einer stornierten Zahlung oder ihrer Stornozeile (sonst
    // heben sich Zahlung und Storno nicht mehr am selben Ort auf); neuer Ort muss gelten;
    // ist das Bargeld schon abgegeben, erst die Abgabe stornieren.
    if (input.geldortId !== undefined && input.geldortId !== existing.geldortId) {
      if (existing.quelle === "storno" || existing.stornoVonPaymentId) throw new GeldortBuchungFehler("STORNIERT");
      const [gegen] = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.workspaceId, workspaceId), eq(payments.stornoVonPaymentId, id)))
        .limit(1);
      if (gegen) throw new GeldortBuchungFehler("STORNIERT");
      if (input.geldortId) await geldortFuerBuchung(workspaceId, input.geldortId, tx);
      if (await hatGeltendeUmbuchung(tx, workspaceId, id)) throw new GeldortBuchungFehler("ABGEGEBEN");
    }

    // Belegnummer einmal vergeben, wenn die Zeile noch keine hat (nie neu, nie geleert).
    if (existing.receiptNumber === null && existing.taxTreatment === "betriebseinnahme") {
      const companyId =
        input.operatingCompanyId ??
        existing.operatingCompanyId ??
        (existing.dealRecordId ? await resolveDealOperatingCompany(workspaceId, existing.dealRecordId) : null);
      const receiptNumber = await assignReceiptNumber(tx, {
        workspaceId,
        operatingCompanyId: companyId,
        year: yearOfDate(input.date ?? existing.date),
        kind: "income",
      });
      if (receiptNumber) set.receiptNumber = receiptNumber;
    }

    const [row] = await tx.update(payments).set(set).where(eq(payments.id, id)).returning();
    return { vorher: existing, row };
  });
  if (!ergebnis) return null;
  const { vorher, row } = ergebnis;
  const felder = ["date", "payer", "paymentMethod", "reference", "notes", "operatingCompanyId", "receiptNumber", "geldortId"] as const;
  const geaendert = felder.filter((f) => String(vorher[f] ?? "") !== String(row[f] ?? ""));
  if (geaendert.length > 0) {
    await emitEvent({
      workspaceId,
      recordId: row.dealRecordId,
      objectSlug: row.dealRecordId ? "deals" : null,
      eventType: "payment.geaendert",
      payload: {
        paymentId: id,
        vorher: Object.fromEntries(geaendert.map((f) => [f, vorher[f] ?? null])),
        nachher: Object.fromEntries(geaendert.map((f) => [f, row[f] ?? null])),
      },
      actorId: opts.userId ?? null,
    });
  }
  if (row) {
    try {
      await aktualisiereWartet(workspaceId, row.dealRecordId);
    } catch (err) {
      console.error("[wartet] nach Zahlungsänderung fehlgeschlagen:", err);
    }
  }
  return row ?? null;
}

/**
 * Harter Delete nur ohne Belegnummer (Altbestand, Kaution ohne Nummer) und nie
 * für Storno-Zeilen oder stornierte Zahlungen: sonst `NUR_STORNO` (G4). Mit
 * geltender Bargeldabgabe → `GeldortBuchungFehler("ABGEGEBEN")`.
 */
export async function deletePayment(id: string, workspaceId: string, dealRecordId?: string) {
  const row = await db.transaction(async (tx) => {
    const [z] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.id, id),
          eq(payments.workspaceId, workspaceId),
          dealRecordId ? eq(payments.dealRecordId, dealRecordId) : undefined
        )
      )
      .for("update")
      .limit(1);
    if (!z) return null;
    const [gegen] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(eq(payments.stornoVonPaymentId, id))
      .limit(1);
    if (z.receiptNumber || z.stornoVonPaymentId || z.quelle === "storno" || gegen) {
      throw new GeldFehler("NUR_STORNO");
    }
    // Abgegebenes Bargeld: Löschen ließe die Abgabe ohne Zahlung stehen (FK setzt
    // payment_id auf null), Person −X, Kasse +X. Erst die Abgabe stornieren.
    if (await hatGeltendeUmbuchung(tx, workspaceId, id)) throw new GeldortBuchungFehler("ABGEGEBEN");
    const [geloescht] = await tx
      .delete(payments)
      .where(eq(payments.id, id))
      .returning({ id: payments.id, dealRecordId: payments.dealRecordId });
    return geloescht ?? null;
  });
  if (row) {
    try {
      await aktualisiereWartet(workspaceId, row.dealRecordId);
    } catch (err) {
      console.error("[wartet] nach Zahlungslöschung fehlgeschlagen:", err);
    }
  }
  return row ?? null;
}

function istStornoKonflikt(err: unknown): boolean {
  const e = err as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } };
  return (e?.code ?? e?.cause?.code) === "23505" && (e?.constraint_name ?? e?.cause?.constraint_name ?? "payments_storno_von_uniq") === "payments_storno_von_uniq";
}

/**
 * Geltende Umbuchungen einer Zahlung (die Bargeldabgabe) in `tx` stornieren,
 * gesperrt, damit ein paralleles Storno der Abgabe nicht doppelt bucht.
 * Liefert die stornierte Abgabe (Ziel = Barkasse) oder null.
 */
async function abgabeStornieren(
  tx: DbExecutor,
  ws: string,
  paymentId: string,
  userId: string
): Promise<{ nachGeldortId: string | null } | null> {
  const geltend = await tx
    .select({ id: geldUmbuchungen.id, art: geldUmbuchungen.art, nachGeldortId: geldUmbuchungen.nachGeldortId })
    .from(geldUmbuchungen)
    .where(
      and(
        eq(geldUmbuchungen.workspaceId, ws),
        eq(geldUmbuchungen.paymentId, paymentId),
        ne(geldUmbuchungen.art, "storno"),
        isNull(geldUmbuchungen.storniertVonId)
      )
    )
    .orderBy(asc(geldUmbuchungen.createdAt), asc(geldUmbuchungen.id))
    .for("update");
  let abgabe: { nachGeldortId: string | null } | null = null;
  for (const u of geltend) {
    await umbuchungStornieren(ws, u.id, userId, tx);
    if (u.art === "abgabe" && !abgabe) abgabe = { nachGeldortId: u.nachGeldortId };
  }
  return abgabe;
}

/**
 * Gegenbuchung in `tx` (Belegnummer, Quelle storno); wirft `GeldFehler`. Ist
 * das Bargeld der Zahlung schon abgegeben, wird die Abgabe in derselben
 * Transaktion storniert (`abgabe` = die stornierte Abgabe, sonst null), damit
 * Person und Kasse wieder bei 0 stehen.
 */
async function stornoInTx(
  tx: DbExecutor,
  ws: string,
  deal: string,
  paymentId: string,
  grund: string,
  userId: string,
  jetzt: Date
): Promise<{ storno: PaymentRow; abgabe: { nachGeldortId: string | null } | null }> {
  const [z] = await tx
    .select()
    .from(payments)
    .where(and(eq(payments.id, paymentId), eq(payments.workspaceId, ws), eq(payments.dealRecordId, deal)))
    .for("update")
    .limit(1);
  if (!z) throw Object.assign(new Error("Zahlung nicht gefunden."), { status: 404 });
  const [gegen] = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.stornoVonPaymentId, paymentId))
    .limit(1);
  const sperre = stornierbar(
    {
      id: z.id,
      dealRecordId: z.dealRecordId,
      operatingCompanyId: z.operatingCompanyId,
      amount: String(z.amount),
      paymentMethod: z.paymentMethod,
      taxTreatment: z.taxTreatment,
      quelle: z.quelle ?? null,
      stornoVonPaymentId: z.stornoVonPaymentId,
    },
    !!gegen
  );
  if (sperre) throw new GeldFehler(sperre);
  const werte = zahlungStornoWerte(
    {
      id: z.id,
      dealRecordId: z.dealRecordId,
      operatingCompanyId: z.operatingCompanyId,
      amount: String(z.amount),
      paymentMethod: z.paymentMethod,
      taxTreatment: z.taxTreatment,
      quelle: z.quelle ?? null,
      stornoVonPaymentId: z.stornoVonPaymentId,
    },
    grund,
    berlinTag(jetzt)
  );
  const receiptNumber =
    werte.taxTreatment === "betriebseinnahme"
      ? await assignReceiptNumber(tx, {
          workspaceId: ws,
          operatingCompanyId: werte.operatingCompanyId,
          year: yearOfDate(werte.date),
          kind: "income",
        })
      : null;
  let row: PaymentRow;
  try {
    [row] = await tx
      .insert(payments)
      .values({
        workspaceId: ws,
        dealRecordId: werte.dealRecordId,
        operatingCompanyId: werte.operatingCompanyId,
        date: werte.date,
        amount: werte.amount,
        paymentMethod: werte.paymentMethod,
        taxTreatment: werte.taxTreatment as IncomeTaxTreatment,
        quelle: "storno",
        stornoVonPaymentId: werte.stornoVonPaymentId,
        stornoGrund: werte.stornoGrund,
        notes: werte.notes,
        receiptNumber,
        createdBy: userId,
        // Gegenbuchung am selben Geldort, damit sich der Bestand aufhebt.
        geldortId: z.geldortId,
      })
      .returning();
  } catch (err) {
    if (istStornoKonflikt(err)) throw new GeldFehler("SCHON_STORNIERT");
    throw err;
  }
  const abgabe = await abgabeStornieren(tx, ws, paymentId, userId);
  return { storno: row, abgabe };
}

async function nachZahlungsAenderung(ws: string, deal: string, userId: string | null): Promise<void> {
  try {
    await aktualisiereWartet(ws, deal);
  } catch (err) {
    console.error("[wartet] nach Storno fehlgeschlagen:", err);
  }
  try {
    const { nachZahlung } = await import("./nach-zahlung");
    await nachZahlung(ws, deal, userId);
  } catch (err) {
    console.error("[nach-zahlung] nach Storno fehlgeschlagen:", err);
  }
  try {
    const { erinnerungenStoppen } = await import("./rechnungen");
    await erinnerungenStoppen(ws, deal, "zahlung_geaendert");
  } catch (err) {
    console.error("[zahlungserinnerung] stoppen fehlgeschlagen:", err);
  }
}

/** Storno als Gegenbuchung (G4): gleicher Deal, Firma, Steuerbehandlung, Betrag negativ. */
export async function stornierePayment(
  ws: string,
  deal: string,
  paymentId: string,
  grund: string,
  userId: string
): Promise<PaymentRow> {
  const jetzt = new Date();
  const { storno: row } = await db.transaction((tx) => stornoInTx(tx, ws, deal, paymentId, grund, userId, jetzt));
  await emitEvent({
    workspaceId: ws,
    recordId: deal,
    objectSlug: "deals",
    eventType: "payment.storniert",
    payload: { paymentId, stornoPaymentId: row.id, grund: row.stornoGrund, amount: row.amount },
    actorId: userId,
  });
  await nachZahlungsAenderung(ws, deal, userId);
  return row;
}

/** Betrag oder Kaution ändern: Storno plus neue Zahlung in EINER Transaktion. */
export async function zahlungKorrigieren(
  ws: string,
  deal: string,
  paymentId: string,
  neu: ZahlungKorrektur,
  userId: string
): Promise<{ storno: PaymentRow; neu: PaymentRow }> {
  if (!Number.isInteger(neu.amountCent) || neu.amountCent <= 0) throw new GeldFehler("BETRAG_FEHLT", "Betrag muss größer 0 sein.");
  const jetzt = new Date();
  const ergebnis = await db.transaction(async (tx) => {
    const { storno, abgabe } = await stornoInTx(tx, ws, deal, paymentId, neu.grund, userId, jetzt);
    const [alt] = await tx.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
    const gleicheArt = !!alt && alt.paymentMethod === neu.paymentMethod;
    let altOrtArt: string | null = null;
    if (alt?.geldortId) {
      const [ort] = await tx
        .select({ art: geldorte.art })
        .from(geldorte)
        .where(and(eq(geldorte.id, alt.geldortId), eq(geldorte.workspaceId, ws)))
        .limit(1);
      altOrtArt = ort?.art ?? null;
    }
    // Bar von einer Person kassiert und bleibt bar: Herkunft und Person bleiben
    // („kassiert von“ in der Akte), auch wenn die alte Zeile nach einer Abgabe
    // schon in der Kasse liegt (zweite Korrektur). Der Geldort folgt unten.
    const vonPersonBar =
      gleicheArt &&
      neu.paymentMethod === "cash" &&
      (altOrtArt === "person" || (alt?.quelle === "mitarbeiter" && !!alt.employeeId));
    const neueZeile = await createPayment(
      ws,
      deal,
      {
        date: neu.date,
        amount: (neu.amountCent / 100).toFixed(2),
        paymentMethod: neu.paymentMethod,
        payer: alt?.payer ?? undefined,
        notes: neu.notes ?? undefined,
        taxTreatment: neu.kaution ? "nicht_steuerbar" : "betriebseinnahme",
        operatingCompanyId: alt?.operatingCompanyId ?? null,
        quelle: vonPersonBar ? ((alt?.quelle ?? "hand") as ZahlungQuelle) : "hand",
        ...(vonPersonBar && { employeeId: alt?.employeeId ?? null }),
        createdBy: userId,
        geldortId: null,
      },
      tx
    );
    // Geldort der neuen Zeile (direkt gesetzt, auch wenn der Ort inzwischen stillgelegt ist):
    // - Abgabe gab es schon (jetzt storniert): das Geld liegt in der Kasse, die Zeile gilt als erhalten.
    // - Gleiche Zahlungsart: der korrigierte Betrag liegt am selben Geldort wie vorher.
    // - Andere Art: Geldort unbekannt.
    let nachtrag: Partial<typeof payments.$inferInsert> | null = null;
    if (gleicheArt && abgabe?.nachGeldortId) {
      nachtrag = { geldortId: abgabe.nachGeldortId, barErhaltenAm: alt?.barErhaltenAm ?? null, barErhaltenVon: alt?.barErhaltenVon ?? null };
    } else if (gleicheArt && alt?.geldortId) {
      nachtrag = { geldortId: alt.geldortId };
      // Kassiert von einer Person, liegt aber nicht mehr bei ihr (zweite Korrektur nach
      // der Abgabe): „erhalten“ bleibt, sonst stünde die Zeile in der Akte wieder offen.
      if (vonPersonBar && altOrtArt !== "person") {
        nachtrag.barErhaltenAm = alt.barErhaltenAm ?? null;
        nachtrag.barErhaltenVon = alt.barErhaltenVon ?? null;
      }
    }
    if (nachtrag) {
      const [mitOrt] = await tx
        .update(payments)
        .set(nachtrag)
        .where(and(eq(payments.id, neueZeile.id), eq(payments.workspaceId, ws)))
        .returning();
      return { storno, neu: mitOrt };
    }
    return { storno, neu: neueZeile };
  });
  await emitEvent({
    workspaceId: ws,
    recordId: deal,
    objectSlug: "deals",
    eventType: "payment.storniert",
    payload: { paymentId, stornoPaymentId: ergebnis.storno.id, korrekturPaymentId: ergebnis.neu.id, grund: ergebnis.storno.stornoGrund },
    actorId: userId,
  });
  await nachZahlungsAenderung(ws, deal, userId);
  return ergebnis;
}

/**
 * Bargeldabgabe zu erhaltenem Bargeld (Entwurf 4.4): je Zahlung mit Geldort
 * `person` eine Umbuchung `abgabe` vom Personen-Geldort in die Barkasse der
 * Firma dieses Geldorts (erster aktiver Geldort `bar`, nach Name). Abgegeben
 * wird höchstens, was am Personen-Geldort noch liegt: min(Zahlungsbetrag,
 * aktueller Bestand), nie negativ; bei Bestand 0 oder weniger keine Umbuchung
 * (die Zahlung gilt trotzdem als erhalten). Mehrere Zahlungen derselben Person
 * zählen nacheinander gegen denselben Bestand (Datum, Anlage, id).
 *
 * Fehlt einer Firma die aktive Barkasse, wirft die Funktion
 * `GeldortBuchungFehler("KEINE_BARKASSE")`; der Aufrufer rollt alles zurück.
 * Eine Zahlung mit geltender Umbuchung (nicht storniert) und stornierte
 * Zahlungen werden übersprungen.
 *
 * Sperren in dieser Reihenfolge: erst die Zahlungszeilen (`FOR UPDATE`, damit
 * zwei gleichzeitige Aufrufe nicht doppelt buchen), dann die Personen-Geldorte
 * nach id sortiert (`FOR UPDATE`), erst danach den Bestand lesen. Auszahlungen
 * und ihr Storno nehmen nach ihren Zuordnungssperren eine `FOR KEY SHARE`-Sperre
 * auf ihren Geldort (in Produktion zusätzlich über den Fremdschlüssel jeder
 * Zeile mit `geldort_id`), sperren aber nie Zahlungszeilen; die Abgabe nimmt
 * keine Zuordnungssperre. So wartet höchstens eine Seite auf die andere, nie im Kreis.
 */
async function bargeldAbgeben(tx: DbExecutor, ws: string, deal: string, paymentIds: string[], userId: string, jetzt: Date): Promise<void> {
  const zeilen = await tx
    .select({ id: payments.id, amount: payments.amount, ortId: geldorte.id, firmaId: geldorte.operatingCompanyId })
    .from(payments)
    .innerJoin(geldorte, and(eq(geldorte.id, payments.geldortId), eq(geldorte.workspaceId, ws)))
    .where(
      and(
        eq(payments.workspaceId, ws),
        eq(payments.dealRecordId, deal),
        inArray(payments.id, paymentIds),
        eq(payments.quelle, "mitarbeiter"),
        isNotNull(payments.barErhaltenAm),
        eq(geldorte.art, "person")
      )
    )
    .orderBy(asc(payments.date), asc(payments.createdAt), asc(payments.id))
    .for("update", { of: payments });

  const offen: { id: string; cent: number; ortId: string; firmaId: string }[] = [];
  for (const z of zeilen) {
    if (await hatGeltendeUmbuchung(tx, ws, z.id)) continue;
    const [storno] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.workspaceId, ws), eq(payments.stornoVonPaymentId, z.id)))
      .limit(1);
    if (storno) continue;
    const cent = euroZuCent(String(z.amount));
    if (cent === null || cent <= 0) continue;
    offen.push({ id: z.id, cent, ortId: z.ortId, firmaId: z.firmaId });
  }
  if (offen.length === 0) return;

  // Ohne Barkasse bliebe das Geld für immer bei der Person: ganzen Aufruf ablehnen.
  const kassen = new Map<string, string>();
  for (const firmaId of [...new Set(offen.map((z) => z.firmaId))].sort()) {
    const [kasse] = await tx
      .select({ id: geldorte.id })
      .from(geldorte)
      .where(
        and(
          eq(geldorte.workspaceId, ws),
          eq(geldorte.operatingCompanyId, firmaId),
          eq(geldorte.art, "bar"),
          eq(geldorte.aktiv, true)
        )
      )
      .orderBy(asc(geldorte.name), asc(geldorte.id))
      .limit(1);
    if (!kasse) throw new GeldortBuchungFehler("KEINE_BARKASSE");
    kassen.set(firmaId, kasse.id);
  }

  // Personen-Geldorte sperren, dann erst den Bestand lesen (READ COMMITTED: neue Abfrage, neuer Stand).
  const bestand = new Map<string, number>();
  for (const ortId of [...new Set(offen.map((z) => z.ortId))].sort()) {
    await tx
      .select({ id: geldorte.id })
      .from(geldorte)
      .where(and(eq(geldorte.id, ortId), eq(geldorte.workspaceId, ws)))
      .for("update");
    bestand.set(ortId, (await geldortBestandCents(tx, ws, ortId)) ?? 0);
  }

  for (const z of offen) {
    const rest = bestand.get(z.ortId) ?? 0;
    const betrag = Math.min(z.cent, Math.max(0, rest));
    if (betrag <= 0) continue;
    await umbuchungBuchen(
      ws,
      {
        datum: berlinDateString(jetzt),
        betragCents: betrag,
        vonGeldortId: z.ortId,
        nachGeldortId: kassen.get(z.firmaId)!,
        art: "abgabe",
        paymentId: z.id,
      },
      userId,
      tx
    );
    bestand.set(z.ortId, rest - betrag);
  }
}

/**
 * „Bar erhalten“ (Tagesabschluss): Bargeld des Teams ist bei den Inhabern.
 * Setzt `barErhaltenAm` und bucht in derselben Transaktion die Bargeldabgabe
 * (`bargeldAbgeben`). Liefert die Zahl der neu als erhalten markierten Zeilen.
 * Liegt eine Zahlung auf einem Personen-Geldort und hat ihre Firma keine aktive
 * Barkasse, wirft sie `GeldortBuchungFehler("KEINE_BARKASSE")` (409) und ändert nichts.
 */
export async function barErhalten(ws: string, deal: string, paymentIds: string[], userId: string): Promise<number> {
  if (paymentIds.length === 0) return 0;
  const jetzt = new Date();
  const rows = await db.transaction(async (tx) => {
    const geaendert = await tx
      .update(payments)
      .set({ barErhaltenAm: jetzt, barErhaltenVon: userId, updatedAt: jetzt })
      .where(
        and(
          eq(payments.workspaceId, ws),
          eq(payments.dealRecordId, deal),
          inArray(payments.id, paymentIds),
          eq(payments.quelle, "mitarbeiter"),
          isNull(payments.barErhaltenAm)
        )
      )
      .returning({ id: payments.id });
    await bargeldAbgeben(tx, ws, deal, paymentIds, userId, jetzt);
    return geaendert;
  });
  if (rows.length > 0) {
    await emitEvent({
      workspaceId: ws,
      recordId: deal,
      objectSlug: "deals",
      eventType: "payment.bar_erhalten",
      payload: { paymentIds: rows.map((r) => r.id) },
      actorId: userId,
    });
  }
  return rows.length;
}

// ─── Expenses ─────────────────────────────────────────────────────────────────

/**
 * Deal-bound expense list. Ships `hasReceipt` instead of the base64
 * `receiptFile` — fetch the file via `getBookingReceipt` / the receipt route.
 */
export async function listExpenses(dealRecordId: string) {
  return db
    .select({
      id: expenses.id,
      workspaceId: expenses.workspaceId,
      dealRecordId: expenses.dealRecordId,
      operatingCompanyId: expenses.operatingCompanyId,
      date: expenses.date,
      amount: expenses.amount,
      category: expenses.category,
      description: expenses.description,
      recipient: expenses.recipient,
      paymentMethod: expenses.paymentMethod,
      receiptJobMediaId: expenses.receiptJobMediaId,
      isTaxDeductible: expenses.isTaxDeductible,
      taxTreatment: expenses.taxTreatment,
      deductiblePercent: expenses.deductiblePercent,
      receiptNumber: expenses.receiptNumber,
      payingOperatingCompanyId: expenses.payingOperatingCompanyId,
      hasReceipt: sql<boolean>`(${expenses.receiptFile} IS NOT NULL OR ${expenses.receiptJobMediaId} IS NOT NULL)`,
      createdAt: expenses.createdAt,
      updatedAt: expenses.updatedAt,
    })
    .from(expenses)
    .where(eq(expenses.dealRecordId, dealRecordId))
    .orderBy(expenses.date);
}

export interface CreateExpenseInput {
  date: string;
  amount: string;
  category?: ExpenseCategory;
  description?: string;
  recipient?: string;
  paymentMethod?: string;
  receiptFile?: string;
  receiptJobMediaId?: string | null;
  /** Legacy binary flag; ignored when taxTreatment is given. */
  isTaxDeductible?: boolean;
  /** Steuerliche Behandlung. Default "voll" (bzw. "nicht" bei isTaxDeductible false). */
  taxTreatment?: ExpenseTaxTreatment;
  /** Abzugsfaehiger Anteil in Prozent. Only used when taxTreatment "teilweise" (default 70). */
  deductiblePercent?: number | null;
  payingOperatingCompanyId?: string | null;
  /** Snapshot der Betriebsgesellschaft. Wenn nicht gesetzt → aus dem Auftrag abgeleitet. */
  operatingCompanyId?: string | null;
  /**
   * Woraus bezahlt (Geldort im Workspace, aktiv). Ist `payingOperatingCompanyId`
   * leer, wird sie die Firma des Geldorts, wenn diese abweicht; gesetzt muss
   * sie dazu passen (Entwurf 3.2).
   */
  geldortId?: string | null;
  /** Mitarbeiter hat privat ausgelegt. Dann gibt es keinen Geldort. */
  bezahltVonEmployeeId?: string | null;
}

/**
 * Geldort und zahlende Firma einer Ausgabe nach Entwurf 3.2. Wirft
 * `GeldortBuchungFehler`. Ohne Geldort bleibt die zahlende Firma wie übergeben.
 */
export async function ausgabeGeldort(
  ex: DbExecutor,
  ws: string,
  e: { geldortId: string | null; bezahltVonEmployeeId: string | null; firmaId: string | null; zahlendeFirmaId: string | null | undefined }
): Promise<{ zahlendeFirmaId: string | null | undefined }> {
  if (!e.geldortId) return { zahlendeFirmaId: e.zahlendeFirmaId };
  if (e.bezahltVonEmployeeId) throw new GeldortBuchungFehler("PRIVAT_MIT_GELDORT");
  const ort = await geldortFuerBuchung(ws, e.geldortId, ex);
  const r = zahlendeFirmaMitGeldort({ firmaId: e.firmaId, zahlendeFirmaId: e.zahlendeFirmaId, geldortFirmaId: ort.firmaId });
  if (!r.ok) throw new GeldortBuchungFehler("ZAHLENDE_FIRMA");
  return { zahlendeFirmaId: r.zahlendeFirmaId };
}

/**
 * Geteilte (mit Anteilen), stornierte und Storno-Ausgaben ändern sich nur über
 * Storno und neue Buchung (Lohn P1b): sonst ginge die Summe der Anteile nicht
 * mehr auf oder Zeile und Gegenzeile höben sich nicht mehr auf. Gesperrt sind
 * echte Änderungen an Betrag, Datum, Geldort, Firmen, Auftrag und „privat
 * ausgelegt“ sowie Löschen; Text, Kategorie, Beleg und Steuer bleiben frei.
 * Die alte Oberfläche schickt beim Bearbeiten immer den ganzen Datensatz mit:
 * gleiche Werte sind keine Änderung (Fixwelle 1, K3). Die Zeile wird gesperrt
 * (`FOR UPDATE`), damit ein gleichzeitiges Storno nicht zwischen Prüfen und
 * Löschen kommt (K1). Wirft `GeldortBuchungFehler("AUSGABE_GESPERRT")`.
 *
 * Lohn P2: ebenso gesperrt ist die Ausgabe einer Auslage aus dem Portal (eine
 * nicht stornierte Zeile `auslage` im Mitarbeiterkonto zeigt mit `expense_id`
 * auf sie). Sonst liefen Kosten und Gutschrift auseinander; korrigiert wird
 * über das Storno im Konto, das beide zurücknimmt.
 */
async function ausgabeSperrePruefen(
  tx: DbExecutor,
  ws: string,
  id: string,
  aenderung: "loeschen" | Record<string, unknown>
): Promise<void> {
  const [row] = await tx
    .select({
      amount: expenses.amount,
      date: expenses.date,
      geldortId: expenses.geldortId,
      operatingCompanyId: expenses.operatingCompanyId,
      payingOperatingCompanyId: expenses.payingOperatingCompanyId,
      dealRecordId: expenses.dealRecordId,
      bezahltVonEmployeeId: expenses.bezahltVonEmployeeId,
      stornoVon: expenses.stornoVonExpenseId,
    })
    .from(expenses)
    .where(and(eq(expenses.id, id), eq(expenses.workspaceId, ws)))
    .for("update")
    .limit(1);
  if (!row) return;
  if (aenderung !== "loeschen") {
    /** Betrag in Cent zum Vergleich („90“ und „90.00“ sind gleich); Unlesbares bleibt Text und gilt als Änderung. */
    const cent = (v: unknown): number | string | null => {
      if (v === null || v === undefined || v === "") return null;
      try {
        return betragCentAus(String(v));
      } catch {
        return String(v);
      }
    };
    const gleich = (feld: string, gespeichert: unknown): boolean => {
      const neu = aenderung[feld];
      if (neu === undefined) return true;
      if (feld === "amount") return cent(neu) === cent(gespeichert);
      return (neu ?? null) === (gespeichert ?? null) || (neu === "" && gespeichert === null);
    };
    const unveraendert =
      gleich("amount", row.amount) &&
      gleich("date", row.date) &&
      gleich("geldortId", row.geldortId) &&
      gleich("operatingCompanyId", row.operatingCompanyId) &&
      gleich("payingOperatingCompanyId", row.payingOperatingCompanyId) &&
      gleich("dealRecordId", row.dealRecordId) &&
      gleich("bezahltVonEmployeeId", row.bezahltVonEmployeeId);
    if (unveraendert) return;
  }
  const [bezug] = await tx
    .select({
      storniert: sql<boolean>`exists (select 1 from expenses s where s.storno_von_expense_id = ${id})`,
      geteilt: sql<boolean>`exists (select 1 from expense_allocations a where a.expense_id = ${id})`,
      auslage: sql<boolean>`exists (select 1 from employee_ledger l where l.expense_id = ${id} and l.workspace_id = ${ws} and l.quelle = 'auslage' and l.storniert_von_id is null)`,
    })
    .from(sql`(select 1) as eins`);
  if (bezug?.auslage) throw new GeldortBuchungFehler("AUSGABE_GESPERRT", AUSLAGE_GESPERRT_TEXT);
  if (row.stornoVon || bezug?.storniert || bezug?.geteilt) throw new GeldortBuchungFehler("AUSGABE_GESPERRT");
}

/**
 * Ausgabe an einem Auftrag. Bußgelder (`fines`) sind nie abziehbar
 * (`taxTreatment` "nicht", gilt für jeden Aufrufer). Mit `ex` läuft alles in
 * der Transaktion des Aufrufers (Probelauf, MCP).
 */
export async function createExpense(
  workspaceId: string,
  dealRecordId: string,
  input: CreateExpenseInput,
  ex?: DbExecutor
) {
  const operatingCompanyId =
    input.operatingCompanyId ??
    (await resolveDealOperatingCompany(workspaceId, dealRecordId));
  const taxTreatment: ExpenseTaxTreatment =
    input.category === "fines" ? "nicht" : input.taxTreatment ?? (input.isTaxDeductible === false ? "nicht" : "voll");
  const deductiblePercent =
    taxTreatment === "teilweise"
      ? input.deductiblePercent ?? DEFAULT_PARTIAL_PERCENT
      : null;

  return mitTransaktion(ex, async (tx) => {
    const { zahlendeFirmaId } = await ausgabeGeldort(tx, workspaceId, {
      geldortId: input.geldortId ?? null,
      bezahltVonEmployeeId: input.bezahltVonEmployeeId ?? null,
      firmaId: operatingCompanyId,
      zahlendeFirmaId: input.payingOperatingCompanyId,
    });
    const receiptNumber =
      taxTreatment !== "nicht"
        ? await assignReceiptNumber(tx, {
            workspaceId,
            operatingCompanyId,
            year: yearOfDate(input.date),
            kind: "expense",
          })
        : null;
    const [row] = await tx
      .insert(expenses)
      .values({
        workspaceId,
        dealRecordId,
        ...input,
        ...(zahlendeFirmaId !== undefined && { payingOperatingCompanyId: zahlendeFirmaId }),
        operatingCompanyId,
        taxTreatment,
        deductiblePercent,
        // Legacy flag kept in sync until all readers are migrated.
        isTaxDeductible: taxTreatment !== "nicht",
        receiptNumber,
      })
      .returning();
    return row;
  });
}

export type UpdateExpenseInput = Partial<{
  date: string;
  amount: string;
  category: ExpenseCategory;
  description: string;
  recipient: string;
  paymentMethod: string;
  receiptFile: string;
  /** Legacy binary flag; mapped onto taxTreatment when given alone. */
  isTaxDeductible: boolean;
  taxTreatment: ExpenseTaxTreatment;
  deductiblePercent: number | null;
  payingOperatingCompanyId: string | null;
  operatingCompanyId: string | null;
  /** Geldort (im Workspace, aktiv) oder null; siehe `CreateExpenseInput.geldortId`. */
  geldortId: string | null;
  bezahltVonEmployeeId: string | null;
}>;

export async function updateExpense(
  id: string,
  workspaceId: string,
  input: UpdateExpenseInput
) {
  // Lesen, prüfen und schreiben in einer Transaktion (Zeile gesperrt).
  return db.transaction(async (tx) => {
    await ausgabeSperrePruefen(tx, workspaceId, id, input);
    const set: Partial<typeof expenses.$inferInsert> = {
      ...input,
      updatedAt: new Date(),
    };

    // Geldort, „privat ausgelegt“ oder zahlende Firma geändert: Geldort und privat
    // zusammen geht nicht (Entwurf 3.2). Ein neuer Geldort wird geprüft und bestimmt
    // die zahlende Firma, wie beim Anlegen. Ein unveränderter alter Ort wird nicht neu
    // geprüft (darf inzwischen stillgelegt sein), die zahlende Firma muss aber zu ihm passen.
    if (
      input.geldortId !== undefined ||
      input.bezahltVonEmployeeId !== undefined ||
      input.payingOperatingCompanyId !== undefined
    ) {
      const [vorher] = await tx
        .select({
          geldortId: expenses.geldortId,
          bezahltVonEmployeeId: expenses.bezahltVonEmployeeId,
          operatingCompanyId: expenses.operatingCompanyId,
        })
        .from(expenses)
        .where(and(eq(expenses.id, id), eq(expenses.workspaceId, workspaceId)))
        .for("update")
        .limit(1);
      if (!vorher) return null;
      const geldortId = input.geldortId !== undefined ? input.geldortId : vorher.geldortId;
      const privat = input.bezahltVonEmployeeId !== undefined ? input.bezahltVonEmployeeId : vorher.bezahltVonEmployeeId;
      if (geldortId && privat) throw new GeldortBuchungFehler("PRIVAT_MIT_GELDORT");
      const firmaId = input.operatingCompanyId !== undefined ? input.operatingCompanyId : vorher.operatingCompanyId;
      if (input.geldortId && input.geldortId !== vorher.geldortId) {
        const { zahlendeFirmaId } = await ausgabeGeldort(tx, workspaceId, {
          geldortId: input.geldortId,
          bezahltVonEmployeeId: null,
          firmaId,
          zahlendeFirmaId: input.payingOperatingCompanyId,
        });
        if (zahlendeFirmaId !== undefined) set.payingOperatingCompanyId = zahlendeFirmaId;
      } else if (geldortId && input.payingOperatingCompanyId !== undefined) {
        const [ort] = await tx
          .select({ firmaId: geldorte.operatingCompanyId })
          .from(geldorte)
          .where(and(eq(geldorte.id, geldortId), eq(geldorte.workspaceId, workspaceId)))
          .limit(1);
        if (ort) {
          const r = zahlendeFirmaMitGeldort({ firmaId, zahlendeFirmaId: input.payingOperatingCompanyId, geldortFirmaId: ort.firmaId });
          if (!r.ok) throw new GeldortBuchungFehler("ZAHLENDE_FIRMA");
          set.payingOperatingCompanyId = r.zahlendeFirmaId;
        }
      }
    }

    // Keep taxTreatment, the legacy flag and the percent field in sync.
    let nextTreatment = input.taxTreatment;
    if (nextTreatment === undefined && input.isTaxDeductible !== undefined) {
      nextTreatment = input.isTaxDeductible ? "voll" : "nicht";
      set.taxTreatment = nextTreatment;
    }
    if (nextTreatment !== undefined) {
      set.isTaxDeductible = nextTreatment !== "nicht";
      set.deductiblePercent =
        nextTreatment === "teilweise"
          ? input.deductiblePercent ?? DEFAULT_PARTIAL_PERCENT
          : null;
    }

    // Transition into a numbered state: assign a Belegnummer once when the row
    // has none yet. Numbers are never cleared or reused.
    if (nextTreatment === "voll" || nextTreatment === "teilweise") {
      const [existing] = await tx
        .select({
          receiptNumber: expenses.receiptNumber,
          operatingCompanyId: expenses.operatingCompanyId,
          dealRecordId: expenses.dealRecordId,
          date: expenses.date,
        })
        .from(expenses)
        .where(and(eq(expenses.id, id), eq(expenses.workspaceId, workspaceId)))
        .limit(1);
      if (existing && existing.receiptNumber === null) {
        const companyId =
          input.operatingCompanyId ??
          existing.operatingCompanyId ??
          (existing.dealRecordId
            ? await resolveDealOperatingCompany(workspaceId, existing.dealRecordId)
            : null);
        const receiptNumber = await assignReceiptNumber(tx, {
          workspaceId,
          operatingCompanyId: companyId,
          year: yearOfDate(input.date ?? existing.date),
          kind: "expense",
        });
        if (receiptNumber) set.receiptNumber = receiptNumber;
      }
    }

    const [row] = await tx
      .update(expenses)
      .set(set)
      .where(and(eq(expenses.id, id), eq(expenses.workspaceId, workspaceId)))
      .returning();
    return row ?? null;
  });
}

// ─── Receipt getters (list payloads no longer ship base64) ───────────────────

/**
 * Fetch the receipt of a single booking row for the receipt route.
 * type "income" currently always returns null — payments have no receipt
 * column yet.
 */
export async function getBookingReceipt(
  workspaceId: string,
  type: "income" | "expense",
  id: string
): Promise<{ receiptFile: string; receiptName?: string | null } | null> {
  if (type === "income") return null;
  const [row] = await db
    .select({ receiptFile: expenses.receiptFile })
    .from(expenses)
    .where(and(eq(expenses.id, id), eq(expenses.workspaceId, workspaceId)))
    .limit(1);
  return row?.receiptFile ? { receiptFile: row.receiptFile } : null;
}

/** Fetch the receipt of an employee_ledger entry for the receipt route. */
export async function getLedgerReceipt(
  workspaceId: string,
  entryId: string
): Promise<{ receiptFile: string; receiptName?: string | null } | null> {
  const [row] = await db
    .select({ receiptFile: employeeLedger.receiptFile })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.id, entryId),
        eq(employeeLedger.workspaceId, workspaceId)
      )
    )
    .limit(1);
  return row?.receiptFile ? { receiptFile: row.receiptFile } : null;
}

export async function deleteExpense(id: string, workspaceId: string) {
  return db.transaction(async (tx) => {
    await ausgabeSperrePruefen(tx, workspaceId, id, "loeschen");
    const [row] = await tx
      .delete(expenses)
      .where(and(eq(expenses.id, id), eq(expenses.workspaceId, workspaceId)))
      .returning({ id: expenses.id });
    return row ?? null;
  });
}

// ─── Company Bookings (deal-less income / expenses) ──────────────────────────
// Direct bookings against an operating company without a deal: Gemeinkosten
// (Miete, Versicherung, Software, ...) and Sonstige Erloese (Geraeteverkauf,
// Erstattungen Dritter). Stored in payments / expenses with dealRecordId NULL
// and the operatingCompanyId snapshot set.

export interface CompanyBookingInput {
  type: "income" | "expense";
  operatingCompanyId: string;
  date: string;
  amount: string;
  dealRecordId?: string | null;
  description?: string | null;
  /** Expense only. Defaults to "other". */
  category?: ExpenseCategory;
  /** Income only. */
  payer?: string | null;
  /** Expense only. */
  recipient?: string | null;
  paymentMethod?: string | null;
  /** Expense only. Legacy binary flag; ignored when taxTreatment is given. */
  isTaxDeductible?: boolean;
  /**
   * Steuerliche Behandlung. Income rows take an IncomeTaxTreatment (default
   * "betriebseinnahme"), expense rows an ExpenseTaxTreatment (default "voll",
   * bzw. "nicht" bei isTaxDeductible false).
   */
  taxTreatment?: ExpenseTaxTreatment | IncomeTaxTreatment;
  /** Expense only. Abzugsfaehiger Anteil in Prozent (nur bei "teilweise", default 70). */
  deductiblePercent?: number | null;
  /** Expense only (payments have no receipt column). Base64 data URL. */
  receiptFile?: string | null;
  /** Accepted for API compatibility; not persisted (no column yet). */
  receiptName?: string | null;
  notes?: string | null;
  /**
   * Geldort (im Workspace, aktiv) wie bei Zahlung und Ausgabe am Auftrag.
   * Ausgabe: weicht die Firma des Geldorts ab, wird sie die zahlende Firma
   * (wie `createExpense`). Fehlt das Feld, bleibt alles wie bisher.
   */
  geldortId?: string | null;
}

export interface CompanyBookingPatch {
  operatingCompanyId?: string;
  date?: string;
  amount?: string;
  description?: string | null;
  category?: ExpenseCategory;
  payer?: string | null;
  recipient?: string | null;
  paymentMethod?: string | null;
  /** Expense only. Legacy binary flag; ignored when taxTreatment is given. */
  isTaxDeductible?: boolean;
  /** See CompanyBookingInput.taxTreatment. */
  taxTreatment?: ExpenseTaxTreatment | IncomeTaxTreatment;
  /** Expense only. Nur bei "teilweise". */
  deductiblePercent?: number | null;
  receiptFile?: string | null;
  notes?: string | null;
  /** Geldort oder null; siehe `CompanyBookingInput.geldortId`. Fehlt das Feld, bleibt er. */
  geldortId?: string | null;
}

/**
 * Create a deal-less booking for an operating company.
 *   - type "income"  → payments row (description is folded into notes, since
 *     payments has no description column).
 *   - type "expense" → expenses row (notes is folded into description, since
 *     expenses has no notes column).
 * Returns the inserted row.
 */
export async function createCompanyBooking(
  workspaceId: string,
  input: CompanyBookingInput,
  ex?: DbExecutor
) {
  if (input.type === "income") {
    const notes =
      input.description && input.notes
        ? `${input.description} / ${input.notes}`
        : input.description ?? input.notes ?? null;
    const taxTreatment: IncomeTaxTreatment =
      input.taxTreatment === "nicht_steuerbar"
        ? "nicht_steuerbar"
        : "betriebseinnahme";
    return mitTransaktion(ex, async (tx) => {
      // Geldort prüfen (Workspace, aktiv), bevor eine Belegnummer vergeben wird.
      const geldortId = input.geldortId
        ? (await geldortFuerBuchung(workspaceId, input.geldortId, tx)).id
        : null;
      const receiptNumber =
        taxTreatment === "betriebseinnahme"
          ? await assignReceiptNumber(tx, {
              workspaceId,
              operatingCompanyId: input.operatingCompanyId,
              year: yearOfDate(input.date),
              kind: "income",
            })
          : null;
      const [row] = await tx
        .insert(payments)
        .values({
          workspaceId,
          dealRecordId: input.dealRecordId ?? null,
          operatingCompanyId: input.operatingCompanyId,
          date: input.date,
          amount: input.amount,
          payer: input.payer ?? null,
          paymentMethod: input.paymentMethod ?? null,
          taxTreatment,
          receiptNumber,
          notes,
          ...(geldortId && { geldortId }),
        })
        .returning();
      return row;
    });
  }

  const description =
    input.description && input.notes
      ? `${input.description} / ${input.notes}`
      : input.description ?? input.notes ?? null;
  // Bußgelder sind nie abziehbar (Regel im Dienst, gilt für jeden Aufrufer).
  const taxTreatment: ExpenseTaxTreatment =
    (input.category ?? "other") === "fines"
      ? "nicht"
      : isExpenseTreatment(input.taxTreatment)
        ? input.taxTreatment
        : input.isTaxDeductible === false
          ? "nicht"
          : "voll";
  const deductiblePercent =
    taxTreatment === "teilweise"
      ? input.deductiblePercent ?? DEFAULT_PARTIAL_PERCENT
      : null;
  return mitTransaktion(ex, async (tx) => {
    // Geldort wie bei `createExpense`: prüfen und die zahlende Firma ableiten
    // (Firmenbuchungen kennen kein „privat ausgelegt“ und keine eigene zahlende Firma).
    const geldortId = input.geldortId || null;
    const { zahlendeFirmaId } = await ausgabeGeldort(tx, workspaceId, {
      geldortId,
      bezahltVonEmployeeId: null,
      firmaId: input.operatingCompanyId,
      zahlendeFirmaId: undefined,
    });
    const receiptNumber =
      taxTreatment !== "nicht"
        ? await assignReceiptNumber(tx, {
            workspaceId,
            operatingCompanyId: input.operatingCompanyId,
            year: yearOfDate(input.date),
            kind: "expense",
          })
        : null;
    const [row] = await tx
      .insert(expenses)
      .values({
        workspaceId,
        dealRecordId: input.dealRecordId ?? null,
        ...(geldortId && { geldortId }),
        ...(zahlendeFirmaId !== undefined && { payingOperatingCompanyId: zahlendeFirmaId }),
        operatingCompanyId: input.operatingCompanyId,
        date: input.date,
        amount: input.amount,
        category: input.category ?? "other",
        description,
        recipient: input.recipient ?? null,
        paymentMethod: input.paymentMethod ?? null,
        // Legacy flag kept in sync until all readers are migrated.
        isTaxDeductible: taxTreatment !== "nicht",
        taxTreatment,
        deductiblePercent,
        receiptNumber,
        receiptFile: input.receiptFile ?? null,
      })
      .returning();
    return row;
  });
}

/**
 * Update a deal-less booking. Scoped to rows with dealRecordId NULL so the
 * generic booking route can never mutate deal-bound rows. Returns the updated
 * row or null when no deal-less row matched.
 */
export async function updateCompanyBooking(
  id: string,
  type: "income" | "expense",
  workspaceId: string,
  patch: CompanyBookingPatch
) {
  if (type === "income") {
    return db.transaction(async (tx) => {
      const set: Partial<typeof payments.$inferInsert> = { updatedAt: new Date() };
      if (patch.date !== undefined) set.date = patch.date;
      if (patch.amount !== undefined) set.amount = patch.amount;
      if (patch.operatingCompanyId !== undefined)
        set.operatingCompanyId = patch.operatingCompanyId;
      if (patch.payer !== undefined) set.payer = patch.payer;
      if (patch.paymentMethod !== undefined) set.paymentMethod = patch.paymentMethod;
      if (patch.notes !== undefined || patch.description !== undefined)
        set.notes = patch.notes ?? patch.description ?? null;
      if (
        patch.taxTreatment === "betriebseinnahme" ||
        patch.taxTreatment === "nicht_steuerbar"
      )
        set.taxTreatment = patch.taxTreatment;

      // Geldort wechseln wie bei `updatePayment`: nie an einer stornierten Zahlung
      // oder ihrer Stornozeile, neuer Ort muss gelten, nach einer Bargeldabgabe nicht.
      if (patch.geldortId !== undefined) {
        const [vorher] = await tx
          .select({
            geldortId: payments.geldortId,
            quelle: payments.quelle,
            stornoVonPaymentId: payments.stornoVonPaymentId,
          })
          .from(payments)
          .where(
            and(
              eq(payments.id, id),
              eq(payments.workspaceId, workspaceId),
              isNull(payments.dealRecordId)
            )
          )
          .for("update")
          .limit(1);
        if (!vorher) return null;
        if (patch.geldortId !== vorher.geldortId) {
          if (vorher.quelle === "storno" || vorher.stornoVonPaymentId)
            throw new GeldortBuchungFehler("STORNIERT");
          const [gegen] = await tx
            .select({ id: payments.id })
            .from(payments)
            .where(and(eq(payments.workspaceId, workspaceId), eq(payments.stornoVonPaymentId, id)))
            .limit(1);
          if (gegen) throw new GeldortBuchungFehler("STORNIERT");
          if (patch.geldortId) await geldortFuerBuchung(workspaceId, patch.geldortId, tx);
          if (await hatGeltendeUmbuchung(tx, workspaceId, id))
            throw new GeldortBuchungFehler("ABGEGEBEN");
          set.geldortId = patch.geldortId;
        }
      }

      // Transition into the numbered state: assign once, never clear or reuse.
      if (set.taxTreatment === "betriebseinnahme") {
        const [existing] = await tx
          .select({
            receiptNumber: payments.receiptNumber,
            operatingCompanyId: payments.operatingCompanyId,
            date: payments.date,
          })
          .from(payments)
          .where(
            and(
              eq(payments.id, id),
              eq(payments.workspaceId, workspaceId),
              isNull(payments.dealRecordId)
            )
          )
          .limit(1);
        if (existing && existing.receiptNumber === null) {
          const receiptNumber = await assignReceiptNumber(tx, {
            workspaceId,
            operatingCompanyId:
              patch.operatingCompanyId ?? existing.operatingCompanyId,
            year: yearOfDate(patch.date ?? existing.date),
            kind: "income",
          });
          if (receiptNumber) set.receiptNumber = receiptNumber;
        }
      }

      const [row] = await tx
        .update(payments)
        .set(set)
        .where(
          and(
            eq(payments.id, id),
            eq(payments.workspaceId, workspaceId),
            isNull(payments.dealRecordId)
          )
        )
        .returning();
      return row ?? null;
    });
  }

  return db.transaction(async (tx) => {
    await ausgabeSperrePruefen(tx, workspaceId, id, { ...patch });
    const set: Partial<typeof expenses.$inferInsert> = { updatedAt: new Date() };
    if (patch.date !== undefined) set.date = patch.date;
    if (patch.amount !== undefined) set.amount = patch.amount;
    if (patch.operatingCompanyId !== undefined)
      set.operatingCompanyId = patch.operatingCompanyId;
    if (patch.category !== undefined) set.category = patch.category;
    if (patch.description !== undefined || patch.notes !== undefined)
      set.description = patch.description ?? patch.notes ?? null;
    if (patch.recipient !== undefined) set.recipient = patch.recipient;
    if (patch.paymentMethod !== undefined) set.paymentMethod = patch.paymentMethod;
    if (patch.receiptFile !== undefined) set.receiptFile = patch.receiptFile;

    // Geldort wie bei `updateExpense`: privat ausgelegt und Geldort zusammen geht
    // nicht; ein neuer Ort wird geprüft und bestimmt die zahlende Firma.
    if (patch.geldortId !== undefined) {
      const [vorher] = await tx
        .select({
          geldortId: expenses.geldortId,
          bezahltVonEmployeeId: expenses.bezahltVonEmployeeId,
          operatingCompanyId: expenses.operatingCompanyId,
        })
        .from(expenses)
        .where(
          and(
            eq(expenses.id, id),
            eq(expenses.workspaceId, workspaceId),
            isNull(expenses.dealRecordId)
          )
        )
        .for("update")
        .limit(1);
      if (!vorher) return null;
      if (patch.geldortId && vorher.bezahltVonEmployeeId)
        throw new GeldortBuchungFehler("PRIVAT_MIT_GELDORT");
      if (patch.geldortId && patch.geldortId !== vorher.geldortId) {
        const { zahlendeFirmaId } = await ausgabeGeldort(tx, workspaceId, {
          geldortId: patch.geldortId,
          bezahltVonEmployeeId: null,
          firmaId:
            patch.operatingCompanyId !== undefined
              ? patch.operatingCompanyId
              : vorher.operatingCompanyId,
          zahlendeFirmaId: undefined,
        });
        if (zahlendeFirmaId !== undefined) set.payingOperatingCompanyId = zahlendeFirmaId;
      }
      set.geldortId = patch.geldortId;
    }

    // Keep taxTreatment, the legacy flag and the percent field in sync.
    if (isExpenseTreatment(patch.taxTreatment)) {
      set.taxTreatment = patch.taxTreatment;
      set.isTaxDeductible = patch.taxTreatment !== "nicht";
      set.deductiblePercent =
        patch.taxTreatment === "teilweise"
          ? patch.deductiblePercent ?? DEFAULT_PARTIAL_PERCENT
          : null;
    } else if (patch.isTaxDeductible !== undefined) {
      set.isTaxDeductible = patch.isTaxDeductible;
      set.taxTreatment = patch.isTaxDeductible ? "voll" : "nicht";
      if (!patch.isTaxDeductible) set.deductiblePercent = null;
    } else if (patch.deductiblePercent !== undefined) {
      set.deductiblePercent = patch.deductiblePercent;
    }

    // Transition into a numbered state: assign once, never clear or reuse.
    if (set.taxTreatment === "voll" || set.taxTreatment === "teilweise") {
      const [existing] = await tx
        .select({
          receiptNumber: expenses.receiptNumber,
          operatingCompanyId: expenses.operatingCompanyId,
          date: expenses.date,
        })
        .from(expenses)
        .where(
          and(
            eq(expenses.id, id),
            eq(expenses.workspaceId, workspaceId),
            isNull(expenses.dealRecordId)
          )
        )
        .limit(1);
      if (existing && existing.receiptNumber === null) {
        const receiptNumber = await assignReceiptNumber(tx, {
          workspaceId,
          operatingCompanyId:
            patch.operatingCompanyId ?? existing.operatingCompanyId,
          year: yearOfDate(patch.date ?? existing.date),
          kind: "expense",
        });
        if (receiptNumber) set.receiptNumber = receiptNumber;
      }
    }

    const [row] = await tx
      .update(expenses)
      .set(set)
      .where(
        and(
          eq(expenses.id, id),
          eq(expenses.workspaceId, workspaceId),
          isNull(expenses.dealRecordId)
        )
      )
      .returning();
    return row ?? null;
  });
}

/**
 * Delete a deal-less booking. Scoped to rows with dealRecordId NULL.
 * Returns { id } or null when no deal-less row matched. Einnahmen mit den
 * Sperren von `deletePayment`: mit Belegnummer, als Storno oder storniert →
 * `GeldFehler("NUR_STORNO")`; mit geltender Bargeldabgabe →
 * `GeldortBuchungFehler("ABGEGEBEN")`.
 */
export async function deleteCompanyBooking(
  id: string,
  type: "income" | "expense",
  workspaceId: string
) {
  if (type === "income") {
    return db.transaction(async (tx) => {
      const [z] = await tx
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.id, id),
            eq(payments.workspaceId, workspaceId),
            isNull(payments.dealRecordId)
          )
        )
        .for("update")
        .limit(1);
      if (!z) return null;
      const [gegen] = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(eq(payments.stornoVonPaymentId, id))
        .limit(1);
      if (z.receiptNumber || z.stornoVonPaymentId || z.quelle === "storno" || gegen) {
        throw new GeldFehler("NUR_STORNO");
      }
      if (await hatGeltendeUmbuchung(tx, workspaceId, id)) throw new GeldortBuchungFehler("ABGEGEBEN");
      const [row] = await tx
        .delete(payments)
        .where(and(eq(payments.id, id), eq(payments.workspaceId, workspaceId)))
        .returning({ id: payments.id });
      return row ?? null;
    });
  }
  return db.transaction(async (tx) => {
    await ausgabeSperrePruefen(tx, workspaceId, id, "loeschen");
    const [row] = await tx
      .delete(expenses)
      .where(
        and(
          eq(expenses.id, id),
          eq(expenses.workspaceId, workspaceId),
          isNull(expenses.dealRecordId)
        )
      )
      .returning({ id: expenses.id });
    return row ?? null;
  });
}

export interface CompanyBookingListRow {
  id: string;
  type: "income" | "expense";
  date: string;
  amount: number;
  /** Expense only; null for income rows. */
  category: string | null;
  taxTreatment: string;
  /** Expense only; null unless taxTreatment "teilweise". */
  deductiblePercent: number | null;
  receiptNumber: string | null;
  hasReceipt: boolean;
  /** Income: payer ?? notes. Expense: description ?? recipient. */
  summary: string | null;
  dealRecordId: string | null;
  dealName: string | null;
  operatingCompanyId: string | null;
  operatingCompanyName: string;
  /** Geldort der Zeile (Zahlung oder Ausgabe), sonst null. */
  geldortId: string | null;
}

/**
 * Merged recent bookings (payments + expenses, deal-bound AND deal-less),
 * sorted by date desc then createdAt desc, limited to 100 rows. Company
 * attribution mirrors the overview: snapshot first, then the deal's live
 * operating company.
 */
export async function listCompanyBookings(
  workspaceId: string,
  opts: {
    month?: string | null;
    type?: "income" | "expense";
    operatingCompanyId?: string | null;
  } = {}
): Promise<CompanyBookingListRow[]> {
  const range = parseMonth(opts.month ?? null);
  const LIMIT = 100;
  // Fetch more than the final limit per table so the company filter (resolved
  // in JS for legacy rows without a snapshot) still has enough rows.
  const FETCH_LIMIT = 500;

  const paymentDateCond = range
    ? and(gte(payments.date, range.start), lt(payments.date, range.end))
    : undefined;
  const expenseDateCond = range
    ? and(gte(expenses.date, range.start), lt(expenses.date, range.end))
    : undefined;

  const incomeRows =
    opts.type === "expense"
      ? []
      : await db
          .select({
            id: payments.id,
            dealRecordId: payments.dealRecordId,
            operatingCompanyId: payments.operatingCompanyId,
            date: payments.date,
            amount: payments.amount,
            payer: payments.payer,
            notes: payments.notes,
            taxTreatment: payments.taxTreatment,
            receiptNumber: payments.receiptNumber,
            geldortId: payments.geldortId,
            createdAt: payments.createdAt,
          })
          .from(payments)
          .where(and(eq(payments.workspaceId, workspaceId), paymentDateCond))
          .orderBy(desc(payments.date), desc(payments.createdAt))
          .limit(FETCH_LIMIT);

  const expenseRows =
    opts.type === "income"
      ? []
      : await db
          .select({
            id: expenses.id,
            dealRecordId: expenses.dealRecordId,
            operatingCompanyId: expenses.operatingCompanyId,
            date: expenses.date,
            amount: expenses.amount,
            category: expenses.category,
            description: expenses.description,
            recipient: expenses.recipient,
            taxTreatment: expenses.taxTreatment,
            deductiblePercent: expenses.deductiblePercent,
            receiptNumber: expenses.receiptNumber,
            hasReceipt: sql<boolean>`(${expenses.receiptFile} IS NOT NULL OR ${expenses.receiptJobMediaId} IS NOT NULL)`,
            geldortId: expenses.geldortId,
            createdAt: expenses.createdAt,
          })
          .from(expenses)
          .where(and(eq(expenses.workspaceId, workspaceId), expenseDateCond))
          .orderBy(desc(expenses.date), desc(expenses.createdAt))
          .limit(FETCH_LIMIT);

  // Deal → operating_company lookup (legacy rows without snapshot).
  const dealIds = [
    ...new Set(
      [
        ...incomeRows.map((r) => r.dealRecordId),
        ...expenseRows.map((r) => r.dealRecordId),
      ].filter((id): id is string => !!id)
    ),
  ];
  const dealCompanyLookup = new Map<string, string | null>();
  if (dealIds.length) {
    const [ocAttr] = await db
      .select({ id: attributes.id })
      .from(attributes)
      .innerJoin(objects, eq(objects.id, attributes.objectId))
      .where(
        and(
          eq(objects.workspaceId, workspaceId),
          eq(objects.slug, "deals"),
          eq(attributes.slug, "operating_company")
        )
      )
      .limit(1);
    if (ocAttr) {
      const dealOcRows = await db
        .select({
          dealId: recordValues.recordId,
          ocRecordId: recordValues.referencedRecordId,
        })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.attributeId, ocAttr.id),
            sql`${recordValues.recordId} = ANY(ARRAY[${sql.join(dealIds.map((id) => sql`${id}`), sql`, `)}]::text[])`,
            sql`${recordValues.referencedRecordId} IS NOT NULL`
          )
        );
      for (const r of dealOcRows) dealCompanyLookup.set(r.dealId, r.ocRecordId);
    }
  }

  const resolveCompany = (row: {
    operatingCompanyId: string | null;
    dealRecordId: string | null;
  }): string | null =>
    row.operatingCompanyId ??
    (row.dealRecordId ? dealCompanyLookup.get(row.dealRecordId) ?? null : null);

  type Candidate = Omit<
    CompanyBookingListRow,
    "dealName" | "operatingCompanyName"
  > & { createdAt: Date };

  const candidates: Candidate[] = [
    ...incomeRows.map(
      (r): Candidate => ({
        id: r.id,
        type: "income",
        date: r.date,
        amount: Number(r.amount),
        category: null,
        taxTreatment: r.taxTreatment,
        deductiblePercent: null,
        receiptNumber: r.receiptNumber,
        hasReceipt: false,
        summary: r.payer ?? r.notes ?? null,
        dealRecordId: r.dealRecordId,
        operatingCompanyId: resolveCompany(r),
        geldortId: r.geldortId,
        createdAt: r.createdAt,
      })
    ),
    ...expenseRows.map(
      (r): Candidate => ({
        id: r.id,
        type: "expense",
        date: r.date,
        amount: Number(r.amount),
        category: r.category,
        taxTreatment: r.taxTreatment,
        deductiblePercent: r.deductiblePercent,
        receiptNumber: r.receiptNumber,
        hasReceipt: r.hasReceipt,
        summary: r.description ?? r.recipient ?? null,
        dealRecordId: r.dealRecordId,
        operatingCompanyId: resolveCompany(r),
        geldortId: r.geldortId,
        createdAt: r.createdAt,
      })
    ),
  ];

  const filtered =
    opts.operatingCompanyId !== undefined && opts.operatingCompanyId !== null
      ? candidates.filter(
          (c) => c.operatingCompanyId === opts.operatingCompanyId
        )
      : candidates;

  const top = filtered
    .sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        b.createdAt.getTime() - a.createdAt.getTime()
    )
    .slice(0, LIMIT);

  // Name lookups only for the rows we actually return.
  const topDealIds = [
    ...new Set(top.map((c) => c.dealRecordId).filter((id): id is string => !!id)),
  ];
  const dealNameLookup = new Map<string, string>();
  if (topDealIds.length) {
    const rows = await db.execute(
      sql`SELECT rv.record_id, rv.text_value FROM record_values rv INNER JOIN attributes a ON a.id = rv.attribute_id WHERE a.slug = 'name' AND rv.record_id = ANY(ARRAY[${sql.join(topDealIds.map((id) => sql`${id}`), sql`, `)}]::text[])`
    );
    for (const r of rows as unknown as Array<{
      record_id: string;
      text_value: string;
    }>) {
      dealNameLookup.set(r.record_id, r.text_value);
    }
  }

  const companyIds = [
    ...new Set(
      top.map((c) => c.operatingCompanyId).filter((id): id is string => !!id)
    ),
  ];
  const companyNames = new Map<string, string>();
  if (companyIds.length) {
    const [nameAttr] = await db
      .select({ id: attributes.id })
      .from(attributes)
      .innerJoin(objects, eq(objects.id, attributes.objectId))
      .where(
        and(
          eq(objects.workspaceId, workspaceId),
          eq(objects.slug, "operating_companies"),
          eq(attributes.slug, "name")
        )
      )
      .limit(1);
    if (nameAttr) {
      const nameRows = await db
        .select({ recordId: recordValues.recordId, name: recordValues.textValue })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.attributeId, nameAttr.id),
            sql`${recordValues.recordId} = ANY(ARRAY[${sql.join(companyIds.map((id) => sql`${id}`), sql`, `)}]::text[])`
          )
        );
      for (const r of nameRows) companyNames.set(r.recordId, r.name ?? "Unbekannt");
    }
  }

  return top.map(({ createdAt: _createdAt, ...c }) => ({
    ...c,
    dealName: c.dealRecordId
      ? dealNameLookup.get(c.dealRecordId) ?? "Unbekannt"
      : null,
    operatingCompanyName: c.operatingCompanyId
      ? companyNames.get(c.operatingCompanyId) ?? "Unbekannt"
      : "Nicht zugewiesen",
  }));
}

// ─── Employee Transactions ────────────────────────────────────────────────────

/**
 * All ledger entries linked to a deal (the deal's Personalkosten mini-ledger).
 * Returns earnings, reimbursements and payments in date order.
 */
export async function listDealEmployeeLedger(dealRecordId: string) {
  return db
    .select({
      id: employeeLedger.id,
      dealRecordId: employeeLedger.dealRecordId,
      employeeId: employeeLedger.employeeId,
      employeeName: employees.name,
      date: employeeLedger.date,
      kind: employeeLedger.kind,
      amount: employeeLedger.amount,
      operatingCompanyId: employeeLedger.operatingCompanyId,
      payingOperatingCompanyId: employeeLedger.payingOperatingCompanyId,
      paymentMethod: employeeLedger.paymentMethod,
      description: employeeLedger.description,
      notes: employeeLedger.notes,
      isTaxDeductible: employeeLedger.isTaxDeductible,
      dueDate: employeeLedger.dueDate,
      // Base64 stays out of list payloads — fetch via getLedgerReceipt.
      hasReceipt: sql<boolean>`(${employeeLedger.receiptFile} IS NOT NULL)`,
      createdAt: employeeLedger.createdAt,
      updatedAt: employeeLedger.updatedAt,
    })
    .from(employeeLedger)
    .innerJoin(employees, eq(employees.id, employeeLedger.employeeId))
    .where(eq(employeeLedger.dealRecordId, dealRecordId))
    .orderBy(employeeLedger.date);
}

export interface CreateLedgerInput {
  employeeId: string;
  date: string;
  kind: EmployeeLedgerKind;
  amount: string;
  /** Firma deren Konto betroffen ist. Wenn nicht gesetzt & dealRecordId vorhanden → aus dem Auftrag abgeleitet. */
  operatingCompanyId?: string | null;
  /** Quersubvention: eine andere Firma trägt/zahlt den Betrag. */
  payingOperatingCompanyId?: string | null;
  dealRecordId?: string | null;
  paymentMethod?: PaymentMethod | null;
  description?: string | null;
  notes?: string | null;
  isTaxDeductible?: boolean;
  dueDate?: string | null;
  receiptFile?: string | null;
}

/** Text für 409, wenn die alte Oberfläche nach dem Start Lohn oder Auszahlungen anlegen will. */
export const ALTE_LOHNERFASSUNG_TEXT =
  "Lohn und Auszahlungen buchst du jetzt in der neuen Oberfläche (Auftrag › Kosten und Geld).";

/**
 * Nach dem Start der neuen Lohn- und Geldlogik (`featureStart`) legt die alte
 * Erfassung keine Lohn- oder Auszahlungszeilen mehr an: sie nähmen weder an
 * Zuordnung noch am Übertrag teil (Lohn bliebe offen und würde doppelt bezahlt).
 */
export class AlteLohnerfassungGesperrt extends Error {
  constructor() {
    super(ALTE_LOHNERFASSUNG_TEXT);
    this.name = "AlteLohnerfassungGesperrt";
  }
}

/**
 * Create a ledger entry (earning / reimbursement / payment). If
 * `operatingCompanyId` is omitted but a deal is given, it is resolved from the
 * deal's operating company. Sobald der Workspace einen Geldort hat, der
 * nicht Art `person` ist (`featureStart`), wirft `kind` earning oder payment `AlteLohnerfassungGesperrt`;
 * Erstattung und Sachbezug bleiben erlaubt.
 */
export async function createEmployeeLedgerEntry(
  workspaceId: string,
  input: CreateLedgerInput
) {
  if ((input.kind === "earning" || input.kind === "payment") && (await featureStart(workspaceId))) {
    throw new AlteLohnerfassungGesperrt();
  }
  let operatingCompanyId = input.operatingCompanyId ?? null;
  if (!operatingCompanyId && input.dealRecordId) {
    operatingCompanyId = await resolveDealOperatingCompany(
      workspaceId,
      input.dealRecordId
    );
  }

  const [row] = await db
    .insert(employeeLedger)
    .values({
      workspaceId,
      employeeId: input.employeeId,
      date: input.date,
      kind: input.kind,
      amount: input.amount,
      operatingCompanyId,
      payingOperatingCompanyId: input.payingOperatingCompanyId ?? null,
      dealRecordId: input.dealRecordId ?? null,
      paymentMethod: input.paymentMethod ?? null,
      description: input.description ?? null,
      notes: input.notes ?? null,
      isTaxDeductible: input.isTaxDeductible ?? true,
      dueDate: input.dueDate ?? null,
      receiptFile: input.receiptFile ?? null,
    })
    .returning();
  return row;
}

/** Text für 409, wenn eine Zeile der Lohnabrechnung frei geändert oder gelöscht werden soll. */
export const LEDGER_GESPERRT_TEXT =
  "Diese Buchung gehört zur Lohnabrechnung. Ändere sie über Korrektur oder Storno im Auftrag.";

/** Text für 409, wenn nach dem Start eine alte Lohn- oder Auszahlungszeile geändert oder gelöscht werden soll. */
export const ALTE_LOHNZEILE_TEXT =
  "Alte Lohn- und Auszahlungsbuchungen lassen sich nicht mehr ändern oder löschen. Bitte Claude Bescheid sagen, wenn eine falsch ist.";

/** Text für 409, wenn eine Altzeile einer Person mit Übertrag geändert oder gelöscht werden soll. */
export const LEDGER_IM_ALTSALDO_TEXT = "Diese Buchung steckt schon im Altsaldo. Bitte Claude Bescheid sagen, wenn sie falsch ist.";

/**
 * Zeilen aus der Lohnabrechnung (`quelle` gesetzt) und Zeilen mit Zuordnungen
 * dürfen nicht frei geändert oder gelöscht werden: sonst stimmen Zuordnungen,
 * Gegenzeilen und die eine aktive Lohnzeile je Person und Auftrag nicht mehr.
 * Altzeilen einer Person mit Übertrag ebenso nicht (`LEDGER_IM_ALTSALDO_TEXT`):
 * sonst stimmt die Forderung „Altsaldo“ nicht mehr.
 */
export class LedgerGesperrt extends Error {
  constructor(text: string = LEDGER_GESPERRT_TEXT) {
    super(text);
    this.name = "LedgerGesperrt";
  }
}

/**
 * Sperrt die Zeile dieses Workspace für Ändern oder Löschen. null, wenn es sie
 * nicht gibt; `LedgerGesperrt`, wenn sie zur Lohnabrechnung gehört oder die
 * Person schon einen Übertrag (Altsaldo) hat. Nach dem Start (`featureStart`)
 * zusätzlich: Lohn- und Auszahlungszeilen (earning, payment) weder ändern noch
 * löschen, und keine Änderung macht eine Zeile zu Lohn oder Auszahlung. Die
 * Zeilensperre hält neue Zuordnungen auf diese Zeile bis zum Ende der
 * Transaktion auf (der Fremdschlüssel braucht eine Sperre auf dieselbe Zeile).
 */
async function ledgerZeileFreiAendern(
  tx: DbExecutor,
  id: string,
  workspaceId: string,
  aktion: { art: "aendern"; neueKind?: EmployeeLedgerKind } | { art: "loeschen" }
): Promise<boolean> {
  const [row] = await tx
    .select({ quelle: employeeLedger.quelle, employeeId: employeeLedger.employeeId, kind: employeeLedger.kind })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, id), eq(employeeLedger.workspaceId, workspaceId)))
    .limit(1)
    .for("update");
  if (!row) return false;
  if (row.quelle !== null) throw new LedgerGesperrt();
  // Altzeile einer Person, deren Altsaldo schon übertragen ist: steckt im Übertrag.
  const [uebertrag] = await tx
    .select({ id: employeeLedger.id })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.workspaceId, workspaceId),
        eq(employeeLedger.employeeId, row.employeeId),
        eq(employeeLedger.quelle, "uebertrag")
      )
    )
    .limit(1);
  if (uebertrag) throw new LedgerGesperrt(LEDGER_IM_ALTSALDO_TEXT);
  // Nach dem Start: alte Lohn- und Auszahlungszeilen stecken im Altsaldo oder zählen als
  // Altbuchung am Auftrag. Weder ändern noch löschen, und keine Zeile wird zu Lohn oder Auszahlung.
  if (await featureStart(workspaceId, tx)) {
    const lohnOderAuszahlung = (k: EmployeeLedgerKind | undefined) => k === "earning" || k === "payment";
    // Bestehende alte Lohn- oder Auszahlungszeile: weder ändern noch löschen.
    if (lohnOderAuszahlung(row.kind)) throw new LedgerGesperrt(ALTE_LOHNZEILE_TEXT);
    // Andere Zeile zu Lohn oder Auszahlung machen: wie neu anlegen, also gesperrt.
    if (aktion.art === "aendern" && lohnOderAuszahlung(aktion.neueKind)) throw new LedgerGesperrt(ALTE_LOHNERFASSUNG_TEXT);
  }
  const [zuordnung] = await tx
    .select({ id: ledgerZuordnungen.id })
    .from(ledgerZuordnungen)
    .where(
      and(
        eq(ledgerZuordnungen.workspaceId, workspaceId),
        or(eq(ledgerZuordnungen.auszahlungId, id), eq(ledgerZuordnungen.forderungId, id))
      )
    )
    .limit(1);
  if (zuordnung) throw new LedgerGesperrt();
  return true;
}

/** Freies Ändern einer Altzeile; Zeilen der Lohnabrechnung → `LedgerGesperrt`. */
export async function updateEmployeeLedgerEntry(
  id: string,
  workspaceId: string,
  input: Partial<{
    date: string;
    kind: EmployeeLedgerKind;
    amount: string;
    operatingCompanyId: string | null;
    payingOperatingCompanyId: string | null;
    dealRecordId: string | null;
    paymentMethod: PaymentMethod | null;
    description: string | null;
    notes: string | null;
    isTaxDeductible: boolean;
    dueDate: string | null;
    receiptFile: string | null;
  }>
) {
  return db.transaction(async (tx) => {
    if (!(await ledgerZeileFreiAendern(tx, id, workspaceId, { art: "aendern", neueKind: input.kind }))) return null;
    const [row] = await tx
      .update(employeeLedger)
      .set({ ...input, updatedAt: new Date() })
      .where(
        and(eq(employeeLedger.id, id), eq(employeeLedger.workspaceId, workspaceId))
      )
      .returning();
    return row ?? null;
  });
}

/** Löschen einer Altzeile; Zeilen der Lohnabrechnung → `LedgerGesperrt`. */
export async function deleteEmployeeLedgerEntry(id: string, workspaceId: string) {
  return db.transaction(async (tx) => {
    if (!(await ledgerZeileFreiAendern(tx, id, workspaceId, { art: "loeschen" }))) return null;
    const [row] = await tx
      .delete(employeeLedger)
      .where(
        and(eq(employeeLedger.id, id), eq(employeeLedger.workspaceId, workspaceId))
      )
      .returning({ id: employeeLedger.id });
    return row ?? null;
  });
}

export async function getEmployeeLedgerEntry(id: string, workspaceId: string) {
  const [row] = await db
    .select()
    .from(employeeLedger)
    .where(
      and(eq(employeeLedger.id, id), eq(employeeLedger.workspaceId, workspaceId))
    )
    .limit(1);
  return row ?? null;
}

// ─── Private Transactions ─────────────────────────────────────────────────────

export async function listPrivateTransactions(workspaceId: string) {
  return db
    .select()
    .from(privateTransactions)
    .where(eq(privateTransactions.workspaceId, workspaceId))
    .orderBy(desc(privateTransactions.date));
}

export async function createPrivateTransaction(
  workspaceId: string,
  input: {
    date: string;
    amount: string;
    method: PaymentMethod;
    fromPartner: string;
    toPartner?: string | null;
    operatingCompanyId: string;
    direction: "einlage" | "entnahme";
    notes?: string | null;
  }
) {
  const [row] = await db
    .insert(privateTransactions)
    .values({ workspaceId, ...input })
    .returning();
  return row;
}

export async function updatePrivateTransaction(
  id: string,
  workspaceId: string,
  input: Partial<{
    date: string;
    amount: string;
    method: PaymentMethod;
    fromPartner: string;
    toPartner: string | null;
    operatingCompanyId: string;
    direction: "einlage" | "entnahme";
    notes: string | null;
  }>
) {
  const [row] = await db
    .update(privateTransactions)
    .set({ ...input, updatedAt: new Date() })
    .where(
      and(
        eq(privateTransactions.id, id),
        eq(privateTransactions.workspaceId, workspaceId)
      )
    )
    .returning();
  return row ?? null;
}

export async function deletePrivateTransaction(
  id: string,
  workspaceId: string
) {
  const [row] = await db
    .delete(privateTransactions)
    .where(
      and(
        eq(privateTransactions.id, id),
        eq(privateTransactions.workspaceId, workspaceId)
      )
    )
    .returning({ id: privateTransactions.id });
  return row ?? null;
}

// ─── Profit Summary ───────────────────────────────────────────────────────────

/**
 * Calculates real profitability for a deal from actual financial records.
 * profit = total payments received - total expenses - total employee costs
 */
export async function getProfitSummary(dealRecordId: string) {
  // Operating revenue only — Kaution / durchlaufende Posten
  // (taxTreatment = nicht_steuerbar) must not inflate profit.
  const [paymentsTotal] = await db
    .select({ total: sum(payments.amount) })
    .from(payments)
    .where(
      and(
        eq(payments.dealRecordId, dealRecordId),
        ne(payments.taxTreatment, "nicht_steuerbar")
      )
    );

  // Direkte Ausgaben plus Anteile geteilter Ausgaben (services/auftragskosten.ts).
  const ausgaben = await ausgabenEinesAuftrags(dealRecordId);

  const [employeeCostsTotal] = await db
    .select({ total: sum(employeeLedger.amount) })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.dealRecordId, dealRecordId),
        // Gemeinsame Regel mit der Statistik (services/auftragskosten.ts): Auslagen
        // mit verknüpfter Ausgabe zählen nur über die Ausgabe.
        personalkostenFilter()
      )
    );

  const employeeCostsByPerson = await db
    .select({
      employeeName: employees.name,
      total: sum(employeeLedger.amount),
    })
    .from(employeeLedger)
    .innerJoin(employees, eq(employees.id, employeeLedger.employeeId))
    .where(
      and(
        eq(employeeLedger.dealRecordId, dealRecordId),
        personalkostenFilter()
      )
    )
    .groupBy(employees.name);

  const revenue = Number(paymentsTotal.total ?? 0);
  const totalExpenses = ausgaben.gesamtCents / 100;
  const totalEmployeeCosts = Number(employeeCostsTotal.total ?? 0);
  const totalCosts = totalExpenses + totalEmployeeCosts;
  const profit = revenue - totalCosts;

  return {
    revenue,
    costs: {
      expenses: {
        total: totalExpenses,
        byCategory: Object.fromEntries(
          [...ausgaben.jeKategorie].map(([kategorie, cents]) => [kategorie, cents / 100])
        ),
      },
      employees: {
        total: totalEmployeeCosts,
        byPerson: employeeCostsByPerson.map((r) => ({
          name: r.employeeName,
          total: Number(r.total ?? 0),
        })),
      },
      total: totalCosts,
    },
    profit,
    margin: revenue > 0 ? Math.round((profit / revenue) * 100) : null,
  };
}

// ─── Workspace Financial Overview ─────────────────────────────────────────────

export interface CompanyBreakdownRow {
  companyId: string | null;
  companyName: string;
  income: number;
  deductibleExpenses: number;
  nonDeductibleExpenses: number;
  employeeCosts: number;
  crossSubsidyIn: number;
  crossSubsidyOut: number;
  privateEinlagen: number;
  privateEntnahmen: number;
  /** Betriebsergebnis: income - expenses - employeeCosts. No private movements, no cross-subsidy credit. */
  netResult: number;
  /** Kassenstand des Firmentopfs: netResult + privateEinlagen - privateEntnahmen. */
  kassenstand: number;
}

/**
 * Workspace-level financial overview, optionally filtered by month ("YYYY-MM").
 *
 * Per-company attribution rules:
 *   - Base company per row: the `operating_company_id` snapshot written at
 *     booking time, falling back to the deal's live operating_company for
 *     legacy rows, else "Nicht zugewiesen".
 *   - Income: attributed to the base company.
 *   - Expense / employee-tx: attributed to `paying_operating_company_id` if
 *     set, otherwise to the base company. If the payer differs from the base
 *     company the row counts as a cross-subsidy (Quersubvention); crossIn/Out
 *     are pure transparency fields and never enter netResult.
 *   - Private transactions: equity movements. They never enter netResult /
 *     netProfit; they only move the kassenstand.
 */
export async function getFinancialOverview(
  workspaceId: string,
  month: string | null = null
) {
  const range = parseMonth(month);

  const paymentDateCond = range
    ? and(gte(payments.date, range.start), lt(payments.date, range.end))
    : undefined;
  const expenseDateCond = range
    ? and(gte(expenses.date, range.start), lt(expenses.date, range.end))
    : undefined;
  const empTxDateCond = range
    ? and(gte(employeeLedger.date, range.start), lt(employeeLedger.date, range.end))
    : undefined;
  const privateDateCond = range
    ? and(gte(privateTransactions.date, range.start), lt(privateTransactions.date, range.end))
    : undefined;

  // ── Raw rows ──────────────────────────────────────────────────────────────
  // Income aggregates exclude nicht_steuerbar (Kaution, durchlaufende Posten).
  const paymentRows = await db
    .select({
      dealRecordId: payments.dealRecordId,
      operatingCompanyId: payments.operatingCompanyId,
      amount: payments.amount,
      taxTreatment: payments.taxTreatment,
    })
    .from(payments)
    .where(and(eq(payments.workspaceId, workspaceId), paymentDateCond));

  const expenseRows = await db
    .select({
      dealRecordId: expenses.dealRecordId,
      operatingCompanyId: expenses.operatingCompanyId,
      amount: expenses.amount,
      category: expenses.category,
      taxTreatment: expenses.taxTreatment,
      deductiblePercent: expenses.deductiblePercent,
      payingOperatingCompanyId: expenses.payingOperatingCompanyId,
    })
    .from(expenses)
    .where(and(eq(expenses.workspaceId, workspaceId), expenseDateCond));

  // Personalkosten nach `personalkostenFilter` (services/auftragskosten.ts):
  // Lohn und Erstattungen ohne verknüpfte Ausgabe, ohne Sachbezug (P1b) und
  // ohne die Altsaldo-Kette (P3). `payment` begleicht nur und zählt nicht.
  const empTxRows = await db
    .select({
      dealRecordId: employeeLedger.dealRecordId,
      operatingCompanyId: employeeLedger.operatingCompanyId,
      amount: employeeLedger.amount,
      employeeName: employees.name,
      payingOperatingCompanyId: employeeLedger.payingOperatingCompanyId,
    })
    .from(employeeLedger)
    .innerJoin(employees, eq(employees.id, employeeLedger.employeeId))
    .where(
      and(
        eq(employeeLedger.workspaceId, workspaceId),
        // Eine Regel mit Marge und Statistik (`personalkostenFilter`): ohne Sachbezug, ohne die
        // Altsaldo-Kette, Auslage mit Ausgabe nur über die Ausgabe (Abschlussreview W1).
        personalkostenFilter(),
        empTxDateCond
      )
    );

  const privateRows = await db
    .select()
    .from(privateTransactions)
    .where(
      and(eq(privateTransactions.workspaceId, workspaceId), privateDateCond)
    );

  // ── Deal → operating_company lookup ───────────────────────────────────────
  const dealIds = [
    ...new Set(
      [
        ...paymentRows.map((r) => r.dealRecordId),
        ...expenseRows.map((r) => r.dealRecordId),
        ...empTxRows.map((r) => r.dealRecordId),
      ].filter((id): id is string => !!id)
    ),
  ];

  const dealCompanyLookup = new Map<string, string | null>(); // dealId → op_company_id
  const companyNames = new Map<string, string>(); // op_company_id → name

  if (dealIds.length) {
    const [ocAttr] = await db
      .select({ id: attributes.id })
      .from(attributes)
      .innerJoin(objects, eq(objects.id, attributes.objectId))
      .where(
        and(
          eq(objects.workspaceId, workspaceId),
          eq(objects.slug, "deals"),
          eq(attributes.slug, "operating_company")
        )
      )
      .limit(1);

    if (ocAttr) {
      const dealOcRows = await db
        .select({
          dealId: recordValues.recordId,
          ocRecordId: recordValues.referencedRecordId,
        })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.attributeId, ocAttr.id),
            sql`${recordValues.recordId} = ANY(ARRAY[${sql.join(dealIds.map((id) => sql`${id}`), sql`, `)}]::text[])`,
            sql`${recordValues.referencedRecordId} IS NOT NULL`
          )
        );
      for (const r of dealOcRows) dealCompanyLookup.set(r.dealId, r.ocRecordId);
    }
  }

  // Collect every op_company we actually see (deals + snapshots + payingOp overrides + private)
  const touchedCompanyIds = new Set<string>();
  for (const id of dealCompanyLookup.values()) if (id) touchedCompanyIds.add(id);
  for (const r of paymentRows) if (r.operatingCompanyId) touchedCompanyIds.add(r.operatingCompanyId);
  for (const r of expenseRows) {
    if (r.payingOperatingCompanyId) touchedCompanyIds.add(r.payingOperatingCompanyId);
    if (r.operatingCompanyId) touchedCompanyIds.add(r.operatingCompanyId);
  }
  for (const r of empTxRows) {
    if (r.payingOperatingCompanyId) touchedCompanyIds.add(r.payingOperatingCompanyId);
    if (r.operatingCompanyId) touchedCompanyIds.add(r.operatingCompanyId);
  }
  for (const r of privateRows) touchedCompanyIds.add(r.operatingCompanyId);

  if (touchedCompanyIds.size) {
    const [nameAttr] = await db
      .select({ id: attributes.id })
      .from(attributes)
      .innerJoin(objects, eq(objects.id, attributes.objectId))
      .where(
        and(
          eq(objects.workspaceId, workspaceId),
          eq(objects.slug, "operating_companies"),
          eq(attributes.slug, "name")
        )
      )
      .limit(1);

    if (nameAttr) {
      const ids = [...touchedCompanyIds];
      const nameRows = await db
        .select({ recordId: recordValues.recordId, name: recordValues.textValue })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.attributeId, nameAttr.id),
            sql`${recordValues.recordId} = ANY(ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[])`
          )
        );
      for (const r of nameRows) companyNames.set(r.recordId, r.name ?? "Unbekannt");
    }
  }

  // ── Aggregate per company ─────────────────────────────────────────────────
  const UNASSIGNED = "__unassigned__";
  const blankRow = (): Omit<CompanyBreakdownRow, "companyId" | "companyName" | "netResult" | "kassenstand"> => ({
    income: 0,
    deductibleExpenses: 0,
    nonDeductibleExpenses: 0,
    employeeCosts: 0,
    crossSubsidyIn: 0,
    crossSubsidyOut: 0,
    privateEinlagen: 0,
    privateEntnahmen: 0,
  });

  const byCompany = new Map<string, ReturnType<typeof blankRow>>();
  const bump = (companyId: string | null): ReturnType<typeof blankRow> => {
    const key = companyId ?? UNASSIGNED;
    let row = byCompany.get(key);
    if (!row) {
      row = blankRow();
      byCompany.set(key, row);
    }
    return row;
  };

  // Base company per row: snapshot first, then the deal's live owner.
  const baseCompany = (row: {
    operatingCompanyId: string | null;
    dealRecordId: string | null;
  }): string | null =>
    row.operatingCompanyId ??
    (row.dealRecordId ? dealCompanyLookup.get(row.dealRecordId) ?? null : null);

  // Income → base company (operating revenue only)
  for (const p of paymentRows) {
    if (p.taxTreatment === "nicht_steuerbar") continue;
    bump(baseCompany(p)).income += Number(p.amount);
  }

  // Expenses → effective payer; cross-subsidy bookkeeping
  for (const e of expenseRows) {
    const baseOp = baseCompany(e);
    const effectivePayer = e.payingOperatingCompanyId ?? baseOp;
    const amt = Number(e.amount);
    const isCross =
      e.payingOperatingCompanyId !== null &&
      baseOp !== null &&
      e.payingOperatingCompanyId !== baseOp;

    const r = bump(effectivePayer);
    // taxTreatment split: "teilweise" rows contribute their deductible share
    // and push the remainder into nonDeductibleExpenses.
    const split = splitExpenseAmount(amt, e.taxTreatment, e.deductiblePercent);
    r.deductibleExpenses += split.deductible;
    r.nonDeductibleExpenses += split.nonDeductible;
    if (isCross) r.crossSubsidyOut += amt;

    // The beneficiary company got its expense paid by someone else.
    if (isCross && baseOp) {
      bump(baseOp).crossSubsidyIn += amt;
    }
  }

  // Employee costs → same rules (snapshot first, then deal owner).
  for (const t of empTxRows) {
    const baseOp = baseCompany(t);
    const effectivePayer = t.payingOperatingCompanyId ?? baseOp;
    const amt = Number(t.amount);
    const isCross =
      t.payingOperatingCompanyId !== null &&
      baseOp !== null &&
      t.payingOperatingCompanyId !== baseOp;

    const r = bump(effectivePayer);
    r.employeeCosts += amt;
    if (isCross) r.crossSubsidyOut += amt;
    if (isCross && baseOp) bump(baseOp).crossSubsidyIn += amt;
  }

  // Private movements → direct hits to a company's pot
  for (const pt of privateRows) {
    const amt = Number(pt.amount);
    const r = bump(pt.operatingCompanyId);
    if (pt.direction === "einlage") r.privateEinlagen += amt;
    else r.privateEntnahmen += amt;
  }

  const companyBreakdown: CompanyBreakdownRow[] = [...byCompany.entries()].map(
    ([key, r]) => {
      const companyId = key === UNASSIGNED ? null : key;
      const companyName =
        companyId === null
          ? "Nicht zugewiesen"
          : companyNames.get(companyId) ?? "Unbekannt";
      // Betriebsergebnis (operating result):
      //   income - deductible - nonDeductible - employeeCosts
      //
      // crossSubsidyIn/Out are pure transparency fields: expenses attributed
      // via effectivePayer already contain the crossOut amount in
      // deductible/nonDeductible, and crediting crossIn here would
      // double-count the subsidy in the 50/50 settlement.
      // Private Einlagen/Entnahmen are equity movements and only affect the
      // kassenstand, never the operating result.
      const netResult =
        r.income -
        r.deductibleExpenses -
        r.nonDeductibleExpenses -
        r.employeeCosts;
      const kassenstand = netResult + r.privateEinlagen - r.privateEntnahmen;
      return {
        companyId,
        companyName,
        ...r,
        netResult,
        kassenstand,
      };
    }
  ).sort((a, b) => b.income - a.income);

  // ── Per-deal breakdown (unchanged shape; used by DealsTable) ──────────────
  const dealMap = new Map<string, { income: number; expenses: number; empCosts: number }>();
  for (const p of paymentRows) {
    if (!p.dealRecordId) continue; // deal-less bookings are not part of a deal row
    if (p.taxTreatment === "nicht_steuerbar") continue;
    const d = dealMap.get(p.dealRecordId) ?? { income: 0, expenses: 0, empCosts: 0 };
    d.income += Number(p.amount);
    dealMap.set(p.dealRecordId, d);
  }
  for (const e of expenseRows) {
    if (!e.dealRecordId) continue; // deal-less bookings are not part of a deal row
    const d = dealMap.get(e.dealRecordId) ?? { income: 0, expenses: 0, empCosts: 0 };
    d.expenses += Number(e.amount);
    dealMap.set(e.dealRecordId, d);
  }
  for (const t of empTxRows) {
    if (!t.dealRecordId) continue; // standalone earnings are not part of a deal row
    const d = dealMap.get(t.dealRecordId) ?? { income: 0, expenses: 0, empCosts: 0 };
    d.empCosts += Number(t.amount);
    dealMap.set(t.dealRecordId, d);
  }

  let dealNumberLookup = new Map<string, string>();
  let dealNameLookup = new Map<string, string>();
  if (dealIds.length) {
    const dealNumberRows = await db
      .select({ dealRecordId: dealNumbers.dealRecordId, dealNumber: dealNumbers.dealNumber })
      .from(dealNumbers)
      .where(sql`${dealNumbers.dealRecordId} = ANY(ARRAY[${sql.join(dealIds.map((id) => sql`${id}`), sql`, `)}]::text[])`);
    dealNumberLookup = new Map(dealNumberRows.map((r) => [r.dealRecordId, r.dealNumber]));

    const rows = await db.execute(
      sql`SELECT rv.record_id, rv.text_value FROM record_values rv INNER JOIN attributes a ON a.id = rv.attribute_id WHERE a.slug = 'name' AND rv.record_id = ANY(ARRAY[${sql.join(dealIds.map((id) => sql`${id}`), sql`, `)}]::text[])`
    );
    dealNameLookup = new Map(
      (rows as unknown as Array<{ record_id: string; text_value: string }>).map((r) => [r.record_id, r.text_value])
    );
  }

  const deals = [...dealMap.entries()]
    .map(([id, d]) => ({
      dealRecordId: id,
      dealNumber: dealNumberLookup.get(id) ?? "—",
      name: dealNameLookup.get(id) ?? "Unbekannt",
      income: d.income,
      costs: d.expenses + d.empCosts,
      profit: d.income - d.expenses - d.empCosts,
    }))
    .sort((a, b) => b.income - a.income);

  // ── Expenses by category + employee balances (legacy top-level shape) ─────
  const expensesByCategory: Record<string, number> = {};
  for (const e of expenseRows) {
    expensesByCategory[e.category] =
      (expensesByCategory[e.category] ?? 0) + Number(e.amount);
  }

  const employeeTotals = new Map<string, number>();
  for (const t of empTxRows) {
    employeeTotals.set(
      t.employeeName,
      (employeeTotals.get(t.employeeName) ?? 0) + Number(t.amount)
    );
  }
  const employeeBalances = [...employeeTotals.entries()].map(([name, total]) => ({
    name,
    total,
  }));

  // ── Workspace-level summary ───────────────────────────────────────────────
  const totalIncome = paymentRows.reduce(
    (s, p) =>
      p.taxTreatment === "nicht_steuerbar" ? s : s + Number(p.amount),
    0
  );
  let totalDeductibleExpenses = 0;
  let totalNonDeductibleExpenses = 0;
  for (const e of expenseRows) {
    const split = splitExpenseAmount(
      Number(e.amount),
      e.taxTreatment,
      e.deductiblePercent
    );
    totalDeductibleExpenses += split.deductible;
    totalNonDeductibleExpenses += split.nonDeductible;
  }
  const totalExpenses = totalDeductibleExpenses + totalNonDeductibleExpenses;
  const totalEmployeeCosts = empTxRows.reduce((s, t) => s + Number(t.amount), 0);
  const totalPrivateEinlagen = privateRows
    .filter((p) => p.direction === "einlage")
    .reduce((s, p) => s + Number(p.amount), 0);
  const totalPrivateEntnahmen = privateRows
    .filter((p) => p.direction === "entnahme")
    .reduce((s, p) => s + Number(p.amount), 0);

  // Betriebsergebnis: private Einlagen/Entnahmen are equity movements and
  // stay out of profit and margin. They only move the kassenstand.
  const netProfit = totalIncome - totalExpenses - totalEmployeeCosts;
  const totalKassenstand =
    netProfit + totalPrivateEinlagen - totalPrivateEntnahmen;

  return {
    summary: {
      totalIncome,
      totalExpenses,
      totalDeductibleExpenses,
      totalNonDeductibleExpenses,
      totalEmployeeCosts,
      totalPrivateEinlagen,
      totalPrivateEntnahmen,
      totalCosts: totalExpenses + totalEmployeeCosts,
      netProfit,
      totalKassenstand,
      margin: totalIncome > 0 ? Math.round((netProfit / totalIncome) * 100) : null,
    },
    expensesByCategory,
    employeeBalances,
    deals,
    companyBreakdown,
    privateTransactions: privateRows.map((p) => ({
      id: p.id,
      date: p.date,
      amount: Number(p.amount),
      method: p.method,
      fromPartner: p.fromPartner,
      toPartner: p.toPartner,
      operatingCompanyId: p.operatingCompanyId,
      operatingCompanyName:
        companyNames.get(p.operatingCompanyId) ?? "Unbekannt",
      direction: p.direction,
      notes: p.notes,
    })),
  };
}

// ─── Per-Company Drill-Down ───────────────────────────────────────────────────

export interface CompanyDetails {
  companyId: string | null;
  companyName: string;
  totals: {
    income: number;
    deductibleExpenses: number;
    nonDeductibleExpenses: number;
    employeeCosts: number;
    crossSubsidyIn: number;
    crossSubsidyOut: number;
    privateEinlagen: number;
    privateEntnahmen: number;
    /** Betriebsergebnis: income - expenses - employeeCosts. No private movements, no cross-subsidy credit. */
    netResult: number;
    /** Kassenstand des Firmentopfs: netResult + privateEinlagen - privateEntnahmen. */
    kassenstand: number;
  };
  /**
   * Income grouped by deal (one slice per deal in the income pie chart).
   * Deal-less bookings are grouped into one bucket with dealRecordId "" and
   * dealName "Ohne Auftrag".
   */
  incomeByDeal: Array<{
    dealRecordId: string;
    dealNumber: string;
    dealName: string;
    total: number;
    payments: Array<{
      id: string;
      date: string;
      amount: number;
      payer: string | null;
      paymentMethod: string | null;
      reference: string | null;
      notes: string | null;
      taxTreatment: string;
      receiptNumber: string | null;
    }>;
  }>;
  /** Expense aggregates per category (deductible + non-deductible split). */
  expensesByCategory: Array<{
    category: string;
    total: number;
    deductibleTotal: number;
    nonDeductibleTotal: number;
    count: number;
  }>;
  /** Individual expense entries attributed to this company. */
  expenseEntries: Array<{
    id: string;
    date: string;
    amount: number;
    category: string;
    description: string | null;
    recipient: string | null;
    paymentMethod: string | null;
    /** Legacy flag, kept in sync with taxTreatment (false only when "nicht"). */
    isTaxDeductible: boolean;
    taxTreatment: string;
    deductiblePercent: number | null;
    receiptNumber: string | null;
    hasReceipt: boolean;
    isCrossSubsidy: boolean;
    dealRecordId: string;
    dealNumber: string;
    dealName: string;
  }>;
  /** Employee cost aggregates per person. */
  employeeCostsByPerson: Array<{
    employeeName: string;
    total: number;
    deductibleTotal: number;
    nonDeductibleTotal: number;
    count: number;
  }>;
  /** Individual employee transaction entries attributed to this company. */
  employeeEntries: Array<{
    id: string;
    date: string;
    amount: number;
    type: "earning" | "reimbursement" | "payment" | "in_kind";
    employeeName: string;
    description: string | null;
    paymentMethod: string | null;
    isTaxDeductible: boolean;
    isCrossSubsidy: boolean;
    dealRecordId: string;
    dealNumber: string;
    dealName: string;
  }>;
  /** Private movements that hit this company's pot. */
  privateEntries: Array<{
    id: string;
    date: string;
    amount: number;
    method: "cash" | "bank_transfer" | "other";
    fromPartner: string;
    toPartner: string | null;
    direction: "einlage" | "entnahme";
    notes: string | null;
  }>;
  /** Expenses paid by another company for this company's deals (Quersubventionen +in). */
  crossSubsidyInEntries: Array<{
    id: string;
    kind: "expense" | "employee";
    date: string;
    amount: number;
    label: string;
    paidByCompanyId: string;
    paidByCompanyName: string;
    dealRecordId: string;
    dealNumber: string;
    dealName: string;
  }>;
}

/**
 * Per-company drill-down for the financial overview. Filters all workspace
 * transactions to those attributed to `companyId` (null = "Nicht zugewiesen")
 * using the same effective-payer rules as `getFinancialOverview`.
 */
export async function getCompanyDetails(
  workspaceId: string,
  companyId: string | null,
  month: string | null = null
): Promise<CompanyDetails> {
  const range = parseMonth(month);

  const paymentDateCond = range
    ? and(gte(payments.date, range.start), lt(payments.date, range.end))
    : undefined;
  const expenseDateCond = range
    ? and(gte(expenses.date, range.start), lt(expenses.date, range.end))
    : undefined;
  const empTxDateCond = range
    ? and(
        gte(employeeLedger.date, range.start),
        lt(employeeLedger.date, range.end)
      )
    : undefined;
  const privateDateCond = range
    ? and(
        gte(privateTransactions.date, range.start),
        lt(privateTransactions.date, range.end)
      )
    : undefined;

  // ── Raw rows ──────────────────────────────────────────────────────────────
  const paymentRows = await db
    .select()
    .from(payments)
    .where(and(eq(payments.workspaceId, workspaceId), paymentDateCond));

  // Explicit select keeps the receiptFile base64 out of the query result.
  const expenseRows = await db
    .select({
      id: expenses.id,
      dealRecordId: expenses.dealRecordId,
      operatingCompanyId: expenses.operatingCompanyId,
      date: expenses.date,
      amount: expenses.amount,
      category: expenses.category,
      description: expenses.description,
      recipient: expenses.recipient,
      paymentMethod: expenses.paymentMethod,
      isTaxDeductible: expenses.isTaxDeductible,
      taxTreatment: expenses.taxTreatment,
      deductiblePercent: expenses.deductiblePercent,
      receiptNumber: expenses.receiptNumber,
      payingOperatingCompanyId: expenses.payingOperatingCompanyId,
      hasReceipt: sql<boolean>`(${expenses.receiptFile} IS NOT NULL OR ${expenses.receiptJobMediaId} IS NOT NULL)`,
    })
    .from(expenses)
    .where(and(eq(expenses.workspaceId, workspaceId), expenseDateCond));

  // Personalkosten nach `personalkostenFilter`, wie in getFinancialOverview.
  const empTxRows = await db
    .select({
      id: employeeLedger.id,
      dealRecordId: employeeLedger.dealRecordId,
      operatingCompanyId: employeeLedger.operatingCompanyId,
      employeeName: employees.name,
      date: employeeLedger.date,
      kind: employeeLedger.kind,
      amount: employeeLedger.amount,
      description: employeeLedger.description,
      paymentMethod: employeeLedger.paymentMethod,
      isTaxDeductible: employeeLedger.isTaxDeductible,
      payingOperatingCompanyId: employeeLedger.payingOperatingCompanyId,
    })
    .from(employeeLedger)
    .innerJoin(employees, eq(employees.id, employeeLedger.employeeId))
    .where(
      and(
        eq(employeeLedger.workspaceId, workspaceId),
        // Eine Regel mit Marge und Statistik (`personalkostenFilter`): ohne Sachbezug, ohne die
        // Altsaldo-Kette, Auslage mit Ausgabe nur über die Ausgabe (Abschlussreview W1).
        personalkostenFilter(),
        empTxDateCond
      )
    );

  const privateRows = await db
    .select()
    .from(privateTransactions)
    .where(
      and(eq(privateTransactions.workspaceId, workspaceId), privateDateCond)
    );

  // ── Deal → operating_company + deal name + deal number lookups ───────────
  const dealIds = [
    ...new Set(
      [
        ...paymentRows.map((r) => r.dealRecordId),
        ...expenseRows.map((r) => r.dealRecordId),
        ...empTxRows.map((r) => r.dealRecordId),
      ].filter((id): id is string => !!id)
    ),
  ];

  const dealCompanyLookup = new Map<string, string | null>();
  const dealNumberLookup = new Map<string, string>();
  const dealNameLookup = new Map<string, string>();
  const companyNames = new Map<string, string>();

  if (dealIds.length) {
    // operating_company attribute on deals
    const [ocAttr] = await db
      .select({ id: attributes.id })
      .from(attributes)
      .innerJoin(objects, eq(objects.id, attributes.objectId))
      .where(
        and(
          eq(objects.workspaceId, workspaceId),
          eq(objects.slug, "deals"),
          eq(attributes.slug, "operating_company")
        )
      )
      .limit(1);

    if (ocAttr) {
      const dealOcRows = await db
        .select({
          dealId: recordValues.recordId,
          ocRecordId: recordValues.referencedRecordId,
        })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.attributeId, ocAttr.id),
            sql`${recordValues.recordId} = ANY(ARRAY[${sql.join(
              dealIds.map((id) => sql`${id}`),
              sql`, `
            )}]::text[])`,
            sql`${recordValues.referencedRecordId} IS NOT NULL`
          )
        );
      for (const r of dealOcRows) dealCompanyLookup.set(r.dealId, r.ocRecordId);
    }

    // deal numbers
    const dealNumberRows = await db
      .select({
        dealRecordId: dealNumbers.dealRecordId,
        dealNumber: dealNumbers.dealNumber,
      })
      .from(dealNumbers)
      .where(
        sql`${dealNumbers.dealRecordId} = ANY(ARRAY[${sql.join(
          dealIds.map((id) => sql`${id}`),
          sql`, `
        )}]::text[])`
      );
    for (const r of dealNumberRows)
      dealNumberLookup.set(r.dealRecordId, r.dealNumber);

    // deal names (via record_values + 'name' attribute)
    const nameRows = await db.execute(
      sql`SELECT rv.record_id, rv.text_value FROM record_values rv INNER JOIN attributes a ON a.id = rv.attribute_id WHERE a.slug = 'name' AND rv.record_id = ANY(ARRAY[${sql.join(
        dealIds.map((id) => sql`${id}`),
        sql`, `
      )}]::text[])`
    );
    for (const r of nameRows as unknown as Array<{
      record_id: string;
      text_value: string;
    }>) {
      dealNameLookup.set(r.record_id, r.text_value);
    }
  }

  // ── Operating-company name lookup (every company we'll display) ──────────
  const touchedCompanyIds = new Set<string>();
  if (companyId) touchedCompanyIds.add(companyId);
  for (const r of paymentRows)
    if (r.operatingCompanyId) touchedCompanyIds.add(r.operatingCompanyId);
  for (const r of expenseRows) {
    if (r.payingOperatingCompanyId)
      touchedCompanyIds.add(r.payingOperatingCompanyId);
    if (r.operatingCompanyId) touchedCompanyIds.add(r.operatingCompanyId);
  }
  for (const r of empTxRows) {
    if (r.payingOperatingCompanyId)
      touchedCompanyIds.add(r.payingOperatingCompanyId);
    if (r.operatingCompanyId) touchedCompanyIds.add(r.operatingCompanyId);
  }
  for (const id of dealCompanyLookup.values()) if (id) touchedCompanyIds.add(id);

  if (touchedCompanyIds.size) {
    const [nameAttr] = await db
      .select({ id: attributes.id })
      .from(attributes)
      .innerJoin(objects, eq(objects.id, attributes.objectId))
      .where(
        and(
          eq(objects.workspaceId, workspaceId),
          eq(objects.slug, "operating_companies"),
          eq(attributes.slug, "name")
        )
      )
      .limit(1);

    if (nameAttr) {
      const ids = [...touchedCompanyIds];
      const nameRows = await db
        .select({
          recordId: recordValues.recordId,
          name: recordValues.textValue,
        })
        .from(recordValues)
        .where(
          and(
            eq(recordValues.attributeId, nameAttr.id),
            sql`${recordValues.recordId} = ANY(ARRAY[${sql.join(
              ids.map((id) => sql`${id}`),
              sql`, `
            )}]::text[])`
          )
        );
      for (const r of nameRows)
        companyNames.set(r.recordId, r.name ?? "Unbekannt");
    }
  }

  // Base company per row: snapshot first, then the deal's live owner.
  const baseCompany = (row: {
    operatingCompanyId: string | null;
    dealRecordId: string | null;
  }): string | null =>
    row.operatingCompanyId ??
    (row.dealRecordId ? dealCompanyLookup.get(row.dealRecordId) ?? null : null);

  // ── Income (payments) → attributed to base company ────────────────────────
  // Deal-less bookings share one bucket keyed "".
  const incomePaymentsByDeal = new Map<
    string,
    { total: number; payments: CompanyDetails["incomeByDeal"][number]["payments"] }
  >();
  for (const p of paymentRows) {
    if (baseCompany(p) !== companyId) continue;
    const key = p.dealRecordId ?? "";
    let bucket = incomePaymentsByDeal.get(key);
    if (!bucket) {
      bucket = { total: 0, payments: [] };
      incomePaymentsByDeal.set(key, bucket);
    }
    // Operating income total excludes Kaution / durchlaufende Posten;
    // rows still appear in the payment list for audit.
    if (p.taxTreatment !== "nicht_steuerbar") {
      bucket.total += Number(p.amount);
    }
    bucket.payments.push({
      id: p.id,
      date: p.date,
      amount: Number(p.amount),
      payer: p.payer,
      paymentMethod: p.paymentMethod,
      reference: p.reference,
      notes: p.notes,
      taxTreatment: p.taxTreatment,
      receiptNumber: p.receiptNumber,
    });
  }

  const incomeByDeal: CompanyDetails["incomeByDeal"] = [
    ...incomePaymentsByDeal.entries(),
  ]
    .map(([dealRecordId, b]) => ({
      dealRecordId,
      dealNumber: dealRecordId ? dealNumberLookup.get(dealRecordId) ?? "—" : "—",
      dealName: dealRecordId
        ? dealNameLookup.get(dealRecordId) ?? "Unbekannt"
        : "Ohne Auftrag",
      total: b.total,
      payments: b.payments.sort((a, b) => a.date.localeCompare(b.date)),
    }))
    .sort((a, b) => b.total - a.total);

  // ── Expenses → effective payer ────────────────────────────────────────────
  const expenseEntries: CompanyDetails["expenseEntries"] = [];
  const crossSubsidyInEntries: CompanyDetails["crossSubsidyInEntries"] = [];
  let totalDeductible = 0;
  let totalNonDeductible = 0;
  let totalCrossOut = 0;
  let totalCrossIn = 0;

  for (const e of expenseRows) {
    const baseOp = baseCompany(e);
    const effectivePayer = e.payingOperatingCompanyId ?? baseOp;
    const isCross =
      e.payingOperatingCompanyId !== null &&
      baseOp !== null &&
      e.payingOperatingCompanyId !== baseOp;
    const amt = Number(e.amount);
    const dealNumber = e.dealRecordId
      ? dealNumberLookup.get(e.dealRecordId) ?? "—"
      : "—";
    const dealName = e.dealRecordId
      ? dealNameLookup.get(e.dealRecordId) ?? "Unbekannt"
      : "Ohne Auftrag";

    if (effectivePayer === companyId) {
      expenseEntries.push({
        id: e.id,
        date: e.date,
        amount: amt,
        category: e.category,
        description: e.description,
        recipient: e.recipient,
        paymentMethod: e.paymentMethod,
        isTaxDeductible: e.isTaxDeductible,
        taxTreatment: e.taxTreatment,
        deductiblePercent: e.deductiblePercent,
        receiptNumber: e.receiptNumber,
        hasReceipt: e.hasReceipt,
        isCrossSubsidy: isCross,
        dealRecordId: e.dealRecordId ?? "",
        dealNumber,
        dealName,
      });
      const split = splitExpenseAmount(amt, e.taxTreatment, e.deductiblePercent);
      totalDeductible += split.deductible;
      totalNonDeductible += split.nonDeductible;
      if (isCross) totalCrossOut += amt;
    }

    // Cross-subsidy IN: this company's booking, but someone else paid.
    if (isCross && baseOp === companyId) {
      totalCrossIn += amt;
      crossSubsidyInEntries.push({
        id: e.id,
        kind: "expense",
        date: e.date,
        amount: amt,
        label:
          e.description ??
          e.recipient ??
          (CATEGORY_LABEL_FALLBACK[e.category] ?? e.category),
        paidByCompanyId: e.payingOperatingCompanyId!,
        paidByCompanyName:
          companyNames.get(e.payingOperatingCompanyId!) ?? "Unbekannt",
        dealRecordId: e.dealRecordId ?? "",
        dealNumber,
        dealName,
      });
    }
  }

  // Aggregate expenses by category (for the pie chart).
  const categoryAgg = new Map<
    string,
    { total: number; deductibleTotal: number; nonDeductibleTotal: number; count: number }
  >();
  for (const e of expenseEntries) {
    let row = categoryAgg.get(e.category);
    if (!row) {
      row = { total: 0, deductibleTotal: 0, nonDeductibleTotal: 0, count: 0 };
      categoryAgg.set(e.category, row);
    }
    row.total += e.amount;
    row.count += 1;
    const split = splitExpenseAmount(
      e.amount,
      e.taxTreatment,
      e.deductiblePercent
    );
    row.deductibleTotal += split.deductible;
    row.nonDeductibleTotal += split.nonDeductible;
  }
  const expensesByCategory: CompanyDetails["expensesByCategory"] = [
    ...categoryAgg.entries(),
  ]
    .map(([category, r]) => ({ category, ...r }))
    .sort((a, b) => b.total - a.total);

  // ── Employee costs → effective payer ──────────────────────────────────────
  const employeeEntries: CompanyDetails["employeeEntries"] = [];
  let totalEmployeeCosts = 0;

  for (const t of empTxRows) {
    const dealId = t.dealRecordId;
    const baseOp = baseCompany(t);
    const effectivePayer = t.payingOperatingCompanyId ?? baseOp;
    const isCross =
      t.payingOperatingCompanyId !== null &&
      baseOp !== null &&
      t.payingOperatingCompanyId !== baseOp;
    const amt = Number(t.amount);
    const dealNumber = dealId ? dealNumberLookup.get(dealId) ?? "—" : "—";
    const dealName = dealId
      ? dealNameLookup.get(dealId) ?? "Unbekannt"
      : "Freie Buchung";

    if (effectivePayer === companyId) {
      employeeEntries.push({
        id: t.id,
        date: t.date,
        amount: amt,
        type: t.kind,
        employeeName: t.employeeName,
        description: t.description,
        paymentMethod: t.paymentMethod,
        isTaxDeductible: t.isTaxDeductible,
        isCrossSubsidy: isCross,
        dealRecordId: dealId ?? "",
        dealNumber,
        dealName,
      });
      totalEmployeeCosts += amt;
      if (isCross) totalCrossOut += amt;
    }

    if (isCross && baseOp === companyId) {
      totalCrossIn += amt;
      crossSubsidyInEntries.push({
        id: t.id,
        kind: "employee",
        date: t.date,
        amount: amt,
        label: `${t.employeeName} (${LEDGER_KIND_LABEL[t.kind] ?? t.kind})`,
        paidByCompanyId: t.payingOperatingCompanyId!,
        paidByCompanyName:
          companyNames.get(t.payingOperatingCompanyId!) ?? "Unbekannt",
        dealRecordId: dealId ?? "",
        dealNumber,
        dealName,
      });
    }
  }

  // Aggregate employee costs by person.
  const employeeAgg = new Map<
    string,
    { total: number; deductibleTotal: number; nonDeductibleTotal: number; count: number }
  >();
  for (const t of employeeEntries) {
    let row = employeeAgg.get(t.employeeName);
    if (!row) {
      row = { total: 0, deductibleTotal: 0, nonDeductibleTotal: 0, count: 0 };
      employeeAgg.set(t.employeeName, row);
    }
    row.total += t.amount;
    row.count += 1;
    if (t.isTaxDeductible) row.deductibleTotal += t.amount;
    else row.nonDeductibleTotal += t.amount;
  }
  const employeeCostsByPerson: CompanyDetails["employeeCostsByPerson"] = [
    ...employeeAgg.entries(),
  ]
    .map(([employeeName, r]) => ({ employeeName, ...r }))
    .sort((a, b) => b.total - a.total);

  // ── Private transactions hit this company's pot directly ──────────────────
  const privateEntries: CompanyDetails["privateEntries"] = [];
  let totalEinlagen = 0;
  let totalEntnahmen = 0;
  for (const p of privateRows) {
    if (p.operatingCompanyId !== companyId) continue;
    const amt = Number(p.amount);
    privateEntries.push({
      id: p.id,
      date: p.date,
      amount: amt,
      method: p.method,
      fromPartner: p.fromPartner,
      toPartner: p.toPartner,
      direction: p.direction,
      notes: p.notes,
    });
    if (p.direction === "einlage") totalEinlagen += amt;
    else totalEntnahmen += amt;
  }

  // ── Compose totals (mirror getFinancialOverview's formulas) ──────────────
  const totalIncome = incomeByDeal.reduce((s, d) => s + d.total, 0);
  // Betriebsergebnis: no cross-subsidy credit, no private movements.
  const netResult =
    totalIncome - totalDeductible - totalNonDeductible - totalEmployeeCosts;
  const kassenstand = netResult + totalEinlagen - totalEntnahmen;

  const companyName =
    companyId === null
      ? "Nicht zugewiesen"
      : companyNames.get(companyId) ?? "Unbekannt";

  return {
    companyId,
    companyName,
    totals: {
      income: totalIncome,
      deductibleExpenses: totalDeductible,
      nonDeductibleExpenses: totalNonDeductible,
      employeeCosts: totalEmployeeCosts,
      crossSubsidyIn: totalCrossIn,
      crossSubsidyOut: totalCrossOut,
      privateEinlagen: totalEinlagen,
      privateEntnahmen: totalEntnahmen,
      netResult,
      kassenstand,
    },
    incomeByDeal,
    expensesByCategory,
    expenseEntries: expenseEntries.sort((a, b) => b.date.localeCompare(a.date)),
    employeeCostsByPerson,
    employeeEntries: employeeEntries.sort((a, b) => b.date.localeCompare(a.date)),
    privateEntries: privateEntries.sort((a, b) => b.date.localeCompare(a.date)),
    crossSubsidyInEntries: crossSubsidyInEntries.sort((a, b) =>
      b.date.localeCompare(a.date)
    ),
  };
}

// Server-side fallback labels (UI re-translates, but the cross-subsidy "label"
// field is plain text — without a deal description we want a readable category).
const LEDGER_KIND_LABEL: Record<string, string> = {
  earning: "Verdienst",
  reimbursement: "Auslage",
  payment: "Auszahlung",
  in_kind: "Sachbezug",
};

const CATEGORY_LABEL_FALLBACK: Record<string, string> = Object.fromEntries(
  EXPENSE_CATEGORIES.map((c) => [c.value, c.label])
);
