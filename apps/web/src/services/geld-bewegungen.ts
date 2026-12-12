/**
 * Bewegungen (P1a): vereinigte Liste aus Kundenzahlungen (`payments`),
 * Ausgaben (`expenses`), Auszahlungen im Mitarbeiterkonto (`employee_ledger`,
 * kind = payment) und Umbuchungen (`geld_umbuchungen`). Jede Bewegung ist
 * zugleich ein `Geldfluss`, daraus rechnet `bestandCents` die Bestände.
 *
 * `bewegungenAus` ist rein und getestet. Beträge kommen als numeric-Strings
 * (Euro) aus der Datenbank und werden hier in Cent umgerechnet.
 */
import { and, eq, gte, inArray, isNotNull, lte, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db";
import {
  attributes,
  employeeLedger,
  employees,
  expenses,
  geldUmbuchungen,
  geldorte,
  objects,
  payments,
  recordValues,
  records,
} from "@/db/schema";
import { ledgerDelta } from "@/lib/employee-ledger";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import {
  bestandCents,
  type Bewegung,
  type BewegungArt,
  type GeldortAnsicht,
  type GeldUebersicht,
  type UmbuchungArt,
} from "@/lib/geldorte";
import { euroZuCent } from "@/lib/kosten-aufteilen";
import type { DbExecutor } from "@/services/einsatz-personen";
import { ladeFirmen } from "@/services/geldorte";

// ─── Rohzeilen ────────────────────────────────────────────────────────────────

export interface ZahlungRoh {
  id: string;
  datum: string;
  /** numeric(14,2) als String, Storno negativ. */
  betrag: string;
  geldortId: string | null;
  firmaId: string | null;
  zahler: string | null;
  dealId: string | null;
  dealName: string | null;
  /** Wer kassiert hat (Mitarbeiter-App). */
  employeeId: string | null;
  employeeName: string | null;
  beleg: string | null;
  /** Zu dieser Zahlung gibt es eine Stornozeile. */
  storniert?: boolean;
}

export interface AusgabeRoh {
  id: string;
  datum: string;
  betrag: string;
  geldortId: string | null;
  firmaId: string | null;
  beschreibung: string | null;
  /** Wert aus `expense_category`. */
  kategorie: string;
  dealId: string | null;
  dealName: string | null;
  /** Mitarbeiter hat privat ausgelegt. */
  bezahltVonEmployeeId: string | null;
  employeeName: string | null;
  beleg: string | null;
  /** Zu dieser Ausgabe gibt es eine Stornozeile (P1b). */
  storniert?: boolean;
  /** Anzahl Anteile einer geteilten Ausgabe (P1b). */
  anteile?: number;
}

export interface AuszahlungRoh {
  id: string;
  datum: string;
  /** Gegenzeilen negativ. */
  betrag: string;
  geldortId: string | null;
  firmaId: string | null;
  employeeId: string;
  employeeName: string | null;
  dealId: string | null;
  dealName: string | null;
  sammelId: string | null;
  /** Gegenzeile, die diese Zeile storniert hat. */
  storniertVonId?: string | null;
  /** Herkunft (`quelle`); Altzeilen von vor dem Start null. */
  quelle: string | null;
  /**
   * Nur bei einer Gegenzeile (`korrektur`): die Zeile, die sie zurückbucht
   * (`ersetzt_id`), mit deren Herkunft. null, wenn es keine gibt.
   */
  ersetzt: { quelle: string | null } | null;
}

/** Herkünfte einer Auszahlungszeile, bei der wirklich Geld geflossen ist (null = Altzahlung). */
function zahltAus(quelle: string | null): boolean {
  return quelle === null || quelle === "auszahlung" || quelle === "vorschuss";
}

/**
 * Hat diese `payment`-Zeile des Mitarbeiterkontos Geld bewegt? Ja bei einer
 * Auszahlung oder einem Vorschuss, bei einer Altzahlung (`quelle` null, Ort
 * unbekannt, aber gezahlt) und bei der Gegenzeile, die eine solche Zahlung
 * storniert. Nein beim Übertrag des Altsaldos (`uebertrag`) und seiner
 * Gegenbuchung (`korrektur` ohne `ersetzt_id`): das Paar verschiebt nur den
 * Altsaldo im Konto, es ist kein Geld geflossen und nichts storniert worden.
 * Diese Zeilen bleiben im Konto der Person, gehören aber nicht in die
 * Bewegungen und nicht in „rein“ und „raus“.
 */
export function auszahlungBewegtGeld(z: Pick<AuszahlungRoh, "quelle" | "ersetzt">): boolean {
  if (z.quelle === "korrektur") return z.ersetzt !== null && zahltAus(z.ersetzt.quelle);
  return zahltAus(z.quelle);
}

export interface UmbuchungRoh {
  id: string;
  datum: string;
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
  art: UmbuchungArt;
  notiz: string | null;
  /** Firma des Von-Geldorts, sonst des Nach-Geldorts. */
  firmaId: string | null;
  /** Storno-Umbuchung, die diese Zeile storniert hat. */
  storniertVonId?: string | null;
}

export const UMBUCHUNG_ART_TEXT: Record<UmbuchungArt, string> = {
  abhebung: "Abhebung",
  einzahlung: "Einzahlung",
  abgabe: "Bargeldabgabe",
  inhaber: "Inhaber",
  firmenausgleich: "Ausgleich zwischen den Firmen",
  sonstiges: "Sonstiges",
  storno: "Storno",
};

const KATEGORIE_TEXT = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k.label]));

