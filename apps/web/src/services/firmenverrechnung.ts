/**
 * Verrechnung zwischen den Firmen (P4, Entwurf 4.7): liest die Buchungen und
 * rechnet mit der reinen Logik aus `lib/firmenverrechnung.ts`. Keine eigene
 * Buchung, keine Tabelle: Stand, Posten und Hinweise entstehen bei jedem Lesen
 * neu aus Auszahlungen, Ausgaben (mit Anteilen), Kundenzahlungen und
 * Umbuchungen der Art `firmenausgleich`.
 *
 * Gezählt wird nur mit Geldort und ab dem Starttag der Lohnabrechnung
 * (`featureStart`, als Berliner Datum mit dem Buchungsdatum verglichen).
 * Jede Abfrage ist auf den Workspace beschränkt. Liest nur; mit `ex` in der
 * Transaktion des Aufrufers.
 */
import { and, eq, gte, inArray, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { employeeLedger, employees, expenseAllocations, expenses, geldUmbuchungen, geldorte, payments } from "@/db/schema";
import { euroText } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import {
  postenAus,
  saldenAus,
  saldoSatz,
  type FirmenSaldo,
  type VerrechnungAusgleichRoh,
  type VerrechnungPosten,
} from "@/lib/firmenverrechnung";
import type { UmbuchungArt } from "@/lib/geldorte";
import type { DbExecutor } from "./einsatz-personen";
import { auszahlungBewegtGeld, betragCentAus, dealInfos } from "./geld-bewegungen";
import { featureStart, ladeFirmen } from "./geldorte";

export interface NichtGezaehlteUmbuchung {
  id: string;
  datum: string;
  betragCents: number;
  art: UmbuchungArt;
  von: string;
  nach: string;
  notiz: string | null;
}

export interface FirmenverrechnungAnsicht {
  /** Erster Tag, ab dem gezählt wird (Berliner Datum von `featureStart`); null vor dem Start. */
  startTag: string | null;
  firmen: { id: string; name: string }[];
  von: string | null;
  bis: string | null;
  /** Stand je Firmenpaar: alle Posten ab dem Start bis `bis` (ohne `bis`: bis heute und später). */
  stand: FirmenSaldo[];
  /** Der Stand als Satz je Paar, etwa „Ceylan Operations schuldet Kottke-Umzüge 340,00 €“. */
  saetze: string[];
  /** Saldo nur der Posten im Zeitraum. */
  imZeitraum: FirmenSaldo[];
  /** Posten im Zeitraum, neueste zuerst. */
  posten: VerrechnungPosten[];
  /** Umbuchungen zwischen Geldorten verschiedener Firmen mit anderer Art als „Ausgleich“: zählen nicht, bitte prüfen. */
  nichtGezaehlt: NichtGezaehlteUmbuchung[];
}

const KATEGORIE_TEXT = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k.label]));

const ersetzteZeile = alias(employeeLedger, "fv_ersetzte_zeile");

function zeitraum(spalte: typeof payments.date | typeof expenses.date | typeof employeeLedger.date | typeof geldUmbuchungen.datum, start: string, bis: string | null): SQL[] {
  return [gte(spalte, start), ...(bis ? [lte(spalte, bis)] : [])];
}

/**
 * Firmenverrechnung lesen. `von` und `bis` (JJJJ-MM-TT, beide optional)
 * schränken die Liste ein; der Stand zählt immer ab dem Start bis `bis`.
 */
