/**
 * „Meine Abrechnungen“ der Crew-API (Lohn P2, Entwurf 6): lädt das
 * Mitarbeiterkonto und das Firmengeld der angemeldeten Person. Liest nur.
 * Jede Abfrage ist auf Workspace und Person des Links beschränkt; die
 * Aufbereitung (was gezeigt wird, was nicht) steht rein in `lib/crew/abrechnung.ts`.
 *
 * Firma einer Zeile: gespeicherte Firma, sonst die Firma des Auftrags (wie
 * Übertrag und offene Forderungen). Auftrag: Termin wie im Einsatz
 * (Datumswahl im Kundenportal, sonst `move_date`), Ort und PLZ der
 * Abholadresse (`lageAus`), Art aus Angebot und Anfrage (`jobArtAus`).
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import { employeeLedger, employees, expenses, geldUmbuchungen, geldorte, ledgerZuordnungen, payments } from "@/db/schema";
import {
  eintraegeAus,
  kasseAus,
  saldenAus,
  seite,
  type AbrKontext,
  type AbrZeile,
  type AbrZuordnung,
  type KasseFluss,
  type KasseOrt,
  type SeitenAnfrage,
} from "@/lib/crew/abrechnung";
import type { CrewCashResponse, CrewCompany, CrewMoneyEntriesResponse, CrewMoneyJob, CrewMoneySummary } from "@/lib/crew/contract";
import { alsJson, zeilen } from "@/lib/db-werte";
import { firmaAus, jobArtAus } from "@/lib/crew/logik";
import { betragCentAus, auszahlungBewegtGeld } from "@/services/geld-bewegungen";
import { featureStart } from "@/services/geldorte";
import type { CrewKontext } from "./auth";
import { lageAus, liste, ortAus } from "./jobs";

const ueber = alias(employees, "ueber");
const ersetzt = alias(employeeLedger, "ersetzt");

const iso = (d: Date | string | null | undefined): string => {
  if (!d) return "";
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? "" : x.toISOString();
};

/** Auftrag → Tag, Ort, Art und Firma; nur Deals dieses Workspace. */
async function ladeAuftraege(ws: string, ids: string[]): Promise<Map<string, { job: CrewMoneyJob; firmaId: string | null }>> {
  const out = new Map<string, { job: CrewMoneyJob; firmaId: string | null }>();
  const einzig = [...new Set(ids)].filter((x) => x.length > 0 && x.length <= 100);
  if (einzig.length === 0) return out;
  const rows = zeilen<{ id: string; tag: string | null; adresse_j: unknown; adresse_t: string | null; firma: string | null; lead_type: string | null; service_type: string | null }>(
    await db.execute(sql`
      SELECT r.id,
        COALESCE(
          (SELECT c.selected_date FROM customer_date_selections c WHERE c.deal_record_id = r.id AND c.workspace_id = ${ws} LIMIT 1),
          (SELECT v.date_value FROM record_values v
             INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_date' AND a.object_id = r.object_id
           WHERE v.record_id = r.id AND v.date_value IS NOT NULL ORDER BY v.sort_order, v.id LIMIT 1)
        )::text AS tag,
        (SELECT v.json_value FROM record_values v
           INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_from_address' AND a.object_id = r.object_id
         WHERE v.record_id = r.id ORDER BY v.sort_order, v.id LIMIT 1) AS adresse_j,
        (SELECT v.text_value FROM record_values v
           INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'move_from_address' AND a.object_id = r.object_id
         WHERE v.record_id = r.id ORDER BY v.sort_order, v.id LIMIT 1) AS adresse_t,
        (SELECT v.referenced_record_id FROM record_values v
           INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'operating_company' AND a.object_id = r.object_id
         WHERE v.record_id = r.id ORDER BY v.sort_order, v.id LIMIT 1) AS firma,
        (SELECT v.json_value ->> 'leadType' FROM record_values v
           INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'moving_lead_payload' AND a.object_id = r.object_id
         WHERE v.record_id = r.id ORDER BY v.sort_order, v.id LIMIT 1) AS lead_type,
        (SELECT q.service_type FROM quotations q WHERE q.deal_record_id = r.id ORDER BY q.created_at LIMIT 1) AS service_type
      FROM records r
      INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
      WHERE r.id = ANY(${liste(einzig)})
    `),
  );
  for (const z of rows) {
    const j = alsJson(z.adresse_j);
    const ort = ortAus({ j: j ?? undefined, t: z.adresse_t });
    const lage = lageAus(ort);
    out.set(z.id, {
      job: {
        date: z.tag && /^\d{4}-\d{2}-\d{2}/.test(z.tag) ? z.tag.slice(0, 10) : null,
        town: lage.town,
        district: lage.district,
        type: jobArtAus({ serviceType: z.service_type ?? null, leadType: z.lead_type ?? null }),
      },
      firmaId: z.firma ?? null,
    });
  }
  return out;
}

