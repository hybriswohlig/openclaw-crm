/**
 * Storno der freien Buchungen im Mitarbeiterkonto (Lohn P1b, Fixwelle 1):
 * Sachbezug, Erstattung (mit oder ohne Ausgabe, Lohn P2) und Lohn ohne
 * Auftrag. Immer als Gegenbuchung, nie löschen.
 *
 * - Sachbezug (`in_kind`, `quelle` sachbezug) begleicht Forderungen wie eine
 *   Auszahlung: Gegenzeile, seine Zuordnungen fallen weg, die Forderungen
 *   sind wieder offen und werden mit anderem offenen Vorschuss verrechnet.
 * - Erstattung (`reimbursement`, `quelle` auslage) ist eine Forderung:
 *   Gegenzeile, die Zuordnungen auf sie fallen weg, die Auszahlungen werden
 *   zu Vorschuss und gehen auf andere offene Forderungen. Hat sie eine
 *   Ausgabe (Auslage mit Beleg aus dem Portal, Lohn P2), wird die Ausgabe in
 *   derselben Transaktion storniert (`ausgabeStornieren`), die Gegenzeile im
 *   Konto zeigt auf die Gegen-Ausgabe. So bleiben Kosten, Marge und Saldo gleich
 *   und keine der beiden Seiten hängt allein.
 * - Lohn ohne Auftrag (`quelle` lohn, kein Auftrag): wie jeder Lohn über
 *   `lohnStornieren` (Gegenzeile, Zuordnungen umhängen).
 *
 * Bewusst eine eigene kleine Datei mit einer Funktion: Das Paket P3
 * (`services/konto-korrektur.ts`, „eine Stelle für Korrekturen im Konto“)
 * kann für `sachbezug` und `auslage` hierher verzweigen. Lohn am Auftrag und
 * Auszahlungen haben ihre eigenen Wege (Akte, `auszahlungStornieren`).
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, expenses, ledgerZuordnungen } from "@/db/schema";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { kontoZeileStornierbar } from "@/lib/mitarbeiter-konto";
import { vorschussAnwenden, zuordnungSperren } from "./auszahlung";
import type { DbExecutor } from "./einsatz-personen";
import { betragCentAus } from "./geld-bewegungen";
import { ausgabeStornieren } from "./ausgabe";
import { startPruefen } from "./geldorte";
import { lohnStornieren } from "./lohn";

export { kontoZeileStornierbar };

export type KontoStornoCode = "NICHT_GEFUNDEN" | "SCHON_STORNIERT" | "NICHT_STORNIERBAR";

export const KONTO_STORNO_TEXT: Record<KontoStornoCode, string> = {
  NICHT_GEFUNDEN: "Diese Buchung gibt es nicht.",
  SCHON_STORNIERT: "Diese Buchung ist schon storniert.",
  NICHT_STORNIERBAR:
    "Diese Buchung lässt sich hier nicht stornieren. Lohn am Auftrag änderst du in der Akte, Auszahlungen über „Auszahlung stornieren“.",
};

export class KontoStornoFehler extends Error {
  readonly code: KontoStornoCode;
  constructor(code: KontoStornoCode) {
    super(KONTO_STORNO_TEXT[code]);
    this.name = "KontoStornoFehler";
    this.code = code;
  }
}

export interface KontoStornoErgebnis {
  art: "sachbezug" | "erstattung" | "lohn";
  /** Gegenzeile (bei Lohn liefert `lohnStornieren` keine id: null). */
  gegenId: string | null;
}

/**
 * Storno einer freien Kontobuchung (siehe Kopf). `grund` steht an der
 * Gegenzeile. Mit `ex` in der Transaktion des Aufrufers, auch bei Lohn ohne
 * Auftrag (`lohnStornieren` nimmt `ex` seit P3).
 */
