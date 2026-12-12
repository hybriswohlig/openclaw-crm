/**
 * Verrechnung zwischen den Firmen (P4, Entwurf 4.7): liest die Buchungen und
 * rechnet mit der reinen Logik aus `lib/firmenverrechnung.ts`. Keine eigene
 * Buchung, keine Tabelle: Stand und Posten entstehen bei jedem Lesen neu aus
 * Auszahlungen, Ausgaben (mit Anteilen), Kundenzahlungen und Umbuchungen
 * zwischen Geldorten verschiedener Firmen (jeder Art, Fixwelle 1 W3).
 *
 * Gezählt wird wie im Bestand: mit Geldort und ab dem Startdatum des Geldorts,
 * und erst nach dem Start der Lohnabrechnung (`featureStart`). Ein Storno
 * folgt seinem Original (Fixwelle 1 K1).
 *
 * Firma je Quelle (Fixwelle 1 K4): die an der Zeile gespeicherte Firma, sonst
 * die heutige Firma des Auftrags. Ein Anteil einer aufgeteilten Ausgabe hat
 * keine gespeicherte Firma: dort gilt die heutige Firma seines Auftrags, sonst
 * die der Ausgabe.
 *
 * Jede Abfrage ist auf den Workspace beschränkt. Liest nur; mit `ex` in der
 * Transaktion des Aufrufers.
 */
import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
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
  type VerrechnungPosten,
  type VerrechnungUmbuchungRoh,
} from "@/lib/firmenverrechnung";
import type { DbExecutor } from "./einsatz-personen";
import { auszahlungBewegtGeld, betragCentAus, dealInfos, UMBUCHUNG_ART_TEXT } from "./geld-bewegungen";
import { featureStart, ladeFirmen } from "./geldorte";

export interface FirmenverrechnungAnsicht {
  /** Start der Lohnabrechnung (Berliner Datum von `featureStart`); null vor dem Start. */
  startTag: string | null;
  firmen: { id: string; name: string }[];
  von: string | null;
  bis: string | null;
  /** Stand je Firmenpaar: alle Posten bis `bis` (ohne `bis`: alle). */
  stand: FirmenSaldo[];
  /** Der Stand als Satz je Paar, etwa „Ceylan Operations schuldet Kottke-Umzüge 340 €“. */
  saetze: string[];
  /** Stand heute, unabhängig von `bis` (für „Ausgleich buchen“, Fixwelle 1 K3). */
  standHeute: FirmenSaldo[];
  /** Saldo nur der Posten im Zeitraum. */
  imZeitraum: FirmenSaldo[];
  /** Posten im Zeitraum, neueste zuerst. */
  posten: VerrechnungPosten[];
}

const KATEGORIE_TEXT = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k.label]));

const ersetzteZeile = alias(employeeLedger, "fv_ersetzte_zeile");
const originalZahlung = alias(payments, "fv_original_zahlung");
const originalAusgabe = alias(expenses, "fv_original_ausgabe");