/** Firma → Marke über den Namen der Betriebsfirma (wie die Jobs). */
async function ladeMarken(ws: string, ids: string[]): Promise<Map<string, CrewCompany | null>> {
  const out = new Map<string, CrewCompany | null>();
  const einzig = [...new Set(ids)];
  if (einzig.length === 0) return out;
  const rows = zeilen<{ id: string; name: string | null }>(
    await db.execute(sql`
      SELECT r.id, (SELECT v.text_value FROM record_values v
          INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'name' AND a.object_id = r.object_id
        WHERE v.record_id = r.id ORDER BY v.sort_order, v.id LIMIT 1) AS name
      FROM records r
      INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'operating_companies'
      WHERE r.id = ANY(${liste(einzig)})
    `),
  );
  for (const r of rows) out.set(r.id, firmaAus(r.name));
  return out;
}

async function kontext(ws: string, ich: string, dealIds: string[], firmaIds: string[]): Promise<{ k: AbrKontext; dealFirma: Map<string, string | null> }> {
  const auftraege = await ladeAuftraege(ws, dealIds);
  const dealFirma = new Map([...auftraege].map(([id, a]) => [id, a.firmaId]));
  const marke = await ladeMarken(ws, [...firmaIds, ...[...dealFirma.values()].filter((x): x is string => !!x)]);
  return { k: { ich, marke, jobs: new Map([...auftraege].map(([id, a]) => [id, a.job])) }, dealFirma };
}