export async function ladeFirmenverrechnung(
  ws: string,
  f: { von?: string | null; bis?: string | null } = {},
  ex: DbExecutor = db,
): Promise<FirmenverrechnungAnsicht> {
  const von = f.von ?? null;
  const bis = f.bis ?? null;
  const [start, firmen, orte] = await Promise.all([
    featureStart(ws, ex),
    ladeFirmen(ws),
    ex.select({ id: geldorte.id, firmaId: geldorte.operatingCompanyId, name: geldorte.name }).from(geldorte).where(eq(geldorte.workspaceId, ws)),
  ]);
  const startTag = start ? berlinDateString(start) : null;
  const leer: FirmenverrechnungAnsicht = { startTag, firmen, von, bis, stand: [], saetze: [], imZeitraum: [], posten: [], nichtGezaehlt: [] };
  if (!startTag || (bis && bis < startTag)) return leer;

  const [ausRows, ausgRows, zahlRows, umbRows] = await Promise.all([
    ex
      .select({
        id: employeeLedger.id,
        datum: employeeLedger.date,
        betrag: employeeLedger.amount,
        geldortId: employeeLedger.geldortId,
        firmaId: employeeLedger.operatingCompanyId,
        employeeId: employeeLedger.employeeId,
        employeeName: employees.name,
        dealId: employeeLedger.dealRecordId,
        storniertVonId: employeeLedger.storniertVonId,
        quelle: employeeLedger.quelle,
        ersetztId: ersetzteZeile.id,
        ersetztQuelle: ersetzteZeile.quelle,
      })
      .from(employeeLedger)
      .leftJoin(employees, and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws)))
      .leftJoin(ersetzteZeile, and(eq(ersetzteZeile.id, employeeLedger.ersetztId), eq(ersetzteZeile.workspaceId, ws)))
      .where(
        and(
          eq(employeeLedger.workspaceId, ws),
          eq(employeeLedger.kind, "payment"),
          isNotNull(employeeLedger.geldortId),
          ...zeitraum(employeeLedger.date, startTag, bis),
        ),
      ),
    ex
      .select({
        id: expenses.id,
        datum: expenses.date,
        betrag: expenses.amount,
        geldortId: expenses.geldortId,
        firmaId: expenses.operatingCompanyId,
        beschreibung: expenses.description,
        kategorie: expenses.category,
        dealId: expenses.dealRecordId,
        storniert: sql<boolean>`exists (select 1 from expenses s where s.storno_von_expense_id = "expenses"."id" and s.workspace_id = ${ws})`,
      })
      .from(expenses)
      .where(and(eq(expenses.workspaceId, ws), isNotNull(expenses.geldortId), ...zeitraum(expenses.date, startTag, bis))),
    ex
      .select({
        id: payments.id,
        datum: payments.date,
        betrag: payments.amount,
        geldortId: payments.geldortId,
        firmaId: payments.operatingCompanyId,
        zahler: payments.payer,
        dealId: payments.dealRecordId,
        storniert: sql<boolean>`exists (select 1 from payments s where s.storno_von_payment_id = "payments"."id" and s.workspace_id = ${ws})`,
      })
      .from(payments)
      .where(and(eq(payments.workspaceId, ws), isNotNull(payments.geldortId), ...zeitraum(payments.date, startTag, bis))),
    ex
      .select({
        id: geldUmbuchungen.id,
        datum: geldUmbuchungen.datum,
        betragCents: geldUmbuchungen.betragCents,
        vonGeldortId: geldUmbuchungen.vonGeldortId,
        nachGeldortId: geldUmbuchungen.nachGeldortId,
        art: geldUmbuchungen.art,
        notiz: geldUmbuchungen.notiz,
        storniertVonId: geldUmbuchungen.storniertVonId,
        // Storno eines Ausgleichs: Art „storno“, das Original zeigt mit storniert_von_id hierher.
        stornoVonAusgleich: sql<boolean>`exists (select 1 from geld_umbuchungen o where o.storniert_von_id = "geld_umbuchungen"."id" and o.workspace_id = ${ws} and o.art = 'firmenausgleich')`,
      })
      .from(geldUmbuchungen)
      .where(
        and(
          eq(geldUmbuchungen.workspaceId, ws),
          isNotNull(geldUmbuchungen.vonGeldortId),
          isNotNull(geldUmbuchungen.nachGeldortId),
          ...zeitraum(geldUmbuchungen.datum, startTag, bis),
        ),
      ),
  ]);

  const ausgabeIds = ausgRows.map((a) => a.id);
  const anteilRows = ausgabeIds.length
    ? await ex
        .select({ expenseId: expenseAllocations.expenseId, dealId: expenseAllocations.dealRecordId, betragCents: expenseAllocations.betragCents })
        .from(expenseAllocations)
        .where(and(eq(expenseAllocations.workspaceId, ws), inArray(expenseAllocations.expenseId, ausgabeIds)))
    : [];

  const deals = await dealInfos(
    ws,
    [...ausRows, ...ausgRows, ...zahlRows].map((r) => r.dealId).concat(anteilRows.map((a) => a.dealId)).filter((x): x is string => !!x),
    ex,
  );
  const deal = (id: string | null) => (id ? deals.get(id) : undefined);

  const auszahlungen = ausRows
    .filter((r) => auszahlungBewegtGeld({ quelle: r.quelle, ersetzt: r.ersetztId ? { quelle: r.ersetztQuelle } : null }))
    .map((r) => ({
      id: r.id,
      datum: r.datum,
      betragCents: betragCentAus(r.betrag),
      geldortId: r.geldortId,
      firmaId: r.firmaId ?? deal(r.dealId)?.firmaId ?? null,
      employeeId: r.employeeId,
      employeeName: r.employeeName,
      dealId: r.dealId,
      dealName: deal(r.dealId)?.name ?? null,
      storniert: !!r.storniertVonId,
    }));

  const ausgaben = ausgRows.map((r) => ({
    id: r.id,
    datum: r.datum,
    betragCents: betragCentAus(r.betrag),
    geldortId: r.geldortId,
    firmaId: r.firmaId ?? deal(r.dealId)?.firmaId ?? null,
    text: r.beschreibung?.trim() || KATEGORIE_TEXT.get(r.kategorie) || r.kategorie,
    dealId: r.dealId,
    dealName: deal(r.dealId)?.name ?? null,
    storniert: !!r.storniert,
    anteile: anteilRows
      .filter((a) => a.expenseId === r.id)
      .map((a) => ({ dealId: a.dealId, dealName: deal(a.dealId)?.name ?? null, firmaId: deal(a.dealId)?.firmaId ?? null, betragCents: a.betragCents })),
  }));

  const einnahmen = zahlRows.map((r) => ({
    id: r.id,
    datum: r.datum,
    betragCents: betragCentAus(r.betrag),
    geldortId: r.geldortId,
    firmaId: r.firmaId ?? deal(r.dealId)?.firmaId ?? null,
    text: r.zahler?.trim() || "Kundenzahlung",
    dealId: r.dealId,
    dealName: deal(r.dealId)?.name ?? null,
    storniert: !!r.storniert,
  }));

  const ausgleiche: VerrechnungAusgleichRoh[] = umbRows
    .filter((u) => u.art === "firmenausgleich" || (u.art === "storno" && u.stornoVonAusgleich))
    .map((u) => ({
      id: u.id,
      datum: u.datum,
      betragCents: u.betragCents,
      vonGeldortId: u.vonGeldortId,
      nachGeldortId: u.nachGeldortId,
      istStorno: u.art === "storno",
      storniert: !!u.storniertVonId,
      notiz: u.notiz,
    }));

  const alle = postenAus({ auszahlungen, ausgaben, einnahmen, ausgleiche }, orte, startTag);
  const posten = von ? alle.filter((p) => p.datum >= von) : alle;
  const stand = saldenAus(alle);
  const firmaName = new Map(firmen.map((x) => [x.id, x.name]));
  const name = (id: string) => firmaName.get(id) ?? "Unbekannte Firma";

  const ortVon = new Map(orte.map((x) => [x.id, x]));
  const nichtGezaehlt: NichtGezaehlteUmbuchung[] = umbRows
    .filter((u) => u.art !== "firmenausgleich" && u.art !== "storno" && !u.storniertVonId && (!von || u.datum >= von))
    .flatMap((u) => {
      const a = ortVon.get(u.vonGeldortId!);
      const b = ortVon.get(u.nachGeldortId!);
      if (!a || !b || a.firmaId === b.firmaId) return [];
      return [{ id: u.id, datum: u.datum, betragCents: u.betragCents, art: u.art, von: a.name, nach: b.name, notiz: u.notiz }];
    })
    .sort((x, y) => (x.datum < y.datum ? 1 : x.datum > y.datum ? -1 : 0));

  return {
    ...leer,
    stand,
    saetze: stand.map((s) => saldoSatz(s, name, euroText)),
    imZeitraum: saldenAus(posten),
    posten,
    nichtGezaehlt,
  };
}

/** Nur der Stand je Firmenpaar bis heute und später (für die Übersicht). */
export async function firmenStand(ws: string, ex: DbExecutor = db): Promise<FirmenSaldo[]> {
  return (await ladeFirmenverrechnung(ws, {}, ex)).stand;
}

