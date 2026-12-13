/**
 * Ausgaben der neuen Oberfläche (Lohn P1b, Entwurf 3.6, 5.2): buchen an einem
 * Auftrag, ohne Auftrag (Gemeinkosten) oder aufgeteilt auf mehrere Aufträge,
 * und stornieren als Gegenbuchung. Gedacht für Routen, Import und später die
 * MCP-Werkzeuge; Geschäftsregeln stehen nur hier.
 *
 * Geteilte Ausgabe: `expenses.deal_record_id` ist null, die Anteile stehen in
 * `expense_allocations`, ihre Summe ist genau der Betrag (Prüfung vor dem
 * Schreiben und Gegenprobe in derselben Transaktion).
 *
 * Storno: neue Zeile mit negativem Betrag, gleichem Datum, Geldort, Firmen,
 * Kategorie und Steuer, `storno_von_expense_id` zeigt auf das Original;
 * Anteile gespiegelt mit negativem Betrag. Nichts wird gelöscht oder
 * überschrieben, der Bestand des Geldorts und die Kosten je Auftrag heben
 * sich auf. Privat ausgelegte Ausgaben (Auslage im Mitarbeiterkonto) storniert
 * diese Funktion allein nicht: die Erstattung hängt daran. Das Storno im Konto
 * (`kontoBuchungStornieren`) nimmt beide zusammen zurück (Lohn P2).
 *
 * Vor dem Start der Lohn- und Geldlogik (`featureStart` null) bucht nichts
 * (`LohnNichtEingerichtet`). Jede Abfrage ist auf den Workspace beschränkt.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { attributes, ausgabeVorlagen, expenseAllocations, expenses, objects, recordValues, records } from "@/db/schema";
import { zeitraumGueltig } from "@/lib/abo-vorlagen";
import { ANTEIL_FEHLER_TEXT, pruefeAnteile, stornoAnteile, type Anteil, type AnteilFehler } from "@/lib/ausgabe-anteile";
import { EXPENSE_CATEGORIES, type ExpenseTaxTreatment } from "@/lib/expense-categories";
import { euroText } from "@/lib/anzeige";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import type { DbExecutor } from "./einsatz-personen";
import { assignReceiptNumber, ausgabeGeldort, resolveDealOperatingCompany, type ExpenseCategory } from "./financial";
import { betragCentAus } from "./geld-bewegungen";
import { aboDubletten } from "./dubletten";
import { startPruefen } from "./geldorte";

/** Obergrenze je Ausgabe (10 Mio. €), passt in `numeric(14,2)` und in Cent-Summen. */
export const AUSGABE_MAX_CENTS = 1_000_000_000;

export type AusgabeFehlerCode =
  | AnteilFehler
  | "BETRAG_UNGUELTIG"
  | "KATEGORIE_UNGUELTIG"
  | "DATUM_UNGUELTIG"
  | "FIRMA_FEHLT"
  | "FIRMA_UNBEKANNT"
  | "AUFTRAG_UNBEKANNT"
  | "AUFTRAG_UND_ANTEILE"
  | "NICHT_GEFUNDEN"
  | "SCHON_STORNIERT"
  | "IST_STORNO"
  | "AUSLAGE"
  | "VORLAGE_UNBEKANNT"
  | "VORLAGE_INAKTIV"
  | "VORLAGE_ZEITRAUM"
  | "VORLAGE_SCHON_GEBUCHT"
  | "MOEGLICHE_DUBLETTE";

