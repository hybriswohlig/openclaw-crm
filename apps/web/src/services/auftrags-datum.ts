/**
 * Auftragsdatum der Lohnlogik: die EINE Regel für „Altauftrag?“ (`istAltauftrag`),
 * für das Prüffenster („Zu prüfen“), für die Startliste des Startskripts und für
 * das Datum, das Lohn- und Spritgeldzeilen bekommen. Gleiche Reihenfolge wie
 * der Kalender (calendar/load-events.ts): das Büro verschiebt Aufträge im Plan
 * über `move_date`, die Terminwahl des Kunden im Portal bleibt dabei stehen.
 *   1. `move_date` des Auftrags;
 *   2. sonst die jüngste Terminwahl des Kunden (`customer_date_selections`);
 *   3. sonst `move_completed_at` als Tag in Berlin;
 *   4. sonst `created_at` des Auftrags als Tag in Berlin.
 * Zeitstempel ohne Zeitzone gelten als UTC (so schreibt die App sie).
 * Ergebnis: Text JJJJ-MM-TT. Für das Datum neuer Lohn- und Spritgeldzeilen gilt
 * dieselbe Kette, nur statt 4. der Buchungstag (`zeilenDatumSql`, `lohnZeilenDatum`).
 *
 * `auftragsDatumSql` ist die Regel als SQL-Ausdruck für Sammelabfragen,
 * `auftragsDatum` liest damit genau einen Auftrag; beide teilen denselben Ausdruck.
 * Nicht `dealTerminLesen` (services/einsatz.ts): das liest die Kundenwahl zuerst.
 */
import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { berlinDateString } from "@/lib/berlin-date";
import { zeilen } from "@/lib/db-werte";
import type { DbExecutor } from "./einsatz-personen";

/** Gemeinsame Teile: Termin (`move_date`, dann Kundenwahl) und `move_completed_at` als Tag in Berlin. */
function teile(ws: string, rec: SQL): SQL[] {
  return [
    sql`(SELECT left(v.date_value::text, 10) FROM record_values v
       INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_date' AND a.object_id = ${rec}.object_id
       WHERE v.record_id = ${rec}.id AND v.date_value IS NOT NULL
       ORDER BY v.sort_order, v.id LIMIT 1)`,
    sql`(SELECT left(s.selected_date::text, 10) FROM customer_date_selections s
       WHERE s.workspace_id = ${ws} AND s.deal_record_id = ${rec}.id
       ORDER BY s.selected_at DESC LIMIT 1)`,
    sql`(SELECT to_char((MIN(v.timestamp_value) AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') FROM record_values v
       INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_completed_at' AND a.object_id = ${rec}.object_id
       WHERE v.record_id = ${rec}.id)`,
  ];
}

/**
 * Auftragsdatum als SQL-Ausdruck (Text JJJJ-MM-TT) für alt/neu und die Prüfliste:
 * die drei Teile, zuletzt der Tag der Anlage. `r` ist der Alias der Tabelle `records`.
 */
export function auftragsDatumSql(ws: string, r: string = "r"): SQL {
  const rec = sql.raw(r);
  return sql`COALESCE(${sql.join(teile(ws, rec), sql`, `)}, to_char((${rec}.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD'))`;
}

/**
 * Datum der Lohn- und Spritgeldzeilen: dieselben drei Teile, aber ohne Termin
 * und ohne `move_completed_at` der Buchungstag `heute` (nicht der Tag der
 * Anlage, sonst landete die Zeile Monate zu früh in jeder Auswertung nach Datum).
 */
export function zeilenDatumSql(ws: string, heute: string, r: string = "r"): SQL {
  const rec = sql.raw(r);
  return sql`COALESCE(${sql.join(teile(ws, rec), sql`, `)}, ${heute})`;
}

async function einzeln(ws: string, dealId: string, ausdruck: SQL, ex: DbExecutor): Promise<string | null> {
  const [z] = zeilen<{ datum: string | null }>(
    await ex.execute(sql`
      SELECT ${ausdruck} AS datum
      FROM records r
      INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
      WHERE r.id = ${dealId} AND r.deleted_at IS NULL
    `)
  );
  return z?.datum ?? null;
}

/** Auftragsdatum eines lebenden Auftrags dieses Workspace; null, wenn es ihn hier nicht gibt. */
export async function auftragsDatum(ws: string, dealId: string, ex: DbExecutor = db): Promise<string | null> {
  return einzeln(ws, dealId, auftragsDatumSql(ws, "r"), ex);
}

/** Datum für neue Lohn- und Spritgeldzeilen (siehe `zeilenDatumSql`); null, wenn es den Auftrag hier nicht gibt. */
export async function lohnZeilenDatum(ws: string, dealId: string, heute: string = berlinDateString(), ex: DbExecutor = db): Promise<string | null> {
  return einzeln(ws, dealId, zeilenDatumSql(ws, heute, "r"), ex);
}
