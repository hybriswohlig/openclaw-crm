/**
 * Zeiten je Auftrag und Person vom Büro eintragen (P3, Claude-Werkzeuge).
 * Eine Zeile in `employee_time_entries` wie ein abgeschlossener Stempel aus
 * dem Portal, gleich freigegeben (`approved`, das Büro hat sie eingetragen).
 * Danach rechnet der Lohnlauf nach Entwurf 4.1 erneut, wenn der Auftrag schon
 * durchgeführt oder bezahlt ist: ohne Lohnzeile wird gebucht, eine vorhandene
 * wird nur markiert („neue Zeiten“), nie still geändert. Jede Abfrage ist auf
 * den Workspace beschränkt.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { dealEmployees, employeeTimeEntries, employees, objects, records } from "@/db/schema";
import { zeilen } from "@/lib/db-werte";
import { LohnAltauftrag } from "@/lib/lohn";
import type { DbExecutor } from "./einsatz-personen";
import { lohnFuerAuftragBuchen, stempelMinuten, type LohnLauf } from "./lohn";

/** Höchstens ein Tag je Eintrag. */
export const ZEIT_MAX_MINUTEN = 24 * 60;

export type ZeitFehlerCode = "AUFTRAG_UNBEKANNT" | "PERSON_UNBEKANNT" | "NICHT_IM_TEAM" | "ZEIT_UNGUELTIG";

export const ZEIT_FEHLER_TEXT: Record<ZeitFehlerCode, string> = {
  AUFTRAG_UNBEKANNT: "Diesen Auftrag gibt es nicht.",
  PERSON_UNBEKANNT: "Diese Person gibt es nicht.",
  NICHT_IM_TEAM: "Die Person ist nicht im Team dieses Auftrags. Trag sie zuerst im Einsatz ein.",
  ZEIT_UNGUELTIG: "Beginn, Ende und Pause passen nicht: Ende nach Beginn, höchstens 24 Stunden, Pause kürzer als die Zeit.",
};

export class ZeitFehler extends Error {
  constructor(readonly code: ZeitFehlerCode) {
    super(ZEIT_FEHLER_TEXT[code]);
    this.name = "ZeitFehler";
  }
}

export interface ZeitEingabe {
  dealId: string;
  employeeId: string;
  /** Kalendertag JJJJ-MM-TT (Berlin). */
  datum: string;
  startAt: Date;
  endAt: Date;
  pauseMinuten: number;
  notiz?: string | null;
}

export interface ZeitEintrag {
  id: string;
  datum: string;
  startAt: string;
  endAt: string | null;
  pauseMinuten: number;
  /** Dauer minus Pause, wie der Lohn sie zählt; null bei laufendem Stempel. */
  minuten: number | null;
  status: string;
}

/** Netto-Minuten eines Eintrags (wie `stempelMinuten`). */
export function nettoMinuten(e: { startAt: Date; endAt: Date | null; breakMinutes: number }): number | null {
  return e.endAt ? stempelMinuten([e]) : null;
}

/** Reine Prüfung: Ende nach Beginn, höchstens 24 Stunden, Pause ganzzahlig und kürzer als die Dauer. */
export function zeitGueltig(e: Pick<ZeitEingabe, "startAt" | "endAt" | "pauseMinuten">): boolean {
  const dauer = Math.round((e.endAt.getTime() - e.startAt.getTime()) / 60000);
  return (
    Number.isFinite(dauer) &&
    dauer > 0 &&
    dauer <= ZEIT_MAX_MINUTEN &&
    Number.isInteger(e.pauseMinuten) &&
    e.pauseMinuten >= 0 &&
    e.pauseMinuten < dauer
  );
}

async function auftragImWorkspace(ex: DbExecutor, ws: string, dealId: string): Promise<boolean> {
  const [row] = await ex
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, eq(objects.id, records.objectId))
    .where(and(eq(records.id, dealId), eq(objects.workspaceId, ws), eq(objects.slug, "deals"), isNull(records.deletedAt)))
    .limit(1);
  return Boolean(row);
}

/** Team-Eintrag der Person am Auftrag: null, wenn sie nicht eingeteilt ist; `bestaetigt` aus `confirmed_at`. */
export async function teamEintrag(ws: string, dealId: string, employeeId: string, ex: DbExecutor = db): Promise<{ bestaetigt: boolean } | null> {
  const [row] = await ex
    .select({ confirmedAt: dealEmployees.confirmedAt })
    .from(dealEmployees)
    .innerJoin(employees, and(eq(employees.id, dealEmployees.employeeId), eq(employees.workspaceId, ws)))
    .where(and(eq(dealEmployees.dealRecordId, dealId), eq(dealEmployees.employeeId, employeeId)))
    .limit(1);
  return row ? { bestaetigt: row.confirmedAt !== null } : null;
}