export const AUSGABE_FEHLER_TEXT: Record<AusgabeFehlerCode, string> = {
  ...ANTEIL_FEHLER_TEXT,
  BETRAG_UNGUELTIG: "Der Betrag muss größer als 0 sein.",
  KATEGORIE_UNGUELTIG: "Diese Kategorie gibt es nicht.",
  DATUM_UNGUELTIG: "Das Datum muss JJJJ-MM-TT sein.",
  FIRMA_FEHLT: "Bitte wähle die Firma, zu der die Kosten gehören.",
  FIRMA_UNBEKANNT: "Diese Firma gibt es nicht.",
  AUFTRAG_UNBEKANNT: "Diesen Auftrag gibt es nicht.",
  AUFTRAG_UND_ANTEILE: "Entweder ein Auftrag oder eine Aufteilung, nicht beides.",
  NICHT_GEFUNDEN: "Diese Ausgabe gibt es nicht.",
  SCHON_STORNIERT: "Diese Ausgabe ist schon storniert.",
  IST_STORNO: "Ein Storno lässt sich nicht stornieren.",
  AUSLAGE: "Diese Ausgabe hat ein Mitarbeiter privat ausgelegt. Bitte über sein Konto korrigieren.",
  VORLAGE_UNBEKANNT: "Dieses Abo gibt es nicht.",
  VORLAGE_INAKTIV: "Dieses Abo ist ausgeschaltet. Schalte es in den Einstellungen wieder ein oder buch die Ausgabe ohne Abo.",
  VORLAGE_ZEITRAUM: "Der Zeitraum passt nicht zum Abo (monatlich JJJJ-MM, jährlich JJJJ).",
  VORLAGE_SCHON_GEBUCHT: "Für diesen Zeitraum ist das Abo schon gebucht. Eine zweite Zahlung buchst du als normale Ausgabe.",
  MOEGLICHE_DUBLETTE:
    "Es gibt schon eine gleiche Ausgabe in der Nähe dieses Datums. Ist es dieselbe Abbuchung, überspring den Zeitraum. Sonst buch trotzdem.",
};

/** 409 für Zustände, sonst 400. */
export const AUSGABE_FEHLER_STATUS = (code: AusgabeFehlerCode): 400 | 404 | 409 =>
  code === "NICHT_GEFUNDEN"
    ? 404
    : code === "SCHON_STORNIERT" || code === "IST_STORNO" || code === "AUSLAGE" || code === "VORLAGE_INAKTIV" || code === "VORLAGE_SCHON_GEBUCHT" || code === "MOEGLICHE_DUBLETTE"
      ? 409
      : 400;

export class AusgabeFehler extends Error {
  readonly code: AusgabeFehlerCode;
  /** Optional ein genauerer Text (etwa die gefundene Dublette); sonst der Standardtext des Codes. */
  constructor(code: AusgabeFehlerCode, text?: string) {
    super(text ?? AUSGABE_FEHLER_TEXT[code]);
    this.name = "AusgabeFehler";
    this.code = code;
  }
}

const KATEGORIEN = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k]));

export interface AusgabeBuchenEingabe {
  /** Betrag in ganzen Cent, > 0. */
  betragCents: number;
  /** Wert aus `expense_category`. */
  kategorie: string;
  /** JJJJ-MM-TT. */
  datum: string;
  /** Woraus bezahlt (aktiv, im Workspace); null = unbekannt. */
  geldortId: string | null;
  /**
   * Firma der Ausgabe (`operating_company_id`): bei Gemeinkosten die Firma, zu
   * der die Kosten gehören, bei einer Aufteilung die Firma des Belegs (die
   * Anteile zählen bei den Firmen ihrer Aufträge). Die zahlende Firma
   * (`paying_operating_company_id`) folgt immer dem Geldort. Pflicht ohne
   * Auftrag und bei einer Aufteilung. Bei einem Auftrag gilt die Firma des Auftrags,
   * nur wenn der keine hat, diese.
   */
  firmaId: string | null;
  /** Ein Auftrag; null bei Gemeinkosten oder Aufteilung. */
  dealId: string | null;
  /** Aufteilung auf mindestens zwei Aufträge; Summe = Betrag. */
  anteile?: Anteil[] | null;
  beschreibung?: string | null;
  empfaenger?: string | null;
  /** Beleg als data-URL (Foto oder PDF). */
  beleg?: string | null;
  /** Steuer; ohne Angabe der Standard der Kategorie. */
  steuer?: ExpenseTaxTreatment | null;
  /**
   * Gebucht aus einer Abo-Vorlage (P4) für diesen Zeitraum („2026-12“ oder
   * „2026“). Die Vorlage muss im Workspace liegen, eingeschaltet sein, und für
   * den Zeitraum darf es noch keine nicht stornierte Ausgabe aus ihr geben.
   */
  vorlage?: { id: string; zeitraum: string } | null;
  /**
   * Nur mit `vorlage` (Abschlussreview K5): gibt es im Fenster ±7 Tage eine
   * gleiche Ausgabe, die nicht aus dieser Vorlage stammt, wird ohne
   * `trotzDublette: true` nicht gebucht (`MOEGLICHE_DUBLETTE`, 409).
   */
  trotzDublette?: boolean;
}