/** numeric-String („-50.00“) → Cent mit Vorzeichen. Wirft bei ungültigem Wert. */
export function betragCentAus(betrag: string): number {
  const s = betrag.trim();
  const negativ = s.startsWith("-");
  const cent = euroZuCent(negativ ? s.slice(1) : s);
  if (cent === null) throw new Error(`Ungültiger Betrag: ${betrag}`);
  return negativ ? -cent : cent;
}

/**
 * Richtung aus dem Vorzeichen: positiver Betrag fließt in `normal`, negativer
 * (Storno, Gegenzeile) als positiver Betrag in die Gegenrichtung und heißt
 * `umkehr`. Ohne Geldort bleiben beide Orte leer, dann trägt nur `umkehr`
 * die Richtung.
 */
function gerichtet(
  betrag: string,
  geldortId: string | null,
  normal: "nach" | "von"
): Pick<Bewegung, "betragCents" | "vonGeldortId" | "nachGeldortId" | "umkehr"> {
  const cent = betragCentAus(betrag);
  const umkehr = cent < 0;
  const richtung = umkehr ? (normal === "nach" ? "von" : "nach") : normal;
  return {
    betragCents: Math.abs(cent),
    vonGeldortId: richtung === "von" ? geldortId : null,
    nachGeldortId: richtung === "nach" ? geldortId : null,
    umkehr,
  };
}

function ohneOrt(text: string, geldortId: string | null): string {
  return geldortId ? text : `${text} (Geldort unbekannt)`;
}