/**
 * Firmenverrechnung lesen. `von` und `bis` (JJJJ-MM-TT, beide optional)
 * schränken die Liste ein; `stand` zählt bis `bis`, `standHeute` immer alles.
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
    ex
      .select({ id: geldorte.id, firmaId: geldorte.operatingCompanyId, name: geldorte.name, startDatum: geldorte.startDatum })
      .from(geldorte)
      .where(eq(geldorte.workspaceId, ws)),
  ]);
  const startTag = start ? berlinDateString(start) : null;
  const leer: FirmenverrechnungAnsicht = { startTag, firmen, von, bis, stand: [], saetze: [], standHeute: [], imZeitraum: [], posten: [] };
  if (!startTag || orte.length === 0) return leer;
  // Vorfilter in der Abfrage: nichts vor dem frühesten Startdatum (die genaue Regel je Geldort rechnet `postenAus`).
  // Ein Storno mit späterem Datum, dessen Original früher liegt, kommt mit und wird dort nach dem Original entschieden.
  const fruehester = orte.reduce((m, o) => (o.startDatum < m ? o.startDatum : m), orte[0].startDatum);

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
        ersetztDatum: ersetzteZeile.date,
      })
      .from(employeeLedger)
      .leftJoin(employees, and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws)))
      .leftJoin(ersetzteZeile, and(eq(ersetzteZeile.id, employeeLedger.ersetztId), eq(ersetzteZeile.workspaceId, ws)))
      .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.kind, "payment"), isNotNull(employeeLedger.geldortId), gte(employeeLedger.date, fruehester))),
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
        originalDatum: originalAusgabe.date,
        storniert: sql<boolean>`exists (select 1 from expenses s where s.storno_von_expense_id = "expenses"."id" and s.workspace_id = ${ws})`,
      })
      .from(expenses)
      .leftJoin(originalAusgabe, and(eq(originalAusgabe.id, expenses.stornoVonExpenseId), eq(originalAusgabe.workspaceId, ws)))
      .where(and(eq(expenses.workspaceId, ws), isNotNull(expenses.geldortId), gte(expenses.date, fruehester))),
    ex
      .select({
        id: payments.id,
        datum: payments.date,
        betrag: payments.amount,
        geldortId: payments.geldortId,
        firmaId: payments.operatingCompanyId,
        zahler: payments.payer,
        dealId: payments.dealRecordId,
        originalDatum: originalZahlung.date,
        storniert: sql<boolean>`exists (select 1 from payments s where s.storno_von_payment_id = "payments"."id" and s.workspace_id = ${ws})`,
      })
      .from(payments)
      .leftJoin(originalZahlung, and(eq(originalZahlung.id, payments.stornoVonPaymentId), eq(originalZahlung.workspaceId, ws)))
      .where(and(eq(payments.workspaceId, ws), isNotNull(payments.geldortId), gte(payments.date, fruehester))),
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
      })
      .from(geldUmbuchungen)
      .where(
        and(
          eq(geldUmbuchungen.workspaceId, ws),
          isNotNull(geldUmbuchungen.vonGeldortId),
          isNotNull(geldUmbuchungen.nachGeldortId),
          gte(geldUmbuchungen.datum, fruehester),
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
      // Gegenzeile einer Auszahlung: Datum der Zeile, die sie zurückbucht.
      originalDatum: r.quelle === "korrektur" ? r.ersetztDatum : null,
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
    originalDatum: r.originalDatum,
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
    originalDatum: r.originalDatum,
  }));

  // Art eines Stornos: die des Originals (das Original zeigt mit storniert_von_id auf das Storno; gleiches Datum).
  const originalArt = new Map(umbRows.filter((u) => u.storniertVonId).map((u) => [u.storniertVonId!, u.art]));
  const umbuchungen: VerrechnungUmbuchungRoh[] = umbRows.map((u) => {
    const art = u.art === "storno" ? (originalArt.get(u.id) ?? "storno") : u.art;
    const notiz = u.notiz?.trim();
    // Ein Storno trägt schon „Art: Notiz“ als Notiz.
    const text = u.art === "storno" ? notiz || UMBUCHUNG_ART_TEXT[art] : notiz ? `${UMBUCHUNG_ART_TEXT[art]}: ${notiz}` : UMBUCHUNG_ART_TEXT[art];
    return {
      id: u.id,
      datum: u.datum,
      betragCents: u.betragCents,
      vonGeldortId: u.vonGeldortId,
      nachGeldortId: u.nachGeldortId,
      istAusgleich: art === "firmenausgleich",
      istStorno: u.art === "storno",
      storniert: !!u.storniertVonId,
      text,
    };
  });

  const alle = postenAus({ auszahlungen, ausgaben, einnahmen, umbuchungen }, orte, startTag);
  const bisStand = bis ? alle.filter((p) => p.datum <= bis) : alle;
  const posten = bisStand.filter((p) => !von || p.datum >= von);
  const stand = saldenAus(bisStand);
  const firmaName = new Map(firmen.map((x) => [x.id, x.name]));
  const name = (id: string) => firmaName.get(id) ?? "Unbekannte Firma";

  return {
    ...leer,
    stand,
    saetze: stand.map((s) => saldoSatz(s, name, euroText)),
    standHeute: saldenAus(alle),
    imZeitraum: saldenAus(posten),
    posten,
  };
}

/** Nur der Stand je Firmenpaar heute (für die Übersicht). */
export async function firmenStand(ws: string, ex: DbExecutor = db): Promise<FirmenSaldo[]> {
  return (await ladeFirmenverrechnung(ws, {}, ex)).standHeute;
}