export interface AusgabeGebucht {
  id: string;
  belegnummer: string | null;
  anteile: Anteil[];
  /** Wirksame steuerliche Behandlung (Angabe oder Standard der Kategorie, Bußgeld immer „nicht“). */
  steuer: ExpenseTaxTreatment;
}

function istDatum(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Lebende Aufträge dieses Workspace aus der Liste (Objekt `deals`, nicht gelöscht). */
async function lebendeAuftraege(ex: DbExecutor, ws: string, ids: readonly string[]): Promise<Set<string>> {
  const einzig = [...new Set(ids)];
  if (einzig.length === 0) return new Set();
  const rows = await ex
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, and(eq(objects.id, records.objectId), eq(objects.workspaceId, ws), eq(objects.slug, "deals")))
    .where(and(inArray(records.id, einzig), isNull(records.deletedAt)));
  return new Set(rows.map((r) => r.id));
}

/** Lebende Firma dieses Workspace (Objekt `operating_companies`). */
async function firmaImWorkspace(ex: DbExecutor, ws: string, id: string): Promise<boolean> {
  const [row] = await ex
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, and(eq(objects.id, records.objectId), eq(objects.workspaceId, ws), eq(objects.slug, "operating_companies")))
    .where(and(eq(records.id, id), isNull(records.deletedAt)))
    .limit(1);
  return !!row;
}

function jahr(datum: string): number {
  return Number(datum.slice(0, 4));
}

/** Reine Prüfung der Eingabe, bevor die Datenbank gefragt wird. */
export function pruefeAusgabeEingabe(e: AusgabeBuchenEingabe): AusgabeFehlerCode | null {
  if (!Number.isInteger(e.betragCents) || e.betragCents <= 0 || e.betragCents > AUSGABE_MAX_CENTS) return "BETRAG_UNGUELTIG";
  if (!KATEGORIEN.has(e.kategorie)) return "KATEGORIE_UNGUELTIG";
  if (!istDatum(e.datum)) return "DATUM_UNGUELTIG";
  const geteilt = Array.isArray(e.anteile) && e.anteile.length > 0;
  if (geteilt && e.dealId) return "AUFTRAG_UND_ANTEILE";
  if (geteilt) {
    const f = pruefeAnteile(e.betragCents, e.anteile!);
    if (f) return f;
  }
  if (!e.dealId && !e.firmaId) return "FIRMA_FEHLT";
  return null;
}

/**
 * Ausgabe buchen: an einem Auftrag, als Gemeinkosten oder aufgeteilt. Prüft
 * Eingabe, Start, Aufträge und Firma im Workspace, Geldort (aktiv, zahlende
 * Firma wie `createExpense`), vergibt die Belegnummer und schreibt Ausgabe und
 * Anteile in einer Transaktion (mit `ex` in der des Aufrufers, etwa beim
 * Import). Wirft `AusgabeFehler`, `GeldortBuchungFehler` oder
 * `LohnNichtEingerichtet`.
 */
