/**
 * Still gebuchte Kundenzahlungen (`crm_kundenzahlung_buchen` ohne
 * `kundeBenachrichtigen: true`) dauerhaft vermerken, damit auch ein späterer
 * Vorgang am selben Auftrag (Rechnung hochladen, Zahlung bearbeiten oder
 * korrigieren) dem Kunden nichts schickt:
 *
 * 1. Bewertungsanfrage: eine Zeile in `review_vormerkungen` mit art „auto“,
 *    status „verworfen“ und sperre `SPERRE_STILL_GEBUCHT`. Der Cron
 *    `bewertung-auto` legt für einen Auftrag nie eine zweite
 *    Automatik-Vormerkung an. Die Zeile entsteht bei JEDER stillen Buchung,
 *    nicht erst bei voller Zahlung: voll wird ein Auftrag oft erst später
 *    (Stunden-Auftrag ohne Rechnungsbetrag, nächste Zahlung, Nachlass). Die
 *    Listen blenden sie aus; von Hand geht die Anfrage weiter.
 * 2. „Anzahlung erhalten“: ist die vereinbarte Anzahlung mit der stillen
 *    Buchung gedeckt, ein Ereignis `portal.notification_unterdrueckt`, das
 *    `maybeNotifyPortalEvent` wie „schon gesendet“ wertet.
 *
 * Beides läuft in der Transaktion der Zahlung, unter der Sperre je Auftrag
 * (`dublettenSperren`): kein doppelter Eintrag, keine halbe Buchung.
 */
import { sql } from "drizzle-orm";
import { SPERRE_STILL_GEBUCHT } from "@/lib/bewertungen-kunden";
import type { ActivityEventType } from "./activity-events";
import { anzahlungGedeckt } from "./customer-portal-notifications";
import type { DbExecutor } from "./einsatz-personen";

/** Liefert, ob „Anzahlung erhalten“ für diesen Auftrag jetzt abgeschaltet ist. */
export async function stillGebuchtMerken(
  tx: DbExecutor,
  e: { workspaceId: string; dealId: string; firmaId: string | null; userId: string | null }
): Promise<{ anzahlungStumm: boolean }> {
  await tx.execute(sql`
    INSERT INTO review_vormerkungen (
      id, workspace_id, deal_record_id, operating_company_record_id, art, status, sperre,
      faellig_ab, frist_bis, erledigt_at, erledigt_von
    )
    SELECT ${crypto.randomUUID()}::text, ${e.workspaceId}::text, ${e.dealId}::text, ${e.firmaId}::text, 'auto', 'verworfen',
           ${SPERRE_STILL_GEBUCHT}::text, now(), now(), now(), ${e.userId}::text
    WHERE NOT EXISTS (
      SELECT 1 FROM review_vormerkungen m
      WHERE m.workspace_id = ${e.workspaceId} AND m.deal_record_id = ${e.dealId} AND m.sperre = ${SPERRE_STILL_GEBUCHT}
    )
  `);
  if (!(await anzahlungGedeckt(e.dealId, tx))) return { anzahlungStumm: false };
  const typ: ActivityEventType = "portal.notification_unterdrueckt";
  await tx.execute(sql`
    INSERT INTO activity_events (id, workspace_id, record_id, object_slug, event_type, payload, actor_id)
    SELECT ${crypto.randomUUID()}::text, ${e.workspaceId}::text, ${e.dealId}::text, 'deals', ${typ}::text,
           '{"kind":"deposit_received","reason":"still_gebucht"}'::jsonb, ${e.userId}::text
    WHERE NOT EXISTS (
      SELECT 1 FROM activity_events a
      WHERE a.workspace_id = ${e.workspaceId} AND a.record_id = ${e.dealId} AND a.event_type = ${typ}
        AND a.payload->>'kind' = 'deposit_received'
    )
  `);
  return { anzahlungStumm: true };
}

/**
 * Ausdrücklich mit `kundeBenachrichtigen: true` gebucht: die Bewertungs-Automatik
 * gilt für den Auftrag wieder. Eine still gebuchte Anzahlung bleibt still.
 */
export async function stilleSperreAufheben(tx: DbExecutor, workspaceId: string, dealId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM review_vormerkungen
    WHERE workspace_id = ${workspaceId} AND deal_record_id = ${dealId} AND status = 'verworfen' AND sperre = ${SPERRE_STILL_GEBUCHT}
  `);
}