export function bewegungenAus(e: {
  zahlungen: ZahlungRoh[];
  ausgaben: AusgabeRoh[];
  auszahlungen: AuszahlungRoh[];
  umbuchungen: UmbuchungRoh[];
}): Bewegung[] {
  const liste: Bewegung[] = [];

  for (const z of e.zahlungen) {
    liste.push({
      id: z.id,
      art: "einnahme",
      datum: z.datum,
      ...gerichtet(z.betrag, z.geldortId, "nach"),
      firmaId: z.firmaId,
      text: ohneOrt(z.zahler?.trim() || "Kundenzahlung", z.geldortId),
      dealId: z.dealId,
      dealName: z.dealName,
      employeeId: z.employeeId,
      employeeName: z.employeeName,
      beleg: z.beleg,
      sammelId: null,
      umbuchungArt: null,
      storniert: !!z.storniert,
    });
  }

  for (const a of e.ausgaben) {
    const grund = a.beschreibung?.trim() || KATEGORIE_TEXT.get(a.kategorie) || a.kategorie;
    // Privat ausgelegt: kein Geldort, bis die Erstattung ausgezahlt wird (Entwurf 3.2).
    const text =
      !a.geldortId && a.bezahltVonEmployeeId
        ? `${grund} (privat ausgelegt von ${a.employeeName ?? "Mitarbeiter"})`
        : ohneOrt(grund, a.geldortId);
    liste.push({
      id: a.id,
      art: "ausgabe",
      datum: a.datum,
      ...gerichtet(a.betrag, a.geldortId, "von"),
      firmaId: a.firmaId,
      text,
      dealId: a.dealId,
      dealName: a.dealName,
      employeeId: a.bezahltVonEmployeeId,
      employeeName: a.bezahltVonEmployeeId ? a.employeeName : null,
      beleg: a.beleg,
      sammelId: null,
      umbuchungArt: null,
      storniert: !!a.storniert,
      anteile: a.anteile ?? 0,
      privat: !!a.bezahltVonEmployeeId,
    });
  }

  for (const l of e.auszahlungen) {
    if (!auszahlungBewegtGeld(l)) continue;
    const an = `Auszahlung an ${l.employeeName ?? "Mitarbeiter"}`;
    liste.push({
      id: l.id,
      art: "auszahlung",
      datum: l.datum,
      ...gerichtet(l.betrag, l.geldortId, "von"),
      firmaId: l.firmaId,
      // Altzahlung von vor dem Start: gezahlt, aber ohne Zuordnung und meist ohne Geldort.
      text: ohneOrt(l.quelle === null ? `Altbuchung: ${an}` : an, l.geldortId),
      dealId: l.dealId,
      dealName: l.dealName,
      employeeId: l.employeeId,
      employeeName: l.employeeName,
      beleg: null,
      sammelId: l.sammelId,
      umbuchungArt: null,
      storniert: !!l.storniertVonId,
    });
  }

  for (const u of e.umbuchungen) {
    const notiz = u.notiz?.trim();
    liste.push({
      id: u.id,
      art: "umbuchung",
      datum: u.datum,
      betragCents: u.betragCents,
      vonGeldortId: u.vonGeldortId,
      nachGeldortId: u.nachGeldortId,
      umkehr: false,
      firmaId: u.firmaId,
      text: notiz ? `${UMBUCHUNG_ART_TEXT[u.art]}: ${notiz}` : UMBUCHUNG_ART_TEXT[u.art],
      dealId: null,
      dealName: null,
      employeeId: null,
      employeeName: null,
      beleg: null,
      sammelId: null,
      umbuchungArt: u.art,
      storniert: !!u.storniertVonId,
    });
  }

  return liste.sort((a, b) => {
    if (a.datum !== b.datum) return a.datum < b.datum ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

// ─── Datenbank ────────────────────────────────────────────────────────────────

const STUECK = 1000;

function stuecke<T>(liste: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < liste.length; i += STUECK) out.push(liste.slice(i, i + STUECK));
  return out;
}

/** Name und aktuelle Betriebsfirma je Auftrag (nur Aufträge dieses Workspace). Mit `ex` in der Transaktion des Aufrufers. */
export async function dealInfos(
  ws: string,
  ids: string[],
  ex: DbExecutor = db,
): Promise<Map<string, { name: string | null; firmaId: string | null }>> {
  const out = new Map<string, { name: string | null; firmaId: string | null }>();
  const einzig = [...new Set(ids)];
  if (einzig.length === 0) return out;
  const [obj] = await ex
    .select({ id: objects.id })
    .from(objects)
    .where(and(eq(objects.workspaceId, ws), eq(objects.slug, "deals")))
    .limit(1);
  if (!obj) return out;
  const attrs = await ex
    .select({ id: attributes.id, slug: attributes.slug })
    .from(attributes)
    .where(and(eq(attributes.objectId, obj.id), inArray(attributes.slug, ["name", "operating_company"])));
  const nameId = attrs.find((a) => a.slug === "name")?.id ?? null;
  const firmaAttrId = attrs.find((a) => a.slug === "operating_company")?.id ?? null;
  if (!nameId && !firmaAttrId) return out;
  const attrIds = [nameId, firmaAttrId].filter((x): x is string => !!x);
  for (const teil of stuecke(einzig)) {
    const werte = await ex
      .select({
        recordId: recordValues.recordId,
        attributeId: recordValues.attributeId,
        text: recordValues.textValue,
        ref: recordValues.referencedRecordId,
      })
      .from(recordValues)
      .innerJoin(records, eq(records.id, recordValues.recordId))
      .where(
        and(
          eq(records.objectId, obj.id),
          inArray(recordValues.recordId, teil),
          inArray(recordValues.attributeId, attrIds)
        )
      );
    for (const w of werte) {
      const info = out.get(w.recordId) ?? { name: null, firmaId: null };
      if (w.attributeId === nameId) info.name = w.text?.trim() || null;
      if (w.attributeId === firmaAttrId) info.firmaId = w.ref ?? null;
      out.set(w.recordId, info);
    }
  }
  return out;
}

interface RohFilter {
  von?: string;
  bis?: string;
  art?: BewegungArt;
  /** Nur Zeilen mit Geldort und ohne Auftragsdetails (für Bestände). */
  nurBestand?: boolean;
}

function zeitraum(spalte: typeof payments.date | typeof expenses.date | typeof employeeLedger.date | typeof geldUmbuchungen.datum, f: RohFilter): SQL[] {
  const out: SQL[] = [];
  if (f.von) out.push(gte(spalte, f.von));
  if (f.bis) out.push(lte(spalte, f.bis));
  return out;
}

/** Die Zeile, die eine Gegenzeile zurückbucht (`ersetzt_id`), für `auszahlungBewegtGeld`. */
const ersetzteZeile = alias(employeeLedger, "ersetzte_zeile");

function ersetztJoin(ws: string): SQL {
  return and(eq(ersetzteZeile.id, employeeLedger.ersetztId), eq(ersetzteZeile.workspaceId, ws))!;
}

type OrtInfo = { firmaId: string; art: string; employeeId: string | null };

async function ladeOrtInfos(ws: string): Promise<Map<string, OrtInfo>> {
  const rows = await db
    .select({ id: geldorte.id, firmaId: geldorte.operatingCompanyId, art: geldorte.art, employeeId: geldorte.employeeId })
    .from(geldorte)
    .where(eq(geldorte.workspaceId, ws));
  return new Map(rows.map((r) => [r.id, { firmaId: r.firmaId, art: r.art, employeeId: r.employeeId }]));
}

async function ladeRoh(ws: string, f: RohFilter, orte: Map<string, OrtInfo>) {
  const will = (a: BewegungArt) => !f.art || f.art === a;

  const [zahlRows, ausgRows, ausRows, umbRows] = await Promise.all([
    will("einnahme")
      ? db
          .select({
            id: payments.id,
            datum: payments.date,
            betrag: payments.amount,
            geldortId: payments.geldortId,
            firmaId: payments.operatingCompanyId,
            zahler: payments.payer,
            dealId: payments.dealRecordId,
            employeeId: payments.employeeId,
            employeeName: employees.name,
            beleg: payments.receiptNumber,
            // Gibt es eine Stornozeile zu dieser Zahlung? (eindeutig je Original)
            storniert: sql<boolean>`exists (select 1 from payments s where s.storno_von_payment_id = "payments"."id" and s.workspace_id = ${ws})`,
          })
          .from(payments)
          .leftJoin(employees, and(eq(employees.id, payments.employeeId), eq(employees.workspaceId, ws)))
          .where(
            and(
              eq(payments.workspaceId, ws),
              ...zeitraum(payments.date, f),
              ...(f.nurBestand ? [isNotNull(payments.geldortId)] : [])
            )
          )
      : Promise.resolve([]),
    will("ausgabe")
      ? db
          .select({
            id: expenses.id,
            datum: expenses.date,
            betrag: expenses.amount,
            geldortId: expenses.geldortId,
            firmaId: expenses.operatingCompanyId,
            beschreibung: expenses.description,
            kategorie: expenses.category,
            dealId: expenses.dealRecordId,
            bezahltVonEmployeeId: expenses.bezahltVonEmployeeId,
            employeeName: employees.name,
            beleg: expenses.receiptNumber,
            storniert: sql<boolean>`exists (select 1 from expenses s where s.storno_von_expense_id = "expenses"."id" and s.workspace_id = ${ws})`,
            anteile: sql<number>`(select count(*)::int from expense_allocations a where a.expense_id = "expenses"."id" and a.workspace_id = ${ws})`,
          })
          .from(expenses)
          .leftJoin(employees, and(eq(employees.id, expenses.bezahltVonEmployeeId), eq(employees.workspaceId, ws)))
          .where(
            and(
              eq(expenses.workspaceId, ws),
              ...zeitraum(expenses.date, f),
              ...(f.nurBestand ? [isNotNull(expenses.geldortId)] : [])
            )
          )
      : Promise.resolve([]),
    will("auszahlung")
      ? db
          .select({
            id: employeeLedger.id,
            datum: employeeLedger.date,
            betrag: employeeLedger.amount,
            geldortId: employeeLedger.geldortId,
            firmaId: employeeLedger.operatingCompanyId,
            employeeId: employeeLedger.employeeId,
            employeeName: employees.name,
            dealId: employeeLedger.dealRecordId,
            sammelId: employeeLedger.sammelId,
            storniertVonId: employeeLedger.storniertVonId,
            quelle: employeeLedger.quelle,
            ersetztId: ersetzteZeile.id,
            ersetztQuelle: ersetzteZeile.quelle,
          })
          .from(employeeLedger)
          .leftJoin(employees, and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws)))
          .leftJoin(ersetzteZeile, ersetztJoin(ws))
          .where(
            and(
              eq(employeeLedger.workspaceId, ws),
              eq(employeeLedger.kind, "payment"),
              ...zeitraum(employeeLedger.date, f),
              ...(f.nurBestand ? [isNotNull(employeeLedger.geldortId)] : [])
            )
          )
      : Promise.resolve([]),
    will("umbuchung")
      ? db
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
          .where(and(eq(geldUmbuchungen.workspaceId, ws), ...zeitraum(geldUmbuchungen.datum, f)))
      : Promise.resolve([]),
  ]);

  const deals = f.nurBestand
    ? new Map<string, { name: string | null; firmaId: string | null }>()
    : await dealInfos(
        ws,
        [...zahlRows, ...ausgRows, ...ausRows].map((r) => r.dealId).filter((x): x is string => !!x)
      );
  const deal = (id: string | null) => (id ? deals.get(id) : undefined);

  // Firma: gespeicherte Firma der Zeile, sonst die aktuelle Firma des Auftrags.
  const zahlungen: ZahlungRoh[] = zahlRows.map((r) => ({
    ...r,
    firmaId: r.firmaId ?? deal(r.dealId)?.firmaId ?? null,
    dealName: deal(r.dealId)?.name ?? null,
  }));
  const ausgaben: AusgabeRoh[] = ausgRows.map((r) => ({
    ...r,
    firmaId: r.firmaId ?? deal(r.dealId)?.firmaId ?? null,
    dealName: deal(r.dealId)?.name ?? null,
  }));
  const auszahlungen: AuszahlungRoh[] = ausRows.map(({ ersetztId, ersetztQuelle, ...r }) => ({
    ...r,
    ersetzt: ersetztId ? { quelle: ersetztQuelle } : null,
    firmaId: r.firmaId ?? deal(r.dealId)?.firmaId ?? null,
    dealName: deal(r.dealId)?.name ?? null,
  }));
  const umbuchungen: UmbuchungRoh[] = umbRows.map((r) => ({
    ...r,
    firmaId:
      (r.vonGeldortId ? orte.get(r.vonGeldortId)?.firmaId : undefined) ??
      (r.nachGeldortId ? orte.get(r.nachGeldortId)?.firmaId : undefined) ??
      null,
  }));
  return { zahlungen, ausgaben, auszahlungen, umbuchungen };
}