/** Alle Kontozeilen der Person als Einträge (neueste zuerst). */
async function ladeEintraege(c: CrewKontext) {
  const ws = c.workspaceId;
  const ich = c.employee.id;
  const rows = await db
    .select({
      id: employeeLedger.id,
      datum: employeeLedger.date,
      angelegt: employeeLedger.createdAt,
      kind: employeeLedger.kind,
      amount: employeeLedger.amount,
      quelle: employeeLedger.quelle,
      beschreibung: employeeLedger.description,
      storniertVonId: employeeLedger.storniertVonId,
      ersetztId: employeeLedger.ersetztId,
      dealId: employeeLedger.dealRecordId,
      firmaId: employeeLedger.operatingCompanyId,
      paymentMethod: employeeLedger.paymentMethod,
      ueberEmployeeId: employeeLedger.erhaltenUeberEmployeeId,
      ueberName: ueber.name,
      basis: employeeLedger.basis,
      geldortArt: geldorte.art,
      geldortEmployeeId: geldorte.employeeId,
      ausgabeKategorie: expenses.category,
    })
    .from(employeeLedger)
    .leftJoin(ueber, and(eq(ueber.id, employeeLedger.erhaltenUeberEmployeeId), eq(ueber.workspaceId, ws)))
    .leftJoin(geldorte, and(eq(geldorte.id, employeeLedger.geldortId), eq(geldorte.workspaceId, ws)))
    .leftJoin(expenses, and(eq(expenses.id, employeeLedger.expenseId), eq(expenses.workspaceId, ws)))
    .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.employeeId, ich)));

  const ids = rows.map((r) => r.id);
  const zuo: AbrZuordnung[] = ids.length
    ? await db
        .select({ auszahlungId: ledgerZuordnungen.auszahlungId, forderungId: ledgerZuordnungen.forderungId, betragCents: ledgerZuordnungen.betragCents })
        .from(ledgerZuordnungen)
        .innerJoin(employeeLedger, and(eq(employeeLedger.id, ledgerZuordnungen.auszahlungId), eq(employeeLedger.workspaceId, ws)))
        .where(and(eq(ledgerZuordnungen.workspaceId, ws), eq(employeeLedger.employeeId, ich)))
    : [];

  const dealIds = rows.map((r) => r.dealId).filter((x): x is string => !!x);
  const firmaIds = rows.map((r) => r.firmaId).filter((x): x is string => !!x);
  const { k, dealFirma } = await kontext(ws, ich, dealIds, firmaIds);

  const roh: AbrZeile[] = rows.map((r) => ({
    id: r.id,
    datum: r.datum,
    angelegt: iso(r.angelegt),
    kind: r.kind,
    betragCents: betragCentAus(r.amount),
    quelle: r.quelle ?? null,
    beschreibung: r.beschreibung,
    storniertVonId: r.storniertVonId,
    ersetztId: r.ersetztId,
    dealId: r.dealId,
    firmaId: r.firmaId ?? (r.dealId ? dealFirma.get(r.dealId) ?? null : null),
    geldortArt: (r.geldortArt as AbrZeile["geldortArt"]) ?? null,
    geldortEmployeeId: r.geldortEmployeeId ?? null,
    paymentMethod: r.paymentMethod,
    ueberEmployeeId: r.ueberEmployeeId,
    ueberName: r.ueberName ?? null,
    basis: r.basis,
    ausgabeKategorie: r.ausgabeKategorie ?? null,
  }));
  return eintraegeAus(roh, zuo, k);
}

