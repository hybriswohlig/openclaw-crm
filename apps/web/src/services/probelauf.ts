/**
 * Probelauf (P3, Claude-Werkzeuge): eine Buchung wirklich ausführen, aber in
 * einer Transaktion, die am Ende zurückgerollt wird. So zeigt die Vorschau
 * genau, was die Dienste anlegen würden (Zeilen, Zuordnungen, Saldo danach),
 * ohne die Geschäftslogik nachzubauen. Ohne Probelauf läuft dieselbe Funktion
 * in einer normalen Transaktion und wird festgeschrieben.
 *
 * `geschriebeneZeilen` liest in der laufenden Transaktion alle Zeilen, die
 * sie angelegt oder geändert hat (Postgres `xmin` = eigene Transaktionsnummer).
 * Das gilt nur ohne Sicherungspunkte (Savepoints): Dienste, die eine
 * Transaktion übergeben bekommen, öffnen keine eigene.
 */
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { alsIso, zeilen } from "@/lib/db-werte";
import type { DbExecutor } from "./einsatz-personen";

/** Ergebnis eines Probelaufs; reist als Ausnahme aus der Transaktion, damit sie zurückrollt. */
class ProbelaufEnde<T> extends Error {
  constructor(readonly wert: T) {
    super("Probelauf beendet");
    this.name = "ProbelaufEnde";
  }
}

/**
 * Führt `fn` in einer Transaktion aus. `probe` true: danach zurückrollen und
 * das Ergebnis trotzdem zurückgeben; false: festschreiben.
 */
export async function inTransaktion<T>(probe: boolean, fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  if (!probe) return db.transaction((tx) => fn(tx));
  try {
    await db.transaction(async (tx) => {
      throw new ProbelaufEnde(await fn(tx));
    });
  } catch (err) {
    if (err instanceof ProbelaufEnde) return err.wert as T;
    throw err;
  }
  throw new Error("Probelauf ohne Ergebnis");
}

/** Mit Transaktion des Aufrufers dort, sonst in einer eigenen. */
export function mitTransaktion<T>(ex: DbExecutor | undefined, fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  return ex ? fn(ex) : db.transaction((tx) => fn(tx));
}

export interface GeschriebeneKontoZeile {
  id: string;
  /** In dieser Transaktion angelegt (sonst nur geändert, etwa als storniert markiert). */
  neu: boolean;
  employeeId: string;
  employeeName: string | null;
  datum: string;
  kind: string;
  quelle: string | null;
  betragCents: number;
  firmaId: string | null;
  dealId: string | null;
  geldortId: string | null;
  beschreibung: string | null;
  notiz: string | null;
  storniertVonId: string | null;
  ersetztId: string | null;
  sammelId: string | null;
  pruefen: string | null;
}

export interface GeschriebeneZuordnung {
  id: string;
  neu: boolean;
  auszahlungId: string;
  forderungId: string;
  betragCents: number;
}

export interface GeschriebeneZeilen {
  mitarbeiterkonto: GeschriebeneKontoZeile[];
  zuordnungen: GeschriebeneZuordnung[];
  umbuchungen: { id: string; neu: boolean; datum: string; betragCents: number; vonGeldortId: string | null; nachGeldortId: string | null; art: string; notiz: string | null; storniertVonId: string | null }[];
  ausgaben: { id: string; neu: boolean; datum: string; betragCents: number; kategorie: string; dealId: string | null; firmaId: string | null; zahlendeFirmaId: string | null; geldortId: string | null; beschreibung: string | null; belegnummer: string | null; stornoVonId: string | null }[];
  /** Anteile geteilter Ausgaben (P1b, `expense_allocations`). */
  anteile: { id: string; neu: boolean; ausgabeId: string; dealId: string; betragCents: number }[];
  zeiten: { id: string; neu: boolean; dealId: string | null; employeeId: string; datum: string; startAt: string; endAt: string | null; pauseMinuten: number }[];
  geldorte: { id: string; neu: boolean; name: string; startbestandCents: number; startDatum: string; aktiv: boolean }[];
  team: { dealId: string; employeeId: string; istGefahren: boolean; lohnartOverride: string | null; pauschaleOverrideCents: number | null }[];
}