/**
 * `GET /api/v1/geld/bewegungen`. Zeitraum und Art filtern schon in der
 * Abfrage; Firma, Geldort und Person danach auf den fertigen Bewegungen:
 * - Firma: Firma der Zeile oder Firma eines ihrer Geldorte.
 * - Geldort: von oder nach.
 * - Person: Person der Zeile oder ein `person`-Geldort dieser Person.
 */
export async function ladeBewegungen(
  ws: string,
  filter: { firmaId?: string; geldortId?: string; art?: BewegungArt; von?: string; bis?: string; employeeId?: string }
): Promise<Bewegung[]> {
  const orte = await ladeOrtInfos(ws);
  const roh = await ladeRoh(ws, { von: filter.von, bis: filter.bis, art: filter.art }, orte);
  const ortFirma = (id: string | null) => (id ? orte.get(id)?.firmaId ?? null : null);
  const ortPerson = (id: string | null) => {
    const o = id ? orte.get(id) : undefined;
    return o?.art === "person" ? o.employeeId : null;
  };
  return bewegungenAus(roh).filter((b) => {
    if (filter.firmaId) {
      const f = filter.firmaId;
      if (b.firmaId !== f && ortFirma(b.vonGeldortId) !== f && ortFirma(b.nachGeldortId) !== f) return false;
    }
    if (filter.geldortId && b.vonGeldortId !== filter.geldortId && b.nachGeldortId !== filter.geldortId) return false;
    if (filter.employeeId) {
      const p = filter.employeeId;
      if (b.employeeId !== p && ortPerson(b.vonGeldortId) !== p && ortPerson(b.nachGeldortId) !== p) return false;
    }
    return true;
  });
}

