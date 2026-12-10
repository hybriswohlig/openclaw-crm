/**
 * Auftragsdatum für die Frage „Altauftrag?“ (Lohn, Nachtrag 4), als SQL-Ausdruck
 * für Sammelabfragen (Prüfliste, Startskript). Gleiche Quellen und Reihenfolge
 * wie `auftragsDatum` in services/lohn.ts:
 *   1. Termin wie `dealTerminLesen` (services/einsatz.ts), das Datum, das auch
 *      die Lohnzeile bekommt: jüngste Terminwahl des Kunden, sonst `move_date`;
 *   2. sonst `move_completed_at` als Tag in Berlin;
 *   3. sonst `created_at` des Auftrags als Tag in Berlin.
 * Zeitstempel ohne Zeitzone gelten als UTC (so schreibt die App sie).
 * Ergebnis: Text JJJJ-MM-TT. `r` ist der Alias der Tabelle `records`.
 */
import { sql, type SQL } from "drizzle-orm";

export function auftragsDatumSql(ws: string, r: string = "r"): SQL {
  const rec = sql.raw(r);
  return sql`COALESCE(
    (SELECT left(s.selected_date::text, 10) FROM customer_date_selections s
       WHERE s.workspace_id = ${ws} AND s.deal_record_id = ${rec}.id
       ORDER BY s.selected_at DESC LIMIT 1),
    (SELECT left(v.date_value::text, 10) FROM record_values v
       INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_date' AND a.object_id = ${rec}.object_id
       WHERE v.record_id = ${rec}.id AND v.date_value IS NOT NULL
       ORDER BY v.sort_order, v.id LIMIT 1),
    (SELECT to_char((MIN(v.timestamp_value) AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') FROM record_values v
       INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_completed_at' AND a.object_id = ${rec}.object_id
       WHERE v.record_id = ${rec}.id),
    to_char((${rec}.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD')
  )`;
}

/** Auftragsdatum ohne Termin (Schritte 2 und 3 oben), für die Einzelabfrage. */
export function auftragsDatumOhneTerminSql(ws: string, dealId: string): SQL {
  return sql`
    SELECT COALESCE(
      (SELECT to_char((MIN(v.timestamp_value) AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') FROM record_values v
         INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_completed_at' AND a.object_id = r.object_id
         WHERE v.record_id = r.id),
      to_char((r.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD')
    ) AS datum
    FROM records r
    INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
    WHERE r.id = ${dealId} AND r.deleted_at IS NULL
  `;
}