export async function ausgabeBuchen(ws: string, e: AusgabeBuchenEingabe, _userId: string | null, ex?: DbExecutor): Promise<AusgabeGebucht> {
  const fehler = pruefeAusgabeEingabe(e);
  if (fehler) throw new AusgabeFehler(fehler);
  const lauf = async (tx: DbExecutor): Promise<AusgabeGebucht> => {
    await startPruefen(ws, tx);
    if (e.vorlage) await vorlageFuerBuchungPruefen(tx, ws, e.vorlage);
    const anteile: Anteil[] = e.anteile && e.anteile.length > 0 ? e.anteile.map((a) => ({ dealId: a.dealId, betragCents: a.betragCents })) : [];
    const dealIds = e.dealId ? [e.dealId] : anteile.map((a) => a.dealId);
    const lebend = await lebendeAuftraege(tx, ws, dealIds);
    if (dealIds.some((id) => !lebend.has(id))) throw new AusgabeFehler("AUFTRAG_UNBEKANNT");

    let firmaId = e.firmaId;
    if (e.dealId) firmaId = (await resolveDealOperatingCompany(ws, e.dealId)) ?? e.firmaId;
    if (firmaId && !(await firmaImWorkspace(tx, ws, firmaId))) throw new AusgabeFehler("FIRMA_UNBEKANNT");
    if (!e.dealId && !firmaId) throw new AusgabeFehler("FIRMA_FEHLT");

    if (e.vorlage && !e.trotzDublette && e.geldortId) {
      const treffer = await aboDubletten(ws, { vorlageId: e.vorlage.id, betragCents: e.betragCents, datum: e.datum, firmaId, geldortId: e.geldortId }, tx);
      if (treffer.length > 0) throw new AusgabeFehler("MOEGLICHE_DUBLETTE", dubletteText(treffer[0], e.betragCents));
    }

    const { zahlendeFirmaId } = await ausgabeGeldort(tx, ws, {
      geldortId: e.geldortId,
      bezahltVonEmployeeId: null,
      firmaId,
      zahlendeFirmaId: undefined,
    });

    const kat = KATEGORIEN.get(e.kategorie)!;
    const steuer: ExpenseTaxTreatment = kat.locked ? kat.defaultTreatment : (e.steuer ?? kat.defaultTreatment);
    const belegnummer =
      steuer !== "nicht" ? await assignReceiptNumber(tx, { workspaceId: ws, operatingCompanyId: firmaId, year: jahr(e.datum), kind: "expense" }) : null;

    const [zeile] = await tx
      .insert(expenses)
      .values({
        workspaceId: ws,
        dealRecordId: e.dealId,
        operatingCompanyId: firmaId,
        payingOperatingCompanyId: zahlendeFirmaId ?? null,
        geldortId: e.geldortId,
        date: e.datum,
        amount: centZuDezimal(e.betragCents),
        category: e.kategorie as ExpenseCategory,
        description: e.beschreibung?.trim() || null,
        recipient: e.empfaenger?.trim() || null,
        receiptFile: e.beleg ?? null,
        taxTreatment: steuer,
        deductiblePercent: steuer === "teilweise" ? (kat.defaultPercent ?? 70) : null,
        isTaxDeductible: steuer !== "nicht",
        receiptNumber: belegnummer,
        vorlageId: e.vorlage?.id ?? null,
        vorlageZeitraum: e.vorlage?.zeitraum ?? null,
      })
      .returning({ id: expenses.id });

    if (anteile.length > 0) {
      await tx.insert(expenseAllocations).values(
        anteile.map((a) => ({ workspaceId: ws, expenseId: zeile.id, dealRecordId: a.dealId, betragCents: a.betragCents })),
      );
      await gegenprobeEinerAusgabe(tx, ws, zeile.id);
    }
    return { id: zeile.id, belegnummer, anteile, steuer };
  };
  return ex ? lauf(ex) : db.transaction((tx) => lauf(tx));
}

/**
 * Abo-Vorlage vor dem Buchen (P4): sperrt die Zeile der Vorlage (zwei gleiche
 * Klicks warten aufeinander), prüft Workspace, eingeschaltet, Zeitraum zum
 * Rhythmus und dass es für den Zeitraum noch keine nicht stornierte Ausgabe
 * aus ihr gibt. Wirft `AusgabeFehler`.
 */
export async function vorlageFuerBuchungPruefen(tx: DbExecutor, ws: string, v: { id: string; zeitraum: string }): Promise<void> {
  const [vorlage] = await tx
    .select({ id: ausgabeVorlagen.id, rhythmus: ausgabeVorlagen.rhythmus, aktiv: ausgabeVorlagen.aktiv })
    .from(ausgabeVorlagen)
    .where(and(eq(ausgabeVorlagen.id, v.id), eq(ausgabeVorlagen.workspaceId, ws)))
    .for("update")
    .limit(1);
  if (!vorlage) throw new AusgabeFehler("VORLAGE_UNBEKANNT");
  if (!vorlage.aktiv) throw new AusgabeFehler("VORLAGE_INAKTIV");
  if (!zeitraumGueltig(vorlage.rhythmus, v.zeitraum)) throw new AusgabeFehler("VORLAGE_ZEITRAUM");
  const [schon] = await tx
    .select({ id: expenses.id })
    .from(expenses)
    .where(
      and(
        eq(expenses.workspaceId, ws),
        eq(expenses.vorlageId, v.id),
        // Nur genau dieser Zeitraum (Abschlussreview K1: ein Monat sperrt nach einem Rhythmuswechsel nicht das Jahr).
        eq(expenses.vorlageZeitraum, v.zeitraum),
        sql`not exists (select 1 from expenses s where s.storno_von_expense_id = "expenses"."id" and s.workspace_id = ${ws})`,
      ),
    )
    .limit(1);
  if (schon) throw new AusgabeFehler("VORLAGE_SCHON_GEBUCHT");
}