/**
 * Bestand eines Geldorts in der Transaktion des Aufrufers: dieselbe Rechnung
 * wie die Übersicht (`bewegungenAus` + `bestandCents`), aber nur über die
 * Zeilen dieses Orts. null, wenn es den Geldort in diesem Workspace nicht
 * gibt. Wer danach bucht, sperrt den Geldort vorher (`FOR UPDATE`).
 */
export async function geldortBestandCents(ex: DbExecutor, ws: string, ortId: string): Promise<number | null> {
  const [ort] = await ex
    .select({ id: geldorte.id, startbestandCents: geldorte.startbestandCents, startDatum: geldorte.startDatum })
    .from(geldorte)
    .where(and(eq(geldorte.id, ortId), eq(geldorte.workspaceId, ws)))
    .limit(1);
  if (!ort) return null;
  const [zahl, ausg, aus, umb] = await Promise.all([
    ex
      .select({ id: payments.id, datum: payments.date, betrag: payments.amount })
      .from(payments)
      .where(and(eq(payments.workspaceId, ws), eq(payments.geldortId, ortId))),
    ex
      .select({ id: expenses.id, datum: expenses.date, betrag: expenses.amount, kategorie: expenses.category })
      .from(expenses)
      .where(and(eq(expenses.workspaceId, ws), eq(expenses.geldortId, ortId))),
    ex
      .select({
        id: employeeLedger.id,
        datum: employeeLedger.date,
        betrag: employeeLedger.amount,
        employeeId: employeeLedger.employeeId,
        quelle: employeeLedger.quelle,
        ersetztId: ersetzteZeile.id,
        ersetztQuelle: ersetzteZeile.quelle,
      })
      .from(employeeLedger)
      .leftJoin(ersetzteZeile, ersetztJoin(ws))
      .where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.kind, "payment"), eq(employeeLedger.geldortId, ortId))),
    ex
      .select({
        id: geldUmbuchungen.id,
        datum: geldUmbuchungen.datum,
        betragCents: geldUmbuchungen.betragCents,
        vonGeldortId: geldUmbuchungen.vonGeldortId,
        nachGeldortId: geldUmbuchungen.nachGeldortId,
        art: geldUmbuchungen.art,
      })
      .from(geldUmbuchungen)
      .where(and(eq(geldUmbuchungen.workspaceId, ws), or(eq(geldUmbuchungen.vonGeldortId, ortId), eq(geldUmbuchungen.nachGeldortId, ortId)))),
  ]);
  const ohne = { firmaId: null, dealId: null, dealName: null };
  const fluesse = bewegungenAus({
    zahlungen: zahl.map((z) => ({ ...z, ...ohne, geldortId: ortId, zahler: null, employeeId: null, employeeName: null, beleg: null })),
    ausgaben: ausg.map((a) => ({ ...a, ...ohne, geldortId: ortId, beschreibung: null, bezahltVonEmployeeId: null, employeeName: null, beleg: null })),
    auszahlungen: aus.map(({ ersetztId, ersetztQuelle, ...l }) => ({
      ...l,
      ...ohne,
      geldortId: ortId,
      employeeName: null,
      sammelId: null,
      ersetzt: ersetztId ? { quelle: ersetztQuelle } : null,
    })),
    umbuchungen: umb.map((u) => ({ ...u, notiz: null, firmaId: null })),
  });
  return bestandCents(ort, fluesse);
}