/** Meine Geldorte `person` und die Flüsse darüber. */
async function ladeKasse(c: CrewKontext) {
  const ws = c.workspaceId;
  const ich = c.employee.id;
  const orteRows = await db
    .select({ id: geldorte.id, firmaId: geldorte.operatingCompanyId, startbestandCents: geldorte.startbestandCents, startDatum: geldorte.startDatum })
    .from(geldorte)
    .where(and(eq(geldorte.workspaceId, ws), eq(geldorte.art, "person"), eq(geldorte.employeeId, ich)));
  const orte: KasseOrt[] = orteRows;
  if (orte.length === 0) return kasseAus([], [], { ich, marke: new Map(), jobs: new Map() });
  const ortIds = orte.map((o) => o.id);

  const [zahl, aus, ausg, umb] = await Promise.all([
    db
      .select({ id: payments.id, datum: payments.date, angelegt: payments.createdAt, betrag: payments.amount, geldortId: payments.geldortId, dealId: payments.dealRecordId })
      .from(payments)
      .where(and(eq(payments.workspaceId, ws), inArray(payments.geldortId, ortIds))),
    db
      .select({
        id: employeeLedger.id,
        datum: employeeLedger.date,
        angelegt: employeeLedger.createdAt,
        betrag: employeeLedger.amount,
        geldortId: employeeLedger.geldortId,
        employeeId: employeeLedger.employeeId,
        quelle: employeeLedger.quelle,
        ersetztId: ersetzt.id,
        ersetztQuelle: ersetzt.quelle,
      })
      .from(employeeLedger)
      .leftJoin(ersetzt, and(eq(ersetzt.id, employeeLedger.ersetztId), eq(ersetzt.workspaceId, ws)))
      .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.kind, "payment"), inArray(employeeLedger.geldortId, ortIds))),
    db
      .select({ id: expenses.id, datum: expenses.date, angelegt: expenses.createdAt, betrag: expenses.amount, geldortId: expenses.geldortId, dealId: expenses.dealRecordId })
      .from(expenses)
      .where(and(eq(expenses.workspaceId, ws), inArray(expenses.geldortId, ortIds))),
    db
      .select({
        id: geldUmbuchungen.id,
        datum: geldUmbuchungen.datum,
        angelegt: geldUmbuchungen.createdAt,
        betragCents: geldUmbuchungen.betragCents,
        von: geldUmbuchungen.vonGeldortId,
        nach: geldUmbuchungen.nachGeldortId,
        art: geldUmbuchungen.art,
      })
      .from(geldUmbuchungen)
      .where(and(eq(geldUmbuchungen.workspaceId, ws), or(inArray(geldUmbuchungen.vonGeldortId, ortIds), inArray(geldUmbuchungen.nachGeldortId, ortIds)))),
  ]);

  const leer = { vonGeldortId: null, nachGeldortId: null, dealId: null, employeeId: null, umbuchungArt: null };
  const fluesse: KasseFluss[] = [
    ...zahl.map((z) => ({ ...leer, id: z.id, datum: z.datum, angelegt: iso(z.angelegt), art: "zahlung" as const, betragCents: betragCentAus(z.betrag), nachGeldortId: z.geldortId, dealId: z.dealId })),
    ...aus
      .filter((l) => auszahlungBewegtGeld({ quelle: l.quelle ?? null, ersetzt: l.ersetztId ? { quelle: l.ersetztQuelle ?? null } : null }))
      .map((l) => ({ ...leer, id: l.id, datum: l.datum, angelegt: iso(l.angelegt), art: "auszahlung" as const, betragCents: betragCentAus(l.betrag), vonGeldortId: l.geldortId, employeeId: l.employeeId })),
    ...ausg.map((a) => ({ ...leer, id: a.id, datum: a.datum, angelegt: iso(a.angelegt), art: "ausgabe" as const, betragCents: betragCentAus(a.betrag), vonGeldortId: a.geldortId, dealId: a.dealId })),
    ...umb.map((u) => ({ ...leer, id: u.id, datum: u.datum, angelegt: iso(u.angelegt), art: "umbuchung" as const, betragCents: u.betragCents, vonGeldortId: u.von, nachGeldortId: u.nach, umbuchungArt: u.art })),
  ];
  const dealIds = fluesse.map((f) => f.dealId).filter((x): x is string => !!x);
  const { k } = await kontext(ws, ich, dealIds, orte.map((o) => o.firmaId));
  return kasseAus(orte, fluesse, k);
}

/** `GET /abrechnung`: Saldo je Firma und gesamt, offene Forderungen, Firmengeld. */
export async function crewAbrechnung(c: CrewKontext): Promise<CrewMoneySummary> {
  const [start, eintraege, kasse] = await Promise.all([featureStart(c.workspaceId), ladeEintraege(c), ladeKasse(c)]);
  return { started: start !== null, ...saldenAus(eintraege), cash: kasse.cash, cashTotalCents: kasse.cashTotalCents };
}

/** `GET /abrechnung/buchungen`: Einträge im Zeitraum, seitenweise. */
export async function crewBuchungen(c: CrewKontext, a: SeitenAnfrage): Promise<CrewMoneyEntriesResponse> {
  const { teil, next } = seite(await ladeEintraege(c), a);
  return { entries: teil, next };
}

/** `GET /abrechnung/firmengeld`: Bestand je Firma und Bewegungen im Zeitraum, seitenweise. */
export async function crewFirmengeld(c: CrewKontext, a: SeitenAnfrage): Promise<CrewCashResponse> {
  const k = await ladeKasse(c);
  const { teil, next } = seite(k.movements, a);
  return { cash: k.cash, cashTotalCents: k.cashTotalCents, movements: teil, next };
}