function datumDe(tag: string): string {
  const [j, m, d] = tag.split("-");
  return `${d}.${m}.${j}`;
}

/** „Am 03.01.2027 gibt es schon eine Ausgabe über 60 € aus demselben Geldort (ADOBE SYSTEMS) …“ */
function dubletteText(d: { datum: string; beschreibung: string | null; belegnummer: string | null }, betragCents: number): string {
  const was = d.beschreibung?.trim() || d.belegnummer || "ohne Beschreibung";
  return `Am ${datumDe(d.datum)} gibt es schon eine Ausgabe über ${euroText(betragCents)} aus demselben Geldort (${was}). Ist es dieselbe Abbuchung, etwa aus dem Import, überspring den Zeitraum. Sonst buch trotzdem.`;
}

/** Summe der Anteile = Betrag und kein eigener Auftrag; sonst Fehler (die Transaktion rollt zurück). */
async function gegenprobeEinerAusgabe(tx: DbExecutor, ws: string, expenseId: string): Promise<void> {
  const [r] = await tx
    .select({
      betrag: expenses.amount,
      dealId: expenses.dealRecordId,
      summe: sql<string | null>`(select sum(a.betrag_cents)::text from expense_allocations a where a.expense_id = "expenses"."id" and a.workspace_id = ${ws})`,
    })
    .from(expenses)
    .where(and(eq(expenses.id, expenseId), eq(expenses.workspaceId, ws)))
    .limit(1);
  if (!r || r.dealId !== null || Number(r.summe ?? 0) !== betragCentAus(r.betrag)) {
    throw new Error(`Gegenprobe Aufteilung fehlgeschlagen für Ausgabe ${expenseId}`);
  }
}

export interface GegenprobeFehler {
  expenseId: string;
  grund: "SUMME" | "AUFTRAG_UND_ANTEILE";
  betragCents: number;
  anteileCents: number;
}

/**
 * Gegenprobe über den ganzen Workspace (Entwurf 10): jede Ausgabe mit Anteilen
 * hat keinen eigenen Auftrag und Anteile mit Summe genau gleich dem Betrag.
 * Leer heißt: alles stimmt.
 */
export async function gegenprobeAufteilung(ws: string, ex: DbExecutor = db): Promise<GegenprobeFehler[]> {
  const rows = await ex
    .select({
      expenseId: expenses.id,
      betrag: expenses.amount,
      dealId: expenses.dealRecordId,
      summe: sql<string>`sum(${expenseAllocations.betragCents})::text`,
    })
    .from(expenseAllocations)
    .innerJoin(expenses, eq(expenses.id, expenseAllocations.expenseId))
    .where(eq(expenseAllocations.workspaceId, ws))
    .groupBy(expenses.id, expenses.amount, expenses.dealRecordId);
  const out: GegenprobeFehler[] = [];
  for (const r of rows) {
    const betragCents = betragCentAus(r.betrag);
    const anteileCents = Number(r.summe);
    if (r.dealId !== null) out.push({ expenseId: r.expenseId, grund: "AUFTRAG_UND_ANTEILE", betragCents, anteileCents });
    else if (betragCents !== anteileCents) out.push({ expenseId: r.expenseId, grund: "SUMME", betragCents, anteileCents });
  }
  return out;
}

/**
 * Storno als Gegenbuchung in einer Transaktion (mit `ex` in der des
 * Aufrufers): siehe Kopf. Gibt die id der Gegenzeile zurück. Fehler:
 * `NICHT_GEFUNDEN`, `IST_STORNO`, `SCHON_STORNIERT`, `AUSLAGE`.
 */