export async function kontoBuchungStornieren(
  ws: string,
  ledgerId: string,
  userId: string | null,
  opt: { grund?: string | null } = {},
  ex?: DbExecutor,
): Promise<KontoStornoErgebnis> {
  const leser = ex ?? db;
  const [kopf] = await leser
    .select({
      kind: employeeLedger.kind,
      quelle: employeeLedger.quelle,
      dealId: employeeLedger.dealRecordId,
      expenseId: employeeLedger.expenseId,
      storniertVonId: employeeLedger.storniertVonId,
      amount: employeeLedger.amount,
      employeeId: employeeLedger.employeeId,
      firmaId: employeeLedger.operatingCompanyId,
    })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  if (!kopf) throw new KontoStornoFehler("NICHT_GEFUNDEN");
  if (kopf.storniertVonId) throw new KontoStornoFehler("SCHON_STORNIERT");
  const erlaubt = kontoZeileStornierbar({
    quelle: kopf.quelle,
    kind: kopf.kind,
    dealId: kopf.dealId,
    hatAusgabe: !!kopf.expenseId,
    storniert: false,
    gespeichertCents: betragCentAus(kopf.amount),
  });
  if (!erlaubt) throw new KontoStornoFehler("NICHT_STORNIERBAR");

  if (kopf.quelle === "lohn") {
    await startPruefen(ws, ex);
    // Mit `ex` in der Transaktion des Aufrufers (sonst schriebe die Vorschau der Claude-Werkzeuge wirklich).
    await lohnStornieren(ws, ledgerId, userId, { notiz: opt.grund ?? null }, ex);
    return { art: "lohn", gegenId: null };
  }

  const lauf = async (tx: DbExecutor): Promise<KontoStornoErgebnis> => {
    await startPruefen(ws, tx);
    // Sperrreihenfolge wie Auszahlung und Lohnkorrektur: erst Person und Firma, dann die Zeile.
    if (kopf.firmaId) await zuordnungSperren(tx, ws, kopf.employeeId, kopf.firmaId);
    const [alt] = await tx
      .select()
      .from(employeeLedger)
      .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
      .for("update")
      .limit(1);
    if (!alt) throw new KontoStornoFehler("NICHT_GEFUNDEN");
    if (alt.storniertVonId) throw new KontoStornoFehler("SCHON_STORNIERT");
    const grund = opt.grund?.trim() || null;
    // Auslage mit Beleg: erst die Ausgabe zurück (sperrt ihre Zeile), dann die Gutschrift.
    // Fehlt die Ausgabe (Altdaten) oder ist sie schon storniert, geht nur die Gutschrift zurück.
    let gegenAusgabe: { id: string } | null = null;
    if (alt.quelle === "auslage" && alt.expenseId) {
      const [ausgabe] = await tx
        .select({
          id: expenses.id,
          stornoVon: expenses.stornoVonExpenseId,
          storniert: sql<boolean>`exists (select 1 from expenses s where s.storno_von_expense_id = ${alt.expenseId} and s.workspace_id = ${ws})`,
        })
        .from(expenses)
        .where(and(eq(expenses.id, alt.expenseId), eq(expenses.workspaceId, ws)))
        .for("update")
        .limit(1);
      if (ausgabe && !ausgabe.stornoVon && !ausgabe.storniert) {
        gegenAusgabe = await ausgabeStornieren(ws, alt.expenseId, userId, { grund, auslageMitKonto: true }, tx);
      }
    }
    const [gegen] = await tx
      .insert(employeeLedger)
      .values({
        workspaceId: ws,
        employeeId: alt.employeeId,
        // Datum der Zeile, damit sich beide in jedem Zeitraum aufheben (wie Lohnkorrektur).
        date: alt.date,
        kind: alt.kind,
        amount: centZuDezimal(-betragCentAus(alt.amount)),
        operatingCompanyId: alt.operatingCompanyId,
        payingOperatingCompanyId: alt.payingOperatingCompanyId,
        dealRecordId: alt.dealRecordId,
        description: `Storno: ${alt.description?.trim() || (alt.kind === "in_kind" ? "Sachbezug" : "Erstattung")}`,
        notes: grund,
        isTaxDeductible: alt.isTaxDeductible,
        quelle: "korrektur",
        ersetztId: alt.id,
        expenseId: gegenAusgabe?.id ?? null,
      })
      .returning({ id: employeeLedger.id });
    await tx
      .update(employeeLedger)
      .set({ storniertVonId: gegen.id, updatedAt: new Date() })
      .where(and(eq(employeeLedger.id, alt.id), eq(employeeLedger.workspaceId, ws)));
    // Sachbezug ist die zahlende Seite, Erstattung die Forderung: deren Zuordnungen fallen weg.
    const spalte = alt.kind === "in_kind" ? ledgerZuordnungen.auszahlungId : ledgerZuordnungen.forderungId;
    await tx.delete(ledgerZuordnungen).where(and(eq(ledgerZuordnungen.workspaceId, ws), eq(spalte, alt.id)));
    if (alt.operatingCompanyId) await vorschussAnwenden(ws, alt.employeeId, alt.operatingCompanyId, tx);
    return { art: alt.kind === "in_kind" ? "sachbezug" : "erstattung", gegenId: gegen.id };
  };
  return ex ? lauf(ex) : db.transaction((tx) => lauf(tx));
}