/** Eigene Zeilen dieser Transaktion: `xmin` gleich der Transaktionsnummer (untere 32 Bit von txid_current). */
const EIGENE = (t: string) => sql.raw(`${t}.xmin::text = (txid_current() % 4294967296)::text`);
/** Angelegt in dieser Transaktion: `created_at` hat den Standardwert now() der Transaktion. */
const NEU = (t: string) => sql.raw(`(${t}.created_at = now()) AS neu`);

const cent = (betrag: string): number => Math.round(Number(betrag) * 100);

/**
 * Alle Zeilen dieses Workspace, die die laufende Transaktion angelegt oder
 * geändert hat. Nur in einer Transaktion aufrufen. Gelöschte Zuordnungen
 * (Storno, Korrektur) fehlen hier; der Stand danach steht in den offenen
 * Forderungen.
 */
export async function geschriebeneZeilen(tx: DbExecutor, ws: string): Promise<GeschriebeneZeilen> {
  const [konto, zuo, umb, ausg, ant, zeit, orte, team] = await Promise.all([
    tx.execute(sql`
      SELECT l.id, ${NEU("l")}, l.employee_id, e.name AS employee_name, l.date::text AS datum, l.kind::text AS kind, l.quelle,
        l.amount::text AS amount, l.operating_company_id, l.deal_record_id, l.geldort_id, l.description, l.notes,
        l.storniert_von_id, l.ersetzt_id, l.sammel_id, l.pruefen
      FROM employee_ledger l LEFT JOIN employees e ON e.id = l.employee_id AND e.workspace_id = ${ws}
      WHERE l.workspace_id = ${ws} AND ${EIGENE("l")}
      ORDER BY l.created_at, l.id`),
    tx.execute(sql`
      SELECT z.id, ${NEU("z")}, z.auszahlung_id, z.forderung_id, z.betrag_cents
      FROM ledger_zuordnungen z WHERE z.workspace_id = ${ws} AND ${EIGENE("z")} ORDER BY z.created_at, z.id`),
    tx.execute(sql`
      SELECT u.id, ${NEU("u")}, u.datum::text AS datum, u.betrag_cents, u.von_geldort_id, u.nach_geldort_id, u.art, u.notiz, u.storniert_von_id
      FROM geld_umbuchungen u WHERE u.workspace_id = ${ws} AND ${EIGENE("u")} ORDER BY u.created_at, u.id`),
    tx.execute(sql`
      SELECT x.id, ${NEU("x")}, x.date::text AS datum, x.amount::text AS amount, x.category::text AS kategorie, x.deal_record_id,
        x.operating_company_id, x.paying_operating_company_id, x.geldort_id, x.description, x.receipt_number, x.storno_von_expense_id
      FROM expenses x WHERE x.workspace_id = ${ws} AND ${EIGENE("x")} ORDER BY x.created_at, x.id`),
    tx.execute(sql`
      SELECT a.id, ${NEU("a")}, a.expense_id, a.deal_record_id, a.betrag_cents
      FROM expense_allocations a WHERE a.workspace_id = ${ws} AND ${EIGENE("a")} ORDER BY a.created_at, a.id`),
    tx.execute(sql`
      SELECT t.id, ${NEU("t")}, t.deal_record_id, t.employee_id, t.date::text AS datum, t.start_at, t.end_at, t.break_minutes
      FROM employee_time_entries t WHERE t.workspace_id = ${ws} AND ${EIGENE("t")} ORDER BY t.created_at, t.id`),
    tx.execute(sql`
      SELECT g.id, ${NEU("g")}, g.name, g.startbestand_cents, g.start_datum::text AS start_datum, g.aktiv
      FROM geldorte g WHERE g.workspace_id = ${ws} AND ${EIGENE("g")} ORDER BY g.created_at, g.id`),
    tx.execute(sql`
      SELECT de.deal_record_id, de.employee_id, de.ist_gefahren, de.lohnart_override, de.pauschale_override_cents
      FROM deal_employees de INNER JOIN employees e ON e.id = de.employee_id AND e.workspace_id = ${ws}
      WHERE ${EIGENE("de")} ORDER BY de.deal_record_id, de.employee_id`),
  ]);

  return {
    mitarbeiterkonto: zeilen<Record<string, unknown>>(konto).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      employeeId: String(r.employee_id),
      employeeName: (r.employee_name as string | null) ?? null,
      datum: String(r.datum),
      kind: String(r.kind),
      quelle: (r.quelle as string | null) ?? null,
      betragCents: cent(String(r.amount)),
      firmaId: (r.operating_company_id as string | null) ?? null,
      dealId: (r.deal_record_id as string | null) ?? null,
      geldortId: (r.geldort_id as string | null) ?? null,
      beschreibung: (r.description as string | null) ?? null,
      notiz: (r.notes as string | null) ?? null,
      storniertVonId: (r.storniert_von_id as string | null) ?? null,
      ersetztId: (r.ersetzt_id as string | null) ?? null,
      sammelId: (r.sammel_id as string | null) ?? null,
      pruefen: (r.pruefen as string | null) ?? null,
    })),
    zuordnungen: zeilen<Record<string, unknown>>(zuo).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      auszahlungId: String(r.auszahlung_id),
      forderungId: String(r.forderung_id),
      betragCents: Number(r.betrag_cents),
    })),
    umbuchungen: zeilen<Record<string, unknown>>(umb).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      datum: String(r.datum),
      betragCents: Number(r.betrag_cents),
      vonGeldortId: (r.von_geldort_id as string | null) ?? null,
      nachGeldortId: (r.nach_geldort_id as string | null) ?? null,
      art: String(r.art),
      notiz: (r.notiz as string | null) ?? null,
      storniertVonId: (r.storniert_von_id as string | null) ?? null,
    })),
    ausgaben: zeilen<Record<string, unknown>>(ausg).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      datum: String(r.datum),
      betragCents: cent(String(r.amount)),
      kategorie: String(r.kategorie),
      dealId: (r.deal_record_id as string | null) ?? null,
      firmaId: (r.operating_company_id as string | null) ?? null,
      zahlendeFirmaId: (r.paying_operating_company_id as string | null) ?? null,
      geldortId: (r.geldort_id as string | null) ?? null,
      beschreibung: (r.description as string | null) ?? null,
      belegnummer: (r.receipt_number as string | null) ?? null,
      stornoVonId: (r.storno_von_expense_id as string | null) ?? null,
    })),
    anteile: zeilen<Record<string, unknown>>(ant).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      ausgabeId: String(r.expense_id),
      dealId: String(r.deal_record_id),
      betragCents: Number(r.betrag_cents),
    })),
    zeiten: zeilen<Record<string, unknown>>(zeit).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      dealId: (r.deal_record_id as string | null) ?? null,
      employeeId: String(r.employee_id),
      datum: String(r.datum),
      startAt: alsIso(r.start_at) ?? String(r.start_at),
      endAt: alsIso(r.end_at),
      pauseMinuten: Number(r.break_minutes ?? 0),
    })),
    geldorte: zeilen<Record<string, unknown>>(orte).map((r) => ({
      id: String(r.id),
      neu: r.neu === true,
      name: String(r.name),
      startbestandCents: Number(r.startbestand_cents),
      startDatum: String(r.start_datum),
      aktiv: r.aktiv === true,
    })),
    team: zeilen<Record<string, unknown>>(team).map((r) => ({
      dealId: String(r.deal_record_id),
      employeeId: String(r.employee_id),
      istGefahren: r.ist_gefahren === true,
      lohnartOverride: (r.lohnart_override as string | null) ?? null,
      pauschaleOverrideCents: r.pauschale_override_cents === null || r.pauschale_override_cents === undefined ? null : Number(r.pauschale_override_cents),
    })),
  };
}