export async function ausgabeStornieren(
  ws: string,
  expenseId: string,
  _userId: string | null,
  opt: {
    grund?: string | null;
    /**
     * Nur aus `kontoBuchungStornieren`: Storno einer Auslage, deren Gutschrift im
     * Konto in derselben Transaktion zurückgebucht wird (Lohn P2). Sonst lehnt
     * eine privat ausgelegte Ausgabe mit `AUSLAGE` ab.
     */
    auslageMitKonto?: boolean;
  } = {},
  ex?: DbExecutor,
): Promise<{ id: string; belegnummer: string | null }> {
  const lauf = async (tx: DbExecutor) => {
    await startPruefen(ws, tx);
    const [alt] = await tx
      .select()
      .from(expenses)
      .where(and(eq(expenses.id, expenseId), eq(expenses.workspaceId, ws)))
      .for("update")
      .limit(1);
    if (!alt) throw new AusgabeFehler("NICHT_GEFUNDEN");
    if (alt.stornoVonExpenseId) throw new AusgabeFehler("IST_STORNO");
    const [schon] = await tx
      .select({ id: expenses.id })
      .from(expenses)
      .where(eq(expenses.stornoVonExpenseId, alt.id))
      .limit(1);
    if (schon) throw new AusgabeFehler("SCHON_STORNIERT");
    if (alt.bezahltVonEmployeeId && !opt.auslageMitKonto) throw new AusgabeFehler("AUSLAGE");

    const anteile = await tx
      .select({ dealId: expenseAllocations.dealRecordId, betragCents: expenseAllocations.betragCents })
      .from(expenseAllocations)
      .where(and(eq(expenseAllocations.workspaceId, ws), eq(expenseAllocations.expenseId, alt.id)))
      .orderBy(asc(expenseAllocations.createdAt), asc(expenseAllocations.id));

    const belegnummer =
      alt.taxTreatment !== "nicht"
        ? await assignReceiptNumber(tx, { workspaceId: ws, operatingCompanyId: alt.operatingCompanyId, year: jahr(alt.date), kind: "expense" })
        : null;
    const text = alt.description?.trim() || alt.receiptNumber || "Ausgabe";
    const grund = opt.grund?.trim();
    let gegen: { id: string };
    try {
      [gegen] = await tx
        .insert(expenses)
        .values({
          workspaceId: ws,
          dealRecordId: alt.dealRecordId,
          operatingCompanyId: alt.operatingCompanyId,
          payingOperatingCompanyId: alt.payingOperatingCompanyId,
          // Gleicher Geldort und gleiches Datum: Bestand und Zeiträume heben sich auf.
          geldortId: alt.geldortId,
          // Auslage: auch die Gegenzeile ist privat ausgelegt (zählt in keinen Bestand).
          bezahltVonEmployeeId: alt.bezahltVonEmployeeId,
          date: alt.date,
          amount: centZuDezimal(-betragCentAus(alt.amount)),
          category: alt.category,
          description: `Storno: ${text}${alt.receiptNumber && text !== alt.receiptNumber ? ` (${alt.receiptNumber})` : ""}${grund ? `. ${grund}` : ""}`,
          recipient: alt.recipient,
          paymentMethod: alt.paymentMethod,
          taxTreatment: alt.taxTreatment,
          deductiblePercent: alt.deductiblePercent,
          isTaxDeductible: alt.isTaxDeductible,
          receiptNumber: belegnummer,
          stornoVonExpenseId: alt.id,
        })
        .returning({ id: expenses.id });
    } catch (err) {
      const c = err as { code?: string; cause?: { code?: string } };
      if ((c.code ?? c.cause?.code) === "23505") throw new AusgabeFehler("SCHON_STORNIERT");
      throw err;
    }
    if (anteile.length > 0) {
      await tx.insert(expenseAllocations).values(
        stornoAnteile(anteile).map((a) => ({ workspaceId: ws, expenseId: gegen.id, dealRecordId: a.dealId, betragCents: a.betragCents })),
      );
      await gegenprobeEinerAusgabe(tx, ws, gegen.id);
    }
    return { id: gegen.id, belegnummer };
  };
  return ex ? lauf(ex) : db.transaction((tx) => lauf(tx));
}

// ─── Lesen ────────────────────────────────────────────────────────────────────

export interface AusgabeAnteilAnsicht {
  dealId: string;
  dealName: string | null;
  betragCents: number;
}