/**
 * Offene Löhne aus Ledger-Zeilen (Delta mit Vorzeichen wie `ledgerDelta`).
 * Je Person: Hat sie keine Zeile ohne Firma, zählen nur die positiven Salden
 * je Firma (ein Vorschuss bei einer Firma hebt keine Schuld bei der anderen
 * auf). Hat sie eine Zeile ohne Firma (ältere freie Buchung), lässt sich
 * diese keiner Firma zuordnen; dann zählt der Gesamtsaldo der Person, nicht
 * unter 0.
 */
export function offeneLoehneAus(
  zeilen: { employeeId: string; firmaId: string | null; deltaCents: number }[],
): number {
  const personen = new Map<string, { firmen: Map<string, number>; ohneFirma: boolean }>();
  for (const z of zeilen) {
    let p = personen.get(z.employeeId);
    if (!p) {
      p = { firmen: new Map(), ohneFirma: false };
      personen.set(z.employeeId, p);
    }
    if (z.firmaId === null) p.ohneFirma = true;
    const key = z.firmaId ?? "";
    p.firmen.set(key, (p.firmen.get(key) ?? 0) + z.deltaCents);
  }
  let summe = 0;
  for (const p of personen.values()) {
    const salden = [...p.firmen.values()];
    if (p.ohneFirma) {
      summe += Math.max(0, salden.reduce((a, b) => a + b, 0));
    } else {
      for (const s of salden) if (s > 0) summe += s;
    }
  }
  return summe;
}