/** Zeiten einer Person an einem Auftrag, älteste zuerst. */
export async function zeitenDerPerson(ws: string, dealId: string, employeeId: string, ex: DbExecutor = db): Promise<ZeitEintrag[]> {
  const rows = await ex
    .select({
      id: employeeTimeEntries.id,
      datum: employeeTimeEntries.date,
      startAt: employeeTimeEntries.startAt,
      endAt: employeeTimeEntries.endAt,
      breakMinutes: employeeTimeEntries.breakMinutes,
      status: employeeTimeEntries.status,
    })
    .from(employeeTimeEntries)
    .where(
      and(
        eq(employeeTimeEntries.workspaceId, ws),
        eq(employeeTimeEntries.dealRecordId, dealId),
        eq(employeeTimeEntries.employeeId, employeeId)
      )
    )
    .orderBy(asc(employeeTimeEntries.startAt), asc(employeeTimeEntries.id));
  return rows.map((r) => ({
    id: r.id,
    datum: r.datum,
    startAt: r.startAt.toISOString(),
    endAt: r.endAt ? r.endAt.toISOString() : null,
    pauseMinuten: r.breakMinutes,
    minuten: nettoMinuten(r),
    status: r.status,
  }));
}

/** Stufenkategorie des Auftrags (`done_unpaid`, `paid`, …); null ohne Stufe. */
export async function auftragStufenKategorie(ws: string, dealId: string, ex: DbExecutor = db): Promise<string | null> {
  const [row] = zeilen<{ kategorie: string | null }>(
    await ex.execute(sql`
      SELECT st.stage_category AS kategorie
      FROM records r
      INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
      INNER JOIN attributes a ON a.object_id = o.id AND a.slug = 'stage'
      INNER JOIN record_values v ON v.record_id = r.id AND v.attribute_id = a.id
      INNER JOIN statuses st ON st.id = v.text_value AND st.attribute_id = a.id
      WHERE r.id = ${dealId} AND r.deleted_at IS NULL
      LIMIT 1`)
  );
  return row?.kategorie ?? null;
}

/** Ab diesen Stufen ist der Lohnlauf schon gelaufen (Hook „Durchgeführt“): neue Zeiten rechnen erneut. */
const LOHN_STUFEN: ReadonlySet<string> = new Set(["done_unpaid", "paid"]);

/**
 * Einen abgeschlossenen Zeiteintrag anlegen. Die Person muss am Auftrag
 * eingeteilt sein (wie beim Stempeln im Portal). Wirft `ZeitFehler`.
 */
export async function zeitEintragen(ws: string, e: ZeitEingabe, userId: string | null, ex: DbExecutor = db): Promise<{ id: string }> {
  if (!zeitGueltig(e)) throw new ZeitFehler("ZEIT_UNGUELTIG");
  if (!(await auftragImWorkspace(ex, ws, e.dealId))) throw new ZeitFehler("AUFTRAG_UNBEKANNT");
  const [person] = await ex
    .select({ id: employees.id })
    .from(employees)
    .where(and(eq(employees.id, e.employeeId), eq(employees.workspaceId, ws)))
    .limit(1);
  if (!person) throw new ZeitFehler("PERSON_UNBEKANNT");
  if (!(await teamEintrag(ws, e.dealId, e.employeeId, ex))) throw new ZeitFehler("NICHT_IM_TEAM");

  const jetzt = new Date();
  const [row] = await ex
    .insert(employeeTimeEntries)
    .values({
      workspaceId: ws,
      dealRecordId: e.dealId,
      employeeId: e.employeeId,
      date: e.datum,
      startAt: e.startAt,
      endAt: e.endAt,
      breakMinutes: e.pauseMinuten,
      status: "approved",
      notes: e.notiz?.trim() || null,
      approvedByUserId: userId || null,
      approvedAt: jetzt,
    })
    .returning({ id: employeeTimeEntries.id });
  return { id: row.id };
}

/**
 * Zeit eintragen und danach, wenn der Auftrag durchgeführt oder bezahlt ist,
 * den Lohnlauf (`lohnFuerAuftragBuchen`) in derselben Transaktion starten.
 * `lohn` null: der Auftrag ist noch nicht so weit (der Lohn entsteht beim
 * Wechsel auf „Durchgeführt“) oder er ist ein Altauftrag ohne Bestätigung
 * (`altauftrag` true, die Zeit steht trotzdem). Andere Fehler des Laufs (etwa
 * nicht eingerichtet) wirft die Funktion weiter.
 */
export async function zeitEintragenUndRechnen(
  ws: string,
  e: ZeitEingabe,
  userId: string | null,
  opts: { bestaetigt?: boolean },
  ex: DbExecutor
): Promise<{ zeitId: string; stufe: string | null; lohn: LohnLauf | null; altauftrag: boolean }> {
  const { id } = await zeitEintragen(ws, e, userId, ex);
  const stufe = await auftragStufenKategorie(ws, e.dealId, ex);
  if (!stufe || !LOHN_STUFEN.has(stufe)) return { zeitId: id, stufe, lohn: null, altauftrag: false };
  try {
    const lohn = await lohnFuerAuftragBuchen(ws, e.dealId, userId, { bestaetigt: opts.bestaetigt === true }, ex);
    return { zeitId: id, stufe, lohn, altauftrag: false };
  } catch (err) {
    // Der Lauf prüft den Altauftrag, bevor er schreibt: die Transaktion bleibt nutzbar.
    if (err instanceof LohnAltauftrag) return { zeitId: id, stufe, lohn: null, altauftrag: true };
    throw err;
  }
}