export interface AusgabeAnsicht {
  id: string;
  datum: string;
  /** Mit Vorzeichen (Storno negativ). */
  betragCents: number;
  kategorie: string;
  beschreibung: string | null;
  empfaenger: string | null;
  belegnummer: string | null;
  hatBeleg: boolean;
  geldortId: string | null;
  firmaId: string | null;
  dealId: string | null;
  bezahltVonEmployeeId: string | null;
  /** Diese Zeile storniert die genannte Ausgabe. */
  stornoVonId: string | null;
  /** Zu dieser Ausgabe gibt es eine Stornozeile. */
  storniert: boolean;
  anteile: AusgabeAnteilAnsicht[];
}

/** Namen der Aufträge (Attribut `name`), nur Objekt `deals` dieses Workspace. */
async function dealNamen(ws: string, ids: readonly string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const einzig = [...new Set(ids)];
  if (einzig.length === 0) return out;
  const rows = await db
    .select({ id: recordValues.recordId, text: recordValues.textValue })
    .from(recordValues)
    .innerJoin(attributes, and(eq(attributes.id, recordValues.attributeId), eq(attributes.slug, "name")))
    .innerJoin(objects, and(eq(objects.id, attributes.objectId), eq(objects.workspaceId, ws), eq(objects.slug, "deals")))
    .where(inArray(recordValues.recordId, einzig));
  for (const r of rows) out.set(r.id, r.text?.trim() || null);
  return out;
}

async function ansichten(ws: string, rows: (typeof expenses.$inferSelect)[]): Promise<AusgabeAnsicht[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [anteile, storniert] = await Promise.all([
    db
      .select({ expenseId: expenseAllocations.expenseId, dealId: expenseAllocations.dealRecordId, betragCents: expenseAllocations.betragCents })
      .from(expenseAllocations)
      .where(and(eq(expenseAllocations.workspaceId, ws), inArray(expenseAllocations.expenseId, ids)))
      .orderBy(asc(expenseAllocations.createdAt), asc(expenseAllocations.id)),
    db
      .select({ von: expenses.stornoVonExpenseId })
      .from(expenses)
      .where(and(eq(expenses.workspaceId, ws), inArray(expenses.stornoVonExpenseId, ids))),
  ]);
  const namen = await dealNamen(ws, anteile.map((a) => a.dealId));
  const stornoSet = new Set(storniert.map((s) => s.von));
  return rows.map((r) => ({
    id: r.id,
    datum: r.date,
    betragCents: betragCentAus(r.amount),
    kategorie: r.category,
    beschreibung: r.description,
    empfaenger: r.recipient,
    belegnummer: r.receiptNumber,
    hatBeleg: !!(r.receiptFile || r.receiptJobMediaId),
    geldortId: r.geldortId,
    firmaId: r.operatingCompanyId,
    dealId: r.dealRecordId,
    bezahltVonEmployeeId: r.bezahltVonEmployeeId,
    stornoVonId: r.stornoVonExpenseId,
    storniert: stornoSet.has(r.id),
    anteile: anteile
      .filter((a) => a.expenseId === r.id)
      .map((a) => ({ dealId: a.dealId, dealName: namen.get(a.dealId) ?? null, betragCents: a.betragCents })),
  }));
}

/** Eine Ausgabe mit Anteilen; null, wenn es sie in diesem Workspace nicht gibt. */
export async function ausgabeLesen(ws: string, id: string): Promise<AusgabeAnsicht | null> {
  const rows = await db.select().from(expenses).where(and(eq(expenses.id, id), eq(expenses.workspaceId, ws))).limit(1);
  const [a] = await ansichten(ws, rows);
  return a ?? null;
}

/** Mehrere Ausgaben mit Anteilen und Auftragsnamen (etwa für die Bewegungen der Claude-Werkzeuge), nur dieser Workspace. */
export async function ausgabenLesen(ws: string, ids: readonly string[]): Promise<Map<string, AusgabeAnsicht>> {
  const einzig = [...new Set(ids)];
  if (einzig.length === 0) return new Map();
  const rows = await db.select().from(expenses).where(and(eq(expenses.workspaceId, ws), inArray(expenses.id, einzig)));
  return new Map((await ansichten(ws, rows)).map((a) => [a.id, a]));
}