/** Offene Löhne des Workspace aus `employee_ledger` (siehe `offeneLoehneAus`). */
async function offeneLoehneCents(ws: string): Promise<number> {
  const rows = await db
    .select({
      employeeId: employeeLedger.employeeId,
      firmaId: employeeLedger.operatingCompanyId,
      kind: employeeLedger.kind,
      amount: employeeLedger.amount,
    })
    .from(employeeLedger)
    .where(eq(employeeLedger.workspaceId, ws));
  return offeneLoehneAus(
    rows.map((r) => ({
      employeeId: r.employeeId,
      firmaId: r.firmaId,
      deltaCents: ledgerDelta(r.kind, betragCentAus(r.amount)),
    })),
  );
}

/** `GET /api/v1/geld/uebersicht`. */
export async function ladeGeldUebersicht(ws: string): Promise<GeldUebersicht> {
  // Dynamisch: der Dienst der Firmenverrechnung liest selbst aus dieser Datei.
  const { firmenStand: ladeFirmenStand } = await import("./firmenverrechnung");
  const [alleOrte, firmen, personen, offen, firmenStand] = await Promise.all([
    db.select().from(geldorte).where(eq(geldorte.workspaceId, ws)),
    ladeFirmen(ws),
    db.select({ id: employees.id, name: employees.name }).from(employees).where(eq(employees.workspaceId, ws)),
    offeneLoehneCents(ws),
    ladeFirmenStand(ws),
  ]);
  const orteInfo = new Map<string, OrtInfo>(
    alleOrte.map((o) => [o.id, { firmaId: o.operatingCompanyId, art: o.art, employeeId: o.employeeId }])
  );
  const fluesse = bewegungenAus(await ladeRoh(ws, { nurBestand: true }, orteInfo));
  const firmaName = new Map(firmen.map((f) => [f.id, f.name]));
  const personName = new Map(personen.map((p) => [p.id, p.name]));

  const ansichten: GeldortAnsicht[] = alleOrte.map((o) => ({
    id: o.id,
    firmaId: o.operatingCompanyId,
    firmaName: firmaName.get(o.operatingCompanyId) ?? "Unbekannte Firma",
    art: o.art,
    name: o.name,
    liegtBei:
      o.liegtBeiText?.trim() ||
      (o.liegtBeiEmployeeId ? personName.get(o.liegtBeiEmployeeId) ?? null : null) ||
      (o.art === "person" && o.employeeId ? personName.get(o.employeeId) ?? null : null),
    employeeId: o.employeeId,
    bestandCents: bestandCents(o, fluesse),
    aktiv: o.aktiv,
    startbestandCents: o.startbestandCents,
    startDatum: o.startDatum,
  }));

  // Schuld an den Inhaber: negative Bestände der Inhaber-Geldorte, auch inaktiver.
  const inhaberSchulden = ansichten
    .filter((o) => o.art === "inhaber" && o.bestandCents < 0)
    .map((o) => ({ geldortId: o.id, geldortName: o.name, firmaId: o.firmaId, firmaName: o.firmaName, betragCents: -o.bestandCents }))
    .sort((a, b) => a.firmaName.localeCompare(b.firmaName, "de") || a.geldortName.localeCompare(b.geldortName, "de"));
  const inhaberSchuldCents = inhaberSchulden.reduce((s, o) => s + o.betragCents, 0);

  const orte = ansichten
    .filter((o) => o.aktiv)
    .sort(
      (a, b) =>
        a.firmaName.localeCompare(b.firmaName, "de") ||
        a.art.localeCompare(b.art) ||
        a.name.localeCompare(b.name, "de")
    );

  // Wie `featureStart`: gestartet ist, sobald es einen Geldort außer Art person gibt.
  const eingerichtet = alleOrte.some((o) => o.art !== "person");

  return { orte, offeneLoehneCents: offen, inhaberSchuldCents, inhaberSchulden, firmenStand, firmen, eingerichtet };
}