export interface AuftragsAusgabeZeile {
  /** Ausgabe (bei einem Anteil die geteilte Ausgabe). */
  id: string;
  datum: string;
  kategorie: string;
  beschreibung: string | null;
  empfaenger: string | null;
  belegnummer: string | null;
  /** Was dieser Auftrag trägt: direkt der Betrag, sonst der Anteil (mit Vorzeichen). */
  betragCents: number;
  /** Nur bei einem Anteil: Gesamtbetrag der Ausgabe und Zahl der Aufträge. */
  anteil: { gesamtCents: number; auftraege: number } | null;
  stornoVonId: string | null;
  storniert: boolean;
  hatBeleg: boolean;
}

/**
 * Ausgaben eines Auftrags für die Akte: direkte Ausgaben und Anteile geteilter
 * Ausgaben (mit Gesamtbetrag), nach Datum. Summe = Ausgaben in der Marge.
 */
export async function ausgabenDesAuftrags(ws: string, dealId: string): Promise<AuftragsAusgabeZeile[]> {
  const [direkt, anteilRows] = await Promise.all([
    db.select().from(expenses).where(and(eq(expenses.workspaceId, ws), eq(expenses.dealRecordId, dealId))),
    db
      .select({ expenseId: expenseAllocations.expenseId })
      .from(expenseAllocations)
      .where(and(eq(expenseAllocations.workspaceId, ws), eq(expenseAllocations.dealRecordId, dealId))),
  ]);
  const geteilt = anteilRows.length
    ? await db
        .select()
        .from(expenses)
        .where(and(eq(expenses.workspaceId, ws), inArray(expenses.id, [...new Set(anteilRows.map((a) => a.expenseId))])))
    : [];
  const alle = await ansichten(ws, [...direkt, ...geteilt]);
  const out: AuftragsAusgabeZeile[] = alle.map((a) => {
    const meins = a.anteile.find((x) => x.dealId === dealId);
    return {
      id: a.id,
      datum: a.datum,
      kategorie: a.kategorie,
      beschreibung: a.beschreibung,
      empfaenger: a.empfaenger,
      belegnummer: a.belegnummer,
      betragCents: meins ? meins.betragCents : a.betragCents,
      anteil: meins ? { gesamtCents: a.betragCents, auftraege: a.anteile.length } : null,
      stornoVonId: a.stornoVonId,
      storniert: a.storniert,
      hatBeleg: a.hatBeleg,
    };
  });
  return out.sort((x, y) => (x.datum < y.datum ? -1 : x.datum > y.datum ? 1 : x.id < y.id ? -1 : 1));
}

export interface AuftragImZeitraum {
  dealId: string;
  titel: string;
  /** Erster und letzter Tag (inklusiv). */
  von: string;
  bis: string;
  firmaId: string | null;
  firmaName: string | null;
  /** Datum nur geschätzt (kein fester Termin). */
  geschaetzt: boolean;
}

/**
 * Vorschlag für „mehrere Aufträge“ (Entwurf 5.2): Umzüge, deren Termin den
 * Zeitraum schneidet, wie im Kalender. Ohne abgesagte und verlorene Aufträge
 * und ohne bloße Terminvorschläge. Nach Datum und Titel.
 */
export async function auftraegeImZeitraum(ws: string, von: string, bis: string): Promise<AuftragImZeitraum[]> {
  const { listCalendarEvents } = await import("./calendar/load-events");
  const bundle = await listCalendarEvents(ws, { from: von, to: bis, companyIds: [], stageIds: [], includeClosed: true }, { slotOnlyOnSameDay: true });
  const je = new Map<string, AuftragImZeitraum>();
  for (const ev of bundle.events) {
    if (ev.kind !== "move" || ev.stageExcluded || ev.dateSource === "proposal") continue;
    if (je.has(ev.dealId)) continue;
    je.set(ev.dealId, {
      dealId: ev.dealId,
      titel: ev.title,
      von: ev.date,
      bis: ev.endDate,
      firmaId: ev.companyId,
      firmaName: ev.companyName,
      geschaetzt: ev.estimated,
    });
  }
  return [...je.values()].sort((a, b) => a.von.localeCompare(b.von) || a.titel.localeCompare(b.titel, "de"));
}
